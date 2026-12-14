// HTTP front door for the Claude connector (the "mcp" function, reached through Hosting at /mcp, /mcp/oauth/* and
// the /.well-known OAuth documents). See mcp-oauth.ts for how sign-in works and docs/claude-connector.md for setup.
//
// Security layers, outermost first: Hosting's HTTPS and headers; per-IP rate limits in memory; the Origin check on
// MCP and consent calls; a bearer token checked on every MCP request (no anonymous methods at all); per-connection
// rate limits in Firestore; read tools that load only the fields they need; each kind of change needs its own
// permission and a preview the owner confirms, and is made by the site rather than by this function
// (mcp-changes.ts); and an audit log of every sign-in step and tool call.
import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import { logger } from "firebase-functions";
import {
  SCOPE, authorizationServerMetadata, bearerChallenge, connectionScope, createOAuth, errorPage, grantedWrites, parseConnectorConfig, protectedResourceMetadata,
  type ConnectorConfig, type IdentityClaims, type OAuthDeps, type OwnerStatus, type Reply,
} from "./mcp-oauth";
import { handleRpc } from "./mcp-protocol";
import { TOOLS } from "./mcp-tools";
import { siteTools, toolsFor } from "./mcp-changes";
import type { BusinessData } from "./mcp-data";
import type { AuthStore } from "./mcp-store";

const MAX_BODY_BYTES = 64 * 1024;
const MINUTE = 60 * 1000;
export const LIMITS = {
  authorize: { count: 20, windowMs: MINUTE },
  consent: { count: 30, windowMs: MINUTE },
  token: { count: 30, windowMs: MINUTE },
  mcpPerIp: { count: 240, windowMs: MINUTE },
  toolsPerMinute: { count: 60, windowMs: MINUTE },
  toolsPerDay: { count: 2000, windowMs: 24 * 60 * MINUTE },
};

export type HandlerDeps = OAuthDeps & { data: BusinessData; sleep?: (ms: number) => Promise<void> };

// Per-instance counters for traffic that hasn't proven who it is, so floods never reach Firestore.
export function memoryLimiter() {
  const hits = new Map<string, { window: number; count: number }>();
  return (key: string, limit: { count: number; windowMs: number }, now: number) => {
    const window = Math.floor(now / limit.windowMs);
    const entry = hits.get(key);
    if (!entry || entry.window !== window) {
      if (hits.size > 5000) hits.clear();
      hits.set(key, { window, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= limit.count;
  };
}

export function clientIp(req: Request) {
  const fastly = req.headers["fastly-client-ip"];
  const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim();
  return (typeof fastly === "string" && fastly.trim()) || forwarded || req.ip || null;
}

const JSON_CSP = "default-src 'none'; frame-ancestors 'none'";
const HTML_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function send(res: Response, reply: Reply) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  for (const [key, value] of Object.entries(reply.headers ?? {})) res.setHeader(key, value);
  if (reply.location) { res.setHeader("Location", reply.location); res.status(reply.status).send(""); return; }
  if (reply.html !== undefined) {
    res.setHeader("Content-Security-Policy", HTML_CSP);
    res.status(reply.status).type("html").send(reply.html);
    return;
  }
  res.setHeader("Content-Security-Policy", JSON_CSP);
  if (reply.json === undefined) { res.status(reply.status).send(""); return; }
  res.status(reply.status).json(reply.json);
}

const tooMany = (res: Response, windowMs: number) => send(res, { status: 429, json: { error: "rate_limited" }, headers: { "Retry-After": String(Math.ceil(windowMs / 1000)) } });

export function createMcpHandler(deps: HandlerDeps) {
  const oauth = createOAuth(deps);
  const limit = memoryLimiter();
  const { origin, store } = deps;

  return async function handle(req: Request, res: Response) {
    const path = (req.path || "/").replace(/\/+$/, "") || "/";
    const ip = clientIp(req);
    const now = deps.now();
    const bodySize = req.rawBody?.length ?? 0;
    if (bodySize > MAX_BODY_BYTES) { send(res, { status: 413, json: { error: "too_large" } }); return; }
    const requestOrigin = typeof req.headers.origin === "string" ? req.headers.origin : "";

    try {
      // Discovery documents are public by design.
      if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") {
        if (req.method !== "GET") { send(res, { status: 405, json: { error: "method_not_allowed" }, headers: { Allow: "GET" } }); return; }
        send(res, { status: 200, json: protectedResourceMetadata(origin) });
        return;
      }
      if (path === "/.well-known/oauth-authorization-server") {
        if (req.method !== "GET") { send(res, { status: 405, json: { error: "method_not_allowed" }, headers: { Allow: "GET" } }); return; }
        send(res, { status: 200, json: authorizationServerMetadata(origin) });
        return;
      }

      if (path === "/mcp/oauth/authorize") {
        if (req.method !== "GET") { send(res, errorPage("Not allowed", "Open this link from Claude.", 405)); return; }
        if (!limit(`authorize:${ip}`, LIMITS.authorize, now)) { tooMany(res, LIMITS.authorize.windowMs); return; }
        send(res, await oauth.authorize(req.query as Record<string, unknown>, ip));
        return;
      }

      // The owner's consent page (same site only). The Firebase ID token rides in the Authorization header.
      if (path === "/mcp/oauth/consent") {
        if (req.method !== "POST") { send(res, { status: 405, json: { error: "method_not_allowed" } }); return; }
        if (requestOrigin !== origin) { send(res, { status: 403, json: { error: "access_denied" } }); return; }
        if (!limit(`consent:${ip}`, LIMITS.consent, now)) { tooMany(res, LIMITS.consent.windowMs); return; }
        const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
        const idToken = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();
        const requestId = typeof body.request === "string" ? body.request : "";
        if (body.decision === "allow" || body.decision === "deny") send(res, await oauth.decide(requestId, idToken, body.decision === "allow", ip));
        else send(res, await oauth.consentDetails(requestId, idToken, ip));
        return;
      }

      if (path === "/mcp/oauth/token" || path === "/mcp/oauth/revoke") {
        if (req.method !== "POST") { send(res, { status: 405, json: { error: "invalid_request" } }); return; }
        if (!limit(`token:${ip}`, LIMITS.token, now)) { tooMany(res, LIMITS.token.windowMs); return; }
        if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) {
          send(res, { status: 400, json: { error: "invalid_request", error_description: "use application/x-www-form-urlencoded" } });
          return;
        }
        const form = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
        send(res, path.endsWith("/token") ? await oauth.token(form, ip) : await oauth.revoke(form, ip));
        return;
      }

      if (path === "/mcp") {
        if (!limit(`mcp:${ip}`, LIMITS.mcpPerIp, now)) { tooMany(res, LIMITS.mcpPerIp.windowMs); return; }
        // DNS rebinding protection: browsers send Origin, and only this site's own pages may call in.
        if (requestOrigin && requestOrigin !== origin) { send(res, { status: 403, json: { error: "access_denied" } }); return; }
        const auth = await oauth.authenticate(String(req.headers.authorization ?? ""));
        if (!auth.ok) {
          if (auth.error === "connector_off") { send(res, { status: 404, json: { error: "not_found" } }); return; }
          const scope = connectionScope(await deps.config().catch(() => null));
          send(res, {
            status: 401, json: { error: "invalid_token", error_description: "Sign in to connect Claude." },
            headers: { "WWW-Authenticate": bearerChallenge(origin, auth.error === "invalid_token" ? "invalid_token" : undefined, scope) },
          });
          return;
        }
        if (req.method !== "POST") { send(res, { status: 405, json: { error: "method_not_allowed" }, headers: { Allow: "POST" } }); return; }
        if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) { send(res, { status: 415, json: { error: "use application/json" } }); return; }
        const rpc = req.body as { method?: unknown; params?: { name?: unknown } } | undefined;
        const isToolCall = rpc?.method === "tools/call";
        // Changes the site has turned on, and the ones this connection was approved for.
        const enabled = auth.config.writeScopes;
        const granted = grantedWrites(auth.grant).filter(scope => enabled.includes(scope));
        const tools = [...TOOLS, ...toolsFor(enabled)];
        const wanted = siteTools.find(tool => tool.name === String(rpc?.params?.name ?? ""));
        const needs = wanted?.name === "confirm_change" ? (granted.length ? null : enabled[0]) : wanted?.scope;
        // A connection approved before this kind of change existed: Claude asks the owner to approve it again.
        if (isToolCall && needs && needs !== SCOPE && (enabled as string[]).includes(needs) && !(granted as string[]).includes(needs)) {
          await oauth.audit("step_up_required", false, { grantId: auth.grantId, ip, scope: needs });
          send(res, {
            status: 403, json: { error: "insufficient_scope", error_description: "Approve this in Claude to use it." },
            headers: { "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${connectionScope(auth.config)}", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` },
          });
          return;
        }
        if (isToolCall) {
          const minute = await store.hit(`tools:${auth.grantId}`, LIMITS.toolsPerMinute.count, LIMITS.toolsPerMinute.windowMs, now);
          const day = minute && await store.hit(`tools-day:${auth.grantId}`, LIMITS.toolsPerDay.count, LIMITS.toolsPerDay.windowMs, now);
          if (!minute || !day) {
            await oauth.audit("rate_limited", false, { grantId: auth.grantId, ip });
            tooMany(res, minute ? LIMITS.toolsPerDay.windowMs : LIMITS.toolsPerMinute.windowMs);
            return;
          }
        }
        const site = {
          grantId: auth.grantId, uid: auth.grant.uid, origin, store, scopes: [SCOPE, ...granted],
          sleep: deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))),
        };
        const reply = await handleRpc(req.body, String(req.headers["mcp-protocol-version"] ?? ""),
          { data: deps.data, now, shareContactDetails: auth.config.shareContactDetails, site },
          (tool, ok, detail) => oauth.audit("tool_call", ok, { tool, grantId: auth.grantId, ip, ...detail }), tools);
        send(res, { status: reply.status, json: reply.body });
        return;
      }

      send(res, { status: 404, json: { error: "not_found" } });
    } catch (problem) {
      logger.error("Connector request failed", { path, error: problem instanceof Error ? problem.message : String(problem) });
      if (!res.headersSent) send(res, path.startsWith("/mcp/oauth/authorize") ? errorPage("Something went wrong", "Try connecting again in a minute.", 500) : { status: 500, json: { error: "server_error" } });
    }
  };
}

// ---------- Production wiring ----------

let production: ReturnType<typeof createMcpHandler> | null = null;

export async function handleMcp(req: Request, res: Response) {
  production ??= await productionHandler();
  await production(req, res);
}

async function productionHandler() {
  const admin = await import("firebase-admin");
  const { getFirestore } = await import("firebase-admin/firestore");
  const { firestoreAuthStore, AUTH_DATABASE } = await import("./mcp-store");
  const { firestoreBusinessData } = await import("./mcp-data");
  const { integrationConfig } = await import("./appointment-secrets");
  const { sendTelegramMessage, telegramConfigured } = await import("./telegram");
  const businessDb = admin.firestore();
  const origin = (process.env.HOSTING_ORIGIN || "https://niemansdetailing.com").replace(/\/+$/, "");

  const owners = new Map<string, { until: number; status: OwnerStatus }>();
  const clientDocs = new Map<string, { until: number; value: unknown }>();

  return createMcpHandler({
    origin,
    store: firestoreAuthStore(getFirestore(admin.app(), AUTH_DATABASE)),
    data: firestoreBusinessData(businessDb),
    now: () => Date.now(),
    config: async (): Promise<ConnectorConfig | null> => parseConnectorConfig(await integrationConfig("MCP_CONNECTOR_CONFIG").catch(() => null)),
    verifyIdToken: async (token: string) => await admin.auth().verifyIdToken(token, true) as IdentityClaims,
    // A full admin (not the blog-only "editor" role) whose Firebase account isn't disabled. Cached for a minute.
    async ownerStatus(uid: string) {
      const cached = owners.get(uid);
      if (cached && cached.until > Date.now()) return cached.status;
      const [adminDoc, user] = await Promise.all([businessDb.collection("adminUsers").doc(uid).get(), admin.auth().getUser(uid).catch(() => null)]);
      const status = { admin: adminDoc.exists && adminDoc.get("role") !== "editor", disabled: !user || user.disabled };
      owners.set(uid, { until: Date.now() + 60_000, status });
      return status;
    },
    // Claude's client metadata document: https only, no redirects, small, quick. Cached for an hour.
    async fetchClientMetadata(url: string) {
      const cached = clientDocs.get(url);
      if (cached && cached.until > Date.now()) return cached.value;
      const response = await fetch(url, { redirect: "error", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error(`client metadata ${response.status}`);
      const text = await response.text();
      if (text.length > 16_384) throw new Error("client metadata too large");
      const value = JSON.parse(text);
      clientDocs.set(url, { until: Date.now() + 3_600_000, value });
      return value;
    },
    async notify(text: string) {
      if (telegramConfigured()) await sendTelegramMessage(text);
      else logger.warn("Connector alert", { text });
    },
  });
}
