"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.api = exports.notifyLeadAddonUpdate = exports.notifyAppointmentBooked = exports.mcpSiteRequest = exports.mcp = exports.mileageForFinishedJobs = exports.expenseMaintenance = exports.invoiceReminders = exports.salesTaxReminders = exports.sendQueuedEmail = exports.appointmentMaintenance = void 0;
const https_1 = require("firebase-functions/v2/https");
const firestore_1 = require("firebase-functions/v2/firestore");
const scheduler_1 = require("firebase-functions/v2/scheduler");
const firebase_functions_1 = require("firebase-functions");
const params_1 = require("firebase-functions/params");
const admin = __importStar(require("firebase-admin"));
const node_crypto_1 = require("node:crypto");
const firestore_2 = require("firebase-admin/firestore");
admin.initializeApp();
const db = admin.firestore();
exports.appointmentMaintenance = (0, scheduler_1.onSchedule)({
    schedule: "every 5 minutes", region: "us-east1", timeoutSeconds: 300, maxInstances: 1, concurrency: 1,
}, async () => {
    if (process.env.ENABLE_APPOINTMENTS !== "true")
        return;
    const startedAt = Date.now();
    try {
        const { reconcileAppointments } = await Promise.resolve().then(() => __importStar(require("./appointments")));
        await reconcileAppointments(db);
        const { reconcileInvoiceCheckouts } = await Promise.resolve().then(() => __importStar(require("./invoice-payments")));
        await reconcileInvoiceCheckouts(db);
        const { reconcileGiftCardOrders } = await Promise.resolve().then(() => __importStar(require("./gift-cards")));
        await reconcileGiftCardOrders(db);
    }
    catch (error) {
        const { recordSchedulerRun } = await Promise.resolve().then(() => __importStar(require("./ops-health")));
        await recordSchedulerRun(db, startedAt, error);
        throw error;
    }
    const { recordSchedulerRun } = await Promise.resolve().then(() => __importStar(require("./ops-health")));
    await recordSchedulerRun(db, startedAt);
});
// Sends each customer email the moment it's queued, instead of waiting up to 5 minutes for the
// maintenance run. That run still retries anything that fails here.
exports.sendQueuedEmail = (0, firestore_1.onDocumentWritten)({
    document: "appointmentEmails/{emailId}", region: "us-east1", retry: false, maxInstances: 5,
}, async (event) => {
    if (process.env.ENABLE_APPOINTMENTS !== "true")
        return;
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    // Only newly queued mail. The trigger's own updates (lease, sent, retry) are ignored.
    if (!after?.nextAt || after.sentAt || (before && before.createdAt === after.createdAt))
        return;
    const { deliverQueuedEmail } = await Promise.resolve().then(() => __importStar(require("./appointment-email")));
    const { maintenanceEmailEligible } = await Promise.resolve().then(() => __importStar(require("./appointments")));
    await deliverQueuedEmail(db, event.params.emailId, maintenanceEmailEligible(db));
});
// Sales tax filing reminders on Telegram, once a day at 9 AM Eastern, for the frequency chosen on the Dashboard.
exports.salesTaxReminders = (0, scheduler_1.onSchedule)({
    schedule: "0 9 * * *", timeZone: "America/New_York", region: "us-east1", timeoutSeconds: 120, maxInstances: 1, concurrency: 1,
}, async () => {
    const { remindSalesTax } = await Promise.resolve().then(() => __importStar(require("./business-report")));
    await remindSalesTax(db);
});
// Automatic reminder emails for unpaid invoices, once a day at 10 AM Eastern. Invoices work before online
// booking launches, so this runs whether or not appointments are on.
exports.invoiceReminders = (0, scheduler_1.onSchedule)({
    schedule: "0 10 * * *", timeZone: "America/New_York", region: "us-east1", timeoutSeconds: 300, maxInstances: 1, concurrency: 1,
}, async () => {
    const { sendInvoiceReminders } = await Promise.resolve().then(() => __importStar(require("./invoice-payments")));
    const { sent } = await sendInvoiceReminders(db);
    firebase_functions_1.logger.info("Invoice reminders finished", { sent });
});
// Expenses: posts recurring costs and works through any job days still waiting for their mileage, once a day at
// 6 AM Eastern. Expenses work whether or not online booking is on.
exports.expenseMaintenance = (0, scheduler_1.onSchedule)({
    schedule: "0 6 * * *", timeZone: "America/New_York", region: "us-east1", timeoutSeconds: 300, maxInstances: 1, concurrency: 1,
}, async () => {
    const { postRecurring } = await Promise.resolve().then(() => __importStar(require("./expenses")));
    const { drainMileageQueue, queueJobDays } = await Promise.resolve().then(() => __importStar(require("./expense-mileage")));
    const { easternDate } = await Promise.resolve().then(() => __importStar(require("./appointment-booking")));
    const posted = await postRecurring(db);
    // Look again at the last week of jobs, so a day the job trigger missed still gets its trip. Days already
    // worked out with the same stops are left as they are.
    const now = Date.now();
    const rechecked = await queueJobDays(db, easternDate(now - 7 * 86400000), easternDate(now));
    const routed = await drainMileageQueue(db, 60);
    const { syncStripeFees } = await Promise.resolve().then(() => __importStar(require("./expense-stripe")));
    const stripeFees = await syncStripeFees(db, now).catch(error => ({ days: 0, error: error instanceof Error ? error.message : String(error) }));
    firebase_functions_1.logger.info("Expense maintenance finished", { posted, rechecked, routed, stripeFees });
});
// When a job is finished (or a finished job moves, changes address or becomes a drop-off), that day's mileage is worked out again.
exports.mileageForFinishedJobs = (0, firestore_1.onDocumentWritten)({
    document: "appointments/{appointmentId}", region: "us-east1", retry: false, maxInstances: 3,
}, async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    const counts = (data) => data?.status === "completed" && typeof data.start === "number";
    if (!counts(before) && !counts(after))
        return;
    if (counts(before) && counts(after) && before.start === after.start && before.address === after.address && !!before.dropOff === !!after.dropOff && before.name === after.name)
        return;
    const { easternDate } = await Promise.resolve().then(() => __importStar(require("./appointment-booking")));
    const days = new Set([before, after].filter(counts).map(data => easternDate(data.start)));
    const batch = db.batch();
    for (const day of days)
        batch.set(db.collection("mileageQueue").doc(day), { date: day, queuedAt: Date.now() });
    await batch.commit();
    const { drainMileageQueue } = await Promise.resolve().then(() => __importStar(require("./expense-mileage")));
    await drainMileageQueue(db, 5);
});
// The Claude connector: an MCP server with its own OAuth sign-in, reached through Hosting at /mcp.
// It runs as its own service account (mcp-connector@), which can read business data but write only to the
// separate "mcp-auth" database. Deployed only when ENABLE_MCP_CONNECTOR is on; see docs/claude-connector.md.
exports.mcp = (0, https_1.onRequest)({
    region: "us-east1", timeoutSeconds: 30, memory: "256MiB", maxInstances: 2, concurrency: 20, serviceAccount: "mcp-connector@",
}, async (req, res) => {
    const { handleMcp } = await Promise.resolve().then(() => __importStar(require("./mcp")));
    await handleMcp(req, res);
});
// Does the work the Claude connector hands to the site: a change the owner confirmed in Claude, or a lookup that
// needs the site's own access (open times read the owner's Google Calendar). The connector only writes a request
// to the mcp-auth database; this runs as the site, checks the connection again and uses the admin app's own code.
// Left out where the connector is off (staging writes ENABLE_MCP_CONNECTOR=false): the Firebase CLI checks every
// Firestore trigger's database during a deploy, even ones filtered out by --only, so a project without the mcp-auth
// database could not deploy anything while this trigger exists.
exports.mcpSiteRequest = process.env.ENABLE_MCP_CONNECTOR === "false" ? undefined : (0, firestore_1.onDocumentWritten)({
    document: "mcpSiteRequests/{requestId}", database: "mcp-auth", region: "us-east1", retry: false, maxInstances: 3, timeoutSeconds: 60,
}, async (event) => {
    if (event.data?.after.get("state") !== "queued" || event.data?.before.get("state") === "queued")
        return;
    const { getFirestore } = await Promise.resolve().then(() => __importStar(require("firebase-admin/firestore")));
    const { runSiteRequest, siteActions } = await Promise.resolve().then(() => __importStar(require("./mcp-site-requests")));
    const { sendTelegramMessage, telegramConfigured } = await Promise.resolve().then(() => __importStar(require("./telegram")));
    const origin = (process.env.HOSTING_ORIGIN || "https://niemansdetailing.com").replace(/\/+$/, "");
    await runSiteRequest({
        authDb: getFirestore(admin.app(), "mcp-auth"),
        async isOwner(uid) {
            const owner = await db.collection("adminUsers").doc(uid).get();
            return owner.exists && owner.get("role") !== "editor";
        },
        now: () => Date.now(),
        appointmentsOn: process.env.ENABLE_APPOINTMENTS === "true" || process.env.FUNCTIONS_EMULATOR === "true",
        actions: siteActions(db, origin),
        notify: async (text) => { if (telegramConfigured())
            await sendTelegramMessage(text); },
    }, event.params.requestId);
});
const COATING_LABELS = {
    single_step: "Single-step correction + coating", two_step: "Two-step correction + coating", recommend: "Help me choose",
};
const PAINT_LABELS = {
    new: "New / like new", light_swirls: "Light swirls", heavy_swirls: "Visible swirls / dull paint", unsure: "Not sure",
};
const CERAMIC_VEHICLE_LABELS = {
    sedan: "Sedan/Coupe", suv_truck: "SUV/Crossover", van_3row: "Truck/Van/Other",
};
function enumKey(input, labels) {
    return typeof input === "string" && Object.prototype.hasOwnProperty.call(labels, input) ? input : null;
}
const quoteFlowVersion = (input) => input === "ceramic-1" ? "ceramic-1" : input === "5" ? "5" : "4";
const VEHICLE_LABELS = {
    sedan: "Sedan/Coupe",
    suv_truck: "SUV/Truck",
    van_3row: "Van/3-Row SUV",
};
const SERVICE_LABELS = {
    quick: "Quick Once Over",
    full: "Full Detail",
    interior_only: "Interior Only",
    other: "Other",
    ceramic: "Ceramic Coating",
};
const ADDON_LABELS = {
    wax: "Premium Sealant",
    pethair: "Pet Hair",
    odor: "Odor/Ozone",
    engine: "Engine Bay Detail",
    soiled: "Heavily Soiled",
    ceramic: "Ceramic Consult",
    headlights: "Headlight Restoration",
};
const BASE = {
    sedan: { quick: 200, full: 300, interior_only: 200 },
    suv_truck: { quick: 250, full: 350, interior_only: 250 },
    van_3row: { quick: 300, full: 400, interior_only: 300 },
};
const ADDONS = {
    // Premium Sealant is the same price for every size as in "Customize your detail" (appointment-options.ts). The key stays "wax" for saved leads.
    wax: { sedan: 75, suv_truck: 75, van_3row: 75 },
    pethair: { sedan: 75, suv_truck: 75, van_3row: 75 },
    odor: { sedan: 35, suv_truck: 45, van_3row: 55 },
    // On its own or with anything but a full detail; see addonPrice.
    engine: { sedan: 120, suv_truck: 120, van_3row: 120 },
    soiled: { sedan: 40, suv_truck: 60, van_3row: 80 },
    ceramic: { sedan: 0, suv_truck: 0, van_3row: 0 },
    headlights: { sedan: 120, suv_truck: 120, van_3row: 120 },
};
const ENGINE_WITH_FULL_DETAIL = 50;
const addonPrice = (addon, vehicle, service) => addon === "engine" && service === "full" ? ENGINE_WITH_FULL_DETAIL : ADDONS[addon]?.[vehicle] || 0;
const INTERIOR_ONLY_ADDONS = new Set(["pethair", "soiled", "headlights"]);
function coerceVehicle(v) {
    const m = {
        sedan: "sedan", "sedan/coupe": "sedan", "sedan coupe": "sedan",
        suv_truck: "suv_truck", "suv/truck": "suv_truck", "suv truck": "suv_truck",
        suv: "suv_truck", crossover: "suv_truck", "suv/crossover": "suv_truck",
        truck: "suv_truck", pickup: "suv_truck", "pickup truck": "suv_truck", "truck/van": "suv_truck",
        van_3row: "van_3row", "van/3-row suv": "van_3row", "van/3 row suv": "van_3row",
        van: "van_3row", "3-row suv": "van_3row", "three-row suv": "van_3row",
    };
    const key = String(v || "").toLowerCase().trim();
    return Object.prototype.hasOwnProperty.call(m, key) ? m[key] : null;
}
function coerceService(s) {
    const m = {
        quick: "quick", "quick once over": "quick",
        full: "full", "full detail": "full",
        interior_only: "interior_only", "interior only": "interior_only", "interior-only": "interior_only",
        interior: "interior_only", "interior refresh": "interior_only", "interior-refresh": "interior_only",
        // Back-compat for any cached clients
        paint: "interior_only", "paint correction": "interior_only",
        other: "other",
        ceramic: "ceramic",
    };
    const key = String(s || "").toLowerCase().trim();
    return Object.prototype.hasOwnProperty.call(m, key) ? m[key] : null;
}
function coerceAddons(arr) {
    if (!Array.isArray(arr))
        return [];
    const valid = ["wax", "pethair", "odor", "engine", "soiled", "ceramic", "headlights"];
    return [...new Set(arr.map(x => String(x || "").toLowerCase().trim()).filter((x) => valid.includes(x)))];
}
function filterAddonsForService(service, addons) {
    if (service === "ceramic")
        return [];
    if (service !== "interior_only")
        return addons;
    return addons.filter((addon) => INTERIOR_ONLY_ADDONS.has(addon));
}
function computeQuote(vehicle, service, addons, coatingPackage = null) {
    if (service === "ceramic") {
        const base = coatingPackage === "single_step" ? 1000 : coatingPackage === "two_step" ? 1400 : null;
        if (base === null || vehicle === "van_3row")
            return { total: null, consult: true };
        return { total: base + (vehicle === "suv_truck" ? 400 : 0), consult: false };
    }
    if (service === "other")
        return { total: null, consult: true };
    let total = BASE[vehicle]?.[service] || 0;
    for (const a of addons)
        total += addonPrice(a, vehicle, service);
    return { total, consult: false };
}
function stripHtml(input) {
    return String(input || "").replace(/<[^>]*>/g, "").trim().slice(0, 2000);
}
function normalizeUSPhone(input) {
    const digits = String(input || "").replace(/\D/g, "");
    if (digits.length === 10)
        return { e164: "+1" + digits, national: `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` };
    if (digits.length === 11 && digits.startsWith("1"))
        return { e164: "+" + digits, national: `(${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}` };
    return { e164: null, national: null };
}
function getClientIP(req) {
    const xf = req.headers["x-forwarded-for"] || "";
    const ip = xf.split(",")[0]?.trim() || req.ip || null;
    return ip || null;
}
function coerceQuoteSessionId(input) {
    const value = String(input || "").trim();
    if (!/^[a-zA-Z0-9_-]{8,120}$/.test(value))
        return null;
    return value;
}
function coerceQuoteProgressEvent(input) {
    const value = String(input || "").toLowerCase().trim();
    if (value === "step_view")
        return "step_view";
    if (value === "lead_submitted")
        return "lead_submitted";
    return null;
}
function coerceQuoteStep(input) {
    const num = Number(input);
    if (!Number.isInteger(num) || num < 1 || num > 5)
        return null;
    return num;
}
function coerceUtm(input) {
    const keys = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];
    const source = (typeof input === "object" && input !== null) ? input : {};
    const utm = {};
    for (const key of keys) {
        const value = String(source[key] || "").trim().slice(0, 120);
        if (value)
            utm[key] = value;
    }
    return utm;
}
const HOSTING_ORIGIN_PARAM = (0, params_1.defineString)("HOSTING_ORIGIN", { default: "https://niemansdetailing.com" });
const TELEGRAM_BOT_TOKEN = (0, params_1.defineString)("TELEGRAM_BOT_TOKEN", { default: "" });
const TELEGRAM_CHAT_ID = (0, params_1.defineString)("TELEGRAM_CHAT_ID", { default: "" });
function telegramEnabled() {
    return !process.env.FUNCTIONS_EMULATOR && process.env.ENABLE_TELEGRAM_NOTIFICATIONS !== "false";
}
async function sendTelegramMessage(text) {
    const botToken = TELEGRAM_BOT_TOKEN.value();
    const chatId = TELEGRAM_CHAT_ID.value();
    if (!botToken || !chatId)
        throw new Error("Missing Telegram configuration");
    const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(5000),
    });
    if (!response.ok)
        throw new Error(`Telegram request failed (${response.status})`);
    const result = await response.json();
    if (!result.ok)
        throw new Error("Telegram did not accept the message");
}
// Health logging loads on demand, like the appointment modules, and never breaks the caller.
async function reportProblem(input) {
    try {
        const { recordOpsEvent } = await Promise.resolve().then(() => __importStar(require("./ops-health")));
        await recordOpsEvent(db, input);
    }
    catch {
        firebase_functions_1.logger.error("Health event not recorded", { source: input.source, code: input.code });
    }
}
// Deliver from the committed Firestore update, independently of the customer's tab.
// Failed sends throw so Firebase retries the event. Successful event IDs are recorded.
// A customer's booking lands on the calendar once their deposit is paid (it then waits for approval
// or is confirmed), or right away for a returning customer who needs no deposit.
// Owner-created appointments don't alert.
// The same trigger alerts when a customer pays an appointment online: the deposit or the balance. It keeps its
// original name because renaming a deployed trigger deletes and recreates it. Payments Nieman records himself
// don't alert, and invoices, gift cards and gift card redemptions send their own messages.
exports.notifyAppointmentBooked = (0, firestore_1.onDocumentWritten)({
    document: "appointments/{appointmentId}", region: "us-east1", retry: true,
}, async (event) => {
    if (!event.data || !telegramEnabled())
        return;
    const before = event.data.before.data();
    const after = event.data.after.data();
    if (!after)
        return;
    const booked = ["pending_approval", "confirmed"].includes(after.status);
    const depositCleared = booked && before?.status === "awaiting_deposit";
    const noDepositRequest = booked && !before && after.bookingChannel === "public";
    const depositPaid = before && !before.paidDeposit && after.paidDeposit ? after.paidDeposit : 0;
    const known = new Set((before?.payments ?? []).map(payment => payment.id));
    const paidOnline = before ? (after.payments ?? []).filter(payment => payment.method === "stripe" && !known.has(payment.id)) : [];
    if (!depositCleared && !noDepositRequest && !depositPaid && !paidOnline.length)
        return;
    const receipt = event.data.after.ref.collection("telegramNotifications")
        .doc((0, node_crypto_1.createHash)("sha256").update(event.id).digest("hex"));
    if ((await receipt.get()).exists)
        return;
    const when = (ms, options) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", ...options }).format(new Date(ms));
    const money = (cents) => "$" + (cents / 100).toFixed(2);
    let text;
    if (depositCleared || noDepositRequest) {
        const { eventDetails } = await Promise.resolve().then(() => __importStar(require("./appointment-calendar")));
        const details = eventDetails(event.params.appointmentId, after, HOSTING_ORIGIN_PARAM.value());
        text = [
            depositPaid ? `💳 ${after.name || "A customer"} paid their deposit: ${money(depositPaid)}` : null,
            (after.status === "pending_approval" ? "New booking (needs your approval)" : "New booking (confirmed)") +
                (noDepositRequest ? " · returning customer, no deposit" : ""),
            `When: ${when(after.start, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` +
                ` to ${when(after.end, { hour: "numeric", minute: "2-digit" })} ET`,
            details.description,
        ].filter(line => line !== null).join("\n");
    }
    else {
        const { remainingBalance } = await Promise.resolve().then(() => __importStar(require("./appointments")));
        const amount = paidOnline.reduce((sum, payment) => sum + payment.amount, 0);
        const tip = paidOnline.reduce((sum, payment) => sum + (payment.tipCents ?? 0), 0);
        const balance = remainingBalance(after);
        text = [
            paidOnline.length
                ? `💳 ${after.name || "A customer"} paid online: ${money(amount)}${tip ? ` + ${money(tip)} tip` : ""}.` +
                    (balance === null ? "" : balance ? ` ${money(balance)} still due.` : " Paid in full.")
                // The deposit settled after the appointment's start, so the booking was cancelled and a refund queued.
                : `💳 ${after.name || "A customer"} paid their deposit too late: ${money(depositPaid)}. The appointment time had passed, so it's being refunded.`,
            [after.service, after.vehicle, when(after.start, { weekday: "short", month: "short", day: "numeric" })].filter(Boolean).join(" · "),
            `Open: ${HOSTING_ORIGIN_PARAM.value()}/admin/appointments?appointment=${encodeURIComponent(event.params.appointmentId)}`,
        ].join("\n");
    }
    try {
        await sendTelegramMessage(text);
    }
    catch (error) {
        // Firebase retries this event; the Health page shows the failure in the meantime.
        await reportProblem({ source: "booking", code: "telegram_failed", ref: event.params.appointmentId,
            detail: error instanceof Error ? error.message : String(error) });
        throw error;
    }
    await receipt.set({ event_id: event.id, sent_at: firestore_2.FieldValue.serverTimestamp() });
});
exports.notifyLeadAddonUpdate = (0, firestore_1.onDocumentUpdated)({
    document: "leads/{leadId}", region: "us-east1", retry: true,
}, async (event) => {
    if (!event.data || !telegramEnabled())
        return;
    const before = event.data.before.data();
    const after = event.data.after.data();
    if (after.honeypot || after.status === "spam")
        return;
    const previousAddons = coerceAddons(before.addons).sort();
    const currentAddons = coerceAddons(after.addons).sort();
    if (previousAddons.join(",") === currentAddons.join(","))
        return;
    const receipt = event.data.after.ref.collection("addonNotifications")
        .doc((0, node_crypto_1.createHash)("sha256").update(event.id).digest("hex"));
    if ((await receipt.get()).exists)
        return;
    const vehicle = coerceVehicle(after.vehicle);
    const service = coerceService(after.service);
    const added = currentAddons.filter(addon => !previousAddons.includes(addon));
    const removed = previousAddons.filter(addon => !currentAddons.includes(addon));
    const labels = (addons) => addons.map(addon => ADDON_LABELS[addon]).join(", ") || "None";
    const price = (total) => typeof total === "number" && Number.isFinite(total) ? `$${total}` : "Confirm by text";
    const text = [
        `Quote updated: ${vehicle ? VEHICLE_LABELS[vehicle] : "Vehicle"} • ${service ? SERVICE_LABELS[service] : "Detail"}`,
        `Name: ${after.name || "Not provided (text quote request)"}`,
        `Phone: ${after.phone_normalized || after.phone || "Not provided"}`,
        added.length ? `Added: ${labels(added)}` : null,
        removed.length ? `Removed: ${labels(removed)}` : null,
        `Current add-ons: ${labels(currentAddons)}`,
        `Previous total: ${price(before.quoted_total)}`,
        `Updated total: ${price(after.quoted_total)}`,
        `Open: ${HOSTING_ORIGIN_PARAM.value()}/admin/index.html?id=${encodeURIComponent(event.params.leadId)}`,
    ].filter(Boolean).join("\n");
    await sendTelegramMessage(text);
    await receipt.set({ event_id: event.id, sent_at: firestore_2.FieldValue.serverTimestamp() });
});
exports.api = (0, https_1.onRequest)({ region: "us-east1", timeoutSeconds: 120 }, async (req, res) => {
    const HOSTING_ORIGIN = HOSTING_ORIGIN_PARAM.value();
    const ALLOWED_ORIGINS = new Set([
        HOSTING_ORIGIN,
        "http://localhost:5500",
        "http://127.0.0.1:5500",
        "http://localhost:5000",
        "http://127.0.0.1:5000",
        "http://localhost:5010",
        "http://127.0.0.1:5010",
    ]);
    const origin = req.headers["origin"] || "";
    const allowOrigin = ALLOWED_ORIGINS.has(origin) ? origin : "";
    // CORS headers
    if (allowOrigin) {
        res.setHeader("Access-Control-Allow-Origin", allowOrigin);
        res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Max-Age", "3600");
    if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
    }
    // Routes handled here
    const path = (req.path || req.originalUrl || "").toString().split("?")[0].replace(/\/+$/, "");
    const isCreateLeadRoute = path.endsWith("/createLead");
    const isQuoteProgressRoute = path.endsWith("/quoteProgress");
    const isLeadOptionsRoute = path.endsWith("/leadOptions");
    res.setHeader("Cache-Control", "no-store");
    if (path.startsWith("/api/appointments/")) {
        if (process.env.ENABLE_APPOINTMENTS !== "true" && process.env.FUNCTIONS_EMULATOR !== "true") {
            res.status(404).json({ ok: false, error: "not_found" });
            return;
        }
        if (origin && !allowOrigin) {
            res.status(403).json({ ok: false, error: "access_denied" });
            return;
        }
        const { handleAppointments, handleStripeWebhook } = await Promise.resolve().then(() => __importStar(require("./appointments")));
        // The PDF link in receipt emails opens straight from the customer's mail app, so it is a GET.
        if (path === "/api/appointments/receipt") {
            const { handleReceiptDownload } = await Promise.resolve().then(() => __importStar(require("./appointments")));
            await handleReceiptDownload(db, req, res);
            return;
        }
        if (path === "/api/appointments/stripe-webhook") {
            await handleStripeWebhook(db, req, res);
            return;
        }
        await handleAppointments(db, admin.auth(), req, res, path.slice("/api/appointments/".length));
        return;
    }
    // Owner-only invoices and receipts. Not tied to online booking, so they work before appointments launch.
    if (path.startsWith("/api/invoices/")) {
        if (origin && !allowOrigin) {
            res.status(403).json({ ok: false, error: "access_denied" });
            return;
        }
        const { handleInvoices } = await Promise.resolve().then(() => __importStar(require("./invoices")));
        await handleInvoices(db, admin.auth(), req, res, path.slice("/api/invoices/".length));
        return;
    }
    // Owner-only expenses and mileage, plus the Telegram webhook that logs receipt photos.
    if (path.startsWith("/api/expenses/")) {
        if (origin && !allowOrigin) {
            res.status(403).json({ ok: false, error: "access_denied" });
            return;
        }
        const { handleExpenses } = await Promise.resolve().then(() => __importStar(require("./expenses")));
        await handleExpenses(db, admin.auth(), req, res, path.slice("/api/expenses/".length));
        return;
    }
    // The customer invoice pay page. Links carry their own token, so no sign-in.
    if (path.startsWith("/api/pay/")) {
        if (origin && !allowOrigin) {
            res.status(403).json({ ok: false, error: "access_denied" });
            return;
        }
        const { handleInvoicePay } = await Promise.resolve().then(() => __importStar(require("./invoice-payments")));
        await handleInvoicePay(db, req, res, path.slice("/api/pay/".length));
        return;
    }
    // Gift cards: buying one and checking a balance are public; the owner's tools need an admin sign-in.
    if (path.startsWith("/api/gift-cards/")) {
        if (origin && !allowOrigin) {
            res.status(403).json({ ok: false, error: "access_denied" });
            return;
        }
        const { handleGiftCards } = await Promise.resolve().then(() => __importStar(require("./gift-cards")));
        await handleGiftCards(db, admin.auth(), req, res, path.slice("/api/gift-cards/".length));
        return;
    }
    // Anonymous JavaScript error reports from the site's own pages, for the admin Health page.
    if (path.endsWith("/clientError")) {
        if (req.method !== "POST" || !allowOrigin || (req.rawBody?.length ?? 0) > 4096) {
            res.status(204).send("");
            return;
        }
        let report = req.body;
        if (typeof report === "string" || Buffer.isBuffer(report)) {
            try {
                report = JSON.parse(report.toString());
            }
            catch {
                report = null;
            }
        }
        try {
            const { recordBrowserError } = await Promise.resolve().then(() => __importStar(require("./ops-health")));
            await recordBrowserError(db, report);
        }
        catch {
            // Error reporting is best effort.
        }
        res.status(204).send("");
        return;
    }
    if (!isCreateLeadRoute && !isQuoteProgressRoute && !isLeadOptionsRoute) {
        res.status(404).json({ ok: false, error: "not_found" });
        return;
    }
    if (req.method !== "POST") {
        res.status(405).json({ ok: false, error: "method_not_allowed" });
        return;
    }
    // A short-lived capability grants access only to this lead's package and add-ons.
    // Contact details are never returned and public Firestore writes remain denied.
    if (isLeadOptionsRoute) {
        try {
            const { id, token, action, addons: requestedAddons } = req.body || {};
            if (!/^[a-zA-Z0-9_-]{1,80}$/.test(String(id || "")) || !/^[a-f0-9]{64}$/.test(String(token || ""))) {
                res.status(403).json({ ok: false, error: "invalid_or_expired" });
                return;
            }
            if (action !== "read" && action !== "save") {
                res.status(400).json({ ok: false, error: "invalid_action" });
                return;
            }
            const allowed = ["wax", "pethair", "soiled", "headlights", "engine"];
            if (action === "save" && (!Array.isArray(requestedAddons) || requestedAddons.length > allowed.length || requestedAddons.some((a) => !allowed.includes(String(a))))) {
                res.status(400).json({ ok: false, error: "invalid_addons" });
                return;
            }
            const ref = db.collection("leads").doc(id);
            const result = await db.runTransaction(async (tx) => {
                const snap = await tx.get(ref);
                const lead = snap.data();
                if (!lead || lead.honeypot || lead.addon_token_hash !== (0, node_crypto_1.createHash)("sha256").update(token).digest("hex") || (!Number.isFinite(lead.addon_token_expires_at) || lead.addon_token_expires_at <= Date.now()))
                    return null;
                const vehicle = coerceVehicle(lead.vehicle);
                const service = coerceService(lead.service);
                const addons = action === "save" ? filterAddonsForService(service, coerceAddons(requestedAddons)) : lead.addons;
                const quote = computeQuote(vehicle, service, addons, enumKey(lead.coating_package, COATING_LABELS));
                if (action === "save")
                    tx.update(ref, {
                        addons, quoted_total: quote.total, quote_note: quote.consult ? "consult" : null,
                        addons_updated_at: firestore_2.FieldValue.serverTimestamp(),
                    });
                return { vehicle, service, addons, quoted_total: quote.total, consult: quote.consult,
                    ...(service === "ceramic" ? { coating_package: lead.coating_package, paint_condition: lead.paint_condition } : {}),
                    addon_prices: Object.fromEntries(allowed.filter(a => filterAddonsForService(service, [a]).length).map(a => [a, addonPrice(a, vehicle, service)])) };
            });
            if (!result) {
                res.status(403).json({ ok: false, error: "invalid_or_expired" });
                return;
            }
            res.status(200).json({ ok: true, ...result });
        }
        catch (e) {
            firebase_functions_1.logger.error("leadOptions error", e);
            res.status(500).json({ ok: false, error: "internal" });
        }
        return;
    }
    if (isQuoteProgressRoute) {
        try {
            const body = (req.body || {});
            const sessionId = coerceQuoteSessionId(body.session_id);
            const event = coerceQuoteProgressEvent(body.event);
            const clientTimestamp = String(body.ts_client || "").trim().slice(0, 80) || null;
            const sessionStartedAt = String(body.session_started_at || "").trim().slice(0, 80) || null;
            if (!sessionId || !event) {
                res.status(400).json({ ok: false, error: "invalid_fields:session_id,event" });
                return;
            }
            const eventPayload = {
                session_id: sessionId,
                page: body.page === "ceramic-quote" ? "ceramic-quote" : "quote",
                flow_version: quoteFlowVersion(body.flow_version),
                last_event: event,
                last_seen_at: firestore_2.FieldValue.serverTimestamp(),
                event_count: firestore_2.FieldValue.increment(1),
                referrer_last: String(body.referrer || req.headers["referer"] || "").toString().slice(0, 1024) || null,
                user_agent_last: String(req.headers["user-agent"] || "").toString().slice(0, 512),
                ip_last: getClientIP(req),
                utm: coerceUtm(body.utm),
            };
            if (clientTimestamp)
                eventPayload.ts_last_client = clientTimestamp;
            if (sessionStartedAt)
                eventPayload.session_started_at = sessionStartedAt;
            if (event === "step_view") {
                const step = coerceQuoteStep(body.step);
                if (!step) {
                    res.status(400).json({ ok: false, error: "invalid_fields:step" });
                    return;
                }
                const stepKey = `step_${step}`;
                eventPayload.last_step = stepKey;
                eventPayload.last_step_number = step;
                eventPayload.steps_seen = firestore_2.FieldValue.arrayUnion(stepKey);
            }
            if (event === "lead_submitted") {
                eventPayload.last_step = "submitted";
                eventPayload.last_step_number = 5;
                eventPayload.completed = true;
                eventPayload.completed_at = firestore_2.FieldValue.serverTimestamp();
                eventPayload.steps_seen = firestore_2.FieldValue.arrayUnion(body.flow_version === "5" ? "step_3" : "step_4", "submitted");
                eventPayload.capture_method = body.capture_method === "exit_intent" ? "exit_intent" : "quiz";
            }
            await db.collection("quotePageSessions").doc(sessionId).set(eventPayload, { merge: true });
            res.status(200).json({ ok: true });
            return;
        }
        catch (e) {
            firebase_functions_1.logger.error("quoteProgress error", e);
            res.status(500).json({ ok: false, error: "internal" });
            return;
        }
    }
    try {
        const body = (req.body || {});
        const vehicle = coerceVehicle(body.vehicle);
        const service = coerceService(body.service);
        const coatingPackage = enumKey(body.coating_package, COATING_LABELS);
        const paintCondition = enumKey(body.paint_condition, PAINT_LABELS);
        const addons = filterAddonsForService(service, coerceAddons(body.addons));
        const isRecovery = body.capture_method === "exit_intent";
        const name = String(body.name || "").trim().slice(0, 120);
        const phoneRaw = String(body.phone || "").trim();
        const { e164: phone_normalized } = normalizeUSPhone(phoneRaw);
        const zip = String(body.zip || "").replace(/\D/g, "").slice(0, 5) || null;
        const notes = stripHtml(body.notes);
        const utm = typeof body.utm === "object" && body.utm !== null ? body.utm : {};
        const honeypot = Boolean(body.honeypot);
        // Validate required fields
        const errors = [];
        if (!vehicle)
            errors.push("vehicle");
        if (!service)
            errors.push("service");
        if (service === "ceramic" && !coatingPackage)
            errors.push("coating_package");
        if (service === "ceramic" && !paintCondition)
            errors.push("paint_condition");
        if (!name && !isRecovery)
            errors.push("name");
        if (!phone_normalized)
            errors.push("phone");
        if (zip && !/^\d{5}$/.test(zip))
            errors.push("zip");
        if (errors.length) {
            res.status(400).json({ ok: false, error: `invalid_fields:${errors.join(',')}` });
            return;
        }
        // TypeScript knows vehicle and service are not null here
        const suppliedToken = body.update_token;
        if (suppliedToken !== undefined && !/^[a-f0-9]{64}$/.test(String(suppliedToken))) {
            res.status(400).json({ ok: false, error: "invalid_token" });
            return;
        }
        const updateToken = suppliedToken || (0, node_crypto_1.randomBytes)(32).toString("hex");
        const tokenHash = (0, node_crypto_1.createHash)("sha256").update(updateToken).digest("hex");
        const quote = computeQuote(vehicle, service, addons, coatingPackage);
        const payload = {
            vehicle,
            service,
            page: service === "ceramic" ? "ceramic-quote" : "quote",
            ...(service === "ceramic" ? {
                coating_package: coatingPackage, paint_condition: paintCondition,
                vehicle_details: stripHtml(body.vehicle_details).slice(0, 120),
            } : {}),
            addons,
            capture_method: isRecovery ? "exit_intent" : "quiz",
            flow_version: service === "ceramic" ? "ceramic-1" : quoteFlowVersion(body.flow_version),
            addon_token_hash: tokenHash,
            addon_token_expires_at: Date.now() + 24 * 60 * 60 * 1000,
            zip,
            notes,
            name,
            phone: phoneRaw,
            phone_normalized: phone_normalized || null,
            quoted_total: quote.consult ? null : quote.total,
            quote_note: quote.consult ? "consult" : null,
            utm,
            ts: new Date().toISOString(),
            status: honeypot ? "spam" : "new",
            honeypot,
            user_agent: (body.user_agent || req.headers["user-agent"] || "").toString().slice(0, 512),
            referrer: (body.referrer || req.headers["referer"] || "").toString().slice(0, 1024),
            ip: getClientIP(req),
            created_at: firestore_2.FieldValue.serverTimestamp(),
        };
        // Write to Firestore
        const ref = db.collection("leads").doc(tokenHash);
        const created = await db.runTransaction(async (tx) => {
            if ((await tx.get(ref)).exists)
                return false;
            tx.create(ref, payload);
            const sessionId = coerceQuoteSessionId(body.session_id);
            if (sessionId && !honeypot)
                tx.set(db.collection("quotePageSessions").doc(sessionId), {
                    session_id: sessionId, page: payload.page, flow_version: payload.flow_version,
                    session_started_at: String(body.session_started_at || payload.ts).slice(0, 80),
                    completed: true, completed_at: firestore_2.FieldValue.serverTimestamp(), last_seen_at: firestore_2.FieldValue.serverTimestamp(),
                    capture_method: payload.capture_method, utm: coerceUtm(body.utm),
                    steps_seen: firestore_2.FieldValue.arrayUnion("submitted"),
                }, { merge: true });
            return true;
        });
        if (!created) {
            res.status(200).json({ ok: true, id: ref.id, update_token: updateToken });
            return;
        }
        // Send Telegram notification
        try {
            if (!honeypot && telegramEnabled()) {
                const vLabel = (service === "ceramic" ? CERAMIC_VEHICLE_LABELS : VEHICLE_LABELS)[vehicle];
                const sLabel = SERVICE_LABELS[service];
                const pricePart = quote.consult ? "consult" : `$${quote.total}`;
                const addonsList = addons.map(a => ADDON_LABELS[a]).join(", ") || "None";
                const phonePretty = payload.phone_normalized ? payload.phone_normalized : payload.phone;
                const openLink = `${HOSTING_ORIGIN}/admin/index.html?id=${encodeURIComponent(ref.id)}`;
                const text = [
                    `New Lead: ${vLabel} • ${sLabel} • ${pricePart}`,
                    `Name: ${name || "Not provided (text quote request)"}`,
                    service === "ceramic" ? "Source: /ceramic-quote" : null,
                    service === "ceramic" ? `Package: ${COATING_LABELS[coatingPackage]}` : null,
                    service === "ceramic" ? `Paint: ${PAINT_LABELS[paintCondition]}` : null,
                    payload.vehicle_details ? `Vehicle details: ${payload.vehicle_details}` : null,
                    isRecovery ? "Source: mobile exit-intent quote request" : null,
                    `${zip ? `ZIP ${zip}` : "ZIP —"} • ${phonePretty}`,
                    `Add-ons: ${addonsList}`,
                    notes ? `Notes: ${notes}` : null,
                    `Open: ${openLink}`,
                ].filter(Boolean).join("\n");
                await sendTelegramMessage(text);
            }
        }
        catch (e) {
            firebase_functions_1.logger.error("Telegram error", e);
            // The lead is saved, but the owner wasn't pinged about it. Surface it on the Health page.
            await reportProblem({ source: "leads", code: "telegram_failed", ref: ref.id, detail: e instanceof Error ? e.message : String(e) });
        }
        res.status(200).json({ ok: true, id: ref.id, update_token: updateToken });
    }
    catch (e) {
        firebase_functions_1.logger.error("createLead error", e);
        await reportProblem({ source: "leads", code: "create_failed", detail: e instanceof Error ? e.message : String(e) });
        res.status(500).json({ ok: false, error: "internal" });
    }
});
