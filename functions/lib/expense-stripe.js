"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.stripeFeeExpenseId = exports.stripeFeeStateRef = void 0;
exports.syncStripeFees = syncStripeFees;
const firebase_functions_1 = require("firebase-functions");
const appointment_booking_1 = require("./appointment-booking");
const appointment_stripe_1 = require("./appointment-stripe");
const expense_model_1 = require("./expense-model");
const stripeFeeStateRef = (db) => db.collection("expenseSettings").doc("stripeFees");
exports.stripeFeeStateRef = stripeFeeStateRef;
const stripeFeeExpenseId = (date) => `stripe-fees-${date}`;
exports.stripeFeeExpenseId = stripeFeeExpenseId;
// Each run looks back three days past the last one, so a payment Stripe records late still counts.
const OVERLAP = 3 * 86400;
const MAX_PAGES = 60;
async function syncStripeFees(db, now = Date.now(), fetchPage = appointment_stripe_1.stripeBalancePage) {
    const config = await (0, appointment_stripe_1.stripeConfig)();
    if (!config)
        return { days: 0, skipped: "not_configured" };
    const stateRef = (0, exports.stripeFeeStateRef)(db);
    const state = ((await stateRef.get()).data() ?? {});
    const nowSeconds = Math.floor(now / 1000);
    const yearStart = Math.floor(Date.parse(`${(0, appointment_booking_1.easternDate)(now).slice(0, 4)}-01-01T05:00:00Z`) / 1000);
    // Start at the beginning of an Eastern day, so every day touched is worked out from all of its payments.
    const from = typeof state.through === "number" ? state.through - OVERLAP : yearStart;
    const since = Math.floor(Date.parse(`${(0, appointment_booking_1.easternDate)(from * 1000)}T00:00:00-05:00`) / 1000) - 3600;
    const transactions = [];
    try {
        let after;
        for (let page = 0; page < MAX_PAGES; page++) {
            const result = await fetchPage(config, { since, until: nowSeconds, after });
            transactions.push(...result.data);
            if (!result.has_more || !result.data.length)
                break;
            after = result.data[result.data.length - 1].id;
        }
    }
    catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        firebase_functions_1.logger.warn("Stripe fees not read", { detail });
        await stateRef.set({ lastError: detail.slice(0, 200), checkedAt: now }, { merge: true });
        return { days: 0, skipped: "stripe_error" };
    }
    const firstDay = (0, appointment_booking_1.easternDate)(from * 1000);
    const days = [...(0, expense_model_1.stripeFeeDays)(transactions, appointment_booking_1.easternDate)].filter(([date]) => date >= firstDay);
    const skipped = new Set(state.skipped ?? []);
    let written = 0;
    for (const [date, lines] of days) {
        if (skipped.has(date))
            continue;
        const ref = db.collection("expenses").doc((0, exports.stripeFeeExpenseId)(date));
        const existing = (await ref.get()).data();
        // The owner changed this one by hand: theirs stands.
        if (existing && existing.stripeSyncedAt !== existing.updatedAt)
            continue;
        const totalCents = lines.reduce((sum, line) => sum + line.cents, 0);
        if (totalCents <= 0) {
            if (existing)
                await ref.delete();
            continue;
        }
        if (existing && existing.totalCents === totalCents && JSON.stringify(existing.lines) === JSON.stringify(lines))
            continue;
        const expense = {
            date, vendor: "Stripe", totalCents, taxCents: 0, lines, note: "Fees Stripe took from card payments, added automatically.",
            source: "stripe", status: "confirmed", receipt: null, recurringId: null,
            stripeSyncedAt: now, createdAt: existing?.createdAt ?? now, updatedAt: now, createdBy: "stripe",
        };
        await ref.set(expense);
        written += 1;
    }
    await stateRef.set({ through: nowSeconds, lastError: null, checkedAt: now }, { merge: true });
    return { days: written, transactions: transactions.length };
}
