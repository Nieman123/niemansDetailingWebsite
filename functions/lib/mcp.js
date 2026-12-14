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
exports.LIMITS = void 0;
exports.memoryLimiter = memoryLimiter;
exports.clientIp = clientIp;
exports.createMcpHandler = createMcpHandler;
exports.handleMcp = handleMcp;
const firebase_functions_1 = require("firebase-functions");
const mcp_oauth_1 = require("./mcp-oauth");
const mcp_protocol_1 = require("./mcp-protocol");
const mcp_tools_1 = require("./mcp-tools");
const mcp_changes_1 = require("./mcp-changes");
const MAX_BODY_BYTES = 64 * 1024;
const MINUTE = 60 * 1000;
exports.LIMITS = {
    authorize: { count: 20, windowMs: MINUTE },
    consent: { count: 30, windowMs: MINUTE },
    token: { count: 30, windowMs: MINUTE },
    mcpPerIp: { count: 240, windowMs: MINUTE },
    toolsPerMinute: { count: 60, windowMs: MINUTE },
    toolsPerDay: { count: 2000, windowMs: 24 * 60 * MINUTE },
};
// Per-instance counters for traffic that hasn't proven who it is, so floods never reach Firestore.
function memoryLimiter() {
    const hits = new Map();
    return (key, limit, now) => {
        const window = Math.floor(now / limit.windowMs);
        const entry = hits.get(key);
        if (!entry || entry.window !== window) {
            if (hits.size > 5000)
                hits.clear();
            hits.set(key, { window, count: 1 });
            return true;
        }
        entry.count += 1;
        return entry.count <= limit.count;
    };
}
function clientIp(req) {
    const fastly = req.headers["fastly-client-ip"];
    const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim();
    return (typeof fastly === "string" && fastly.trim()) || forwarded || req.ip || null;
}
const JSON_CSP = "default-src 'none'; frame-ancestors 'none'";
const HTML_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
function send(res, reply) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    for (const [key, value] of Object.entries(reply.headers ?? {}))
        res.setHeader(key, value);
    if (reply.location) {
        res.setHeader("Location", reply.location);
        res.status(reply.status).send("");
        return;
    }
    if (reply.html !== undefined) {
        res.setHeader("Content-Security-Policy", HTML_CSP);
        res.status(reply.status).type("html").send(reply.html);
        return;
    }
    res.setHeader("Content-Security-Policy", JSON_CSP);
    if (reply.json === undefined) {
        res.status(reply.status).send("");
        return;
    }
    res.status(reply.status).json(reply.json);
}
const tooMany = (res, windowMs) => send(res, { status: 429, json: { error: "rate_limited" }, headers: { "Retry-After": String(Math.ceil(windowMs / 1000)) } });
function createMcpHandler(deps) {
    const oauth = (0, mcp_oauth_1.createOAuth)(deps);
    const limit = memoryLimiter();
    const { origin, store } = deps;
    return async function handle(req, res) {
        const path = (req.path || "/").replace(/\/+$/, "") || "/";
        const ip = clientIp(req);
        const now = deps.now();
        const bodySize = req.rawBody?.length ?? 0;
        if (bodySize > MAX_BODY_BYTES) {
            send(res, { status: 413, json: { error: "too_large" } });
            return;
        }
        const requestOrigin = typeof req.headers.origin === "string" ? req.headers.origin : "";
        try {
            // Discovery documents are public by design.
            if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") {
                if (req.method !== "GET") {
                    send(res, { status: 405, json: { error: "method_not_allowed" }, headers: { Allow: "GET" } });
                    return;
                }
                send(res, { status: 200, json: (0, mcp_oauth_1.protectedResourceMetadata)(origin) });
                return;
            }
            if (path === "/.well-known/oauth-authorization-server") {
                if (req.method !== "GET") {
                    send(res, { status: 405, json: { error: "method_not_allowed" }, headers: { Allow: "GET" } });
                    return;
                }
                send(res, { status: 200, json: (0, mcp_oauth_1.authorizationServerMetadata)(origin) });
                return;
            }
            if (path === "/mcp/oauth/authorize") {
                if (req.method !== "GET") {
                    send(res, (0, mcp_oauth_1.errorPage)("Not allowed", "Open this link from Claude.", 405));
                    return;
                }
                if (!limit(`authorize:${ip}`, exports.LIMITS.authorize, now)) {
                    tooMany(res, exports.LIMITS.authorize.windowMs);
                    return;
                }
                send(res, await oauth.authorize(req.query, ip));
                return;
            }
            // The owner's consent page (same site only). The Firebase ID token rides in the Authorization header.
            if (path === "/mcp/oauth/consent") {
                if (req.method !== "POST") {
                    send(res, { status: 405, json: { error: "method_not_allowed" } });
                    return;
                }
                if (requestOrigin !== origin) {
                    send(res, { status: 403, json: { error: "access_denied" } });
                    return;
                }
                if (!limit(`consent:${ip}`, exports.LIMITS.consent, now)) {
                    tooMany(res, exports.LIMITS.consent.windowMs);
                    return;
                }
                const body = (req.body && typeof req.body === "object" ? req.body : {});
                const idToken = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();
                const requestId = typeof body.request === "string" ? body.request : "";
                if (body.decision === "allow" || body.decision === "deny")
                    send(res, await oauth.decide(requestId, idToken, body.decision === "allow", ip));
                else
                    send(res, await oauth.consentDetails(requestId, idToken, ip));
                return;
            }
            if (path === "/mcp/oauth/token" || path === "/mcp/oauth/revoke") {
                if (req.method !== "POST") {
                    send(res, { status: 405, json: { error: "invalid_request" } });
                    return;
                }
                if (!limit(`token:${ip}`, exports.LIMITS.token, now)) {
                    tooMany(res, exports.LIMITS.token.windowMs);
                    return;
                }
                if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) {
                    send(res, { status: 400, json: { error: "invalid_request", error_description: "use application/x-www-form-urlencoded" } });
                    return;
                }
                const form = (req.body && typeof req.body === "object" ? req.body : {});
                send(res, path.endsWith("/token") ? await oauth.token(form, ip) : await oauth.revoke(form, ip));
                return;
            }
            if (path === "/mcp") {
                if (!limit(`mcp:${ip}`, exports.LIMITS.mcpPerIp, now)) {
                    tooMany(res, exports.LIMITS.mcpPerIp.windowMs);
                    return;
                }
                // DNS rebinding protection: browsers send Origin, and only this site's own pages may call in.
                if (requestOrigin && requestOrigin !== origin) {
                    send(res, { status: 403, json: { error: "access_denied" } });
                    return;
                }
                const auth = await oauth.authenticate(String(req.headers.authorization ?? ""));
                if (!auth.ok) {
                    if (auth.error === "connector_off") {
                        send(res, { status: 404, json: { error: "not_found" } });
                        return;
                    }
                    const scope = (0, mcp_oauth_1.connectionScope)(await deps.config().catch(() => null));
                    send(res, {
                        status: 401, json: { error: "invalid_token", error_description: "Sign in to connect Claude." },
                        headers: { "WWW-Authenticate": (0, mcp_oauth_1.bearerChallenge)(origin, auth.error === "invalid_token" ? "invalid_token" : undefined, scope) },
                    });
                    return;
                }
                if (req.method !== "POST") {
                    send(res, { status: 405, json: { error: "method_not_allowed" }, headers: { Allow: "POST" } });
                    return;
                }
                if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
                    send(res, { status: 415, json: { error: "use application/json" } });
                    return;
                }
                const rpc = req.body;
                const isToolCall = rpc?.method === "tools/call";
                // Changes the site has turned on, and the ones this connection was approved for.
                const enabled = auth.config.writeScopes;
                const granted = (0, mcp_oauth_1.grantedWrites)(auth.grant).filter(scope => enabled.includes(scope));
                const tools = [...mcp_tools_1.TOOLS, ...(0, mcp_changes_1.toolsFor)(enabled)];
                const wanted = mcp_changes_1.siteTools.find(tool => tool.name === String(rpc?.params?.name ?? ""));
                const needs = wanted?.name === "confirm_change" ? (granted.length ? null : enabled[0]) : wanted?.scope;
                // A connection approved before this kind of change existed: Claude asks the owner to approve it again.
                if (isToolCall && needs && needs !== mcp_oauth_1.SCOPE && enabled.includes(needs) && !granted.includes(needs)) {
                    await oauth.audit("step_up_required", false, { grantId: auth.grantId, ip, scope: needs });
                    send(res, {
                        status: 403, json: { error: "insufficient_scope", error_description: "Approve this in Claude to use it." },
                        headers: { "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${(0, mcp_oauth_1.connectionScope)(auth.config)}", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` },
                    });
                    return;
                }
                if (isToolCall) {
                    const minute = await store.hit(`tools:${auth.grantId}`, exports.LIMITS.toolsPerMinute.count, exports.LIMITS.toolsPerMinute.windowMs, now);
                    const day = minute && await store.hit(`tools-day:${auth.grantId}`, exports.LIMITS.toolsPerDay.count, exports.LIMITS.toolsPerDay.windowMs, now);
                    if (!minute || !day) {
                        await oauth.audit("rate_limited", false, { grantId: auth.grantId, ip });
                        tooMany(res, minute ? exports.LIMITS.toolsPerDay.windowMs : exports.LIMITS.toolsPerMinute.windowMs);
                        return;
                    }
                }
                const site = {
                    grantId: auth.grantId, uid: auth.grant.uid, origin, store, scopes: [mcp_oauth_1.SCOPE, ...granted],
                    sleep: deps.sleep ?? ((ms) => new Promise(resolve => setTimeout(resolve, ms))),
                };
                const reply = await (0, mcp_protocol_1.handleRpc)(req.body, String(req.headers["mcp-protocol-version"] ?? ""), { data: deps.data, now, shareContactDetails: auth.config.shareContactDetails, site }, (tool, ok, detail) => oauth.audit("tool_call", ok, { tool, grantId: auth.grantId, ip, ...detail }), tools);
                send(res, { status: reply.status, json: reply.body });
                return;
            }
            send(res, { status: 404, json: { error: "not_found" } });
        }
        catch (problem) {
            firebase_functions_1.logger.error("Connector request failed", { path, error: problem instanceof Error ? problem.message : String(problem) });
            if (!res.headersSent)
                send(res, path.startsWith("/mcp/oauth/authorize") ? (0, mcp_oauth_1.errorPage)("Something went wrong", "Try connecting again in a minute.", 500) : { status: 500, json: { error: "server_error" } });
        }
    };
}
// ---------- Production wiring ----------
let production = null;
async function handleMcp(req, res) {
    production ?? (production = await productionHandler());
    await production(req, res);
}
async function productionHandler() {
    const admin = await Promise.resolve().then(() => __importStar(require("firebase-admin")));
    const { getFirestore } = await Promise.resolve().then(() => __importStar(require("firebase-admin/firestore")));
    const { firestoreAuthStore, AUTH_DATABASE } = await Promise.resolve().then(() => __importStar(require("./mcp-store")));
    const { firestoreBusinessData } = await Promise.resolve().then(() => __importStar(require("./mcp-data")));
    const { integrationConfig } = await Promise.resolve().then(() => __importStar(require("./appointment-secrets")));
    const { sendTelegramMessage, telegramConfigured } = await Promise.resolve().then(() => __importStar(require("./telegram")));
    const businessDb = admin.firestore();
    const origin = (process.env.HOSTING_ORIGIN || "https://niemansdetailing.com").replace(/\/+$/, "");
    const owners = new Map();
    const clientDocs = new Map();
    return createMcpHandler({
        origin,
        store: firestoreAuthStore(getFirestore(admin.app(), AUTH_DATABASE)),
        data: firestoreBusinessData(businessDb),
        now: () => Date.now(),
        config: async () => (0, mcp_oauth_1.parseConnectorConfig)(await integrationConfig("MCP_CONNECTOR_CONFIG").catch(() => null)),
        verifyIdToken: async (token) => await admin.auth().verifyIdToken(token, true),
        // A full admin (not the blog-only "editor" role) whose Firebase account isn't disabled. Cached for a minute.
        async ownerStatus(uid) {
            const cached = owners.get(uid);
            if (cached && cached.until > Date.now())
                return cached.status;
            const [adminDoc, user] = await Promise.all([businessDb.collection("adminUsers").doc(uid).get(), admin.auth().getUser(uid).catch(() => null)]);
            const status = { admin: adminDoc.exists && adminDoc.get("role") !== "editor", disabled: !user || user.disabled };
            owners.set(uid, { until: Date.now() + 60000, status });
            return status;
        },
        // Claude's client metadata document: https only, no redirects, small, quick. Cached for an hour.
        async fetchClientMetadata(url) {
            const cached = clientDocs.get(url);
            if (cached && cached.until > Date.now())
                return cached.value;
            const response = await fetch(url, { redirect: "error", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(5000) });
            if (!response.ok)
                throw new Error(`client metadata ${response.status}`);
            const text = await response.text();
            if (text.length > 16384)
                throw new Error("client metadata too large");
            const value = JSON.parse(text);
            clientDocs.set(url, { until: Date.now() + 3600000, value });
            return value;
        },
        async notify(text) {
            if (telegramConfigured())
                await sendTelegramMessage(text);
            else
                firebase_functions_1.logger.warn("Connector alert", { text });
        },
    });
}
