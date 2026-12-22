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
exports.KIND_SCOPES = exports.QUEUE_LIMIT_MS = void 0;
exports.runSiteRequest = runSiteRequest;
exports.siteActions = siteActions;
const firebase_functions_1 = require("firebase-functions");
const mcp_oauth_1 = require("./mcp-oauth");
const expense_model_1 = require("./expense-model");
const invoice_model_1 = require("./invoice-model");
const mcp_store_1 = require("./mcp-store");
// A request queued longer ago than this isn't run: Claude has already told the owner it's still pending.
exports.QUEUE_LIMIT_MS = 5 * 60 * 1000;
// The permission each kind of request needs.
exports.KIND_SCOPES = {
    appointment: "appointments.write", deposit_link: "appointments.write",
    expense: "expenses.write", trip: "expenses.write",
    client_followup: "clients.write", invoice: "invoices.write", service: "services.write",
    open_times: mcp_oauth_1.SCOPE,
};
async function runSiteRequest(deps, requestId) {
    const ref = deps.authDb.collection(mcp_store_1.DRAFTS).doc(requestId);
    // Claim it once, so a repeated trigger can't run it twice (each action is idempotent by requestId anyway).
    const request = await deps.authDb.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const value = snap.data();
        if (!value || value.state !== "queued" || value.runningAt)
            return null;
        tx.update(ref, { runningAt: deps.now() });
        return value;
    });
    if (!request)
        return null;
    const finish = async (patch) => { await ref.update({ ...patch, finishedAt: deps.now() }); return patch; };
    const now = deps.now();
    const action = deps.actions[request.kind];
    if (!action)
        return finish({ state: "failed", error: "unknown_request" });
    if (!deps.appointmentsOn && ["appointment", "deposit_link", "open_times"].includes(request.kind))
        return finish({ state: "failed", error: "appointments_off" });
    if (!request.queuedAt || now - request.queuedAt > exports.QUEUE_LIMIT_MS)
        return finish({ state: "failed", error: "expired" });
    const grant = (await deps.authDb.collection("mcpGrants").doc(request.grantId).get()).data();
    if (!grant || grant.revokedAt || grant.expiresAt <= now || grant.uid !== request.uid || !(0, mcp_oauth_1.hasScope)(grant, exports.KIND_SCOPES[request.kind]) ||
        !await deps.isOwner(request.uid)) {
        return finish({ state: "failed", error: "not_allowed" });
    }
    let outcome;
    try {
        outcome = await action(request.uid, request.input, `claude-${requestId.slice(0, 48)}`);
    }
    catch (error) {
        // Claude hears "couldn't do that"; the details stay in the function's log.
        firebase_functions_1.logger.error("Connector site request failed", { kind: request.kind, error: error instanceof Error ? error.message : String(error) });
        return finish({ state: "failed", error: "server_error" });
    }
    if (!outcome.ok)
        return finish({ state: "failed", error: outcome.code });
    if (outcome.alert)
        await deps.notify(outcome.alert).catch(() => undefined);
    return finish({ state: "saved", result: outcome.result });
}
// ---------- The site's actions, through the admin app's own code ----------
const when = (ms) => new Date(ms).toLocaleString("en-US", {
    timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});
const money = (cents) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// The admin app's own refusals (a bad date, no home address for mileage) go back to Claude. Anything else is a bug.
const coded = (error) => {
    if (error instanceof expense_model_1.ExpenseError || error instanceof invoice_model_1.InvoiceError)
        return { ok: false, code: error.code };
    throw error;
};
function siteActions(db, origin) {
    const admin = (path) => `${origin}${path}`;
    return {
        async appointment(uid, input, requestId) {
            const { createConnectorAppointment } = await Promise.resolve().then(() => __importStar(require("./appointments")));
            const saved = await createConnectorAppointment(db, uid, input, requestId);
            if (!saved.ok || !saved.id)
                return { ok: false, code: saved.ok ? "server_error" : saved.code };
            const { appointment } = saved;
            // With a deposit required, the deposit link is made right away (holding the time) and comes back to the
            // owner, in Claude and on Telegram. It's never sent to the customer. If it can't be made (too close to the
            // start, a calendar clash, payments not set up), the appointment stays a draft and the owner is told why.
            let link = null;
            if (appointment.status === "draft") {
                const { connectorDepositLink } = await Promise.resolve().then(() => __importStar(require("./appointments")));
                link = await connectorDepositLink(db, uid, saved.id);
            }
            const status = link?.ok ? "awaiting_deposit" : appointment.status;
            return {
                ok: true,
                result: { appointmentId: saved.id, status, ...(link?.ok ? { depositLink: link.url } : {}), ...(link && !link.ok ? { depositLinkError: link.code } : {}) },
                alert: [
                    `Claude added an appointment: ${appointment.name}, ${when(appointment.start)}, ${appointment.service}.`,
                    appointment.status === "confirmed" ? "Confirmed and on your calendar."
                        : link?.ok ? `Deposit link (holding the time, not sent to the customer): ${link.url}`
                            : "Saved as a draft. The deposit link couldn't be made yet; make it from the admin app.",
                    admin(`/admin/appointments?appointment=${encodeURIComponent(saved.id)}`),
                ].join(" "),
            };
        },
        async deposit_link(uid, input) {
            const { connectorDepositLink } = await Promise.resolve().then(() => __importStar(require("./appointments")));
            const id = String(input.appointmentId);
            const made = await connectorDepositLink(db, uid, id);
            if (!made.ok)
                return made;
            return {
                ok: true, result: { appointmentId: id, url: made.url },
                alert: `Claude made a deposit link and is holding the time for ${String(input.customer ?? "a draft appointment")}. It wasn't sent to the customer. ${admin(`/admin/appointments?appointment=${encodeURIComponent(id)}`)}`,
            };
        },
        async expense(uid, input, requestId) {
            try {
                const { saveExpense } = await Promise.resolve().then(() => __importStar(require("./expenses")));
                const saved = await saveExpense(db, uid, input, requestId, false);
                return { ok: true, result: { expenseId: saved.id, total: saved.totalCents / 100 }, alert: `Claude logged an expense: ${saved.vendor}, ${money(saved.totalCents)} on ${saved.date}.` };
            }
            catch (error) {
                return coded(error);
            }
        },
        async trip(_uid, input, requestId) {
            try {
                const { addErrandTrip } = await Promise.resolve().then(() => __importStar(require("./expenses")));
                const trip = await addErrandTrip(db, input, requestId);
                return { ok: true, result: { tripId: trip.id, miles: trip.miles }, alert: `Claude logged a trip: ${trip.destination}, ${trip.miles} miles on ${trip.date}.` };
            }
            catch (error) {
                return coded(error);
            }
        },
        async client_followup(uid, input) {
            const { FieldValue } = await Promise.resolve().then(() => __importStar(require("firebase-admin/firestore")));
            const ref = db.collection("clients").doc(String(input.clientId));
            return db.runTransaction(async (tx) => {
                const snap = await tx.get(ref);
                if (!snap.exists)
                    return { ok: false, code: "record_not_found" };
                const patch = { updated_at: FieldValue.serverTimestamp(), updated_by: uid };
                if (typeof input.nextFollowUpDate === "string")
                    patch.next_followup_date = input.nextFollowUpDate;
                if (typeof input.lastContacted === "string")
                    patch.last_contacted_date = input.lastContacted;
                if (typeof input.note === "string" && input.note) {
                    const existing = String(snap.get("followup_note") ?? "").trim();
                    patch.followup_note = [existing, `${input.today}: ${input.note}`].filter(Boolean).join("\n").slice(-4000);
                }
                tx.update(ref, patch);
                const name = String(snap.get("full_name") ?? "a client");
                return { ok: true, result: { clientId: ref.id }, alert: `Claude updated ${name}'s follow-up${input.nextFollowUpDate ? ` (next: ${input.nextFollowUpDate})` : ""}${input.note ? `, note: "${input.note}"` : ""}.` };
            });
        },
        async invoice(uid, input, requestId) {
            try {
                const [{ createInvoice }, { parseInvoiceDraft, invoiceTotals }] = await Promise.all([Promise.resolve().then(() => __importStar(require("./invoices"))), Promise.resolve().then(() => __importStar(require("./invoice-model")))]);
                const draft = parseInvoiceDraft(input.draft);
                const source = input.source;
                const saved = await createInvoice(db, uid, draft, source, requestId, true);
                const total = invoiceTotals({ ...draft, payments: [] }).totalCents;
                return {
                    ok: true, result: { invoiceId: saved.id, number: saved.number, total: total / 100 },
                    alert: `Claude created invoice ${saved.number} for ${draft.billTo.name}, ${money(total)}. Not sent; reminders paused. ${admin(`/admin/invoices?invoice=${encodeURIComponent(saved.id)}`)}`,
                };
            }
            catch (error) {
                return coded(error);
            }
        },
        async service(uid, input) {
            const { saveConnectorService } = await Promise.resolve().then(() => __importStar(require("./appointments")));
            const saved = await saveConnectorService(db, uid, input.change, String(input.revision ?? ""));
            if (!saved.ok)
                return saved;
            const { service } = saved;
            return {
                ok: true, result: { serviceId: service.id, name: service.name, added: saved.added },
                alert: `Claude ${saved.added ? "added" : "changed"} the service ${service.name} in Settings > Services. ${admin("/admin/appointments")} (Settings tab)`,
            };
        },
        async open_times(_uid, input) {
            const { connectorOpenTimes } = await Promise.resolve().then(() => __importStar(require("./appointments")));
            const found = await connectorOpenTimes(db, String(input.from), Number(input.days), Number(input.durationMinutes));
            if (!found.ok)
                return { ok: false, code: found.code };
            return { ok: true, result: { slots: found.slots } };
        },
    };
}
