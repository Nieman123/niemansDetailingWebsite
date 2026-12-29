"use strict";
// Expenses and mileage: categories, validation and the money math, kept free of Firestore so it can be unit tested.
// Money is in cents. Mileage rates are in tenths of a cent per mile (72.5¢ is 725), so they stay whole numbers.
//
// Every expense is a list of lines, each with its own category, so one Amazon order can hold shop towels (supplies)
// and something personal (left out of the totals). Sales tax on a receipt is spread across its lines, so the lines
// always add up to what was paid.
Object.defineProperty(exports, "__esModule", { value: true });
exports.deductible = exports.tripMiles = exports.text = exports.validDate = exports.DATE = exports.metersToMiles = exports.mileageCents = exports.IRS_MILEAGE_RATES = exports.isCategory = exports.CATEGORY_KEYS = exports.CATEGORIES = exports.ExpenseError = void 0;
exports.mileageRate = mileageRate;
exports.spreadTax = spreadTax;
exports.parseExpenseDraft = parseExpenseDraft;
exports.linesFromReading = linesFromReading;
exports.parseRecurring = parseRecurring;
exports.recurringDates = recurringDates;
exports.yearSummary = yearSummary;
exports.stripeFeeDays = stripeFeeDays;
class ExpenseError extends Error {
    constructor(status, code) {
        super(code);
        this.status = status;
        this.code = code;
    }
}
exports.ExpenseError = ExpenseError;
// Schedule C lines are a guide for organizing the year, not tax advice.
exports.CATEGORIES = {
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
};
exports.CATEGORY_KEYS = Object.keys(exports.CATEGORIES);
const isCategory = (value) => typeof value === "string" && Object.prototype.hasOwnProperty.call(exports.CATEGORIES, value);
exports.isCategory = isCategory;
// IRS business standard mileage rates, tenths of a cent per mile. The owner can set a year's rate in Settings.
exports.IRS_MILEAGE_RATES = { "2024": 670, "2025": 700, "2026": 725 };
function mileageRate(year, overrides = {}) {
    if (Number.isSafeInteger(overrides[year]) && overrides[year] > 0)
        return overrides[year];
    if (exports.IRS_MILEAGE_RATES[year])
        return exports.IRS_MILEAGE_RATES[year];
    // A year the table doesn't know yet uses the latest known rate until the owner updates it.
    const known = Object.keys(exports.IRS_MILEAGE_RATES).sort();
    return exports.IRS_MILEAGE_RATES[known.filter(y => y <= year).at(-1) ?? known[0]];
}
const mileageCents = (miles, rateTenths) => Math.round(miles * rateTenths / 10);
exports.mileageCents = mileageCents;
const metersToMiles = (meters) => Math.round(meters / 1609.344 * 10) / 10;
exports.metersToMiles = metersToMiles;
exports.DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const validDate = (value) => typeof value === "string" && exports.DATE.test(value) && !Number.isNaN(Date.parse(value + "T12:00:00Z"));
exports.validDate = validDate;
const text = (value, max) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
exports.text = text;
const MAX_CENTS = 10000000; // $100,000 on one receipt is surely a typo
// Spreads tax across lines in proportion to their amounts, so the parts add up exactly to the tax.
function spreadTax(lines, taxCents) {
    const base = lines.reduce((sum, line) => sum + Math.max(0, line.cents), 0);
    let left = taxCents;
    return lines.map((line, index) => {
        const share = index === lines.length - 1 ? left : base ? Math.round(taxCents * Math.max(0, line.cents) / base) : Math.round(taxCents / lines.length);
        left -= share;
        return line.cents + share;
    });
}
// What the admin app sends when saving or editing an expense.
function parseExpenseDraft(body) {
    if (!(0, exports.validDate)(body.date))
        throw new ExpenseError(400, "invalid_date");
    const vendor = (0, exports.text)(body.vendor, 80);
    if (!vendor)
        throw new ExpenseError(400, "vendor_required");
    const raw = Array.isArray(body.lines) ? body.lines : [];
    if (!raw.length || raw.length > 60)
        throw new ExpenseError(400, "lines_required");
    const lines = raw.map(item => {
        const line = (item ?? {});
        const cents = line.cents;
        if (typeof cents !== "number" || !Number.isSafeInteger(cents) || Math.abs(cents) > MAX_CENTS || !(0, exports.isCategory)(line.category))
            throw new ExpenseError(400, "invalid_line");
        return { description: (0, exports.text)(line.description, 120) || vendor, cents, category: line.category };
    });
    const totalCents = lines.reduce((sum, line) => sum + line.cents, 0);
    if (totalCents <= 0 || totalCents > MAX_CENTS)
        throw new ExpenseError(400, "invalid_total");
    const taxCents = typeof body.taxCents === "number" && Number.isSafeInteger(body.taxCents) && body.taxCents >= 0 && body.taxCents < totalCents ? body.taxCents : 0;
    return { date: body.date, vendor, lines, totalCents, taxCents, note: (0, exports.text)(body.note, 300) };
}
function linesFromReading(reading, fallbackDate) {
    const toCents = (value) => typeof value === "number" && Number.isFinite(value) ? Math.round(value * 100) : 0;
    const totalCents = toCents(reading.total);
    let taxCents = Math.max(0, toCents(reading.tax));
    const items = (reading.items ?? []).slice(0, 60).map(item => ({
        description: (0, exports.text)(item.description, 120) || "Item",
        cents: toCents(item.amount),
        category: (0, exports.isCategory)(item.category) ? item.category : "other",
    })).filter(item => item.cents !== 0);
    const problems = [];
    if (reading.confidence === "low" && reading.unsure_about)
        problems.push((0, exports.text)(reading.unsure_about, 200));
    const date = (0, exports.validDate)(reading.date) ? reading.date : fallbackDate;
    if (!(0, exports.validDate)(reading.date))
        problems.push("No date on the receipt, so it's dated the day you sent it.");
    let lines;
    if (!items.length) {
        lines = [{ description: (0, exports.text)(reading.vendor, 80) || "Receipt", cents: totalCents, category: "other" }];
        taxCents = 0;
    }
    else {
        const itemSum = items.reduce((sum, item) => sum + item.cents, 0);
        // The receipt's total wins. Whatever the items and tax don't explain (shipping, discounts, rounding) is spread across them too.
        const target = totalCents > 0 ? totalCents : itemSum + taxCents;
        const amounts = spreadTax(items, target - itemSum);
        lines = items.map((item, index) => ({ ...item, cents: amounts[index] }));
        const unexplained = Math.abs(target - itemSum - taxCents);
        if (totalCents > 0 && unexplained > Math.max(100, Math.round(totalCents * 0.05)))
            problems.push("The items and tax don't add up to the total, so check the split.");
    }
    const total = lines.reduce((sum, line) => sum + line.cents, 0);
    if (total <= 0)
        problems.push("Couldn't find the total.");
    return {
        date, vendor: (0, exports.text)(reading.vendor, 80) || "Unknown store", lines, totalCents: total, taxCents: Math.min(taxCents, Math.max(0, total - 1)),
        status: problems.length ? "review" : "confirmed", reviewReason: problems.join(" "),
    };
}
function parseRecurring(body) {
    const vendor = (0, exports.text)(body.vendor, 80);
    if (!vendor)
        throw new ExpenseError(400, "vendor_required");
    if (!(0, exports.isCategory)(body.category) || body.category === "personal")
        throw new ExpenseError(400, "invalid_category");
    const cents = body.cents;
    if (typeof cents !== "number" || !Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_CENTS)
        throw new ExpenseError(400, "invalid_total");
    const frequency = body.frequency === "yearly" ? "yearly" : body.frequency === "monthly" ? "monthly" : null;
    if (!frequency)
        throw new ExpenseError(400, "invalid_frequency");
    if (!(0, exports.validDate)(body.startDate))
        throw new ExpenseError(400, "invalid_date");
    const endDate = body.endDate ? body.endDate : null;
    if (endDate !== null && (!(0, exports.validDate)(endDate) || endDate < body.startDate))
        throw new ExpenseError(400, "invalid_end_date");
    const start = body.startDate;
    return { vendor, category: body.category, cents, frequency, day: Number(start.slice(8, 10)), month: frequency === "yearly" ? Number(start.slice(5, 7)) : null,
        startDate: start, endDate, note: (0, exports.text)(body.note, 200) };
}
const lastDayOf = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();
// The dates a recurring cost falls on from its start through `today`. A 31st posts on the last day of shorter months.
function recurringDates(item, today) {
    const dates = [];
    const end = item.endDate && item.endDate < today ? item.endDate : today;
    let year = Number(item.startDate.slice(0, 4));
    let month = item.frequency === "yearly" ? item.month ?? Number(item.startDate.slice(5, 7)) : Number(item.startDate.slice(5, 7));
    for (let guard = 0; guard < 400; guard++) {
        const date = `${year}-${String(month).padStart(2, "0")}-${String(Math.min(item.day, lastDayOf(year, month))).padStart(2, "0")}`;
        if (date > end)
            break;
        if (date >= item.startDate)
            dates.push(date);
        if (item.frequency === "yearly")
            year += 1;
        else if (month === 12) {
            month = 1;
            year += 1;
        }
        else
            month += 1;
    }
    return dates;
}
const tripMiles = (trip) => typeof trip.manualMiles === "number" ? trip.manualMiles : typeof trip.miles === "number" ? trip.miles : 0;
exports.tripMiles = tripMiles;
function yearSummary(input) {
    const months = Array.from({ length: 12 }, (_, index) => `${input.year}-${String(index + 1).padStart(2, "0")}`);
    const byMonth = new Map(months.map(month => [month, { month, revenueCents: input.revenueByMonth[month] ?? 0, expenseCents: 0, miles: 0, mileageCents: 0 }]));
    const byCategory = new Map();
    let review = 0;
    for (const expense of input.expenses) {
        if (!expense.date.startsWith(input.year))
            continue;
        if (expense.status === "review")
            review += 1;
        for (const line of expense.lines) {
            byCategory.set(line.category, (byCategory.get(line.category) ?? 0) + line.cents);
            if ((0, exports.deductible)(line.category))
                byMonth.get(expense.date.slice(0, 7)).expenseCents += line.cents;
        }
    }
    let jobMiles = 0, errandMiles = 0;
    for (const trip of input.trips) {
        if (!trip.date.startsWith(input.year))
            continue;
        const miles = (0, exports.tripMiles)(trip);
        if (trip.kind === "jobs")
            jobMiles += miles;
        else
            errandMiles += miles;
        byMonth.get(trip.date.slice(0, 7)).miles += miles;
    }
    for (const month of byMonth.values()) {
        month.miles = Math.round(month.miles * 10) / 10;
        month.mileageCents = (0, exports.mileageCents)(month.miles, input.rateTenths);
    }
    const miles = Math.round((jobMiles + errandMiles) * 10) / 10;
    const mileage = (0, exports.mileageCents)(miles, input.rateTenths);
    // Schedule C lines: line 9 is the mileage deduction plus parking and tolls; meals count at half.
    const lines = new Map();
    const addLine = (line, label, cents, category) => {
        const row = lines.get(line) ?? { line, label, cents: 0, categories: [] };
        row.cents += cents;
        if (!row.categories.includes(category))
            row.categories.push(category);
        lines.set(line, row);
    };
    if (mileage)
        addLine("9", "Car and truck expenses", mileage, `Mileage: ${miles.toLocaleString("en-US")} miles at ${input.rateTenths / 10}¢`);
    for (const [category, cents] of byCategory) {
        const info = exports.CATEGORIES[category];
        if (!info.line || !cents)
            continue;
        addLine(info.line, info.lineLabel, category === "meals" ? Math.round(cents / 2) : cents, info.label);
    }
    const deductions = [...lines.values()].reduce((sum, row) => sum + row.cents, 0);
    const revenueCents = [...byMonth.values()].reduce((sum, month) => sum + month.revenueCents, 0);
    const expenseCents = [...byMonth.values()].reduce((sum, month) => sum + month.expenseCents, 0);
    return {
        year: input.year, revenueCents, expenseCents, miles, jobMiles: Math.round(jobMiles * 10) / 10, errandMiles: Math.round(errandMiles * 10) / 10,
        mileageCents: mileage, rateTenths: input.rateTenths, deductionsCents: deductions, profitCents: revenueCents - deductions, review,
        categories: exports.CATEGORY_KEYS.filter(key => byCategory.get(key)).map(key => ({ key, label: exports.CATEGORIES[key].label, cents: byCategory.get(key), counted: (0, exports.deductible)(key) })),
        scheduleC: [...lines.values()].sort((a, b) => lineOrder(a.line) - lineOrder(b.line)),
        months: [...byMonth.values()],
    };
}
// Gas and upkeep are covered by the mileage rate, and personal lines aren't business costs.
const deductible = (category) => exports.CATEGORIES[category].line !== null;
exports.deductible = deductible;
const lineOrder = (line) => parseFloat(line) + (/[a-z]$/.test(line) ? (line.charCodeAt(line.length - 1) - 96) / 100 : 0);
// Stripe charges for its own products (Billing, Radar, Tax, currency conversion) as transactions of their own.
const STRIPE_CHARGE_TYPES = new Set(["stripe_fee", "stripe_fx_fee"]);
const dollars = (cents) => `$${(Math.abs(cents) / 100).toFixed(2)}`;
// One fee line per Stripe transaction that cost something, grouped by the Eastern day it happened.
// Card processing fees come on the payment itself; a returned fee (a won dispute) is a negative line.
function stripeFeeDays(transactions, dayOf) {
    const days = new Map();
    for (const item of [...transactions].sort((a, b) => a.created - b.created || a.id.localeCompare(b.id))) {
        if (item.currency !== "usd")
            continue;
        const own = STRIPE_CHARGE_TYPES.has(item.type);
        const cents = own ? -item.amount : item.fee;
        if (!Number.isInteger(cents) || cents === 0)
            continue;
        // Payment descriptions start with the business name ("Nieman's Detailing invoice 1042"), which says nothing here.
        const what = (0, exports.text)(item.description, 90).replace(/^Nieman['’]s Detailing\s+/i, "");
        const description = own ? (what || "Stripe service fee")
            : item.type === "payout" ? `Instant payout fee (${dollars(item.amount)})`
                : item.type === "charge" || item.type === "payment" ? `Fee on ${dollars(item.amount)} payment${what ? ` · ${what}` : ""}`
                    : `${what || item.type.replace(/_/g, " ")} (Stripe fee)`;
        const date = dayOf(item.created * 1000);
        days.set(date, [...(days.get(date) ?? []), { description: description.slice(0, 120), cents, category: "fees" }]);
    }
    return days;
}
