// Unit checks for expense and mileage math. Build functions first, then run: node scripts/test-expenses.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { spreadTax, linesFromReading, parseExpenseDraft, recurringDates, mileageRate, mileageCents, yearSummary, metersToMiles } = require('../functions/lib/expense-model.js');

// Tax spreads in proportion and always adds up exactly.
assert.deepEqual(spreadTax([{ cents: 1000 }, { cents: 3000 }], 280), [1070, 3210]);
assert.equal(spreadTax([{ cents: 333 }, { cents: 333 }, { cents: 334 }], 100).reduce((a, b) => a + b, 0), 1100);

// An Amazon order with a personal item: lines add up to the order total, tax spread across both.
const amazon = linesFromReading({
  is_receipt: true, vendor: 'Amazon', date: '2026-11-30', total: 53.49, tax: 3.50, confidence: 'high', unsure_about: '',
  items: [{ description: 'Microfiber towels, 24 pack', amount: 29.99, category: 'supplies' }, { description: 'Phone case', amount: 20.00, category: 'personal' }],
}, '2026-12-13');
assert.equal(amazon.totalCents, 5349);
assert.equal(amazon.lines.reduce((sum, line) => sum + line.cents, 0), 5349);
assert.equal(amazon.lines[0].category, 'supplies');
assert.equal(amazon.lines[1].category, 'personal');
assert.equal(amazon.status, 'confirmed');
assert.equal(amazon.date, '2026-11-30');

// Shipping the items don't explain is folded in; a big mismatch asks for a check.
const off = linesFromReading({ is_receipt: true, vendor: 'Shop', date: null, total: 100, tax: 0, confidence: 'high', unsure_about: '', items: [{ description: 'Polish', amount: 40, category: 'supplies' }] }, '2026-12-13');
assert.equal(off.totalCents, 10000);
assert.equal(off.status, 'review');
assert.equal(off.date, '2026-12-13', 'no date on the receipt uses today');
const unknownCategory = linesFromReading({ is_receipt: true, vendor: 'X', date: '2026-01-02', total: 5, tax: 0, confidence: 'low', unsure_about: 'Blurry', items: [{ description: 'Thing', amount: 5, category: 'nonsense' }] }, '2026-12-13');
assert.equal(unknownCategory.lines[0].category, 'other');
assert.match(unknownCategory.reviewReason, /Blurry/);

assert.throws(() => parseExpenseDraft({ date: '2026-02-30x', vendor: 'A', lines: [{ cents: 100, category: 'supplies' }] }), /invalid_date/);
assert.throws(() => parseExpenseDraft({ date: '2026-02-03', vendor: 'A', lines: [{ cents: 100, category: 'bogus' }] }), /invalid_line/);
assert.equal(parseExpenseDraft({ date: '2026-02-03', vendor: 'A', lines: [{ cents: 100, category: 'supplies' }, { cents: 250, category: 'personal' }] }).totalCents, 350);

// Recurring: a 31st posts on the last day of short months; yearly posts once a year; end dates stop it.
assert.deepEqual(recurringDates({ frequency: 'monthly', day: 31, month: null, startDate: '2026-01-31', endDate: null }, '2026-04-15'), ['2026-01-31', '2026-02-28', '2026-03-31']);
assert.deepEqual(recurringDates({ frequency: 'yearly', day: 5, month: 3, startDate: '2025-03-05', endDate: null }, '2026-12-01'), ['2025-03-05', '2026-03-05']);
assert.deepEqual(recurringDates({ frequency: 'monthly', day: 1, month: null, startDate: '2026-01-01', endDate: '2026-02-15' }, '2026-06-01'), ['2026-01-01', '2026-02-01']);

assert.equal(mileageRate('2026'), 725);
assert.equal(mileageRate('2027'), 725, 'an unknown year uses the latest rate');
assert.equal(mileageRate('2026', { 2026: 730 }), 730);
assert.equal(mileageCents(100, 725), 7250);
assert.equal(metersToMiles(16093.44), 10);

const summary = yearSummary({
  year: '2026', rateTenths: 725, revenueByMonth: { '2026-03': 100000 },
  expenses: [
    { date: '2026-03-02', status: 'confirmed', lines: [{ cents: 5000, category: 'supplies' }, { cents: 2000, category: 'personal' }] },
    { date: '2026-03-03', status: 'review', lines: [{ cents: 4000, category: 'vehicle' }] },
    { date: '2026-03-04', status: 'confirmed', lines: [{ cents: 3000, category: 'meals' }] },
    { date: '2025-12-31', status: 'confirmed', lines: [{ cents: 9999, category: 'supplies' }] },
  ],
  trips: [{ date: '2026-03-02', kind: 'jobs', miles: 30, manualMiles: null }, { date: '2026-03-05', kind: 'errand', miles: 10, manualMiles: 12 }],
});
assert.equal(summary.miles, 42);
assert.equal(summary.mileageCents, 3045);
assert.equal(summary.expenseCents, 8000, 'gas and personal are left out; meals count in full as spending');
assert.equal(summary.deductionsCents, 3045 + 5000 + 1500, 'meals count at half on Schedule C');
assert.equal(summary.profitCents, 100000 - 9545);
assert.equal(summary.review, 1);
assert.deepEqual(summary.scheduleC.map(row => row.line), ['9', '22', '24b']);
console.log('expense checks passed');

// Stripe fees: one line per transaction that cost something, grouped by Eastern day.
{
  const { stripeFeeDays } = require('../functions/lib/expense-model.js');
  const { easternDate } = require('../functions/lib/appointment-booking.js');
  const at = iso => Math.floor(Date.parse(iso) / 1000);
  const days = stripeFeeDays([
    { id: 'txn_2', type: 'charge', amount: 30000, fee: 900, currency: 'usd', created: at('2026-12-14T15:00:00Z'), description: "Nieman's Detailing invoice 1042" },
    { id: 'txn_1', type: 'payment', amount: 5000, fee: 175, currency: 'usd', created: at('2026-12-14T14:00:00Z'), description: null },
    // 11:30 PM Eastern on the 14th is still the 14th.
    { id: 'txn_3', type: 'charge', amount: 10000, fee: 320, currency: 'usd', created: at('2026-12-15T04:30:00Z'), description: "Nieman's Detailing gift card" },
    { id: 'txn_4', type: 'refund', amount: -5000, fee: 0, currency: 'usd', created: at('2026-12-15T16:00:00Z') },
    { id: 'txn_5', type: 'stripe_fee', amount: -50, fee: 0, currency: 'usd', created: at('2026-12-15T17:00:00Z'), description: 'Radar fee' },
    { id: 'txn_6', type: 'payout', amount: -20000, fee: 300, currency: 'usd', created: at('2026-12-15T18:00:00Z') },
    { id: 'txn_7', type: 'charge', amount: 1000, fee: 59, currency: 'eur', created: at('2026-12-15T18:00:00Z') },
  ], easternDate);
  assert.deepEqual([...days.keys()], ['2026-12-14', '2026-12-15']);
  const dec14 = days.get('2026-12-14');
  assert.deepEqual(dec14.map(line => line.cents), [175, 900, 320], 'oldest first, the late-night payment counts on the 14th');
  assert.equal(dec14[0].description, 'Fee on $50.00 payment');
  assert.equal(dec14[1].description, 'Fee on $300.00 payment · invoice 1042');
  assert(dec14.every(line => line.category === 'fees'));
  assert.deepEqual(days.get('2026-12-15').map(line => [line.description, line.cents]), [['Radar fee', 50], ['Instant payout fee ($200.00)', 300]],
    'refunds with no fee and other currencies add nothing');
}
console.log('stripe fee checks passed');
