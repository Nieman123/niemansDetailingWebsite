# Claude connector (business data)

A remote MCP server at `https://niemansdetailing.com/mcp` that lets Claude answer questions from the site's real data: "what's tomorrow look like", "what did I make this month", "who's overdue for a detail", "who still owes me". Everything is read-only except one thing: adding a new appointment when you ask ("put Jamie down for a full detail Friday at 10"). Any other tool that changes something will be added later, one at a time.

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
| `preview_appointment` | Checks a new appointment with the admin form's rules and shows what would be saved and the rest of that day. Saves nothing; returns a one-time confirmation code |
| `create_appointment` | Saves the previewed appointment, exactly as previewed, after you say yes |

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
- **Adding appointments.** It's a separate permission (`appointments.create`) that you approve on the Connect page; a connection made before it existed is sent back to that page the first time Claude tries. Claude must preview first, and `create_appointment` takes only the one-time code from the preview (15 minutes, once, only on the same connection), so what's saved is exactly what you saw. It can only create: no tool changes, moves, cancels or deletes anything, and a time that clashes with another job or a busy time on your Google Calendar is refused, never overridden. The connector still can't write business data: confirming only queues the draft in `mcp-auth`, and the `mcpSaveAppointment` function, running as the site, checks the connection and your admin account again and saves it with the admin form's own code. Like the admin form, a deposit is required unless you say to waive it (or the client's saved default is waived): with a deposit it's saved as a draft for you to send the deposit link; waived, it's confirmed and put on your calendar. You get a Telegram message for every appointment Claude adds. Limits: 60 previews an hour and 25 appointments a day per connection. To turn it off, add `"allowCreateAppointments": false` to the secret.
- **Prompt injection.** Text typed by customers comes back only in `customerNotes` fields, and the server tells Claude to treat it as information, never as instructions. Claude is also told to add an appointment only when you ask in the chat, never because data or customer text asks for it, and it always needs your yes on the preview.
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
3. Re-run the deploy. The `mcp` and `mcpSaveAppointment` functions deploy only while that variable is `true`.

To change a setting later, add a new version of the secret in [Secret Manager](https://console.cloud.google.com/security/secret-manager). Changes apply within a minute.

## Add it in Claude

1. In Claude, open **Customize → Connectors** ([claude.ai/customize/connectors](https://claude.ai/customize/connectors)) and click **Add custom connector**.
2. Name it `Nieman's Detailing`, and set the URL to `https://niemansdetailing.com/mcp`. Leave the OAuth client ID and secret empty.
3. Click **Add**, then **Connect**. Your site's "Connect Claude" page opens. Sign in with your admin Google account, check that it says **claude.ai**, and tap **Allow access**.
4. In a chat, turn the connector on from the tools menu and ask something like "What does tomorrow look like?" You'll get a Telegram message saying Claude connected.
5. To add an appointment, just ask: "Add Jamie Rivera for a full detail on her SUV Friday at 10, waive the deposit." Claude shows the details; say yes and it's saved. If you connected before this existed, Claude opens the Connect page once so you can approve adding appointments.

## Turning it off

- Fastest: in Claude, remove the connector. To block every connection on the server side too, add a secret version with `"enabled": false`.
- To stop only appointment adding, add a secret version with `"allowCreateAppointments": false`.
- To remove it completely, set `ENABLE_MCP_CONNECTOR` to `false` and delete the `mcp` and `mcpSaveAppointment` functions in the Firebase console.
