"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.hasScope = exports.grantedWrites = exports.connectionScope = exports.resourceMetadataUrl = exports.resourceUrl = exports.HOSTED_REDIRECTS = exports.CLIENT_HOSTS = exports.REUSE_LEEWAY_MS = exports.FRESH_SIGN_IN_MS = exports.REQUEST_TTL_MS = exports.CODE_TTL_MS = exports.REFRESH_IDLE_MS = exports.ACCESS_TTL_MS = exports.WRITE_SCOPES = exports.SCOPE = void 0;
exports.parseConnectorConfig = parseConnectorConfig;
exports.protectedResourceMetadata = protectedResourceMetadata;
exports.authorizationServerMetadata = authorizationServerMetadata;
exports.bearerChallenge = bearerChallenge;
exports.claudeClientUrl = claudeClientUrl;
exports.redirectAllowed = redirectAllowed;
exports.sameResource = sameResource;
exports.errorPage = errorPage;
exports.createOAuth = createOAuth;
// OAuth 2.1 for the Claude connector. The site is its own authorization server, so no outside identity provider
// can hand out access to the business data. How a connection is made:
//
//   1. Claude opens /mcp/oauth/authorize with PKCE (S256 only). Claude identifies itself with a Client ID Metadata
//      Document: its client_id is an https URL on claude.ai or claude.com, which is fetched and checked here.
//      Only Claude's own callback URLs are accepted as redirect targets.
//   2. The owner lands on /admin/connect-claude, signs in with Google, and taps Allow. The server checks the
//      Firebase ID token (revocation included), that the sign-in is Google and recent, that the email is in
//      MCP_CONNECTOR_CONFIG.ownerEmails, and that the account is a full admin in adminUsers.
//   3. A one-time code (60 seconds) goes back to Claude, which trades it at /mcp/oauth/token with its PKCE verifier.
//   4. Claude gets a 15-minute access token and a refresh token. Refresh tokens rotate on every use; replaying an old
//      one revokes the whole connection. Every connection ends after sessionDays (30 by default) and the owner
//      signs in again.
//
// Tokens are random strings, stored only as SHA-256 hashes, and every request re-checks that the connection is
// still active and the owner is still an admin, so removing an admin or revoking a connection takes effect at once.
const node_crypto_1 = require("node:crypto");
const mcp_store_1 = require("./mcp-store");
exports.SCOPE = "business.read";
// Each kind of change is its own permission, shown on the Connect page. A connection approved before one existed
// has to be approved again (Claude asks when a tool answers 403 insufficient_scope), so every change rests on the
// owner's own consent. Each can also be turned off in MCP_CONNECTOR_CONFIG.
exports.WRITE_SCOPES = {
    "appointments.write": { setting: "allowAppointments", label: "Add appointments and make deposit links" },
    "expenses.write": { setting: "allowExpenses", label: "Log expenses and mileage" },
    "clients.write": { setting: "allowClientUpdates", label: "Set client follow-up dates and notes" },
    "invoices.write": { setting: "allowInvoices", label: "Create invoices (not sent)" },
    "services.write": { setting: "allowServices", label: "Edit and add services in Settings" },
};
const WRITE_SCOPE_NAMES = Object.keys(exports.WRITE_SCOPES);
const ACCEPTED_SCOPES = new Set([exports.SCOPE, ...WRITE_SCOPE_NAMES, "offline_access"]);
exports.ACCESS_TTL_MS = 15 * 60 * 1000;
exports.REFRESH_IDLE_MS = 14 * 24 * 60 * 60 * 1000;
exports.CODE_TTL_MS = 60 * 1000;
exports.REQUEST_TTL_MS = 10 * 60 * 1000;
exports.FRESH_SIGN_IN_MS = 10 * 60 * 1000;
// A refresh token used twice within this window is treated as a client retry, not theft: refused, but the
// connection stays up. Past it, the whole connection is revoked.
exports.REUSE_LEEWAY_MS = 30 * 1000;
const LAST_USED_EVERY_MS = 5 * 60 * 1000;
// Claude's client IDs are metadata documents on these hosts. Anything else is refused before the owner sees a page.
exports.CLIENT_HOSTS = new Set(["claude.ai", "claude.com"]);
// Claude's hosted apps (web, desktop, mobile) all return to one of these.
exports.HOSTED_REDIRECTS = new Set(["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
// MCP_CONNECTOR_CONFIG in Secret Manager. No secret, or no owner email, means the connector is off.
function parseConnectorConfig(raw) {
    if (!raw || typeof raw !== "object")
        return null;
    const value = raw;
    const emails = Array.isArray(value.ownerEmails) ? value.ownerEmails : [];
    const ownerEmails = [...new Set(emails.map(email => typeof email === "string" ? email.trim().toLowerCase() : "").filter(email => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))];
    if (!ownerEmails.length || value.enabled === false)
        return null;
    const days = Number(value.sessionDays);
    return {
        ownerEmails, shareContactDetails: value.shareContactDetails === true, allowClaudeCode: value.allowClaudeCode === true,
        sessionDays: Number.isInteger(days) && days >= 1 && days <= 90 ? days : 30,
        writeScopes: WRITE_SCOPE_NAMES.filter(scope => value[exports.WRITE_SCOPES[scope].setting] !== false),
    };
}
const resourceUrl = (origin) => `${origin}/mcp`;
exports.resourceUrl = resourceUrl;
const resourceMetadataUrl = (origin) => `${origin}/.well-known/oauth-protected-resource/mcp`;
exports.resourceMetadataUrl = resourceMetadataUrl;
function protectedResourceMetadata(origin) {
    return {
        resource: (0, exports.resourceUrl)(origin),
        authorization_servers: [origin],
        scopes_supported: [exports.SCOPE, ...WRITE_SCOPE_NAMES],
        bearer_methods_supported: ["header"],
        resource_name: "Nieman's Detailing business data",
    };
}
function authorizationServerMetadata(origin) {
    return {
        issuer: origin,
        authorization_endpoint: `${origin}/mcp/oauth/authorize`,
        token_endpoint: `${origin}/mcp/oauth/token`,
        revocation_endpoint: `${origin}/mcp/oauth/revoke`,
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: [exports.SCOPE, ...WRITE_SCOPE_NAMES],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
    };
}
// The scopes a new connection asks for: reading, plus each kind of change the owner has turned on.
const connectionScope = (config) => [exports.SCOPE, ...(config?.writeScopes ?? [])].join(" ");
exports.connectionScope = connectionScope;
const grantedWrites = (grant) => WRITE_SCOPE_NAMES.filter(scope => (0, exports.hasScope)(grant, scope));
exports.grantedWrites = grantedWrites;
const hasScope = (grant, scope) => grant.scope.split(" ").includes(scope);
exports.hasScope = hasScope;
function bearerChallenge(origin, error, scope = exports.SCOPE) {
    return `Bearer ${error ? `error="${error}", ` : ""}resource_metadata="${(0, exports.resourceMetadataUrl)(origin)}", scope="${scope}"`;
}
const str = (value) => typeof value === "string" ? value : "";
// The client_id must be an https URL on Claude's own domain, with no port, credentials or fragment.
function claudeClientUrl(clientId) {
    if (!clientId || clientId.length > 300)
        return null;
    let url;
    try {
        url = new URL(clientId);
    }
    catch {
        return null;
    }
    if (url.protocol !== "https:" || !exports.CLIENT_HOSTS.has(url.hostname) || url.port || url.username || url.password || url.hash || url.pathname === "/")
        return null;
    return url;
}
// Exact match for Claude's hosted callbacks. Loopback redirects (Claude Code) match ignoring the port, per RFC 8252.
function redirectAllowed(redirectUri, registered, allowLoopback) {
    if (!Array.isArray(registered) || !redirectUri || redirectUri.length > 500)
        return false;
    const listed = registered.filter((entry) => typeof entry === "string");
    if (exports.HOSTED_REDIRECTS.has(redirectUri))
        return listed.includes(redirectUri);
    if (!allowLoopback)
        return false;
    let url;
    try {
        url = new URL(redirectUri);
    }
    catch {
        return false;
    }
    if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname) || url.username || url.password || url.hash)
        return false;
    return listed.some(entry => {
        try {
            const known = new URL(entry);
            return known.protocol === "http:" && known.hostname === url.hostname && known.pathname === url.pathname && known.search === url.search;
        }
        catch {
            return false;
        }
    });
}
// RFC 8707: the resource must be this server. Scheme and host compare without case.
function sameResource(value, origin) {
    try {
        const given = new URL(value);
        const ours = new URL((0, exports.resourceUrl)(origin));
        return !given.hash && given.protocol === ours.protocol && given.host.toLowerCase() === ours.host.toLowerCase() && given.pathname.replace(/\/$/, "") === ours.pathname;
    }
    catch {
        return false;
    }
}
const pkceChallenge = (verifier) => (0, node_crypto_1.createHash)("sha256").update(verifier).digest("base64url");
const safeEqual = (a, b) => a.length === b.length && (0, node_crypto_1.timingSafeEqual)(Buffer.from(a), Buffer.from(b));
function escapeHtml(value) {
    return value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char]);
}
function errorPage(title, message, status = 400) {
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>`
        + `<style>body{font:16px/1.5 system-ui,sans-serif;background:#0a0912;color:#f4f2fa;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;box-sizing:border-box}main{max-width:440px}h1{font-size:22px}</style></head>`
        + `<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></main></body></html>`;
    return { status, html };
}
function redirectWith(base, params) {
    const url = new URL(base);
    for (const [key, value] of Object.entries(params))
        if (value !== null)
            url.searchParams.set(key, value);
    return url.toString();
}
const tokenError = (error, description, status = 400) => ({ status, json: { error, ...(description ? { error_description: description } : {}) }, headers: { "Cache-Control": "no-store", Pragma: "no-cache" } });
function createOAuth(deps) {
    const { store, origin } = deps;
    const audit = (event, ok, detail) => store.audit({ at: deps.now(), event, ok, ...(detail ? { detail } : {}) }).catch(() => undefined);
    const notify = (text) => deps.notify(text).catch(() => undefined);
    async function ownerAllowed(uid, email, config) {
        if (!config.ownerEmails.includes(email))
            return false;
        const status = await deps.ownerStatus(uid).catch(() => ({ admin: false, disabled: true }));
        return status.admin && !status.disabled;
    }
    async function revokeGrant(grantId, reason) {
        const grant = await store.getGrant(grantId);
        if (!grant || grant.revokedAt)
            return;
        await store.updateGrant(grantId, { revokedAt: deps.now(), revokeReason: reason });
        await audit("grant_revoked", true, { grantId, reason });
    }
    const grantActive = (grant, now) => !!grant && !grant.revokedAt && grant.expiresAt > now;
    // Step 1: Claude sends the owner here. Problems with the client or its redirect are shown on a page (never
    // redirected, so this can't be used as an open redirect); anything else goes back to Claude as an OAuth error.
    async function authorize(query, ip) {
        const config = await deps.config();
        if (!config)
            return errorPage("Connector is off", "The Claude connector isn't turned on for this site.", 404);
        const clientId = str(query.client_id);
        const clientUrl = claudeClientUrl(clientId);
        if (!clientUrl) {
            await audit("authorize_rejected", false, { reason: "unknown_client", clientId: clientId.slice(0, 120), ip });
            return errorPage("Unknown app", "Only Claude can connect to this site's business data.");
        }
        let metadata = null;
        try {
            const fetched = await deps.fetchClientMetadata(clientUrl.toString());
            if (fetched && typeof fetched === "object")
                metadata = fetched;
        }
        catch {
            metadata = null;
        }
        if (!metadata || metadata.client_id !== clientId) {
            await audit("authorize_rejected", false, { reason: "client_metadata", clientId, ip });
            return errorPage("Couldn't check the app", "Claude's app details couldn't be loaded. Try connecting again in a minute.", 502);
        }
        const redirectUri = str(query.redirect_uri);
        if (!redirectAllowed(redirectUri, metadata.redirect_uris, config.allowClaudeCode)) {
            await audit("authorize_rejected", false, { reason: "redirect_uri", clientId, redirectUri: redirectUri.slice(0, 200), ip });
            return errorPage("Sign-in link not allowed", "This sign-in link doesn't go back to Claude, so it was stopped.");
        }
        const state = typeof query.state === "string" ? query.state : null;
        const fail = async (error, reason) => {
            await audit("authorize_rejected", false, { reason, clientId, ip });
            return { status: 302, location: redirectWith(redirectUri, { error, state, iss: origin }) };
        };
        if (state !== null && state.length > 1024)
            return fail("invalid_request", "state_too_long");
        if (query.response_type !== "code")
            return fail("unsupported_response_type", "response_type");
        if (query.code_challenge_method !== "S256")
            return fail("invalid_request", "pkce_method");
        const codeChallenge = str(query.code_challenge);
        if (!/^[A-Za-z0-9_-]{43}$/.test(codeChallenge))
            return fail("invalid_request", "pkce_challenge");
        const resource = str(query.resource);
        if (resource && !sameResource(resource, origin))
            return fail("invalid_target", "resource");
        const scopes = str(query.scope).split(" ").filter(Boolean);
        if (scopes.some(scope => !ACCEPTED_SCOPES.has(scope)))
            return fail("invalid_scope", "scope");
        const now = deps.now();
        const id = (0, mcp_store_1.randomToken)("", 24);
        // Reading is always included. A change only when Claude asked for it and the owner has it turned on.
        const scope = [exports.SCOPE, ...config.writeScopes.filter(write => scopes.includes(write))].join(" ");
        await store.putRequest(id, {
            clientId, clientHost: clientUrl.hostname, redirectUri, state, codeChallenge, scope, resource: (0, exports.resourceUrl)(origin),
            createdAt: now, expiresAt: now + exports.REQUEST_TTL_MS,
        });
        await audit("authorize_started", true, { clientId, redirectHost: new URL(redirectUri).host, ip });
        return { status: 302, location: `${origin}/admin/connect-claude?request=${encodeURIComponent(id)}` };
    }
    async function checkOwner(idToken, config, requireFresh) {
        if (!idToken)
            return { ok: false, error: "sign_in_required" };
        const claims = await deps.verifyIdToken(idToken).catch(() => null);
        if (!claims?.uid)
            return { ok: false, error: "sign_in_required" };
        if (claims.firebase?.sign_in_provider !== "google.com")
            return { ok: false, error: "google_sign_in_required" };
        const email = str(claims.email).toLowerCase();
        if (!email || claims.email_verified !== true || !await ownerAllowed(claims.uid, email, config))
            return { ok: false, error: "not_owner", email };
        if (requireFresh && !(typeof claims.auth_time === "number" && deps.now() - claims.auth_time * 1000 <= exports.FRESH_SIGN_IN_MS))
            return { ok: false, error: "sign_in_again" };
        return { ok: true, uid: claims.uid, email };
    }
    const validRequestId = (id) => /^[A-Za-z0-9_-]{32}$/.test(id);
    // Step 2a: what the consent page shows. Only the owner can see it.
    async function consentDetails(requestId, idToken, ip) {
        const config = await deps.config();
        if (!config)
            return { status: 404, json: { error: "connector_off" } };
        const owner = await checkOwner(idToken, config, false);
        if (!owner.ok) {
            await audit("consent_view_denied", false, { reason: owner.error, email: owner.email, ip });
            return { status: owner.error === "not_owner" ? 403 : 401, json: { error: owner.error } };
        }
        const request = validRequestId(requestId) ? await store.getRequest(requestId) : null;
        if (!request || request.expiresAt <= deps.now())
            return { status: 410, json: { error: "request_expired" } };
        return { status: 200, json: {
                app: request.clientHost, returnsTo: new URL(request.redirectUri).host, account: owner.email,
                access: (0, exports.grantedWrites)(request).length ? "Read, and make the changes listed" : "Read-only",
                changes: (0, exports.grantedWrites)(request).map(write => exports.WRITE_SCOPES[write].label), expiresAt: request.expiresAt, sessionDays: config.sessionDays, contactDetails: config.shareContactDetails,
            } };
    }
    // Step 2b: the owner's answer. Allow needs a fresh Google sign-in by an owner email.
    async function decide(requestId, idToken, allow, ip) {
        const config = await deps.config();
        if (!config)
            return { status: 404, json: { error: "connector_off" } };
        const owner = await checkOwner(idToken, config, allow);
        if (!owner.ok) {
            await audit("consent_denied", false, { reason: owner.error, email: owner.email, ip });
            if (owner.error === "not_owner")
                await notify(`Claude connector: someone signed in as ${owner.email || "an unknown account"} and tried to approve a connection. It was blocked.`);
            return { status: owner.error === "not_owner" ? 403 : 401, json: { error: owner.error } };
        }
        const request = validRequestId(requestId) ? await store.takeRequest(requestId) : null;
        const now = deps.now();
        if (!request || request.expiresAt <= now)
            return { status: 410, json: { error: "request_expired" } };
        if (!allow) {
            await audit("consent_declined", true, { email: owner.email, ip });
            return { status: 200, json: { redirect: redirectWith(request.redirectUri, { error: "access_denied", state: request.state, iss: origin }) } };
        }
        const code = (0, mcp_store_1.randomToken)("ndc_", 32);
        await store.putCode((0, mcp_store_1.sha256)(code), { request, uid: owner.uid, email: owner.email, createdAt: now, expiresAt: now + exports.CODE_TTL_MS, usedAt: null, grantId: null });
        await audit("consent_approved", true, { email: owner.email, clientId: request.clientId, ip });
        return { status: 200, json: { redirect: redirectWith(request.redirectUri, { code, state: request.state, iss: origin }) } };
    }
    async function issue(grantId, grant, now) {
        const access = (0, mcp_store_1.randomToken)("ndmcp_at_");
        const refresh = (0, mcp_store_1.randomToken)("ndmcp_rt_");
        await store.putToken((0, mcp_store_1.sha256)(access), { kind: "access", grantId, createdAt: now, expiresAt: now + exports.ACCESS_TTL_MS });
        await store.putToken((0, mcp_store_1.sha256)(refresh), { kind: "refresh", grantId, createdAt: now, expiresAt: Math.min(now + exports.REFRESH_IDLE_MS, grant.expiresAt), usedAt: null });
        return {
            status: 200, headers: { "Cache-Control": "no-store", Pragma: "no-cache" },
            json: { access_token: access, token_type: "Bearer", expires_in: Math.floor(exports.ACCESS_TTL_MS / 1000), refresh_token: refresh, scope: grant.scope },
        };
    }
    // Step 3 and 4: the token endpoint (form-encoded, public client, PKCE).
    async function token(form, ip) {
        const config = await deps.config();
        if (!config)
            return tokenError("invalid_grant", "connector is off");
        const now = deps.now();
        const grantType = str(form.grant_type);
        const clientId = str(form.client_id);
        const resource = str(form.resource);
        if (grantType === "authorization_code") {
            const code = str(form.code);
            const verifier = str(form.code_verifier);
            if (!code || !clientId || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier))
                return tokenError("invalid_request");
            const taken = await store.takeCode((0, mcp_store_1.sha256)(code), now);
            if (taken.status === "missing") {
                await audit("token_rejected", false, { reason: "unknown_code", ip });
                return tokenError("invalid_grant");
            }
            if (taken.status === "used") {
                // A code used twice means someone else has it: end whatever connection it made.
                if (taken.value.grantId)
                    await revokeGrant(taken.value.grantId, "code_reused");
                await audit("token_rejected", false, { reason: "code_reused", ip });
                await notify("Claude connector: a sign-in code was used twice, so that connection was shut off. Reconnect in Claude if it was you.");
                return tokenError("invalid_grant");
            }
            const record = taken.value;
            const request = record.request;
            const problem = record.expiresAt <= now ? "code_expired"
                : clientId !== request.clientId ? "client_mismatch"
                    : str(form.redirect_uri) !== request.redirectUri ? "redirect_mismatch"
                        : !safeEqual(pkceChallenge(verifier), request.codeChallenge) ? "pkce_failed" : null;
            if (problem) {
                await audit("token_rejected", false, { reason: problem, ip });
                return tokenError("invalid_grant");
            }
            if (resource && !sameResource(resource, origin))
                return tokenError("invalid_target");
            if (!await ownerAllowed(record.uid, record.email, config)) {
                await audit("token_rejected", false, { reason: "not_owner", email: record.email, ip });
                return tokenError("invalid_grant");
            }
            const grantId = (0, mcp_store_1.randomToken)("", 18);
            const grant = {
                uid: record.uid, email: record.email, clientId: request.clientId, clientHost: request.clientHost, scope: request.scope, resource: request.resource,
                createdAt: now, expiresAt: now + config.sessionDays * 24 * 60 * 60 * 1000, lastUsedAt: now, revokedAt: null, revokeReason: null,
            };
            await store.putGrant(grantId, grant);
            await store.setCodeGrant((0, mcp_store_1.sha256)(code), grantId);
            await audit("connected", true, { grantId, email: record.email, clientId: request.clientId, ip });
            await notify(`Claude connector: Claude was connected to your business data (${(0, exports.grantedWrites)(grant).length ? `read, plus: ${(0, exports.grantedWrites)(grant).map(write => exports.WRITE_SCOPES[write].label.toLowerCase()).join("; ")}` : "read-only"}) by ${record.email}. If that wasn't you, remove the connector in Claude and turn it off in Secret Manager.`);
            return issue(grantId, grant, now);
        }
        if (grantType === "refresh_token") {
            const refresh = str(form.refresh_token);
            if (!refresh || !clientId)
                return tokenError("invalid_request");
            const taken = await store.takeToken((0, mcp_store_1.sha256)(refresh), now);
            if (taken.status === "missing" || taken.value.kind !== "refresh") {
                await audit("refresh_rejected", false, { reason: "unknown_token", ip });
                return tokenError("invalid_grant");
            }
            if (taken.status === "used") {
                if (now - taken.usedAt > exports.REUSE_LEEWAY_MS) {
                    await revokeGrant(taken.value.grantId, "refresh_token_reused");
                    await notify("Claude connector: an old sign-in token was used again, which can mean it was copied. That connection was shut off to be safe. Reconnect in Claude if it was you.");
                }
                await audit("refresh_rejected", false, { reason: "token_reused", grantId: taken.value.grantId, ip });
                return tokenError("invalid_grant");
            }
            const grantId = taken.value.grantId;
            const grant = await store.getGrant(grantId);
            if (taken.value.expiresAt <= now || !grantActive(grant, now)) {
                await audit("refresh_rejected", false, { reason: "expired_or_revoked", grantId, ip });
                return tokenError("invalid_grant");
            }
            if (clientId !== grant.clientId) {
                await revokeGrant(grantId, "client_mismatch");
                await audit("refresh_rejected", false, { reason: "client_mismatch", grantId, ip });
                return tokenError("invalid_grant");
            }
            if (resource && !sameResource(resource, origin))
                return tokenError("invalid_target");
            const requested = str(form.scope).split(" ").filter(Boolean);
            if (requested.some(scope => !ACCEPTED_SCOPES.has(scope)))
                return tokenError("invalid_scope");
            if (!await ownerAllowed(grant.uid, grant.email, config)) {
                await revokeGrant(grantId, "owner_removed");
                return tokenError("invalid_grant");
            }
            await store.updateGrant(grantId, { lastUsedAt: now });
            await audit("refreshed", true, { grantId, ip });
            return issue(grantId, grant, now);
        }
        return tokenError("unsupported_grant_type");
    }
    // RFC 7009. Revoking either token ends the whole connection. Always 200, so it can't be used to test tokens.
    async function revoke(form, ip) {
        const value = str(form.token);
        const record = value ? await store.getToken((0, mcp_store_1.sha256)(value)) : null;
        if (record)
            await revokeGrant(record.grantId, "revoked_by_client");
        await audit("revoke_request", true, { found: !!record, ip });
        return { status: 200, json: {}, headers: { "Cache-Control": "no-store" } };
    }
    // Checks the bearer token on an MCP request. Returns the connection, or why it was refused.
    async function authenticate(header) {
        const config = await deps.config();
        if (!config)
            return { ok: false, error: "connector_off" };
        const match = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(header.trim());
        if (!match)
            return { ok: false, error: header ? "invalid_token" : "missing" };
        const now = deps.now();
        const record = await store.getToken((0, mcp_store_1.sha256)(match[1]));
        if (!record || record.kind !== "access" || record.expiresAt <= now)
            return { ok: false, error: "invalid_token" };
        const grant = await store.getGrant(record.grantId);
        if (!grantActive(grant, now) || grant.resource !== (0, exports.resourceUrl)(origin) || !(0, exports.hasScope)(grant, exports.SCOPE))
            return { ok: false, error: "invalid_token" };
        if (!await ownerAllowed(grant.uid, grant.email, config))
            return { ok: false, error: "invalid_token" };
        if (now - grant.lastUsedAt > LAST_USED_EVERY_MS)
            await store.updateGrant(record.grantId, { lastUsedAt: now }).catch(() => undefined);
        return { ok: true, grantId: record.grantId, grant, config };
    }
    return { authorize, consentDetails, decide, token, revoke, authenticate, audit, notify };
}
