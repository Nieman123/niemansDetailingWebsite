import { auth } from "./firebase-client.js";
import { GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signOut } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js";

const byId = id => document.getElementById(id);
const authStatus = byId("auth-status");
const signInButton = byId("sign-in");
const signOutButton = byId("sign-out");
const workspace = byId("workspace");
const issueForm = byId("issue-form");
const views = ["list", "detail", "issue"];

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const money = cents => dollars.format(cents / 100);
const when = time => new Date(time).toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric" });
const requestId = () => crypto.getRandomValues(new Uint8Array(16)).reduce((text, byte) => text + byte.toString(16).padStart(2, "0"), "");
const toCents = value => {
  const number = Number(String(value).replace(/[$,\s]/g, ""));
  return Number.isFinite(number) ? Math.round(number * 100) : NaN;
};
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter(child => child != null && child !== false && child !== ""));
  return node;
};
const saleLabels = { stripe: "Bought online", cash: "Cash", check: "Check", card: "Card", venmo: "Venmo", cash_app: "Cash App", other: "Other", comp: "Free (gift or promotion)" };

const messages = {
  access_denied: "This account isn’t on the admin list for this site.",
  sign_in_required: "Sign in again to continue.",
  invalid_amount: "Enter whole dollars from $25 to $5,000.",
  invalid_method: "Choose how the card was paid for.",
  invalid_email: "That email address doesn’t look right.",
  recipient_required: "Enter the recipient’s name and email to send it to them.",
  gift_card_invalid: "That doesn’t look like a gift card code (ND-XXXX-XXXX-XXXX).",
  gift_card_not_found: "No card has that code.",
  gift_card_void: "This card is void. Reactivate it first.",
  gift_card_short: "That’s more than the card has left.",
  gift_card_empty: "This card has nothing left on it.",
  gift_card_overfilled: "That would put more on the card than it started with.",
  email_not_configured: "Email isn’t set up on this site yet. Download the PDF and send it yourself.",
  test_recipient_only: "This is the test site, so it only emails the allow-listed test inboxes.",
  email_delivery_failed: "The email service didn’t accept the message. Try again, or download the PDF and send it yourself.",
};
const explain = error => messages[error?.code] || "Something went wrong. Try again in a minute.";

async function request(action, body = {}) {
  const token = await auth.currentUser?.getIdToken();
  const response = await fetch(`/api/gift-cards/${action}`, {
    method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.ok) {
    const error = new Error(data?.error || "gift_card_operation_failed");
    error.code = data?.error;
    throw error;
  }
  return data.result;
}

let cards = [];
let summary = null;
let issueRequest = null;

// Deeper views slide in from the right, shallower ones from the left, like a native app.
const viewDepth = { list: 0, detail: 1, issue: 1 };
function show(view) {
  const from = views.find(name => !byId(`view-${name}`).hidden);
  for (const name of views) byId(`view-${name}`).hidden = name !== view;
  if (from && from !== view && viewDepth[from] !== viewDepth[view]) {
    window.NDShell?.slide(byId(`view-${view}`), viewDepth[view] > viewDepth[from] ? "push" : "pop");
  }
  for (const button of document.querySelectorAll(".work-switch [data-view]")) {
    button.setAttribute("aria-pressed", String(button.dataset.view === view || (view === "detail" && button.dataset.view === "list")));
  }
  window.scrollTo(0, 0);
}
function setUrl(params) {
  const url = new URL(location.href);
  url.search = new URLSearchParams(Object.entries(params).filter(([, value]) => value)).toString();
  history.replaceState(null, "", url);
}
const stateOf = card => card.status === "void" ? "void" : card.balanceCents > 0 ? "active" : "used";
const stateLabels = { active: "Active", used: "Used up", void: "Void" };
const pill = card => {
  const node = el("span", { className: "invoice-pill", textContent: stateLabels[stateOf(card)] });
  node.dataset.state = stateOf(card);
  return node;
};

// ---- List ----
function renderStats() {
  const stat = (label, value, gold) => el("div", { className: `gift-stat${gold ? " gift-stat--gold" : ""}` }, el("span", { textContent: label }), el("strong", { textContent: value }));
  byId("gift-stats").replaceChildren(
    stat("Owed on active cards", money(summary.outstandingCents), true),
    stat("Cards with a balance", String(summary.active)),
    stat("Sold, all time", money(summary.soldCents)),
    stat("Redeemed, all time", money(summary.redeemedCents)));
}

function renderList() {
  const filter = byId("card-filter").value;
  const term = byId("card-search").value.trim().toLowerCase();
  const compact = term.replace(/[^a-z0-9]/g, "");
  const visible = cards.filter(card => {
    if (filter !== "all" && stateOf(card) !== filter) return false;
    if (!term) return true;
    return (compact.length >= 3 && card.code.toLowerCase().replace(/[^a-z0-9]/g, "").includes(compact)) ||
      [card.purchaser, card.purchaserEmail, card.recipient, card.recipientEmail].some(value => (value || "").toLowerCase().includes(term));
  });
  byId("card-summary").textContent = cards.length ? `${visible.length} of ${cards.length} card${cards.length === 1 ? "" : "s"}.` : "";
  const list = byId("card-list");
  if (!visible.length) {
    list.replaceChildren(el("div", { className: "invoice-empty" },
      el("p", { textContent: cards.length ? "No cards match." : "No gift cards yet." }),
      cards.length ? null : el("p", { className: "sub", textContent: "Cards bought on the website show up here. Use New gift card for one sold in person." })));
    return;
  }
  list.replaceChildren(...visible.map(card => {
    const row = el("a", { className: "invoice-row", href: `/admin/gift-cards?card=${card.id}` });
    row.onclick = event => { event.preventDefault(); openCard(card.id); };
    const people = [card.recipient && `For ${card.recipient}`, card.purchaser && `from ${card.purchaser}`].filter(Boolean).join(" ") || "No names";
    row.append(
      el("span", { className: "invoice-row__main" },
        el("strong", { textContent: people }),
        el("span", {}, el("span", { className: "gift-code", textContent: card.code }), ` · ${saleLabels[card.saleMethod] ?? card.saleMethod} · ${when(card.createdAt)}`)),
      el("span", { className: "invoice-row__amount" },
        el("strong", { textContent: card.balanceCents !== card.originalCents ? `${money(card.balanceCents)} of ${money(card.originalCents)}` : money(card.balanceCents) }), pill(card)));
    return row;
  }));
}

async function loadList() {
  byId("card-summary").textContent = "Loading gift cards…";
  try {
    ({ cards, summary } = await request("list"));
    renderStats();
    renderList();
  } catch (error) {
    byId("card-summary").textContent = explain(error);
  }
}

// ---- Detail ----
async function openCard(id) {
  show("detail");
  setUrl({ card: id });
  byId("detail-status").textContent = "Loading…";
  byId("card-detail").replaceChildren();
  try {
    renderDetail(await request("get", { id }));
    byId("detail-status").textContent = "";
  } catch (error) { byId("detail-status").textContent = explain(error); }
}

async function downloadPdf(card, button) {
  button.disabled = true;
  try {
    const { filename, pdf } = await request("pdf", { id: card.id });
    const bytes = Uint8Array.from(atob(pdf), char => char.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
    const link = el("a", { href: url, download: filename });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (error) { byId("detail-status").textContent = explain(error); }
  finally { button.disabled = false; }
}

function historyItem(use) {
  const back = use.cents < 0;
  const where = use.kind === "appointment" && use.ref ? el("a", { href: `/admin/appointments?appointment=${encodeURIComponent(use.ref)}`, textContent: use.label })
    : use.kind === "invoice" && use.ref ? el("a", { href: `/admin/invoices?invoice=${encodeURIComponent(use.ref)}`, textContent: use.label })
    : el("span", { textContent: use.label });
  return el("li", {}, where, el("small", { textContent: `${when(use.at)}${use.by === "customer" ? " · by the customer" : ""}` }),
    el("b", { className: back ? "back" : "", textContent: `${back ? "+" : "−"}${money(Math.abs(use.cents))}` }));
}

// A small amount form used for "Use by hand" and "Add back".
function amountForm(card, { summary, label, button, action, max, done }) {
  const section = el("details", { className: "invoice-section" }, el("summary", { textContent: summary }));
  const form = el("form", { className: "gift-inline", noValidate: true });
  const amount = el("input", { type: "number", min: 0.01, step: 0.01, max: max / 100, inputMode: "decimal", required: true, value: (max / 100).toFixed(2) });
  const note = el("input", { maxLength: 140, placeholder: label, autocomplete: "off" });
  const submit = el("button", { type: "submit", className: "btn primary", textContent: button });
  const status = el("p", { role: "status" });
  form.append(el("label", { className: "field" }, el("span", { textContent: "Amount ($)" }), amount), el("label", { className: "field" }, el("span", { textContent: "What for" }), note), submit);
  const id = requestId();
  form.onsubmit = async event => {
    event.preventDefault();
    const cents = toCents(amount.value);
    if (!(cents > 0) || cents > max) { status.textContent = `Enter an amount up to ${money(max)}.`; return; }
    submit.disabled = true;
    status.textContent = "Saving…";
    try {
      renderDetail(await request(action, { id: card.id, requestId: id, cents, label: note.value.trim() }));
      byId("detail-status").textContent = done(cents);
      loadList();
    } catch (error) { status.textContent = explain(error); submit.disabled = false; }
  };
  section.append(form, status);
  return section;
}

function renderDetail(card) {
  byId("detail-heading").textContent = card.recipient.name ? `Gift card for ${card.recipient.name}` : "Gift card";
  const host = byId("card-detail");
  const head = el("div", { className: "invoice-head" }, pill(card), el("strong", { className: "invoice-head__due", textContent: money(card.balanceCents) }));
  const meter = el("div", { className: "gift-meter", title: `${money(card.balanceCents)} of ${money(card.originalCents)} left` },
    el("span", { style: `width:${Math.round(100 * card.balanceCents / card.originalCents)}%` }));

  const facts = el("dl", { className: "record-facts" });
  const fact = (label, value, className) => { if (value) facts.append(el("dt", { textContent: label }), el("dd", { textContent: value, className: className ?? "" })); };
  fact("Code", card.code, "gift-code");
  fact("Started at", money(card.originalCents));
  fact("Used so far", card.usedCents ? money(card.usedCents) : "Nothing yet");
  fact("For", [card.recipient.name, card.recipient.email].filter(Boolean).join(" · "));
  fact("From", [card.purchaser.name, card.purchaser.email].filter(Boolean).join(" · "));
  fact("Message", card.message);
  fact("Sold", `${when(card.createdAt)} · ${saleLabels[card.sale.method] ?? card.sale.method}${card.sale.reference ? ` #${card.sale.reference}` : ""}`);
  fact("Emailed", (card.emails ?? []).map(email => `${email.to} (${when(email.at)})`).join("\n"));
  fact("Note", card.note);
  if (card.status === "void") fact("Voided", `${when(card.voidedAt)}${card.voidReason ? ` · ${card.voidReason}` : ""}`);

  const actions = el("div", { className: "appointment-actions record-primary" });
  const pdf = el("button", { type: "button", className: "btn primary", textContent: "Download printable card" });
  pdf.onclick = () => downloadPdf(card, pdf);
  actions.append(pdf);
  const copy = el("button", { type: "button", className: "btn secondary", textContent: "Copy code" });
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(card.code); byId("detail-status").textContent = "Code copied."; }
    catch { byId("detail-status").textContent = card.code; }
  };
  actions.append(copy);

  const history = el("details", { className: "invoice-section", open: card.redemptions.length > 0 },
    el("summary", { textContent: `History (${card.redemptions.length})` }));
  history.append(card.redemptions.length ? el("ul", { className: "gift-history" }, ...[...card.redemptions].reverse().map(historyItem))
    : el("p", { className: "sub", textContent: "Not used yet. Record a Gift card payment on an appointment or invoice, or use the form below." }));

  // Email the card.
  const emailSection = el("details", { className: "invoice-section" }, el("summary", { textContent: "Email the card" }));
  const emailForm = el("form", { className: "gift-inline", noValidate: true });
  const to = el("select");
  for (const address of [...new Set([card.recipient.email, card.purchaser.email].filter(Boolean))]) to.append(new Option(address, address));
  to.append(new Option("Another address…", ""));
  const other = el("input", { type: "email", maxLength: 200, placeholder: "name@example.com", hidden: !!to.value });
  to.onchange = () => { other.hidden = !!to.value; if (!to.value) other.focus(); };
  const send = el("button", { type: "submit", className: "btn primary", textContent: "Send" });
  const emailStatus = el("p", { role: "status" });
  emailForm.append(el("label", { className: "field" }, el("span", { textContent: "Send to" }), to), el("label", { className: "field" }, el("span", { textContent: " " }), other), send);
  emailForm.onsubmit = async event => {
    event.preventDefault();
    const address = to.value || other.value.trim();
    if (!address) { emailStatus.textContent = "Enter an email address."; return; }
    send.disabled = true;
    emailStatus.textContent = "Sending…";
    try {
      renderDetail(await request("email", { id: card.id, to: address }));
      byId("detail-status").textContent = `Emailed the card to ${address}.`;
    } catch (error) { emailStatus.textContent = explain(error); send.disabled = false; }
  };
  emailSection.append(emailForm, emailStatus);

  const sections = [history];
  if (card.status === "active" && card.balanceCents > 0) {
    sections.push(amountForm(card, { summary: "Use by hand", label: "Like a detail paid outside the app", button: "Take off card", action: "use",
      max: card.balanceCents, done: cents => `Took ${money(cents)} off the card.` }));
  }
  if (card.balanceCents < card.originalCents) {
    sections.push(amountForm(card, { summary: "Add money back", label: "Reason, like a correction", button: "Add back", action: "restore",
      max: card.originalCents - card.balanceCents, done: cents => `Added ${money(cents)} back to the card.` }));
  }
  sections.push(emailSection);

  // Void or reactivate.
  const more = el("details", { className: "invoice-section" }, el("summary", { textContent: card.status === "void" ? "Reactivate" : "Void this card" }));
  const statusButton = el("button", { type: "button", className: "btn secondary", textContent: card.status === "void" ? "Reactivate card" : "Void card" });
  const reason = card.status === "void" ? null : el("input", { maxLength: 200, placeholder: "Reason, like refunded", autocomplete: "off" });
  statusButton.onclick = async () => {
    if (card.status !== "void" && !confirm(`Void ${card.code}? It won’t work for payments until you reactivate it. Refund the buyer in Stripe separately if needed.`)) return;
    statusButton.disabled = true;
    try {
      renderDetail(await request(card.status === "void" ? "reactivate" : "void", { id: card.id, reason: reason?.value ?? "" }));
      byId("detail-status").textContent = card.status === "void" ? "Card reactivated." : "Card voided.";
      loadList();
    } catch (error) { byId("detail-status").textContent = explain(error); statusButton.disabled = false; }
  };
  more.append(el("p", { className: "sub", textContent: card.status === "void" ? "Reactivating lets the card pay for work again." : "Voiding stops the card from paying for anything. Its history stays." }),
    ...(reason ? [el("label", { className: "field" }, el("span", { textContent: "Reason" }), reason)] : []), statusButton);
  sections.push(more);

  host.replaceChildren(head, meter, actions, facts, ...sections);
}

// ---- Issue ----
function startIssue() {
  issueForm.reset();
  issueRequest = requestId();
  byId("issue-status").textContent = "";
  show("issue");
  setUrl({ new: "1" });
}
for (const button of document.querySelectorAll("[data-amount]")) {
  button.onclick = () => { issueForm.elements.amount.value = button.dataset.amount; };
}
issueForm.onsubmit = async event => {
  event.preventDefault();
  const status = byId("issue-status");
  const submit = issueForm.querySelector('[type="submit"]');
  const values = issueForm.elements;
  const amountCents = toCents(values.amount.value);
  if (!(amountCents >= 2500 && amountCents <= 500000 && amountCents % 100 === 0)) { status.textContent = messages.invalid_amount; values.amount.focus(); return; }
  const toRecipient = values.toRecipient.checked;
  const sendEmail = values.sendEmail.checked;
  if (sendEmail && !values.purchaserEmail.value.trim() && !(toRecipient && values.recipientEmail.value.trim())) {
    status.textContent = "Add an email address to send the card to, or turn off Email the card now.";
    return;
  }
  submit.disabled = true;
  status.textContent = "Creating…";
  try {
    const card = await request("issue", {
      requestId: issueRequest, amountCents, method: values.method.value, reference: values.reference.value.trim(),
      purchaser: { name: values.purchaserName.value.trim(), email: values.purchaserEmail.value.trim() },
      recipient: { name: values.recipientName.value.trim(), email: values.recipientEmail.value.trim() },
      message: values.message.value.trim(), deliverTo: toRecipient ? "recipient" : "purchaser", sendEmail, note: values.note.value.trim(),
    });
    await loadList();
    show("detail");
    setUrl({ card: card.id });
    renderDetail(card);
    const emailed = card.emailed;
    byId("detail-status").textContent = `Created ${card.code}.` + (emailed ? emailed.failures.length
      ? ` The email didn’t go out (${explain({ code: emailed.failures[0].split(":")[0] })})` : ` Emailed ${emailed.sent === 1 ? "it" : `${emailed.sent} copies`}.` : "");
  } catch (error) {
    status.textContent = explain(error);
  } finally { submit.disabled = false; }
};
byId("cancel-issue").onclick = () => { show("list"); setUrl({}); };

// ---- Navigation and sign-in ----
for (const button of document.querySelectorAll("[data-view]")) {
  button.addEventListener("click", () => {
    if (button.dataset.view === "issue") startIssue();
    else { show("list"); setUrl({}); renderList(); }
  });
}
byId("back-to-list").onclick = () => { show("list"); setUrl({}); renderList(); };
byId("card-filter").onchange = renderList;
byId("card-search").oninput = () => {
  // Searching usually means looking for any card, used up or not.
  if (byId("card-search").value.trim() && byId("card-filter").value === "active") byId("card-filter").value = "all";
  renderList();
};

signInButton.onclick = async () => {
  try { await signInWithPopup(auth, new GoogleAuthProvider()); }
  catch { authStatus.textContent = "Couldn’t sign in. Try again."; }
};
signOutButton.onclick = () => signOut(auth).catch(() => { authStatus.textContent = "Couldn’t sign out. Try again."; });

let started = false;
onAuthStateChanged(auth, async user => {
  workspace.hidden = true;
  signOutButton.hidden = !user;
  signInButton.hidden = !!user;
  authStatus.hidden = false;
  authStatus.textContent = user ? "Loading gift cards…" : "Sign in to manage gift cards.";
  if (!user) return;
  try { ({ cards, summary } = await request("list")); }
  catch (error) { authStatus.textContent = explain(error); return; }
  authStatus.hidden = true;
  workspace.hidden = false;
  renderStats();
  renderList();
  if (started) return;
  started = true;
  const params = new URLSearchParams(location.search);
  if (params.get("card")) openCard(params.get("card"));
  else if (params.has("new")) startIssue();
});
