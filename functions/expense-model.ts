// Expenses and mileage: categories, validation and the money math, kept free of Firestore so it can be unit tested.
// Money is in cents. Mileage rates are in tenths of a cent per mile (72.5¢ is 725), so they stay whole numbers.
//
// Every expense is a list of lines, each with its own category, so one Amazon order can hold shop towels (supplies)
// and something personal (left out of the totals). Sales tax on a receipt is spread across its lines, so the lines
// always add up to what was paid.

export class ExpenseError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

// Schedule C lines are a guide for organizing the year, not tax advice.
export const CATEGORIES = {
  supplies: { label: "Supplies", hint: "Chemicals, towels, pads, brushes, small tools", line: "22", lineLabel: "Supplies" },
  equipment: { label: "Big equipment", hint: "One item over $2,500, like a pressure washer or extractor", line: "13", lineLabel: "Depreciation and section 179" },
  advertising: { label: "Advertising", hint: "Google and Facebook ads, cards, signs, wraps", line: "8", lineLabel: "Advertising" },
  parking_tolls: { label: "Parking and tolls", hint: "Counted on top of the mileage rate", line: "9", lineLabel: "Car and truck expenses" },
  vehicle: { label: "Gas and vehicle upkeep", hint: "Kept for your records. The mileage rate already covers it", line: null, lineLabel: "Covered by the mileage rate" },
  fees: { label: "Payment fees", hint: "Stripe, Square and bank fees", line: "10", lineLabel: "Commissions and fees" },
  contract_labor: { label: "Contract help", hint: "Paying someone who isn't an employee", line: "11", lineLabel: "Contract labor" },
  insurance: { label: "Business insurance", hint: "Liability and garage-keepers. Not car insurance", line: "15", lineLabel: "Insurance (other than health)" },
  professional: { label: "Professional services", hint: "Tax prep, legal, bookkeeping", line: "17", lineLabel: "Legal and professional services" },
  software: { label: "Software and office", hint: "Website, apps, subscriptions, printer ink", line: "18", lineLabel: "Office expense" },
  rent: { label: "Storage or shop rent", hint: "A storage unit or shop space", line: "20b", lineLabel: "Rent or lease (other business property)" },
  repairs: { label: "Equipment repairs", hint: "Fixing a machine or tool", line: "21", lineLabel: "Repairs and maintenance" },
  licenses: { label: "Licenses and permits", hint: "Business license, registration fees", line: "23", lineLabel: "Taxes and licenses" },
  travel: { label: "Travel", hint: "Overnight trips for work, like a training course", line: "24a", lineLabel: "Travel" },
  meals: { label: "Business meals", hint: "Only half counts", line: "24b", lineLabel: "Deductible meals" },
  phone: { label: "Phone and internet", hint: "The business share of your bill", line: "25", lineLabel: "Utilities" },
  training: { label: "Training", hint: "Courses, certifications, books", line: "27a", lineLabel: "Other expenses" },
  other: { label: "Other business", hint: "Anything else for the business", line: "27a", lineLabel: "Other expenses" },
  personal: { label: "Personal", hint: "Not for the business. Left out of totals", line: null, lineLabel: "Not a business expense" },
} as const;
export type Category = keyof typeof CATEGORIES;
export const CATEGORY_KEYS = Object.keys(CATEGORIES) as Category[];
export const isCategory = (value: unknown): value is Category => typeof value === "string" && Object.prototype.hasOwnProperty.call(CATEGORIES, value);

// IRS business standard mileage rates, tenths of a cent per mile. The owner can set a year's rate in Settings.
export const IRS_MILEAGE_RATES: Record<string, number> = { "2024": 670, "2025": 700, "2026": 725 };
export function mileageRate(year: string, overrides: Record<string, number> = {}) {
  if (Number.isSafeInteger(overrides[year]) && overrides[year] > 0) return overrides[year];
  if (IRS_MILEAGE_RATES[year]) return IRS_MILEAGE_RATES[year];
  // A year the table doesn't know yet uses the latest known rate until the owner updates it.
  const known = Object.keys(IRS_MILEAGE_RATES).sort();
  return IRS_MILEAGE_RATES[known.filter(y => y <= year).at(-1) ?? known[0]];
}
export const mileageCents = (miles: number, rateTenths: number) => Math.round(miles * rateTenths / 10);
export const metersToMiles = (meters: number) => Math.round(meters / 1609.344 * 10) / 10;

export type ExpenseLine = { description: string; cents: number; category: Category };
export type ExpenseSource = "telegram" | "upload" | "manual" | "recurring" | "stripe";
export type ExpenseRecord = {
  date: string; vendor: string; totalCents: number; taxCents: number; lines: ExpenseLine[];
  note: string; source: ExpenseSource;
  // "review" means Claude wasn't sure about something on the receipt. reviewReason says what.
  status: "confirmed" | "review"; reviewReason?: string;
  receipt: { path: string; contentType: string } | null;
  recurringId?: string | null;
  // Set on the daily Stripe fee expense. While it equals updatedAt, the owner hasn't edited the expense.
  stripeSyncedAt?: number;
  createdAt: number; updatedAt: number; createdBy: string;
};

export const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
export const validDate = (value: unknown): value is string => typeof value === "string" && DATE.test(value) && !Number.isNaN(Date.parse(value + "T12:00:00Z"));
export const text = (value: unknown, max: number) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
const MAX_CENTS = 10_000_000; // $100,000 on one receipt is surely a typo

// Spreads tax across lines in proportion to their amounts, so the parts add up exactly to the tax.
export function spreadTax(lines: Array<{ cents: number }>, taxCents: number) {
  const base = lines.reduce((sum, line) => sum + Math.max(0, line.cents), 0);
  let left = taxCents;
  return lines.map((line, index) => {
    const share = index === lines.length - 1 ? left : base ? Math.round(taxCents * Math.max(0, line.cents) / base) : Math.round(taxCents / lines.length);
    left -= share;
    return line.cents + share;
  });
}

// What the admin app sends when saving or editing an expense.
export function parseExpenseDraft(body: Record<string, unknown>) {
  if (!validDate(body.date)) throw new ExpenseError(400, "invalid_date");
  const vendor = text(body.vendor, 80);
  if (!vendor) throw new ExpenseError(400, "vendor_required");
  const raw = Array.isArray(body.lines) ? body.lines : [];
  if (!raw.length || raw.length > 60) throw new ExpenseError(400, "lines_required");
  const lines: ExpenseLine[] = raw.map(item => {
    const line = (item ?? {}) as Record<string, unknown>;
    const cents = line.cents;
    if (typeof cents !== "number" || !Number.isSafeInteger(cents) || Math.abs(cents) > MAX_CENTS || !isCategory(line.category)) throw new ExpenseError(400, "invalid_line");
    return { description: text(line.description, 120) || vendor, cents, category: line.category };
  });
  const totalCents = lines.reduce((sum, line) => sum + line.cents, 0);
  if (totalCents <= 0 || totalCents > MAX_CENTS) throw new ExpenseError(400, "invalid_total");
  const taxCents = typeof body.taxCents === "number" && Number.isSafeInteger(body.taxCents) && body.taxCents >= 0 && body.taxCents < totalCents ? body.taxCents : 0;
  return { date: body.date, vendor, lines, totalCents, taxCents, note: text(body.note, 300) };
}

// Turns Claude's reading of a receipt into lines that add up to the total paid.
export type ReceiptReading = {
  is_receipt: boolean; vendor: string; date: string | null; total: number; tax: number;
  items: Array<{ description: string; amount: number; category: string }>;
  confidence: "high" | "low"; unsure_about: string;
};
export function linesFromReading(reading: ReceiptReading, fallbackDate: string) {
  const toCents = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? Math.round(value * 100) : 0;
  const totalCents = toCents(reading.total);
  let taxCents = Math.max(0, toCents(reading.tax));
  const items = (reading.items ?? []).slice(0, 60).map(item => ({
    description: text(item.description, 120) || "Item",
    cents: toCents(item.amount),
    category: isCategory(item.category) ? item.category : "other" as Category,
  })).filter(item => item.cents !== 0);
  const problems: string[] = [];
  if (reading.confidence === "low" && reading.unsure_about) problems.push(text(reading.unsure_about, 200));
  const date = validDate(reading.date) ? reading.date : fallbackDate;
  if (!validDate(reading.date)) problems.push("No date on the receipt, so it's dated the day you sent it.");
  let lines: ExpenseLine[];
  if (!items.length) {
    lines = [{ description: text(reading.vendor, 80) || "Receipt", cents: totalCents, category: "other" }];
    taxCents = 0;
  } else {
    const itemSum = items.reduce((sum, item) => sum + item.cents, 0);
    // The receipt's total wins. Whatever the items and tax don't explain (shipping, discounts, rounding) is spread across them too.
    const target = totalCents > 0 ? totalCents : itemSum + taxCents;
    const amounts = spreadTax(items, target - itemSum);
    lines = items.map((item, index) => ({ ...item, cents: amounts[index] }));
    const unexplained = Math.abs(target - itemSum - taxCents);
    if (totalCents > 0 && unexplained > Math.max(100, Math.round(totalCents * 0.05))) problems.push("The items and tax don't add up to the total, so check the split.");
  }
  const total = lines.reduce((sum, line) => sum + line.cents, 0);
  if (total <= 0) problems.push("Couldn't find the total.");
  return {
    date, vendor: text(reading.vendor, 80) || "Unknown store", lines, totalCents: total, taxCents: Math.min(taxCents, Math.max(0, total - 1)),
    status: problems.length ? "review" as const : "confirmed" as const, reviewReason: problems.join(" "),
  };
}

// ---------- Recurring costs ----------

export type RecurringExpense = {
  vendor: string; category: Category; cents: number; frequency: "monthly" | "yearly";
  // Day of the month it posts. Yearly costs also have a month (1-12).
  day: number; month: number | null; startDate: string; endDate: string | null; note: string;
  createdAt: number; updatedAt: number;
};

export function parseRecurring(body: Record<string, unknown>): Omit<RecurringExpense, "createdAt" | "updatedAt"> {
  const vendor = text(body.vendor, 80);
  if (!vendor) throw new ExpenseError(400, "vendor_required");
  if (!isCategory(body.category) || body.category === "personal") throw new ExpenseError(400, "invalid_category");
  const cents = body.cents;
  if (typeof cents !== "number" || !Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_CENTS) throw new ExpenseError(400, "invalid_total");
  const frequency = body.frequency === "yearly" ? "yearly" : body.frequency === "monthly" ? "monthly" : null;
  if (!frequency) throw new ExpenseError(400, "invalid_frequency");
  if (!validDate(body.startDate)) throw new ExpenseError(400, "invalid_date");
  const endDate = body.endDate ? body.endDate : null;
  if (endDate !== null && (!validDate(endDate) || endDate < (body.startDate as string))) throw new ExpenseError(400, "invalid_end_date");
  const start = body.startDate as string;
  return { vendor, category: body.category, cents, frequency, day: Number(start.slice(8, 10)), month: frequency === "yearly" ? Number(start.slice(5, 7)) : null,
    startDate: start, endDate, note: text(body.note, 200) };
}

const lastDayOf = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();
// The dates a recurring cost falls on from its start through `today`. A 31st posts on the last day of shorter months.
export function recurringDates(item: Pick<RecurringExpense, "frequency" | "day" | "month" | "startDate" | "endDate">, today: string) {
  const dates: string[] = [];
  const end = item.endDate && item.endDate < today ? item.endDate : today;
  let year = Number(item.startDate.slice(0, 4));
  let month = item.frequency === "yearly" ? item.month ?? Number(item.startDate.slice(5, 7)) : Number(item.startDate.slice(5, 7));
  for (let guard = 0; guard < 400; guard++) {
    const date = `${year}-${String(month).padStart(2, "0")}-${String(Math.min(item.day, lastDayOf(year, month))).padStart(2, "0")}`;
    if (date > end) break;
    if (date >= item.startDate) dates.push(date);
    if (item.frequency === "yearly") year += 1;
    else if (month === 12) { month = 1; year += 1; } else month += 1;
  }
  return dates;
}

// ---------- Mileage ----------

export type TripStop = { appointmentId: string; name: string; address: string };
export type MileageTrip = {
  date: string;
  // "jobs" is the automatic trip for a day of jobs. "errand" is a supply run or other trip the owner added.
  kind: "jobs" | "errand";
  purpose: string;
  stops: TripStop[];
  destination?: string;
  // Driving miles found by Google, and the owner's own number if they changed it. manualMiles wins.
  miles: number | null; manualMiles?: number | null;
  status: "ok" | "pending" | "needs_home" | "routing_off" | "failed";
  problem?: string;
  // The home base the automatic trip was worked out from, so a new home base redoes it.
  homeAddress?: string;
  roundTrip?: boolean;
  createdAt: number; updatedAt: number;
};
export const tripMiles = (trip: Pick<MileageTrip, "miles" | "manualMiles">) =>
  typeof trip.manualMiles === "number" ? trip.manualMiles : typeof trip.miles === "number" ? trip.miles : 0;

// ---------- Year summary ----------

export type SummaryInput = {
  year: string;
  expenses: Array<Pick<ExpenseRecord, "date" | "lines" | "status">>;
  trips: Array<Pick<MileageTrip, "date" | "kind" | "miles" | "manualMiles">>;
  revenueByMonth: Record<string, number>;
  rateTenths: number;
};

export function yearSummary(input: SummaryInput) {
  const months = Array.from({ length: 12 }, (_, index) => `${input.year}-${String(index + 1).padStart(2, "0")}`);
  const byMonth = new Map(months.map(month => [month, { month, revenueCents: input.revenueByMonth[month] ?? 0, expenseCents: 0, miles: 0, mileageCents: 0 }]));
  const byCategory = new Map<Category, number>();
  let review = 0;
  for (const expense of input.expenses) {
    if (!expense.date.startsWith(input.year)) continue;
    if (expense.status === "review") review += 1;
    for (const line of expense.lines) {
      byCategory.set(line.category, (byCategory.get(line.category) ?? 0) + line.cents);
      if (deductible(line.category)) byMonth.get(expense.date.slice(0, 7))!.expenseCents += line.cents;
    }
  }
  let jobMiles = 0, errandMiles = 0;
  for (const trip of input.trips) {
    if (!trip.date.startsWith(input.year)) continue;
    const miles = tripMiles(trip);
    if (trip.kind === "jobs") jobMiles += miles; else errandMiles += miles;
    byMonth.get(trip.date.slice(0, 7))!.miles += miles;
  }
  for (const month of byMonth.values()) {
    month.miles = Math.round(month.miles * 10) / 10;
    month.mileageCents = mileageCents(month.miles, input.rateTenths);
  }
  const miles = Math.round((jobMiles + errandMiles) * 10) / 10;
  const mileage = mileageCents(miles, input.rateTenths);
  // Schedule C lines: line 9 is the mileage deduction plus parking and tolls; meals count at half.
  const lines = new Map<string, { line: string; label: string; cents: number; categories: string[] }>();
  const addLine = (line: string, label: string, cents: number, category: string) => {
    const row = lines.get(line) ?? { line, label, cents: 0, categories: [] };
    row.cents += cents;
    if (!row.categories.includes(category)) row.categories.push(category);
    lines.set(line, row);
  };
  if (mileage) addLine("9", "Car and truck expenses", mileage, `Mileage: ${miles.toLocaleString("en-US")} miles at ${input.rateTenths / 10}¢`);
  for (const [category, cents] of byCategory) {
    const info = CATEGORIES[category];
    if (!info.line || !cents) continue;
    addLine(info.line, info.lineLabel, category === "meals" ? Math.round(cents / 2) : cents, info.label);
  }
  const deductions = [...lines.values()].reduce((sum, row) => sum + row.cents, 0);
  const revenueCents = [...byMonth.values()].reduce((sum, month) => sum + month.revenueCents, 0);
  const expenseCents = [...byMonth.values()].reduce((sum, month) => sum + month.expenseCents, 0);
  return {
    year: input.year, revenueCents, expenseCents, miles, jobMiles: Math.round(jobMiles * 10) / 10, errandMiles: Math.round(errandMiles * 10) / 10,
    mileageCents: mileage, rateTenths: input.rateTenths, deductionsCents: deductions, profitCents: revenueCents - deductions, review,
    categories: CATEGORY_KEYS.filter(key => byCategory.get(key)).map(key => ({ key, label: CATEGORIES[key].label, cents: byCategory.get(key)!, counted: deductible(key) })),
    scheduleC: [...lines.values()].sort((a, b) => lineOrder(a.line) - lineOrder(b.line)),
    months: [...byMonth.values()],
  };
}
// Gas and upkeep are covered by the mileage rate, and personal lines aren't business costs.
export const deductible = (category: Category) => CATEGORIES[category].line !== null;
const lineOrder = (line: string) => parseFloat(line) + (/[a-z]$/.test(line) ? (line.charCodeAt(line.length - 1) - 96) / 100 : 0);

// ---------- Stripe fees ----------

// The parts of a Stripe balance transaction that fees are worked out from.
export type StripeBalanceTransaction = {
  id: string; type: string; amount: number; fee: number; currency: string; created: number; description?: string | null;
};
// Stripe charges for its own products (Billing, Radar, Tax, currency conversion) as transactions of their own.
const STRIPE_CHARGE_TYPES = new Set(["stripe_fee", "stripe_fx_fee"]);
const dollars = (cents: number) => `$${(Math.abs(cents) / 100).toFixed(2)}`;

// One fee line per Stripe transaction that cost something, grouped by the Eastern day it happened.
// Card processing fees come on the payment itself; a returned fee (a won dispute) is a negative line.
export function stripeFeeDays(transactions: StripeBalanceTransaction[], dayOf: (ms: number) => string) {
  const days = new Map<string, ExpenseLine[]>();
  for (const item of [...transactions].sort((a, b) => a.created - b.created || a.id.localeCompare(b.id))) {
    if (item.currency !== "usd") continue;
    const own = STRIPE_CHARGE_TYPES.has(item.type);
    const cents = own ? -item.amount : item.fee;
    if (!Number.isInteger(cents) || cents === 0) continue;
    // Payment descriptions start with the business name ("Nieman's Detailing invoice 1042"), which says nothing here.
    const what = text(item.description, 90).replace(/^Nieman['’]s Detailing\s+/i, "");
    const description = own ? (what || "Stripe service fee")
      : item.type === "payout" ? `Instant payout fee (${dollars(item.amount)})`
        : item.type === "charge" || item.type === "payment" ? `Fee on ${dollars(item.amount)} payment${what ? ` · ${what}` : ""}`
          : `${what || item.type.replace(/_/g, " ")} (Stripe fee)`;
    const date = dayOf(item.created * 1000);
    days.set(date, [...(days.get(date) ?? []), { description: description.slice(0, 120), cents, category: "fees" }]);
  }
  return days;
}
