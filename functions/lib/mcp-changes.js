"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.siteTools = exports.LIMITS = exports.SAVE_WAIT_MS = exports.DRAFT_TTL_MS = void 0;
exports.toolsFor = toolsFor;
// The connector's tools that go through the site: finding open times, and the few changes Claude can make.
//
// Every change takes two steps, so nothing is saved until the owner says yes:
//   1. A preview_* tool checks the details with the admin app's own rules, shows what would be saved, and returns
//      a one-time confirmation code. Nothing changes yet, apart from the request in the connector's own database.
//   2. confirm_change takes only that code, so what gets saved is exactly what was previewed. It works for 15
//      minutes, only once, and only on the connection that made the preview.
//
// The connector's service account can't write business data or read the owner's Google Calendar. Confirming only
// marks the request "queued" in the mcp-auth database; the mcpSiteRequest function, running as the site, checks
// the connection again and does it with the admin app's code (mcp-site-requests.ts). Nothing here can change,
// move, cancel or delete an existing appointment, take a payment, or send anything to a customer.
const appointment_booking_1 = require("./appointment-booking");
const appointment_clients_1 = require("./appointment-clients");
const expense_model_1 = require("./expense-model");
const invoice_model_1 = require("./invoice-model");
const mcp_store_1 = require("./mcp-store");
const mcp_tools_1 = require("./mcp-tools");
exports.DRAFT_TTL_MS = 15 * 60 * 1000;
// How long a tool waits for the site before telling Claude to ask again.
exports.SAVE_WAIT_MS = 20 * 1000;
const POLL_MS = 600;
exports.LIMITS = { previewsPerHour: 60, changesPerDay: 40, lookupsPerHour: 60 };
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE = "^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$";
const ID = "^[\\w-]{1,128}$";
const CODE_PATTERN = "^ndchg_[A-Za-z0-9_-]{32}$";
const text = (value, max) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
const dollars = (cents) => typeof cents === "number" && Number.isFinite(cents) ? Math.round(cents) / 100 : null;
const cents = (amount) => Math.round(amount * 100);
const easternTime = (ms) => new Date(ms).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
const easternDay = (ms) => new Date(ms).toLocaleDateString("en-US", { timeZone: "America/New_York", weekday: "long", month: "long", day: "numeric", year: "numeric" });
const dayName = (date) => new Date(Date.parse(date + "T12:00:00Z")).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" });
const normalize = (value) => text(value, 150).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const town = (address) => {
    const parts = (0, appointment_clients_1.splitAddress)(address);
    return parts.city ? `${parts.city}${parts.state ? `, ${parts.state}` : ""}` : "";
};
const length = (minutes) => {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return [hours ? `${hours} h` : "", rest ? `${rest} min` : ""].filter(Boolean).join(" ");
};
const validDay = (value) => new RegExp(DATE).test(value) && new Date(Date.parse(value + "T12:00:00Z")).toISOString().slice(0, 10) === value;
// What the site's refusals mean, in words Claude can pass on.
const PROBLEMS = {
    invalid_time: "Choose a start time in the future (within 2 years) and a length from 15 minutes to 12 hours.",
    invalid_details: "It needs the customer's name and a valid 10-digit US phone number (or an email address if there's no phone).",
    invalid_price: "The price isn't valid.",
    invalid_deposit: "The deposit choice isn't valid.",
    invalid_identifier: "That ID isn't valid. Look it up with find_clients or list_appointments.",
    record_not_found: "Couldn't find that client or appointment. Look it up with find_clients or list_appointments.",
    time_unavailable: "That time is already taken: it overlaps another job (with travel time) or a busy time on Nieman's calendar. Nothing was saved. Pick another time and preview again.",
    calendar_unavailable: "Couldn't reach Nieman's Google Calendar just now, so nothing was changed. Try again in a minute.",
    not_allowed: "This Claude connection isn't allowed to do that anymore. Reconnect the connector in Claude.",
    expired: "That took too long to process. Nothing was saved. Preview it again.",
    appointments_off: "Appointments aren't turned on for the site.",
    not_draft: "Deposit links can only be made for draft appointments. This one already has a link or is confirmed.",
    stripe_unavailable: "Online payments aren't set up, so a deposit link can't be made.",
    checkout_too_close: "The appointment starts in less than 36 minutes, too soon for a deposit link.",
    home_required: "Add your home address on the Expenses page first, so trip miles can be worked out. Or give the miles.",
    routing_off: "Automatic mileage isn't set up. Give the miles instead.",
    route_not_found: "Couldn't find a route to that place. Check the destination, or give the miles.",
    invalid_date: "The date isn't valid.",
    invalid_line: "One of the lines isn't valid.",
    invalid_total: "The total must be more than $0.",
    bill_to_required: "Who is the invoice for? Give billTo, a clientId, or an appointmentId.",
    invalid_email: "The email address isn't valid.",
    lines_required: "Add at least one line.",
    credits_exceed_total: "The credits are more than the invoice total.",
    negative_total: "The invoice total can't be negative.",
    service_not_found: "There's no service by that name in Settings > Services. Check the name, or add it as a new service.",
    service_exists: "Another service already has that name (or id). Pick a different one.",
    service_incomplete: "A new service needs a name, a length (durationMinutes) and a price.",
    invalid_service: "Those service details aren't valid: names up to 100 characters, descriptions up to 140, a length from 30 minutes to 12 hours, and prices of at least $50 (the full-detail price can be lower).",
    too_many_services: "Settings can hold at most 25 services.",
    settings_updated: "Settings > Services changed since this preview, so nothing was saved. Preview the change again.",
};
const problem = (code) => PROBLEMS[code] ?? "Couldn't do that. Nothing was saved. Try again in a minute.";
const refusal = (error) => {
    if (error instanceof expense_model_1.ExpenseError || error instanceof invoice_model_1.InvoiceError)
        return new mcp_tools_1.ToolInputError(problem(error.code));
    return error;
};
function access(context, scope) {
    const site = context.site;
    if (!site || !site.scopes.includes(scope))
        throw new mcp_tools_1.ToolInputError("This connection isn't allowed to do that.");
    return site;
}
// Saves a preview and returns its one-time confirmation code.
async function stage(context, scope, kind, input) {
    const site = access(context, scope);
    if (!await site.store.hit(`previews:${site.grantId}`, exports.LIMITS.previewsPerHour, 60 * 60 * 1000, context.now)) {
        throw new mcp_tools_1.ToolInputError("Too many previews in the last hour. Try again later.");
    }
    const code = (0, mcp_store_1.randomToken)("ndchg_", 24);
    // Firestore refuses undefined fields; leaving them out means the same to the site.
    const clean = JSON.parse(JSON.stringify(input));
    const draft = { kind, grantId: site.grantId, uid: site.uid, input: clean, createdAt: context.now, expiresAt: context.now + exports.DRAFT_TTL_MS, state: "previewed", queuedAt: null, finishedAt: null, result: null, error: null };
    await site.store.putDraft((0, mcp_store_1.sha256)(code), draft);
    return {
        saved: false, confirmationCode: code, codeExpires: easternTime(context.now + exports.DRAFT_TTL_MS),
        nextStep: "Nothing is saved yet. Show the owner these details and ask them to confirm. Only after they say yes, call confirm_change with this confirmationCode. If anything changes, preview again.",
    };
}
// Waits for the site to finish a queued request.
async function waitFor(site, hash, first) {
    let draft = first;
    for (let waited = 0; draft && (draft.state === "queued" || draft.state === "previewed") && waited < exports.SAVE_WAIT_MS; waited += POLL_MS) {
        await site.sleep(POLL_MS);
        draft = await site.store.getDraft(hash);
    }
    return draft;
}
// ---------- Find open times ----------
const openTimesSchema = {
    type: "object", additionalProperties: false,
    properties: {
        from: { type: "string", pattern: DATE, maxLength: 10, description: "First day to look, YYYY-MM-DD (Eastern). Default today." },
        days: { type: "integer", minimum: 1, maximum: 31, description: "How many days to look through. Default 7." },
        durationMinutes: { type: "integer", minimum: 15, maximum: 720, description: "How long the job takes. Default: the service's usual length." },
        service: { type: "string", maxLength: 150, description: "A service from Settings (like Full Detail), for its usual length." },
    },
};
async function openTimes(args, context) {
    const site = access(context, "business.read");
    const from = args.from ?? (0, appointment_booking_1.easternDate)(context.now);
    if (!validDay(from))
        throw new mcp_tools_1.ToolInputError("The from date isn't valid.");
    const days = args.days ?? 7;
    let minutes = args.durationMinutes;
    if (!minutes && args.service) {
        const match = (await context.data.bookingServices()).find(service => normalize(service.name) === normalize(args.service) || service.id === args.service);
        if (typeof match?.duration === "number")
            minutes = match.duration;
    }
    if (!minutes)
        throw new mcp_tools_1.ToolInputError("How long is the job? Pass durationMinutes, or a service name from Settings.");
    if (!await site.store.hit(`lookups:${site.grantId}`, exports.LIMITS.lookupsPerHour, 60 * 60 * 1000, context.now))
        throw new mcp_tools_1.ToolInputError("Too many lookups in the last hour. Try again later.");
    const hash = (0, mcp_store_1.sha256)((0, mcp_store_1.randomToken)("ndask_", 24));
    const request = {
        kind: "open_times", grantId: site.grantId, uid: site.uid, input: { from, days, durationMinutes: minutes },
        createdAt: context.now, expiresAt: context.now + exports.DRAFT_TTL_MS, state: "queued", queuedAt: context.now, finishedAt: null, result: null, error: null,
    };
    await site.store.putDraft(hash, request);
    const done = await waitFor(site, hash, request);
    if (done?.state === "failed")
        throw new mcp_tools_1.ToolInputError(problem(done.error ?? ""));
    if (done?.state !== "saved")
        throw new mcp_tools_1.ToolInputError("Checking the calendar is taking longer than usual. Try again in a minute.");
    const slots = done.result?.slots ?? [];
    const byDay = new Map();
    for (const start of slots) {
        const day = (0, appointment_booking_1.easternDate)(start);
        byDay.set(day, [...(byDay.get(day) ?? []), easternTime(start)]);
    }
    return {
        lengthNeeded: length(minutes),
        openDays: [...byDay].map(([date, starts]) => ({ date, day: dayName(date), startTimes: starts })),
        notes: "Start times that fit the job, with travel time around other jobs, inside your booking hours, and clear of your Google Calendar. Times are Eastern.",
    };
}
// ---------- Appointments ----------
const appointmentSchema = {
    type: "object", additionalProperties: false, required: ["service", "date", "time"],
    properties: {
        clientId: { type: "string", pattern: ID, maxLength: 128, description: "A saved client's id from find_clients. Their name, phone, email and address on file fill in anything not given here." },
        customer: { type: "string", maxLength: 150, description: "Customer's full name. Needed unless clientId is given." },
        phone: { type: "string", maxLength: 48, description: "Customer's 10-digit US phone number. Needed for a new customer unless there's an email." },
        email: { type: "string", maxLength: 250, description: "Customer's email, if known." },
        address: { type: "string", maxLength: 400, description: "Street address where the job is, like \"12 Oak St, Arden, NC 28704\". Leave out for a saved client to use the address on file." },
        service: { type: "string", maxLength: 150, description: "The service. Use a service name from Settings when one fits (like Full Detail); its usual length and price are filled in." },
        vehicle: { type: "string", maxLength: 150, description: "The vehicle, like \"2019 Honda Pilot\"." },
        vehicleSize: { type: "string", enum: ["sedan", "suv_truck", "van_3row"], maxLength: 20, description: "Vehicle size for the service's price list: sedan (sedan/coupe), suv_truck (SUV/truck), van_3row (van or 3-row SUV)." },
        date: { type: "string", pattern: DATE, maxLength: 10, description: "Day of the appointment, YYYY-MM-DD, Eastern time." },
        time: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$", maxLength: 5, description: "Start time, 24-hour HH:MM, Eastern time. 1:30 PM is 13:30." },
        durationMinutes: { type: "integer", minimum: 15, maximum: 720, description: "How long the job takes, in minutes. Default: the service's usual length." },
        price: { type: "number", minimum: 0, maximum: 100000, description: "Price estimate in US dollars, before tax. Default: the service's price for the vehicle size, or the lead's quote." },
        deposit: { type: "string", enum: ["required", "waived"], maxLength: 10, description: "\"waived\": confirmed right away and put on the calendar. \"required\" (default unless the client's saved default is waived): the $50 deposit link is made when it's saved and given to the owner to send." },
        notes: { type: "string", maxLength: 1500, description: "Notes for the job, like focus areas or gate codes. Shown to the customer as preparation notes." },
    },
};
async function previewAppointment(args, context) {
    access(context, "appointments.write");
    const { data, now } = context;
    if (!args.clientId && !text(args.customer, 150))
        throw new mcp_tools_1.ToolInputError("Give the customer's name, or a clientId from find_clients.");
    const start = (0, appointment_booking_1.eastDateTime)(String(args.date), String(args.time));
    if (start === null)
        throw new mcp_tools_1.ToolInputError("That date and time doesn't exist in Eastern time. Check the date.");
    // Match a service from Settings for its usual length and price.
    const services = await data.bookingServices();
    const wanted = normalize(args.service);
    const match = services.find(service => normalize(service.name) === wanted || service.id === args.service);
    const minutes = args.durationMinutes ?? (typeof match?.duration === "number" ? match.duration : undefined);
    if (!minutes) {
        const names = services.map(service => text(service.name, 60)).filter(Boolean).join(", ");
        throw new mcp_tools_1.ToolInputError(`How long will this job take? Pass durationMinutes${names ? `, or use a service from Settings: ${names}` : ""}.`);
    }
    let estimateCents;
    if (typeof args.price === "number")
        estimateCents = cents(args.price);
    else if (match) {
        const prices = (0, appointment_booking_1.bookingPrices)(match);
        const size = (0, appointment_booking_1.bookingVehicle)(args.vehicleSize);
        const values = Object.values(prices);
        if (size)
            estimateCents = prices[size];
        else if (values.every(value => value === values[0]))
            estimateCents = values[0];
    }
    const input = {
        clientId: args.clientId, name: text(args.customer, 150) || undefined, phone: args.phone, email: args.email, address: args.address,
        vehicle: args.vehicle, service: match ? text(match.name, 150) : text(args.service, 150), preparation: args.notes,
        start, durationMinutes: minutes, estimateCents, deposit: args.deposit,
    };
    for (const key of Object.keys(input))
        if (input[key] === undefined || input[key] === "")
            delete input[key];
    const checked = await data.checkAppointment(input, now);
    if (!checked.ok)
        throw new mcp_tools_1.ToolInputError(problem(checked.code));
    const appointment = checked.appointment;
    // Everything else that day, so the owner can see a clash before saying yes.
    const dayStart = (0, appointment_booking_1.eastDateTime)(String(args.date), "00:00") ?? start - 12 * 60 * 60 * 1000;
    const sameDay = (await data.appointmentsStarting(dayStart - DAY_MS, dayStart + DAY_MS))
        .filter(row => typeof row.start === "number" && (0, appointment_booking_1.easternDate)(row.start) === args.date && !["cancelled", "no_show", "draft"].includes(String(row.status)))
        .sort((a, b) => a.start - b.start)
        .map(row => ({
        time: `${easternTime(row.start)} to ${typeof row.end === "number" ? easternTime(row.end) : "?"}`,
        customer: text(row.name, 120), service: text(row.service, 150), status: text(row.status, 30),
        overlaps: typeof row.end === "number" && row.start < appointment.end && row.end > appointment.start,
    }));
    const typedAddress = text(args.address, 400);
    const addressOnFile = !typedAddress && appointment.address ? `Address on file${town(appointment.address) ? ` in ${town(appointment.address)}` : ""}` : null;
    const confirmed = appointment.status === "confirmed";
    return {
        change: "Add an appointment",
        appointment: {
            customer: appointment.name,
            ...(context.shareContactDetails ? { phone: appointment.phone || null, email: appointment.email || null } : {}),
            address: typedAddress || addressOnFile || "No address",
            date: easternDay(appointment.start),
            time: `${easternTime(appointment.start)} to ${easternTime(appointment.end)}`,
            length: length(Math.round((appointment.end - appointment.start) / 60000)),
            service: appointment.service,
            vehicle: appointment.vehicle || null,
            estimate: dollars(appointment.estimateCents),
            deposit: confirmed
                ? "Waived. It's confirmed right away and added to Nieman's calendar."
                : `$${dollars(appointment.depositCents)} deposit. When saved, the deposit link is made right away and the time is held while the customer pays. The link comes back to Nieman (here and on Telegram) to send; it isn't sent to the customer.`,
            notes: appointment.preparation || null,
            fromSavedClient: !!appointment.clientId,
        },
        sameDay,
        ...(sameDay.some(row => row.overlaps) ? { warning: "This overlaps another appointment that day, so saving will be refused. Suggest another time." } : {}),
        ...await stage(context, "appointments.write", "appointment", input),
    };
}
async function previewDepositLink(args, context) {
    access(context, "appointments.write");
    const appointment = await context.data.appointment(String(args.appointmentId));
    if (!appointment)
        throw new mcp_tools_1.ToolInputError(problem("record_not_found"));
    if (appointment.status !== "draft")
        throw new mcp_tools_1.ToolInputError(problem("not_draft"));
    const start = appointment.start;
    if (start < context.now + 36 * 60 * 1000)
        throw new mcp_tools_1.ToolInputError(problem("checkout_too_close"));
    return {
        change: "Make a deposit link and hold the time",
        appointment: { customer: text(appointment.name, 120), date: easternDay(start), time: `${easternTime(start)} to ${easternTime(appointment.end)}`, service: text(appointment.service, 150) },
        deposit: dollars(appointment.depositCents),
        whatHappens: "The time is held for the customer for up to 24 hours (or until the appointment, if sooner) while they pay the deposit. The link is NOT sent to the customer: you get it to text or email yourself. If the time is now taken on the calendar, it's refused.",
        ...await stage(context, "appointments.write", "deposit_link", { appointmentId: appointment.id, customer: text(appointment.name, 120) }),
    };
}
// ---------- Expenses and mileage ----------
const expenseSchema = {
    type: "object", additionalProperties: false, required: ["vendor", "amount", "category"],
    properties: {
        date: { type: "string", pattern: DATE, maxLength: 10, description: "Date of the purchase, YYYY-MM-DD. Default today." },
        vendor: { type: "string", maxLength: 80, description: "Where it was bought, like AutoZone." },
        amount: { type: "number", minimum: 0.01, maximum: 100000, description: "Total paid in US dollars, tax included." },
        tax: { type: "number", minimum: 0, maximum: 100000, description: "Sales tax included in the amount, if known." },
        category: { type: "string", enum: [...expense_model_1.CATEGORY_KEYS], maxLength: 20, description: `Category: ${expense_model_1.CATEGORY_KEYS.map(key => `${key} (${expense_model_1.CATEGORIES[key].hint})`).join("; ")}.` },
        description: { type: "string", maxLength: 120, description: "What it was, like \"Microfiber towels\"." },
        note: { type: "string", maxLength: 300, description: "Any note to keep with it." },
    },
};
async function previewExpense(args, context) {
    access(context, "expenses.write");
    const date = args.date ?? (0, appointment_booking_1.easternDate)(context.now);
    const total = cents(args.amount);
    const body = {
        date, vendor: args.vendor, taxCents: typeof args.tax === "number" ? cents(args.tax) : 0, note: args.note,
        lines: [{ description: text(args.description, 120) || text(args.vendor, 80), cents: total, category: args.category }],
    };
    let draft;
    try {
        draft = (0, expense_model_1.parseExpenseDraft)(body);
    }
    catch (error) {
        throw refusal(error);
    }
    if (date > (0, appointment_booking_1.easternDate)(context.now))
        throw new mcp_tools_1.ToolInputError("That date is in the future.");
    const duplicate = await context.data.duplicateExpense(draft.date, draft.vendor, draft.totalCents);
    const category = expense_model_1.CATEGORIES[draft.lines[0].category];
    return {
        change: "Log an expense",
        expense: {
            date: draft.date, vendor: draft.vendor, total: dollars(draft.totalCents), salesTax: dollars(draft.taxCents),
            what: draft.lines[0].description, category: category.label,
            taxLine: category.line ? `Schedule C line ${category.line} (${category.lineLabel})` : category.lineLabel,
            note: draft.note || null,
        },
        ...(duplicate ? { warning: "An expense with the same date, vendor and total is already logged. Make sure this isn't a duplicate." } : {}),
        ...await stage(context, "expenses.write", "expense", body),
    };
}
const tripSchema = {
    type: "object", additionalProperties: false, required: ["destination"],
    properties: {
        date: { type: "string", pattern: DATE, maxLength: 10, description: "Date of the trip, YYYY-MM-DD. Default today." },
        destination: { type: "string", maxLength: 200, description: "Where to, like \"Detail Supply, Hendersonville NC\"." },
        purpose: { type: "string", maxLength: 120, description: "Why, like \"Supply run\". Default: Supply run." },
        roundTrip: { type: "boolean", description: "Back home afterwards. Default true." },
        miles: { type: "number", minimum: 0.1, maximum: 1999, description: "Miles driven, if known. Otherwise they're worked out from your home address when saved." },
    },
};
async function previewTrip(args, context) {
    access(context, "expenses.write");
    const date = args.date ?? (0, appointment_booking_1.easternDate)(context.now);
    if (!validDay(date) || date > (0, appointment_booking_1.easternDate)(context.now))
        throw new mcp_tools_1.ToolInputError("Choose today or a past date.");
    const destination = text(args.destination, 200);
    if (!destination)
        throw new mcp_tools_1.ToolInputError("Where did you go?");
    if (args.miles === undefined && !await context.data.hasHomeAddress())
        throw new mcp_tools_1.ToolInputError(problem("home_required"));
    const body = { date, destination, purpose: text(args.purpose, 120) || "Supply run", roundTrip: args.roundTrip !== false, ...(typeof args.miles === "number" ? { miles: args.miles } : {}) };
    return {
        change: "Log a mileage trip",
        trip: {
            date, destination, purpose: body.purpose, roundTrip: body.roundTrip,
            miles: typeof args.miles === "number" ? Math.round(args.miles * 10) / 10 : "Worked out from your home address when saved",
        },
        note: "Job-day mileage is logged automatically when jobs are finished. This is for errands like supply runs.",
        ...await stage(context, "expenses.write", "trip", body),
    };
}
// ---------- Client follow-ups ----------
const followupSchema = {
    type: "object", additionalProperties: false, required: ["clientId"],
    properties: {
        clientId: { type: "string", pattern: ID, maxLength: 128, description: "The client's id from find_clients or clients_due_for_detail." },
        nextFollowUpDate: { type: "string", pattern: DATE, maxLength: 10, description: "When to follow up next, YYYY-MM-DD." },
        note: { type: "string", maxLength: 500, description: "A note to add to their follow-up notes, like \"Wants ceramic in spring\". Added with today's date; earlier notes are kept." },
        contactedToday: { type: "boolean", description: "Set the last-contacted date to today, after you reached out." },
    },
};
async function previewFollowup(args, context) {
    access(context, "clients.write");
    const client = await context.data.client(String(args.clientId));
    if (!client)
        throw new mcp_tools_1.ToolInputError(problem("record_not_found"));
    const note = text(args.note, 500);
    if (!args.nextFollowUpDate && !note && args.contactedToday !== true)
        throw new mcp_tools_1.ToolInputError("Give a nextFollowUpDate, a note, or contactedToday.");
    if (args.nextFollowUpDate && !validDay(String(args.nextFollowUpDate)))
        throw new mcp_tools_1.ToolInputError("The follow-up date isn't valid.");
    const today = (0, appointment_booking_1.easternDate)(context.now);
    const input = {
        clientId: client.id, today,
        ...(args.nextFollowUpDate ? { nextFollowUpDate: args.nextFollowUpDate } : {}),
        ...(note ? { note } : {}),
        ...(args.contactedToday === true ? { lastContacted: today } : {}),
    };
    return {
        change: "Update a client's follow-up",
        client: text(client.full_name, 120),
        nextFollowUp: args.nextFollowUpDate ? { from: client.next_followup_date ?? null, to: args.nextFollowUpDate } : "unchanged",
        addNote: note ? `${today}: ${note}` : null,
        lastContacted: args.contactedToday === true ? today : "unchanged",
        ...await stage(context, "clients.write", "client_followup", input),
    };
}
// ---------- Invoices ----------
const invoiceSchema = {
    type: "object", additionalProperties: false,
    properties: {
        appointmentId: { type: "string", pattern: ID, maxLength: 128, description: "Invoice a job: its id from list_appointments. Customer, lines, deposit and payments are filled in." },
        clientId: { type: "string", pattern: ID, maxLength: 128, description: "Invoice a saved client: their id from find_clients." },
        billTo: { type: "string", maxLength: 120, description: "Who it's for, for a customer who isn't saved (or to override the name)." },
        lines: {
            type: "array", maxItems: 20, description: "The lines. Default for a job: what was booked.",
            items: {
                type: "object", additionalProperties: false, required: ["description", "amount"],
                properties: {
                    description: { type: "string", maxLength: 300, description: "What it's for." },
                    amount: { type: "number", minimum: -100000, maximum: 100000, description: "Price each, US dollars." },
                    quantity: { type: "number", minimum: 0.01, maximum: 10000, description: "How many. Default 1." },
                },
            },
        },
        reference: { type: "string", maxLength: 80, description: "A PO or reference number, if any." },
        notes: { type: "string", maxLength: 1200, description: "Notes printed on the invoice." },
    },
};
async function previewInvoice(args, context) {
    access(context, "invoices.write");
    if (!args.appointmentId && !args.clientId && !args.billTo)
        throw new mcp_tools_1.ToolInputError(problem("bill_to_required"));
    let start;
    try {
        start = await context.data.invoiceStart({ appointmentId: args.appointmentId, clientId: args.clientId });
    }
    catch (error) {
        throw refusal(error);
    }
    const draftStart = start.draft;
    const billTo = { ...draftStart.billTo, ...(args.billTo ? { name: text(args.billTo, 120) } : {}) };
    const lines = Array.isArray(args.lines)
        ? args.lines.map(line => ({ description: line.description, quantity: line.quantity ?? 1, unitCents: cents(line.amount) }))
        : draftStart.lines;
    const draftInput = { ...draftStart, billTo, lines, ...(args.reference ? { reference: args.reference } : {}), ...(args.notes ? { notes: args.notes } : {}) };
    let draft;
    try {
        draft = (0, invoice_model_1.parseInvoiceDraft)(draftInput);
    }
    catch (error) {
        throw refusal(error);
    }
    const totals = (0, invoice_model_1.invoiceTotals)({ ...draft, payments: [] });
    return {
        change: "Create an invoice",
        invoice: {
            billTo: draft.billTo.name, ...(context.shareContactDetails ? { email: draft.billTo.email || null } : {}),
            issued: draft.issueDate, due: draft.dueDate, serviceDate: draft.serviceDate || null,
            lines: draft.lines.map(line => ({ description: line.description, quantity: line.quantity, each: dollars(line.unitCents) })),
            subtotal: dollars(totals.subtotalCents), salesTax: dollars(totals.taxCents), credits: draft.credits.map(credit => ({ description: credit.description, amount: dollars(credit.cents) })),
            amountDue: dollars(totals.amountDueCents),
            reference: draft.reference || null, notes: draft.notes || null,
        },
        whatHappens: "The invoice gets the next number and shows as open. It is NOT sent to the customer, and automatic reminder emails stay paused until you send it from the Invoices page.",
        ...await stage(context, "invoices.write", "invoice", { draft: draftInput, source: (draftStart.source ?? start.source) }),
    };
}
// ---------- Services ----------
const servicePrice = { type: "number", minimum: 50, maximum: 100000 };
const serviceSchema = {
    type: "object", additionalProperties: false, required: ["action"],
    properties: {
        action: { type: "string", enum: ["edit", "add"], maxLength: 4, description: "\"edit\" changes an existing service; \"add\" makes a new one." },
        service: { type: "string", maxLength: 150, description: "For edit: the service's current name (or id) in Settings > Services." },
        name: { type: "string", maxLength: 100, description: "The name customers see. For edit, only to rename it." },
        id: { type: "string", pattern: "^[a-z][a-z0-9_-]{0,30}$", maxLength: 31, description: "Add only, optional: the service's id. Use the id from the admin app's standard services when the service is one of them (like engine_bay or maintenance_detail). Default: made from the name." },
        description: { type: "string", maxLength: 140, description: "The short line under the name on the booking page (140 characters max). An empty string removes it." },
        durationMinutes: { type: "integer", minimum: 30, maximum: 720, description: "How long the job takes, which sets the booking slot length." },
        price: { ...servicePrice, description: "One price in US dollars for every vehicle size." },
        sedanPrice: { ...servicePrice, description: "Price by vehicle size, instead of one price: sedan or coupe, US dollars. Give all three sizes." },
        suvTruckPrice: { ...servicePrice, description: "SUV or truck price, US dollars." },
        vanPrice: { ...servicePrice, description: "Van or 3-row SUV price, US dollars." },
        fullDetailPrice: { type: "number", minimum: 1, maximum: 100000, description: "A lower price in US dollars, for every size, when the same vehicle also gets a full detail (The Works)." },
        removeFullDetailPrice: { type: "boolean", description: "Edit only: drop the lower with-a-full-detail price." },
        featured: { type: "boolean", description: "Show it among the featured services at the top of the booking picker." },
    },
};
const servicePrices = (service) => {
    const prices = (0, appointment_booking_1.bookingPrices)(service);
    const values = Object.values(prices);
    return values.every(value => value === values[0]) ? `$${dollars(values[0])}`
        : `$${dollars(prices.sedan)} sedan, $${dollars(prices.suv_truck)} SUV/truck, $${dollars(prices.van_3row)} van/3-row`;
};
const showService = (service) => ({
    name: service.name, description: service.description ?? null, length: length(service.duration), price: servicePrices(service),
    withFullDetail: service.fullDetailCents !== undefined ? `$${dollars(service.fullDetailCents)}` : null, featured: !!service.featured,
});
async function previewService(args, context) {
    access(context, "services.write");
    const settings = { ...appointment_booking_1.emptyBookingSettings, ...(await context.data.bookingSettings()) };
    const services = settings.services ?? [];
    const editing = args.action === "edit";
    const change = {};
    if (editing) {
        const wanted = normalize(args.service);
        const match = services.find(service => service.id === args.service || normalize(service.name) === wanted);
        if (!match) {
            const names = services.map(service => service.name).join(", ");
            throw new mcp_tools_1.ToolInputError(`${problem("service_not_found")}${names ? ` Services now: ${names}.` : ""}`);
        }
        change.serviceId = match.id;
    }
    else if (args.service)
        throw new mcp_tools_1.ToolInputError("For a new service, give its name in name (service is only for edit).");
    if (args.id !== undefined) {
        if (editing)
            throw new mcp_tools_1.ToolInputError("id is only for adding a service; an existing service keeps its id.");
        change.newId = args.id;
    }
    if (args.removeFullDetailPrice === true && !editing)
        throw new mcp_tools_1.ToolInputError("removeFullDetailPrice is only for editing a service.");
    const sizes = [args.sedanPrice, args.suvTruckPrice, args.vanPrice];
    if (sizes.some(value => value !== undefined) && !sizes.every(value => typeof value === "number"))
        throw new mcp_tools_1.ToolInputError("Give all three sizes: sedanPrice, suvTruckPrice and vanPrice.");
    if (args.price !== undefined && args.sedanPrice !== undefined)
        throw new mcp_tools_1.ToolInputError("Give one price or the three size prices, not both.");
    if (args.fullDetailPrice !== undefined && args.removeFullDetailPrice === true)
        throw new mcp_tools_1.ToolInputError("Give fullDetailPrice or removeFullDetailPrice, not both.");
    if (args.name !== undefined)
        change.name = text(args.name, 100);
    if (args.description !== undefined)
        change.description = text(args.description, 140);
    if (args.durationMinutes !== undefined)
        change.duration = args.durationMinutes;
    if (typeof args.price === "number") {
        const each = cents(args.price);
        change.vehiclePrices = { sedan: each, suv_truck: each, van_3row: each };
    }
    if (typeof args.sedanPrice === "number")
        change.vehiclePrices = { sedan: cents(args.sedanPrice), suv_truck: cents(args.suvTruckPrice), van_3row: cents(args.vanPrice) };
    if (typeof args.fullDetailPrice === "number")
        change.fullDetailCents = cents(args.fullDetailPrice);
    if (args.removeFullDetailPrice === true)
        change.fullDetailCents = null;
    if (args.featured !== undefined)
        change.featured = args.featured;
    if (editing && Object.keys(change).length === 1)
        throw new mcp_tools_1.ToolInputError("What should change? Give a new name, description, durationMinutes, price, fullDetailPrice or featured.");
    const applied = (0, appointment_booking_1.applyServiceChange)(settings, change);
    if (!applied.ok)
        throw new mcp_tools_1.ToolInputError(problem(applied.code));
    return {
        change: editing ? `Change the service "${applied.before?.name}"` : "Add a service",
        ...(applied.before ? { before: showService(applied.before) } : {}),
        after: showService(applied.after),
        whatHappens: "Saved to admin Settings > Services, the same as editing it there. The booking page, quotes and new appointments use it right away; existing appointments and invoices keep their prices. A copy of the previous settings is kept in Settings history.",
        ...await stage(context, "services.write", "service", { change, revision: String(settings.revision ?? ""), name: applied.after.name }),
    };
}
// ---------- Confirm ----------
async function confirm(args, context) {
    const site = context.site;
    if (!site)
        throw new mcp_tools_1.ToolInputError("This connection can't make changes.");
    const hash = (0, mcp_store_1.sha256)(String(args.confirmationCode));
    const existing = await site.store.getDraft(hash);
    if (!existing || existing.grantId !== site.grantId || existing.kind === "open_times")
        throw new mcp_tools_1.ToolInputError("That confirmation code isn't valid. Preview the change again.");
    if (existing.state === "previewed" && !await site.store.hit(`changes:${site.grantId}`, exports.LIMITS.changesPerDay, DAY_MS, context.now)) {
        throw new mcp_tools_1.ToolInputError("That's the most changes Claude can make in one day. Make more from the admin app.");
    }
    const queued = await site.store.queueDraft(hash, site.grantId, context.now);
    if (queued.status === "expired")
        throw new mcp_tools_1.ToolInputError("That preview expired after 15 minutes. Nothing was saved. Preview it again.");
    if (!("draft" in queued))
        throw new mcp_tools_1.ToolInputError("That confirmation code isn't valid. Preview the change again.");
    // Asking again with the same code is safe: each change can only happen once.
    const draft = await waitFor(site, hash, queued.draft);
    if (draft?.state === "failed")
        throw new mcp_tools_1.ToolInputError(problem(draft.error ?? ""));
    if (draft?.state !== "saved" || !draft.result) {
        return { saved: false, pending: true, message: "Still saving. Call confirm_change again with the same confirmationCode in a few seconds to see the result. It can't happen twice." };
    }
    const result = draft.result;
    const link = (path) => `${site.origin}${path}`;
    switch (draft.kind) {
        case "appointment":
            return {
                saved: true, appointmentId: result.appointmentId, status: result.status,
                ...(result.depositLink ? { depositLink: result.depositLink } : {}),
                message: result.status === "confirmed" ? "Added and confirmed. It's on Nieman's calendar."
                    : result.depositLink ? "Added, and the time is held for the deposit. Give the owner the depositLink to send the customer; it wasn't sent."
                        : `Added as a draft, but the deposit link couldn't be made: ${problem(String(result.depositLinkError ?? ""))} The owner can make it later with preview_deposit_link or the admin app.`,
                adminLink: link(`/admin/appointments?appointment=${encodeURIComponent(String(result.appointmentId))}`),
            };
        case "deposit_link":
            return { saved: true, depositLink: result.url, message: "The time is held and the deposit link is ready. It was not sent: give the owner the link to send the customer." };
        case "expense":
            return { saved: true, expenseId: result.expenseId, message: `Logged $${result.total}.`, adminLink: link("/admin/expenses") };
        case "trip":
            return { saved: true, tripId: result.tripId, miles: result.miles, message: `Logged ${result.miles} miles.`, adminLink: link("/admin/expenses") };
        case "client_followup":
            return { saved: true, message: "Follow-up updated.", adminLink: link(`/admin/clients?id=${encodeURIComponent(String(result.clientId))}`) };
        case "invoice":
            return {
                saved: true, invoiceNumber: result.number, amount: result.total,
                message: `Invoice ${result.number} created. It hasn't been sent; open it to review and send it.`,
                adminLink: link(`/admin/invoices?invoice=${encodeURIComponent(String(result.invoiceId))}`),
            };
        case "service":
            return {
                saved: true, serviceId: result.serviceId,
                message: `${result.added ? "Added" : "Updated"} ${result.name} in Settings > Services. The booking page shows it now.`,
                adminLink: link("/admin/appointments"),
            };
        default:
            return { saved: true };
    }
}
const PREVIEW = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false };
exports.siteTools = [
    {
        name: "find_open_times", title: "Find open times", scope: "business.read",
        description: "Open start times for a job of a given length over the next days, using Nieman's booking hours, travel time between jobs, booked appointments and busy time on his Google Calendar.",
        inputSchema: openTimesSchema, run: openTimes,
    },
    {
        name: "preview_appointment", title: "Preview a new appointment", scope: "appointments.write", annotations: PREVIEW,
        description: "Step 1 of adding an appointment. Checks the details with the admin app's rules and returns what would be saved, the rest of that day's schedule, and a confirmation code. Saves nothing. For an existing customer, find them with find_clients first and pass clientId.",
        inputSchema: appointmentSchema, run: previewAppointment,
    },
    {
        name: "preview_deposit_link", title: "Preview a deposit link", scope: "appointments.write", annotations: PREVIEW,
        description: "Step 1 of making the $50 deposit link for a draft appointment that doesn't have one yet (new appointments get theirs automatically), which holds the time while the customer pays. The link is never sent to the customer; the owner gets it. Saves nothing yet.",
        inputSchema: { type: "object", additionalProperties: false, required: ["appointmentId"], properties: { appointmentId: { type: "string", pattern: ID, maxLength: 128, description: "The draft appointment's id, from list_appointments or confirm_change." } } },
        run: previewDepositLink,
    },
    {
        name: "preview_expense", title: "Preview an expense", scope: "expenses.write", annotations: PREVIEW,
        description: "Step 1 of logging a business expense the owner tells you about. Shows the category and Schedule C line and flags a likely duplicate. Saves nothing. (Receipts with photos are better sent to the Telegram bot or the Expenses page.)",
        inputSchema: expenseSchema, run: previewExpense,
    },
    {
        name: "preview_trip", title: "Preview a mileage trip", scope: "expenses.write", annotations: PREVIEW,
        description: "Step 1 of logging an errand for the mileage deduction, like a supply run. Job-day mileage is already automatic. Saves nothing.",
        inputSchema: tripSchema, run: previewTrip,
    },
    {
        name: "preview_client_followup", title: "Preview a client follow-up update", scope: "clients.write", annotations: PREVIEW,
        description: "Step 1 of setting a client's next follow-up date, adding a follow-up note, or marking them contacted today. Saves nothing. To write a check-in text for the owner to send, just draft it in the chat; nothing here messages customers.",
        inputSchema: followupSchema, run: previewFollowup,
    },
    {
        name: "preview_invoice", title: "Preview an invoice", scope: "invoices.write", annotations: PREVIEW,
        description: "Step 1 of creating an invoice for a job, a saved client, or anyone else. Shows the lines, tax, credits and amount due. Saves nothing. The invoice is never sent to the customer by Claude.",
        inputSchema: invoiceSchema, run: previewInvoice,
    },
    {
        name: "preview_service", title: "Preview a service change", scope: "services.write", annotations: PREVIEW,
        description: "Step 1 of changing a service in admin Settings > Services (rename it, change its description, length, prices, with-a-full-detail price, or featured) or adding a new one. Shows before and after. Saves nothing. Services can't be deleted here; do that in the admin app.",
        inputSchema: serviceSchema, run: previewService,
    },
    {
        name: "confirm_change", title: "Save a previewed change",
        description: "Step 2: saves the change from a preview_* tool, exactly as previewed. Call it only after the owner has seen the preview and said yes in this conversation.",
        inputSchema: { type: "object", additionalProperties: false, required: ["confirmationCode"], properties: { confirmationCode: { type: "string", pattern: CODE_PATTERN, maxLength: 40, description: "The confirmationCode from the preview." } } },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        run: confirm,
    },
];
// The tools this connection should see: find_open_times always, each preview when its kind of change is turned
// on for the site, and confirm_change when any is.
function toolsFor(enabled) {
    return exports.siteTools.filter(tool => tool.name === "confirm_change" ? enabled.length > 0 : !tool.scope || tool.scope === "business.read" || enabled.includes(tool.scope));
}
