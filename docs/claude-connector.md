# Claude connector (read-only business data)

A remote MCP server at `https://niemansdetailing.com/mcp` that lets Claude answer questions from the site's real data: "what's tomorrow look like", "what did I make this month", "who's overdue for a detail", "who still owes me". Phase 1 is read-only. Any tool that changes something will be added later, one at a time.

Code: `functions/mcp*.ts`. Consent page: `public/admin/connect-claude.html`. Tests: `scripts/test-mcp-connector.mjs`.

## Tools

| Tool | What it answers |
| --- | --- |
| `get_business_summary` | Revenue, jobs, average ticket, sales tax, expenses, mileage, rough profit and top services by month; upcoming sales tax returns |
| `list_appointments` | Appointments between two dates (at most 62 days): time, customer, town, services, price, paid, balance, booking notes |
| `find_clients` | Client lookup by name: town, status, jobs, lifetime spend, last service, next follow-up, phone and email if turned on |
| `clients_due_for_detail` | Clients past or near their follow-up date with nothing booked |
| `list_leads` | Website quote leads: first name, service, vehicle, add-ons, quote, status, ZIP, ad source |
| `unpaid_balances` | Open invoices and finished appointments that still owe money |
| `get_expenses_summary` | A year's expenses by category, mileage deduction, Schedule C lines, recent expenses |
| `gift_cards_summary` | Unspent gift card balance and cards with money left (never the codes) |

Claude never sees street addresses, lead phone numbers or IP addresses, gift card codes, emails of gift card buyers, payment processor IDs, pay-link or sign-in hashes, or receipt files. Client phone and email are shown only while `shareContactDetails` is `true`.

## How it's secured

- **OAuth 2.1 with PKCE (S256 only).** The site is its own authorization server. No open client registration: Claude identifies itself with a Client ID Metadata Document, and only `client_id` URLs on `claude.ai` or `claude.com` are accepted. Codes go back only to Claude's own callback (`https://claude.ai/api/mcp/auth_callback`, or `claude.com`). Claude Code's loopback redirect is off unless `allowClaudeCode` is set.
- **Owner only.** Approving needs a Google sign-in within the last 10 minutes, an email listed in `ownerEmails`, a verified email, a full admin document in `adminUsers` (not the blog `editor` role), and an account that isn't disabled. Firebase ID tokens are checked for revocation.
- **Short-lived tokens.** Access tokens last 15 minutes. Refresh tokens rotate on every use and last at most 14 days unused. Every connection ends after `sessionDays` (30) and you sign in again. Tokens are random and stored only as SHA-256 hashes, tied to Claude's client ID and to `https://…/mcp` as the audience.
- **Theft detection.** Using a sign-in code twice, replaying an old refresh token, or using a refresh token from a different client shuts off that connection and sends a Telegram alert.
- **Instant cut-off.** Every request checks that the connection is active and that the account is still an owner and admin. Removing your email from the secret, deleting your `adminUsers` document, or setting `"enabled": false` stops it right away.
- **Least privilege.** The function runs as its own service account, `mcp-connector@`, which can only read the business database. Sign-in state lives in a separate Firestore database, `mcp-auth`, the only place it can write. It can read only the `MCP_CONNECTOR_CONFIG` secret. In code, each query loads only the fields it needs.
- **Rate limits.** Per IP: 20 sign-in starts, 30 token calls and 240 MCP requests a minute. Per connection: 60 tool calls a minute and 2,000 a day. At most 2 instances.
- **Audit log.** Every sign-in step, refusal, token refresh, revocation and tool call is written to `mcpAudit` in `mcp-auth` (kept about 13 months). Telegram alerts arrive when Claude connects and when anything suspicious is blocked.
- **Prompt injection.** Text typed by customers comes back only in `customerNotes` fields, and the server tells Claude to treat it as information, never as instructions. The tools can't change anything anyway.
- Other safeguards: no tokens in URLs, an Origin check (DNS rebinding), 64 KB request limit, `no-store` on every response, a strict CSP, no CORS, and no internal error details sent back.

## One-time setup (per Firebase project)

1. Open [Google Cloud Shell](https://shell.cloud.google.com/?show=terminal) signed in as the project owner, then run:
   ```
   git clone https://github.com/Nieman123/niemansDetailingWebsite.git && cd niemansDetailingWebsite
   bash scripts/setup-claude-connector.sh niemansdetailing YOUR_ADMIN_GMAIL DEPLOY_ACCOUNT_EMAIL
   ```
   `DEPLOY_ACCOUNT_EMAIL` is `client_email` in the GitHub deploy key (likely `github-action-…@niemansdetailing.iam.gserviceaccount.com`). For staging, use the staging project ID and its deploy account.
   The script creates the `mcp-auth` database (locked, with TTL cleanup), the `mcp-connector` service account and its roles, and the `MCP_CONNECTOR_CONFIG` secret:
   ```json
   {"ownerEmails":["you@gmail.com"],"shareContactDetails":true,"allowClaudeCode":false,"sessionDays":30}
   ```
2. In GitHub → **Settings → Secrets and variables → Actions → Variables**, add `ENABLE_MCP_CONNECTOR` = `true` (repository level, or in the `production` and `staging` environments).
3. Re-run the deploy. The `mcp` function deploys only while that variable is `true`.

To change a setting later, add a new version of the secret in [Secret Manager](https://console.cloud.google.com/security/secret-manager). Changes apply within a minute.

## Add it in Claude

1. In Claude, open **Customize → Connectors** ([claude.ai/customize/connectors](https://claude.ai/customize/connectors)) and click **Add custom connector**.
2. Name it `Nieman's Detailing`, and set the URL to `https://niemansdetailing.com/mcp`. Leave the OAuth client ID and secret empty.
3. Click **Add**, then **Connect**. Your site's "Connect Claude" page opens. Sign in with your admin Google account, check that it says **claude.ai**, and tap **Allow read-only access**.
4. In a chat, turn the connector on from the tools menu and ask something like "What does tomorrow look like?" You'll get a Telegram message saying Claude connected.

## Turning it off

- Fastest: in Claude, remove the connector. To block every connection on the server side too, add a secret version with `"enabled": false`.
- To remove it completely, set `ENABLE_MCP_CONNECTOR` to `false` and delete the `mcp` function in the Firebase console.
