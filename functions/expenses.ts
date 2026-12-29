// Owner-only expenses and mileage API at /api/expenses/<action>, plus the Telegram webhook that turns a receipt
// photo sent to the owner's bot into an expense. Receipts are read by Claude (expense-ai.ts); job mileage fills in
// by itself (expense-mileage.ts); recurring costs post themselves once a day.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Auth } from "firebase-admin/auth";
import type { Firestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { logger } from "firebase-functions";
import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import { easternDate } from "./appointment-booking";
import { appointmentJob, invoiceJob } from "./business-report";
import { anthropicKey, readReceipt, type ReceiptInput } from "./expense-ai";
import {
  CATEGORIES, CATEGORY_KEYS, ExpenseError, IRS_MILEAGE_RATES, linesFromReading, mileageRate, parseExpenseDraft, parseRecurring,
  recurringDates, text, tripMiles, validDate, yearSummary, type ExpenseRecord, type ExpenseSource, type MileageTrip, type RecurringExpense,
} from "./expense-model";
import {
  RoutingError, defaultExpenseSettings, drainMileageQueue, errandMiles, expenseSettingsRef, getExpenseSettings, queueJobDays, tripRef,
  type ExpenseSettings,
} from "./expense-mileage";
import type { InvoiceRecord } from "./invoice-model";
import { recordOpsEvent } from "./ops-health";
import { telegramApi, telegramConfigured, telegramFile } from "./telegram";

const ID = /^[\w-]{1,128}$/;
const expenseRef = (db: Firestore, id: string) => db.collection("expenses").doc(id);
const recurringRef = (db: Firestore, id: string) => db.collection("recurringExpenses").doc(id);
const telegramRef = (db: Firestore) => db.collection("privateSettings").doc("expenseTelegram");
const newId = () => randomBytes(10).toString("hex");
const today = () => easternDate(Date.now());
const money = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const origin = () => (process.env.HOSTING_ORIGIN ?? "https://niemansdetailing.com").replace(/\/$/, "");

function identifier(value: unknown) {
  if (typeof value !== "string" || !ID.test(value)) throw new ExpenseError(400, "invalid_identifier");
  return value;
}
function yearOf(value: unknown) {
  const year = typeof value === "string" && /^\d{4}$/.test(value) ? value : today().slice(0, 4);
  if (year < "2020" || year > "2100") throw new ExpenseError(400, "invalid_year");
  return year;
}

async function ownerUid(db: Firestore, auth: Auth, req: Request) {
  const token = /^Bearer (\S+)$/.exec(req.get("Authorization") ?? "")?.[1];
  if (!token) throw new ExpenseError(401, "sign_in_required");
  const identity = await auth.verifyIdToken(token).catch(() => null);
  if (!identity) throw new ExpenseError(401, "sign_in_required");
  const admin = await db.collection("adminUsers").doc(identity.uid).get();
  if (!admin.exists || admin.get("role") === "editor") throw new ExpenseError(403, "access_denied");
  return identity.uid;
}

// ---------- Receipts ----------

const CONTENT_TYPES: Record<string, { ext: string; kind: "image" | "pdf" }> = {
  "image/jpeg": { ext: "jpg", kind: "image" }, "image/png": { ext: "png", kind: "image" },
  "image/webp": { ext: "webp", kind: "image" }, "image/gif": { ext: "gif", kind: "image" }, "application/pdf": { ext: "pdf", kind: "pdf" },
};
const MAX_FILE = 8 * 1024 * 1024;

// The same purchase sent twice (a screenshot and the email, say) is flagged rather than counted twice.
async function findDuplicate(db: Firestore, date: string, vendor: string, totalCents: number, exceptId: string) {
  const sameDay = await db.collection("expenses").where("date", "==", date).limit(50).get();
  return sameDay.docs.find(doc => doc.id !== exceptId && doc.get("totalCents") === totalCents
    && String(doc.get("vendor") ?? "").toLowerCase() === vendor.toLowerCase()) ?? null;
}

type ScanInput = { bytes: Buffer; contentType: string } | { text: string };
type ScanResult = { id: string; expense: ExpenseRecord } | { notReceipt: true };

export async function scanReceipt(db: Firestore, input: ScanInput, source: ExpenseSource, by: string): Promise<ScanResult> {
  const id = newId();
  let receipt: ExpenseRecord["receipt"] = null;
  let reading;
  if ("bytes" in input) {
    const type = CONTENT_TYPES[input.contentType];
    if (!type) throw new ExpenseError(415, "unsupported_file");
    if (!input.bytes.length || input.bytes.length > MAX_FILE) throw new ExpenseError(413, "file_too_large");
    const aiInput: ReceiptInput = type.kind === "pdf" ? { kind: "pdf", base64: input.bytes.toString("base64") }
      : { kind: "image", mediaType: input.contentType as "image/jpeg", base64: input.bytes.toString("base64") };
    reading = await readReceipt(aiInput, today());
    if (!reading.is_receipt) return { notReceipt: true };
    const path = `receipts/${today().slice(0, 4)}/${id}.${type.ext}`;
    await getStorage().bucket().file(path).save(input.bytes, { contentType: input.contentType, resumable: false, metadata: { cacheControl: "private, max-age=0" } });
    receipt = { path, contentType: input.contentType };
  } else {
    reading = await readReceipt({ kind: "text", text: input.text }, today());
    if (!reading.is_receipt) return { notReceipt: true };
  }
  const parsed = linesFromReading(reading, today());
  const duplicate = await findDuplicate(db, parsed.date, parsed.vendor, parsed.totalCents, id);
  const reasons = [parsed.reviewReason, duplicate ? "This might be a duplicate of a receipt you already sent." : ""].filter(Boolean).join(" ");
  const now = Date.now();
  const expense: ExpenseRecord = {
    date: parsed.date, vendor: parsed.vendor, totalCents: parsed.totalCents, taxCents: parsed.taxCents, lines: parsed.lines, note: "",
    source, status: reasons ? "review" : "confirmed", ...(reasons ? { reviewReason: reasons } : {}), receipt, recurringId: null,
    createdAt: now, updatedAt: now, createdBy: by,
  };
  await expenseRef(db, id).set(expense);
  return { id, expense };
}

// ---------- Recurring costs ----------

// Posts every recurring cost that has come due and isn't posted yet. Safe to run any number of times.
export async function postRecurring(db: Firestore, now = Date.now()) {
  const day = easternDate(now);
  const items = await db.collection("recurringExpenses").limit(200).get();
  let posted = 0;
  for (const doc of items.docs) {
    const item = doc.data() as RecurringExpense & { skipped?: string[] };
    // Only look back a year, so an old start date doesn't flood the list.
    const lookback = `${Number(day.slice(0, 4)) - 1}${day.slice(4)}`;
    for (const date of recurringDates(item, day).filter(date => date >= lookback && !(item.skipped ?? []).includes(date))) {
      const ref = expenseRef(db, `rec-${doc.id}-${date}`);
      const expense: ExpenseRecord = {
        date, vendor: item.vendor, totalCents: item.cents, taxCents: 0, lines: [{ description: item.note || item.vendor, cents: item.cents, category: item.category }],
        note: "", source: "recurring", status: "confirmed", receipt: null, recurringId: doc.id, createdAt: now, updatedAt: now, createdBy: "recurring",
      };
      try {
        await ref.create(expense);
        posted += 1;
      } catch (error) {
        if ((error as { code?: number }).code !== 6) throw error; // 6 = already exists
      }
    }
  }
  return posted;
}

// ---------- Year overview ----------

export async function revenueByMonth(db: Firestore, year: string) {
  const since = Date.parse(`${year}-01-01T00:00:00Z`) - 86_400_000;
  const until = Date.parse(`${Number(year) + 1}-01-01T00:00:00Z`) + 86_400_000;
  const [appointments, invoices] = await Promise.all([
    db.collection("appointments").where("completedAt", ">=", since).where("completedAt", "<", until).limit(5000).get(),
    db.collection("invoices").where("issueDate", ">=", `${year}-01-01`).where("issueDate", "<=", `${year}-12-31`).limit(2000).get(),
  ]);
  const months: Record<string, number> = {};
  for (const job of [...appointments.docs.map(doc => appointmentJob(doc.data())), ...invoices.docs.map(doc => invoiceJob(doc.data() as InvoiceRecord))]) {
    if (job && job.month.startsWith(year)) months[job.month] = (months[job.month] ?? 0) + job.revenueCents;
  }
  return months;
}

export async function yearRecords(db: Firestore, year: string) {
  const [expenses, trips] = await Promise.all([
    db.collection("expenses").where("date", ">=", `${year}-01-01`).where("date", "<=", `${year}-12-31`).orderBy("date", "desc").limit(3000).get(),
    db.collection("mileageTrips").where("date", ">=", `${year}-01-01`).where("date", "<=", `${year}-12-31`).orderBy("date", "desc").limit(1500).get(),
  ]);
  return {
    expenses: expenses.docs.map(doc => ({ id: doc.id, ...(doc.data() as ExpenseRecord) })),
    trips: trips.docs.map(doc => ({ id: doc.id, ...(doc.data() as MileageTrip) })),
  };
}

async function telegramStatus(db: Firestore) {
  const saved = (await telegramRef(db).get()).data();
  return { available: telegramConfigured(), connected: !!saved?.connectedAt, connectedAt: saved?.connectedAt ?? null };
}

async function overview(db: Firestore, year: string) {
  await postRecurring(db).catch(error => logger.error("Recurring expenses not posted", { message: String(error) }));
  const [settings, records, revenue, recurring, key, telegram, queued] = await Promise.all([
    getExpenseSettings(db), yearRecords(db, year), revenueByMonth(db, year),
    db.collection("recurringExpenses").limit(200).get(), anthropicKey(), telegramStatus(db),
    db.collection("mileageQueue").limit(1).get(),
  ]);
  const { stripeFeeStateRef } = await import("./expense-stripe");
  const fees = (await stripeFeeStateRef(db).get()).data();
  const rateTenths = mileageRate(year, settings.mileageRates);
  return {
    year, today: today(),
    settings: { homeAddress: settings.homeAddress, autoMileage: settings.autoMileage, mileageRates: settings.mileageRates, revision: settings.revision ?? "" },
    irsRates: IRS_MILEAGE_RATES, rateTenths,
    ai: { configured: !!key, hint: key ? `…${key.slice(-4)}` : "" },
    telegram, mileagePending: !queued.empty,
    stripeFees: { checkedAt: fees?.checkedAt ?? null, synced: typeof fees?.through === "number", problem: fees?.lastError ? (/_40[13]:/.test(fees.lastError) ? "permission" : "error") : null },
    categories: CATEGORY_KEYS.map(key => ({ key, ...CATEGORIES[key] })),
    expenses: records.expenses.map(({ createdBy: _by, ...expense }) => expense),
    trips: records.trips,
    recurring: recurring.docs.map(doc => ({ id: doc.id, ...(doc.data() as RecurringExpense) })).sort((a, b) => a.vendor.localeCompare(b.vendor)),
    summary: yearSummary({ year, expenses: records.expenses, trips: records.trips, revenueByMonth: revenue, rateTenths }),
  };
}

// ---------- Telegram ----------

const HELP = [
  "Send me a photo or screenshot of a receipt (an Amazon order works too) and I'll log it.",
  "Got a PDF? Send it as a file.",
  "Drove somewhere for the business? Send \"trip Lowe's Arden\" and I'll log the round trip from home.",
].join("\n\n");

async function connectTelegram(db: Firestore) {
  if (!telegramConfigured()) throw new ExpenseError(409, "telegram_not_configured");
  const secret = randomBytes(24).toString("hex");
  await telegramApi("setWebhook", {
    url: `${origin()}/api/expenses/telegram`, secret_token: secret, allowed_updates: ["message"], drop_pending_updates: true,
  });
  await telegramRef(db).set({ secretHash: createHash("sha256").update(secret).digest("hex"), connectedAt: Date.now() });
  await telegramApi("sendMessage", { chat_id: process.env.TELEGRAM_CHAT_ID, text: `Receipts are on. ${HELP}` }).catch(() => undefined);
  return telegramStatus(db);
}

type TelegramMessage = {
  message_id: number; chat: { id: number | string }; text?: string; caption?: string;
  photo?: Array<{ file_id: string; file_size?: number; width: number; height: number }>;
  document?: { file_id: string; mime_type?: string; file_size?: number; file_name?: string };
};

function expenseReply(id: string, expense: ExpenseRecord) {
  const counted = expense.lines.filter(line => CATEGORIES[line.category].line);
  const personal = expense.lines.filter(line => line.category === "personal").reduce((sum, line) => sum + line.cents, 0);
  const categories = [...new Set(expense.lines.map(line => CATEGORIES[line.category].label))].join(", ");
  return [
    `Logged ${money(expense.totalCents)} at ${expense.vendor}, ${new Date(`${expense.date}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}.`,
    expense.lines.length > 1 ? `${expense.lines.length} items: ${categories}.` : categories + ".",
    personal ? `${money(personal)} looks personal, so it's left out.` : "",
    !counted.length && !personal ? "This one isn't counted as a deduction (mileage covers gas and upkeep)." : "",
    expense.status === "review" ? `Check this one: ${expense.reviewReason}` : "",
    `Fix it here: ${origin()}/admin/expenses?id=${id}`,
  ].filter(Boolean).join("\n");
}

async function handleTelegramMessage(db: Firestore, message: TelegramMessage) {
  const reply = (text: string) => telegramApi("sendMessage", { chat_id: message.chat.id, text, reply_to_message_id: message.message_id, disable_web_page_preview: true });
  const words = (message.text ?? "").trim();
  if (!message.photo && !message.document && (!words || /^\/?(start|help)\b/i.test(words))) return reply(HELP);
  const trip = /^(?:trip|drove|errand|supply run)\s+(?:to\s+)?(.{2,200})$/i.exec(words);
  if (trip) {
    const settings = await getExpenseSettings(db);
    if (!settings.homeAddress) return reply(`Add your home base first: ${origin()}/admin/expenses#settings`);
    try {
      const miles = await errandMiles(settings.homeAddress, trip[1], true);
      const id = newId();
      const now = Date.now();
      await tripRef(db, id).set({ date: today(), kind: "errand", purpose: "Supply run", destination: trip[1].trim(), stops: [], miles, roundTrip: true, status: "ok", createdAt: now, updatedAt: now } satisfies MileageTrip);
      return reply(`Logged a ${miles} mile round trip to ${trip[1].trim()}. Fix it here: ${origin()}/admin/expenses?trip=${id}`);
    } catch (error) {
      return reply(error instanceof RoutingError && error.kind === "routing_off" ? "Mileage isn't switched on yet. Turn on the Routes API in Google Cloud." : `Couldn't find a route to "${trip[1].trim()}". Try adding the town.`);
    }
  }
  let input: ScanInput;
  if (message.photo?.length) {
    const largest = [...message.photo].sort((a, b) => b.width * b.height - a.width * a.height)[0];
    input = { bytes: await telegramFile(largest.file_id), contentType: "image/jpeg" };
  } else if (message.document) {
    const type = message.document.mime_type ?? "";
    if (!CONTENT_TYPES[type]) return reply("I can read photos, screenshots and PDFs. Send the receipt as one of those.");
    if ((message.document.file_size ?? 0) > MAX_FILE) return reply("That file is over 8 MB. Send a screenshot instead.");
    input = { bytes: await telegramFile(message.document.file_id), contentType: type };
  } else {
    input = { text: words };
  }
  try {
    const result = await scanReceipt(db, input, "telegram", "telegram");
    if ("notReceipt" in result) return reply(`That doesn't look like a receipt, so I didn't log anything.\n\n${HELP}`);
    return reply(expenseReply(result.id, result.expense));
  } catch (error) {
    const code = error instanceof ExpenseError ? error.code : "failed";
    const text = code === "ai_not_configured" ? `Receipt reading isn't set up yet. The Claude API key needs adding to Secret Manager (EXPENSES_ANTHROPIC_CONFIG).`
      : code === "ai_key_rejected" ? `Claude didn't accept the API key in Secret Manager (EXPENSES_ANTHROPIC_CONFIG). Add a new version with a fresh key.`
        : code === "receipt_unreadable" ? "I couldn't read that one. Try a sharper photo with the whole receipt in frame."
          : "Something went wrong reading that receipt. Try again in a minute.";
    if (!["ai_not_configured", "receipt_unreadable"].includes(code)) {
      await recordOpsEvent(db, { source: "api", code: "receipt_scan_failed", level: "warning", detail: `Telegram receipt: ${error instanceof Error ? error.message : String(error)}` });
    }
    return reply(text);
  }
}

// Telegram posts each message here. Only the owner's chat is answered, and only with the secret set at connect time.
export async function handleTelegramWebhook(db: Firestore, req: Request, res: Response) {
  const saved = (await telegramRef(db).get()).data();
  const given = createHash("sha256").update(String(req.get("X-Telegram-Bot-Api-Secret-Token") ?? "")).digest();
  if (req.method !== "POST" || !saved?.secretHash || !timingSafeEqual(given, Buffer.from(saved.secretHash, "hex"))) { res.sendStatus(403); return; }
  const update = req.body as { update_id?: number; message?: TelegramMessage };
  const message = update?.message;
  if (!Number.isSafeInteger(update?.update_id) || !message || String(message.chat?.id) !== String(process.env.TELEGRAM_CHAT_ID ?? "")) { res.sendStatus(200); return; }
  // Telegram resends an update it thinks failed. Each one is handled once.
  try {
    await db.collection("telegramUpdates").doc(String(update.update_id)).create({ at: Date.now() });
  } catch {
    res.sendStatus(200);
    return;
  }
  try {
    await handleTelegramMessage(db, message);
  } catch (error) {
    logger.error("Telegram receipt failed", { message: error instanceof Error ? error.message : String(error) });
  }
  res.sendStatus(200);
}

// ---------- Owner API ----------

// Saves an expense typed in by hand (the admin form, or Claude after the owner confirms). editing: the id must exist.
export async function saveExpense(db: Firestore, uid: string, body: Record<string, unknown>, id: string, editing: boolean) {
  const draft = parseExpenseDraft(body);
  return db.runTransaction(async tx => {
    const snapshot = await tx.get(expenseRef(db, id));
    const previous = snapshot.data() as ExpenseRecord | undefined;
    if (editing && !previous) throw new ExpenseError(404, "expense_not_found");
    const now = Date.now();
    const expense: ExpenseRecord = {
      ...draft, source: previous?.source ?? "manual", status: "confirmed", receipt: previous?.receipt ?? null, recurringId: previous?.recurringId ?? null,
      createdAt: previous?.createdAt ?? now, updatedAt: now, createdBy: previous?.createdBy ?? uid,
    };
    tx.set(expenseRef(db, id), expense);
    return { id, ...expense };
  });
}

// Adds an errand trip. Without miles, they're worked out from the home address on the Expenses page.
export async function addErrandTrip(db: Firestore, body: Record<string, unknown>, id: string) {
  if (!validDate(body.date)) throw new ExpenseError(400, "invalid_date");
  const destination = text(body.destination, 200);
  if (!destination) throw new ExpenseError(400, "destination_required");
  const roundTrip = body.roundTrip !== false;
  let miles = typeof body.miles === "number" && body.miles > 0 && body.miles < 2000 ? Math.round(body.miles * 10) / 10 : null;
  if (miles === null) {
    const settings = await getExpenseSettings(db);
    if (!settings.homeAddress) throw new ExpenseError(409, "home_required");
    try {
      miles = await errandMiles(settings.homeAddress, destination, roundTrip);
    } catch (error) {
      throw new ExpenseError(error instanceof RoutingError && error.kind === "routing_off" ? 409 : 422, error instanceof RoutingError && error.kind === "routing_off" ? "routing_off" : "route_not_found");
    }
  }
  const now = Date.now();
  const trip: MileageTrip = { date: body.date, kind: "errand", purpose: text(body.purpose, 120) || "Supply run", destination, stops: [], miles, roundTrip, status: "ok", createdAt: now, updatedAt: now };
  // create(): saving the same id twice (a retried save) keeps the first.
  const existing = (await tripRef(db, id).get()).data() as MileageTrip | undefined;
  if (existing) return { id, ...existing };
  await tripRef(db, id).create(trip);
  return { id, ...trip };
}

// An expense already logged with the same date, vendor and total, so a second one can be flagged.
export async function duplicateExpense(db: Firestore, date: string, vendor: string, totalCents: number) {
  const found = await findDuplicate(db, date, vendor, totalCents, "");
  return found ? { id: found.id } : null;
}

export async function handleExpenses(db: Firestore, auth: Auth, req: Request, res: Response, action: string) {
  if (action === "telegram") { await handleTelegramWebhook(db, req, res); return; }
  if (req.method !== "POST") { res.status(405).json({ ok: false, error: "method_not_allowed" }); return; }
  const body = req.body as Record<string, unknown> | undefined;
  const limit = action === "scan" ? 12 * 1024 * 1024 : 262_144;
  if (!req.is("application/json") || !body || typeof body !== "object" || Array.isArray(body) || req.rawBody.length > limit) {
    res.status(400).json({ ok: false, error: "invalid_request" });
    return;
  }
  try {
    const uid = await ownerUid(db, auth, req);
    let result: unknown;
    if (action === "overview") {
      result = await overview(db, yearOf(body.year));
    } else if (action === "save-settings") {
      const homeAddress = text(body.homeAddress, 300);
      const rates: Record<string, number> = {};
      for (const [year, rate] of Object.entries((body.mileageRates ?? {}) as Record<string, unknown>)) {
        if (!/^\d{4}$/.test(year) || typeof rate !== "number" || !Number.isSafeInteger(rate) || rate < 100 || rate > 2000) throw new ExpenseError(400, "invalid_rate");
        rates[year] = rate;
      }
      const saved = await db.runTransaction(async tx => {
        const previous = await tx.get(expenseSettingsRef(db));
        if ((previous.get("revision") ?? "") !== (body.revision ?? "")) throw new ExpenseError(409, "settings_updated");
        const settings: ExpenseSettings = { ...defaultExpenseSettings, homeAddress, autoMileage: body.autoMileage !== false, mileageRates: rates, revision: randomBytes(12).toString("hex") };
        tx.set(expenseSettingsRef(db), { ...settings, updatedAt: Date.now(), updatedBy: uid });
        return { settings, homeChanged: (previous.get("homeAddress") ?? "") !== homeAddress };
      });
      // A new home base changes every trip this year and last, so they're worked out again.
      if (saved.homeChanged && homeAddress) {
        const year = Number(today().slice(0, 4));
        await queueJobDays(db, `${year - 1}-01-01`, today());
        await drainMileageQueue(db, 15);
      }
      result = await overview(db, yearOf(body.year));
    } else if (action === "connect-telegram") {
      result = await connectTelegram(db);
    } else if (action === "scan") {
      let input: ScanInput;
      if (typeof body.text === "string" && body.text.trim()) input = { text: body.text.trim().slice(0, 20_000) };
      else {
        const contentType = String(body.contentType ?? "");
        if (typeof body.data !== "string" || !CONTENT_TYPES[contentType]) throw new ExpenseError(415, "unsupported_file");
        input = { bytes: Buffer.from(body.data, "base64"), contentType };
      }
      const scanned = await scanReceipt(db, input, "upload", uid);
      if ("notReceipt" in scanned) throw new ExpenseError(422, "not_a_receipt");
      result = { id: scanned.id, ...scanned.expense };
    } else if (action === "save-expense") {
      result = await saveExpense(db, uid, body, body.id ? identifier(body.id) : newId(), !!body.id);
    } else if (action === "delete-expense") {
      const id = identifier(body.id);
      const snapshot = await expenseRef(db, id).get();
      if (!snapshot.exists) throw new ExpenseError(404, "expense_not_found");
      const expense = snapshot.data() as ExpenseRecord;
      // Deleting one posting of a recurring cost skips that date, so the daily run doesn't add it back.
      if (expense.recurringId) {
        const { FieldValue } = await import("firebase-admin/firestore");
        await recurringRef(db, expense.recurringId).set({ skipped: FieldValue.arrayUnion(expense.date) }, { merge: true });
      }
      // Deleting a day of Stripe fees keeps it deleted.
      if (expense.source === "stripe") {
        const { FieldValue } = await import("firebase-admin/firestore");
        const { stripeFeeStateRef } = await import("./expense-stripe");
        await stripeFeeStateRef(db).set({ skipped: FieldValue.arrayUnion(expense.date) }, { merge: true });
      }
      if (expense.receipt?.path) await getStorage().bucket().file(expense.receipt.path).delete({ ignoreNotFound: true });
      await expenseRef(db, id).delete();
      result = { id };
    } else if (action === "receipt") {
      const expense = (await expenseRef(db, identifier(body.id)).get()).data() as ExpenseRecord | undefined;
      if (!expense?.receipt) throw new ExpenseError(404, "receipt_not_found");
      const [data] = await getStorage().bucket().file(expense.receipt.path).download();
      result = { contentType: expense.receipt.contentType, data: data.toString("base64") };
    } else if (action === "save-recurring") {
      const item = parseRecurring(body);
      const id = body.id ? identifier(body.id) : newId();
      const previous = (await recurringRef(db, id).get()).data();
      if (body.id && !previous) throw new ExpenseError(404, "recurring_not_found");
      const now = Date.now();
      await recurringRef(db, id).set({ ...item, skipped: previous?.skipped ?? [], createdAt: previous?.createdAt ?? now, updatedAt: now });
      await postRecurring(db);
      result = await overview(db, yearOf(body.year));
    } else if (action === "stop-recurring") {
      // Stopping keeps what already posted. It just won't post again after today.
      const id = identifier(body.id);
      const previous = (await recurringRef(db, id).get()).data();
      if (!previous) throw new ExpenseError(404, "recurring_not_found");
      if (body.deletePosted === true) {
        const posted = await db.collection("expenses").where("recurringId", "==", id).limit(500).get();
        const batch = db.batch();
        posted.docs.forEach(doc => batch.delete(doc.ref));
        batch.delete(recurringRef(db, id));
        await batch.commit();
      } else {
        await recurringRef(db, id).set({ endDate: today(), updatedAt: Date.now() }, { merge: true });
      }
      result = await overview(db, yearOf(body.year));
    } else if (action === "add-trip") {
      result = await addErrandTrip(db, body, newId());
    } else if (action === "save-trip") {
      const id = identifier(body.id);
      const snapshot = await tripRef(db, id).get();
      if (!snapshot.exists) throw new ExpenseError(404, "trip_not_found");
      const manual = body.miles === null ? null : typeof body.miles === "number" && body.miles >= 0 && body.miles < 2000 ? Math.round(body.miles * 10) / 10 : undefined;
      if (manual === undefined) throw new ExpenseError(400, "invalid_miles");
      const update: Partial<MileageTrip> = { manualMiles: manual, updatedAt: Date.now() };
      if (typeof body.purpose === "string" && body.purpose.trim()) update.purpose = text(body.purpose, 120);
      await tripRef(db, id).set(update, { merge: true });
      result = { id, ...(snapshot.data() as MileageTrip), ...update };
    } else if (action === "delete-trip") {
      const id = identifier(body.id);
      const trip = (await tripRef(db, id).get()).data() as MileageTrip | undefined;
      if (!trip) throw new ExpenseError(404, "trip_not_found");
      // A job day's trip would come back on its own, so it's zeroed instead of deleted.
      if (trip.kind === "jobs") await tripRef(db, id).set({ manualMiles: 0, updatedAt: Date.now() }, { merge: true });
      else await tripRef(db, id).delete();
      result = { id };
    } else if (action === "sync-stripe-fees") {
      const { syncStripeFees } = await import("./expense-stripe");
      const synced = await syncStripeFees(db);
      result = { days: synced.days, overview: await overview(db, yearOf(body.year)) };
    } else if (action === "rebuild-mileage") {
      const year = yearOf(body.year);
      const end = year === today().slice(0, 4) ? today() : `${year}-12-31`;
      const days = await queueJobDays(db, `${year}-01-01`, end);
      await drainMileageQueue(db, 20);
      result = { days, overview: await overview(db, year) };
    } else throw new ExpenseError(404, "not_found");
    res.json({ ok: true, result });
  } catch (error) {
    if (error instanceof ExpenseError) {
      if (error.status >= 500) await recordOpsEvent(db, { source: "api", code: error.code, detail: `During expense "${action}".` });
      res.status(error.status).json({ ok: false, error: error.code });
    } else {
      logger.error("Expense operation failed", { action, message: error instanceof Error ? error.message : String(error) });
      await recordOpsEvent(db, { source: "api", code: "operation_failed", ref: `expense-${action}`, detail: `expense ${action}: ${error instanceof Error ? error.message : String(error)}` });
      res.status(500).json({ ok: false, error: "expense_operation_failed" });
    }
  }
}
