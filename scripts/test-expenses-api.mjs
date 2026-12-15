// Expense and mileage API checks against the Firebase emulators. Run inside `firebase emulators:exec`.
// Receipt reading (Claude) and route lookups (Google) need real credentials, so they're covered by the
// unit checks in test-expenses.mjs; here they must fail cleanly.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import admin from 'firebase-admin';

const projectId = process.env.GCLOUD_PROJECT;
assert(projectId?.startsWith('demo-') && process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST,
  'Run inside the Firebase Emulator Suite with a demo project.');
if (!admin.apps.length) admin.initializeApp({ projectId });
const db = admin.firestore();
const origin = 'http://127.0.0.1:5010';
const apiBase = process.env.EXPENSE_API_BASE ?? origin;

async function signUp() {
  const response = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-key`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `${randomUUID()}@example.test`, password: 'emulator-test-password', returnSecureToken: true }),
  });
  assert.equal(response.status, 200);
  return response.json();
}
async function post(action, data, token, headers = {}) {
  const all = { 'Content-Type': 'application/json', Origin: origin, ...headers };
  if (token) all.Authorization = `Bearer ${token}`;
  const response = await fetch(`${apiBase}/api/expenses/${action}`, { method: 'POST', headers: all, body: JSON.stringify(data), signal: AbortSignal.timeout(45_000) });
  const text = await response.text();
  let body = {};
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  return { status: response.status, ...body };
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

const owner = await signUp();
const editor = await signUp();
await db.collection('adminUsers').doc(owner.localId).set({ label: 'Expense owner' });
await db.collection('adminUsers').doc(editor.localId).set({ label: 'Editor', role: 'editor' });
const token = owner.idToken;

assert.equal((await post('overview', {})).status, 401, 'sign-in required');
assert.equal((await post('overview', {}, editor.idToken)).status, 403, 'editors cannot see expenses');

const year = String(new Date().getFullYear());
let overview = await post('overview', { year }, token);
assert.equal(overview.status, 200, JSON.stringify(overview));
assert.equal(overview.result.ai.configured, false);
assert.equal(overview.result.rateTenths >= 700, true);

// Typed-in expense with a personal line.
const saved = await post('save-expense', { date: `${year}-01-15`, vendor: 'Autogeek', note: '', lines: [
  { description: 'Polish', cents: 4599, category: 'supplies' }, { description: 'Gift', cents: 1000, category: 'personal' }] }, token);
assert.equal(saved.status, 200, JSON.stringify(saved));
assert.equal(saved.result.totalCents, 5599);
assert.equal((await post('save-expense', { date: 'nope', vendor: 'x', lines: [] }, token)).error, 'invalid_date');

// Repeating cost that started three months ago posts each month, and a deleted posting stays deleted.
const start = new Date(Date.UTC(Number(year), 0, 3)).toISOString().slice(0, 10);
overview = await post('save-recurring', { year, vendor: 'Next Insurance', category: 'insurance', cents: 4200, frequency: 'monthly', startDate: start }, token);
assert.equal(overview.status, 200, JSON.stringify(overview));
const posted = overview.result.expenses.filter(expense => expense.recurringId);
assert(posted.length >= 1, 'past months post right away');
const first = posted.find(expense => expense.date === start);
assert(first);
assert.equal((await post('delete-expense', { id: first.id }, token)).status, 200);
overview = await post('overview', { year }, token);
assert(!overview.result.expenses.some(expense => expense.id === first.id), 'a deleted posting does not come back');
const recurringId = overview.result.recurring[0].id;
overview = await post('stop-recurring', { id: recurringId, year }, token);
assert.equal(overview.result.recurring[0].endDate, overview.result.today);

// Trips: typed miles need no Google; without a home base, a lookup asks for one.
assert.equal((await post('add-trip', { date: `${year}-01-20`, destination: "Lowe's, Arden", purpose: 'Supply run' }, token)).error, 'home_required');
const trip = await post('add-trip', { date: `${year}-01-20`, destination: "Lowe's, Arden", purpose: 'Supply run', miles: 12.4 }, token);
assert.equal(trip.status, 200, JSON.stringify(trip));
assert.equal((await post('save-trip', { id: trip.result.id, miles: 13 }, token)).result.manualMiles, 13);
overview = await post('overview', { year }, token);
assert.equal(overview.result.summary.errandMiles, 13);
assert(overview.result.summary.mileageCents > 0);
assert.equal(overview.result.summary.expenseCents, 4599 + 4200 * (posted.length - 1), 'personal lines are left out');
assert.equal((await post('delete-trip', { id: trip.result.id }, token)).status, 200);

// Settings use a revision so two windows don't overwrite each other.
const settings = await post('save-settings', { year, homeAddress: '', autoMileage: true, mileageRates: { [year]: 730 }, revision: overview.result.settings.revision }, token);
assert.equal(settings.status, 200, JSON.stringify(settings));
assert.equal(settings.result.rateTenths, 730);
assert.equal((await post('save-settings', { year, homeAddress: '', revision: 'stale' }, token)).error, 'settings_updated');

// Without a key, reading a receipt says so instead of failing.
assert.equal((await post('scan', { text: 'Walmart total $5.00' }, token)).error, 'ai_not_configured');

// The Telegram webhook ignores anything without the secret.
const hook = await fetch(`${apiBase}/api/expenses/telegram`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'guess' }, body: '{"update_id":1}' });
assert.equal(hook.status, 403);

// Finishing a job queues that day's mileage; with no home base the trip says what it needs.
const jobStart = Date.parse(`${year}-02-10T15:00:00Z`);
await db.collection('appointments').doc(`expense-test-${randomUUID()}`).set({ status: 'completed', start: jobStart, end: jobStart + 3_600_000, completedAt: jobStart + 3_600_000,
  address: '1 Main St, Asheville, NC 28801', name: 'Pat Example', finalCents: 25000, service: 'Full Detail' });
let jobTrip;
for (let attempt = 0; attempt < 40 && !jobTrip?.exists; attempt++) { await wait(500); jobTrip = await db.collection('mileageTrips').doc(`jobs-${year}-02-10`).get(); }
assert(jobTrip.exists, 'the finished job made a trip');
assert.equal(jobTrip.get('status'), 'needs_home');
assert.equal(jobTrip.get('purpose'), 'Customer job: Pat');
// A drop-off that day adds no stop: the customer brought the car.
await db.collection('appointments').doc(`expense-test-${randomUUID()}`).set({ status: 'completed', start: jobStart + 7_200_000, end: jobStart + 10_800_000, completedAt: jobStart + 10_800_000,
  address: '5 Elm St, Asheville, NC 28801', dropOff: true, dropOffAddress: '9 Home Rd, Arden, NC', name: 'Sam Dropoff', finalCents: 20000, service: 'Interior' });
const firstRun = jobTrip.get('updatedAt');
for (let attempt = 0; attempt < 40 && jobTrip.get('updatedAt') === firstRun; attempt++) { await wait(500); jobTrip = await db.collection('mileageTrips').doc(`jobs-${year}-02-10`).get(); }
assert.notEqual(jobTrip.get('updatedAt'), firstRun, 'the drop-off day was worked out again');
assert.equal(jobTrip.get('stops').length, 1, 'drop-offs are not driven to');
assert.equal(jobTrip.get('purpose'), 'Customer job: Pat');
// A backlog of older queued days (a year being filled in) must not hold up a job finished today.
const backlog = db.batch();
for (let day = 1; day <= 30; day++) {
  const date = `${Number(year) - 1}-03-${String(day).padStart(2, '0')}`;
  backlog.set(db.collection('mileageQueue').doc(date), { date, queuedAt: Date.now() - 86_400_000 });
}
await backlog.commit();
const laterStart = Date.parse(`${year}-02-11T15:00:00Z`);
await db.collection('appointments').doc(`expense-test-${randomUUID()}`).set({ status: 'completed', start: laterStart, end: laterStart + 3_600_000, completedAt: laterStart + 3_600_000,
  address: '2 Oak St, Asheville, NC 28801', name: 'Lee Later', finalCents: 18000, service: 'Full Detail' });
let laterTrip;
for (let attempt = 0; attempt < 40 && !laterTrip?.exists; attempt++) { await wait(500); laterTrip = await db.collection('mileageTrips').doc(`jobs-${year}-02-11`).get(); }
assert(laterTrip.exists, 'the newest finished job is worked out ahead of the backlog');
assert((await db.collection('mileageQueue').doc(`${Number(year) - 1}-03-01`).get()).exists, 'the oldest backlog day waits its turn');
await Promise.all((await db.collection('mileageQueue').get()).docs.map(doc => doc.ref.delete()));
overview = await post('overview', { year }, token);
assert.equal(overview.result.summary.revenueCents >= 25000, true, 'revenue comes from finished jobs');

console.log('PASS: expenses and mileage API.');
