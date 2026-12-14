"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.APPOINTMENT_TOOL_NAMES = exports.appointmentTools = exports.LIMITS = exports.SAVE_WAIT_MS = exports.DRAFT_TTL_MS = void 0;
// The connector's only write: adding an appointment, in two steps so nothing is saved until the owner says yes.
//
//   1. preview_appointment checks the details with the admin form's own rules (and fills in a saved client's
//      details), shows what would be saved and what else is on that day, and returns a one-time confirmation code.
//      Nothing is saved yet, apart from the draft in the connector's own database.
//   2. create_appointment takes only that code, so what gets saved is exactly what was previewed. It works for 15
//      minutes, only once, and only on the connection that previewed it.
//
// Saving isn't done here. The connector's service account can't write business data, so confirming only marks
// the draft "queued" in the mcp-auth database. The mcpSaveAppointment function, which runs as the site, checks the
// connection again and saves it with the same code path as the admin form (mcp-appointment-saver.ts). Claude can
// only create: there is no tool to change, move, cancel or delete anything, and a clash with another job or a busy
// time on the owner's calendar is refused, never overridden.
const appointment_booking_1 = require("./appointment-booking");
const appointment_clients_1 = require("./appointment-clients");
const mcp_store_1 = require("./mcp-store");
const mcp_tools_1 = require("./mcp-tools");
exports.DRAFT_TTL_MS = 15 * 60 * 1000;
// How long create_appointment waits for the save before telling Claude to ask again.
exports.SAVE_WAIT_MS = 20 * 1000;
const POLL_MS = 600;
exports.LIMITS = { previewsPerHour: 60, createsPerDay: 25 };
const CODE_PATTERN = "^ndappt_[A-Za-z0-9_-]{32}$";
const DAY_MS = 24 * 60 * 60 * 1000;
const text = (value, max) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
const dollars = (cents) => typeof cents === "number" && Number.isFinite(cents) ? Math.round(cents) / 100 : null;
const easternTime = (ms) => new Date(ms).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
const easternDay = (ms) => new Date(ms).toLocaleDateString("en-US", { timeZone: "America/New_York", weekday: "long", month: "long", day: "numeric", year: "numeric" });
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
// What the site's error codes mean, in words Claude can pass on.
const PROBLEMS = {
    invalid_time: "Choose a start time in the future (within 2 years) and a length from 15 minutes to 12 hours.",
    invalid_details: "It needs the customer's name and a valid 10-digit US phone number (or an email address if there's no phone).",
    invalid_price: "The price isn't valid.",
    invalid_deposit: "The deposit choice isn't valid.",
    invalid_identifier: "That client ID isn't valid. Look the client up with find_clients.",
    record_not_found: "Couldn't find that client. Look them up with find_clients.",
    time_unavailable: "That time is already taken: it overlaps another job (with travel time) or a busy time on Nieman's calendar. Nothing was saved. Pick another time and preview again.",
    calendar_unavailable: "Couldn't check Nieman's Google Calendar just now, so nothing was saved. Try again in a minute.",
    not_allowed: "This Claude connection isn't allowed to add appointments anymore. Reconnect the connector in Claude.",
    expired: "That confirmation took too long to process. Nothing was saved. Preview the appointment again.",
    appointments_off: "Appointments aren't turned on for the site, so nothing was saved.",
};
const problem = (code) => PROBLEMS[code] ?? "Couldn't save the appointment. Nothing was saved. Try again in a minute.";
const previewSchema = {
    type: "object", additionalProperties: false, required: ["service", "date", "time"],
    properties: {
        clientId: { type: "string", pattern: "^[\\w-]{1,128}$", maxLength: 128, description: "A saved client's id from find_clients. Their name, phone, email and address on file fill in anything not given here." },
        customer: { type: "string", maxLength: 150, description: "Customer's full name. Needed unless clientId is given." },
        phone: { type: "string", maxLength: 48, description: "Customer's 10-digit US phone number. Needed for a new customer unless there's an email." },
        email: { type: "string", maxLength: 250, description: "Customer's email, if known." },
        address: { type: "string", maxLength: 400, description: "Street address where the job is, like \"12 Oak St, Arden, NC 28704\". Leave out for a saved client to use the address on file." },
        service: { type: "string", maxLength: 150, description: "The service. Use a service name from Settings when one fits (like Full Detail); its usual length and price are filled in." },
        vehicle: { type: "string", maxLength: 150, description: "The vehicle, like \"2019 Honda Pilot\"." },
        vehicleSize: { type: "string", enum: ["sedan", "suv_truck", "van_3row"], maxLength: 20, description: "Vehicle size for the service's price list: sedan (sedan/coupe), suv_truck (SUV/truck), van_3row (van or 3-row SUV)." },
        date: { type: "string", pattern: "^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$", maxLength: 10, description: "Day of the appointment, YYYY-MM-DD, Eastern time." },
        time: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$", maxLength: 5, description: "Start time, 24-hour HH:MM, Eastern time. 1:30 PM is 13:30." },
        durationMinutes: { type: "integer", minimum: 15, maximum: 720, description: "How long the job takes, in minutes. Default: the service's usual length." },
        price: { type: "number", minimum: 0, maximum: 100000, description: "Price estimate in US dollars, before tax. Default: the service's price for the vehicle size, or the lead's quote." },
        deposit: { type: "string", enum: ["required", "waived"], maxLength: 10, description: "\"waived\": confirmed right away and put on the calendar. \"required\" (default unless the client's saved default is waived): saved as a draft, and Nieman sends the $50 deposit link from admin to hold the time." },
        notes: { type: "string", maxLength: 1500, description: "Notes for the job, like focus areas or gate codes. Shown to the customer as preparation notes." },
    },
};
async function preview(args, context) {
    const write = context.write;
    if (!write)
        throw new mcp_tools_1.ToolInputError("Adding appointments isn't turned on for this connection.");
    const { data, now } = context;
    if (!await write.store.hit(`previews:${write.grantId}`, exports.LIMITS.previewsPerHour, 60 * 60 * 1000, now)) {
        throw new mcp_tools_1.ToolInputError("Too many previews in the last hour. Try again later.");
    }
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
        estimateCents = Math.round(args.price * 100);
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
    const code = (0, mcp_store_1.randomToken)("ndappt_", 24);
    const draft = { grantId: write.grantId, uid: write.uid, input, createdAt: now, expiresAt: now + exports.DRAFT_TTL_MS, state: "previewed", queuedAt: null, finishedAt: null, result: null, error: null };
    await write.store.putDraft((0, mcp_store_1.sha256)(code), draft);
    const typedAddress = text(args.address, 400);
    const addressOnFile = !typedAddress && appointment.address ? `Address on file${town(appointment.address) ? ` in ${town(appointment.address)}` : ""}` : null;
    const confirmed = appointment.status === "confirmed";
    return {
        saved: false,
        confirmationCode: code,
        codeExpires: easternTime(now + exports.DRAFT_TTL_MS),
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
                : `$${dollars(appointment.depositCents)} deposit. It's saved as a draft, and Nieman sends the deposit link from admin to hold the time.`,
            notes: appointment.preparation || null,
            fromSavedClient: !!appointment.clientId,
        },
        sameDay,
        nextStep: "Nothing is saved yet. Show the owner these details and ask them to confirm. Only after they say yes, call create_appointment with this confirmationCode. If anything changes, preview again.",
        ...(sameDay.some(row => row.overlaps) ? { warning: "This overlaps another appointment that day, so saving will be refused. Suggest another time." } : {}),
    };
}
async function create(args, context) {
    const write = context.write;
    if (!write)
        throw new mcp_tools_1.ToolInputError("Adding appointments isn't turned on for this connection.");
    const hash = (0, mcp_store_1.sha256)(String(args.confirmationCode));
    const existing = await write.store.getDraft(hash);
    if (!existing || existing.grantId !== write.grantId)
        throw new mcp_tools_1.ToolInputError("That confirmation code isn't valid. Preview the appointment again.");
    if (existing.state === "previewed" && !await write.store.hit(`creates:${write.grantId}`, exports.LIMITS.createsPerDay, DAY_MS, context.now)) {
        throw new mcp_tools_1.ToolInputError("That's the most appointments Claude can add in one day. Add more from the admin app.");
    }
    const queued = await write.store.queueDraft(hash, write.grantId, context.now);
    if (queued.status === "missing" || queued.status === "wrong_connection")
        throw new mcp_tools_1.ToolInputError("That confirmation code isn't valid. Preview the appointment again.");
    if (queued.status === "expired")
        throw new mcp_tools_1.ToolInputError("That preview expired after 15 minutes. Nothing was saved. Preview the appointment again.");
    if (!("draft" in queued))
        throw new mcp_tools_1.ToolInputError("That confirmation code isn't valid. Preview the appointment again.");
    // Wait for the site to save it. Asking again with the same code is safe: it can only ever be saved once.
    let draft = queued.draft;
    for (let waited = 0; draft && (draft.state === "queued" || draft.state === "previewed") && waited < exports.SAVE_WAIT_MS; waited += POLL_MS) {
        await write.sleep(POLL_MS);
        draft = await write.store.getDraft(hash);
    }
    if (draft?.state === "saved" && draft.result) {
        const confirmed = draft.result.status === "confirmed";
        return {
            saved: true,
            appointmentId: draft.result.appointmentId,
            status: draft.result.status,
            message: confirmed
                ? "Added and confirmed. It's on Nieman's calendar."
                : "Added as a draft. Send the deposit link from the admin app to hold the time.",
            adminLink: `${write.origin}/admin/appointments?appointment=${encodeURIComponent(draft.result.appointmentId)}`,
        };
    }
    if (draft?.state === "failed")
        throw new mcp_tools_1.ToolInputError(problem(draft.error ?? ""));
    return {
        saved: false, pending: true,
        message: "Still saving. Call create_appointment again with the same confirmationCode in a few seconds to see the result. It can't be booked twice.",
    };
}
exports.appointmentTools = [
    {
        name: "preview_appointment",
        title: "Preview a new appointment",
        description: "Step 1 of adding an appointment to Nieman's schedule. Checks the details with the admin app's rules and returns what would be saved, the rest of that day's schedule, and a confirmation code. Saves nothing. Show the preview to the owner and wait for their yes before create_appointment. For an existing customer, find them with find_clients first and pass clientId.",
        inputSchema: previewSchema,
        // It saves nothing in the business data: only a short-lived draft in the connector's own database.
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        run: preview,
    },
    {
        name: "create_appointment",
        title: "Add the previewed appointment",
        description: "Step 2: saves the appointment from preview_appointment, exactly as previewed. Call it only after the owner has seen the preview and said yes. It can only add an appointment; it can't change or cancel one. A time that clashes with another job or the owner's calendar is refused.",
        inputSchema: {
            type: "object", additionalProperties: false, required: ["confirmationCode"],
            properties: { confirmationCode: { type: "string", pattern: CODE_PATTERN, maxLength: 40, description: "The confirmationCode from preview_appointment." } },
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        run: create,
    },
];
exports.APPOINTMENT_TOOL_NAMES = new Set(exports.appointmentTools.map(tool => tool.name));
