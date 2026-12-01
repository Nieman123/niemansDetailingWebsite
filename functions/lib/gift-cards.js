"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.applyGiftCardSession = applyGiftCardSession;
exports.reconcileGiftCardOrders = reconcileGiftCardOrders;
exports.handleGiftCards = handleGiftCards;
// Gift card API at /api/gift-cards/<action>. Customers buy cards on /gift-cards through Stripe Checkout and can check a
// balance by code. The owner sees every card, issues cards sold in person, and records or corrects uses by hand.
// Cards pay toward appointments and invoices from those records' own payment forms (see changeGiftCard).
const node_crypto_1 = require("node:crypto");
const firebase_functions_1 = require("firebase-functions");
const gift_card_model_1 = require("./gift-card-model");
const gift_card_pdf_1 = require("./gift-card-pdf");
const appointment_stripe_1 = require("./appointment-stripe");
const appointment_secrets_1 = require("./appointment-secrets");
const appointment_email_1 = require("./appointment-email");
const appointment_email_template_1 = require("./appointment-email-template");
const invoice_payments_1 = require("./invoice-payments");
const ops_health_1 = require("./ops-health");
const telegram_1 = require("./telegram");
const MINUTE = 60000;
// Stripe keeps a session open at least 30 minutes.
const CHECKOUT_WINDOW = 35 * MINUTE;
const ORDER_ID = /^[a-f0-9]{32}$/;
const CARD_ID = /^[a-f0-9]{64}$/;
const TOKEN = /^[a-f0-9]{64}$/;
const REQUEST_ID = /^[\w-]{8,128}$/;
const SALE_METHODS = {
    cash: "Cash", check: "Check", card: "Card", venmo: "Venmo", cash_app: "Cash App", other: "Other", comp: "Free (gift or promotion)",
};
const digest = (value) => (0, node_crypto_1.createHash)("sha256").update(value).digest("hex");
const money = (cents) => "$" + (cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 });
const orderRef = (db, id) => db.collection("giftCardOrders").doc(id);
const cardRefById = (db, id) => db.collection("giftCards").doc(id);
const text = (value, max) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
const site = () => (0, appointment_email_template_1.emailSiteOrigin)().replace(/^https:\/\//, "");
async function ownerUid(db, auth, req) {
    const token = /^Bearer (\S+)$/.exec(req.get("Authorization") ?? "")?.[1];
    if (!token)
        throw new gift_card_model_1.GiftCardError(401, "sign_in_required");
    const identity = await auth.verifyIdToken(token).catch(() => null);
    if (!identity)
        throw new gift_card_model_1.GiftCardError(401, "sign_in_required");
    const admin = await db.collection("adminUsers").doc(identity.uid).get();
    if (!admin.exists || admin.get("role") === "editor")
        throw new gift_card_model_1.GiftCardError(403, "access_denied");
    return identity.uid;
}
// Whether cards can be bought online right now: Stripe set up for this mode and a site origin for the return trip.
async function salesOpen() {
    return !!(0, invoice_payments_1.payOrigin)() && !!(await (0, appointment_stripe_1.stripeConfig)().catch(() => null));
}
function cardEmail(card, kind) {
    const origin = (0, appointment_email_template_1.emailSiteOrigin)();
    const amount = money(card.balanceCents);
    const details = [["Gift card", amount], ["Code", card.code], ["Expires", "Never"]];
    const book = { label: "Book your detail", url: `${origin}/schedule` };
    if (kind === "recipient") {
        const from = card.purchaser.name || "Someone";
        return {
            subject: `${from} sent you a ${amount} Nieman's Detailing gift card`,
            content: {
                eyebrow: "A gift for you", heading: `${from} sent you a detailing gift card`,
                paragraphs: [`${card.recipient.name ? `Hi ${card.recipient.name}, y` : "Y"}ou have a ${amount} gift card for Nieman's Detailing, mobile car detailing that comes to you in the Asheville area.`,
                    "Your printable card is attached. When you book, mention your code, and the card's value comes off your total. It never expires."],
                details, action: book, ...(card.message ? { note: `“${card.message}” – ${from}` } : {}),
            },
        };
    }
    if (kind === "purchaser" && card.deliverTo === "recipient") {
        return {
            subject: `Your ${amount} gift card for ${card.recipient.name} is on its way`,
            content: {
                eyebrow: "Gift card", heading: "Thank you! Your gift is on its way.",
                paragraphs: [`I just emailed the gift card to ${card.recipient.name} at ${card.recipient.email}. A copy is attached for your records, in case you'd like to print it too.`,
                    "If it doesn't show up, ask them to check their spam folder, or text me and I'll resend it."],
                details: [...details, ["Sent to", `${card.recipient.name} (${card.recipient.email})`]],
            },
        };
    }
    return {
        subject: kind === "copy" ? `Your Nieman's Detailing gift card ${card.code}` : `Your ${amount} Nieman's Detailing gift card`,
        content: {
            eyebrow: "Gift card", heading: kind === "copy" ? "Here's your gift card" : "Thank you! Your gift card is ready.",
            paragraphs: [kind === "copy" ? "Here's a copy of your Nieman's Detailing gift card, attached as a PDF to print or forward."
                    : `Thank you for buying a Nieman's Detailing gift card${card.recipient.name ? ` for ${card.recipient.name}` : ""}. It's attached as a PDF, ready to print or forward.`,
                "To use it, book at the link below or text me, and mention the code. The card's value comes off the total, and it never expires."],
            details: [...details, ...(card.recipient.name ? [["For", card.recipient.name]] : [])], action: book,
        },
    };
}
async function emailGiftCard(db, id, card, to, kind, key) {
    const { subject, content } = cardEmail(card, kind);
    const pdf = await (0, gift_card_pdf_1.giftCardPdf)(card, site());
    const sent = await (0, appointment_email_1.sendEmailNow)({ to, subject, content, idempotencyKey: `gift-card/${id}/${key}`,
        attachment: { filename: `Niemans-Detailing-Gift-Card-${card.code}.pdf`, content: pdf } });
    if (sent.ok) {
        const fresh = (await cardRefById(db, id).get()).data();
        const emails = [...(fresh?.emails ?? []), { to, kind, at: Date.now() }].slice(-20);
        await cardRefById(db, id).update({ emails }).catch(() => undefined);
    }
    return sent;
}
// Emails a new card where it should go: the buyer always, and the recipient when the buyer chose that.
async function deliverNewCard(db, id, card) {
    const sends = [];
    if (card.purchaser.email)
        sends.push([card.purchaser.email, "purchaser"]);
    if (card.deliverTo === "recipient" && card.recipient.email)
        sends.push([card.recipient.email, "recipient"]);
    const failures = [];
    for (const [to, kind] of sends) {
        const sent = await emailGiftCard(db, id, card, to, kind, kind).catch(error => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
        if (!sent.ok) {
            failures.push(sent.error);
            if (sent.error !== "email_not_configured" && sent.error !== "test_recipient_only") {
                await (0, ops_health_1.recordOpsEvent)(db, { source: "email", code: "email_failed", ref: id, detail: `Gift card ${card.code} to the ${kind}: ${sent.error}` });
            }
        }
    }
    return { sent: sends.length - failures.length, failures };
}
// ---------- Online purchase ----------
async function startCheckout(db, body) {
    const config = await (0, appointment_stripe_1.stripeConfig)();
    const origin = (0, invoice_payments_1.payOrigin)();
    if (!config || !origin)
        throw new gift_card_model_1.GiftCardError(503, "sales_unavailable");
    const amount = body.amountCents;
    if (!(0, gift_card_model_1.validAmount)(amount))
        throw new gift_card_model_1.GiftCardError(400, "invalid_amount");
    const details = (0, gift_card_model_1.parseGiftDetails)(body, true);
    const id = (0, node_crypto_1.randomBytes)(16).toString("hex");
    const token = (0, node_crypto_1.randomBytes)(32).toString("hex");
    const now = Date.now();
    const order = { amountCents: amount, ...details, tokenHash: digest(token), status: "pending",
        expiresAt: now + CHECKOUT_WINDOW, reconcileAt: now + CHECKOUT_WINDOW + MINUTE, createdAt: now };
    await orderRef(db, id).create(order);
    const session = await (0, appointment_stripe_1.createGiftCardSession)(config, { orderId: id, origin, amount: order.amountCents, expiresAt: order.expiresAt,
        email: details.purchaser.email, recipient: details.recipient.name });
    if (session.livemode !== (0, appointment_secrets_1.liveMode)() || session.metadata?.orderId !== id || session.amount_total !== order.amountCents || session.currency !== "usd" ||
        !session.url || new URL(session.url).origin !== "https://checkout.stripe.com")
        throw new Error("stripe_checkout_mismatch");
    await orderRef(db, id).update({ sessionId: session.id });
    return { url: session.url, order: { id, token } };
}
// Turns a paid Checkout session into a card. Called from the webhook, the return page and the reconcile job, and
// safe to run more than once: the order remembers its card, so only the first call creates one and sends email.
async function applyGiftCardSession(db, session) {
    const id = session.metadata?.orderId;
    if (session.metadata?.kind !== "gift_card" || !id || !ORDER_ID.test(id) || session.livemode !== (0, appointment_secrets_1.liveMode)() || !(0, appointment_stripe_1.isSessionId)(session.id))
        return;
    const ref = orderRef(db, id);
    const created = await db.runTransaction(async (tx) => {
        const order = (await tx.get(ref)).data();
        if (!order || order.giftCardId)
            return null;
        if (session.status === "expired") {
            if (order.status === "pending")
                tx.update(ref, { status: "expired", reconcileAt: null });
            return null;
        }
        if (session.status !== "complete" || session.payment_status !== "paid" || !session.payment_intent || !/^pi_\w+$/.test(session.payment_intent))
            return null;
        const amount = Number(session.metadata.amountCents);
        if (session.currency !== "usd" || amount !== order.amountCents || session.amount_total !== amount)
            throw new Error("stripe_amount_mismatch");
        // A fresh 60-bit code all but never collides, but check anyway. Reads come before writes.
        let code = (0, gift_card_model_1.newGiftCode)();
        let cardRef = (0, gift_card_model_1.giftCardRef)(db, code);
        for (let attempt = 0; (await tx.get(cardRef)).exists; attempt++) {
            if (attempt > 3)
                throw new Error("gift_code_collision");
            code = (0, gift_card_model_1.newGiftCode)();
            cardRef = (0, gift_card_model_1.giftCardRef)(db, code);
        }
        const now = Date.now();
        const card = {
            code, status: "active", originalCents: amount, balanceCents: amount,
            purchaser: order.purchaser, recipient: order.recipient, message: order.message, deliverTo: order.deliverTo,
            source: "online", sale: { method: "stripe", reference: "", orderId: id, session: session.id, intent: session.payment_intent },
            note: "", redemptions: [], emails: [], createdAt: now, createdBy: "stripe", updatedAt: now,
        };
        tx.create(cardRef, card);
        tx.update(ref, { status: "paid", giftCardId: cardRef.id, paidAt: now, sessionId: session.id, reconcileAt: null });
        return { cardId: cardRef.id, card };
    });
    if (!created)
        return;
    const { cardId, card } = created;
    if ((0, telegram_1.telegramConfigured)()) {
        await (0, telegram_1.sendTelegramMessage)(`🎁 Gift card sold online: ${money(card.originalCents)} from ${card.purchaser.name}` +
            `${card.recipient.name ? ` for ${card.recipient.name}` : ""}. Code ${card.code}.`).catch(() => undefined);
    }
    await deliverNewCard(db, cardId, card);
}
async function readOrder(db, idValue, token) {
    if (typeof idValue !== "string" || !ORDER_ID.test(idValue) || typeof token !== "string" || !TOKEN.test(token))
        throw new gift_card_model_1.GiftCardError(404, "order_unavailable");
    const order = (await orderRef(db, idValue).get()).data();
    if (!order || !(0, node_crypto_1.timingSafeEqual)(Buffer.from(order.tokenHash, "hex"), Buffer.from(digest(token), "hex")))
        throw new gift_card_model_1.GiftCardError(404, "order_unavailable");
    return { id: idValue, order };
}
// The return page asks how the order went. A pending order checks Stripe directly instead of waiting for the webhook.
async function orderStatus(db, body) {
    let { id, order } = await readOrder(db, body.id, body.token);
    if (order.status === "pending" && order.sessionId) {
        const config = await (0, appointment_stripe_1.stripeConfig)().catch(() => null);
        if (config) {
            await applyGiftCardSession(db, await (0, appointment_stripe_1.stripeSession)(config, order.sessionId)).catch(error => firebase_functions_1.logger.warn("Gift card checkout check failed", { message: error instanceof Error ? error.message : String(error) }));
            order = (await orderRef(db, id).get()).data();
        }
    }
    const card = order.giftCardId ? (await cardRefById(db, order.giftCardId).get()).data() : undefined;
    return {
        status: order.status, amountCents: order.amountCents, deliverTo: order.deliverTo,
        purchaserEmail: order.purchaser.email, recipientName: order.recipient.name, recipientEmail: order.deliverTo === "recipient" ? order.recipient.email : "",
        card: card ? { ...(0, gift_card_model_1.publicGiftCard)(card), message: card.message, purchaserName: card.purchaser.name } : null,
    };
}
// Settles purchases whose buyer never came back and whose webhook never arrived. Runs from the 5-minute job.
async function reconcileGiftCardOrders(db, now = Date.now()) {
    const due = await db.collection("giftCardOrders").where("reconcileAt", "<=", now).where("reconcileAt", ">", 0).orderBy("reconcileAt").limit(10).get();
    if (due.empty)
        return;
    const config = await (0, appointment_stripe_1.stripeConfig)();
    for (const doc of due.docs) {
        const order = doc.data();
        try {
            if (order.sessionId && config)
                await applyGiftCardSession(db, await (0, appointment_stripe_1.stripeSession)(config, order.sessionId));
            const latest = (await doc.ref.get()).data();
            if (latest.status === "pending") {
                // Still open at Stripe (it can't be: the session expired) or never got a session. Look once more in an hour.
                await doc.ref.update(order.sessionId && now - order.createdAt < 2 * 86400000 ? { reconcileAt: now + 60 * MINUTE } : { status: "expired", reconcileAt: null });
            }
        }
        catch (error) {
            await (0, ops_health_1.recordOpsEvent)(db, { source: "payments", code: "reconcile_failed", ref: doc.id, detail: `Gift card order: ${error instanceof Error ? error.message : String(error)}` });
            await doc.ref.update({ reconcileAt: now + 10 * MINUTE }).catch(() => undefined);
        }
    }
}
// ---------- Owner tools ----------
function ownerView(id, card) {
    return { id, ...card, usedCents: card.originalCents - card.balanceCents };
}
async function readCardById(db, value) {
    if (typeof value !== "string" || !CARD_ID.test(value))
        throw new gift_card_model_1.GiftCardError(400, "invalid_identifier");
    const card = (await cardRefById(db, value).get()).data();
    if (!card)
        throw new gift_card_model_1.GiftCardError(404, "gift_card_not_found");
    return card;
}
async function issueCard(db, uid, body) {
    const requestId = typeof body.requestId === "string" && REQUEST_ID.test(body.requestId) ? body.requestId : null;
    if (!requestId)
        throw new gift_card_model_1.GiftCardError(400, "invalid_request");
    if (!(0, gift_card_model_1.validAmount)(body.amountCents, gift_card_model_1.OWNER_MAX_CENTS))
        throw new gift_card_model_1.GiftCardError(400, "invalid_amount");
    const method = typeof body.method === "string" && SALE_METHODS[body.method] ? body.method : null;
    if (!method)
        throw new gift_card_model_1.GiftCardError(400, "invalid_method");
    const details = (0, gift_card_model_1.parseGiftDetails)(body, false);
    // Retrying the same request returns the card it already made.
    const receipt = db.collection("giftCardIssues").doc(requestId);
    const result = await db.runTransaction(async (tx) => {
        const previous = (await tx.get(receipt)).data();
        if (previous)
            return { id: previous.cardId, card: (await tx.get(cardRefById(db, previous.cardId))).data(), created: false };
        let code = (0, gift_card_model_1.newGiftCode)();
        let ref = (0, gift_card_model_1.giftCardRef)(db, code);
        for (let attempt = 0; (await tx.get(ref)).exists; attempt++) {
            if (attempt > 3)
                throw new Error("gift_code_collision");
            code = (0, gift_card_model_1.newGiftCode)();
            ref = (0, gift_card_model_1.giftCardRef)(db, code);
        }
        const now = Date.now();
        const amount = body.amountCents;
        const card = {
            code, status: "active", originalCents: amount, balanceCents: amount, ...details,
            source: "owner", sale: { method, reference: text(body.reference, 80) }, note: text(body.note, 500),
            redemptions: [], emails: [], createdAt: now, createdBy: uid, updatedAt: now,
        };
        tx.create(ref, card);
        tx.create(receipt, { cardId: ref.id, at: now, by: uid });
        return { id: ref.id, card, created: true };
    });
    let emailed = null;
    if (result.created && body.sendEmail === true)
        emailed = await deliverNewCard(db, result.id, result.card);
    const card = (await cardRefById(db, result.id).get()).data();
    return { ...ownerView(result.id, card), emailed };
}
// The owner takes money off a card for work not billed through an appointment or invoice, or puts some back.
async function ownerChange(db, uid, body, direction) {
    const requestId = typeof body.requestId === "string" && REQUEST_ID.test(body.requestId) ? body.requestId : null;
    const cents = body.cents;
    if (!requestId || typeof cents !== "number" || !Number.isSafeInteger(cents) || cents <= 0 || cents > gift_card_model_1.OWNER_MAX_CENTS)
        throw new gift_card_model_1.GiftCardError(400, "invalid_amount");
    const id = body.id;
    if (typeof id !== "string" || !CARD_ID.test(id))
        throw new gift_card_model_1.GiftCardError(400, "invalid_identifier");
    const label = text(body.label, 140) || (direction > 0 ? "Used by hand" : "Added back by hand");
    return db.runTransaction(async (tx) => {
        const ref = cardRefById(db, id);
        const card = (await tx.get(ref)).data();
        if (!card)
            throw new gift_card_model_1.GiftCardError(404, "gift_card_not_found");
        const revised = (0, gift_card_model_1.changeGiftCard)(tx, ref, card, { id: requestId, at: Date.now(), by: uid, cents: cents * direction,
            kind: direction > 0 ? "manual" : "restore", ref: null, label });
        return ownerView(id, revised);
    });
}
async function setStatus(db, uid, body, status) {
    const id = body.id;
    if (typeof id !== "string" || !CARD_ID.test(id))
        throw new gift_card_model_1.GiftCardError(400, "invalid_identifier");
    return db.runTransaction(async (tx) => {
        const ref = cardRefById(db, id);
        const card = (await tx.get(ref)).data();
        if (!card)
            throw new gift_card_model_1.GiftCardError(404, "gift_card_not_found");
        const now = Date.now();
        const update = status === "void" ? { status, voidedAt: now, voidReason: text(body.reason, 200), voidedBy: uid, updatedAt: now }
            : { status, voidedAt: null, voidReason: "", updatedAt: now };
        tx.update(ref, update);
        return ownerView(id, { ...card, ...update });
    });
}
async function listCards(db) {
    const rows = await db.collection("giftCards").orderBy("createdAt", "desc").limit(500).get();
    const cards = rows.docs.map(row => {
        const card = row.data();
        return { id: row.id, code: card.code, status: card.status, originalCents: card.originalCents, balanceCents: card.balanceCents,
            purchaser: card.purchaser.name, purchaserEmail: card.purchaser.email, recipient: card.recipient.name, recipientEmail: card.recipient.email,
            source: card.source, saleMethod: card.sale.method, createdAt: card.createdAt, uses: card.redemptions.filter(use => use.cents > 0).length,
            lastUsedAt: card.redemptions.filter(use => use.cents > 0).map(use => use.at).pop() ?? null };
    });
    const active = cards.filter(card => card.status === "active");
    return { cards, summary: {
            count: cards.length, active: active.filter(card => card.balanceCents > 0).length,
            outstandingCents: active.reduce((total, card) => total + card.balanceCents, 0),
            soldCents: cards.filter(card => card.saleMethod !== "comp").reduce((total, card) => total + card.originalCents, 0),
            redeemedCents: cards.reduce((total, card) => total + card.originalCents - card.balanceCents, 0),
        } };
}
// ---------- Router ----------
async function handleGiftCards(db, auth, req, res, action) {
    if (req.method !== "POST") {
        res.status(405).json({ ok: false, error: "method_not_allowed" });
        return;
    }
    const body = req.body;
    if (!req.is("application/json") || !body || typeof body !== "object" || Array.isArray(body) || req.rawBody.length > 8192) {
        res.status(400).json({ ok: false, error: "invalid_request" });
        return;
    }
    try {
        let result;
        if (action === "options") {
            result = { available: await salesOpen(), presets: gift_card_model_1.PRESET_CENTS, minCents: gift_card_model_1.MIN_CENTS, maxCents: gift_card_model_1.MAX_CENTS };
        }
        else if (action === "checkout") {
            result = await startCheckout(db, body);
        }
        else if (action === "order") {
            result = await orderStatus(db, body);
        }
        else if (action === "order-pdf") {
            const { order } = await readOrder(db, body.id, body.token);
            if (!order.giftCardId)
                throw new gift_card_model_1.GiftCardError(409, "order_pending");
            const card = await readCardById(db, order.giftCardId);
            result = { filename: `Niemans-Detailing-Gift-Card-${card.code}.pdf`, pdf: (await (0, gift_card_pdf_1.giftCardPdf)(card, site())).toString("base64") };
        }
        else if (action === "balance") {
            const code = (0, gift_card_model_1.normalizeGiftCode)(body.code);
            if (!code)
                throw new gift_card_model_1.GiftCardError(400, "gift_card_invalid");
            const card = (await (0, gift_card_model_1.giftCardRef)(db, code).get()).data();
            if (!card || card.code !== code)
                throw new gift_card_model_1.GiftCardError(404, "gift_card_not_found");
            result = (0, gift_card_model_1.publicGiftCard)(card);
        }
        else {
            const uid = await ownerUid(db, auth, req);
            if (action === "list")
                result = await listCards(db);
            else if (action === "get")
                result = ownerView(body.id, await readCardById(db, body.id));
            else if (action === "lookup") {
                const found = await db.runTransaction(async (tx) => (0, gift_card_model_1.readGiftCard)(db, tx, body.code));
                result = ownerView(found.ref.id, found.card);
            }
            else if (action === "issue")
                result = await issueCard(db, uid, body);
            else if (action === "use")
                result = await ownerChange(db, uid, body, 1);
            else if (action === "restore")
                result = await ownerChange(db, uid, body, -1);
            else if (action === "void")
                result = await setStatus(db, uid, body, "void");
            else if (action === "reactivate")
                result = await setStatus(db, uid, body, "active");
            else if (action === "update") {
                const id = body.id;
                const card = await readCardById(db, id);
                const details = (0, gift_card_model_1.parseGiftDetails)(body, false);
                const update = { ...details, note: text(body.note, 500), updatedAt: Date.now() };
                await cardRefById(db, id).update(update);
                result = ownerView(id, { ...card, ...update });
            }
            else if (action === "email") {
                const id = body.id;
                const card = await readCardById(db, id);
                const to = text(body.to, 200).toLowerCase();
                if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to))
                    throw new gift_card_model_1.GiftCardError(400, "invalid_email");
                const kind = to === card.recipient.email && card.recipient.email !== card.purchaser.email ? "recipient" : "copy";
                const sent = await emailGiftCard(db, id, card, to, kind, `resend/${(0, node_crypto_1.randomBytes)(8).toString("hex")}`);
                if (!sent.ok)
                    throw new gift_card_model_1.GiftCardError(sent.error === "test_recipient_only" ? 409 : sent.error === "email_not_configured" ? 409 : 502, sent.error.split(":")[0]);
                result = ownerView(id, (await cardRefById(db, id).get()).data());
            }
            else if (action === "pdf") {
                const card = await readCardById(db, body.id);
                result = { filename: `Niemans-Detailing-Gift-Card-${card.code}.pdf`, pdf: (await (0, gift_card_pdf_1.giftCardPdf)(card, site())).toString("base64") };
            }
            else
                throw new gift_card_model_1.GiftCardError(404, "not_found");
        }
        res.json({ ok: true, result });
    }
    catch (error) {
        if (error instanceof gift_card_model_1.GiftCardError) {
            if (error.status >= 500)
                await (0, ops_health_1.recordOpsEvent)(db, { source: "payments", code: error.code, detail: `During gift card "${action}".` });
            res.status(error.status).json({ ok: false, error: error.code });
        }
        else {
            firebase_functions_1.logger.error("Gift card operation failed", { action, message: error instanceof Error ? error.message : String(error) });
            await (0, ops_health_1.recordOpsEvent)(db, { source: "payments", code: "gift_card_failed", detail: `gift card ${action}: ${error instanceof Error ? error.message : String(error)}` });
            res.status(500).json({ ok: false, error: "gift_card_operation_failed" });
        }
    }
}
