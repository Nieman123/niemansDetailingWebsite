// Expenses and mileage workspace: receipts read by Claude, automatic job mileage, repeating costs and the
// year-end summary. The server does the reading and the math (functions/expenses.ts); this page shows it.
import { auth } from "./firebase-client.js";
import { GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signOut } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js";

const byId = id => document.getElementById(id);
const authStatus = byId("auth-status");
const signInButton = byId("sign-in");
const signOutButton = byId("sign-out");
const workspace = byId("workspace");
const form = byId("expense-form");
const views = ["list", "edit", "mileage", "taxes", "settings"];

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const wholeDollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const money = cents => dollars.format(cents / 100);
const roundMoney = cents => wholeDollars.format(Math.round(cents / 100));
const milesText = miles => `${Number(miles || 0).toLocaleString("en-US", { maximumFractionDigits: 1 })} mi`;
const shortDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value || "")
  ? new Date(value + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" }) : "";
const longDate = value => new Date(value + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
const toCents = value => {
  const number = Number(String(value).replace(/[$,\s]/g, ""));
  return String(value).trim() && Number.isFinite(number) ? Math.round(number * 100) : NaN;
};
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter(child => child != null && child !== false && child !== ""));
  return node;
};

const messages = {
  access_denied: "This account isn’t on the admin list for this site.",
  sign_in_required: "Sign in again to continue.",
  ai_not_configured: "Receipt reading is off until the Claude API key is in Secret Manager. See Settings.",
  ai_key_rejected: "Claude didn’t accept the API key in Secret Manager. Add a new version with a fresh key.",
  ai_busy: "Claude is busy right now. Try again in a minute.",
  ai_unavailable: "Couldn’t reach Claude. Try again in a minute.",
  receipt_unreadable: "Couldn’t read that one. Try a sharper photo with the whole receipt in frame.",
  not_a_receipt: "That doesn’t look like a receipt, so nothing was logged.",
  unsupported_file: "That file type can’t be read. Use a photo, screenshot or PDF.",
  file_too_large: "That file is over 8 MB. Try a screenshot instead.",
  invalid_date: "Enter a date.",
  vendor_required: "Enter the store or company.",
  lines_required: "Add at least one item.",
  invalid_line: "Each item needs an amount and a category.",
  invalid_total: "The total has to be more than $0.",
  invalid_category: "Pick a category.",
  invalid_frequency: "Choose how often it repeats.",
  destination_required: "Enter where you went.",
  home_required: "Add your home base in Settings first, or type the miles.",
  routing_off: "Mileage lookups aren’t on yet. Turn on the Routes API in Google Cloud, or type the miles.",
  route_not_found: "Couldn’t find a route there. Try adding the town, or type the miles.",
  invalid_miles: "Enter the miles as a number.",
  invalid_rate: "Enter the rate in cents per mile, like 72.5.",
  settings_updated: "Settings changed in another window. Reload the page and try again.",
  telegram_not_configured: "The Telegram bot isn’t set up on this site, so receipts by text can’t be turned on.",
  expense_not_found: "That expense wasn’t found. It may have been deleted.",
};
const explain = error => messages[error?.code] || "Something went wrong. Try again in a minute.";

async function request(action, body = {}) {
  const token = await auth.currentUser?.getIdToken();
  const response = await fetch(`/api/expenses/${action}`, {
    method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.ok) {
    const error = new Error(data?.error || "expense_operation_failed");
    error.code = data?.error;
    throw error;
  }
  return data.result;
}

let data = null;          // the year overview from the server
let year = String(new Date().getFullYear());
let editing = null;       // the expense open in the editor, or { id: null } for a new one
const categoryLabel = key => data.categories.find(category => category.key === key)?.label ?? key;
const counted = key => data.categories.find(category => category.key === key)?.line != null;

// ---- Views ----
const viewDepth = { list: 0, mileage: 0, taxes: 0, settings: 0, edit: 1 };
function show(view) {
  const from = views.find(name => !byId(`view-${name}`).hidden);
  for (const name of views) byId(`view-${name}`).hidden = name !== view;
  if (from && from !== view && viewDepth[from] !== viewDepth[view]) window.NDShell?.slide(byId(`view-${view}`), viewDepth[view] > viewDepth[from] ? "push" : "pop");
  for (const button of document.querySelectorAll(".work-switch [data-view]")) {
    button.setAttribute("aria-pressed", String(button.dataset.view === view || (view === "edit" && button.dataset.view === "list")));
  }
  window.scrollTo(0, 0);
}
function setUrl(params = {}, hash = "") {
  const url = new URL(location.href);
  url.search = new URLSearchParams(Object.entries(params).filter(([, value]) => value)).toString();
  url.hash = hash;
  history.replaceState(null, "", url);
}

// ---- Rendering ----
function fillSelects() {
  const thisYear = Number(data.today.slice(0, 4));
  for (const select of document.querySelectorAll(".year-select")) {
    select.replaceChildren(...[thisYear, thisYear - 1, thisYear - 2].map(value => el("option", { value: String(value), textContent: String(value) })));
    select.value = year;
  }
  for (const select of document.querySelectorAll(".category-select")) {
    const current = select.value;
    select.replaceChildren(...data.categories.filter(category => category.key !== "personal" || !select.closest("#recurring-form"))
      .map(category => el("option", { value: category.key, textContent: category.label })));
    if (current) select.value = current;
  }
}

function renderSetup() {
  const notice = byId("setup-notice");
  const needs = [];
  if (!data.ai.configured) needs.push("see how to add your Claude API key so receipts get read");
  if (!data.settings.homeAddress) needs.push("add your home base so job mileage fills itself in");
  notice.hidden = !needs.length;
  notice.replaceChildren(el("strong", { textContent: "Finish setting up" }),
    el("span", { textContent: `In Settings, ${needs.join(", and ")}. ` }),
    Object.assign(el("button", { type: "button", className: "link-button", textContent: "Open Settings" }), { onclick: () => openView("settings") }));
  byId("add-tip").textContent = data.telegram.connected
    ? "Easiest: text a photo or screenshot to your Telegram bot. Amazon order screenshots work too."
    : "Snap a photo, pick a screenshot (Amazon orders work), or choose a PDF. You can pick several at once.";
}

function renderTiles() {
  const summary = data.summary;
  const setTile = (id, value, note) => { byId(id).querySelector("strong").textContent = value; byId(id).querySelector("small").textContent = note; };
  setTile("tile-spent", roundMoney(summary.expenseCents), `${data.expenses.length} receipt${data.expenses.length === 1 ? "" : "s"} in ${year}`);
  setTile("tile-miles", roundMoney(summary.mileageCents), `${milesText(summary.miles)} at ${data.rateTenths / 10}¢ a mile`);
  setTile("tile-profit", roundMoney(summary.profitCents), `${roundMoney(summary.revenueCents)} revenue, less expenses and mileage`);
}

function renderList() {
  const filter = byId("expense-filter").value;
  const term = byId("expense-search").value.trim().toLowerCase();
  const visible = data.expenses.filter(expense => {
    if (filter === "review" && expense.status !== "review") return false;
    if (filter === "recurring" && !expense.recurringId) return false;
    if (filter === "personal" && !expense.lines.some(line => line.category === "personal")) return false;
    return !term || [expense.vendor, expense.note, ...expense.lines.map(line => line.description)].some(value => (value || "").toLowerCase().includes(term));
  });
  const list = byId("expense-list");
  const review = data.expenses.filter(expense => expense.status === "review").length;
  if (review && filter === "all") {
    const filterButton = el("button", { type: "button", className: "link-button", textContent: `${review} receipt${review === 1 ? "" : "s"} to check` });
    filterButton.onclick = () => { byId("expense-filter").value = "review"; renderList(); };
    list.replaceChildren(el("p", { className: "expense-review-note" }, filterButton, " Claude wasn’t sure about something on them."));
  } else list.replaceChildren();
  if (!visible.length) {
    list.append(el("div", { className: "invoice-empty" },
      el("p", { textContent: data.expenses.length ? "Nothing matches." : `No expenses for ${year} yet.` }),
      data.expenses.length ? null : el("p", { className: "sub", textContent: "Add a receipt above and it shows up here in a few seconds." })));
    return;
  }
  list.append(...visible.map(expense => {
    const row = el("a", { className: "invoice-row expense-row", href: `/admin/expenses?id=${encodeURIComponent(expense.id)}` });
    row.onclick = event => { event.preventDefault(); openExpense(expense.id); };
    const categories = [...new Set(expense.lines.map(line => categoryLabel(line.category)))];
    const personal = expense.lines.filter(line => line.category === "personal").reduce((sum, line) => sum + line.cents, 0);
    const pill = (label, state) => { const node = el("span", { className: "invoice-pill", textContent: label }); node.dataset.state = state; return node; };
    const pills = [expense.status === "review" ? pill("Check", "open") : null, expense.recurringId ? pill("Repeats", "void") : null, expense.source === "stripe" ? pill("Automatic", "void") : null].filter(Boolean);
    row.append(
      el("span", { className: "invoice-row__main" },
        el("strong", { textContent: expense.vendor }),
        el("span", { textContent: [shortDate(expense.date), categories.slice(0, 2).join(", ") + (categories.length > 2 ? ` +${categories.length - 2}` : ""),
          personal ? `${money(personal)} personal` : "", expense.receipt || ["recurring", "stripe"].includes(expense.source) ? "" : "No receipt"].filter(Boolean).join(" · ") })),
      el("span", { className: "invoice-row__amount" }, el("strong", { textContent: money(expense.totalCents) }), ...pills));
    return row;
  }));
}

function renderRecurring() {
  const list = byId("recurring-list");
  const active = data.recurring.filter(item => !item.endDate || item.endDate >= data.today);
  list.replaceChildren(...active.map(item => {
    const stop = el("button", { type: "button", className: "btn quiet", textContent: "Stop" });
    stop.onclick = async () => {
      stop.disabled = true;
      try { data = await request("stop-recurring", { id: item.id, year }); renderAll(); }
      catch (error) { byId("recurring-status").textContent = explain(error); stop.disabled = false; }
    };
    return el("li", {},
      el("span", {}, el("strong", { textContent: item.vendor }), el("br"),
        el("small", { className: "sub", textContent: `${money(item.cents)} ${item.frequency === "yearly" ? "a year" : "a month"} · ${categoryLabel(item.category)}` })),
      stop);
  }));
  if (!active.length) list.append(el("li", { className: "sub", textContent: "None yet." }));
}

function tripStatus(trip) {
  if (typeof trip.manualMiles === "number") return "You set the miles";
  if (trip.status === "needs_home") return "Needs your home base";
  if (trip.status === "routing_off") return "Waiting for the Routes API";
  if (trip.status === "failed") return trip.problem || "Couldn’t find the route";
  return trip.kind === "jobs" ? "Worked out from your jobs" : trip.roundTrip === false ? "One way" : "Round trip";
}

function renderMileage() {
  const summary = data.summary;
  const setTile = (id, value, note) => { byId(id).querySelector("strong").textContent = value; byId(id).querySelector("small").textContent = note; };
  setTile("tile-total-miles", milesText(summary.miles), `${roundMoney(summary.mileageCents)} deduction at ${data.rateTenths / 10}¢`);
  setTile("tile-job-miles", milesText(summary.jobMiles), "Logged when you finish a job");
  setTile("tile-errand-miles", milesText(summary.errandMiles), "Logged by you or your Telegram bot");
  byId("mileage-intro").textContent = data.settings.autoMileage
    ? "Each day you finish jobs, the drive from home to every job and back home is logged for you. Supply runs you add below, or text “trip Lowe’s Arden” to your bot."
    : "Automatic job mileage is off in Settings.";
  const callout = byId("mileage-callout");
  const waiting = data.trips.filter(trip => ["needs_home", "routing_off", "failed"].includes(trip.status) && typeof trip.manualMiles !== "number");
  const routingOff = waiting.some(trip => trip.status === "routing_off");
  const allGood = !waiting.length && !data.mileagePending && data.trips.some(trip => trip.kind === "jobs");
  // Stays on screen once trips exist too, so a missed job day can always be looked at again.
  callout.hidden = false;
  callout.classList.toggle("quiet", allGood);
  const fill = el("button", { type: "button", className: "btn secondary", textContent: allGood ? "Check for missing days" : `Fill in ${year} job mileage` });
  fill.onclick = async () => {
    fill.disabled = true;
    fill.textContent = "Working it out…";
    try { ({ overview: data } = await request("rebuild-mileage", { year })); renderAll(); }
    catch (error) { fill.textContent = explain(error); }
  };
  callout.replaceChildren(
    el("strong", { textContent: routingOff ? "Turn on the Routes API" : waiting.length ? `${waiting.length} day${waiting.length === 1 ? "" : "s"} still need miles` : allGood ? "Missing a job day?" : "Fill in past jobs" }),
    el("span", { textContent: routingOff ? "Google needs the Routes API switched on before it can measure drives. Once it’s on, these fill in by themselves."
      : !data.settings.homeAddress ? "Add your home base in Settings, then the miles fill in."
        : waiting.length ? "Google couldn’t measure these. Open one to type the miles."
          : allGood ? `Look again at every job you finished in ${year}. Days already logged stay as they are.` : `Work out the miles for every job you finished in ${year} so far.` }),
    data.settings.homeAddress && !routingOff ? fill : null);

  const list = byId("trip-list");
  if (!data.trips.length) {
    list.replaceChildren(el("div", { className: "invoice-empty" }, el("p", { textContent: `No trips logged for ${year} yet.` })));
    return;
  }
  const focus = new URLSearchParams(location.search).get("trip");
  list.replaceChildren(...data.trips.map(trip => {
    const miles = typeof trip.manualMiles === "number" ? trip.manualMiles : trip.miles;
    const item = el("details", { className: "invoice-section trip-row" });
    item.open = trip.id === focus;
    const where = trip.kind === "jobs" ? trip.stops.map(stop => stop.address.split(",").slice(0, 2).join(",")).join(" → ") : trip.destination;
    item.append(el("summary", {},
      el("span", { className: "invoice-row__main" }, el("strong", { textContent: trip.purpose }), el("span", { textContent: `${shortDate(trip.date)} · ${tripStatus(trip)}` })),
      el("strong", { className: "trip-miles", textContent: typeof miles === "number" ? milesText(miles) : "—" })));
    const editor = el("form", { className: "expense-inline-form" });
    const input = el("input", { name: "miles", inputMode: "decimal", maxLength: 7, value: typeof miles === "number" ? String(miles) : "" });
    const status = el("p", { role: "status" });
    editor.append(el("p", { className: "sub", textContent: where ? `Home → ${where}${trip.kind === "errand" && trip.roundTrip === false ? "" : " → Home"}` : "" }),
      el("label", { className: "field" }, el("span", { textContent: "Miles" }), input),
      el("button", { type: "submit", className: "btn secondary", textContent: "Save miles" }));
    if (typeof trip.manualMiles === "number" && trip.kind === "jobs") {
      const reset = el("button", { type: "button", className: "btn quiet", textContent: "Use Google’s miles" });
      reset.onclick = () => saveTrip(trip.id, null, status);
      editor.append(reset);
    }
    const remove = el("button", { type: "button", className: "btn quiet", textContent: trip.kind === "jobs" ? "Not a business drive" : "Delete" });
    remove.onclick = async () => {
      remove.disabled = true;
      try { await request("delete-trip", { id: trip.id }); await load(); }
      catch (error) { status.textContent = explain(error); remove.disabled = false; }
    };
    editor.append(remove, status);
    editor.onsubmit = event => {
      event.preventDefault();
      const value = Number(input.value.replace(/[^\d.]/g, ""));
      if (!input.value.trim() || !Number.isFinite(value)) { status.textContent = messages.invalid_miles; return; }
      saveTrip(trip.id, value, status);
    };
    item.append(editor);
    return item;
  }));
}
async function saveTrip(id, miles, status) {
  status.textContent = "Saving…";
  try { await request("save-trip", { id, miles }); await load(); }
  catch (error) { status.textContent = explain(error); }
}

function renderTaxes() {
  const summary = data.summary;
  const rows = [
    ["Revenue (before sales tax)", money(summary.revenueCents)],
    ["Business spending", money(summary.expenseCents)],
    [`Mileage: ${milesText(summary.miles)} at ${data.rateTenths / 10}¢`, money(summary.mileageCents)],
    ["Total deductions", money(summary.deductionsCents)],
    ["Net profit", money(summary.profitCents)],
  ];
  byId("year-summary").replaceChildren(...rows.flatMap(([label, value], index) => [
    el("dt", { textContent: label, className: index === rows.length - 1 ? "strong" : "" }), el("dd", { textContent: value, className: index === rows.length - 1 ? "strong" : "" })]));
  byId("schedule-rows").replaceChildren(...summary.scheduleC.map(row => el("tr", {},
    el("td", { textContent: row.line }), el("td", {}, el("strong", { textContent: row.label }), el("br"), el("small", { className: "sub", textContent: row.categories.join(", ") })),
    el("td", { textContent: money(row.cents) }))));
  if (!summary.scheduleC.length) byId("schedule-rows").append(el("tr", {}, el("td", { colSpan: 3, textContent: "Nothing logged yet." })));
  byId("category-rows").replaceChildren(...summary.categories.map(row => el("tr", {},
    el("td", { textContent: row.label }), el("td", { textContent: money(row.cents) }), el("td", { textContent: row.counted ? "Yes" : row.key === "vehicle" ? "No, mileage covers it" : "No, personal" }))));
  byId("taxes-note").textContent = [
    summary.review ? `${summary.review} receipt${summary.review === 1 ? " still needs" : "s still need"} a check on the Expenses tab.` : "",
    "Revenue matches the Dashboard: finished jobs and stand-alone invoices, counted when the work was done. Using the mileage rate means gas, repairs and car insurance aren’t deducted separately; parking and tolls still are. Meals count at half.",
  ].filter(Boolean).join(" ");
}

function renderSettings() {
  const settingsForm = byId("expense-settings");
  settingsForm.elements.homeAddress.value = data.settings.homeAddress;
  settingsForm.elements.autoMileage.checked = data.settings.autoMileage;
  byId("rate-year").textContent = year;
  const irs = data.irsRates[year];
  byId("rate-hint").textContent = irs ? `IRS rate is ${irs / 10}¢` : "Cents per mile. Check the IRS rate each January";
  settingsForm.elements.rate.value = String(data.rateTenths / 10);
  byId("ai-status").textContent = data.ai.configured
    ? `On. Claude is reading your receipts with the key ending ${data.ai.hint.replace("…", "")} from Google Secret Manager. Each receipt costs a few cents on your Anthropic account.`
    : "Off. Add your Claude API key to Google Secret Manager as EXPENSES_ANTHROPIC_CONFIG, with the value {\"apiKey\":\"sk-ant-…\"}. It’s picked up within a minute, no redeploy needed.";
  const fees = data.stripeFees ?? {};
  byId("stripe-fee-status").textContent = fees.problem === "permission"
    ? "Waiting on Stripe. Your site’s Stripe key can’t read your balance yet: in Stripe, go to Developers → API keys, edit the site’s restricted key, set Balance to Read, then press Check Stripe now."
    : fees.problem === "error" ? "Stripe didn’t answer last time. It tries again every morning, or press Check Stripe now."
      : fees.synced ? "On. Every morning, the fees Stripe took from deposits, balances, invoices and gift cards are added as a “Stripe” expense under Payment fees. Nothing to enter."
        : "Every morning, the fees Stripe took from your payments are added as a “Stripe” expense under Payment fees, starting with this year so far.";
  byId("telegram-status").textContent = !data.telegram.available
    ? "The Telegram bot that sends your booking alerts isn’t set up on this site, so this isn’t available here."
    : data.telegram.connected ? `On. Text a receipt photo, screenshot or PDF to your bot and it’s logged. You can also text “trip Lowe’s Arden” to log a supply run.`
      : "Your booking-alert bot can take receipts too. Turn this on, then text it a photo.";
  byId("connect-telegram").hidden = !data.telegram.available;
  byId("connect-telegram").textContent = data.telegram.connected ? "Reconnect" : "Turn on receipts by text";
}

function renderAll() {
  fillSelects();
  renderSetup();
  renderTiles();
  renderList();
  renderRecurring();
  renderMileage();
  renderTaxes();
  renderSettings();
}

async function load() {
  data = await request("overview", { year });
  renderAll();
}

// ---- Receipts ----
// Photos are shrunk on the phone before upload: quicker to send and plenty sharp for reading.
async function prepareFile(file) {
  if (file.type === "application/pdf") return { contentType: file.type, blob: file };
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
    const canvas = Object.assign(document.createElement("canvas"), { width: Math.round(bitmap.width * scale), height: Math.round(bitmap.height * scale) });
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.86));
    return { contentType: "image/jpeg", blob };
  } catch {
    return { contentType: file.type, blob: file };
  }
}
const toBase64 = blob => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).split(",")[1]);
  reader.onerror = reject;
  reader.readAsDataURL(blob);
});

async function scanFiles(files) {
  const status = byId("scan-status");
  const results = [];
  for (const [index, file] of files.entries()) {
    status.textContent = files.length > 1 ? `Reading receipt ${index + 1} of ${files.length}…` : "Reading your receipt…";
    try {
      const { contentType, blob } = await prepareFile(file);
      const expense = await request("scan", { contentType, data: await toBase64(blob) });
      results.push({ ok: true, expense });
    } catch (error) {
      results.push({ ok: false, name: file.name, error });
    }
  }
  await load();
  const good = results.filter(result => result.ok);
  const bad = results.filter(result => !result.ok);
  status.textContent = [
    good.length === 1 ? `Logged ${money(good[0].expense.totalCents)} at ${good[0].expense.vendor}.` : good.length ? `Logged ${good.length} receipts.` : "",
    good.some(result => result.expense.status === "review") ? "One needs a quick check." : "",
    bad.length ? `${bad.length === 1 ? "" : `${bad.length} didn’t work. `}${explain(bad[0].error)}` : "",
  ].filter(Boolean).join(" ");
  if (good.length === 1 && good[0].expense.status === "review") openExpense(good[0].expense.id);
}
byId("receipt-files").onchange = event => {
  const files = [...event.target.files];
  event.target.value = "";
  if (files.length) scanFiles(files);
};
byId("paste-read").onclick = async () => {
  const text = byId("paste-text").value.trim();
  const status = byId("scan-status");
  if (!text) return;
  status.textContent = "Reading it…";
  try {
    const expense = await request("scan", { text });
    byId("paste-text").value = "";
    byId("paste-text").closest("details").open = false;
    await load();
    status.textContent = `Logged ${money(expense.totalCents)} at ${expense.vendor}.`;
  } catch (error) { status.textContent = explain(error); }
};

// ---- Editing one expense ----
function lineRow(line = { description: "", cents: null, category: "supplies" }) {
  const select = el("select", { name: "category", className: "category-select", "aria-label": "Category" });
  select.append(...data.categories.map(category => el("option", { value: category.key, textContent: category.label })));
  select.value = line.category;
  const remove = el("button", { type: "button", className: "btn quiet", textContent: "×", title: "Remove item", "aria-label": "Remove item" });
  const row = el("div", { className: "expense-line" },
    el("label", { className: "field" }, el("span", { className: "visually-hidden", textContent: "Item" }), el("input", { name: "description", maxLength: 120, value: line.description, placeholder: "Item" })),
    el("label", { className: "field" }, el("span", { className: "visually-hidden", textContent: "Category" }), select),
    el("label", { className: "field" }, el("span", { className: "visually-hidden", textContent: "Amount" }), el("input", { name: "amount", inputMode: "decimal", value: line.cents == null ? "" : (line.cents / 100).toFixed(2), placeholder: "$0.00" })),
    remove);
  remove.onclick = () => { if (byId("expense-lines").children.length > 1) { row.remove(); renderTotals(); } };
  row.addEventListener("input", renderTotals);
  return row;
}
function readLines() {
  return [...byId("expense-lines").children].map(row => ({
    description: row.querySelector("[name=description]").value.trim(),
    category: row.querySelector("[name=category]").value,
    cents: toCents(row.querySelector("[name=amount]").value),
  }));
}
function renderTotals() {
  const lines = readLines().filter(line => Number.isFinite(line.cents));
  const total = lines.reduce((sum, line) => sum + line.cents, 0);
  const personal = lines.filter(line => line.category === "personal").reduce((sum, line) => sum + line.cents, 0);
  const notCounted = lines.filter(line => !counted(line.category)).reduce((sum, line) => sum + line.cents, 0);
  const rows = [["Total paid", money(total)]];
  if (editing?.taxCents) rows.push(["Sales tax (spread across the items)", money(editing.taxCents)]);
  if (personal) rows.push(["Personal, left out", money(personal)]);
  if (notCounted - personal) rows.push(["Covered by the mileage rate", money(notCounted - personal)]);
  rows.push(["Counts as a business expense", money(total - notCounted)]);
  byId("expense-totals").replaceChildren(...rows.flatMap(([label, value], index) => [
    el("dt", { textContent: label, className: index === rows.length - 1 ? "strong" : "" }), el("dd", { textContent: value, className: index === rows.length - 1 ? "strong" : "" })]));
}

async function showReceipt(expense) {
  const figure = byId("receipt-preview");
  figure.hidden = !expense?.receipt;
  figure.replaceChildren();
  if (!expense?.receipt) return;
  figure.append(el("p", { className: "sub", textContent: "Loading the receipt…" }));
  try {
    const file = await request("receipt", { id: expense.id });
    if (editing?.id !== expense.id) return;
    const url = URL.createObjectURL(await (await fetch(`data:${file.contentType};base64,${file.data}`)).blob());
    figure.replaceChildren(file.contentType === "application/pdf"
      ? el("a", { href: url, target: "_blank", rel: "noopener", className: "btn secondary", textContent: "Open the PDF receipt" })
      : el("a", { href: url, target: "_blank", rel: "noopener" }, el("img", { src: url, alt: `Receipt from ${expense.vendor}` })));
  } catch {
    figure.replaceChildren(el("p", { className: "sub", textContent: "Couldn’t load the receipt image." }));
  }
}

function openExpense(id) {
  const expense = id ? data.expenses.find(item => item.id === id) : null;
  if (id && !expense) { byId("scan-status").textContent = messages.expense_not_found; return; }
  editing = expense ? { ...expense } : { id: null, taxCents: 0 };
  byId("edit-heading").textContent = expense ? expense.vendor : "New expense";
  form.elements.vendor.value = expense?.vendor ?? "";
  form.elements.date.value = expense?.date ?? data.today;
  form.elements.note.value = expense?.note ?? "";
  byId("expense-lines").replaceChildren(...(expense?.lines ?? [undefined]).map(line => lineRow(line)));
  const review = byId("edit-review");
  review.hidden = expense?.status !== "review";
  review.replaceChildren(el("strong", { textContent: "Give this one a quick check" }), el("span", { textContent: `${expense?.reviewReason || ""} Saving marks it checked.` }));
  byId("delete-expense").hidden = !expense;
  byId("edit-status").textContent = expense?.recurringId ? "This is a repeating cost. Deleting it skips just this one."
    : expense?.source === "stripe" ? "Added from Stripe automatically. If you edit or delete it, it stays the way you leave it." : "";
  renderTotals();
  showReceipt(expense);
  show("edit");
  setUrl(expense ? { id: expense.id } : { new: "1" });
  byId("edit-heading").focus({ preventScroll: true });
}
form.onsubmit = async event => {
  event.preventDefault();
  const status = byId("edit-status");
  const lines = readLines();
  if (lines.some(line => !Number.isFinite(line.cents))) { status.textContent = messages.invalid_line; return; }
  status.textContent = "Saving…";
  try {
    await request("save-expense", { id: editing.id ?? undefined, vendor: form.elements.vendor.value, date: form.elements.date.value,
      note: form.elements.note.value, taxCents: editing.taxCents ?? 0, lines });
    await load();
    backToList();
  } catch (error) { status.textContent = explain(error); }
};
byId("delete-expense").onclick = async () => {
  const button = byId("delete-expense");
  if (button.dataset.confirm !== "yes") { button.dataset.confirm = "yes"; button.textContent = "Tap again to delete"; return; }
  try {
    await request("delete-expense", { id: editing.id });
    await load();
    backToList();
  } catch (error) { byId("edit-status").textContent = explain(error); }
};
byId("add-expense-line").onclick = () => { byId("expense-lines").append(lineRow({ description: "", cents: null, category: readLines().at(-1)?.category ?? "supplies" })); };
function backToList() {
  editing = null;
  const button = byId("delete-expense");
  delete button.dataset.confirm;
  button.textContent = "Delete";
  show("list");
  setUrl();
}
document.querySelector("[data-back]").onclick = backToList;
byId("new-expense").onclick = () => openExpense(null);

// ---- Repeating costs, trips and settings ----
byId("recurring-form").onsubmit = async event => {
  event.preventDefault();
  const target = event.target;
  const status = byId("recurring-status");
  const cents = toCents(target.elements.amount.value);
  if (!Number.isFinite(cents) || cents <= 0) { status.textContent = "Enter the amount."; return; }
  status.textContent = "Saving…";
  try {
    data = await request("save-recurring", { year, vendor: target.elements.vendor.value, category: target.elements.category.value, cents,
      frequency: target.elements.frequency.value, startDate: target.elements.startDate.value });
    target.reset();
    renderAll();
    status.textContent = "Added. Past charges this year are logged too.";
  } catch (error) { status.textContent = explain(error); }
};

byId("trip-form").onsubmit = async event => {
  event.preventDefault();
  const target = event.target;
  const status = byId("trip-status");
  const typed = target.elements.miles.value.trim();
  const miles = typed ? Number(typed.replace(/[^\d.]/g, "")) : null;
  if (typed && !Number.isFinite(miles)) { status.textContent = messages.invalid_miles; return; }
  status.textContent = typed ? "Saving…" : "Working out the miles…";
  try {
    const trip = await request("add-trip", { date: target.elements.date.value, destination: target.elements.destination.value,
      purpose: target.elements.purpose.value, roundTrip: target.elements.roundTrip.checked, ...(miles ? { miles } : {}) });
    target.reset();
    target.elements.date.value = data.today;
    target.elements.roundTrip.checked = true;
    await load();
    byId("trip-status").textContent = `Logged ${milesText(trip.miles)}.`;
  } catch (error) { status.textContent = explain(error); }
};

byId("expense-settings").onsubmit = async event => {
  event.preventDefault();
  const target = event.target;
  const status = byId("settings-status");
  const rate = Number(target.elements.rate.value.replace(/[^\d.]/g, ""));
  if (!Number.isFinite(rate) || rate < 10 || rate > 200) { status.textContent = messages.invalid_rate; return; }
  const rates = { ...data.settings.mileageRates };
  const tenths = Math.round(rate * 10);
  if (tenths === data.irsRates[year]) delete rates[year]; else rates[year] = tenths;
  const homeChanged = target.elements.homeAddress.value.trim() !== data.settings.homeAddress;
  status.textContent = homeChanged ? "Saving and working out your mileage…" : "Saving…";
  try {
    data = await request("save-settings", { year, homeAddress: target.elements.homeAddress.value, autoMileage: target.elements.autoMileage.checked,
      mileageRates: rates, revision: data.settings.revision });
    renderAll();
    status.textContent = "Saved.";
  } catch (error) { status.textContent = explain(error); }
};
byId("sync-stripe-fees").onclick = async () => {
  const button = byId("sync-stripe-fees");
  const status = byId("stripe-fee-form-status");
  button.disabled = true;
  status.textContent = "Checking Stripe…";
  try {
    const { days, overview } = await request("sync-stripe-fees", { year });
    data = overview;
    renderAll();
    status.textContent = data.stripeFees?.problem ? "" : days ? `Added fees for ${days} day${days === 1 ? "" : "s"}.` : "All caught up.";
  } catch (error) { status.textContent = explain(error); }
  button.disabled = false;
};
byId("connect-telegram").onclick = async () => {
  const status = byId("telegram-form-status");
  status.textContent = "Connecting…";
  try {
    data.telegram = await request("connect-telegram");
    renderSettings();
    renderSetup();
    status.textContent = "Done. Your bot just sent you a message with how it works.";
  } catch (error) { status.textContent = explain(error); }
};

// ---- Year-end exports ----
const csvCell = value => /[",\n]/.test(String(value)) ? `"${String(value).replace(/"/g, '""')}"` : String(value);
function download(name, rows) {
  const blob = new Blob([rows.map(row => row.map(csvCell).join(",")).join("\n")], { type: "text/csv" });
  const link = el("a", { href: URL.createObjectURL(blob), download: name });
  document.body.append(link);
  link.click();
  link.remove();
}
byId("csv-expenses").onclick = () => download(`expenses-${year}.csv`, [
  ["Date", "Store", "Item", "Category", "Schedule C line", "Amount", "Receipt total", "Status", "Note"],
  ...[...data.expenses].reverse().flatMap(expense => expense.lines.map(line => {
    const category = data.categories.find(item => item.key === line.category);
    return [expense.date, expense.vendor, line.description, category?.label ?? line.category, category?.line ?? "Not deducted", (line.cents / 100).toFixed(2),
      (expense.totalCents / 100).toFixed(2), expense.status === "review" ? "Needs a check" : "OK", expense.note];
  })),
]);
byId("csv-mileage").onclick = () => download(`mileage-log-${year}.csv`, [
  ["Date", "Purpose", "Route", "Miles", `Deduction at ${data.rateTenths / 10} cents`],
  ...[...data.trips].reverse().map(trip => {
    const miles = typeof trip.manualMiles === "number" ? trip.manualMiles : trip.miles ?? 0;
    const route = trip.kind === "jobs" ? ["Home", ...trip.stops.map(stop => stop.address), "Home"].join(" -> ") : `Home -> ${trip.destination}${trip.roundTrip === false ? "" : " -> Home"}`;
    return [trip.date, trip.purpose, route, miles.toFixed(1), (miles * data.rateTenths / 1000).toFixed(2)];
  }),
  ["", "Total", "", data.summary.miles.toFixed(1), (data.summary.mileageCents / 100).toFixed(2)],
]);
byId("print-summary").onclick = () => {
  const sheet = byId("print-sheet");
  sheet.replaceChildren(
    el("h1", { textContent: `Nieman’s Detailing: ${year} business summary` }),
    el("p", { textContent: `Prepared ${longDate(data.today)} from the business’s own records. An organized summary, not tax advice.` }),
    byId("year-summary").cloneNode(true),
    el("h2", { textContent: "Schedule C lines" }), byId("schedule-rows").closest("table").cloneNode(true),
    el("h2", { textContent: "By category" }), byId("category-rows").closest("table").cloneNode(true),
    el("p", { textContent: `Mileage: ${milesText(data.summary.miles)} (${milesText(data.summary.jobMiles)} to jobs, ${milesText(data.summary.errandMiles)} errands) from a dated log kept as each trip happened. Full log and receipts are in the CSV files.` }));
  window.print();
};

// ---- Navigation and sign-in ----
function openView(view) {
  if (view === "settings") setUrl({}, "settings"); else setUrl();
  if (view === "mileage") { const date = byId("trip-form").elements.date; if (!date.value) date.value = data.today; }
  if (view === "list") backToList(); else show(view);
}
for (const button of document.querySelectorAll(".work-switch [data-view]")) button.addEventListener("click", () => openView(button.dataset.view));
for (const select of document.querySelectorAll(".year-select")) {
  select.addEventListener("change", async () => {
    year = select.value;
    try { await load(); } catch (error) { byId("scan-status").textContent = explain(error); }
  });
}
byId("expense-filter").onchange = renderList;
byId("expense-search").oninput = renderList;
byId("recurring-form").elements.startDate.value = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });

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
  authStatus.textContent = user ? "Loading expenses…" : "Sign in to see expenses.";
  if (!user) return;
  try { await load(); }
  catch (error) { authStatus.textContent = explain(error); return; }
  authStatus.hidden = true;
  workspace.hidden = false;
  if (started) return;
  started = true;
  const params = new URLSearchParams(location.search);
  if (params.get("id")) openExpense(params.get("id"));
  else if (params.get("trip")) show("mileage");
  else if (params.has("new")) openExpense(null);
  else if (location.hash === "#settings") show("settings");
  else if (location.hash === "#mileage") show("mileage");
  else if (location.hash === "#taxes") show("taxes");
});
