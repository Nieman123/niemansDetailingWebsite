"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.QUEUE_LIMIT_MS = void 0;
exports.saveQueuedAppointment = saveQueuedAppointment;
const mcp_oauth_1 = require("./mcp-oauth");
const mcp_store_1 = require("./mcp-store");
// A draft queued longer ago than this isn't saved: Claude has already told the owner it's still pending.
exports.QUEUE_LIMIT_MS = 5 * 60 * 1000;
const when = (ms) => new Date(ms).toLocaleString("en-US", {
    timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});
async function saveQueuedAppointment(deps, draftId) {
    const ref = deps.authDb.collection(mcp_store_1.DRAFTS).doc(draftId);
    // Claim it once, so a repeated trigger can't run it twice (saving is idempotent anyway).
    const draft = await deps.authDb.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const value = snap.data();
        if (!value || value.state !== "queued" || value.savingAt)
            return null;
        tx.update(ref, { savingAt: deps.now() });
        return value;
    });
    if (!draft)
        return null;
    const finish = async (patch) => { await ref.update({ ...patch, finishedAt: deps.now() }); return patch; };
    const now = deps.now();
    if (!deps.appointmentsOn)
        return finish({ state: "failed", error: "appointments_off" });
    if (!draft.queuedAt || now - draft.queuedAt > exports.QUEUE_LIMIT_MS)
        return finish({ state: "failed", error: "expired" });
    const grant = (await deps.authDb.collection("mcpGrants").doc(draft.grantId).get()).data();
    const owner = await deps.businessDb.collection("adminUsers").doc(draft.uid).get();
    if (!grant || grant.revokedAt || grant.expiresAt <= now || grant.uid !== draft.uid || !(0, mcp_oauth_1.hasScope)(grant, mcp_oauth_1.CREATE_SCOPE) ||
        !owner.exists || owner.get("role") === "editor") {
        return finish({ state: "failed", error: "not_allowed" });
    }
    const saved = await deps.create(draft.uid, draft.input, `claude-${draftId.slice(0, 48)}`);
    if (!saved.ok || !saved.id)
        return finish({ state: "failed", error: saved.ok ? "server_error" : saved.code });
    const { appointment } = saved;
    await deps.notify([
        `Claude added an appointment: ${appointment.name}, ${when(appointment.start)}, ${appointment.service}.`,
        appointment.status === "confirmed" ? "Confirmed and on your calendar." : "Saved as a draft: send the deposit link to hold the time.",
        `${deps.origin}/admin/appointments?appointment=${encodeURIComponent(saved.id)}`,
    ].join(" ")).catch(() => undefined);
    return finish({ state: "saved", result: { appointmentId: saved.id, status: appointment.status } });
}
