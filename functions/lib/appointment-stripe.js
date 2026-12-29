"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.stripeConfig = stripeConfig;
exports.checkoutBranding = checkoutBranding;
exports.createStripeSession = createStripeSession;
exports.createInvoiceSession = createInvoiceSession;
exports.createGiftCardSession = createGiftCardSession;
exports.isSessionId = isSessionId;
exports.releaseStripeSession = releaseStripeSession;
exports.stripeSession = stripeSession;
exports.findCheckoutAttempt = findCheckoutAttempt;
exports.stripeMoneyChange = stripeMoneyChange;
exports.stripeRefund = stripeRefund;
exports.verifyStripeEvent = verifyStripeEvent;
exports.stripeBalancePage = stripeBalancePage;
const node_crypto_1 = require("node:crypto");
const appointment_secrets_1 = require("./appointment-secrets");
async function stripeConfig() {
    const config = await (0, appointment_secrets_1.integrationConfig)("APPOINTMENT_STRIPE_CONFIG");
    // Keys must match the mode, so a test key can never run production or a live key staging.
    const keyPattern = (0, appointment_secrets_1.liveMode)() ? /^(sk|rk)_live_\w+$/ : /^(sk|rk)_test_\w+$/;
    if (!config || !keyPattern.test(config.secretKey) || !/^whsec_\w+$/.test(config.webhookSecret))
        return null;
    return config;
}
async function stripeRequest(config, path, body, key) {
    const headers = {
        Authorization: `Bearer ${config.secretKey}`, "Stripe-Version": "2026-10-28.endive",
    };
    if (body)
        headers["Content-Type"] = "application/x-www-form-urlencoded";
    if (key)
        headers["Idempotency-Key"] = key;
    const response = await fetch(`https://api.stripe.com/v1/${path}`, {
        method: body ? "POST" : "GET", headers,
        body: body ? new URLSearchParams(body) : undefined,
        signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) {
        // Keep Stripe's error code and message (never the request) so failures can be diagnosed from logs.
        const detail = await Promise.resolve().then(() => response.json()).catch(() => null);
        const reason = detail?.error?.code ?? detail?.error?.type ?? "unknown";
        throw new Error(`stripe_request_${response.status}:${reason}:${(detail?.error?.message ?? "").slice(0, 200)}`);
    }
    return await response.json();
}
// Hosted Checkout matches the site: dark ground, royal purple button, Inter, logo and icon from the site.
function checkoutBranding(origin) {
    return {
        "branding_settings[background_color]": "#0a0912",
        "branding_settings[button_color]": "#6b3fd8",
        "branding_settings[border_style]": "rounded",
        "branding_settings[font_family]": "inter",
        "branding_settings[display_name]": "Nieman's Detailing",
        "branding_settings[logo][type]": "url",
        "branding_settings[logo][url]": `${origin}/images/ND-logo-white-transparentbg-horizontal.png`,
        "branding_settings[icon][type]": "url",
        "branding_settings[icon][url]": `${origin}/admin/appointment-icon-512.png`,
    };
}
async function createStripeSession(config, input) {
    const { id, attempt, origin } = input;
    const body = checkoutSessionBody(input);
    try {
        return await stripeRequest(config, "checkout/sessions", { ...body, ...checkoutBranding(origin) }, `detail-${id}-${attempt}-branded`);
    }
    catch (error) {
        // Branding is cosmetic: if Stripe rejects it, still take the payment with Dashboard branding.
        if (!(error instanceof Error) || !error.message.startsWith("stripe_request_400"))
            throw error;
        return stripeRequest(config, "checkout/sessions", body, `detail-${id}-${attempt}`);
    }
}
function checkoutSessionBody(input) {
    const { id, attempt, origin, kind, amount, expiresAt, disclosure } = input;
    // Sales tax is its own line on a balance; the lines always add up to the reserved amount.
    const tax = kind === "balance" && input.taxCents && input.taxCents > 0 && input.taxCents <= amount ? input.taxCents : 0;
    const lines = [
        [kind === "deposit" ? "Detailing appointment deposit" : "Detailing appointment balance", amount - tax],
        [input.taxLabel || "Sales tax", tax],
        // A tip on a balance is extra: the session total is the amount plus the tip.
        ["Tip", kind === "balance" ? input.tipCents ?? 0 : 0],
    ].filter(([, cents]) => cents > 0);
    const items = {};
    lines.forEach(([name, cents], index) => {
        items[`line_items[${index}][quantity]`] = "1";
        items[`line_items[${index}][price_data][currency]`] = "usd";
        items[`line_items[${index}][price_data][unit_amount]`] = String(cents);
        items[`line_items[${index}][price_data][product_data][name]`] = name;
    });
    return {
        mode: "payment",
        ...items,
        "metadata[appointmentId]": id,
        "metadata[attemptId]": attempt,
        "metadata[kind]": kind,
        ...(kind === "balance" && input.tipCents ? { "metadata[tipCents]": String(input.tipCents) } : {}),
        "payment_intent_data[metadata][appointmentId]": id,
        "payment_intent_data[metadata][kind]": kind,
        "custom_text[submit][message]": disclosure,
        expires_at: String(Math.floor(expiresAt / 1000)),
        success_url: `${origin}/appointment?checkout=complete`,
        cancel_url: `${origin}/appointment?checkout=back`,
    };
}
// Hosted Checkout for an invoice balance, plus an optional tip as its own line. Metadata carries the split so a
// completed session can always be recorded on the invoice, even if its local reservation was lost.
async function createInvoiceSession(config, input) {
    const { invoiceId, attempt, origin, number, amount, tipCents, expiresAt } = input;
    const lines = [[`Invoice ${number}`, amount], ["Tip", tipCents]];
    const body = {
        mode: "payment",
        "metadata[invoiceId]": invoiceId, "metadata[attemptId]": attempt, "metadata[kind]": "invoice",
        "metadata[amountCents]": String(amount), "metadata[tipCents]": String(tipCents),
        "payment_intent_data[metadata][invoiceId]": invoiceId, "payment_intent_data[metadata][kind]": "invoice",
        "payment_intent_data[description]": `Nieman's Detailing invoice ${number}`,
        expires_at: String(Math.floor(expiresAt / 1000)),
        success_url: `${origin}/pay?checkout=complete`,
        cancel_url: `${origin}/pay?checkout=back`,
        ...(input.email ? { customer_email: input.email } : {}),
    };
    lines.filter(([, cents]) => cents > 0).forEach(([name, cents], index) => {
        body[`line_items[${index}][quantity]`] = "1";
        body[`line_items[${index}][price_data][currency]`] = "usd";
        body[`line_items[${index}][price_data][unit_amount]`] = String(cents);
        body[`line_items[${index}][price_data][product_data][name]`] = name;
    });
    try {
        return await stripeRequest(config, "checkout/sessions", { ...body, ...checkoutBranding(origin) }, `invoice-${invoiceId}-${attempt}-branded`);
    }
    catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith("stripe_request_400"))
            throw error;
        return stripeRequest(config, "checkout/sessions", body, `invoice-${invoiceId}-${attempt}`);
    }
}
// Hosted Checkout for a gift card bought on the site. The order ID and amount ride in metadata, so a paid
// session can always become a card, even if the order's saved session ID was lost.
async function createGiftCardSession(config, input) {
    const { orderId, origin, amount, expiresAt } = input;
    const body = {
        mode: "payment",
        "metadata[kind]": "gift_card", "metadata[orderId]": orderId, "metadata[amountCents]": String(amount),
        "payment_intent_data[metadata][kind]": "gift_card", "payment_intent_data[metadata][orderId]": orderId,
        "payment_intent_data[description]": "Nieman's Detailing gift card",
        "line_items[0][quantity]": "1",
        "line_items[0][price_data][currency]": "usd",
        "line_items[0][price_data][unit_amount]": String(amount),
        "line_items[0][price_data][product_data][name]": "Nieman's Detailing gift card",
        ...(input.recipient ? { "line_items[0][price_data][product_data][description]": `For ${input.recipient.slice(0, 80)}. Never expires.` }
            : { "line_items[0][price_data][product_data][description]": "Never expires." }),
        customer_email: input.email,
        expires_at: String(Math.floor(expiresAt / 1000)),
        success_url: `${origin}/gift-cards?checkout=complete`,
        cancel_url: `${origin}/gift-cards?checkout=back`,
    };
    try {
        return await stripeRequest(config, "checkout/sessions", { ...body, ...checkoutBranding(origin) }, `gift-${orderId}-branded`);
    }
    catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith("stripe_request_400"))
            throw error;
        return stripeRequest(config, "checkout/sessions", body, `gift-${orderId}`);
    }
}
function isSessionId(id) {
    return ((0, appointment_secrets_1.liveMode)() ? /^cs_live_\w+$/ : /^cs_test_\w+$/).test(id);
}
// Ends an open session early so an abandoned payment page stops holding the appointment.
// Stripe refuses to expire a session that already completed or expired; then return its current state.
async function releaseStripeSession(config, id) {
    if (!isSessionId(id))
        throw new Error("invalid_stripe_session");
    try {
        return await stripeRequest(config, `checkout/sessions/${id}/expire`, {});
    }
    catch {
        return stripeSession(config, id);
    }
}
function stripeSession(config, id) {
    if (!isSessionId(id))
        throw new Error("invalid_stripe_session");
    return stripeRequest(config, `checkout/sessions/${id}`);
}
// A create request can succeed at Stripe before its session ID is saved in Firestore.
async function findCheckoutAttempt(config, id, attempt, from, until) {
    const query = new URLSearchParams({
        "created[gte]": String(Math.floor(from / 1000)), "created[lte]": String(Math.ceil(until / 1000)), limit: "100",
    });
    for (;;) {
        const page = await stripeRequest(config, `checkout/sessions?${query}`);
        const match = page.data.find(session => session.livemode === (0, appointment_secrets_1.liveMode)() && session.metadata?.appointmentId === id &&
            session.metadata.attemptId === attempt);
        if (match)
            return match;
        if (page.has_more === false)
            return null;
        const cursor = page.data[page.data.length - 1]?.id;
        if (!cursor || query.get("starting_after") === cursor)
            throw new Error("invalid_stripe_page");
        query.set("starting_after", cursor);
    }
}
async function stripeMoneyChange(config, event) {
    const id = event.data.object.id;
    const isRefund = event.type === "charge.refunded";
    // Non-card payment methods report charges with a py_ prefix.
    if (!(isRefund ? /^(ch|py)_\w+$/ : /^dp_\w+$/).test(id))
        return null;
    const object = await stripeRequest(config, `${isRefund ? "charges" : "disputes"}/${id}`);
    if (object.livemode !== (0, appointment_secrets_1.liveMode)() || object.currency !== "usd" || !/^pi_\w+$/.test(object.payment_intent))
        return null;
    const intent = await stripeRequest(config, `payment_intents/${object.payment_intent}`);
    if (intent.livemode !== (0, appointment_secrets_1.liveMode)() || !intent.metadata?.appointmentId)
        return null;
    const amount = isRefund ? object.amount_refunded : object.amount;
    if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0)
        return null;
    return { appointmentId: intent.metadata.appointmentId, intent: object.payment_intent, kind: isRefund ? "refund" : "dispute",
        amount, stripeStatus: isRefund ? "refunded" : object.status, stripeObjectId: id };
}
function stripeRefund(config, input) {
    if (input.refundId) {
        // Card refunds use re_; other payment methods (Link, Cash App, and so on) use prefixes such as pyr_.
        if (!/^[a-z]{2,6}_[A-Za-z0-9]+$/.test(input.refundId))
            throw new Error("invalid_refund_id");
        return stripeRequest(config, `refunds/${input.refundId}`);
    }
    return stripeRequest(config, "refunds", {
        payment_intent: input.intent, amount: String(input.cents), "metadata[appointmentId]": input.id,
    }, `detail-deposit-refund-${input.intent}`);
}
function verifyStripeEvent(raw, signature, secret, now = Date.now()) {
    const parts = signature.split(",").map(part => part.trim());
    const timestamps = parts.filter(part => /^t=\d+$/.test(part));
    if (timestamps.length !== 1)
        return null;
    const timestamp = timestamps[0].slice(2);
    if (Math.abs(now - Number(timestamp) * 1000) > 300000)
        return null;
    const expected = (0, node_crypto_1.createHmac)("sha256", secret).update(timestamp).update(".").update(raw).digest();
    if (!parts.some(part => /^v1=[a-f0-9]{64}$/.test(part) && (0, node_crypto_1.timingSafeEqual)(expected, Buffer.from(part.slice(3), "hex"))))
        return null;
    try {
        const event = JSON.parse(raw.toString("utf8"));
        return event.livemode === (0, appointment_secrets_1.liveMode)() && /^evt_\w+$/.test(event.id) && typeof event.type === "string" &&
            typeof event.data?.object?.id === "string" ? event : null;
    }
    catch {
        return null;
    }
}
// One page of the account's balance transactions (payments, refunds, payouts, Stripe's own charges), oldest
// fees included, for counting Stripe fees as expenses. Needs read access to Balance on a restricted key.
function stripeBalancePage(config, input) {
    const query = new URLSearchParams({ limit: "100", "created[gte]": String(input.since), "created[lt]": String(input.until) });
    if (input.after)
        query.set("starting_after", input.after);
    return stripeRequest(config, `balance_transactions?${query}`);
}
