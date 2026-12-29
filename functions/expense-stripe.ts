// Stripe fees as expenses, with nothing to type. Once a day the fees Stripe took (on deposits, balances,
// invoices and gift cards alike, plus any of Stripe's own charges) become one "Stripe" expense per day under
// Payment fees. The first run fills in the year so far. An expense the owner edits or deletes is left alone.
import type { Firestore } from "firebase-admin/firestore";
import { logger } from "firebase-functions";
import { easternDate } from "./appointment-booking";
import { stripeBalancePage, stripeConfig } from "./appointment-stripe";
import { stripeFeeDays, type ExpenseRecord, type StripeBalanceTransaction } from "./expense-model";

export const stripeFeeStateRef = (db: Firestore) => db.collection("expenseSettings").doc("stripeFees");
export const stripeFeeExpenseId = (date: string) => `stripe-fees-${date}`;
type StripeFeeState = { through?: number; skipped?: string[]; lastError?: string | null; checkedAt?: number };

// Each run looks back three days past the last one, so a payment Stripe records late still counts.
const OVERLAP = 3 * 86_400;
const MAX_PAGES = 60;

export async function syncStripeFees(db: Firestore, now = Date.now(), fetchPage = stripeBalancePage) {
  const config = await stripeConfig();
  if (!config) return { days: 0, skipped: "not_configured" as const };
  const stateRef = stripeFeeStateRef(db);
  const state = ((await stateRef.get()).data() ?? {}) as StripeFeeState;
  const nowSeconds = Math.floor(now / 1000);
  const yearStart = Math.floor(Date.parse(`${easternDate(now).slice(0, 4)}-01-01T05:00:00Z`) / 1000);
  // Start at the beginning of an Eastern day, so every day touched is worked out from all of its payments.
  const from = typeof state.through === "number" ? state.through - OVERLAP : yearStart;
  const since = Math.floor(Date.parse(`${easternDate(from * 1000)}T00:00:00-05:00`) / 1000) - 3600;
  const transactions: StripeBalanceTransaction[] = [];
  try {
    let after: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await fetchPage(config, { since, until: nowSeconds, after });
      transactions.push(...result.data);
      if (!result.has_more || !result.data.length) break;
      after = result.data[result.data.length - 1].id;
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    logger.warn("Stripe fees not read", { detail });
    await stateRef.set({ lastError: detail.slice(0, 200), checkedAt: now }, { merge: true });
    return { days: 0, skipped: "stripe_error" as const };
  }
  const firstDay = easternDate(from * 1000);
  const days = [...stripeFeeDays(transactions, easternDate)].filter(([date]) => date >= firstDay);
  const skipped = new Set(state.skipped ?? []);
  let written = 0;
  for (const [date, lines] of days) {
    if (skipped.has(date)) continue;
    const ref = db.collection("expenses").doc(stripeFeeExpenseId(date));
    const existing = (await ref.get()).data() as ExpenseRecord | undefined;
    // The owner changed this one by hand: theirs stands.
    if (existing && existing.stripeSyncedAt !== existing.updatedAt) continue;
    const totalCents = lines.reduce((sum, line) => sum + line.cents, 0);
    if (totalCents <= 0) {
      if (existing) await ref.delete();
      continue;
    }
    if (existing && existing.totalCents === totalCents && JSON.stringify(existing.lines) === JSON.stringify(lines)) continue;
    const expense: ExpenseRecord = {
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
