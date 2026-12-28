import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import stripe from '../functions/lib/appointment-stripe.js';
import booking from '../functions/lib/appointment-booking.js';
import detailOptions from '../functions/lib/appointment-options.js';
import items from '../functions/lib/appointment-items.js';
import calendarSync from '../functions/lib/appointment-calendar.js';
import emailTemplate from '../functions/lib/appointment-email-template.js';
import tax from '../functions/lib/appointment-tax.js';

const now = Date.parse('2027-01-17T13:00:00Z');
const timestamp = Math.trunc(now / 1000);
const secret = 'whsec_test_signature';
const raw = Buffer.from(JSON.stringify({
  id: 'evt_test', livemode: false, type: 'checkout.session.completed', data: { object: { id: 'cs_test_checkout' } },
}));
const sign = buffer => createHmac('sha256', secret).update(String(timestamp)).update('.').update(buffer).digest('hex');
const header = `t=${timestamp},v1=${sign(raw)}`;
assert.equal(stripe.verifyStripeEvent(raw, header, secret, now).id, 'evt_test');
assert.equal(stripe.verifyStripeEvent(Buffer.concat([raw, Buffer.from(' ')]), header, secret, now), null);
assert.equal(stripe.verifyStripeEvent(raw, header, secret, now + 300_001), null);
const live = Buffer.from(raw.toString().replace('false', 'true'));
assert.equal(stripe.verifyStripeEvent(live, `t=${timestamp},v1=${sign(live)}`, secret, now), null);

// Sales tax ships off at 7%; tax goes on the subtotal, and payments cover the service price before tax.
assert.equal(tax.defaultTaxSettings.enabled, false);
assert.equal(tax.defaultTaxSettings.rateBasisPoints, 700);
assert.equal(tax.taxOn(30_000, 700), 2100);
assert.equal(tax.taxOn(12_345, 700), 864);
assert.equal(tax.taxLineLabel(675), 'Sales tax (6.75%)');
assert.equal(tax.taxLineLabel(700), 'Sales tax (7%)');
assert.equal(tax.taxPortion(30_000, 2100, 5000, 27_100), 2100);
assert.equal(tax.taxPortion(30_000, 2100, 5000, 20_000), 0);
assert.equal(tax.taxPortion(30_000, 2100, 30_000, 1000), 1000);
assert.deepEqual(tax.parseTaxSettings({ enabled: true, rateBasisPoints: 700, taxId: ' 600-1234567 ' }), { enabled: true, rateBasisPoints: 700, taxId: '600-1234567' });
assert.equal(tax.parseTaxSettings({ enabled: true, rateBasisPoints: 0 }), null);
assert.equal(tax.parseTaxSettings({ enabled: true, rateBasisPoints: 7.5 }), null);
assert.equal(tax.parseTaxSettings({ enabled: true, rateBasisPoints: 700, taxId: '<script>' }), null);
const taxedMirror = calendarSync.eventDetails('abc', { start: 0, end: 1, service: 'Full Detail', status: 'completed', finalCents: 30000, taxCents: 2100, taxRateBasisPoints: 700, paidDeposit: 5000 }, '');
assert.match(taxedMirror.description, /Sales tax \(7%\): \$21/);
assert.match(taxedMirror.description, /Final total: \$321/);
assert.match(taxedMirror.description, /Due at service: \$271/);

const service = { id: 'full', name: 'Full Detail', duration: 180, cents: 30_000 };
const settings = { ...booking.emptyBookingSettings, enabled: true, days: [1], postalCodes: ['28803'], services: [service] };
assert(booking.parseBookingSettings(settings));
assert.deepEqual(booking.bookingPrices(service), { sedan:30000, suv_truck:35000, van_3row:40000 });
const custom = { ...service, vehiclePrices: { sedan:31000, suv_truck:36500, van_3row:42500 } };
assert.deepEqual(booking.bookingPrices(booking.parseBookingSettings({ ...settings, services:[custom] }).services[0]),custom.vehiclePrices);
assert.equal(booking.parseBookingSettings({ ...settings, services:[{ ...custom, vehiclePrices:{sedan:31000} }] }),null);
assert.equal(booking.parseBookingSettings({ ...settings, services: [service, service] }), null);
assert.equal(booking.parseBookingSettings({ ...settings, services: [{ ...service, cents: 4999 }] }), null);
// The engine bay detail is $120 on its own and $50 on a vehicle that also gets a full detail.
const engine = { id: 'engine_bay', name: 'Engine Bay Detail', duration: 60, cents: 12_000, fullDetailCents: 5_000 };
const quick = { id: 'quick', name: 'Quick Once Over', duration: 150, cents: 20_000 };
const bundle = booking.parseBookingSettings({ ...settings, services: [service, engine, quick] }).services;
assert.equal(bundle[1].fullDetailCents, 5_000);
assert.equal(booking.parseBookingSettings({ ...settings, services: [{ ...engine, fullDetailCents: '50' }] }), null);
const engineCents = (...rows) => items.catalogItems(rows.map(([serviceId, vehicleIndex = 0]) => ({ serviceId, vehicleIndex, vehicleType: 'suv_truck' })), bundle)
  .items.filter(item => item.serviceId === 'engine_bay').map(item => item.cents);
assert.deepEqual(engineCents(['engine_bay']), [12_000]);
assert.deepEqual(engineCents(['quick'], ['engine_bay']), [12_000]);
assert.deepEqual(engineCents(['full'], ['engine_bay']), [5_000]);
assert.deepEqual(engineCents(['engine_bay'], ['full']), [5_000]);
assert.deepEqual(engineCents(['full'], ['engine_bay', 1]), [12_000], 'a full detail on another vehicle earns no discount');
const { pricesFor, isFullDetail } = await import('../public/scripts/bundle-price.mjs');
assert.deepEqual([pricesFor(engine).sedan, pricesFor(engine, true).sedan, pricesFor(custom, true)], [12_000, 5_000, custom.vehiclePrices], 'the booking page shows what the server charges');
assert(isFullDetail({ name: 'The Works (Full Detail)' }) && !isFullDetail({ name: 'Maintenance Detail' }) && !isFullDetail(undefined));
// "Customize your detail": a full detail includes the engine bay wash and offers the detail for $50.
const groupIds = appointment => detailOptions.availableGroups(appointment).join();
const full = { name: 'The Works (Full Detail)', vehicleIndex: 0, vehicle: 'Ford Explorer' };
const engineItem = { name: 'Engine Bay Detail', vehicleIndex: 0 };
const quickItem = { name: 'Quick Once Over', vehicleIndex: 0 };
assert.equal(groupIds({ service: 'Full Detail' }), 'tireShine,protection,engine,odor');
assert.equal(groupIds({ service: '', items: [full, engineItem] }), 'tireShine,protection,odor', 'already booked');
assert.equal(groupIds({ service: 'Full Detail + Engine Bay Detail' }), 'tireShine,protection,odor');
assert.equal(groupIds({ service: 'Quick Once Over' }), 'tireShine,protection', 'no engine bay wash without a full detail');
assert.equal(groupIds({ service: '', items: [full, { ...full, vehicleIndex: 1 }] }), 'tireShine,protection,odor', 'unclear which engine bay');
const twoCars = { service: '', items: [full, { ...quickItem, vehicleIndex: 1 }], status: 'confirmed', start: Date.now() + 86_400_000 };
assert.equal(detailOptions.optionsView(twoCars).optionGroups.find(group => group.id === 'engine').detail, 'For your Ford Explorer.');
const enginePick = { ...detailOptions.parseOptions({ tireShine: 'gloss', protection: 'sealant', engine: 'detail', odor: 'none' }, ['tireShine', 'protection', 'engine', 'odor']), savedAt: 1, savedBy: 'x' };
assert.equal(detailOptions.optionsCents(enginePick), 12_500);
assert.equal(detailOptions.optionsSummary(enginePick), 'High Gloss tires · Premium Sealant (+$75) · Engine Bay Detail (+$50)');
assert.deepEqual(detailOptions.optionInvoiceLines({ detailOptions: enginePick }).at(-1), { description: 'Engine Bay Detail', cents: 5_000 });
const beforeEngine = { tireShine: 'gloss', protection: 'ceramic', odor: 'none', cents: {}, savedAt: 1, savedBy: 'x' };
const included = { tireShine: 'gloss', protection: 'ceramic', engine: 'wash', odor: 'none', cents: {} };
assert(detailOptions.sameOptions(beforeEngine, included) && !detailOptions.sameOptions(beforeEngine, { ...included, engine: 'detail' }));
// Booking the engine bay detail as a service replaces the upgrade, and the owner's estimate follows the same rule.
const { engineUpgradeBooked } = await import('../public/scripts/bundle-price.mjs');
for (const [rows, dropped] of [[[full], false], [[full, engineItem], true], [[quickItem], false], [[full, { ...engineItem, vehicleIndex: 1 }], false]]) {
  const next = detailOptions.withoutBookedEngine({ service: '', items: rows, detailOptions: enginePick });
  assert.equal(!!next, dropped); assert.equal(engineUpgradeBooked(rows), dropped);
  if (next) assert.deepEqual([next.cents, next.engine], [{ protection: 7_500 }, undefined]);
}
assert.equal(booking.bookingSlots(settings, '2027-01-18', service, now)[0], Date.parse('2027-01-18T14:00:00Z'));
assert.equal(booking.bookingSlots({ ...settings, blockedDates: ['2027-01-18'] }, '2027-01-18', service, now).length, 0);
assert.equal(booking.bookingSlots(settings, '2027-01-19', service, now).length, 0);
// Calendar mirrors carry the customer, address, and money details.
const mirror = calendarSync.eventDetails('abc', { start: 0, end: 1, service: 'The Works', status: 'confirmed', name: 'Dana', phone: '828-555-0142', address: '1 Main St, Asheville', estimateCents: 35000, depositCents: 5000, paidDeposit: 5000 }, 'https://example.test');
assert.equal(mirror.location, '1 Main St, Asheville');
assert.equal(mirror.summary, 'The Works · Dana');
assert(mirror.description.includes('Due at service: $300') && mirror.description.includes('Phone: 828-555-0142') && mirror.description.includes('/admin/appointments?appointment=abc'));
// A drop-off happens at home base: the event says so, sits there, and has no directions to the customer.
const dropOffMirror = calendarSync.eventDetails('abc', { start: 0, end: 1, service: 'The Works', status: 'confirmed', name: 'Dana', address: '1 Main St, Asheville', dropOff: true, dropOffAddress: '9 Home Rd, Arden, NC' }, '');
assert.equal(dropOffMirror.location, '9 Home Rd, Arden, NC');
assert.equal(dropOffMirror.summary, 'Drop-off: The Works · Dana');
assert(dropOffMirror.description.includes('Where: Drop-off at home base') && dropOffMirror.description.includes('Customer address: 1 Main St') && !dropOffMirror.description.includes('Directions'));
// Per-day hours override the default open time and validate their own ranges.
const weekend = { ...settings, days: [1, 6], hours: { '6': { open: '11:00', close: '17:00' } } };
assert(booking.parseBookingSettings(weekend).hours['6']);
assert.equal(booking.bookingSlots(weekend, '2027-01-23', service, now)[0], Date.parse('2027-01-23T16:00:00Z'));
assert.equal(booking.bookingSlots(weekend, '2027-01-18', service, now)[0], Date.parse('2027-01-18T14:00:00Z'));
assert.equal(booking.parseBookingSettings({ ...settings, hours: { '6': { open: '12:00', close: '11:00' } } }), null);
assert.equal(booking.parseBookingSettings({ ...settings, hours: { '7': { open: '09:00', close: '11:00' } } }), null);
assert.equal(booking.parseBookingSettings({ ...settings, services: [{ ...service, featured: true, description: 'Inside and out' }] }).services[0].featured, true);

const previous = globalThis.fetch;
const calls = [];
try {
  globalThis.fetch = async (url, init) => {
    calls.push({ url, ...init });
    return { ok: true, json: async () => ({ id: 'cs_test_checkout', livemode: false }) };
  };
  const options = {
    id: 'appointment-id', attempt: 'attempt-id', origin: 'https://example-test.web.app',
    kind: 'deposit', amount: 5000, expiresAt: now + 35 * 60_000, disclosure: 'Staging deposit terms',
  };
  await stripe.createStripeSession({ secretKey: 'sk_test_sample', webhookSecret: secret }, options);
  await stripe.createStripeSession({ secretKey: 'sk_test_sample', webhookSecret: secret }, options);
  assert.equal(calls[0].headers['Idempotency-Key'], calls[1].headers['Idempotency-Key']);
  assert.equal(String(calls[0].body), String(calls[1].body));
  assert.equal(calls[0].body.get('line_items[0][price_data][unit_amount]'), '5000');
  assert(![...calls[0].body.keys()].some(key => key.split('[')[0] === 'payment_method_types'));
  assert.equal(calls[0].body.get('line_items[1][price_data][unit_amount]'), null);
  // A taxed balance shows the tax as its own line, and the lines add up to the amount charged.
  await stripe.createStripeSession({ secretKey: 'sk_test_sample', webhookSecret: secret },
    { ...options, attempt: 'balance-attempt', kind: 'balance', amount: 27_100, taxCents: 2100, taxLabel: 'Sales tax (7%)' });
  const taxedBody = calls[2].body;
  assert.equal(taxedBody.get('line_items[0][price_data][unit_amount]'), '25000');
  assert.equal(taxedBody.get('line_items[1][price_data][unit_amount]'), '2100');
  assert.equal(taxedBody.get('line_items[1][price_data][product_data][name]'), 'Sales tax (7%)');
  // A balance that is only tax drops the empty service line.
  await stripe.createStripeSession({ secretKey: 'sk_test_sample', webhookSecret: secret },
    { ...options, attempt: 'tax-only', kind: 'balance', amount: 2100, taxCents: 2100, taxLabel: 'Sales tax (7%)' });
  assert.equal(calls[3].body.get('line_items[0][price_data][product_data][name]'), 'Sales tax (7%)');
  assert.equal(calls[3].body.get('line_items[1][price_data][unit_amount]'), null);
  calls.length = 2;
  assert.equal(calls[0].body.get('success_url'), 'https://example-test.web.app/appointment?checkout=complete');
  assert.equal(calls[0].body.get('branding_settings[button_color]'), '#6b3fd8');
  assert.equal(calls[0].body.get('branding_settings[logo][url]'), 'https://example-test.web.app/images/ND-logo-white-transparentbg-horizontal.png');
  // If Stripe rejects the branding, the session is still created without it.
  const brandingCalls = [];
  globalThis.fetch = async (url, init) => {
    brandingCalls.push(init);
    if (String(init.body).includes('branding_settings')) return { ok: false, status: 400, json: async () => ({ error: { code: 'parameter_unknown' } }) };
    return { ok: true, json: async () => ({ id: 'cs_test_plain', livemode: false }) };
  };
  assert.equal((await stripe.createStripeSession({ secretKey: 'sk_test_sample', webhookSecret: secret }, options)).id, 'cs_test_plain');
  assert.equal(brandingCalls.length, 2);
  assert(!String(brandingCalls[1].body).includes('branding_settings'));

  const changePayloads = {
    '/v1/charges/ch_test_charge': { livemode: false, currency: 'usd', payment_intent: 'pi_test_payment', amount_refunded: 1500 },
    '/v1/disputes/dp_test_dispute': { livemode: false, currency: 'usd', payment_intent: 'pi_test_payment', amount: 5000, status: 'needs_response' },
    '/v1/payment_intents/pi_test_payment': { livemode: false, metadata: { appointmentId: 'appointment-id' } },
  };
  const requests = [];
  globalThis.fetch = async url => {
    const { pathname } = new URL(url);
    requests.push(pathname);
    assert(Object.hasOwn(changePayloads, pathname), pathname);
    return { ok: true, json: async () => changePayloads[pathname] };
  };
  const config = { secretKey: 'sk_test_sample', webhookSecret: secret };
  const refund = { type: 'charge.refunded', data: { object: { id: 'ch_test_charge', metadata: { appointmentId: 'forged-id' } } } };
  assert.deepEqual(await stripe.stripeMoneyChange(config, refund), {
    appointmentId: 'appointment-id', intent: 'pi_test_payment', kind: 'refund', amount: 1500,
    stripeStatus: 'refunded', stripeObjectId: 'ch_test_charge',
  });
  const dispute = { type: 'charge.dispute.created', data: { object: { id: 'dp_test_dispute' } } };
  assert.deepEqual(await stripe.stripeMoneyChange(config, dispute), {
    appointmentId: 'appointment-id', intent: 'pi_test_payment', kind: 'dispute', amount: 5000,
    stripeStatus: 'needs_response', stripeObjectId: 'dp_test_dispute',
  });
  changePayloads['/v1/payment_intents/pi_test_payment'].livemode = true;
  assert.equal(await stripe.stripeMoneyChange(config, dispute), null);
  const before = requests.length;
  assert.equal(await stripe.stripeMoneyChange(config, { ...refund, data: { object: { id: '../unexpected' } } }), null);
  assert.equal(requests.length, before);

  const matchingSession = { id: 'cs_test_match', livemode: false, metadata: { appointmentId: options.id, attemptId: options.attempt } };
  const otherSession = { ...matchingSession, id: 'cs_test_other', metadata: { ...matchingSession.metadata, attemptId: 'other-attempt' } };
  const lookup = () => stripe.findCheckoutAttempt(config, options.id, options.attempt, now, options.expiresAt);
  globalThis.fetch = async (url, { method }) => {
    const { pathname, searchParams } = new URL(url);
    assert.equal(method, 'GET');
    assert.equal(pathname, '/v1/checkout/sessions');
    assert.equal(searchParams.get('created[gte]'), String(now / 1000));
    assert.equal(searchParams.get('created[lte]'), String(options.expiresAt / 1000));
    const nextPage = searchParams.get('starting_after') === otherSession.id;
    return { ok: true, json: async () => ({ data: nextPage ? [matchingSession] : [otherSession], has_more: !nextPage }) };
  };
  assert.deepEqual(await lookup(), matchingSession);
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ data: [otherSession], has_more: false }) });
  assert.equal(await lookup(), null);
  globalThis.fetch = async () => ({ ok: false, status: 503 });
  await assert.rejects(lookup, /stripe_request_503/);

  // Refunds for non-card payment methods come back with pyr_ ids and must still be pollable.
  const polled = [];
  globalThis.fetch = async url => { polled.push(new URL(url).pathname); return { ok: true, json: async () => ({ id: 'pyr_test123', status: 'succeeded', amount: 5000 }) }; };
  assert.equal((await stripe.stripeRefund(config, { id: 'a', intent: 'pi_test', cents: 5000, refundId: 'pyr_test123' })).status, 'succeeded');
  assert.equal((await stripe.stripeRefund(config, { id: 'a', intent: 'pi_test', cents: 5000, refundId: 're_test123' })).status, 'succeeded');
  assert.deepEqual(polled, ['/v1/refunds/pyr_test123', '/v1/refunds/re_test123']);
  assert.throws(() => stripe.stripeRefund(config, { id: 'a', intent: 'pi_test', cents: 5000, refundId: '../charges' }), /invalid_refund_id/);
} finally { globalThis.fetch = previous; }
// An abandoned payment page is ended early; if Stripe says it already finished, its current state is used.
{
  const previousFetch = globalThis.fetch;
  const calls = [];
  const config = { secretKey: 'sk_test_sample', webhookSecret: secret };
  try {
    globalThis.fetch = async (url, { method }) => { calls.push(`${method} ${new URL(url).pathname}`);
      return { ok: true, json: async () => ({ id: 'cs_test_hold', status: 'expired' }) }; };
    assert.equal((await stripe.releaseStripeSession(config, 'cs_test_hold')).status, 'expired');
    assert.deepEqual(calls, ['POST /v1/checkout/sessions/cs_test_hold/expire']);
    calls.length = 0;
    globalThis.fetch = async (url, { method }) => { calls.push(`${method} ${new URL(url).pathname}`);
      return method === 'POST' ? { ok: false, status: 400, json: async () => ({ error: { code: 'checkout_session_complete' } }) }
        : { ok: true, json: async () => ({ id: 'cs_test_hold', status: 'complete' }) }; };
    assert.equal((await stripe.releaseStripeSession(config, 'cs_test_hold')).status, 'complete');
    assert.deepEqual(calls, ['POST /v1/checkout/sessions/cs_test_hold/expire', 'GET /v1/checkout/sessions/cs_test_hold']);
    await assert.rejects(stripe.releaseStripeSession(config, '../charges'), /invalid_stripe_session/);
  } finally { globalThis.fetch = previousFetch; }
}

// Production runs with APPOINTMENTS_MODE=live: only live keys, sessions and events are accepted there,
// and test ones are rejected, so neither environment can act on the other's payments.
const secrets = await import('../functions/lib/appointment-secrets.js');
try {
  process.env.APPOINTMENTS_MODE = 'live';
  assert.equal(secrets.liveMode(), true);
  assert.equal(stripe.verifyStripeEvent(raw, header, secret, now), null);
  assert.equal(stripe.verifyStripeEvent(live, `t=${timestamp},v1=${sign(live)}`, secret, now).livemode, true);
  assert.equal(stripe.isSessionId('cs_live_abc'), true);
  assert.equal(stripe.isSessionId('cs_test_abc'), false);
  assert.throws(() => stripe.stripeSession({ secretKey: 'sk_live_x', webhookSecret: secret }, 'cs_test_abc'), /invalid_stripe_session/);
  process.env.FUNCTIONS_EMULATOR = 'true';
  assert.equal(secrets.liveMode(), false, 'Emulators always stay in test mode');
} finally {
  delete process.env.APPOINTMENTS_MODE;
  delete process.env.FUNCTIONS_EMULATOR;
}
{
  const content = { eyebrow: 'Confirmed', heading: "You're on the schedule", paragraphs: ['Detail <b>confirmed</b> & ready.'],
    details: [['Address', '12 Elm St & Co']], action: { label: 'Open', url: 'https://example.test/appointment#a.b' }, note: 'Before I arrive: clear the seats' };
  const html = emailTemplate.emailHtml(content, 'Subject');
  for (const piece of ['Detail &lt;b&gt;confirmed&lt;/b&gt; &amp; ready.', '12 Elm St &amp; Co', 'href="https://example.test/appointment#a.b"', 'ND-logo-white-transparentbg-horizontal.png']) {
    assert.ok(html.includes(piece), piece);
  }
  const text = emailTemplate.emailText(content);
  for (const piece of ['Address: 12 Elm St & Co', 'Open: https://example.test/appointment#a.b', '(828) 273-3894']) assert.ok(text.includes(piece), piece);
}
assert.equal(stripe.isSessionId('cs_live_abc'), false);
console.log('PASS: Stripe signature and replay checks, stable Checkout requests, provider-verified refund and dispute references, and public booking policy validation, releasing abandoned checkouts, branded email rendering, plus live/test mode separation.');
