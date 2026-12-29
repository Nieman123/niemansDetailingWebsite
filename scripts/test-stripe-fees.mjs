// Stripe fee expenses against the Firestore emulator, with Stripe's answers faked. Run inside `firebase emulators:exec`.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import admin from 'firebase-admin';

const projectId = process.env.GCLOUD_PROJECT;
assert(projectId?.startsWith('demo-') && process.env.FIRESTORE_EMULATOR_HOST, 'Run inside the Firebase Emulator Suite with a demo project.');
process.env.FUNCTIONS_EMULATOR = 'true';
process.env.APPOINTMENT_STRIPE_CONFIG = JSON.stringify({ secretKey: 'sk_test_fake', webhookSecret: 'whsec_fake' });
if (!admin.apps.length) admin.initializeApp({ projectId });
const db = admin.firestore();
const require = createRequire(import.meta.url);
const { syncStripeFees, stripeFeeStateRef } = require('../functions/lib/expense-stripe.js');

const at = iso => Math.floor(Date.parse(iso) / 1000);
let transactions = [
  { id: 'txn_a', type: 'charge', amount: 30000, fee: 900, currency: 'usd', created: at('2026-12-14T15:00:00Z'), description: 'Invoice 1042' },
  { id: 'txn_b', type: 'charge', amount: 10000, fee: 320, currency: 'usd', created: at('2026-12-15T15:00:00Z'), description: 'Gift card' },
  { id: 'txn_c', type: 'refund', amount: -10000, fee: 0, currency: 'usd', created: at('2026-12-15T16:00:00Z') },
];
const asked = [];
// Pages of one, so paging is exercised.
const fetchPage = async (config, { since, until, after }) => {
  asked.push({ since, until });
  const rows = transactions.filter(row => row.created >= since && row.created < until).sort((a, b) => b.created - a.created);
  const start = after ? rows.findIndex(row => row.id === after) + 1 : 0;
  return { data: rows.slice(start, start + 1), has_more: start + 1 < rows.length };
};
const expense = async date => (await db.collection('expenses').doc(`stripe-fees-${date}`).get()).data();

// The first run fills in the year so far.
const first = await syncStripeFees(db, Date.parse('2026-12-16T11:00:00Z'), fetchPage);
assert.equal(first.days, 2);
assert.equal(asked[0].since <= at('2026-01-01T05:00:00Z'), true, 'starts at the beginning of the year');
assert.equal((await expense('2026-12-14')).totalCents, 900);
assert.equal((await expense('2026-12-14')).lines[0].category, 'fees');
assert.equal((await expense('2026-12-14')).vendor, 'Stripe');
assert.equal((await expense('2026-12-15')).totalCents, 320, 'a refund adds no fee');

// The owner edits the 14th and deletes the 15th; a later run leaves both alone and adds the new day.
await db.collection('expenses').doc('stripe-fees-2026-12-14').update({ note: 'Checked', updatedAt: Date.parse('2026-12-16T12:00:00Z') });
await db.collection('expenses').doc('stripe-fees-2026-12-15').delete();
await stripeFeeStateRef(db).set({ skipped: admin.firestore.FieldValue.arrayUnion('2026-12-15') }, { merge: true });
transactions = [...transactions,
  { id: 'txn_d', type: 'charge', amount: 2000, fee: 88, currency: 'usd', created: at('2026-12-14T20:00:00Z') },
  { id: 'txn_e', type: 'charge', amount: 40000, fee: 1190, currency: 'usd', created: at('2026-12-16T18:00:00Z') }];
asked.length = 0;
const second = await syncStripeFees(db, Date.parse('2026-12-17T11:00:00Z'), fetchPage);
assert.equal(second.days, 1);
assert(asked[0].since > at('2026-12-01T00:00:00Z'), 'later runs only look back a few days');
assert.equal((await expense('2026-12-14')).totalCents, 900, "the owner's edit stands");
assert.equal(await expense('2026-12-15'), undefined, 'a deleted day stays deleted');
assert.equal((await expense('2026-12-16')).totalCents, 1190);

// Running again with nothing new changes nothing.
assert.equal((await syncStripeFees(db, Date.parse('2026-12-17T12:00:00Z'), fetchPage)).days, 0);

// A Stripe error is noted and nothing breaks.
const failed = await syncStripeFees(db, Date.parse('2026-12-18T11:00:00Z'), async () => { throw new Error('stripe_request_403:permission:Balance read'); });
assert.equal(failed.skipped, 'stripe_error');
assert.match((await stripeFeeStateRef(db).get()).get('lastError'), /403/);

console.log('PASS: Stripe fee expenses.');
