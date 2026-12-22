// Does the work the Claude connector hands to the site. It runs in the mcpSiteRequest function, as the site's own
// service account, when the connector marks a request "queued" in the mcp-auth database. The connector itself can
// only read business data (and can't reach the owner's Google Calendar), so this is the one place a Claude
// request turns into a write, and it can only do the few things below.
//
// Before anything it checks again that the request was queued moments ago, that the connection is still active
// and still has the permission for that kind of request, and that the owner is still a full admin. Each change
// goes through the same code the admin app uses. The result goes back on the request for Claude, and the owner
// gets a Telegram message for every change.
import type { Firestore } from "firebase-admin/firestore";
import { logger } from "firebase-functions";
import { SCOPE, hasScope } from "./mcp-oauth";
import { ExpenseError } from "./expense-model";
import { InvoiceError } from "./invoice-model";
import { DRAFTS, type AppointmentDraft, type Grant, type RequestKind } from "./mcp-store";

// A request queued longer ago than this isn't run: Claude has already told the owner it's still pending.
export const QUEUE_LIMIT_MS = 5 * 60 * 1000;

// The permission each kind of request needs.
export const KIND_SCOPES: Record<RequestKind, string> = {
  appointment: "appointments.write", deposit_link: "appointments.write",
  expense: "expenses.write", trip: "expenses.write",
  client_followup: "clients.write", invoice: "invoices.write", service: "services.write",
  open_times: SCOPE,
};

type Outcome = { ok: true; result: Record<string, unknown>; alert?: string } | { ok: false; code: string };
export type SiteActions = { [kind in RequestKind]: (uid: string, input: Record<string, unknown>, requestId: string) => Promise<Outcome> };

export type SiteDeps = {
  authDb: Firestore;
  isOwner: (uid: string) => Promise<boolean>;
  now: () => number;
  appointmentsOn: boolean;
  actions: SiteActions;
  notify: (text: string) => Promise<void>;
};

export async function runSiteRequest(deps: SiteDeps, requestId: string) {
  const ref = deps.authDb.collection(DRAFTS).doc(requestId);
  // Claim it once, so a repeated trigger can't run it twice (each action is idempotent by requestId anyway).
  const request = await deps.authDb.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const value = snap.data() as (AppointmentDraft & { runningAt?: number }) | undefined;
    if (!value || value.state !== "queued" || value.runningAt) return null;
    tx.update(ref, { runningAt: deps.now() });
    return value;
  });
  if (!request) return null;
  const finish = async (patch: Partial<AppointmentDraft>) => { await ref.update({ ...patch, finishedAt: deps.now() }); return patch; };
  const now = deps.now();
  const action = deps.actions[request.kind];
  if (!action) return finish({ state: "failed", error: "unknown_request" });
  if (!deps.appointmentsOn && ["appointment", "deposit_link", "open_times"].includes(request.kind)) return finish({ state: "failed", error: "appointments_off" });
  if (!request.queuedAt || now - request.queuedAt > QUEUE_LIMIT_MS) return finish({ state: "failed", error: "expired" });

  const grant = (await deps.authDb.collection("mcpGrants").doc(request.grantId).get()).data() as Grant | undefined;
  if (!grant || grant.revokedAt || grant.expiresAt <= now || grant.uid !== request.uid || !hasScope(grant, KIND_SCOPES[request.kind]) ||
      !await deps.isOwner(request.uid)) {
    return finish({ state: "failed", error: "not_allowed" });
  }

  let outcome: Outcome;
  try {
    outcome = await action(request.uid, request.input, `claude-${requestId.slice(0, 48)}`);
  } catch (error) {
    // Claude hears "couldn't do that"; the details stay in the function's log.
    logger.error("Connector site request failed", { kind: request.kind, error: error instanceof Error ? error.message : String(error) });
    return finish({ state: "failed", error: "server_error" });
  }
  if (!outcome.ok) return finish({ state: "failed", error: outcome.code });
  if (outcome.alert) await deps.notify(outcome.alert).catch(() => undefined);
  return finish({ state: "saved", result: outcome.result });
}

// ---------- The site's actions, through the admin app's own code ----------

const when = (ms: number) => new Date(ms).toLocaleString("en-US", {
  timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});
const money = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// The admin app's own refusals (a bad date, no home address for mileage) go back to Claude. Anything else is a bug.
const coded = (error: unknown): Outcome => {
  if (error instanceof ExpenseError || error instanceof InvoiceError) return { ok: false, code: error.code };
  throw error;
};

export function siteActions(db: Firestore, origin: string): SiteActions {
  const admin = (path: string) => `${origin}${path}`;
  return {
    async appointment(uid, input, requestId) {
      const { createConnectorAppointment } = await import("./appointments");
      const saved = await createConnectorAppointment(db, uid, input, requestId);
      if (!saved.ok || !saved.id) return { ok: false, code: saved.ok ? "server_error" : saved.code };
      const { appointment } = saved;
      // With a deposit required, the deposit link is made right away (holding the time) and comes back to the
      // owner, in Claude and on Telegram. It's never sent to the customer. If it can't be made (too close to the
      // start, a calendar clash, payments not set up), the appointment stays a draft and the owner is told why.
      let link: { ok: true; url: string } | { ok: false; code: string } | null = null;
      if (appointment.status === "draft") {
        const { connectorDepositLink } = await import("./appointments");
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
      const { connectorDepositLink } = await import("./appointments");
      const id = String(input.appointmentId);
      const made = await connectorDepositLink(db, uid, id);
      if (!made.ok) return made;
      return {
        ok: true, result: { appointmentId: id, url: made.url },
        alert: `Claude made a deposit link and is holding the time for ${String(input.customer ?? "a draft appointment")}. It wasn't sent to the customer. ${admin(`/admin/appointments?appointment=${encodeURIComponent(id)}`)}`,
      };
    },
    async expense(uid, input, requestId) {
      try {
        const { saveExpense } = await import("./expenses");
        const saved = await saveExpense(db, uid, input, requestId, false);
        return { ok: true, result: { expenseId: saved.id, total: saved.totalCents / 100 }, alert: `Claude logged an expense: ${saved.vendor}, ${money(saved.totalCents)} on ${saved.date}.` };
      } catch (error) { return coded(error); }
    },
    async trip(_uid, input, requestId) {
      try {
        const { addErrandTrip } = await import("./expenses");
        const trip = await addErrandTrip(db, input, requestId);
        return { ok: true, result: { tripId: trip.id, miles: trip.miles }, alert: `Claude logged a trip: ${trip.destination}, ${trip.miles} miles on ${trip.date}.` };
      } catch (error) { return coded(error); }
    },
    async client_followup(uid, input) {
      const { FieldValue } = await import("firebase-admin/firestore");
      const ref = db.collection("clients").doc(String(input.clientId));
      return db.runTransaction(async tx => {
        const snap = await tx.get(ref);
        if (!snap.exists) return { ok: false, code: "record_not_found" } as Outcome;
        const patch: Record<string, unknown> = { updated_at: FieldValue.serverTimestamp(), updated_by: uid };
        if (typeof input.nextFollowUpDate === "string") patch.next_followup_date = input.nextFollowUpDate;
        if (typeof input.lastContacted === "string") patch.last_contacted_date = input.lastContacted;
        if (typeof input.note === "string" && input.note) {
          const existing = String(snap.get("followup_note") ?? "").trim();
          patch.followup_note = [existing, `${input.today}: ${input.note}`].filter(Boolean).join("\n").slice(-4000);
        }
        tx.update(ref, patch);
        const name = String(snap.get("full_name") ?? "a client");
        return { ok: true, result: { clientId: ref.id }, alert: `Claude updated ${name}'s follow-up${input.nextFollowUpDate ? ` (next: ${input.nextFollowUpDate})` : ""}${input.note ? `, note: "${input.note}"` : ""}.` } as Outcome;
      });
    },
    async invoice(uid, input, requestId) {
      try {
        const [{ createInvoice }, { parseInvoiceDraft, invoiceTotals }] = await Promise.all([import("./invoices"), import("./invoice-model")]);
        const draft = parseInvoiceDraft(input.draft as Record<string, unknown>);
        const source = input.source as Parameters<typeof createInvoice>[3];
        const saved = await createInvoice(db, uid, draft, source, requestId, true) as { id: string; number: string };
        const total = invoiceTotals({ ...draft, payments: [] }).totalCents;
        return {
          ok: true, result: { invoiceId: saved.id, number: saved.number, total: total / 100 },
          alert: `Claude created invoice ${saved.number} for ${draft.billTo.name}, ${money(total)}. Not sent; reminders paused. ${admin(`/admin/invoices?invoice=${encodeURIComponent(saved.id)}`)}`,
        };
      } catch (error) { return coded(error); }
    },
    async service(uid, input) {
      const { saveConnectorService } = await import("./appointments");
      const saved = await saveConnectorService(db, uid, input.change as Record<string, never>, String(input.revision ?? ""));
      if (!saved.ok) return saved;
      const { service } = saved;
      return {
        ok: true, result: { serviceId: service.id, name: service.name, added: saved.added },
        alert: `Claude ${saved.added ? "added" : "changed"} the service ${service.name} in Settings > Services. ${admin("/admin/appointments")} (Settings tab)`,
      };
    },
    async open_times(_uid, input) {
      const { connectorOpenTimes } = await import("./appointments");
      const found = await connectorOpenTimes(db, String(input.from), Number(input.days), Number(input.durationMinutes));
      if (!found.ok) return { ok: false, code: (found as { code: string }).code };
      return { ok: true, result: { slots: (found as { slots: number[] }).slots } };
    },
  };
}
