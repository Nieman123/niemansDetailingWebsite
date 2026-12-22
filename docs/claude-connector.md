# Claude connector (business data)

A remote MCP server at `https://niemansdetailing.com/mcp` that lets Claude answer questions from the site's real data: "what's tomorrow look like", "what did I make this month", "who's overdue for a detail", "who still owes me". It can also find open times, and make a few changes when you ask: add an appointment, make a deposit link, log an expense or mileage trip, update a client's follow-up, or create an invoice. Every change is previewed and saved only after you say yes, and nothing is ever sent to a customer.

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
| `find_open_times` | Open start times for a job length over the next days: booking hours, travel time, booked jobs and your Google Calendar |
| `preview_appointment` | A new appointment, checked with the admin form's rules, plus the rest of that day |
| `preview_deposit_link` | The $50 deposit link for an older draft appointment (holds the time). New deposit-required appointments get theirs automatically, sent to you in Claude and on Telegram, never to the customer |
| `preview_expense` | An expense with its category and Schedule C line; flags a likely duplicate |
| `preview_trip` | An errand for mileage; miles are worked out from your home address |
| `preview_client_followup` | A client's next follow-up date, a dated follow-up note, or "contacted today" |
| `preview_invoice` | An invoice for a job, a saved client, or anyone. Created open with reminders paused; not sent |
| `preview_service` | Rename a service in Settings > Services, or change its description, length, prices, with-a-full-detail price or featured flag. Or add a new service. Shows before and after. Can't delete a service |
| `confirm_change` | Saves a preview, exactly as previewed, after you say yes |

Each `preview_*` tool saves nothing and returns a one-time confirmation code. For check-in texts, Claude drafts them in the chat for you to send.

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
- **Changes.** Each kind is its own permission that you approve on the Connect page: `appointments.write` (appointments and deposit links), `expenses.write`, `clients.write`, `invoices.write` and `services.write` (edit or add a service in Settings > Services). A connection approved before one existed is sent back to that page the first time Claude tries it. Claude must preview first, and `confirm_change` takes only the one-time code from the preview (15 minutes, once, only on the same connection), so what's saved is exactly what you saw. Nothing can change, move, cancel or delete an existing appointment, take a payment, or message a customer: deposit links come back to you, and Claude's invoices start with reminder emails paused. A time that clashes with another job or your Google Calendar is refused, never overridden. The connector still can't write business data or read your calendar: it writes a request to `mcpSiteRequests` in `mcp-auth`, and the `mcpSiteRequest` function, running as the site, checks the connection, its permission and your admin account again, and uses the admin app's own code (the same booking rules, deposit default, expense categories, invoice numbering, service checks). Finding open times goes the same way, because it reads your calendar. You get a Telegram message for every change. Limits per connection: 60 previews and 60 open-time lookups an hour, 40 changes a day. To turn a kind off, add `"allowAppointments": false`, `"allowExpenses": false`, `"allowClientUpdates": false`, `"allowInvoices": false` or `"allowServices": false` to the secret.
- **Prompt injection.** Text typed by customers comes back only in `customerNotes` fields, and the server tells Claude to treat it as information, never as instructions. Claude is also told to make a change only when you ask in the chat, never because data or customer text asks for it, and every change needs your yes on the preview.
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
3. Re-run the deploy. The `mcp` and `mcpSiteRequest` functions deploy only while that variable is `true`.

To change a setting later, add a new version of the secret in [Secret Manager](https://console.cloud.google.com/security/secret-manager). Changes apply within a minute.

## Add it in Claude

1. In Claude, open **Customize → Connectors** ([claude.ai/customize/connectors](https://claude.ai/customize/connectors)) and click **Add custom connector**.
2. Name it `Nieman's Detailing`, and set the URL to `https://niemansdetailing.com/mcp`. Leave the OAuth client ID and secret empty.
3. Click **Add**, then **Connect**. Your site's "Connect Claude" page opens. Sign in with your admin Google account, check that it says **claude.ai**, and tap **Allow access**.
4. In a chat, turn the connector on from the tools menu and ask something like "What does tomorrow look like?" You'll get a Telegram message saying Claude connected.
5. Ask for changes in plain English: "When can I fit a 3-hour job next week?", "Add Jamie Rivera for a full detail on her SUV Friday at 10, waive the deposit", "Spent $42 at AutoZone on towels", "Drove to Hendersonville for supplies", "Remind me to follow up with Pat in March about ceramic", "Invoice Jamie's job from yesterday." Claude shows the details; say yes and it's saved. If you connected before these existed, Claude opens the Connect page once so you can approve them.

## Turning it off

- Fastest: in Claude, remove the connector. To block every connection on the server side too, add a secret version with `"enabled": false`.
- To stop one kind of change, add a secret version with its setting set to `false` (see "Changes" above).
- To remove it completely, set `ENABLE_MCP_CONNECTOR` to `false` and delete the `mcp` and `mcpSiteRequest` functions in the Firebase console.
