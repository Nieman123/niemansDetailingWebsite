"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.queueAppointmentEmail = queueAppointmentEmail;
exports.emailConfigured = emailConfigured;
exports.deliverQueuedEmail = deliverQueuedEmail;
exports.deliverAppointmentEmails = deliverAppointmentEmails;
exports.sendEmailNow = sendEmailNow;
const firestore_1 = require("firebase-admin/firestore");
const appointment_secrets_1 = require("./appointment-secrets");
const appointment_email_template_1 = require("./appointment-email-template");
const ops_health_1 = require("./ops-health");
function queueAppointmentEmail(db, tx, key, to, subject, content, maintenance) {
    if (!to)
        return;
    const now = Date.now();
    tx.set(db.collection("appointmentEmails").doc(key), {
        to, subject, text: (0, appointment_email_template_1.emailText)(content), html: (0, appointment_email_template_1.emailHtml)(content, subject), createdAt: now, nextAt: now, ...(maintenance ? { maintenance } : {}),
    });
}
// Whether a usable Resend configuration is in place for this mode, for the Health page.
async function emailConfigured() {
    const config = await (0, appointment_secrets_1.integrationConfig)("APPOINTMENT_EMAIL_CONFIG").catch(() => null);
    return !!config?.apiKey?.startsWith("re_") && !!config.from && ((0, appointment_secrets_1.liveMode)() || Array.isArray(config.testRecipients));
}
const LEASE = 2 * 60000;
const EXPIRES = 23 * 3600000;
async function emailSettings() {
    const config = await (0, appointment_secrets_1.integrationConfig)("APPOINTMENT_EMAIL_CONFIG").catch(() => null);
    const live = (0, appointment_secrets_1.liveMode)();
    if (!config?.apiKey?.startsWith("re_") || !config.from || (!live && !Array.isArray(config.testRecipients)))
        return null;
    // Outside production, only allow-listed test inboxes receive mail.
    return { config, live, recipients: new Set((config.testRecipients ?? []).map(value => value.toLowerCase())) };
}
// Sends one queued email if it is still due. A short lease keeps the instant trigger and the
// maintenance sweep from sending the same message; Resend's idempotency key backs that up.
async function deliverOne(db, ref, settings, maintenanceEligible) {
    const now = Date.now();
    const email = await db.runTransaction(async (tx) => {
        const data = (await tx.get(ref)).data();
        if (!data || !data.nextAt || data.nextAt > now)
            return null;
        tx.update(ref, { nextAt: now + LEASE });
        return data;
    });
    if (!email)
        return;
    const { config, live, recipients } = settings;
    if (email.sentAt || (!live && !recipients.has(email.to.toLowerCase())) || now - email.createdAt > EXPIRES) {
        const expired = !email.sentAt && now - email.createdAt > EXPIRES;
        await ref.update({ nextAt: null, state: email.sentAt ? "sent" : expired ? "failed" : "skipped_test_recipient" });
        if (expired)
            await (0, ops_health_1.recordOpsEvent)(db, { source: "email", code: "email_failed", ref: ref.id, detail: `"${email.subject}" was never delivered.` });
        return;
    }
    try {
        if (email.maintenance && !(await maintenanceEligible(email.maintenance))) {
            await ref.update({ nextAt: null, state: "ineligible" });
            return;
        }
        const response = await fetch("https://api.resend.com/emails", {
            method: "POST", signal: AbortSignal.timeout(6000),
            headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json", "Idempotency-Key": `detailing/${ref.id}` },
            body: JSON.stringify({ from: config.from, to: [email.to], text: email.text, ...(email.html ? { html: email.html } : {}), subject: email.subject }),
        });
        if (!response.ok) {
            // Resend explains rejections in the body (bad address, unverified domain, rate limit). Keep a short reason.
            const reason = await response.json().then((body) => `${body.name ?? ""} ${body.message ?? ""}`.trim(), () => "");
            throw new Error(`email_delivery_failed_${response.status}${reason ? `: ${reason.slice(0, 200)}` : ""}`);
        }
        await ref.update({ nextAt: null, sentAt: Date.now(), state: "sent" });
    }
    catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        await ref.update({ nextAt: now + 15 * 60000, state: "retry", lastError: reason.slice(0, 300), attempts: firestore_1.FieldValue.increment(1) });
        await (0, ops_health_1.recordOpsEvent)(db, { source: "email", code: "email_retry", level: "warning", ref: ref.id, detail: reason });
    }
}
// Sends an email the moment it is queued (from the appointmentEmails trigger). If this fails or
// email isn't configured, the maintenance sweep below picks it up.
async function deliverQueuedEmail(db, id, maintenanceEligible) {
    const settings = await emailSettings();
    if (settings)
        await deliverOne(db, db.collection("appointmentEmails").doc(id), settings, maintenanceEligible);
}
// The safety net, run every 5 minutes: retries failed sends and anything the trigger missed.
async function deliverAppointmentEmails(db, now, maintenanceEligible) {
    const settings = await emailSettings();
    if (!settings) {
        // Mail is piling up with nowhere to go. Say so once the oldest waiting email is 15 minutes old.
        const waiting = await db.collection("appointmentEmails").where("nextAt", "<=", now - 15 * 60000).where("nextAt", ">", 0).limit(1).get();
        if (!waiting.empty)
            await (0, ops_health_1.recordOpsEvent)(db, { source: "email", code: "email_config_missing", detail: "APPOINTMENT_EMAIL_CONFIG is missing or invalid." });
        return;
    }
    const rows = await db.collection("appointmentEmails").where("nextAt", "<=", now).where("nextAt", ">", 0).orderBy("nextAt").limit(5).get();
    for (const row of rows.docs)
        await deliverOne(db, row.ref, settings, maintenanceEligible);
}
// Sends one email right away, with an optional PDF attachment, for owner actions like emailing an invoice.
// Follows the same rule as queued mail: outside production only allow-listed test inboxes receive it.
async function sendEmailNow(input) {
    const config = await (0, appointment_secrets_1.integrationConfig)("APPOINTMENT_EMAIL_CONFIG").catch(() => null);
    const live = (0, appointment_secrets_1.liveMode)();
    if (!config?.apiKey?.startsWith("re_") || !config.from || (!live && !Array.isArray(config.testRecipients))) {
        return { ok: false, error: "email_not_configured" };
    }
    if (!live && !(config.testRecipients ?? []).map(value => value.toLowerCase()).includes(input.to.toLowerCase())) {
        return { ok: false, error: "test_recipient_only" };
    }
    try {
        const response = await fetch("https://api.resend.com/emails", {
            method: "POST", signal: AbortSignal.timeout(15000),
            headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json", "Idempotency-Key": `detailing/${input.idempotencyKey}` },
            body: JSON.stringify({
                from: config.from, to: [input.to], subject: input.subject,
                text: (0, appointment_email_template_1.emailText)(input.content), html: (0, appointment_email_template_1.emailHtml)(input.content, input.subject),
                ...(input.attachment ? { attachments: [{ filename: input.attachment.filename, content: input.attachment.content.toString("base64") }] } : {}),
            }),
        });
        if (!response.ok) {
            const reason = await response.json().then((body) => `${body.name ?? ""} ${body.message ?? ""}`.trim(), () => "");
            return { ok: false, error: `email_delivery_failed:${response.status}${reason ? ` ${reason.slice(0, 200)}` : ""}` };
        }
        return { ok: true };
    }
    catch (error) {
        return { ok: false, error: `email_delivery_failed:${error instanceof Error ? error.message : String(error)}` };
    }
}
