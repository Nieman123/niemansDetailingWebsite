// Gift card API checks against the Firebase emulators. Run inside `firebase emulators:exec`.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import admin from 'firebase-admin';

const projectId = process.env.GCLOUD_PROJECT;
assert(projectId?.startsWith('demo-') && process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST,
  'Run inside the Firebase Emulator Suite with a demo project.');
if (!admin.apps.length) admin.initializeApp({ projectId });
const db = admin.firestore();
const origin = 'http://127.0.0.1:5010';
const apiBase = process.env.INVOICE_API_BASE ?? origin;
const sha = value => createHash('sha256').update(value).digest('hex');

async function signUp() {
  const response = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-key`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `${randomUUID()}@example.test`, password: 'emulator-test-password', returnSecureToken: true }),
  });
  assert.equal(response.status, 200);
  return response.json();
}
async function post(path, data, token) {
  const headers = { 'Content-Type': 'application/json', Origin: origin };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${apiBase}/api/${path}`, { method: 'POST', headers, body: JSON.stringify(data), signal: AbortSignal.timeout(45_000) });
  return { status: response.status, ...(await response.json()) };
}

const owner = await signUp();
const editor = await signUp();
await db.collection('adminUsers').doc(owner.localId).set({ label: 'Gift card owner' });
await db.collection('adminUsers').doc(editor.localId).set({ label: 'Editor', role: 'editor' });
const gift = (action, data = {}) => post(`gift-cards/${action}`, data, owner.idToken);
const pub = (action, data = {}) => post(`gift-cards/${action}`, data);
const invoices = (action, data = {}) => post(`invoices/${action}`, data, owner.idToken);
const appointments = (action, data = {}) => post(`appointments/${action}`, data, owner.idToken);

// Access.
assert.equal((await pub('list')).status, 401);
assert.equal((await post('gift-cards/list', {}, editor.idToken)).status, 403);
const options = await pub('options');
assert.deepEqual(options.result.presets, [5000, 10000, 20000, 30000, 40000]);
assert.equal(options.result.available, false, 'no Stripe in the emulator');
assert.equal((await pub('checkout', { amountCents: 5000 })).error, 'sales_unavailable');

// The owner issues a card sold in person. Retrying returns the same card.
const issueRequest = randomUUID();
const issue = { requestId: issueRequest, amountCents: 10000, method: 'cash', purchaser: { name: 'Alex Smith', email: 'alex@example.test' },
  recipient: { name: 'Sam Rivers', email: '' }, message: 'Merry Christmas!', deliverTo: 'purchaser', sendEmail: false, note: 'Sold at the market' };
assert.equal((await gift('issue', { ...issue, amountCents: 1000 })).error, 'invalid_amount');
assert.equal((await gift('issue', { ...issue, method: 'barter' })).error, 'invalid_method');
const card = (await gift('issue', issue)).result;
assert.match(card.code, /^ND-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
assert.equal(card.balanceCents, 10000);
assert.equal((await gift('issue', issue)).result.code, card.code, 'a retry returns the same card');
assert.equal(card.id, sha(`gift-card:${card.code}`));

// Public balance check, with a sloppy code.
const sloppy = card.code.toLowerCase().replace(/-/g, ' ').replace(/^nd /, '');
const balance = await pub('balance', { code: sloppy });
assert.equal(balance.status, 200, JSON.stringify(balance));
assert.deepEqual([balance.result.code, balance.result.balanceCents, balance.result.originalCents], [card.code, 10000, 10000]);
assert(!JSON.stringify(balance).includes('alex@example.test') && !JSON.stringify(balance).includes('Alex'), 'balance checks never show the buyer');
assert.equal((await pub('balance', { code: 'ND-2222-2222-2222' })).error, 'gift_card_not_found');
assert.equal((await pub('balance', { code: 'hello' })).error, 'gift_card_invalid');

// Using and adding back by hand.
assert.equal((await gift('use', { id: card.id, requestId: randomUUID(), cents: 10001 })).error, 'gift_card_short');
const useId = randomUUID();
assert.equal((await gift('use', { id: card.id, requestId: useId, cents: 2500, label: 'Interior detail, paid outside the app' })).result.balanceCents, 7500);
assert.equal((await gift('use', { id: card.id, requestId: useId, cents: 2500 })).result.balanceCents, 7500, 'the same use counts once');
assert.equal((await gift('restore', { id: card.id, requestId: randomUUID(), cents: 1000 })).result.balanceCents, 8500);
assert.equal((await gift('restore', { id: card.id, requestId: randomUUID(), cents: 1501 })).error, 'gift_card_overfilled');

// Paying an invoice with the card, then removing that payment.
const draft = { billTo: { name: 'Sam Rivers', attention: '', address: '', email: '', phone: '' }, reference: '', issueDate: '2026-12-01', terms: 'due_on_receipt',
  dueDate: '', serviceDate: '', serviceDetail: '', lines: [{ description: 'Full Detail', quantity: 1, unitCents: 30000 }], taxRateBasisPoints: 0, credits: [], notes: '', receiptNote: '' };
const invoice = (await invoices('create', { requestId: randomUUID(), source: { kind: 'custom' }, draft })).result;
const invoicePay = { id: invoice.id, method: 'gift_card', date: '2026-12-01' };
assert.equal((await invoices('record-payment', { ...invoicePay, requestId: randomUUID(), reference: 'ND-2222-2222-2222', cents: 100 })).error, 'gift_card_not_found');
assert.equal((await invoices('record-payment', { ...invoicePay, requestId: randomUUID(), reference: card.code, cents: 8600 })).error, 'gift_card_short');
const paidInvoice = (await invoices('record-payment', { ...invoicePay, requestId: randomUUID(), reference: sloppy, cents: 5000 })).result;
assert.equal(paidInvoice.payments.at(-1).reference, card.code, 'the code is saved in its standard form');
assert.equal(paidInvoice.totals.balanceCents, 25000);
let state = (await gift('get', { id: card.id })).result;
assert.equal(state.balanceCents, 3500);
assert.equal(state.redemptions.at(-1).kind, 'invoice');
assert.equal(state.redemptions.at(-1).ref, invoice.id);
const pdf = Buffer.from((await invoices('pdf', { id: invoice.id, kind: 'receipt' })).result.pdf, 'base64').toString('latin1');
assert(!pdf.includes(card.code.slice(0, 8)), 'the receipt PDF hides the full code');
await invoices('remove-payment', { id: invoice.id, paymentId: paidInvoice.payments.at(-1).id });
assert.equal((await gift('get', { id: card.id })).result.balanceCents, 8500, 'removing the payment puts it back on the card');

// Paying an appointment: the owner records it, reverses it, then the customer applies the card from their link.
const appointmentId = randomBytes(32).toString('hex');
const token = randomBytes(32).toString('hex');
await db.collection('appointments').doc(appointmentId).set({
  clientId: null, leadId: null, name: 'Sam Rivers', email: '', phone: '+18285550100', address: '1 Test St', service: 'Full Detail', vehicle: 'Truck',
  preparation: '', start: Date.now() - 86_400_000, end: Date.now() - 80_000_000, estimateCents: 30000, depositCents: 0, status: 'completed',
  createdAt: Date.now() - 90_000_000, createdBy: owner.localId, finalCents: 30000, taxCents: 0, invoiceLines: [{ description: 'Full Detail', cents: 30000 }],
  payments: [], completedAt: Date.now() - 80_000_000, linkHash: sha(token), linkExpiresAt: Date.now() + 86_400_000,
});
const ownerPayment = { id: appointmentId, requestId: randomUUID(), method: 'gift_card', amountCents: 8000, giftCode: card.code, reference: '' };
assert.equal((await appointments('record-payment', { ...ownerPayment, giftCode: 'nope' })).error, 'gift_card_invalid');
const recorded = await appointments('record-payment', ownerPayment);
assert.equal(recorded.status, 200, JSON.stringify(recorded));
assert.equal(recorded.result.balanceCents, 22000);
assert.equal(recorded.result.giftCardCents, 8000);
assert.equal((await gift('get', { id: card.id })).result.balanceCents, 500);
assert.equal((await appointments('record-payment', ownerPayment)).result.balanceCents, 22000, 'a retried payment counts once');
const reversed = await appointments('reverse-payment', { id: appointmentId, paymentId: ownerPayment.requestId, requestId: randomUUID() });
assert.equal(reversed.result.balanceCents, 30000);
assert.equal(reversed.result.giftCardCents, 0);
state = (await gift('get', { id: card.id })).result;
assert.equal(state.balanceCents, 8500);
assert.deepEqual(state.redemptions.slice(-2).map(use => [use.kind, use.cents]), [['appointment', 8000], ['restore', -8000]]);

const customer = (data) => post('appointments/apply-gift-card', { id: appointmentId, token, ...data });
assert.equal((await post('appointments/apply-gift-card', { id: appointmentId, token: 'f'.repeat(64), code: card.code })).error, 'link_unavailable');
const applied = await customer({ code: card.code });
assert.equal(applied.status, 200, JSON.stringify(applied));
assert.deepEqual(applied.result.giftCardApplied, { cents: 8500, cardLeftCents: 0 }, 'the card covers what it holds');
assert.equal(applied.result.balanceCents, 21500);
assert.equal((await customer({ code: card.code })).error, 'gift_card_empty');
assert.equal((await gift('get', { id: card.id })).result.redemptions.at(-1).by, 'customer');

// The invoice pay page takes a code too, and a card larger than the balance keeps the rest.
const big = (await gift('issue', { ...issue, requestId: randomUUID(), amountCents: 40000, method: 'comp' })).result;
const payToken = randomBytes(32).toString('hex');
await db.collection('invoices').doc(invoice.id).update({ payLinks: [{ hash: sha(payToken), at: Date.now() }] });
const payPage = await post('pay/apply-gift-card', { id: invoice.id, token: payToken, code: big.code });
assert.equal(payPage.status, 200, JSON.stringify(payPage));
assert.equal(payPage.result.status, 'paid');
assert.deepEqual(payPage.result.giftCardApplied, { cents: 30000, cardLeftCents: 10000 });
assert.equal(payPage.result.payments.at(-1).label, 'Gift card');
assert(!JSON.stringify(payPage.result).includes(big.code), 'the pay page never echoes the code');
assert.equal((await post('pay/apply-gift-card', { id: invoice.id, token: payToken, code: big.code })).error, 'already_paid');

// Void and reactivate.
assert.equal((await gift('void', { id: big.id, reason: 'Refunded' })).result.status, 'void');
assert.equal((await pub('balance', { code: big.code })).result.status, 'void');
assert.equal((await customer({ code: big.code })).error, 'gift_card_void');
assert.equal((await gift('reactivate', { id: big.id })).result.status, 'active');

// List and lookup.
const list = (await gift('list')).result;
assert.equal(list.cards.length, 2);
assert.equal(list.summary.outstandingCents, 10000);
assert.equal(list.summary.soldCents, 10000, 'free cards are not counted as sales');
assert.equal(list.summary.redeemedCents, 40000);
assert.equal((await gift('lookup', { code: sloppy })).result.id, card.id);
assert.equal(Buffer.from((await gift('pdf', { id: card.id })).result.pdf, 'base64').subarray(0, 5).toString(), '%PDF-');
assert.equal((await gift('email', { id: card.id, to: 'alex@example.test' })).error, 'email_not_configured');

// ---- Online purchases: a paid Checkout session becomes a card once, and both emails go out ----
process.env.FUNCTIONS_EMULATOR = 'true';
process.env.HOSTING_ORIGIN = `https://${projectId}.web.app`;
process.env.APPOINTMENT_INTEGRATIONS_PROJECT = projectId;
process.env.APPOINTMENT_STRIPE_CONFIG = JSON.stringify({ secretKey: 'sk_test_fixture', webhookSecret: 'whsec_fixture' });
process.env.APPOINTMENT_EMAIL_CONFIG = JSON.stringify({ apiKey: 're_fixture', from: 'Gifts <gifts@example.test>', testRecipients: ['buyer@example.test', 'friend@example.test'] });
const gifts = (await import('../functions/lib/gift-cards.js')).default;
const sentMail = [];
const stripeCalls = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = (url, init) => {
  if (String(url) === 'https://api.resend.com/emails') { sentMail.push(JSON.parse(init.body)); return Promise.resolve(Response.json({ id: 'email' })); }
  if (String(url) === 'https://api.stripe.com/v1/checkout/sessions' && init?.method === 'POST') {
    const form = new URLSearchParams(String(init.body));
    stripeCalls.push(form);
    return Promise.resolve(Response.json({ id: 'cs_test_new', livemode: false, status: 'open', payment_status: 'unpaid', currency: 'usd', payment_intent: null,
      amount_total: Number(form.get('line_items[0][price_data][unit_amount]')), url: 'https://checkout.stripe.com/c/pay/cs_test_new',
      metadata: { kind: form.get('metadata[kind]'), orderId: form.get('metadata[orderId]'), amountCents: form.get('metadata[amountCents]') } }));
  }
  if (String(url).startsWith('https://api.stripe.com/')) { stripeCalls.push(String(url)); return Promise.resolve(Response.json({ error: { code: 'unexpected' } }, { status: 500 })); }
  return originalFetch(url, init);
};
// Drives the router in this process, where Stripe and email are configured.
async function local(action, body) {
  let status = 200;
  let payload;
  const raw = Buffer.from(JSON.stringify(body));
  const req = { method: 'POST', body, rawBody: raw, is: () => true, get: () => '' };
  const res = { status(code) { status = code; return this; }, json(value) { payload = value; return this; } };
  await gifts.handleGiftCards(db, null, req, res, action);
  return { status, ...payload };
}
try {
  // Starting a purchase saves the order and opens Checkout for exactly the amount picked.
  assert.equal((await local('options', {})).result.available, true);
  assert.equal((await local('checkout', { amountCents: 7550, purchaser: { name: 'Pat', email: 'buyer@example.test' } })).error, 'invalid_amount');
  assert.equal((await local('checkout', { amountCents: 7500, purchaser: { name: 'Pat', email: '' } })).error, 'purchaser_required');
  const started = await local('checkout', { amountCents: 7500, purchaser: { name: 'Pat Buyer', email: 'buyer@example.test' }, recipient: { name: 'Jo' }, message: 'Hi' });
  assert.equal(started.status, 200, JSON.stringify(started));
  assert.equal(started.result.url, 'https://checkout.stripe.com/c/pay/cs_test_new');
  const sent = stripeCalls.at(-1);
  assert.deepEqual([sent.get('mode'), sent.get('line_items[0][price_data][unit_amount]'), sent.get('customer_email'), sent.get('metadata[kind]')],
    ['payment', '7500', 'buyer@example.test', 'gift_card']);
  assert.equal(sent.get('success_url'), `https://${projectId}.web.app/gift-cards?checkout=complete`);
  const pending = (await db.collection('giftCardOrders').doc(started.result.order.id).get()).data();
  assert.deepEqual([pending.status, pending.sessionId, pending.amountCents, pending.tokenHash], ['pending', 'cs_test_new', 7500, sha(started.result.order.token)]);
  stripeCalls.length = 0;

  const orderId = randomBytes(16).toString('hex');
  const orderToken = randomBytes(32).toString('hex');
  await db.collection('giftCardOrders').doc(orderId).set({ amountCents: 20000, purchaser: { name: 'Pat Buyer', email: 'buyer@example.test' },
    recipient: { name: 'Jo Friend', email: 'friend@example.test' }, message: 'Happy holidays', deliverTo: 'recipient', tokenHash: sha(orderToken),
    status: 'pending', expiresAt: Date.now() + 60_000, reconcileAt: Date.now() + 120_000, createdAt: Date.now() });
  const session = { id: 'cs_test_gift', livemode: false, status: 'complete', payment_status: 'paid', amount_total: 20000, currency: 'usd',
    payment_intent: 'pi_gift', url: null, metadata: { kind: 'gift_card', orderId, amountCents: '20000' } };
  await assert.rejects(gifts.applyGiftCardSession(db, { ...session, amount_total: 100 }), /stripe_amount_mismatch/);
  await Promise.all([gifts.applyGiftCardSession(db, session), gifts.applyGiftCardSession(db, session)]);
  const order = await pub('order', { id: orderId, token: orderToken });
  assert.equal(order.status, 200, JSON.stringify(order));
  assert.equal(order.result.status, 'paid');
  assert.equal(order.result.card.originalCents, 20000);
  assert.equal(order.result.card.recipientName, 'Jo Friend');
  assert.equal((await pub('order', { id: orderId, token: 'f'.repeat(64) })).error, 'order_unavailable');
  assert.equal(Buffer.from((await pub('order-pdf', { id: orderId, token: orderToken })).result.pdf, 'base64').subarray(0, 5).toString(), '%PDF-');
  const sold = (await gift('list')).result.cards.filter(row => row.saleMethod === 'stripe');
  assert.equal(sold.length, 1, 'two deliveries of the same session make one card');
  assert.deepEqual(sentMail.map(mail => mail.to[0]).sort(), ['buyer@example.test', 'friend@example.test']);
  const friendMail = sentMail.find(mail => mail.to[0] === 'friend@example.test');
  assert.match(friendMail.subject, /^Pat Buyer sent you a \$200 Nieman's Detailing gift card$/);
  assert(friendMail.html.includes(order.result.card.code) && friendMail.html.includes('Happy holidays'));
  assert.equal(friendMail.attachments.length, 1);
  assert.match(sentMail.find(mail => mail.to[0] === 'buyer@example.test').subject, /on its way/);
  assert.deepEqual((await gift('get', { id: sold[0].id })).result.emails.map(email => email.kind).sort(), ['purchaser', 'recipient']);

  // An abandoned order expires.
  const abandoned = randomBytes(16).toString('hex');
  await db.collection('giftCardOrders').doc(abandoned).set({ amountCents: 5000, purchaser: { name: 'A', email: 'buyer@example.test' }, recipient: { name: '', email: '' },
    message: '', deliverTo: 'purchaser', tokenHash: sha('x'), status: 'pending', expiresAt: Date.now() - 1, reconcileAt: Date.now() - 1, createdAt: Date.now() - 3_000_000 });
  await gifts.applyGiftCardSession(db, { ...session, id: 'cs_test_gone', status: 'expired', payment_status: 'unpaid', payment_intent: null, metadata: { kind: 'gift_card', orderId: abandoned, amountCents: '5000' } });
  assert.equal((await db.collection('giftCardOrders').doc(abandoned).get()).get('status'), 'expired');
  // One with no session is closed by the reconcile job without calling Stripe.
  const stale = randomBytes(16).toString('hex');
  await db.collection('giftCardOrders').doc(stale).set({ amountCents: 5000, purchaser: { name: 'A', email: 'buyer@example.test' }, recipient: { name: '', email: '' },
    message: '', deliverTo: 'purchaser', tokenHash: sha('x'), status: 'pending', expiresAt: Date.now() - 1, reconcileAt: Date.now() - 1, createdAt: Date.now() - 3_000_000 });
  await gifts.reconcileGiftCardOrders(db);
  assert.equal((await db.collection('giftCardOrders').doc(stale).get()).get('status'), 'expired');
  assert.equal(stripeCalls.length, 0);
  console.log('Gift card online purchase checks passed.');
} finally { globalThis.fetch = originalFetch; }
console.log('Gift card API checks passed.');
