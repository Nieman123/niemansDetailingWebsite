// Where the Claude connector keeps its sign-in state: pending consent requests, one-time authorization codes,
// grants (one per connection the owner approved), token hashes, rate-limit counters and the audit log.
//
// It lives in its own Firestore database, "mcp-auth", so the connector's service account can be given write access
// there and only read access to the business data in the default database (see docs/claude-connector.md).
// Tokens are never stored: only their SHA-256 hashes, so a copy of this database can't be used to sign in.
import { createHash, randomBytes } from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";

export const AUTH_DATABASE = "mcp-auth";

export type PendingRequest = {
  clientId: string; clientHost: string; redirectUri: string; state: string | null;
  codeChallenge: string; scope: string; resource: string;
  createdAt: number; expiresAt: number;
};
export type CodeRecord = {
  request: PendingRequest; uid: string; email: string;
  createdAt: number; expiresAt: number; usedAt?: number | null; grantId?: string | null;
};
export type Grant = {
  uid: string; email: string; clientId: string; clientHost: string; scope: string; resource: string;
  createdAt: number; expiresAt: number; lastUsedAt: number;
  revokedAt?: number | null; revokeReason?: string | null;
};
export type TokenRecord = {
  kind: "access" | "refresh"; grantId: string; createdAt: number; expiresAt: number;
  usedAt?: number | null;
};
// Work the connector hands to the site. A change Claude previewed for the owner starts "previewed": Claude gets a
// one-time confirmation code, and only its hash is the document ID. Confirming makes it "queued". A lookup that
// needs the site's own access (open times, which read the owner's Google Calendar) starts "queued". The
// mcpSiteRequest function, running as the site rather than the connector, does it and writes back the result.
// The connector itself can't write business data.
export type RequestKind = "appointment" | "deposit_link" | "expense" | "trip" | "client_followup" | "invoice" | "service" | "open_times";
export type DraftState = "previewed" | "queued" | "saved" | "failed";
export type AppointmentDraft = {
  kind: RequestKind;
  grantId: string; uid: string; input: Record<string, unknown>;
  createdAt: number; expiresAt: number; state: DraftState;
  queuedAt?: number | null; finishedAt?: number | null;
  result?: Record<string, unknown> | null; error?: string | null;
};
export type QueueResult = { status: "missing" | "expired" | "wrong_connection" } | { status: "queued" | "already"; draft: AppointmentDraft };
export type AuditEntry = { at: number; event: string; ok: boolean; detail?: Record<string, unknown> };

export type Taken<T> = { status: "ok"; value: T } | { status: "used"; value: T; usedAt: number } | { status: "missing" };

export interface AuthStore {
  putRequest(id: string, value: PendingRequest): Promise<void>;
  getRequest(id: string): Promise<PendingRequest | null>;
  // Reads and deletes in one step, so a consent request can only be answered once.
  takeRequest(id: string): Promise<PendingRequest | null>;
  putCode(hash: string, value: CodeRecord): Promise<void>;
  // Marks the code used and returns it. A second take reports "used", so a replayed code can be caught.
  takeCode(hash: string, now: number): Promise<Taken<CodeRecord>>;
  setCodeGrant(hash: string, grantId: string): Promise<void>;
  putGrant(id: string, value: Grant): Promise<void>;
  getGrant(id: string): Promise<Grant | null>;
  updateGrant(id: string, patch: Partial<Grant>): Promise<void>;
  putToken(hash: string, value: TokenRecord): Promise<void>;
  getToken(hash: string): Promise<TokenRecord | null>;
  takeToken(hash: string, now: number): Promise<Taken<TokenRecord>>;
  audit(entry: AuditEntry): Promise<void>;
  putDraft(hash: string, value: AppointmentDraft): Promise<void>;
  getDraft(hash: string): Promise<AppointmentDraft | null>;
  // Moves a previewed draft to "queued" once. Only the connection that previewed it can confirm it.
  queueDraft(hash: string, grantId: string, now: number): Promise<QueueResult>;
  // Counts a hit against a fixed window and says whether it's still under the limit.
  hit(key: string, limit: number, windowMs: number, now: number): Promise<boolean>;
}

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export const randomToken = (prefix: string, bytes = 32) => `${prefix}${randomBytes(bytes).toString("base64url")}`;

// How long each record type is kept after it stops mattering. Firestore TTL policies on expireAt delete them.
const AUDIT_KEEP_MS = 400 * 24 * 60 * 60 * 1000;
const ttl = (expiresAt: number) => new Date(expiresAt + 24 * 60 * 60 * 1000);

export function firestoreAuthStore(db: Firestore): AuthStore {
  const requests = db.collection("mcpAuthRequests");
  const codes = db.collection("mcpCodes");
  const grants = db.collection("mcpGrants");
  const tokens = db.collection("mcpTokens");
  const drafts = db.collection(DRAFTS);
  const take = async <T extends { usedAt?: number | null }>(ref: FirebaseFirestore.DocumentReference, now: number): Promise<Taken<T>> =>
    db.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists) return { status: "missing" } as const;
      const value = snap.data() as T;
      if (value.usedAt) return { status: "used", value, usedAt: value.usedAt } as const;
      tx.update(ref, { usedAt: now });
      return { status: "ok", value: { ...value, usedAt: now } } as const;
    });
  return {
    async putRequest(id, value) { await requests.doc(id).create({ ...value, expireAt: ttl(value.expiresAt) }); },
    async getRequest(id) {
      const data = (await requests.doc(id).get()).data();
      return data ? strip<PendingRequest>(data) : null;
    },
    async takeRequest(id) {
      return db.runTransaction(async tx => {
        const ref = requests.doc(id);
        const snap = await tx.get(ref);
        if (!snap.exists) return null;
        tx.delete(ref);
        return strip<PendingRequest>(snap.data()!);
      });
    },
    async putCode(hash, value) { await codes.doc(hash).create({ ...value, expireAt: ttl(value.expiresAt) }); },
    takeCode: (hash, now) => take<CodeRecord>(codes.doc(hash), now).then(result => result.status === "missing" ? result : { ...result, value: strip<CodeRecord>(result.value) }),
    async setCodeGrant(hash, grantId) { await codes.doc(hash).update({ grantId }); },
    async putGrant(id, value) { await grants.doc(id).create({ ...value, expireAt: ttl(value.expiresAt) }); },
    async getGrant(id) {
      const data = (await grants.doc(id).get()).data();
      return data ? strip<Grant>(data) : null;
    },
    async updateGrant(id, patch) { await grants.doc(id).update(patch); },
    async putToken(hash, value) { await tokens.doc(hash).create({ ...value, expireAt: ttl(value.expiresAt) }); },
    async getToken(hash) {
      const data = (await tokens.doc(hash).get()).data();
      return data ? strip<TokenRecord>(data) : null;
    },
    takeToken: (hash, now) => take<TokenRecord>(tokens.doc(hash), now).then(result => result.status === "missing" ? result : { ...result, value: strip<TokenRecord>(result.value) }),
    async putDraft(hash, value) { await drafts.doc(hash).create({ ...value, expireAt: ttl(value.expiresAt + DRAFT_KEEP_MS) }); },
    async getDraft(hash) {
      const data = (await drafts.doc(hash).get()).data();
      return data ? strip<AppointmentDraft>(data) : null;
    },
    queueDraft: (hash, grantId, now) => db.runTransaction(async tx => {
      const ref = drafts.doc(hash);
      const snap = await tx.get(ref);
      if (!snap.exists) return { status: "missing" } as const;
      const draft = strip<AppointmentDraft>(snap.data()!);
      return queueStep(draft, grantId, now, () => tx.update(ref, { state: "queued", queuedAt: now }));
    }),
    async audit(entry) { await db.collection("mcpAudit").add({ ...entry, expireAt: new Date(entry.at + AUDIT_KEEP_MS) }); },
    async hit(key, limit, windowMs, now) {
      const window = Math.floor(now / windowMs);
      const ref = db.collection("mcpRateLimits").doc(sha256(`${key}:${windowMs}:${window}`).slice(0, 40));
      return db.runTransaction(async tx => {
        const count = ((await tx.get(ref)).get("count") as number | undefined) ?? 0;
        if (count >= limit) return false;
        tx.set(ref, { count: count + 1, expireAt: new Date((window + 1) * windowMs + windowMs) });
        return true;
      });
    },
  };
}

export const DRAFTS = "mcpSiteRequests";
// Drafts are kept a week past their expiry so the result can still be looked up, then TTL deletes them.
const DRAFT_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

function queueStep(draft: AppointmentDraft, grantId: string, now: number, queue: () => void): QueueResult {
  if (draft.grantId !== grantId) return { status: "wrong_connection" };
  if (draft.state !== "previewed") return { status: "already", draft };
  if (draft.expiresAt <= now) return { status: "expired" };
  queue();
  return { status: "queued", draft: { ...draft, state: "queued", queuedAt: now } };
}

function strip<T>(data: FirebaseFirestore.DocumentData): T {
  const { expireAt: _expireAt, ...rest } = data;
  return rest as T;
}

// The same store in memory, for tests.
export function memoryAuthStore() {
  const maps = { requests: new Map<string, PendingRequest>(), codes: new Map<string, CodeRecord>(), grants: new Map<string, Grant>(), tokens: new Map<string, TokenRecord>(), drafts: new Map<string, AppointmentDraft>(), rate: new Map<string, number>() };
  const auditLog: AuditEntry[] = [];
  const copy = <T>(value: T): T => structuredClone(value);
  const take = <T extends { usedAt?: number | null }>(map: Map<string, T>, key: string, now: number): Taken<T> => {
    const value = map.get(key);
    if (!value) return { status: "missing" };
    if (value.usedAt) return { status: "used", value: copy(value), usedAt: value.usedAt };
    value.usedAt = now;
    return { status: "ok", value: copy(value) };
  };
  const create = <T>(map: Map<string, T>, key: string, value: T) => {
    if (map.has(key)) throw new Error("already_exists");
    map.set(key, copy(value));
  };
  const store: AuthStore & { maps: typeof maps; auditLog: AuditEntry[] } = {
    maps, auditLog,
    async putRequest(id, value) { create(maps.requests, id, value); },
    async getRequest(id) { const value = maps.requests.get(id); return value ? copy(value) : null; },
    async takeRequest(id) { const value = maps.requests.get(id); maps.requests.delete(id); return value ? copy(value) : null; },
    async putCode(hash, value) { create(maps.codes, hash, value); },
    async takeCode(hash, now) { return take(maps.codes, hash, now); },
    async setCodeGrant(hash, grantId) { maps.codes.get(hash)!.grantId = grantId; },
    async putGrant(id, value) { create(maps.grants, id, value); },
    async getGrant(id) { const value = maps.grants.get(id); return value ? copy(value) : null; },
    async updateGrant(id, patch) { Object.assign(maps.grants.get(id)!, copy(patch)); },
    async putToken(hash, value) { create(maps.tokens, hash, value); },
    async getToken(hash) { const value = maps.tokens.get(hash); return value ? copy(value) : null; },
    async takeToken(hash, now) { return take(maps.tokens, hash, now); },
    async putDraft(hash, value) { create(maps.drafts, hash, value); },
    async getDraft(hash) { const value = maps.drafts.get(hash); return value ? copy(value) : null; },
    async queueDraft(hash, grantId, now) {
      const draft = maps.drafts.get(hash);
      if (!draft) return { status: "missing" };
      return copy(queueStep(copy(draft), grantId, now, () => Object.assign(draft, { state: "queued", queuedAt: now })));
    },
    async audit(entry) { auditLog.push(copy(entry)); },
    async hit(key, limit, windowMs, now) {
      const bucket = `${key}:${windowMs}:${Math.floor(now / windowMs)}`;
      const count = maps.rate.get(bucket) ?? 0;
      if (count >= limit) return false;
      maps.rate.set(bucket, count + 1);
      return true;
    },
  };
  return store;
}
