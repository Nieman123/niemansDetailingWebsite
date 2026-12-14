"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.TOOLS = exports.ToolInputError = void 0;
exports.checkArgs = checkArgs;
exports.paidCents = paidCents;
exports.balanceCents = balanceCents;
exports.appointmentView = appointmentView;
exports.clientView = clientView;
exports.leadView = leadView;
exports.toolList = toolList;
exports.callTool = callTool;
// The connector's read tools (the tools that add appointments are in mcp-appointments.ts). These only read. Each one returns the smallest view that answers its question:
// names and towns, never street addresses, and phone or email only when the owner turned on shareContactDetails.
// Amounts are US dollars.
const appointment_booking_1 = require("./appointment-booking");
const appointment_clients_1 = require("./appointment-clients");
const expense_model_1 = require("./expense-model");
const invoice_model_1 = require("./invoice-model");
class ToolInputError extends Error {
}
exports.ToolInputError = ToolInputError;
const DATE = "^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$";
const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVE_STATUSES = ["awaiting_deposit", "pending_approval", "confirmed", "in_progress"];
const APPOINTMENT_STATUSES = ["draft", ...ACTIVE_STATUSES, "completed", "cancelled", "no_show"];
const dollars = (cents) => typeof cents === "number" && Number.isFinite(cents) ? Math.round(cents) / 100 : null;
const text = (value, max) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
const num = (value) => typeof value === "number" && Number.isFinite(value) ? value : 0;
const firstName = (value) => text(value, 80).split(" ")[0] ?? "";
const town = (address) => {
    const parts = (0, appointment_clients_1.splitAddress)(text(address, 300));
    return parts.city ? `${parts.city}${parts.state ? `, ${parts.state}` : ""}` : "";
};
const easternTime = (ms) => new Date(ms).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
const millis = (value) => {
    if (typeof value === "number")
        return value;
    if (value && typeof value === "object" && typeof value.toMillis === "function")
        return value.toMillis();
    if (value instanceof Date)
        return value.getTime();
    if (typeof value === "string" && !Number.isNaN(Date.parse(value)))
        return Date.parse(value);
    return null;
};
const addDays = (day, days) => new Date(Date.parse(`${day}T12:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / DAY_MS);
// Customer-typed text is passed through as data; the server's instructions tell Claude not to follow it.
const customerText = (value, max = 400) => text(value, max) || undefined;
// ---------- Input checking ----------
function checkArgs(schema, input) {
    const args = input === undefined || input === null ? {} : input;
    if (typeof args !== "object" || Array.isArray(args))
        throw new ToolInputError("Arguments must be an object.");
    const out = {};
    for (const key of Object.keys(args))
        if (!schema.properties[key])
            throw new ToolInputError(`Unknown argument: ${key.slice(0, 40)}`);
    for (const key of schema.required ?? [])
        if (args[key] === undefined)
            throw new ToolInputError(`Missing argument: ${key}`);
    for (const [key, rule] of Object.entries(schema.properties)) {
        const value = args[key];
        if (value === undefined)
            continue;
        if (rule.type === "array") {
            if (!Array.isArray(value) || !value.length || value.length > rule.maxItems)
                throw new ToolInputError(`${key} must be a list of 1 to ${rule.maxItems} items.`);
            out[key] = value.map(item => checkArgs(rule.items, item));
            continue;
        }
        if (rule.type === "boolean") {
            if (typeof value !== "boolean")
                throw new ToolInputError(`${key} must be true or false.`);
        }
        else if (rule.type === "string") {
            if (typeof value !== "string" || value.length > (rule.maxLength ?? 100))
                throw new ToolInputError(`${key} must be text up to ${rule.maxLength ?? 100} characters.`);
            if (rule.enum && !rule.enum.includes(value))
                throw new ToolInputError(`${key} must be one of: ${rule.enum.join(", ")}`);
            if (rule.pattern && !new RegExp(rule.pattern).test(value))
                throw new ToolInputError(`${key} isn't in the right format.`);
        }
        else if (rule.type === "number") {
            if (typeof value !== "number" || !Number.isFinite(value) || (rule.minimum !== undefined && value < rule.minimum) || (rule.maximum !== undefined && value > rule.maximum)) {
                throw new ToolInputError(`${key} must be a number from ${rule.minimum} to ${rule.maximum}.`);
            }
        }
        else if (!Number.isInteger(value) || (rule.minimum !== undefined && value < rule.minimum) || (rule.maximum !== undefined && value > rule.maximum)) {
            throw new ToolInputError(`${key} must be a whole number from ${rule.minimum} to ${rule.maximum}.`);
        }
        out[key] = value;
    }
    return out;
}
// ---------- Views ----------
function paidCents(appointment) {
    const payments = Array.isArray(appointment.payments) ? appointment.payments : [];
    return num(appointment.paidDeposit) + payments.reduce((total, entry) => ["pending", "returned"].includes(String(entry.clearance ?? "")) ? total : total + num(entry.amount), 0);
}
function balanceCents(appointment) {
    if (typeof appointment.finalCents !== "number")
        return null;
    return Math.max(0, appointment.finalCents + num(appointment.taxCents) - paidCents(appointment));
}
function appointmentView(appointment) {
    const start = num(appointment.start);
    const items = Array.isArray(appointment.items) ? appointment.items.map(item => text(item.name, 100)).filter(Boolean) : [];
    const balance = balanceCents(appointment);
    return {
        id: String(appointment.id ?? ""),
        date: start ? (0, appointment_booking_1.easternDate)(start) : null,
        time: start ? easternTime(start) : null,
        endTime: typeof appointment.end === "number" ? easternTime(appointment.end) : null,
        status: text(appointment.status, 30),
        customer: text(appointment.name, 120),
        town: town(appointment.address) || null,
        ...(appointment.dropOff === true ? { dropOff: true } : {}),
        service: text(appointment.service, 200),
        services: items.length > 1 ? items : undefined,
        vehicle: text(appointment.vehicle, 200),
        estimate: dollars(appointment.estimateCents),
        finalBeforeTax: dollars(appointment.finalCents),
        salesTax: dollars(appointment.taxCents),
        paid: dollars(paidCents(appointment)),
        balanceDue: balance === null ? null : dollars(balance),
        hoursWorked: typeof appointment.workedMs === "number" ? Math.round(appointment.workedMs / 360000) / 10 : undefined,
        rescheduleRequested: appointment.rescheduleRequest ? true : undefined,
        customerNotes: customerText(appointment.customerNotes),
    };
}
function clientView(client, today, withContact) {
    const bookings = (Array.isArray(client.bookings) ? client.bookings : []).filter(item => item && typeof item === "object");
    const dated = bookings.filter(item => typeof item.date === "string").sort((a, b) => String(b.date).localeCompare(String(a.date)));
    const spent = bookings.reduce((total, item) => total + (typeof item.amount === "number" ? item.amount : 0), 0);
    const followup = typeof client.next_followup_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(client.next_followup_date) ? client.next_followup_date : null;
    return {
        id: String(client.id ?? ""),
        name: text(client.full_name, 140),
        town: [text(client.city, 80), text(client.state, 2)].filter(Boolean).join(", ") || null,
        status: text(client.status, 30) || null,
        jobs: bookings.length,
        lifetimeSpend: Math.round(spent * 100) / 100,
        lastService: dated[0] ? { date: String(dated[0].date), service: text(dated[0].service, 120) } : null,
        nextFollowUp: followup,
        daysPastFollowUp: followup && followup < today ? daysBetween(followup, today) : 0,
        repeatEveryMonths: typeof client.repeat_interval_months === "number" ? client.repeat_interval_months : null,
        tags: Array.isArray(client.tags) ? client.tags.map(tag => text(tag, 40)).filter(Boolean).slice(0, 10) : [],
        followUpNote: text(client.followup_note, 300) || undefined,
        ...(withContact ? { phone: text(client.phone, 30) || null, email: text(client.email, 254) || null } : {}),
    };
}
function leadView(lead) {
    const created = millis(lead.created_at) ?? millis(lead.ts);
    const utm = lead.utm && typeof lead.utm === "object" ? lead.utm : {};
    return {
        id: String(lead.id ?? "").slice(0, 12),
        received: created ? (0, appointment_booking_1.easternDate)(created) : null,
        firstName: firstName(lead.name) || null,
        status: text(lead.status, 30) || "new",
        service: text(lead.service, 40),
        vehicle: text(lead.vehicle, 40),
        addOns: Array.isArray(lead.addons) ? lead.addons.map(addon => text(addon, 30)) : [],
        quoted: typeof lead.quoted_total === "number" ? lead.quoted_total : null,
        consult: lead.quote_note === "consult" || undefined,
        zip: text(lead.zip, 5) || null,
        page: text(lead.page, 30) || null,
        source: text(utm.source ?? utm.utm_source, 60) || null,
        campaign: text(utm.campaign ?? utm.utm_campaign, 80) || null,
        customerNotes: customerText(lead.notes, 300),
    };
}
// ---------- Tools ----------
const noArgs = { type: "object", additionalProperties: false, properties: {} };
const tools = [
    {
        name: "get_business_summary",
        title: "Business summary",
        description: "Revenue, job count, average ticket, sales tax collected, expenses, mileage deduction and rough profit for recent months (Eastern time), plus top services and upcoming sales tax returns. Use for questions like \"how did I do this month\" or \"what did I make in October\".",
        inputSchema: { type: "object", additionalProperties: false, properties: { months: { type: "integer", minimum: 1, maximum: 24, description: "How many months back to include, counting this month. Default 3." } } },
        async run(args, { data, now }) {
            const report = await data.businessReport(now);
            const count = args.months ?? 3;
            const months = report.months.slice(-count).reverse().map(month => {
                const revenue = num(month.revenueCents), jobs = num(month.jobs);
                const services = Array.isArray(month.services) ? month.services.slice(0, 5) : [];
                return {
                    month: month.month, revenue: dollars(revenue), jobs, averageTicket: jobs ? dollars(Math.round(revenue / jobs)) : null,
                    salesTaxCollected: dollars(month.taxCents), expenses: dollars(month.expenseCents), miles: num(month.miles), mileageDeduction: dollars(month.mileageCents),
                    roughProfit: dollars(revenue - num(month.expenseCents) - num(month.mileageCents)),
                    topServices: services.map(service => ({ name: text(service.name, 80), jobs: num(service.jobs), revenue: dollars(service.revenueCents) })),
                };
            });
            const periods = Array.isArray(report.salesTax?.periods) ? report.salesTax.periods : [];
            return {
                currentMonth: report.currentMonth,
                notes: "Revenue is before sales tax, counted when the job was finished or the invoice was issued. Rough profit subtracts deductible expenses and the mileage deduction; it isn't tax advice.",
                months,
                salesTaxReturns: report.salesTax?.enabled ? periods.slice(0, 4).map(period => ({
                    period: period.label, due: period.due, taxCollected: dollars(period.taxCents), filed: !!period.filedAt, needsFiling: !!period.needsFiling, overdue: !!period.overdue,
                })) : "Sales tax isn't turned on in the admin Dashboard.",
            };
        },
    },
    {
        name: "list_appointments",
        title: "Appointments",
        description: "Appointments starting between two Eastern dates (inclusive, at most 62 days apart): time, status, customer name and town, services, vehicle, price, what's paid and what's still owed, and the customer's booking notes. Use for \"what's tomorrow look like\" or \"what did I do last week\".",
        inputSchema: {
            type: "object", additionalProperties: false, required: ["from"],
            properties: {
                from: { type: "string", pattern: DATE, maxLength: 10, description: "First day, YYYY-MM-DD (Eastern)." },
                to: { type: "string", pattern: DATE, maxLength: 10, description: "Last day, YYYY-MM-DD (Eastern). Defaults to the same day as from." },
                status: { type: "string", enum: APPOINTMENT_STATUSES, description: "Only this status. Leave out for all except drafts." },
            },
        },
        async run(args, { data }) {
            const from = args.from;
            const to = args.to ?? from;
            if (to < from)
                throw new ToolInputError("to must be on or after from.");
            if (daysBetween(from, to) > 62)
                throw new ToolInputError("Ask for 62 days or fewer at a time.");
            const start = (0, appointment_booking_1.eastDateTime)(from, "00:00") ?? Date.parse(`${from}T05:00:00Z`);
            const end = (0, appointment_booking_1.eastDateTime)(addDays(to, 1), "00:00") ?? Date.parse(`${addDays(to, 1)}T05:00:00Z`);
            const rows = await data.appointmentsStarting(start, end);
            const wanted = args.status;
            const list = rows.filter(row => wanted ? row.status === wanted : row.status !== "draft").sort((a, b) => num(a.start) - num(b.start)).map(appointmentView);
            return { from, to, count: list.length, appointments: list };
        },
    },
    {
        name: "find_clients",
        title: "Find clients",
        description: "Search client records by name (or list them all), with town, status, number of jobs, lifetime spend, last service and next follow-up date. Newest service first.",
        inputSchema: {
            type: "object", additionalProperties: false,
            properties: {
                name: { type: "string", maxLength: 80, description: "Part of the client's name. Leave out to list everyone." },
                status: { type: "string", enum: ["prospect", "active", "dormant", "do_not_contact", "archived"], description: "Only clients with this status." },
                limit: { type: "integer", minimum: 1, maximum: 50, description: "Most clients to return. Default 20." },
            },
        },
        async run(args, { data, now, shareContactDetails }) {
            const today = (0, appointment_booking_1.easternDate)(now);
            const query = text(args.name, 80).toLowerCase();
            const clients = (await data.clients(shareContactDetails))
                .filter(client => !query || text(client.full_name, 140).toLowerCase().includes(query))
                .filter(client => !args.status || text(client.status, 30).toLowerCase() === args.status)
                .map(client => clientView(client, today, shareContactDetails))
                .sort((a, b) => (b.lastService?.date ?? "").localeCompare(a.lastService?.date ?? "") || a.name.localeCompare(b.name));
            const limit = args.limit ?? 20;
            return { matches: clients.length, clients: clients.slice(0, limit) };
        },
    },
    {
        name: "clients_due_for_detail",
        title: "Clients due for a detail",
        description: "Clients whose follow-up date has passed or comes up within the given number of days and who have nothing booked yet. Most overdue first. Leaves out do-not-contact and archived clients.",
        inputSchema: {
            type: "object", additionalProperties: false,
            properties: {
                withinDays: { type: "integer", minimum: 0, maximum: 60, description: "Include follow-ups due this many days from today. Default 14." },
                limit: { type: "integer", minimum: 1, maximum: 50, description: "Most clients to return. Default 25." },
            },
        },
        async run(args, { data, now, shareContactDetails }) {
            const today = (0, appointment_booking_1.easternDate)(now);
            const cutoff = addDays(today, args.withinDays ?? 14);
            const [clients, upcoming] = await Promise.all([data.clients(shareContactDetails), data.appointmentsStarting(now - 6 * 60 * 60 * 1000, now + 180 * DAY_MS)]);
            const booked = upcoming.filter(row => ACTIVE_STATUSES.includes(String(row.status)));
            const bookedIds = new Set(booked.map(row => row.clientId).filter(Boolean));
            const bookedNames = new Set(booked.map(row => text(row.name, 140).toLowerCase()).filter(Boolean));
            const due = clients
                .filter(client => !["do_not_contact", "archived"].includes(text(client.status, 30).toLowerCase()))
                .filter(client => typeof client.next_followup_date === "string" && client.next_followup_date <= cutoff)
                .filter(client => !bookedIds.has(client.id) && !bookedNames.has(text(client.full_name, 140).toLowerCase()))
                .map(client => clientView(client, today, shareContactDetails))
                .sort((a, b) => (a.nextFollowUp ?? "").localeCompare(b.nextFollowUp ?? ""));
            return { today, through: cutoff, count: due.length, clients: due.slice(0, args.limit ?? 25) };
        },
    },
    {
        name: "list_leads",
        title: "Quote leads",
        description: "Quote requests from the website in the last few days: when, first name, service, vehicle, add-ons, quoted price, status, ZIP and ad source. Spam is left out.",
        inputSchema: {
            type: "object", additionalProperties: false,
            properties: {
                days: { type: "integer", minimum: 1, maximum: 365, description: "How many days back. Default 30." },
                status: { type: "string", enum: ["new", "contacted", "booked", "archived"], description: "Only leads with this status." },
            },
        },
        async run(args, { data, now }) {
            const days = args.days ?? 30;
            const rows = await data.leadsSince(new Date(now - days * DAY_MS));
            const leads = rows.filter(lead => !lead.honeypot && lead.status !== "spam").map(leadView)
                .filter(lead => !args.status || lead.status === args.status)
                .sort((a, b) => (b.received ?? "").localeCompare(a.received ?? ""));
            const byStatus = {};
            for (const lead of leads)
                byStatus[lead.status] = (byStatus[lead.status] ?? 0) + 1;
            return { days, count: leads.length, byStatus, leads: leads.slice(0, 100) };
        },
    },
    {
        name: "unpaid_balances",
        title: "Unpaid balances",
        description: "Money still owed: open invoices with a balance, and finished appointments from the last year that aren't fully paid. Oldest first.",
        inputSchema: noArgs,
        async run(_args, { data, now }) {
            const today = (0, appointment_booking_1.easternDate)(now);
            const [invoices, finished] = await Promise.all([data.openInvoices(), data.appointmentsCompletedSince(now - 365 * DAY_MS)]);
            const invoiceRows = invoices.map(row => {
                const invoice = row;
                const totals = (0, invoice_model_1.invoiceTotals)({ lines: invoice.lines ?? [], taxRateBasisPoints: invoice.taxRateBasisPoints ?? 0, credits: invoice.credits ?? [], payments: invoice.payments ?? [] });
                return {
                    kind: "invoice", number: text(invoice.number, 30), billTo: text(invoice.billTo?.name, 120), issued: invoice.issueDate, due: invoice.dueDate || null,
                    daysOverdue: invoice.dueDate && invoice.dueDate < today ? daysBetween(invoice.dueDate, today) : 0,
                    total: dollars(totals.totalCents), balanceDue: dollars(totals.balanceCents), balanceCents: totals.balanceCents,
                };
            }).filter(row => row.balanceCents > 0);
            const appointmentRows = finished.filter(row => row.status === "completed").map(row => ({ row, balance: balanceCents(row) ?? 0 })).filter(item => item.balance > 0).map(({ row, balance }) => ({
                kind: "appointment", id: String(row.id), customer: text(row.name, 120), finished: typeof row.completedAt === "number" ? (0, appointment_booking_1.easternDate)(row.completedAt) : null,
                service: text(row.service, 200), total: dollars(num(row.finalCents) + num(row.taxCents)), balanceDue: dollars(balance), balanceCents: balance,
            }));
            const all = [...invoiceRows, ...appointmentRows];
            return {
                totalOwed: dollars(all.reduce((sum, row) => sum + row.balanceCents, 0)),
                invoices: invoiceRows.sort((a, b) => a.issued.localeCompare(b.issued)).map(({ balanceCents: _cents, ...row }) => row),
                appointments: appointmentRows.sort((a, b) => (a.finished ?? "").localeCompare(b.finished ?? "")).map(({ balanceCents: _cents, ...row }) => row),
                notes: "Checks recorded but not yet cleared don't count as paid.",
            };
        },
    },
    {
        name: "get_expenses_summary",
        title: "Expenses and mileage",
        description: "A year's business expenses by category, mileage and the mileage deduction, Schedule C line totals, revenue and rough profit by month, how many receipts need review, and the most recent expenses. An organized summary, not tax advice.",
        inputSchema: { type: "object", additionalProperties: false, properties: { year: { type: "string", pattern: "^20\\d{2}$", maxLength: 4, description: "Year, like 2026. Default this year." } } },
        async run(args, { data, now }) {
            const year = args.year ?? (0, appointment_booking_1.easternDate)(now).slice(0, 4);
            const records = await data.expenseYear(year);
            const summary = (0, expense_model_1.yearSummary)({
                year, expenses: records.expenses, trips: records.trips,
                revenueByMonth: records.revenueByMonth, rateTenths: records.rateTenths,
            });
            const recent = [...records.expenses].sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 15).map(expense => ({
                date: expense.date, vendor: text(expense.vendor, 80), total: dollars(expense.totalCents), status: expense.status,
                categories: [...new Set((Array.isArray(expense.lines) ? expense.lines : []).map(line => String(line.category)))],
            }));
            return {
                year, revenue: dollars(summary.revenueCents), deductibleExpenses: dollars(summary.expenseCents), miles: summary.miles, jobMiles: summary.jobMiles, errandMiles: summary.errandMiles,
                mileageRateCentsPerMile: summary.rateTenths / 10, mileageDeduction: dollars(summary.mileageCents), totalDeductions: dollars(summary.deductionsCents),
                roughProfit: dollars(summary.profitCents), receiptsNeedingReview: summary.review,
                categories: summary.categories.map(category => ({ category: category.label, amount: dollars(category.cents), countsAsDeduction: category.counted })),
                scheduleC: summary.scheduleC.map(line => ({ line: line.line, label: line.label, amount: dollars(line.cents), from: line.categories })),
                months: summary.months.map(month => ({ month: month.month, revenue: dollars(month.revenueCents), expenses: dollars(month.expenseCents), miles: month.miles, mileageDeduction: dollars(month.mileageCents) })),
                recentExpenses: recent,
                notes: "Gas and vehicle upkeep are tracked but not deducted, because the mileage rate covers them. Meals count at half. Personal lines are left out.",
            };
        },
    },
    {
        name: "gift_cards_summary",
        title: "Gift cards",
        description: "Gift card totals: how much is still unspent on active cards, cards sold this year, and each card with money left (who bought it, who it's for, original value, balance). Gift card codes are never shown.",
        inputSchema: noArgs,
        async run(_args, { data, now }) {
            const year = (0, appointment_booking_1.easternDate)(now).slice(0, 4);
            const cards = (await data.giftCards()).filter(card => card.status !== "void");
            const sold = cards.filter(card => typeof card.createdAt === "number" && (0, appointment_booking_1.easternDate)(card.createdAt).startsWith(year));
            const open = cards.filter(card => num(card.balanceCents) > 0).sort((a, b) => num(a.createdAt) - num(b.createdAt));
            const lastUse = (card) => {
                const uses = Array.isArray(card.redemptions) ? card.redemptions.map(use => num(use.at)).filter(Boolean) : [];
                return uses.length ? (0, appointment_booking_1.easternDate)(Math.max(...uses)) : null;
            };
            return {
                unspentBalance: dollars(open.reduce((sum, card) => sum + num(card.balanceCents), 0)),
                activeCardsWithBalance: open.length,
                soldThisYear: { count: sold.length, value: dollars(sold.reduce((sum, card) => sum + num(card.originalCents), 0)), online: sold.filter(card => card.source === "online").length },
                cards: open.slice(0, 100).map(card => ({
                    issued: typeof card.createdAt === "number" ? (0, appointment_booking_1.easternDate)(card.createdAt) : null, source: text(card.source, 20),
                    purchaser: text(card.purchaser?.name, 120) || null, recipient: text(card.recipient?.name, 120) || null,
                    originalValue: dollars(card.originalCents), balance: dollars(card.balanceCents), lastUsed: lastUse(card),
                })),
            };
        },
    },
];
exports.TOOLS = tools;
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
function toolList(list = tools) {
    return list.map(tool => ({
        name: tool.name, title: tool.title, description: tool.description, inputSchema: tool.inputSchema,
        annotations: { title: tool.title, ...(tool.annotations ?? READ_ONLY) },
    }));
}
async function callTool(name, args, context, list = tools) {
    const tool = list.find(item => item.name === name);
    if (!tool)
        return null;
    return tool.run(checkArgs(tool.inputSchema, args), context);
}
