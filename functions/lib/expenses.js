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
exports.scanReceipt = scanReceipt;
exports.postRecurring = postRecurring;
exports.revenueByMonth = revenueByMonth;
exports.yearRecords = yearRecords;
exports.handleTelegramWebhook = handleTelegramWebhook;
exports.saveExpense = saveExpense;
exports.addErrandTrip = addErrandTrip;
exports.duplicateExpense = duplicateExpense;
exports.handleExpenses = handleExpenses;
// Owner-only expenses and mileage API at /api/expenses/<action>, plus the Telegram webhook that turns a receipt
// photo sent to the owner's bot into an expense. Receipts are read by Claude (expense-ai.ts); job mileage fills in
// by itself (expense-mileage.ts); recurring costs post themselves once a day.
const node_crypto_1 = require("node:crypto");
const storage_1 = require("firebase-admin/storage");
const firebase_functions_1 = require("firebase-functions");
const appointment_booking_1 = require("./appointment-booking");
const business_report_1 = require("./business-report");
const expense_ai_1 = require("./expense-ai");
const expense_model_1 = require("./expense-model");
const expense_mileage_1 = require("./expense-mileage");
const ops_health_1 = require("./ops-health");
const telegram_1 = require("./telegram");
const ID = /^[\w-]{1,128}$/;
const expenseRef = (db, id) => db.collection("expenses").doc(id);
const recurringRef = (db, id) => db.collection("recurringExpenses").doc(id);
const telegramRef = (db) => db.collection("privateSettings").doc("expenseTelegram");
const newId = () => (0, node_crypto_1.randomBytes)(10).toString("hex");
const today = () => (0, appointment_booking_1.easternDate)(Date.now());
const money = (cents) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const origin = () => (process.env.HOSTING_ORIGIN ?? "https://niemansdetailing.com").replace(/\/$/, "");
function identifier(value) {
    if (typeof value !== "string" || !ID.test(value))
        throw new expense_model_1.ExpenseError(400, "invalid_identifier");
    return value;
}
function yearOf(value) {
    const year = typeof value === "string" && /^\d{4}$/.test(value) ? value : today().slice(0, 4);
    if (year < "2020" || year > "2100")
        throw new expense_model_1.ExpenseError(400, "invalid_year");
    return year;
}
async function ownerUid(db, auth, req) {
    const token = /^Bearer (\S+)$/.exec(req.get("Authorization") ?? "")?.[1];
    if (!token)
        throw new expense_model_1.ExpenseError(401, "sign_in_required");
    const identity = await auth.verifyIdToken(token).catch(() => null);
    if (!identity)
        throw new expense_model_1.ExpenseError(401, "sign_in_required");
    const admin = await db.collection("adminUsers").doc(identity.uid).get();
    if (!admin.exists || admin.get("role") === "editor")
        throw new expense_model_1.ExpenseError(403, "access_denied");
    return identity.uid;
}
// ---------- Receipts ----------
const CONTENT_TYPES = {
    "image/jpeg": { ext: "jpg", kind: "image" }, "image/png": { ext: "png", kind: "image" },
    "image/webp": { ext: "webp", kind: "image" }, "image/gif": { ext: "gif", kind: "image" }, "application/pdf": { ext: "pdf", kind: "pdf" },
};
const MAX_FILE = 8 * 1024 * 1024;
// The same purchase sent twice (a screenshot and the email, say) is flagged rather than counted twice.
async function findDuplicate(db, date, vendor, totalCents, exceptId) {
    const sameDay = await db.collection("expenses").where("date", "==", date).limit(50).get();
    return sameDay.docs.find(doc => doc.id !== exceptId && doc.get("totalCents") === totalCents
        && String(doc.get("vendor") ?? "").toLowerCase() === vendor.toLowerCase()) ?? null;
}
async function scanReceipt(db, input, source, by) {
    const id = newId();
    let receipt = null;
    let reading;
    if ("bytes" in input) {
        const type = CONTENT_TYPES[input.contentType];
        if (!type)
            throw new expense_model_1.ExpenseError(415, "unsupported_file");
        if (!input.bytes.length || input.bytes.length > MAX_FILE)
            throw new expense_model_1.ExpenseError(413, "file_too_large");
        const aiInput = type.kind === "pdf" ? { kind: "pdf", base64: input.bytes.toString("base64") }
            : { kind: "image", mediaType: input.contentType, base64: input.bytes.toString("base64") };
        reading = await (0, expense_ai_1.readReceipt)(aiInput, today());
        if (!reading.is_receipt)
            return { notReceipt: true };
        const path = `receipts/${today().slice(0, 4)}/${id}.${type.ext}`;
        await (0, storage_1.getStorage)().bucket().file(path).save(input.bytes, { contentType: input.contentType, resumable: false, metadata: { cacheControl: "private, max-age=0" } });
        receipt = { path, contentType: input.contentType };
    }
    else {
        reading = await (0, expense_ai_1.readReceipt)({ kind: "text", text: input.text }, today());
        if (!reading.is_receipt)
            return { notReceipt: true };
    }
    const parsed = (0, expense_model_1.linesFromReading)(reading, today());
    const duplicate = await findDuplicate(db, parsed.date, parsed.vendor, parsed.totalCents, id);
    const reasons = [parsed.reviewReason, duplicate ? "This might be a duplicate of a receipt you already sent." : ""].filter(Boolean).join(" ");
    const now = Date.now();
    const expense = {
        date: parsed.date, vendor: parsed.vendor, totalCents: parsed.totalCents, taxCents: parsed.taxCents, lines: parsed.lines, note: "",
        source, status: reasons ? "review" : "confirmed", ...(reasons ? { reviewReason: reasons } : {}), receipt, recurringId: null,
        createdAt: now, updatedAt: now, createdBy: by,
    };
    await expenseRef(db, id).set(expense);
    return { id, expense };
}
// ---------- Recurring costs ----------
// Posts every recurring cost that has come due and isn't posted yet. Safe to run any number of times.
async function postRecurring(db, now = Date.now()) {
    const day = (0, appointment_booking_1.easternDate)(now);
    const items = await db.collection("recurringExpenses").limit(200).get();
    let posted = 0;
    for (const doc of items.docs) {
        const item = doc.data();
        // Only look back a year, so an old start date doesn't flood the list.
        const lookback = `${Number(day.slice(0, 4)) - 1}${day.slice(4)}`;
        for (const date of (0, expense_model_1.recurringDates)(item, day).filter(date => date >= lookback && !(item.skipped ?? []).includes(date))) {
            const ref = expenseRef(db, `rec-${doc.id}-${date}`);
            const expense = {
                date, vendor: item.vendor, totalCents: item.cents, taxCents: 0, lines: [{ description: item.note || item.vendor, cents: item.cents, category: item.category }],
                note: "", source: "recurring", status: "confirmed", receipt: null, recurringId: doc.id, createdAt: now, updatedAt: now, createdBy: "recurring",
            };
            try {
                await ref.create(expense);
                posted += 1;
            }
            catch (error) {
                if (error.code !== 6)
                    throw error; // 6 = already exists
            }
        }
    }
    return posted;
}
// ---------- Year overview ----------
async function revenueByMonth(db, year) {
    const since = Date.parse(`${year}-01-01T00:00:00Z`) - 86400000;
    const until = Date.parse(`${Number(year) + 1}-01-01T00:00:00Z`) + 86400000;
    const [appointments, invoices] = await Promise.all([
        db.collection("appointments").where("completedAt", ">=", since).where("completedAt", "<", until).limit(5000).get(),
        db.collection("invoices").where("issueDate", ">=", `${year}-01-01`).where("issueDate", "<=", `${year}-12-31`).limit(2000).get(),
    ]);
    const months = {};
    for (const job of [...appointments.docs.map(doc => (0, business_report_1.appointmentJob)(doc.data())), ...invoices.docs.map(doc => (0, business_report_1.invoiceJob)(doc.data()))]) {
        if (job && job.month.startsWith(year))
            months[job.month] = (months[job.month] ?? 0) + job.revenueCents;
    }
    return months;
}
async function yearRecords(db, year) {
    const [expenses, trips] = await Promise.all([
        db.collection("expenses").where("date", ">=", `${year}-01-01`).where("date", "<=", `${year}-12-31`).orderBy("date", "desc").limit(3000).get(),
        db.collection("mileageTrips").where("date", ">=", `${year}-01-01`).where("date", "<=", `${year}-12-31`).orderBy("date", "desc").limit(1500).get(),
    ]);
    return {
        expenses: expenses.docs.map(doc => ({ id: doc.id, ...doc.data() })),
        trips: trips.docs.map(doc => ({ id: doc.id, ...doc.data() })),
    };
}
async function telegramStatus(db) {
    const saved = (await telegramRef(db).get()).data();
    return { available: (0, telegram_1.telegramConfigured)(), connected: !!saved?.connectedAt, connectedAt: saved?.connectedAt ?? null };
}
async function overview(db, year) {
    await postRecurring(db).catch(error => firebase_functions_1.logger.error("Recurring expenses not posted", { message: String(error) }));
    const [settings, records, revenue, recurring, key, telegram, queued] = await Promise.all([
        (0, expense_mileage_1.getExpenseSettings)(db), yearRecords(db, year), revenueByMonth(db, year),
        db.collection("recurringExpenses").limit(200).get(), (0, expense_ai_1.anthropicKey)(), telegramStatus(db),
        db.collection("mileageQueue").limit(1).get(),
    ]);
    const { stripeFeeStateRef } = await Promise.resolve().then(() => __importStar(require("./expense-stripe")));
    const fees = (await stripeFeeStateRef(db).get()).data();
    const rateTenths = (0, expense_model_1.mileageRate)(year, settings.mileageRates);
    return {
        year, today: today(),
        settings: { homeAddress: settings.homeAddress, autoMileage: settings.autoMileage, mileageRates: settings.mileageRates, revision: settings.revision ?? "" },
        irsRates: expense_model_1.IRS_MILEAGE_RATES, rateTenths,
        ai: { configured: !!key, hint: key ? `…${key.slice(-4)}` : "" },
        telegram, mileagePending: !queued.empty,
        stripeFees: { checkedAt: fees?.checkedAt ?? null, synced: typeof fees?.through === "number", problem: fees?.lastError ? (/_40[13]:/.test(fees.lastError) ? "permission" : "error") : null },
        categories: expense_model_1.CATEGORY_KEYS.map(key => ({ key, ...expense_model_1.CATEGORIES[key] })),
        expenses: records.expenses.map(({ createdBy: _by, ...expense }) => expense),
        trips: records.trips,
        recurring: recurring.docs.map(doc => ({ id: doc.id, ...doc.data() })).sort((a, b) => a.vendor.localeCompare(b.vendor)),
        summary: (0, expense_model_1.yearSummary)({ year, expenses: records.expenses, trips: records.trips, revenueByMonth: revenue, rateTenths }),
    };
}
// ---------- Telegram ----------
const HELP = [
    "Send me a photo or screenshot of a receipt (an Amazon order works too) and I'll log it.",
    "Got a PDF? Send it as a file.",
    "Drove somewhere for the business? Send \"trip Lowe's Arden\" and I'll log the round trip from home.",
].join("\n\n");
async function connectTelegram(db) {
    if (!(0, telegram_1.telegramConfigured)())
        throw new expense_model_1.ExpenseError(409, "telegram_not_configured");
    const secret = (0, node_crypto_1.randomBytes)(24).toString("hex");
    await (0, telegram_1.telegramApi)("setWebhook", {
        url: `${origin()}/api/expenses/telegram`, secret_token: secret, allowed_updates: ["message"], drop_pending_updates: true,
    });
    await telegramRef(db).set({ secretHash: (0, node_crypto_1.createHash)("sha256").update(secret).digest("hex"), connectedAt: Date.now() });
    await (0, telegram_1.telegramApi)("sendMessage", { chat_id: process.env.TELEGRAM_CHAT_ID, text: `Receipts are on. ${HELP}` }).catch(() => undefined);
    return telegramStatus(db);
}
function expenseReply(id, expense) {
    const counted = expense.lines.filter(line => expense_model_1.CATEGORIES[line.category].line);
    const personal = expense.lines.filter(line => line.category === "personal").reduce((sum, line) => sum + line.cents, 0);
    const categories = [...new Set(expense.lines.map(line => expense_model_1.CATEGORIES[line.category].label))].join(", ");
    return [
        `Logged ${money(expense.totalCents)} at ${expense.vendor}, ${new Date(`${expense.date}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}.`,
        expense.lines.length > 1 ? `${expense.lines.length} items: ${categories}.` : categories + ".",
        personal ? `${money(personal)} looks personal, so it's left out.` : "",
        !counted.length && !personal ? "This one isn't counted as a deduction (mileage covers gas and upkeep)." : "",
        expense.status === "review" ? `Check this one: ${expense.reviewReason}` : "",
        `Fix it here: ${origin()}/admin/expenses?id=${id}`,
    ].filter(Boolean).join("\n");
}
async function handleTelegramMessage(db, message) {
    const reply = (text) => (0, telegram_1.telegramApi)("sendMessage", { chat_id: message.chat.id, text, reply_to_message_id: message.message_id, disable_web_page_preview: true });
    const words = (message.text ?? "").trim();
    if (!message.photo && !message.document && (!words || /^\/?(start|help)\b/i.test(words)))
        return reply(HELP);
    const trip = /^(?:trip|drove|errand|supply run)\s+(?:to\s+)?(.{2,200})$/i.exec(words);
    if (trip) {
        const settings = await (0, expense_mileage_1.getExpenseSettings)(db);
        if (!settings.homeAddress)
            return reply(`Add your home base first: ${origin()}/admin/expenses#settings`);
        try {
            const miles = await (0, expense_mileage_1.errandMiles)(settings.homeAddress, trip[1], true);
            const id = newId();
            const now = Date.now();
            await (0, expense_mileage_1.tripRef)(db, id).set({ date: today(), kind: "errand", purpose: "Supply run", destination: trip[1].trim(), stops: [], miles, roundTrip: true, status: "ok", createdAt: now, updatedAt: now });
            return reply(`Logged a ${miles} mile round trip to ${trip[1].trim()}. Fix it here: ${origin()}/admin/expenses?trip=${id}`);
        }
        catch (error) {
            return reply(error instanceof expense_mileage_1.RoutingError && error.kind === "routing_off" ? "Mileage isn't switched on yet. Turn on the Routes API in Google Cloud." : `Couldn't find a route to "${trip[1].trim()}". Try adding the town.`);
        }
    }
    let input;
    if (message.photo?.length) {
        const largest = [...message.photo].sort((a, b) => b.width * b.height - a.width * a.height)[0];
        input = { bytes: await (0, telegram_1.telegramFile)(largest.file_id), contentType: "image/jpeg" };
    }
    else if (message.document) {
        const type = message.document.mime_type ?? "";
        if (!CONTENT_TYPES[type])
            return reply("I can read photos, screenshots and PDFs. Send the receipt as one of those.");
        if ((message.document.file_size ?? 0) > MAX_FILE)
            return reply("That file is over 8 MB. Send a screenshot instead.");
        input = { bytes: await (0, telegram_1.telegramFile)(message.document.file_id), contentType: type };
    }
    else {
        input = { text: words };
    }
    try {
        const result = await scanReceipt(db, input, "telegram", "telegram");
        if ("notReceipt" in result)
            return reply(`That doesn't look like a receipt, so I didn't log anything.\n\n${HELP}`);
        return reply(expenseReply(result.id, result.expense));
    }
    catch (error) {
        const code = error instanceof expense_model_1.ExpenseError ? error.code : "failed";
        const text = code === "ai_not_configured" ? `Receipt reading isn't set up yet. The Claude API key needs adding to Secret Manager (EXPENSES_ANTHROPIC_CONFIG).`
            : code === "ai_key_rejected" ? `Claude didn't accept the API key in Secret Manager (EXPENSES_ANTHROPIC_CONFIG). Add a new version with a fresh key.`
                : code === "receipt_unreadable" ? "I couldn't read that one. Try a sharper photo with the whole receipt in frame."
                    : "Something went wrong reading that receipt. Try again in a minute.";
        if (!["ai_not_configured", "receipt_unreadable"].includes(code)) {
            await (0, ops_health_1.recordOpsEvent)(db, { source: "api", code: "receipt_scan_failed", level: "warning", detail: `Telegram receipt: ${error instanceof Error ? error.message : String(error)}` });
        }
        return reply(text);
    }
}
// Telegram posts each message here. Only the owner's chat is answered, and only with the secret set at connect time.
async function handleTelegramWebhook(db, req, res) {
    const saved = (await telegramRef(db).get()).data();
    const given = (0, node_crypto_1.createHash)("sha256").update(String(req.get("X-Telegram-Bot-Api-Secret-Token") ?? "")).digest();
    if (req.method !== "POST" || !saved?.secretHash || !(0, node_crypto_1.timingSafeEqual)(given, Buffer.from(saved.secretHash, "hex"))) {
        res.sendStatus(403);
        return;
    }
    const update = req.body;
    const message = update?.message;
    if (!Number.isSafeInteger(update?.update_id) || !message || String(message.chat?.id) !== String(process.env.TELEGRAM_CHAT_ID ?? "")) {
        res.sendStatus(200);
        return;
    }
    // Telegram resends an update it thinks failed. Each one is handled once.
    try {
        await db.collection("telegramUpdates").doc(String(update.update_id)).create({ at: Date.now() });
    }
    catch {
        res.sendStatus(200);
        return;
    }
    try {
        await handleTelegramMessage(db, message);
    }
    catch (error) {
        firebase_functions_1.logger.error("Telegram receipt failed", { message: error instanceof Error ? error.message : String(error) });
    }
    res.sendStatus(200);
}
// ---------- Owner API ----------
// Saves an expense typed in by hand (the admin form, or Claude after the owner confirms). editing: the id must exist.
async function saveExpense(db, uid, body, id, editing) {
    const draft = (0, expense_model_1.parseExpenseDraft)(body);
    return db.runTransaction(async (tx) => {
        const snapshot = await tx.get(expenseRef(db, id));
        const previous = snapshot.data();
        if (editing && !previous)
            throw new expense_model_1.ExpenseError(404, "expense_not_found");
        const now = Date.now();
        const expense = {
            ...draft, source: previous?.source ?? "manual", status: "confirmed", receipt: previous?.receipt ?? null, recurringId: previous?.recurringId ?? null,
            createdAt: previous?.createdAt ?? now, updatedAt: now, createdBy: previous?.createdBy ?? uid,
        };
        tx.set(expenseRef(db, id), expense);
        return { id, ...expense };
    });
}
// Adds an errand trip. Without miles, they're worked out from the home address on the Expenses page.
async function addErrandTrip(db, body, id) {
    if (!(0, expense_model_1.validDate)(body.date))
        throw new expense_model_1.ExpenseError(400, "invalid_date");
    const destination = (0, expense_model_1.text)(body.destination, 200);
    if (!destination)
        throw new expense_model_1.ExpenseError(400, "destination_required");
    const roundTrip = body.roundTrip !== false;
    let miles = typeof body.miles === "number" && body.miles > 0 && body.miles < 2000 ? Math.round(body.miles * 10) / 10 : null;
    if (miles === null) {
        const settings = await (0, expense_mileage_1.getExpenseSettings)(db);
        if (!settings.homeAddress)
            throw new expense_model_1.ExpenseError(409, "home_required");
        try {
            miles = await (0, expense_mileage_1.errandMiles)(settings.homeAddress, destination, roundTrip);
        }
        catch (error) {
            throw new expense_model_1.ExpenseError(error instanceof expense_mileage_1.RoutingError && error.kind === "routing_off" ? 409 : 422, error instanceof expense_mileage_1.RoutingError && error.kind === "routing_off" ? "routing_off" : "route_not_found");
        }
    }
    const now = Date.now();
    const trip = { date: body.date, kind: "errand", purpose: (0, expense_model_1.text)(body.purpose, 120) || "Supply run", destination, stops: [], miles, roundTrip, status: "ok", createdAt: now, updatedAt: now };
    // create(): saving the same id twice (a retried save) keeps the first.
    const existing = (await (0, expense_mileage_1.tripRef)(db, id).get()).data();
    if (existing)
        return { id, ...existing };
    await (0, expense_mileage_1.tripRef)(db, id).create(trip);
    return { id, ...trip };
}
// An expense already logged with the same date, vendor and total, so a second one can be flagged.
async function duplicateExpense(db, date, vendor, totalCents) {
    const found = await findDuplicate(db, date, vendor, totalCents, "");
    return found ? { id: found.id } : null;
}
async function handleExpenses(db, auth, req, res, action) {
    if (action === "telegram") {
        await handleTelegramWebhook(db, req, res);
        return;
    }
    if (req.method !== "POST") {
        res.status(405).json({ ok: false, error: "method_not_allowed" });
        return;
    }
    const body = req.body;
    const limit = action === "scan" ? 12 * 1024 * 1024 : 262144;
    if (!req.is("application/json") || !body || typeof body !== "object" || Array.isArray(body) || req.rawBody.length > limit) {
        res.status(400).json({ ok: false, error: "invalid_request" });
        return;
    }
    try {
        const uid = await ownerUid(db, auth, req);
        let result;
        if (action === "overview") {
            result = await overview(db, yearOf(body.year));
        }
        else if (action === "save-settings") {
            const homeAddress = (0, expense_model_1.text)(body.homeAddress, 300);
            const rates = {};
            for (const [year, rate] of Object.entries((body.mileageRates ?? {}))) {
                if (!/^\d{4}$/.test(year) || typeof rate !== "number" || !Number.isSafeInteger(rate) || rate < 100 || rate > 2000)
                    throw new expense_model_1.ExpenseError(400, "invalid_rate");
                rates[year] = rate;
            }
            const saved = await db.runTransaction(async (tx) => {
                const previous = await tx.get((0, expense_mileage_1.expenseSettingsRef)(db));
                if ((previous.get("revision") ?? "") !== (body.revision ?? ""))
                    throw new expense_model_1.ExpenseError(409, "settings_updated");
                const settings = { ...expense_mileage_1.defaultExpenseSettings, homeAddress, autoMileage: body.autoMileage !== false, mileageRates: rates, revision: (0, node_crypto_1.randomBytes)(12).toString("hex") };
                tx.set((0, expense_mileage_1.expenseSettingsRef)(db), { ...settings, updatedAt: Date.now(), updatedBy: uid });
                return { settings, homeChanged: (previous.get("homeAddress") ?? "") !== homeAddress };
            });
            // A new home base changes every trip this year and last, so they're worked out again.
            if (saved.homeChanged && homeAddress) {
                const year = Number(today().slice(0, 4));
                await (0, expense_mileage_1.queueJobDays)(db, `${year - 1}-01-01`, today());
                await (0, expense_mileage_1.drainMileageQueue)(db, 15);
            }
            result = await overview(db, yearOf(body.year));
        }
        else if (action === "connect-telegram") {
            result = await connectTelegram(db);
        }
        else if (action === "scan") {
            let input;
            if (typeof body.text === "string" && body.text.trim())
                input = { text: body.text.trim().slice(0, 20000) };
            else {
                const contentType = String(body.contentType ?? "");
                if (typeof body.data !== "string" || !CONTENT_TYPES[contentType])
                    throw new expense_model_1.ExpenseError(415, "unsupported_file");
                input = { bytes: Buffer.from(body.data, "base64"), contentType };
            }
            const scanned = await scanReceipt(db, input, "upload", uid);
            if ("notReceipt" in scanned)
                throw new expense_model_1.ExpenseError(422, "not_a_receipt");
            result = { id: scanned.id, ...scanned.expense };
        }
        else if (action === "save-expense") {
            result = await saveExpense(db, uid, body, body.id ? identifier(body.id) : newId(), !!body.id);
        }
        else if (action === "delete-expense") {
            const id = identifier(body.id);
            const snapshot = await expenseRef(db, id).get();
            if (!snapshot.exists)
                throw new expense_model_1.ExpenseError(404, "expense_not_found");
            const expense = snapshot.data();
            // Deleting one posting of a recurring cost skips that date, so the daily run doesn't add it back.
            if (expense.recurringId) {
                const { FieldValue } = await Promise.resolve().then(() => __importStar(require("firebase-admin/firestore")));
                await recurringRef(db, expense.recurringId).set({ skipped: FieldValue.arrayUnion(expense.date) }, { merge: true });
            }
            // Deleting a day of Stripe fees keeps it deleted.
            if (expense.source === "stripe") {
                const { FieldValue } = await Promise.resolve().then(() => __importStar(require("firebase-admin/firestore")));
                const { stripeFeeStateRef } = await Promise.resolve().then(() => __importStar(require("./expense-stripe")));
                await stripeFeeStateRef(db).set({ skipped: FieldValue.arrayUnion(expense.date) }, { merge: true });
            }
            if (expense.receipt?.path)
                await (0, storage_1.getStorage)().bucket().file(expense.receipt.path).delete({ ignoreNotFound: true });
            await expenseRef(db, id).delete();
            result = { id };
        }
        else if (action === "receipt") {
            const expense = (await expenseRef(db, identifier(body.id)).get()).data();
            if (!expense?.receipt)
                throw new expense_model_1.ExpenseError(404, "receipt_not_found");
            const [data] = await (0, storage_1.getStorage)().bucket().file(expense.receipt.path).download();
            result = { contentType: expense.receipt.contentType, data: data.toString("base64") };
        }
        else if (action === "save-recurring") {
            const item = (0, expense_model_1.parseRecurring)(body);
            const id = body.id ? identifier(body.id) : newId();
            const previous = (await recurringRef(db, id).get()).data();
            if (body.id && !previous)
                throw new expense_model_1.ExpenseError(404, "recurring_not_found");
            const now = Date.now();
            await recurringRef(db, id).set({ ...item, skipped: previous?.skipped ?? [], createdAt: previous?.createdAt ?? now, updatedAt: now });
            await postRecurring(db);
            result = await overview(db, yearOf(body.year));
        }
        else if (action === "stop-recurring") {
            // Stopping keeps what already posted. It just won't post again after today.
            const id = identifier(body.id);
            const previous = (await recurringRef(db, id).get()).data();
            if (!previous)
                throw new expense_model_1.ExpenseError(404, "recurring_not_found");
            if (body.deletePosted === true) {
                const posted = await db.collection("expenses").where("recurringId", "==", id).limit(500).get();
                const batch = db.batch();
                posted.docs.forEach(doc => batch.delete(doc.ref));
                batch.delete(recurringRef(db, id));
                await batch.commit();
            }
            else {
                await recurringRef(db, id).set({ endDate: today(), updatedAt: Date.now() }, { merge: true });
            }
            result = await overview(db, yearOf(body.year));
        }
        else if (action === "add-trip") {
            result = await addErrandTrip(db, body, newId());
        }
        else if (action === "save-trip") {
            const id = identifier(body.id);
            const snapshot = await (0, expense_mileage_1.tripRef)(db, id).get();
            if (!snapshot.exists)
                throw new expense_model_1.ExpenseError(404, "trip_not_found");
            const manual = body.miles === null ? null : typeof body.miles === "number" && body.miles >= 0 && body.miles < 2000 ? Math.round(body.miles * 10) / 10 : undefined;
            if (manual === undefined)
                throw new expense_model_1.ExpenseError(400, "invalid_miles");
            const update = { manualMiles: manual, updatedAt: Date.now() };
            if (typeof body.purpose === "string" && body.purpose.trim())
                update.purpose = (0, expense_model_1.text)(body.purpose, 120);
            await (0, expense_mileage_1.tripRef)(db, id).set(update, { merge: true });
            result = { id, ...snapshot.data(), ...update };
        }
        else if (action === "delete-trip") {
            const id = identifier(body.id);
            const trip = (await (0, expense_mileage_1.tripRef)(db, id).get()).data();
            if (!trip)
                throw new expense_model_1.ExpenseError(404, "trip_not_found");
            // A job day's trip would come back on its own, so it's zeroed instead of deleted.
            if (trip.kind === "jobs")
                await (0, expense_mileage_1.tripRef)(db, id).set({ manualMiles: 0, updatedAt: Date.now() }, { merge: true });
            else
                await (0, expense_mileage_1.tripRef)(db, id).delete();
            result = { id };
        }
        else if (action === "sync-stripe-fees") {
            const { syncStripeFees } = await Promise.resolve().then(() => __importStar(require("./expense-stripe")));
            const synced = await syncStripeFees(db);
            result = { days: synced.days, overview: await overview(db, yearOf(body.year)) };
        }
        else if (action === "rebuild-mileage") {
            const year = yearOf(body.year);
            const end = year === today().slice(0, 4) ? today() : `${year}-12-31`;
            const days = await (0, expense_mileage_1.queueJobDays)(db, `${year}-01-01`, end);
            await (0, expense_mileage_1.drainMileageQueue)(db, 20);
            result = { days, overview: await overview(db, year) };
        }
        else
            throw new expense_model_1.ExpenseError(404, "not_found");
        res.json({ ok: true, result });
    }
    catch (error) {
        if (error instanceof expense_model_1.ExpenseError) {
            if (error.status >= 500)
                await (0, ops_health_1.recordOpsEvent)(db, { source: "api", code: error.code, detail: `During expense "${action}".` });
            res.status(error.status).json({ ok: false, error: error.code });
        }
        else {
            firebase_functions_1.logger.error("Expense operation failed", { action, message: error instanceof Error ? error.message : String(error) });
            await (0, ops_health_1.recordOpsEvent)(db, { source: "api", code: "operation_failed", ref: `expense-${action}`, detail: `expense ${action}: ${error instanceof Error ? error.message : String(error)}` });
            res.status(500).json({ ok: false, error: "expense_operation_failed" });
        }
    }
}
