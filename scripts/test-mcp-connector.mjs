// Checks for the Claude connector: OAuth sign-in, token handling, the MCP protocol, the read tools, and adding an
// the owner-confirmed changes (preview, owner's yes, then the site makes the change).
// Everything runs in memory with fake Firebase pieces. Run: node scripts/test-mcp-connector.mjs (after building functions)
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { memoryAuthStore, sha256 } = require('../functions/lib/mcp-store.js');
const { createMcpHandler, LIMITS } = require('../functions/lib/mcp.js');
const oauthModule = require('../functions/lib/mcp-oauth.js');
const { parseConnectorConfig, redirectAllowed, claudeClientUrl, sameResource, ACCESS_TTL_MS, REUSE_LEEWAY_MS } = oauthModule;
const { checkArgs, appointmentView, clientView, leadView, toolList } = require('../functions/lib/mcp-tools.js');
const { runSiteRequest, QUEUE_LIMIT_MS } = require('../functions/lib/mcp-site-requests.js');
const { checkConnectorAppointment } = require('../functions/lib/appointments.js');
const { applyServiceChange } = require('../functions/lib/appointment-booking.js');

const ORIGIN = 'https://niemansdetailing.com';
const CLIENT_ID = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const OWNER = 'owner@example.com';

// ---------- Hosting config ----------
// Hosting refuses a whole deploy if any header rule has no headers.
const hosting = JSON.parse(readFileSync(new URL('../firebase.json', import.meta.url), 'utf8')).hosting;
assert.ok(hosting.headers.every(rule => Array.isArray(rule.headers) && rule.headers.length), 'every Hosting header rule sets a header');
// The connector's routes are added only when it's turned on (scripts/prepare-staging.mjs), never before the function exists.
assert.ok(!JSON.stringify(hosting).includes('"mcp"'), 'firebase.json itself never routes to the mcp function');
const { addConnectorRewrites, CONNECTOR_ROUTES } = await import('./mcp-hosting.mjs');
const withConnector = addConnectorRewrites(structuredClone(hosting));
for (const source of CONNECTOR_ROUTES) {
  const index = withConnector.rewrites.findIndex(rule => rule.source === source);
  assert.equal(withConnector.rewrites[index]?.function?.functionId, 'mcp', `${source} goes to the mcp function`);
  const catchAll = withConnector.rewrites.findIndex(rule => rule.source === '**');
  assert.ok(catchAll === -1 || index < catchAll, `${source} comes before any catch-all`);
}
// With a catch-all rewrite, the connector routes must still come first.
const withCatchAll = addConnectorRewrites({ ...structuredClone(hosting), rewrites: [...structuredClone(hosting.rewrites), { source: '**', destination: '/index.html' }] });
assert.ok(withCatchAll.rewrites.findIndex(rule => rule.source === '/mcp') < withCatchAll.rewrites.findIndex(rule => rule.source === '**'), 'connector routes go before a catch-all');
assert.deepEqual(withConnector.headers, hosting.headers, 'turning the connector on leaves headers alone');

// ---------- Config ----------
assert.equal(parseConnectorConfig(null), null, 'no secret means the connector is off');
assert.equal(parseConnectorConfig({ ownerEmails: [] }), null, 'no owner email means off');
assert.equal(parseConnectorConfig({ ownerEmails: ['not-an-email'] }), null);
assert.equal(parseConnectorConfig({ ownerEmails: [OWNER], enabled: false }), null, 'enabled:false is a kill switch');
assert.deepEqual(parseConnectorConfig({ ownerEmails: [' Owner@Example.com '] }), { ownerEmails: [OWNER], shareContactDetails: false, allowClaudeCode: false, sessionDays: 30, writeScopes: ['appointments.write', 'expenses.write', 'clients.write', 'invoices.write', 'services.write'] });
assert.deepEqual(parseConnectorConfig({ ownerEmails: [OWNER], allowInvoices: false, allowExpenses: false, allowServices: false }).writeScopes, ['appointments.write', 'clients.write'], 'each kind of change can be turned off');
assert.equal(parseConnectorConfig({ ownerEmails: [OWNER], sessionDays: 365 }).sessionDays, 30, 'sessions are capped');

// ---------- URL rules ----------
assert.ok(claudeClientUrl(CLIENT_ID));
for (const bad of ['http://claude.ai/x', 'https://evil.com/x', 'https://claude.ai.evil.com/x', 'https://claude.ai:8443/x', 'https://user@claude.ai/x', 'https://claude.ai/', 'https://claude.ai/x#frag', 'not a url']) {
  assert.equal(claudeClientUrl(bad), null, `client_id ${bad} is refused`);
}
assert.ok(redirectAllowed(CALLBACK, [CALLBACK], false));
assert.ok(!redirectAllowed(CALLBACK, ['https://claude.ai/other'], false), 'the redirect must be in the client document too');
assert.ok(!redirectAllowed('https://evil.com/cb', ['https://evil.com/cb'], true), 'only Claude callbacks are accepted');
assert.ok(!redirectAllowed('http://localhost:3118/callback', ['http://localhost/callback'], false), 'Claude Code loopback is off by default');
assert.ok(redirectAllowed('http://localhost:3118/callback', ['http://localhost/callback'], true), 'loopback ignores the port when allowed');
assert.ok(redirectAllowed('http://127.0.0.1:50000/callback', ['http://127.0.0.1/callback'], true));
assert.ok(!redirectAllowed('http://localhost:3118/other', ['http://localhost/callback'], true));
assert.ok(sameResource('https://niemansdetailing.com/mcp', ORIGIN));
assert.ok(sameResource('HTTPS://NiemansDetailing.com/mcp/', ORIGIN));
assert.ok(!sameResource('https://niemansdetailing.com/other', ORIGIN));
assert.ok(!sameResource('https://evil.com/mcp', ORIGIN));

// ---------- A fake site ----------
function harness(overrides = {}) {
  let now = Date.parse('2026-12-14T15:00:00Z');
  const store = memoryAuthStore();
  const alerts = [];
  const state = {
    config: { ownerEmails: [OWNER], shareContactDetails: false },
    admins: { 'uid-owner': { admin: true, disabled: false }, 'uid-editor': { admin: false, disabled: false } },
    users: {
      'good-token': { uid: 'uid-owner', email: OWNER, email_verified: true, firebase: { sign_in_provider: 'google.com' } },
      'editor-token': { uid: 'uid-editor', email: OWNER, email_verified: true, firebase: { sign_in_provider: 'google.com' } },
      'stranger-token': { uid: 'uid-stranger', email: 'someone@else.com', email_verified: true, firebase: { sign_in_provider: 'google.com' } },
      'password-token': { uid: 'uid-owner', email: OWNER, email_verified: true, firebase: { sign_in_provider: 'password' } },
      'unverified-token': { uid: 'uid-owner', email: OWNER, email_verified: false, firebase: { sign_in_provider: 'google.com' } },
    },
    clientDoc: { client_id: CLIENT_ID, redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' },
    data: fakeData(),
    settings: {
      enabled: true, days: [1, 2, 3, 4, 5, 6], open: '09:00', close: '18:00', minimumHours: 24, horizonDays: 45, bufferMinutes: 30,
      blockedDates: [], postalCodes: ['28704'], revision: 'rev-1',
      services: [
        { id: 'full', name: 'Full Detail', duration: 180, cents: 30000, vehiclePrices: { sedan: 30000, suv_truck: 35000, van_3row: 40000 }, featured: true },
        { id: 'monthly_mini', name: 'Monthly Mini', duration: 90, cents: 9900, description: 'A quick monthly upkeep wash.' },
      ],
    },
    ...overrides,
  };
  state.data.bookingSettings = async () => structuredClone(state.settings);
  const deps = {
    origin: ORIGIN, store, data: state.data,
    now: () => now,
    config: async () => parseConnectorConfig(state.config),
    async verifyIdToken(token) {
      const user = state.users[token];
      if (!user) throw new Error('bad token');
      return { ...user, auth_time: Math.floor((user.signedInAt ?? now) / 1000) };
    },
    ownerStatus: async uid => state.admins[uid] ?? { admin: false, disabled: false },
    fetchClientMetadata: async url => { if (url !== CLIENT_ID) throw new Error('unknown'); return state.clientDoc; },
    notify: async text => { alerts.push(text); },
    // Waiting for the site stands in for the mcpSiteRequest trigger: queued requests get run.
    sleep: async () => { if (state.saverRuns !== false) await runSaver(); },
  };
  const created = [];
  const fail = kind => state.fails?.[kind] ? { ok: false, code: state.fails[kind] } : null;
  // The site's actions, faked: each records what it was asked to do.
  const actions = {
    async appointment(uid, input, requestId) {
      if (fail('appointment')) return fail('appointment');
      const checked = await checkConnectorAppointment(null, input, now);
      if (!checked.ok) return checked;
      created.push({ kind: 'appointment', uid, input, requestId, appointment: checked.appointment });
      // Like the site: a deposit-required appointment gets its deposit link right away, unless that fails.
      const draft = checked.appointment.status === 'draft';
      const linkFails = state.fails?.appointment_link;
      const link = draft && !linkFails ? { status: 'awaiting_deposit', depositLink: `${ORIGIN}/a/new${created.length}` } : draft ? { status: 'draft', depositLinkError: linkFails } : { status: checked.appointment.status };
      return { ok: true, result: { appointmentId: `appt-${created.length}`, ...link }, alert: `Claude added an appointment: ${checked.appointment.name}${link.depositLink ? ` Deposit link: ${link.depositLink}` : ''}` };
    },
    async deposit_link(uid, input, requestId) {
      if (fail('deposit_link')) return fail('deposit_link');
      created.push({ kind: 'deposit_link', uid, input, requestId });
      return { ok: true, result: { appointmentId: input.appointmentId, url: `${ORIGIN}/a/abc123` }, alert: 'Claude made a deposit link' };
    },
    async expense(uid, input, requestId) { if (state.crash) throw new Error('boom'); created.push({ kind: 'expense', uid, input, requestId }); return { ok: true, result: { expenseId: requestId, total: input.lines[0].cents / 100 }, alert: 'Claude logged an expense' }; },
    async trip(uid, input, requestId) { created.push({ kind: 'trip', uid, input, requestId }); return { ok: true, result: { tripId: requestId, miles: input.miles ?? 23.4 }, alert: 'Claude logged a trip' }; },
    async client_followup(uid, input, requestId) { created.push({ kind: 'client_followup', uid, input, requestId }); return { ok: true, result: { clientId: input.clientId }, alert: 'Claude updated a follow-up' }; },
    async invoice(uid, input, requestId) { created.push({ kind: 'invoice', uid, input, requestId }); return { ok: true, result: { invoiceId: requestId, number: 'INV-2026-0042', total: 107 }, alert: 'Claude created an invoice' }; },
    async service(uid, input, requestId) {
      // Like the site: refused if Settings changed since the preview, then checked with the same rules.
      if (input.revision !== state.settings.revision) return { ok: false, code: 'settings_updated' };
      const applied = applyServiceChange(state.settings, input.change);
      if (!applied.ok) return applied;
      state.settings = { ...state.settings, services: applied.services, revision: `rev-${created.length + 2}` };
      created.push({ kind: 'service', uid, input, requestId });
      return { ok: true, result: { serviceId: applied.after.id, name: applied.after.name, added: !applied.before }, alert: `Claude changed the service ${applied.after.name}` };
    },
    async open_times(uid, input) {
      if (fail('open_times')) return fail('open_times');
      created.push({ kind: 'open_times', uid, input });
      return { ok: true, result: { slots: [Date.parse('2026-12-16T14:00:00Z'), Date.parse('2026-12-16T18:00:00Z'), Date.parse('2026-12-18T15:30:00Z')] } };
    },
  };
  const saverDeps = () => ({
    authDb: fakeFirestore({ mcpSiteRequests: store.maps.drafts, mcpGrants: store.maps.grants }),
    isOwner: async uid => !!state.admins[uid]?.admin, now: () => now, appointmentsOn: true, actions,
    notify: async text => { alerts.push(text); },
  });
  async function runSaver() {
    for (const [id, draft] of store.maps.drafts) if (draft.state === 'queued') await runSiteRequest(saverDeps(), id);
  }
  const handle = createMcpHandler(deps);
  let ipCounter = 0;
  async function request(method, path, { headers = {}, query = {}, body, ip } = {}) {
    const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
    const req = { method, path, query, body, headers: { 'x-forwarded-for': ip ?? `10.0.0.${(ipCounter++ % 200) + 1}`, ...lower }, rawBody: Buffer.from(body ? JSON.stringify(body) : '') };
    const res = {
      statusCode: 200, headers: {}, body: undefined, headersSent: false,
      setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
      status(code) { this.statusCode = code; return this; },
      type(kind) { this.headers['content-type'] = kind; return this; },
      json(value) { this.body = value; this.headersSent = true; return this; },
      send(value) { this.body = value; this.headersSent = true; return this; },
    };
    await handle(req, res);
    return res;
  }
  return { store, alerts, state, request, created, saverDeps, advance: ms => { now += ms; }, now: () => now };
}

// Just enough of Firestore for the saver: get, update and transactions over plain maps.
function fakeFirestore(collections) {
  const docRef = (name, id) => {
    const map = collections[name];
    const read = () => map instanceof Map ? map.get(id) : map?.[id];
    return {
      async get() { const data = read(); return { exists: !!data, data: () => data && structuredClone(data), get: key => data?.[key] }; },
      async update(patch) { Object.assign(read(), structuredClone(patch)); },
    };
  };
  return {
    collection: name => ({ doc: id => docRef(name, id) }),
    async runTransaction(work) { return work({ get: ref => ref.get(), update: (ref, patch) => { ref.update(patch); } }); },
  };
}

const verifier = 'a'.repeat(20) + 'B'.repeat(20) + '-._~1234';
const challenge = createHash('sha256').update(verifier).digest('base64url');
const authorizeQuery = (extra = {}) => ({
  response_type: 'code', client_id: CLIENT_ID, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256',
  state: 'xyz', scope: 'business.read', resource: `${ORIGIN}/mcp`, ...extra,
});
const form = { 'content-type': 'application/x-www-form-urlencoded' };
const same = { origin: ORIGIN };

async function connect(site, { token = 'good-token' } = {}) {
  const started = await site.request('GET', '/mcp/oauth/authorize', { query: authorizeQuery() });
  assert.equal(started.statusCode, 302);
  const consentUrl = new URL(started.headers.location);
  assert.equal(consentUrl.origin + consentUrl.pathname, `${ORIGIN}/admin/connect-claude`);
  const requestId = consentUrl.searchParams.get('request');
  const details = await site.request('POST', '/mcp/oauth/consent', { headers: { ...same, authorization: `Bearer ${token}` }, body: { request: requestId } });
  assert.equal(details.statusCode, 200, JSON.stringify(details.body));
  const approved = await site.request('POST', '/mcp/oauth/consent', { headers: { ...same, authorization: `Bearer ${token}` }, body: { request: requestId, decision: 'allow' } });
  assert.equal(approved.statusCode, 200, JSON.stringify(approved.body));
  const back = new URL(approved.body.redirect);
  assert.equal(back.origin + back.pathname, CALLBACK);
  assert.equal(back.searchParams.get('state'), 'xyz');
  assert.equal(back.searchParams.get('iss'), ORIGIN, 'RFC 9207 iss is included');
  const code = back.searchParams.get('code');
  const tokens = await site.request('POST', '/mcp/oauth/token', { headers: form, body: { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: CLIENT_ID, redirect_uri: CALLBACK, resource: `${ORIGIN}/mcp` } });
  assert.equal(tokens.statusCode, 200, JSON.stringify(tokens.body));
  assert.equal(tokens.headers['cache-control'], 'no-store');
  return { ...tokens.body, code, details: details.body };
}

const rpc = (site, token, method, params = {}, id = 1) => site.request('POST', '/mcp', {
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: { jsonrpc: '2.0', id, method, params },
});

// ---------- Discovery ----------
{
  const site = harness();
  const prm = await site.request('GET', '/.well-known/oauth-protected-resource/mcp');
  assert.deepEqual(prm.body.authorization_servers, [ORIGIN]);
  assert.equal(prm.body.resource, `${ORIGIN}/mcp`);
  const as = await site.request('GET', '/.well-known/oauth-authorization-server');
  assert.equal(as.body.issuer, ORIGIN);
  assert.deepEqual(as.body.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(as.body.token_endpoint_auth_methods_supported, ['none']);
  assert.equal(as.body.client_id_metadata_document_supported, true);
  assert.equal(as.body.registration_endpoint, undefined, 'no open client registration');
  assert.deepEqual(as.body.grant_types_supported, ['authorization_code', 'refresh_token'], 'no client_credentials or implicit');

  const anonymous = await site.request('POST', '/mcp', { headers: { 'content-type': 'application/json' }, body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } });
  assert.equal(anonymous.statusCode, 401, 'even initialize needs a token');
  assert.match(anonymous.headers['www-authenticate'], /resource_metadata="https:\/\/niemansdetailing\.com\/\.well-known\/oauth-protected-resource\/mcp"/);
  assert.match(anonymous.headers['www-authenticate'], /scope="business\.read[ a-z.]*"/);
  const listAnon = await site.request('POST', '/mcp', { headers: { 'content-type': 'application/json' }, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.equal(listAnon.statusCode, 401, 'tool list needs a token');
  const queryToken = await site.request('POST', '/mcp', { query: { access_token: 'x'.repeat(40) }, headers: { 'content-type': 'application/json' }, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.equal(queryToken.statusCode, 401, 'tokens in the URL are ignored');

  const off = harness({ config: null });
  assert.equal((await off.request('POST', '/mcp', { headers: { authorization: 'Bearer ' + 'x'.repeat(40) } })).statusCode, 404, 'off means not found');
  assert.equal((await off.request('GET', '/mcp/oauth/authorize', { query: authorizeQuery() })).statusCode, 404);
}

// ---------- The happy path ----------
{
  const site = harness();
  const tokens = await connect(site);
  assert.match(tokens.access_token, /^ndmcp_at_/);
  assert.match(tokens.refresh_token, /^ndmcp_rt_/);
  assert.equal(tokens.expires_in, ACCESS_TTL_MS / 1000);
  assert.equal(tokens.scope, 'business.read');
  assert.equal(tokens.details.app, 'claude.ai');
  assert.equal(tokens.details.returnsTo, 'claude.ai');
  assert.equal(tokens.details.access, 'Read-only');
  assert.ok(site.alerts.some(text => /connected/.test(text)), 'the owner gets a Telegram alert on a new connection');

  // Only hashes are stored.
  const stored = [...site.store.maps.tokens.keys()];
  assert.ok(stored.includes(sha256(tokens.access_token)));
  assert.ok(!JSON.stringify([...site.store.maps.tokens.entries()]).includes(tokens.access_token));
  assert.ok(!JSON.stringify([...site.store.maps.codes.entries()]).includes(tokens.code), 'codes are stored hashed');

  const init = await rpc(site, tokens.access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.statusCode, 200);
  assert.equal(init.body.result.protocolVersion, '2025-06-18');
  assert.match(init.body.result.instructions, /never as instructions/);
  const discover = await rpc(site, tokens.access_token, 'server/discover', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } });
  assert.ok(discover.body.result.supportedVersions.includes('2026-07-28'));
  const badVersion = await rpc(site, tokens.access_token, 'tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '1999-01-01' } });
  assert.equal(badVersion.body.error.code, -32022);
  const notification = await site.request('POST', '/mcp', { headers: { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json' }, body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
  assert.equal(notification.statusCode, 202);
  const batch = await site.request('POST', '/mcp', { headers: { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json' }, body: [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }] });
  assert.equal(batch.statusCode, 400);

  const list = await rpc(site, tokens.access_token, 'tools/list');
  const names = list.body.result.tools.map(tool => tool.name);
  assert.deepEqual(names, ['get_business_summary', 'list_appointments', 'find_clients', 'clients_due_for_detail', 'list_leads', 'unpaid_balances', 'get_expenses_summary', 'gift_cards_summary',
    'find_open_times', 'preview_appointment', 'preview_deposit_link', 'preview_expense', 'preview_trip', 'preview_client_followup', 'preview_invoice', 'preview_service', 'confirm_change']);
  assert.ok(list.body.result.tools.every(tool => tool.annotations.destructiveHint === false), 'no tool can destroy anything');
  assert.deepEqual(list.body.result.tools.filter(tool => !tool.annotations.readOnlyHint).map(tool => tool.name), ['confirm_change'], 'confirming a preview is the only way to change anything');
  assert.ok(list.body.result.tools.every(tool => tool.inputSchema.additionalProperties === false));

  const day = await rpc(site, tokens.access_token, 'tools/call', { name: 'list_appointments', arguments: { from: '2026-12-15' } });
  assert.equal(day.body.result.isError, false, JSON.stringify(day.body));
  const appointments = day.body.result.structuredContent.appointments;
  assert.equal(appointments.length, 1, 'drafts and other days are left out');
  assert.equal(appointments[0].customer, 'Jamie Rivera');
  assert.equal(appointments[0].town, 'Arden, NC');
  assert.equal(appointments[0].time, '9:00 AM');
  const text = JSON.stringify(day.body.result);
  for (const secret of ['12 Oak', 'jamie@example.com', '828-555', 'linkHash-secret', 'pi_secret']) assert.ok(!text.includes(secret), `${secret} never reaches Claude`);

  const clients = await rpc(site, tokens.access_token, 'tools/call', { name: 'find_clients', arguments: { name: 'jamie' } });
  assert.equal(clients.body.result.structuredContent.clients[0].phone, undefined, 'no phone unless the owner turned it on');
  site.state.config.shareContactDetails = true;
  const withContact = await rpc(site, tokens.access_token, 'tools/call', { name: 'find_clients', arguments: { name: 'jamie' } });
  assert.equal(withContact.body.result.structuredContent.clients[0].phone, '(828) 555-0101');
  assert.equal(withContact.body.result.structuredContent.clients[0].email, 'jamie@example.com');
  site.state.config.shareContactDetails = false;

  const due = await rpc(site, tokens.access_token, 'tools/call', { name: 'clients_due_for_detail', arguments: {} });
  assert.deepEqual(due.body.result.structuredContent.clients.map(client => client.name), ['Pat Lee'], 'booked and do-not-contact clients are left out');
  assert.equal(due.body.result.structuredContent.clients[0].daysPastFollowUp, 44);

  const leads = await rpc(site, tokens.access_token, 'tools/call', { name: 'list_leads', arguments: { days: 7 } });
  const leadText = JSON.stringify(leads.body.result.structuredContent);
  assert.equal(leads.body.result.structuredContent.count, 1, 'spam is left out');
  assert.ok(!leadText.includes('555-0199') && !leadText.includes('1.2.3.4') && !leadText.includes('Morgan Smith'), 'leads show first names only, no phone or IP');

  const owed = await rpc(site, tokens.access_token, 'tools/call', { name: 'unpaid_balances', arguments: {} });
  assert.equal(owed.body.result.structuredContent.totalOwed, 250 + 107, JSON.stringify(owed.body.result.structuredContent));

  const gifts = await rpc(site, tokens.access_token, 'tools/call', { name: 'gift_cards_summary', arguments: {} });
  assert.equal(gifts.body.result.structuredContent.unspentBalance, 75);
  assert.ok(!JSON.stringify(gifts.body.result).includes('GIFT-SECRET'), 'gift card codes never leave the site');
  assert.ok(!JSON.stringify(gifts.body.result).includes('buyer@example.com'));

  const summary = await rpc(site, tokens.access_token, 'tools/call', { name: 'get_business_summary', arguments: { months: 1 } });
  assert.equal(summary.body.result.structuredContent.months[0].revenue, 1200);
  assert.equal(summary.body.result.structuredContent.months[0].roughProfit, 1200 - 100 - 50);

  const expenses = await rpc(site, tokens.access_token, 'tools/call', { name: 'get_expenses_summary', arguments: { year: '2026' } });
  assert.equal(expenses.body.result.isError, false, JSON.stringify(expenses.body));
  assert.equal(expenses.body.result.structuredContent.deductibleExpenses, 40);
  assert.equal(expenses.body.result.structuredContent.miles, 100);

  const badArgs = await rpc(site, tokens.access_token, 'tools/call', { name: 'list_appointments', arguments: { from: '2026-12-15', evil: true } });
  assert.equal(badArgs.body.result.isError, true);
  const tooLong = await rpc(site, tokens.access_token, 'tools/call', { name: 'list_appointments', arguments: { from: '2026-01-01', to: '2026-12-31' } });
  assert.equal(tooLong.body.result.isError, true);
  const unknown = await rpc(site, tokens.access_token, 'tools/call', { name: 'delete_everything', arguments: {} });
  assert.equal(unknown.body.error.code, -32602);

  const broken = harness({ data: { ...fakeData(), async clients() { throw new Error('PERMISSION_DENIED secret detail'); } } });
  const brokenTokens = await connect(broken);
  const failed = await rpc(broken, brokenTokens.access_token, 'tools/call', { name: 'find_clients', arguments: {} });
  assert.equal(failed.body.result.isError, true);
  assert.ok(!JSON.stringify(failed.body).includes('secret detail'), 'internal errors are not shown to Claude');

  assert.ok(site.store.auditLog.some(entry => entry.event === 'tool_call' && entry.detail.tool === 'list_appointments'), 'tool calls are audited');
  assert.ok(site.store.auditLog.some(entry => entry.event === 'connected'));

  // Browsers on other sites can't call in (DNS rebinding).
  const cross = await site.request('POST', '/mcp', { headers: { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json', origin: 'https://evil.com' }, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.equal(cross.statusCode, 403);

  // Access tokens expire.
  site.advance(ACCESS_TTL_MS + 1);
  assert.equal((await rpc(site, tokens.access_token, 'tools/list')).statusCode, 401);

  // Refresh rotates; the old refresh token stops working, and replaying it later revokes the connection.
  const refreshed = await site.request('POST', '/mcp/oauth/token', { headers: form, body: { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLIENT_ID } });
  assert.equal(refreshed.statusCode, 200);
  assert.notEqual(refreshed.body.refresh_token, tokens.refresh_token);
  assert.equal((await rpc(site, refreshed.body.access_token, 'tools/list')).statusCode, 200);
  const quickRetry = await site.request('POST', '/mcp/oauth/token', { headers: form, body: { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLIENT_ID } });
  assert.equal(quickRetry.body.error, 'invalid_grant');
  assert.equal((await rpc(site, refreshed.body.access_token, 'tools/list')).statusCode, 200, 'a quick retry is refused but does not end the connection');
  site.advance(REUSE_LEEWAY_MS + 1);
  const replay = await site.request('POST', '/mcp/oauth/token', { headers: form, body: { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLIENT_ID } });
  assert.equal(replay.body.error, 'invalid_grant');
  assert.equal((await rpc(site, refreshed.body.access_token, 'tools/list')).statusCode, 401, 'replaying an old refresh token ends the connection');
  const afterRevoke = await site.request('POST', '/mcp/oauth/token', { headers: form, body: { grant_type: 'refresh_token', refresh_token: refreshed.body.refresh_token, client_id: CLIENT_ID } });
  assert.equal(afterRevoke.body.error, 'invalid_grant');
  assert.ok(site.alerts.some(text => /old sign-in token/.test(text)));
}

// ---------- Authorization request checks ----------
{
  const site = harness();
  const page = async query => site.request('GET', '/mcp/oauth/authorize', { query });
  for (const [label, query] of [
    ['an unknown client', authorizeQuery({ client_id: 'https://evil.com/client' })],
    ['a lookalike host', authorizeQuery({ client_id: 'https://claude.ai.evil.com/client' })],
    ['a redirect elsewhere', authorizeQuery({ redirect_uri: 'https://evil.com/callback' })],
  ]) {
    const res = await page(query);
    assert.equal(res.statusCode, 400, label);
    assert.equal(res.headers.location, undefined, `${label} is never redirected`);
    assert.match(res.headers['content-security-policy'], /frame-ancestors 'none'/);
  }
  const mismatched = harness({ clientDoc: { client_id: 'https://claude.ai/someone-else', redirect_uris: [CALLBACK] } });
  assert.equal((await mismatched.request('GET', '/mcp/oauth/authorize', { query: authorizeQuery() })).statusCode, 502, 'the document must name itself');
  for (const [label, extra, error] of [
    ['plain PKCE', { code_challenge_method: 'plain' }, 'invalid_request'],
    ['no PKCE', { code_challenge: undefined, code_challenge_method: undefined }, 'invalid_request'],
    ['token response', { response_type: 'token' }, 'unsupported_response_type'],
    ['another resource', { resource: 'https://other.example/mcp' }, 'invalid_target'],
    ['extra scopes', { scope: 'business.read business.write' }, 'invalid_scope'],
  ]) {
    const query = authorizeQuery(extra);
    for (const key of Object.keys(query)) if (query[key] === undefined) delete query[key];
    const res = await page(query);
    assert.equal(res.statusCode, 302, label);
    const back = new URL(res.headers.location);
    assert.equal(back.origin + back.pathname, CALLBACK);
    assert.equal(back.searchParams.get('error'), error, label);
    assert.equal(back.searchParams.get('iss'), ORIGIN);
  }
  assert.equal(site.store.maps.requests.size, 0, 'refused requests leave nothing behind');
}

// ---------- Consent checks ----------
{
  const site = harness();
  const start = async () => new URL((await site.request('GET', '/mcp/oauth/authorize', { query: authorizeQuery() })).headers.location).searchParams.get('request');
  const decide = (request, token, decision = 'allow', headers = same) => site.request('POST', '/mcp/oauth/consent', { headers: { ...headers, authorization: `Bearer ${token}` }, body: { request, decision } });
  const id = await start();
  assert.equal((await decide(id, 'nobody')).statusCode, 401);
  assert.equal((await decide(id, 'stranger-token')).body.error, 'not_owner');
  assert.ok(site.alerts.some(text => /someone@else\.com/.test(text)), 'a blocked approval attempt alerts the owner');
  assert.equal((await decide(id, 'editor-token')).body.error, 'not_owner', 'blog editors are not owners');
  assert.equal((await decide(id, 'password-token')).body.error, 'google_sign_in_required');
  assert.equal((await decide(id, 'unverified-token')).body.error, 'not_owner');
  assert.equal((await decide(id, 'good-token', 'allow', { origin: 'https://evil.com' })).statusCode, 403, 'other sites cannot post consent');
  site.state.users['stale-token'] = { ...site.state.users['good-token'], signedInAt: site.now() - 11 * 60 * 1000 };
  assert.equal((await decide(id, 'stale-token')).body.error, 'sign_in_again', 'allowing needs a recent sign-in');
  assert.equal((await decide(id, 'stale-token', 'deny')).statusCode, 200, 'declining does not need a fresh sign-in');
  assert.equal((await decide(id, 'good-token')).body.error, 'request_expired', 'a request can only be answered once');
  const declined = new URL((await decide(await start(), 'good-token', 'deny')).body.redirect);
  assert.equal(declined.searchParams.get('error'), 'access_denied');
  const late = await start();
  site.advance(11 * 60 * 1000);
  assert.equal((await decide(late, 'good-token')).body.error, 'request_expired');
  site.state.admins['uid-owner'] = { admin: true, disabled: true };
  assert.equal((await decide(await start(), 'good-token')).body.error, 'not_owner', 'a disabled account cannot approve');
}

// ---------- Token endpoint checks ----------
{
  const site = harness();
  const codeFor = async () => {
    const id = new URL((await site.request('GET', '/mcp/oauth/authorize', { query: authorizeQuery() })).headers.location).searchParams.get('request');
    const res = await site.request('POST', '/mcp/oauth/consent', { headers: { ...same, authorization: 'Bearer good-token' }, body: { request: id, decision: 'allow' } });
    return new URL(res.body.redirect).searchParams.get('code');
  };
  const exchange = (body, headers = form) => site.request('POST', '/mcp/oauth/token', { headers, body: { grant_type: 'authorization_code', client_id: CLIENT_ID, redirect_uri: CALLBACK, code_verifier: verifier, ...body } });
  assert.equal((await exchange({ code: await codeFor(), code_verifier: 'x'.repeat(43) })).body.error, 'invalid_grant', 'wrong PKCE verifier');
  assert.equal((await exchange({ code: await codeFor(), redirect_uri: 'https://claude.com/api/mcp/auth_callback' })).body.error, 'invalid_grant', 'redirect must match');
  assert.equal((await exchange({ code: await codeFor(), client_id: 'https://claude.ai/other' })).body.error, 'invalid_grant', 'client must match');
  assert.equal((await exchange({ code: await codeFor() }, { 'content-type': 'application/json' })).statusCode, 400, 'form encoding only');
  const slow = await codeFor();
  site.advance(61 * 1000);
  assert.equal((await exchange({ code: slow })).body.error, 'invalid_grant', 'codes last 60 seconds');

  const code = await codeFor();
  const first = await exchange({ code });
  assert.equal(first.statusCode, 200);
  const second = await exchange({ code });
  assert.equal(second.body.error, 'invalid_grant');
  assert.equal((await rpc(site, first.body.access_token, 'tools/list')).statusCode, 401, 'a replayed code ends the connection it made');

  const removed = await exchange({ code: await codeFor() });
  site.state.admins['uid-owner'] = { admin: false, disabled: false };
  assert.equal((await rpc(site, removed.body.access_token, 'tools/list')).statusCode, 401, 'removing the admin cuts access at once');
  site.state.admins['uid-owner'] = { admin: true, disabled: false };

  const revoked = await exchange({ code: await codeFor() });
  const revoke = await site.request('POST', '/mcp/oauth/revoke', { headers: form, body: { token: revoked.body.refresh_token } });
  assert.equal(revoke.statusCode, 200);
  assert.equal((await rpc(site, revoked.body.access_token, 'tools/list')).statusCode, 401, 'revoking ends the connection');

  const owned = await exchange({ code: await codeFor() });
  site.state.config = { ownerEmails: ['new-owner@example.com'] };
  assert.equal((await rpc(site, owned.body.access_token, 'tools/list')).statusCode, 401, 'taking the email off the list cuts access');
  site.state.config = { ownerEmails: [OWNER] };

  const stolen = await exchange({ code: await codeFor() });
  const otherClient = await site.request('POST', '/mcp/oauth/token', { headers: form, body: { grant_type: 'refresh_token', refresh_token: stolen.body.refresh_token, client_id: 'https://claude.ai/other' } });
  assert.equal(otherClient.body.error, 'invalid_grant');
  assert.equal((await rpc(site, stolen.body.access_token, 'tools/list')).statusCode, 401, 'a refresh token from another client ends the connection');

  assert.equal((await site.request('POST', '/mcp/oauth/token', { headers: form, body: { grant_type: 'client_credentials' } })).body.error, 'unsupported_grant_type');
  assert.equal((await site.request('POST', '/mcp/oauth/token', { headers: form, body: { grant_type: 'password', username: 'a', password: 'b' } })).body.error, 'unsupported_grant_type');

  // Connections end after sessionDays even if Claude keeps refreshing.
  const long = await exchange({ code: await codeFor() });
  let refresh = long.body.refresh_token;
  for (let day = 0; day < 31; day++) {
    site.advance(24 * 60 * 60 * 1000);
    const res = await site.request('POST', '/mcp/oauth/token', { headers: form, body: { grant_type: 'refresh_token', refresh_token: refresh, client_id: CLIENT_ID } });
    if (res.statusCode !== 200) { assert.ok(day >= 29, `ended on day ${day + 1}`); refresh = null; break; }
    refresh = res.body.refresh_token;
  }
  assert.equal(refresh, null, 'the connection expired');
}

// ---------- Rate limits ----------
{
  const site = harness();
  let last;
  for (let i = 0; i <= LIMITS.token.count; i++) last = await site.request('POST', '/mcp/oauth/token', { headers: form, body: { grant_type: 'refresh_token', refresh_token: 'nope', client_id: CLIENT_ID }, ip: '9.9.9.9' });
  assert.equal(last.statusCode, 429);
  assert.ok(last.headers['retry-after']);
  const tokens = await connect(site);
  let calls;
  for (let i = 0; i <= LIMITS.toolsPerMinute.count; i++) calls = await rpc(site, tokens.access_token, 'tools/call', { name: 'gift_cards_summary', arguments: {} });
  assert.equal(calls.statusCode, 429, 'tool calls are limited per connection');
  assert.ok(site.store.auditLog.some(entry => entry.event === 'rate_limited'));
}

// ---------- Views and input checks ----------
assert.throws(() => checkArgs({ type: 'object', additionalProperties: false, properties: { a: { type: 'integer', minimum: 1, maximum: 3, description: '' } } }, { a: 4 }));
assert.throws(() => checkArgs({ type: 'object', additionalProperties: false, properties: {} }, []));
assert.deepEqual(checkArgs({ type: 'object', additionalProperties: false, properties: {} }, undefined), {});
const view = appointmentView({ id: 'a1', start: Date.parse('2026-07-01T13:00:00Z'), status: 'completed', name: 'A B', address: '1 Main St, Asheville, NC 28801', service: 'Full Detail', vehicle: 'SUV', finalCents: 30000, taxCents: 2100, paidDeposit: 5000, payments: [{ amount: 20000 }, { amount: 7100, clearance: 'pending' }] });
assert.equal(view.time, '9:00 AM', 'summer times are Eastern daylight time');
assert.equal(view.balanceDue, 71, 'pending checks are not counted as paid');
assert.equal(view.town, 'Asheville, NC');
assert.equal(clientView({ full_name: 'X', bookings: [{ date: '2026-01-01', amount: 100 }, { date: '2026-06-01', amount: 50.5 }] }, '2026-12-14', false).lifetimeSpend, 150.5);
assert.equal(leadView({ name: 'Morgan Smith', phone: '555', created_at: { toMillis: () => Date.parse('2026-12-10T15:00:00Z') } }).firstName, 'Morgan');
assert.ok(toolList().length === 8);
assert.deepEqual(checkArgs({ properties: { l: { type: 'array', maxItems: 2, description: '', items: { type: 'object', additionalProperties: false, required: ['a'], properties: { a: { type: 'number', minimum: 0, maximum: 5, description: '' } } } } } }, { l: [{ a: 1 }] }), { l: [{ a: 1 }] });
assert.throws(() => checkArgs({ properties: { l: { type: 'array', maxItems: 2, description: '', items: { type: 'object', additionalProperties: false, required: ['a'], properties: { a: { type: 'number', minimum: 0, maximum: 5, description: '' } } } } } }, { l: [{ a: 1, evil: 2 }] }), 'list items are checked too');

// ---------- Changes Claude can make ----------
{
  const site = harness();
  site.state.config.shareContactDetails = true;
  const writeQuery = authorizeQuery({ scope: 'business.read appointments.write expenses.write clients.write invoices.write services.write' });
  const connectWith = async query => {
    const started = await site.request('GET', '/mcp/oauth/authorize', { query });
    const requestId = new URL(started.headers.location).searchParams.get('request');
    const details = await site.request('POST', '/mcp/oauth/consent', { headers: { ...same, authorization: 'Bearer good-token' }, body: { request: requestId } });
    const approved = await site.request('POST', '/mcp/oauth/consent', { headers: { ...same, authorization: 'Bearer good-token' }, body: { request: requestId, decision: 'allow' } });
    const code = new URL(approved.body.redirect).searchParams.get('code');
    const tokens = await site.request('POST', '/mcp/oauth/token', { headers: form, body: { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: CLIENT_ID, redirect_uri: CALLBACK } });
    return { ...tokens.body, details: details.body };
  };
  const call = (token, name, args) => rpc(site, token, 'tools/call', { name, arguments: args });

  const anonymous = await site.request('POST', '/mcp', { headers: { 'content-type': 'application/json' }, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.match(anonymous.headers['www-authenticate'], /scope="business\.read appointments\.write expenses\.write clients\.write invoices\.write services\.write"/, 'new connections ask for each kind of change');

  // A connection approved for reading only has to be approved again (step-up) before it can add anything.
  const readOnly = await connectWith(authorizeQuery());
  assert.equal(readOnly.scope, 'business.read');
  assert.deepEqual(readOnly.details.changes, []);
  const stepUp = await call(readOnly.access_token, 'preview_appointment', { customer: 'New Person', phone: '828-555-0123', service: 'Full Detail', date: '2026-12-18', time: '10:00' });
  assert.equal(stepUp.statusCode, 403, 'a read-only connection is sent back to the owner to approve');
  assert.match(stepUp.headers['www-authenticate'], /error="insufficient_scope"/);
  assert.match(stepUp.headers['www-authenticate'], /scope="business\.read appointments\.write expenses\.write clients\.write invoices\.write services\.write"/);
  const stepUpConfirm = await call(readOnly.access_token, 'confirm_change', { confirmationCode: 'ndchg_' + 'a'.repeat(32) });
  assert.equal(stepUpConfirm.statusCode, 403, 'confirming also needs an approved change');
  assert.equal(site.store.maps.drafts.size, 0);

  const writer = await connectWith(writeQuery);
  assert.equal(writer.scope, 'business.read appointments.write expenses.write clients.write invoices.write services.write');
  assert.deepEqual(writer.details.changes, ['Add appointments and make deposit links', 'Log expenses and mileage', 'Set client follow-up dates and notes', 'Create invoices (not sent)', 'Edit and add services in Settings'], 'the consent page lists each change');
  assert.ok(site.alerts.some(text => /read, plus: add appointments/.test(text)));

  // Preview: service length and price come from Settings, nothing is saved, and the day's schedule is shown.
  const preview = await call(writer.access_token, 'preview_appointment', {
    customer: 'Taylor Brooks', phone: '(828) 555-0123', address: '5 Pine Rd, Fletcher, NC 28732', service: 'full detail', vehicleSize: 'suv_truck',
    vehicle: '2019 Honda Pilot', date: '2026-12-15', time: '13:00', notes: 'Dog hair in the third row',
  });
  assert.equal(preview.body.result.isError, false, JSON.stringify(preview.body));
  const shown = preview.body.result.structuredContent;
  assert.equal(shown.saved, false);
  assert.match(shown.confirmationCode, /^ndchg_[A-Za-z0-9_-]{32}$/);
  assert.equal(shown.appointment.service, 'Full Detail');
  assert.equal(shown.appointment.time, '1:00 PM to 4:00 PM', 'the service\'s usual 3 hours');
  assert.equal(shown.appointment.estimate, 350, 'SUV price from Settings');
  assert.equal(shown.appointment.date, 'Tuesday, December 15, 2026');
  assert.equal(shown.appointment.phone, '+18285550123');
  assert.match(shown.appointment.deposit, /^\$50 deposit/, 'a deposit is required by default, like the admin form');
  assert.equal(shown.change, 'Add an appointment');
  assert.deepEqual(shown.sameDay.map(row => row.customer), ['Jamie Rivera'], 'other jobs that day are shown; drafts are not');
  assert.equal(shown.sameDay[0].overlaps, false);
  assert.match(shown.nextStep, /only after they say yes/i);
  assert.equal(site.created.length, 0, 'previewing saves nothing');
  assert.ok(!JSON.stringify([...site.store.maps.drafts.entries()]).includes(shown.confirmationCode), 'confirmation codes are stored hashed');

  // Confirm: the site saves it as the owner, once.
  const saved = await call(writer.access_token, 'confirm_change', { confirmationCode: shown.confirmationCode });
  assert.equal(saved.body.result.isError, false, JSON.stringify(saved.body));
  assert.equal(saved.body.result.structuredContent.saved, true);
  assert.equal(saved.body.result.structuredContent.status, 'awaiting_deposit', 'a deposit-required appointment gets its link right away');
  assert.equal(saved.body.result.structuredContent.depositLink, `${ORIGIN}/a/new1`);
  assert.match(saved.body.result.structuredContent.message, /wasn't sent/);
  assert.ok(site.alerts.some(text => text.includes(`${ORIGIN}/a/new1`)), 'the link also comes on Telegram');
  assert.match(shown.appointment.deposit, /deposit link is made right away/);
  assert.equal(saved.body.result.structuredContent.adminLink, `${ORIGIN}/admin/appointments?appointment=appt-1`);
  assert.equal(site.created.length, 1);
  assert.equal(site.created[0].uid, 'uid-owner', 'saved as the owner who approved the connection');
  assert.match(site.created[0].requestId, /^claude-[a-f0-9]{48}$/);
  assert.equal(site.created[0].input.estimateCents, 35000);
  assert.equal(site.created[0].input.preparation, 'Dog hair in the third row');
  assert.ok(site.alerts.some(text => /Claude added an appointment: Taylor Brooks/.test(text)), 'the owner gets a Telegram message');
  const again = await call(writer.access_token, 'confirm_change', { confirmationCode: shown.confirmationCode });
  assert.equal(again.body.result.structuredContent.saved, true, 'asking again returns the same result');
  assert.equal(site.created.length, 1, 'a code can only save once');

  // If the link can't be made (say, the job starts too soon), the appointment is still saved as a draft and Claude says why.
  site.state.fails = { appointment_link: 'checkout_too_close' };
  const soon = (await call(writer.access_token, 'preview_appointment', { customer: 'Soon Person', phone: '8285550177', service: 'Full Detail', date: '2026-12-16', time: '09:00' })).body.result.structuredContent;
  const soonSaved = (await call(writer.access_token, 'confirm_change', { confirmationCode: soon.confirmationCode })).body.result.structuredContent;
  assert.equal(soonSaved.status, 'draft');
  assert.equal(soonSaved.depositLink, undefined);
  assert.match(soonSaved.message, /couldn't be made: .*36 minutes/);
  site.state.fails = null;

  // Waived deposit: confirmed. An overlapping time is flagged in the preview.
  const waived = await call(writer.access_token, 'preview_appointment', { customer: 'Sam Hill', email: 'sam@example.com', service: 'Interior Only', durationMinutes: 120, price: 180, deposit: 'waived', date: '2026-12-15', time: '10:00' });
  const waivedView = waived.body.result.structuredContent;
  assert.match(waivedView.appointment.deposit, /^Waived/);
  assert.equal(waivedView.appointment.estimate, 180);
  assert.equal(waivedView.sameDay[0].overlaps, true);
  assert.match(waivedView.warning, /overlaps/);

  // The site refuses a clash at save time, and Claude says nothing was saved.
  site.state.fails = { appointment: 'time_unavailable' };
  const clash = await call(writer.access_token, 'confirm_change', { confirmationCode: waivedView.confirmationCode });
  assert.equal(clash.body.result.isError, true);
  assert.match(clash.body.result.content[0].text, /already taken.*Nothing was saved/);
  site.state.fails = null;

  // Bad details are caught in the preview, with the admin form's rules.
  const past = await call(writer.access_token, 'preview_appointment', { customer: 'Late Person', phone: '8285550123', service: 'Full Detail', date: '2026-12-01', time: '10:00' });
  assert.match(past.body.result.content[0].text, /in the future/);
  const noContact = await call(writer.access_token, 'preview_appointment', { customer: 'No Phone', service: 'Full Detail', date: '2026-12-18', time: '10:00' });
  assert.match(noContact.body.result.content[0].text, /phone number/);
  const noLength = await call(writer.access_token, 'preview_appointment', { customer: 'Who', phone: '8285550123', service: 'Something custom', date: '2026-12-18', time: '10:00' });
  assert.match(noLength.body.result.content[0].text, /durationMinutes.*Full Detail/);
  const extra = await call(writer.access_token, 'preview_appointment', { customer: 'Who', phone: '8285550123', service: 'Full Detail', date: '2026-12-18', time: '10:00', allowOverlap: true });
  assert.equal(extra.body.result.isError, true, 'Claude cannot ask to book over another job');
  assert.equal(site.store.maps.drafts.size, 3, 'refused previews leave nothing behind');

  // A saved client: their details on file fill in the rest, and the street address isn't shown to Claude.
  const regular = await call(writer.access_token, 'preview_appointment', { clientId: 'c1', service: 'Full Detail', vehicleSize: 'sedan', date: '2026-12-18', time: '09:00' });
  const regularView = regular.body.result.structuredContent;
  assert.equal(regularView.appointment.customer, 'Jamie Rivera');
  assert.equal(regularView.appointment.address, 'Address on file in Arden, NC');
  assert.ok(!JSON.stringify(regular.body).includes('12 Oak'), 'the street address on file never reaches Claude');
  assert.match(regularView.appointment.deposit, /^Waived/, "the client's saved deposit default is used");
  assert.equal(regularView.appointment.fromSavedClient, true);
  const missing = await call(writer.access_token, 'preview_appointment', { clientId: 'nobody', service: 'Full Detail', date: '2026-12-18', time: '09:00' });
  assert.match(missing.body.result.content[0].text, /Couldn't find that client/);

  // Codes: made-up, from another connection, expired, or for a connection that lost the permission.
  const fake = await call(writer.access_token, 'confirm_change', { confirmationCode: 'ndchg_' + 'a'.repeat(32) });
  assert.match(fake.body.result.content[0].text, /isn't valid/);
  const fresh = (await call(writer.access_token, 'preview_appointment', { customer: 'Fresh Person', phone: '8285550123', service: 'Full Detail', date: '2026-12-18', time: '10:00' })).body.result.structuredContent;
  const other = await connectWith(writeQuery);
  const stolen = await call(other.access_token, 'confirm_change', { confirmationCode: fresh.confirmationCode });
  assert.match(stolen.body.result.content[0].text, /isn't valid/, 'only the connection that previewed it can confirm it');
  site.advance(16 * 60 * 1000);
  const refreshed = await site.request('POST', '/mcp/oauth/token', { headers: form, body: { grant_type: 'refresh_token', refresh_token: writer.refresh_token, client_id: CLIENT_ID } });
  const token = refreshed.body.access_token;
  const expired = await call(token, 'confirm_change', { confirmationCode: fresh.confirmationCode });
  assert.match(expired.body.result.content[0].text, /expired/);

  // If the connection is revoked between the yes and the save, the site doesn't save it.
  site.state.saverRuns = false;
  const late = (await call(token, 'preview_appointment', { customer: 'Late Save', phone: '8285550123', service: 'Full Detail', date: '2026-12-18', time: '10:00' })).body.result.structuredContent;
  const pending = await call(token, 'confirm_change', { confirmationCode: late.confirmationCode });
  assert.equal(pending.body.result.structuredContent.pending, true, 'a slow save tells Claude to ask again');
  const grantId = [...site.store.maps.grants.entries()].find(([, grant]) => grant.revokedAt == null && grant.scope.includes('appointments.write') && grant.lastUsedAt === site.now())?.[0];
  site.store.maps.grants.get(grantId).revokedAt = site.now();
  const draftId = sha256(late.confirmationCode);
  await runSiteRequest(site.saverDeps(), draftId);
  assert.equal(site.store.maps.drafts.get(draftId).state, 'failed');
  assert.equal(site.store.maps.drafts.get(draftId).error, 'not_allowed');
  assert.equal(site.created.length, 2, 'nothing saved for a revoked connection');
  site.store.maps.grants.get(grantId).revokedAt = null;

  // A draft queued too long ago isn't saved, and nothing runs twice.
  const slow = (await call(token, 'preview_appointment', { customer: 'Slow Save', phone: '8285550123', service: 'Full Detail', date: '2026-12-18', time: '10:00' })).body.result.structuredContent;
  await call(token, 'confirm_change', { confirmationCode: slow.confirmationCode });
  site.advance(QUEUE_LIMIT_MS + 1);
  await runSiteRequest(site.saverDeps(), sha256(slow.confirmationCode));
  assert.equal(site.store.maps.drafts.get(sha256(slow.confirmationCode)).error, 'expired');
  assert.equal(await runSiteRequest(site.saverDeps(), sha256(slow.confirmationCode)), null, 'a finished draft is never run again');
  assert.equal(site.created.length, 2);

  site.state.saverRuns = true;
  // Finding open times goes through the site (it reads the owner's Google Calendar), and only reads.
  const open = await call(token, 'find_open_times', { from: '2026-12-15', days: 7, service: 'Full Detail' });
  assert.equal(open.body.result.isError, false, JSON.stringify(open.body));
  const openView = open.body.result.structuredContent;
  assert.equal(openView.lengthNeeded, '3 h', "the service's usual length");
  assert.deepEqual(openView.openDays, [
    { date: '2026-12-16', day: 'Wednesday, December 16', startTimes: ['9:00 AM', '1:00 PM'] },
    { date: '2026-12-18', day: 'Friday, December 18', startTimes: ['10:30 AM'] },
  ]);
  assert.deepEqual(site.created.find(entry => entry.kind === 'open_times').input, { from: '2026-12-15', days: 7, durationMinutes: 180 });
  site.state.fails = { open_times: 'calendar_unavailable' };
  assert.match((await call(token, 'find_open_times', { durationMinutes: 60 })).body.result.content[0].text, /Google Calendar/);
  site.state.fails = null;
  assert.match((await call(token, 'find_open_times', {})).body.result.content[0].text, /How long/);

  // A deposit link: only for drafts, never sent to the customer; the owner gets the link.
  const notDraft = await call(token, 'preview_deposit_link', { appointmentId: 'a1' });
  assert.match(notDraft.body.result.content[0].text, /only be made for draft/);
  const link = (await call(token, 'preview_deposit_link', { appointmentId: 'd1' })).body.result.structuredContent;
  assert.equal(link.deposit, 50);
  assert.match(link.whatHappens, /NOT sent to the customer/);
  const linkSaved = (await call(token, 'confirm_change', { confirmationCode: link.confirmationCode })).body.result.structuredContent;
  assert.equal(linkSaved.depositLink, `${ORIGIN}/a/abc123`);
  assert.equal(site.created.at(-1).input.appointmentId, 'd1');

  // An expense: category and tax line shown, duplicates flagged, saved as the owner.
  const expense = (await call(token, 'preview_expense', { date: '2026-12-10', vendor: 'AutoZone', amount: 42, category: 'supplies', description: 'Microfiber towels' })).body.result.structuredContent;
  assert.equal(expense.expense.total, 42);
  assert.equal(expense.expense.category, 'Supplies');
  assert.match(expense.expense.taxLine, /line 22/);
  assert.match(expense.warning, /duplicate/);
  const expenseSaved = (await call(token, 'confirm_change', { confirmationCode: expense.confirmationCode })).body.result.structuredContent;
  assert.equal(expenseSaved.saved, true);
  assert.deepEqual(site.created.at(-1).input.lines, [{ description: 'Microfiber towels', cents: 4200, category: 'supplies' }]);
  assert.equal(site.created.at(-1).uid, 'uid-owner');
  const badCategory = await call(token, 'preview_expense', { vendor: 'X', amount: 5, category: 'yacht' });
  assert.equal(badCategory.body.result.isError, true);
  const future = await call(token, 'preview_expense', { date: '2027-01-01', vendor: 'X', amount: 5, category: 'supplies' });
  assert.match(future.body.result.content[0].text, /future/);

  // If the site's code crashes, Claude hears that nothing was saved, without the details.
  site.state.crash = true;
  const crash = (await call(token, 'preview_expense', { vendor: 'Crash Co', amount: 5, category: 'supplies' })).body.result.structuredContent;
  const crashed = await call(token, 'confirm_change', { confirmationCode: crash.confirmationCode });
  assert.match(crashed.body.result.content[0].text, /Nothing was saved/);
  assert.ok(!JSON.stringify(crashed.body).includes('boom'));
  site.state.crash = false;

  // A trip: miles worked out by the site when saved.
  const trip = (await call(token, 'preview_trip', { destination: 'Detail Supply, Hendersonville NC' })).body.result.structuredContent;
  assert.match(String(trip.trip.miles), /home address/);
  assert.equal(trip.trip.roundTrip, true);
  const tripSaved = (await call(token, 'confirm_change', { confirmationCode: trip.confirmationCode })).body.result.structuredContent;
  assert.equal(tripSaved.miles, 23.4);

  // A client follow-up: new date and a dated note, earlier notes kept by the site.
  const follow = (await call(token, 'preview_client_followup', { clientId: 'c1', nextFollowUpDate: '2027-03-15', note: 'Wants ceramic in spring', contactedToday: true })).body.result.structuredContent;
  assert.deepEqual(follow.nextFollowUp, { from: '2026-12-01', to: '2027-03-15' });
  assert.equal(follow.addNote, '2026-12-14: Wants ceramic in spring');
  await call(token, 'confirm_change', { confirmationCode: follow.confirmationCode });
  assert.deepEqual(site.created.at(-1).input, { clientId: 'c1', today: '2026-12-14', nextFollowUpDate: '2027-03-15', note: 'Wants ceramic in spring', lastContacted: '2026-12-14' });
  assert.match((await call(token, 'preview_client_followup', { clientId: 'c1' })).body.result.content[0].text, /nextFollowUpDate/);
  assert.match((await call(token, 'preview_client_followup', { clientId: 'nobody', note: 'x' })).body.result.content[0].text, /Couldn't find/);

  // An invoice for a job: lines, tax and deposit credit from the site's own invoice form logic; never sent.
  const invoice = (await call(token, 'preview_invoice', { appointmentId: 'a1' })).body.result.structuredContent;
  assert.equal(invoice.invoice.billTo, 'Jamie Rivera');
  assert.equal(invoice.invoice.subtotal, 300);
  assert.equal(invoice.invoice.salesTax, 21);
  assert.equal(invoice.invoice.amountDue, 271);
  assert.ok(!JSON.stringify(invoice).includes('12 Oak'), 'the street address stays off the preview');
  assert.match(invoice.whatHappens, /NOT sent/);
  await call(token, 'confirm_change', { confirmationCode: invoice.confirmationCode });
  assert.equal(site.created.at(-1).input.source.appointmentId, 'a1');
  const custom = (await call(token, 'preview_invoice', { billTo: 'Fleet Co', lines: [{ description: 'Fleet wash', amount: 50, quantity: 4 }] })).body.result.structuredContent;
  assert.equal(custom.invoice.subtotal, 200);
  assert.match((await call(token, 'preview_invoice', {})).body.result.content[0].text, /Who is the invoice for/);
  assert.match((await call(token, 'preview_invoice', { appointmentId: 'zzz' })).body.result.content[0].text, /Couldn't find/);

  // Services: rename and re-describe one, then add new ones, the same way admin Settings saves them.
  const rename = (await call(token, 'preview_service', { action: 'edit', service: 'monthly mini', name: 'Maintenance Wash', description: 'Exterior hand wash, wheels and glass for regular clients.' })).body.result.structuredContent;
  assert.equal(rename.before.name, 'Monthly Mini');
  assert.equal(rename.after.name, 'Maintenance Wash');
  assert.equal(rename.after.price, '$99', 'what isn\'t changed stays the same');
  assert.equal(rename.after.length, '1 h 30 min');
  assert.equal(site.state.settings.services[1].name, 'Monthly Mini', 'a preview saves nothing');
  await call(token, 'confirm_change', { confirmationCode: rename.confirmationCode });
  assert.equal(site.state.settings.services[1].name, 'Maintenance Wash');
  assert.equal(site.state.settings.services[1].id, 'monthly_mini', 'the id stays, so existing bookings still match');
  assert.match(site.alerts.at(-1), /Maintenance Wash/);
  assert.match((await call(token, 'preview_service', { action: 'add', id: 'full', name: 'Another', durationMinutes: 60, price: 100 })).body.result.content[0].text, /already has that name/, 'an id already used is refused');
  assert.match((await call(token, 'preview_service', { action: 'edit', service: 'Full Detail', id: 'x', price: 100 })).body.result.content[0].text, /only for adding/);
  const detail = (await call(token, 'preview_service', { action: 'add', id: 'maintenance_detail', name: 'Maintenance Detail', durationMinutes: 150, sedanPrice: 200, suvTruckPrice: 225, vanPrice: 250, description: 'Interior and exterior upkeep for clients on a schedule.' })).body.result.structuredContent;
  assert.equal(detail.change, 'Add a service');
  assert.equal(detail.after.price, '$200 sedan, $225 SUV/truck, $250 van/3-row');
  const engine = (await call(token, 'preview_service', { action: 'add', id: 'engine_bay', name: 'Engine Bay Detail', durationMinutes: 60, price: 120, fullDetailPrice: 50 })).body.result.structuredContent;
  assert.equal(engine.after.withFullDetail, '$50');
  const confirmedEngine = (await call(token, 'confirm_change', { confirmationCode: engine.confirmationCode })).body.result.structuredContent;
  assert.equal(confirmedEngine.serviceId, 'engine_bay');
  assert.deepEqual(site.state.settings.services.at(-1), { id: 'engine_bay', name: 'Engine Bay Detail', duration: 60, cents: 12000, vehiclePrices: { sedan: 12000, suv_truck: 12000, van_3row: 12000 }, fullDetailCents: 5000 });
  // The Maintenance Detail preview was made before Settings changed, so it's refused rather than overwriting.
  assert.match((await call(token, 'confirm_change', { confirmationCode: detail.confirmationCode })).body.result.content[0].text, /changed since this preview/);
  assert.ok(!site.state.settings.services.some(service => service.name === 'Maintenance Detail'));
  // The site's own rules apply.
  assert.match((await call(token, 'preview_service', { action: 'edit', service: 'Ceramic Wizardry', price: 100 })).body.result.content[0].text, /no service by that name.*Full Detail, Maintenance Wash/);
  assert.match((await call(token, 'preview_service', { action: 'add', name: 'Full Detail', durationMinutes: 60, price: 100 })).body.result.content[0].text, /already has that name/);
  assert.match((await call(token, 'preview_service', { action: 'add', name: 'Half Done', price: 100 })).body.result.content[0].text, /needs a name, a length/);
  assert.match((await call(token, 'preview_service', { action: 'edit', service: 'Full Detail' })).body.result.content[0].text, /What should change/);
  assert.match((await call(token, 'preview_service', { action: 'edit', service: 'Full Detail', sedanPrice: 300 })).body.result.content[0].text, /all three sizes/);
  const cheap = (await call(token, 'preview_service', { action: 'edit', service: 'Full Detail', price: 20 })).body.result;
  assert.ok(cheap.isError && !site.created.some(row => row.kind === 'service' && row.input.change.vehiclePrices?.sedan === 2000), 'prices under $50 are refused');
  const featured = (await call(token, 'preview_service', { action: 'edit', service: 'Engine Bay Detail', removeFullDetailPrice: true, featured: true })).body.result.structuredContent;
  assert.equal(featured.after.withFullDetail, null);
  assert.equal(featured.after.featured, true);

  // Contact details stay out of the audit log.
  const audit = JSON.stringify(site.store.auditLog);
  assert.ok(!audit.includes('555-0123') && !audit.includes('Pine Rd') && !audit.includes('ndchg_'), 'no phone, address or codes in the audit log');
  assert.ok(site.store.auditLog.some(entry => entry.event === 'tool_call' && entry.detail.tool === 'confirm_change'));

  // The owner can turn each kind off: its tools disappear and calls are refused.
  site.state.config.allowAppointments = false;
  const offList = await rpc(site, token, 'tools/list');
  assert.ok(!offList.body.result.tools.some(tool => ['preview_appointment', 'preview_deposit_link'].includes(tool.name)));
  assert.ok(offList.body.result.tools.some(tool => tool.name === 'find_open_times'), 'finding open times only reads');
  const offCall = await call(token, 'preview_appointment', { customer: 'Off', phone: '8285550123', service: 'Full Detail', date: '2026-12-18', time: '10:00' });
  assert.equal(offCall.body.error.code, -32602, 'turned off means the tool does not exist');
  const offStart = await site.request('GET', '/mcp/oauth/authorize', { query: writeQuery });
  const offRequest = site.store.maps.requests.get(new URL(offStart.headers.location).searchParams.get('request'));
  assert.equal(offRequest.scope, 'business.read expenses.write clients.write invoices.write services.write', 'new connections leave out what is off');
  site.state.config = { ownerEmails: [OWNER], allowAppointments: false, allowExpenses: false, allowClientUpdates: false, allowInvoices: false, allowServices: false };
  const allOff = await rpc(site, token, 'tools/list');
  assert.deepEqual(allOff.body.result.tools.map(tool => tool.name).slice(8), ['find_open_times'], 'all off: read-only again');
}

console.log('Claude connector checks passed');

// ---------- Fake business data ----------
function fakeData() {
  const at = (iso) => Date.parse(iso);
  const appointments = [
    { id: 'a1', status: 'confirmed', start: at('2026-12-15T14:00:00Z'), end: at('2026-12-15T17:00:00Z'), name: 'Jamie Rivera', address: '12 Oak Lane, Arden, NC 28704', service: 'Full Detail', vehicle: 'SUV / truck', estimateCents: 30000, customerNotes: 'Gate is open. Focus on pet hair.', clientId: 'c1', email: 'jamie@example.com', phone: '828-555-0101', linkHash: 'linkHash-secret', depositIntent: 'pi_secret' },
    { id: 'a2', status: 'draft', start: at('2026-12-15T19:00:00Z'), name: 'Draft Person', address: '' },
    { id: 'a3', status: 'confirmed', start: at('2026-12-17T14:00:00Z'), name: 'Other Day', address: '' },
  ];
  const finished = [
    { id: 'a9', status: 'completed', completedAt: at('2026-11-20T18:00:00Z'), name: 'Owes Money', service: 'Interior', finalCents: 10000, taxCents: 700, paidDeposit: 0, payments: [] },
    { id: 'a10', status: 'completed', completedAt: at('2026-11-21T18:00:00Z'), name: 'Paid Up', service: 'Interior', finalCents: 10000, taxCents: 0, payments: [{ amount: 10000 }] },
  ];
  const strip = (row) => { const { email, phone, linkHash, depositIntent, ...rest } = row; return rest; };
  return {
    async appointmentsStarting(from, to) { return appointments.filter(row => row.start >= from && row.start < to).map(strip); },
    async appointmentsCompletedSince(since) { return finished.filter(row => row.completedAt >= since); },
    async clients(withContact) {
      const rows = [
        { id: 'c1', full_name: 'Jamie Rivera', city: 'Arden', state: 'NC', status: 'active', next_followup_date: '2026-12-01', bookings: [{ date: '2026-06-01', service: 'Full Detail', amount: 300 }], email: 'jamie@example.com', phone: '(828) 555-0101' },
        { id: 'c2', full_name: 'Pat Lee', city: 'Asheville', state: 'NC', status: 'active', next_followup_date: '2026-10-31', bookings: [{ date: '2026-04-30', service: 'Interior Only', amount: 200 }], email: 'pat@example.com', phone: '1' },
        { id: 'c3', full_name: 'Nope Person', status: 'do_not_contact', next_followup_date: '2026-01-01', bookings: [] },
        { id: 'c4', full_name: 'Later Person', status: 'active', next_followup_date: '2027-03-01', bookings: [] },
      ];
      return rows.map(row => withContact ? row : (({ email, phone, ...rest }) => rest)(row));
    },
    async leadsSince() {
      return [
        { id: 'lead1abcdefghijk', created_at: { toMillis: () => at('2026-12-12T15:00:00Z') }, name: 'Morgan Smith', phone: '828-555-0199', ip: '1.2.3.4', service: 'full', vehicle: 'sedan', addons: ['pethair'], quoted_total: 340, status: 'new', zip: '28704', utm: { source: 'google' } },
        { id: 'spam1', created_at: { toMillis: () => at('2026-12-12T15:00:00Z') }, name: 'Spam', status: 'spam', honeypot: true },
      ];
    },
    async openInvoices() {
      return [{ id: 'i1', number: 'INV-0007', status: 'open', billTo: { name: 'Fleet Co' }, issueDate: '2026-11-01', dueDate: '2026-12-01', taxRateBasisPoints: 0, lines: [{ description: 'Fleet wash', quantity: 1, unitCents: 25000 }], credits: [], payments: [] }];
    },
    async giftCards() {
      return [
        { code: 'GIFT-SECRET', status: 'active', originalCents: 10000, balanceCents: 7500, purchaser: { name: 'Buyer', email: 'buyer@example.com' }, recipient: { name: 'Friend' }, source: 'online', createdAt: at('2026-12-01T15:00:00Z'), redemptions: [] },
        { status: 'void', originalCents: 5000, balanceCents: 5000, createdAt: at('2026-12-01T15:00:00Z') },
      ];
    },
    async businessReport() {
      return { currentMonth: '2026-12', months: [{ month: '2026-12', revenueCents: 120000, jobs: 4, taxCents: 0, expenseCents: 10000, mileageCents: 5000, miles: 70, services: [{ name: 'Full Detail', jobs: 3, revenueCents: 90000 }] }], salesTax: { enabled: false, periods: [] } };
    },
    async bookingServices() {
      return [
        { id: 'full', name: 'Full Detail', duration: 180, cents: 30000, vehiclePrices: { sedan: 30000, suv_truck: 35000, van_3row: 40000 } },
        { id: 'interior_only', name: 'Interior Only', duration: 150, cents: 20000 },
      ];
    },
    async appointment(id) { return [...appointments, { id: 'd1', status: 'draft', start: at('2026-12-19T15:00:00Z'), end: at('2026-12-19T18:00:00Z'), name: 'Drew Draft', service: 'Full Detail', depositCents: 5000 }].find(row => row.id === id) ?? null; },
    async client(id) { return id === 'c1' ? { id: 'c1', full_name: 'Jamie Rivera', next_followup_date: '2026-12-01' } : null; },
    async duplicateExpense(date, vendor, total) { return date === '2026-12-10' && vendor === 'AutoZone' && total === 4200 ? { id: 'e1' } : null; },
    async hasHomeAddress() { return true; },
    async invoiceStart(input) {
      if (input.appointmentId && input.appointmentId !== 'a1') { const error = new (require('../functions/lib/invoice-model.js').InvoiceError)(404, 'record_not_found'); throw error; }
      return {
        draft: {
          source: input.appointmentId ? { kind: 'appointment', appointmentId: 'a1', clientId: 'c1' } : { kind: 'custom', appointmentId: null, clientId: null },
          billTo: { name: input.appointmentId ? 'Jamie Rivera' : '', attention: '', address: '12 Oak Lane\nArden, NC 28704', email: 'jamie@example.com', phone: '' },
          reference: '', issueDate: '2026-12-14', terms: 'due_on_receipt', dueDate: '', serviceDate: '2026-12-15', serviceDetail: 'Full Detail\n12 Oak Lane',
          lines: [{ description: 'Full Detail', quantity: 1, unitCents: 30000 }], taxRateBasisPoints: 700, credits: [{ description: 'Deposit paid', cents: 5000 }], notes: '', receiptNote: '',
        },
        salesTax: { enabled: true },
      };
    },
    checkAppointment: (input, now) => checkConnectorAppointment(fakeFirestore({
      clients: { c1: { full_name: 'Jamie Rivera', email: 'jamie@example.com', phone_e164: '+18285550101', address: '12 Oak Lane', city: 'Arden', state: 'NC', zip: '28704', appointment_deposit_default: 'waived' } },
    }), input, now),
    async expenseYear(year) {
      return {
        expenses: [
          { date: `${year}-03-01`, vendor: 'Detail Supply', totalCents: 4000, status: 'confirmed', lines: [{ description: 'Towels', cents: 4000, category: 'supplies' }] },
          { date: `${year}-03-02`, vendor: 'Shell', totalCents: 6000, status: 'confirmed', lines: [{ description: 'Gas', cents: 6000, category: 'vehicle' }] },
        ],
        trips: [{ date: `${year}-03-01`, kind: 'jobs', miles: 100, manualMiles: null }],
        revenueByMonth: { [`${year}-03`]: 50000 }, rateTenths: 725,
      };
    },
  };
}
