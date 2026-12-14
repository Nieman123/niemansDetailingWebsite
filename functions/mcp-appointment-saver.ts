// Saves an appointment the owner confirmed in Claude. It runs in the mcpSaveAppointment function, as the site's
// own service account, when the connector marks a draft "queued" in the mcp-auth database. The connector itself
// can only read business data, so this is the one place a Claude request turns into a write, and it can only
// create an appointment.
//
// Before saving it checks again that the draft was queued moments ago, that the connection is still active and
// still has the "add appointments" permission, and that the owner is still a full admin. Then it saves through the
// admin form's own code (createConnectorAppointment), which never books over another job or a busy calendar time.
// The result goes back on the draft for Claude, and the owner gets a Telegram message for every appointment added.
import type { Firestore } from "firebase-admin/firestore";
import { CREATE_SCOPE, hasScope } from "./mcp-oauth";
import { DRAFTS, type AppointmentDraft, type Grant } from "./mcp-store";
import type { ConnectorAppointmentResult } from "./appointments";

// A draft queued longer ago than this isn't saved: Claude has already told the owner it's still pending.
export const QUEUE_LIMIT_MS = 5 * 60 * 1000;

export type SaverDeps = {
  businessDb: Firestore;
  authDb: Firestore;
  origin: string;
  now: () => number;
  appointmentsOn: boolean;
  create: (uid: string, input: Record<string, unknown>, requestId: string) => Promise<ConnectorAppointmentResult & { id?: string }>;
  notify: (text: string) => Promise<void>;
};

const when = (ms: number) => new Date(ms).toLocaleString("en-US", {
  timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

export async function saveQueuedAppointment(deps: SaverDeps, draftId: string) {
  const ref = deps.authDb.collection(DRAFTS).doc(draftId);
  // Claim it once, so a repeated trigger can't run it twice (saving is idempotent anyway).
  const draft = await deps.authDb.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const value = snap.data() as (AppointmentDraft & { savingAt?: number }) | undefined;
    if (!value || value.state !== "queued" || value.savingAt) return null;
    tx.update(ref, { savingAt: deps.now() });
    return value;
  });
  if (!draft) return null;
  const finish = async (patch: Partial<AppointmentDraft>) => { await ref.update({ ...patch, finishedAt: deps.now() }); return patch; };
  const now = deps.now();
  if (!deps.appointmentsOn) return finish({ state: "failed", error: "appointments_off" });
  if (!draft.queuedAt || now - draft.queuedAt > QUEUE_LIMIT_MS) return finish({ state: "failed", error: "expired" });

  const grant = (await deps.authDb.collection("mcpGrants").doc(draft.grantId).get()).data() as Grant | undefined;
  const owner = await deps.businessDb.collection("adminUsers").doc(draft.uid).get();
  if (!grant || grant.revokedAt || grant.expiresAt <= now || grant.uid !== draft.uid || !hasScope(grant, CREATE_SCOPE) ||
      !owner.exists || owner.get("role") === "editor") {
    return finish({ state: "failed", error: "not_allowed" });
  }

  const saved = await deps.create(draft.uid, draft.input, `claude-${draftId.slice(0, 48)}`);
  if (!saved.ok || !saved.id) return finish({ state: "failed", error: saved.ok ? "server_error" : saved.code });
  const { appointment } = saved;
  await deps.notify([
    `Claude added an appointment: ${appointment.name}, ${when(appointment.start)}, ${appointment.service}.`,
    appointment.status === "confirmed" ? "Confirmed and on your calendar." : "Saved as a draft: send the deposit link to hold the time.",
    `${deps.origin}/admin/appointments?appointment=${encodeURIComponent(saved.id)}`,
  ].join(" ")).catch(() => undefined);
  return finish({ state: "saved", result: { appointmentId: saved.id, status: appointment.status } });
}
