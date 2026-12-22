// Exercise the compiled booking alert with Telegram and delivery receipts mocked.
// This test never loads real credentials or sends a network request.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const receipts = new Map();
const requests = [];
const handlers = {};
const sandbox = {
  exports: {},
  process: { env: {} },
  AbortSignal,
  require(name) {
    switch (name) {
      case 'firebase-functions/v2/https': return { onRequest: (_options, handler) => handler };
      case 'firebase-functions/v2/scheduler': return { onSchedule: (_options, handler) => handler };
      case 'firebase-functions/v2/firestore': {
        const register = (options, handler) => { handlers[options.document] = { options, handler }; return handler; };
        return { onDocumentUpdated: register, onDocumentWritten: register };
      }
      case 'firebase-functions': return { logger: { error() {} } };
      case 'firebase-functions/params': return { defineString: name => ({ value: () => ({ HOSTING_ORIGIN: 'https://example.test', TELEGRAM_BOT_TOKEN: 'test-token', TELEGRAM_CHAT_ID: 'test-chat' })[name] }) };
      case 'firebase-admin': return { initializeApp() {}, firestore: () => ({}) };
      case 'firebase-admin/firestore': return { FieldValue: { serverTimestamp: () => 'server-timestamp' } };
      case 'node:crypto': return crypto;
      case './appointment-calendar': return require(path.resolve('functions/lib/appointment-calendar.js'));
      case './appointments': return require(path.resolve('functions/lib/appointments.js'));
      default: throw new Error(`Unexpected dependency: ${name}`);
    }
  },
  fetch: async (url, init) => {
    assert.equal(url, 'https://api.telegram.org/bottest-token/sendMessage');
    requests.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  },
};
vm.runInNewContext(fs.readFileSync('functions/lib/index.js', 'utf8'), sandbox);
const { options, handler: notify } = handlers['appointments/{appointmentId}'];
const start = Date.parse('2026-11-22T16:00:00Z');
const booking = {
  status: 'awaiting_deposit', start, end: start + 3 * 3_600_000, service: 'Full Detail', name: 'Test Customer',
  phone: '+18285550123', address: '1 Main St, Asheville, NC', vehicle: 'SUV or truck', estimateCents: 35_000, depositCents: 5_000,
};
const event = (id, before, after) => ({
  id, params: { appointmentId: 'appt-1' },
  data: {
    before: { data: () => before },
    after: { data: () => after, ref: { collection: name => {
      assert.equal(name, 'telegramNotifications');
      return { doc: key => ({ get: async () => ({ exists: receipts.has(key) }), set: async data => receipts.set(key, data) }) };
    } } },
  },
});
(async () => {
  assert.equal(options.retry, true);
  await notify(event('paid', booking, { ...booking, status: 'pending_approval', paidDeposit: 5_000 }));
  assert.equal(requests.length, 1);
  for (const text of ['New booking (needs your approval)', 'When: Sun, Nov 22, 11:00 AM to 2:00 PM ET', 'Test Customer', '+18285550123',
    '1 Main St, Asheville, NC', 'Full Detail', '$50 paid', 'https://example.test/admin/appointments?appointment=appt-1']) {
    assert(requests[0].text.includes(text), text);
  }
  await notify(event('paid', booking, { ...booking, status: 'pending_approval', paidDeposit: 5_000 }));
  assert.equal(requests.length, 1, 'Retries of a delivered alert are skipped');
  await notify(event('preapproved', booking, { ...booking, status: 'confirmed', paidDeposit: 5_000 }));
  assert(requests[1].text.startsWith('💳 Test Customer paid their deposit: $50.00\nNew booking (confirmed)'));
  await notify(event('owner-approval', { ...booking, status: 'pending_approval' }, { ...booking, status: 'confirmed' }));
  await notify(event('owner-created', { ...booking, status: 'draft' }, { ...booking, status: 'confirmed' }));
  await notify(event('expired', booking, { ...booking, status: 'cancelled' }));
  assert.equal(requests.length, 2, 'Only a customer booking whose deposit cleared alerts');
  const created = (id, after) => ({ ...event(id, null, after), data: { ...event(id, null, after).data, before: { data: () => undefined } } });
  await notify(created('returning', { ...booking, status: 'pending_approval', depositCents: 0, bookingChannel: 'public' }));
  assert.equal(requests.length, 3);
  assert(requests[2].text.startsWith('New booking (needs your approval) · returning customer, no deposit'));
  await notify(created('owner-direct', { ...booking, status: 'confirmed', depositCents: 0 }));
  await notify(created('public-hold', { ...booking, bookingChannel: 'public' }));
  await notify({ ...event('deleted', booking, null), data: { ...event('deleted', booking, null).data, after: { data: () => undefined } } });
  assert.equal(requests.length, 3, 'Owner bookings, unpaid holds and deletions do not alert');
  // Online payments on a finished job.
  const job = { ...booking, status: 'completed', paidDeposit: 5_000, finalCents: 35_000, taxCents: 2_450, payments: [] };
  const stripe = { id: 'cs_1', method: 'stripe', amount: 32_450, tipCents: 4_000 };
  const cash = { id: 'cash_1', method: 'cash', amount: 10_000 };
  const paidJob = event('balance', job, { ...job, payments: [stripe] });
  await notify(paidJob);
  assert.equal(requests.length, 4);
  assert.equal(requests[3].text, '💳 Test Customer paid online: $324.50 + $40.00 tip. Paid in full.\n' +
    'Full Detail · SUV or truck · Sun, Nov 22\nOpen: https://example.test/admin/appointments?appointment=appt-1');
  await notify(paidJob);
  await notify(event('later-edit', { ...job, payments: [stripe] }, { ...job, payments: [stripe], workNotes: 'x' }));
  await notify(event('cash', job, { ...job, payments: [cash] }));
  await notify(event('finished', { ...job, status: 'in_progress' }, job));
  assert.equal(requests.length, 4, 'Retries, later edits, payments the owner records and finishing a job do not alert');
  await notify(event('part', job, { ...job, payments: [{ ...stripe, amount: 20_000, tipCents: undefined }] }));
  assert(requests[4].text.startsWith('💳 Test Customer paid online: $200.00. $124.50 still due.'));
  await notify(event('late', booking, { ...booking, status: 'cancelled', paidDeposit: 5_000 }));
  assert(requests[5].text.startsWith('💳 Test Customer paid their deposit too late: $50.00.'));
  assert.equal(requests.length, 6);
  sandbox.process.env.ENABLE_TELEGRAM_NOTIFICATIONS = 'false';
  await notify(event('staging', booking, { ...booking, status: 'confirmed' }));
  await notify(event('staging-balance', job, { ...job, payments: [stripe] }));
  assert.equal(requests.length, 6, 'Staging must not send Telegram messages');
  console.log('PASS: alerts on online balance payments and paid deposits with time, customer and admin link; no alerts for approvals, owner bookings, expiries, retries or staging.');
})().catch(error => { console.error(error); process.exitCode = 1; });
