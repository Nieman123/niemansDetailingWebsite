"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DRAFTS = exports.randomToken = exports.sha256 = exports.AUTH_DATABASE = void 0;
exports.firestoreAuthStore = firestoreAuthStore;
exports.memoryAuthStore = memoryAuthStore;
// Where the Claude connector keeps its sign-in state: pending consent requests, one-time authorization codes,
// grants (one per connection the owner approved), token hashes, rate-limit counters and the audit log.
//
// It lives in its own Firestore database, "mcp-auth", so the connector's service account can be given write access
// there and only read access to the business data in the default database (see docs/claude-connector.md).
// Tokens are never stored: only their SHA-256 hashes, so a copy of this database can't be used to sign in.
const node_crypto_1 = require("node:crypto");
exports.AUTH_DATABASE = "mcp-auth";
const sha256 = (value) => (0, node_crypto_1.createHash)("sha256").update(value).digest("hex");
exports.sha256 = sha256;
const randomToken = (prefix, bytes = 32) => `${prefix}${(0, node_crypto_1.randomBytes)(bytes).toString("base64url")}`;
exports.randomToken = randomToken;
// How long each record type is kept after it stops mattering. Firestore TTL policies on expireAt delete them.
const AUDIT_KEEP_MS = 400 * 24 * 60 * 60 * 1000;
const ttl = (expiresAt) => new Date(expiresAt + 24 * 60 * 60 * 1000);
function firestoreAuthStore(db) {
    const requests = db.collection("mcpAuthRequests");
    const codes = db.collection("mcpCodes");
    const grants = db.collection("mcpGrants");
    const tokens = db.collection("mcpTokens");
    const drafts = db.collection(exports.DRAFTS);
    const take = async (ref, now) => db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists)
            return { status: "missing" };
        const value = snap.data();
        if (value.usedAt)
            return { status: "used", value, usedAt: value.usedAt };
        tx.update(ref, { usedAt: now });
        return { status: "ok", value: { ...value, usedAt: now } };
    });
    return {
        async putRequest(id, value) { await requests.doc(id).create({ ...value, expireAt: ttl(value.expiresAt) }); },
        async getRequest(id) {
            const data = (await requests.doc(id).get()).data();
            return data ? strip(data) : null;
        },
        async takeRequest(id) {
            return db.runTransaction(async (tx) => {
                const ref = requests.doc(id);
                const snap = await tx.get(ref);
                if (!snap.exists)
                    return null;
                tx.delete(ref);
                return strip(snap.data());
            });
        },
        async putCode(hash, value) { await codes.doc(hash).create({ ...value, expireAt: ttl(value.expiresAt) }); },
        takeCode: (hash, now) => take(codes.doc(hash), now).then(result => result.status === "missing" ? result : { ...result, value: strip(result.value) }),
        async setCodeGrant(hash, grantId) { await codes.doc(hash).update({ grantId }); },
        async putGrant(id, value) { await grants.doc(id).create({ ...value, expireAt: ttl(value.expiresAt) }); },
        async getGrant(id) {
            const data = (await grants.doc(id).get()).data();
            return data ? strip(data) : null;
        },
        async updateGrant(id, patch) { await grants.doc(id).update(patch); },
        async putToken(hash, value) { await tokens.doc(hash).create({ ...value, expireAt: ttl(value.expiresAt) }); },
        async getToken(hash) {
            const data = (await tokens.doc(hash).get()).data();
            return data ? strip(data) : null;
        },
        takeToken: (hash, now) => take(tokens.doc(hash), now).then(result => result.status === "missing" ? result : { ...result, value: strip(result.value) }),
        async putDraft(hash, value) { await drafts.doc(hash).create({ ...value, expireAt: ttl(value.expiresAt + DRAFT_KEEP_MS) }); },
        async getDraft(hash) {
            const data = (await drafts.doc(hash).get()).data();
            return data ? strip(data) : null;
        },
        queueDraft: (hash, grantId, now) => db.runTransaction(async (tx) => {
            const ref = drafts.doc(hash);
            const snap = await tx.get(ref);
            if (!snap.exists)
                return { status: "missing" };
            const draft = strip(snap.data());
            return queueStep(draft, grantId, now, () => tx.update(ref, { state: "queued", queuedAt: now }));
        }),
        async audit(entry) { await db.collection("mcpAudit").add({ ...entry, expireAt: new Date(entry.at + AUDIT_KEEP_MS) }); },
        async hit(key, limit, windowMs, now) {
            const window = Math.floor(now / windowMs);
            const ref = db.collection("mcpRateLimits").doc((0, exports.sha256)(`${key}:${windowMs}:${window}`).slice(0, 40));
            return db.runTransaction(async (tx) => {
                const count = (await tx.get(ref)).get("count") ?? 0;
                if (count >= limit)
                    return false;
                tx.set(ref, { count: count + 1, expireAt: new Date((window + 1) * windowMs + windowMs) });
                return true;
            });
        },
    };
}
exports.DRAFTS = "mcpAppointmentDrafts";
// Drafts are kept a week past their expiry so the result can still be looked up, then TTL deletes them.
const DRAFT_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
function queueStep(draft, grantId, now, queue) {
    if (draft.grantId !== grantId)
        return { status: "wrong_connection" };
    if (draft.state !== "previewed")
        return { status: "already", draft };
    if (draft.expiresAt <= now)
        return { status: "expired" };
    queue();
    return { status: "queued", draft: { ...draft, state: "queued", queuedAt: now } };
}
function strip(data) {
    const { expireAt: _expireAt, ...rest } = data;
    return rest;
}
// The same store in memory, for tests.
function memoryAuthStore() {
    const maps = { requests: new Map(), codes: new Map(), grants: new Map(), tokens: new Map(), drafts: new Map(), rate: new Map() };
    const auditLog = [];
    const copy = (value) => structuredClone(value);
    const take = (map, key, now) => {
        const value = map.get(key);
        if (!value)
            return { status: "missing" };
        if (value.usedAt)
            return { status: "used", value: copy(value), usedAt: value.usedAt };
        value.usedAt = now;
        return { status: "ok", value: copy(value) };
    };
    const create = (map, key, value) => {
        if (map.has(key))
            throw new Error("already_exists");
        map.set(key, copy(value));
    };
    const store = {
        maps, auditLog,
        async putRequest(id, value) { create(maps.requests, id, value); },
        async getRequest(id) { const value = maps.requests.get(id); return value ? copy(value) : null; },
        async takeRequest(id) { const value = maps.requests.get(id); maps.requests.delete(id); return value ? copy(value) : null; },
        async putCode(hash, value) { create(maps.codes, hash, value); },
        async takeCode(hash, now) { return take(maps.codes, hash, now); },
        async setCodeGrant(hash, grantId) { maps.codes.get(hash).grantId = grantId; },
        async putGrant(id, value) { create(maps.grants, id, value); },
        async getGrant(id) { const value = maps.grants.get(id); return value ? copy(value) : null; },
        async updateGrant(id, patch) { Object.assign(maps.grants.get(id), copy(patch)); },
        async putToken(hash, value) { create(maps.tokens, hash, value); },
        async getToken(hash) { const value = maps.tokens.get(hash); return value ? copy(value) : null; },
        async takeToken(hash, now) { return take(maps.tokens, hash, now); },
        async putDraft(hash, value) { create(maps.drafts, hash, value); },
        async getDraft(hash) { const value = maps.drafts.get(hash); return value ? copy(value) : null; },
        async queueDraft(hash, grantId, now) {
            const draft = maps.drafts.get(hash);
            if (!draft)
                return { status: "missing" };
            return copy(queueStep(copy(draft), grantId, now, () => Object.assign(draft, { state: "queued", queuedAt: now })));
        },
        async audit(entry) { auditLog.push(copy(entry)); },
        async hit(key, limit, windowMs, now) {
            const bucket = `${key}:${windowMs}:${Math.floor(now / windowMs)}`;
            const count = maps.rate.get(bucket) ?? 0;
            if (count >= limit)
                return false;
            maps.rate.set(bucket, count + 1);
            return true;
        },
    };
    return store;
}
