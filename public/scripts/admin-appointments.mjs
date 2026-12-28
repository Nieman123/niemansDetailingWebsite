import { appointmentsEnabled, auth } from "./firebase-client.js";
import { GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signOut } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js";
import { easternInput, slotPicker } from "./slot-picker.mjs?v=20261221";
import { showTimeCheck } from "./owner-time-check.mjs";
import { appointmentMoney, appointmentRequest, appointmentTime, detailOptionsText, easternStart, fillDurationSelect, taxRateLabel, shortMoney, vehicleLabels } from "./appointment-utils.mjs?v=20261221";
import { servicePicker } from "./service-picker.mjs?v=20261223";
import { jobPhotoBoard } from "./appointment-photos.mjs?v=20261205b";
import { itemLines, itemTotals, itemsEditor } from "./booking-items.mjs?v=20261223";
import { engineUpgradeBooked, pricesFor } from "./bundle-price.mjs?v=20261228";
import { clearJobNotes, hasUnsavedJobNotes, jobScreen, jobWorkspace, privateNotesCard, rescheduleWorkspace, setupBookingSettings, setupFollowUpSettings, setupTaxSettings, statusLabels } from "./appointment-admin-tools.mjs?v=20261223";

const byId = id => document.getElementById(id);
const form = byId("create-booking");
const fields = form.elements;
const formStatus = byId("form-status");
const authStatus = byId("auth-status");
const listStatus = byId("list-status");
const workspace = byId("workspace");
const list = byId("appointments-list");
const signIn = byId("sign-in");
const signOutButton = byId("sign-out");
const links = new Map();
const filter = byId("filter-appointments");
const search = byId("search-appointments");
const loadOlder = byId("load-older");
let olderCursor = null;
const detail = byId("owner-detail");
const detailStatus = byId("detail-status");
const params = new URLSearchParams(location.search);
let recordId = params.get("appointment");
let pickerReady = false;
let selectedSlot = null;
if ([...filter.options].some(option => option.value === params.get("filter"))) filter.value = params.get("filter");

function appointmentUrl(id) {
  const query = new URLSearchParams();
  if (id) query.set("appointment", id);
  if (filter.value !== "open") query.set("filter", filter.value);
  return "/admin/appointments" + (query.size ? "?" + query : "");
}
// "open" is the default queue: every unfinished booking, soonest appointment first, sorted by the server.
const feedback = () => recordId ? detailStatus : listStatus;
const refundBanner = Object.assign(document.createElement("p"), { className: "appointment-notice refund-banner", hidden: true });
listStatus.before(refundBanner);
// Keep the queue current when you come back to the app or leave it open.
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && !recordId && !byId("workspace").hidden) refreshList(); });
// Skip the auto-refresh after "Show older" so the extra rows don't vanish while you read them.
setInterval(() => { if (document.visibilityState === "visible" && !recordId && !byId("workspace").hidden && !byId("view-queue").hidden && list.querySelectorAll(".appointment-queue-row").length <= 50) refreshList(); }, 60000);
const messages = {
  access_denied: "This account isn’t on the admin list for this site.",
  sign_in_required: "Sign in to manage appointments.",
  record_not_found: "The selected client or lead could not be found.",
  invalid_identifier: "The selected client or lead link is invalid.",
  invalid_details: "Enter a name and either a valid US phone number or email address.",
  invalid_time: "Choose a future appointment with a duration from 15 minutes to seven days.",
  invalid_price: "Enter a valid estimated total.",
  time_unavailable: "This time overlaps another booking or calendar event. Choose another time, or tick “Book it anyway” to keep it.",
  link_unavailable: "Share links are available for active, confirmed appointments.",
  calendar_unavailable: "The configured calendars couldn't be checked.",
  stripe_unavailable: "Configure Stripe test credentials before creating deposit links.",
  stripe_config_unavailable: "The booking API could not load a valid APPOINTMENT_STRIPE_CONFIG. Check its latest Secret Manager version and the runtime service account’s access.",
  calendar_config_unavailable: "Stripe configuration loaded. Check APPOINTMENT_GOOGLE_CONFIG, including three distinct calendar IDs and the runtime service account’s access.",
  booking_unavailable: "Stripe and all three calendars must be configured to enable public booking.",
  checkout_active: "The customer just opened a payment page. Try again in a few minutes.",
  checkout_too_close: "Choose a time at least 36 minutes away to accept a deposit.",
  status_changed: "This appointment changed. Refresh the list and try again.",
  invalid_start_time: "Pick a start time from the last 24 hours that isn't in the future.",
  pause_limit: "This job has hit the limit on timer pauses.",
  scope_acceptance_required: "Record the agreed scope changes and confirm customer approval for the price increase.",
  invalid_payment: "Enter a payment amount and select its method.",
  invalid_tip: "A tip has to be a positive amount, and a gift card can only cover the balance.",
  receipt_unavailable: "Receipts are available once the job is completed.",
  no_payments: "Record a payment before sending a receipt.",
  email_required: "Add the customer’s email to send a receipt.",
  invalid_email: "That email address doesn’t look right.",
  email_not_configured: "Email isn’t set up on this site yet, so the receipt couldn’t be sent.",
  test_recipient_only: "This is the test site, so it only emails the allow-listed test inboxes. Production emails anyone.",
  email_delivery_failed: "The receipt email couldn’t be sent. Try again in a minute.",
  invalid_follow_up_settings: "Add an https Google review link to turn on review requests.",
  invalid_line_items: "Check the invoice lines. Their amounts must add up to the final total.",
  check_pending: "Clear or return the pending check before recording another payment.",
  gift_card_invalid: "Enter the gift card code, like ND-XXXX-XXXX-XXXX.",
  gift_card_not_found: "No gift card has that code.",
  gift_card_void: "That gift card is void.",
  gift_card_short: "That’s more than the gift card has left. Check its balance on the Gift cards page.",
  gift_card_empty: "That gift card has nothing left on it.",
  payment_review_required: "Reconcile the Stripe refund or dispute before recording another payment.",
  invalid_booking_settings: "Check the days, hours, ZIP codes, blocked dates, and service lines.",
  settings_updated: "These settings were updated elsewhere. Reload before saving.",
  invalid_tax_settings: "Enter a tax rate between 0.01% and 20%, and a tax account number using letters, numbers, dashes, or spaces.",
  tax_settings_changed: "The sales tax setting changed. Reload the appointment and try again.",
  maintenance_unavailable: "This job is outside the maintenance invitation window.",
};

let context = {};
let services = [];
let autoEstimate = null;
let requestId = crypto.randomUUID();
let scope = 0;
let authScope;
let saving = false;
let servicePickerView;

const explain = error => messages[error.code] || "Something went wrong. Try again.";
const ownerRequest = async (action, body = {}) => appointmentRequest(action, body, await auth.currentUser?.getIdToken());
const calendar = slotPicker(byId("owner-slot-calendar"), {
  status: byId("owner-calendar-status"), retry: byId("owner-calendar-retry"),
  getSlots(month) {
    const durationMinutes = Number(fields.durationMinutes.value);
    if (!fields.durationMinutes.validity.valid) return Promise.reject({ code: "invalid_time" });
    return ownerRequest("admin-availability", { month, durationMinutes, deposit: fields.deposit.value });
  },
  empty: "No openings this month for this duration. Try a different month or enter a custom time.",
  unavailable: error => error.code === "invalid_time" ? "Enter a valid duration to check openings." : explain(error),
  onClear() {
    if (selectedSlot && fields.start.value === easternInput(selectedSlot)) fields.start.value = "";
    selectedSlot = null;
    checkStart();
  },
  onSelect(value) {
    selectedSlot = value;
    fields.start.value = easternInput(value);
    checkStart();
  },
});
function refreshCalendar() {
  // Keep the chosen time when the deposit, length, or service changes, as long as it's still open.
  if (pickerReady) calendar.load(undefined, selectedSlot);
  checkStart();
}

// Live check of whatever start time is in the form, picked from the calendar or typed, using the same
// hours, notice and calendars as the booking calendar. Conflicts warn instead of blocking: the owner can
// tick "Book it anyway" to save over one.
const startCheck = byId("start-check");
const overlapOverride = byId("overlap-override");
let checkTimer;
let checkVersion = 0;
let lastCheck = null;
function clearStartCheck() {
  checkVersion++;
  clearTimeout(checkTimer);
  lastCheck = null;
  startCheck.hidden = true;
  startCheck.replaceChildren();
  overlapOverride.hidden = true;
  fields.allowOverlap.checked = false;
}
function showStartCheck(result) {
  const conflict = showTimeCheck(startCheck, result);
  overlapOverride.hidden = !conflict;
  if (!conflict) fields.allowOverlap.checked = false;
}
function checkStart() {
  let start;
  try { start = easternStart(fields.start.value); } catch { clearStartCheck(); return; }
  const durationMinutes = Number(fields.durationMinutes.value);
  if (!fields.durationMinutes.validity.valid || !durationMinutes) { clearStartCheck(); return; }
  const key = [start, durationMinutes, fields.deposit.value].join();
  if (lastCheck?.key === key) return;
  const version = ++checkVersion;
  clearTimeout(checkTimer);
  if (lastCheck?.start !== start) fields.allowOverlap.checked = false;
  lastCheck = { key, start, result: null };
  startCheck.dataset.state = "checking";
  startCheck.replaceChildren(Object.assign(document.createElement("p"), { textContent: "Checking your calendar…" }));
  startCheck.hidden = false;
  checkTimer = setTimeout(async () => {
    try {
      const result = await ownerRequest("admin-check-time", { start, durationMinutes, deposit: fields.deposit.value });
      if (version !== checkVersion) return;
      lastCheck.result = result;
      showStartCheck(result);
    } catch (error) {
      if (version !== checkVersion) return;
      lastCheck = null;
      startCheck.dataset.state = "warn";
      startCheck.replaceChildren(Object.assign(document.createElement("p"), { textContent: "Couldn’t check this time: " + explain(error) }));
    }
  }, 350);
}
// The main service on the New booking form, as the first item of the booking.
function primaryItem() {
  const service = services.find(item => item.name === fields.service.value);
  const vehicleType = fields.vehicleType.value;
  const prices = service && pricesFor(service, extras.hasFullDetail(0));
  const price = vehicleType ? prices?.[vehicleType] : prices && new Set(Object.values(prices)).size === 1 ? prices.sedan : undefined;
  return {
    ...(service?.id ? { serviceId: service.id } : {}), name: fields.service.value, vehicleIndex: 0,
    ...(vehicleType ? { vehicleType } : {}), vehicle: fields.vehicle.value.trim() || vehicleLabels[vehicleType] || "",
    cents: price ?? null, minutes: service?.duration ?? 0,
  };
}
function syncEstimate() {
  const primary = primaryItem();
  const added = itemTotals(extras.read());
  const price = primary.cents == null && added.cents == null ? null : (primary.cents ?? 0) + (added.cents ?? 0);
  if (fields.estimate.value && fields.estimate.value !== autoEstimate) return;
  autoEstimate = price == null ? "" : (price / 100).toFixed(2);
  fields.estimate.value = autoEstimate;
}
// Length follows the services: the main service's time plus every add-on's.
function syncLength() {
  const total = primaryItem().minutes + itemTotals(extras.read()).minutes;
  if (total >= 15) fillDurationSelect(fields.durationMinutes, total);
}
const extras = itemsEditor(byId("owner-extra-items"), {
  firstVehicle: "external",
  vehicleOne: () => ({ vehicleType: fields.vehicleType.value, vehicle: fields.vehicle.value.trim(), service: fields.service.value }),
  onChange() { syncEstimate(); syncLength(); refreshCalendar(); },
});
fields.service.onchange = () => extras.refresh();
fields.vehicleType.onchange = () => { extras.refresh(); servicePickerView?.refreshPrices(); };
fields.durationMinutes.addEventListener("change", refreshCalendar);
fields.start.addEventListener("input", () => {
  selectedSlot = null;
  calendar.clearSelection();
  checkStart();
});

function syncDeposit() {
  const waived = fields.deposit.value === "waived";
  form.querySelector("[type=submit]").textContent = waived ? "Confirm appointment" : "Save draft";
  byId("deposit-help").textContent = waived
    ? "This checks availability across all three calendars and confirms the appointment without collecting a deposit."
    : "Save a draft, then generate a deposit link to reserve the time and send it to your customer.";
}

function fillForm(prefill) {
  context = prefill;
  for (const key of ["name", "email", "phone", "address", "vehicle"]) fields[key].value = prefill[key] ?? "";
  fields.dropOff.checked = false;
  if (prefill.service && ![...fields.service.options].some(option => option.value === prefill.service)) {
    fields.service.add(new Option(prefill.service, prefill.service));
  }
  fields.service.value = prefill.service || "";
  servicePickerView?.sync();
  fields.vehicleType.value = prefill.vehicleType || "";
  autoEstimate = null;
  extras.clear();
  fillDurationSelect(fields.durationMinutes, 60);
  fields.estimate.value = prefill.estimateCents == null ? "" : (prefill.estimateCents / 100).toFixed(2);
  fields.deposit.value = prefill.deposit || "required";
  byId("client-default").hidden = !prefill.clientId;
  syncDeposit();
  clearStartCheck();
}

function actionButton(label, handler) {
  const button = Object.assign(document.createElement("button"), { type: "button", className: "btn secondary", textContent: label });
  button.addEventListener("click", async () => {
    button.disabled = true;
    feedback().textContent = "";
    try { await handler(); } catch (error) { feedback().textContent = explain(error); }
    finally { button.disabled = false; }
  });
  return button;
}

function shareActions(record, url) {
  const input = Object.assign(document.createElement("input"), { type: "url", value: url, readOnly: true });
  input.setAttribute("aria-label", "Customer appointment link");
  const copy = actionButton("Copy link", async () => {
    try { await navigator.clipboard.writeText(url); feedback().textContent = "Appointment link copied."; }
    catch { input.focus(); input.select(); feedback().textContent = "Copy the selected link."; }
  });
  const actions = Object.assign(document.createElement("div"), { className: "appointment-actions" });
  const message = `Hi ${record.name}, here are your detailing appointment details for ${appointmentTime(record)}. ${url}`;
  actions.append(copy);
  if (record.phone) {
    const phone = record.phone.replace(/[^\d+]/g, "");
    actions.append(Object.assign(document.createElement("a"), { href: `sms:${phone}?body=${encodeURIComponent(message)}`, textContent: "Text link" }));
  }
  if (record.email) {
    const to = encodeURIComponent(record.email).replace(/%40/g, "@");
    actions.append(Object.assign(document.createElement("a"), {
      href: `mailto:${to}?subject=${encodeURIComponent("Your Nieman’s Detailing appointment")}&body=${encodeURIComponent(message)}`,
      textContent: "Email link",
    }));
  }
  if (navigator.share) actions.append(actionButton("Share link", () => navigator.share({ title: "Detailing appointment", url })));
  const section = Object.assign(document.createElement("div"), { className: "field" });
  section.append(input, actions);
  return section;
}

const contactKeys = ["name", "phone", "email", "vehicle", "address"];
function contactEditor(record) {
  const panel = document.createElement("details");
  const title = Object.assign(document.createElement("summary"), {textContent:"Customer and service location"});
  const editor = document.createElement("form");
  editor.className = "appointment-fields";
  const expected = {dropOff: !!record.dropOff};
  // Where the work happens. A drop-off keeps the customer's address as it is, so their client record stays right.
  const place = Object.assign(document.createElement("fieldset"), {className: "service-place"});
  place.append(Object.assign(document.createElement("legend"), {textContent: "Where"}));
  for (const [value, text, hint] of [["mobile", "Mobile", "I go to the customer"], ["dropoff", "Drop-off", "They bring it to my place"]]) {
    const option = Object.assign(document.createElement("label"), {className: "service-place__option"});
    const radio = Object.assign(document.createElement("input"), {type: "radio", name: "place", value, checked: (value === "dropoff") === !!record.dropOff});
    option.append(radio, Object.assign(document.createElement("strong"), {textContent: text}), Object.assign(document.createElement("small"), {textContent: hint}));
    place.append(option);
  }
  const placeNote = Object.assign(document.createElement("p"), {className: "sub service-place__note"});
  place.append(placeNote);
  editor.append(place);
  let addressCaption;
  const syncPlace = () => {
    const dropOff = editor.elements.place.value === "dropoff";
    placeNote.textContent = dropOff
      ? "Leave the address below as the customer’s own. Emails and the calendar show your home base from Expenses › Settings, and no mileage is logged."
      : "";
    placeNote.hidden = !dropOff;
    if (addressCaption) addressCaption.textContent = dropOff ? "Customer’s home address" : "Service address and ZIP";
  };
  place.addEventListener("change", syncPlace);
  for (const key of contactKeys) {
    const label = document.createElement("label");
    label.className = "field";
    const caption = Object.assign(document.createElement("span"), {textContent: key === "address" ? "Service address and ZIP" : key[0].toUpperCase() + key.slice(1)});
    if (key === "address") addressCaption = caption;
    expected[key] = record[key] ?? "";
    const input = Object.assign(document.createElement("input"), {name:key, value:expected[key], required:key === "name", type:key === "email" ? "email" : key === "phone" ? "tel" : "text"});
    input.maxLength = ({name:150,phone:48,email:250,vehicle:150,address:400})[key];
    if (key === "address") input.dataset.addressAutocomplete = "";
    label.append(caption,input); editor.append(label);
  }
  syncPlace();
  const save = Object.assign(document.createElement("button"), {type:"submit", className:"btn primary", textContent:"Save customer details"});
  const feedback = document.createElement("p");
  feedback.setAttribute("role","status");
  editor.append(save,feedback);
  editor.onsubmit = async event => {
    event.preventDefault();
    save.disabled = true;
    try {
      const {place: where, ...contact} = Object.fromEntries(new FormData(editor));
      await ownerRequest("update-contact",{id:record.id, expected, ...contact, dropOff: where === "dropoff"});
      await refreshList(); detailStatus.textContent = "Customer details saved.";
    } catch (error) {feedback.textContent = explain(error);}
    finally {save.disabled = false;}
  };
  panel.append(title,editor);
  return panel;
}

// Add, change or remove services and vehicles on a booking that isn't finished. The length and estimate
// move by the same amount the services do, so a custom length or price set earlier is kept.
const editableStatuses = ["draft", "awaiting_deposit", "pending_approval", "confirmed", "in_progress"];
function servicesEditor(record) {
  const wrap = document.createElement("div");
  const original = itemTotals(record.items);
  const length = Object.assign(document.createElement("select"), { name: "durationMinutes" });
  const estimate = Object.assign(document.createElement("input"), { type: "number", min: 0, max: 100000, step: "0.01", inputMode: "decimal", placeholder: "Optional" });
  const currentLength = Math.round((record.end - record.start) / 60000);
  fillDurationSelect(length, currentLength);
  estimate.value = record.estimateCents == null ? "" : (record.estimateCents / 100).toFixed(2);
  let lengthTouched = false, estimateTouched = false;
  length.addEventListener("change", () => { lengthTouched = true; });
  estimate.addEventListener("input", () => { estimateTouched = true; });
  const host = document.createElement("div");
  const editor = itemsEditor(host, {
    services, items: record.items,
    onChange(items) {
      const now = itemTotals(items);
      if (!lengthTouched) fillDurationSelect(length, Math.max(15, currentLength + now.minutes - original.minutes));
      if (!estimateTouched) {
        const cents = record.estimateCents == null ? now.cents : record.estimateCents + (now.cents ?? 0) - (original.cents ?? 0)
          - (engineUpgradeBooked(items) ? record.detailOptions?.cents?.engine ?? 0 : 0);
        estimate.value = cents == null ? "" : (Math.max(0, cents) / 100).toFixed(2);
      }
    },
  });
  const field = (label, input) => {
    const node = Object.assign(document.createElement("label"), { className: "field" });
    node.append(Object.assign(document.createElement("span"), { textContent: label }), input);
    return node;
  };
  const overlap = Object.assign(document.createElement("label"), { className: "appointment-checkbox", hidden: true });
  const overlapBox = Object.assign(document.createElement("input"), { type: "checkbox" });
  overlap.append(overlapBox, " Keep the longer time even though it overlaps");
  const save = Object.assign(document.createElement("button"), { type: "button", className: "btn primary", textContent: "Save services" });
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  const fields = Object.assign(document.createElement("div"), { className: "appointment-fields" });
  fields.append(field("Appointment length", length), field("Estimated total ($)", estimate));
  wrap.append(
    Object.assign(document.createElement("p"), { className: "sub", textContent: "One row per service. Pick a vehicle for each row to book more than one car. The customer's appointment page, calendar event and invoice follow these services." }),
    host, fields, overlap, save, status);
  save.onclick = async () => {
    save.disabled = true;
    status.textContent = "Saving…";
    try {
      const items = editor.validate();
      if (!items.length) throw new Error("Keep at least one service.");
      await ownerRequest("update-services", {
        id: record.id, items, durationMinutes: Number(length.value),
        estimateCents: estimate.value === "" ? null : Math.round(Number(estimate.value) * 100), allowOverlap: overlapBox.checked,
      });
      await refreshList();
      detailStatus.textContent = "Services saved.";
    } catch (error) {
      if (error.code === "time_unavailable") overlap.hidden = false;
      status.textContent = error.code ? explain(error) : error.message;
    } finally { save.disabled = false; }
  };
  return wrap;
}

function showView(name) {
  for (const button of workspace.querySelectorAll("[data-view]")) {
    const active = button.dataset.view === name || (name === "detail" && button.dataset.view === "queue");
    button.setAttribute("aria-pressed", String(active));
    byId("view-" + button.dataset.view).hidden = button.dataset.view !== name;
  }
  byId("view-detail").hidden = name !== "detail";
  if (name === "new") refreshCalendar();
}

for (const button of workspace.querySelectorAll("[data-view]")) {
  button.onclick = () => {
    if (recordId) {
      recordId = null;
      history.replaceState(null, "", appointmentUrl());
      detail.replaceChildren();
      refreshList();
    }
    showView(button.dataset.view);
  };
}

const refundLabels = { queued: "refund queued", pending: "refund processing", succeeded: "deposit refunded", failed: "refund failed, needs attention" };
function recordStatus(record) {
  const status = statusLabels[record.status] ?? record.status;
  if (record.refundState) return status + ", " + (refundLabels[record.refundState] ?? "refund " + record.refundState);
  return status + (record.paidDeposit ? ", " + shortMoney(record.paidDeposit) + " deposit received" : "");
}
const refundOpen = record => ["queued", "pending", "failed"].includes(record.refundState);

const eastern = options => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", ...options });
const dayKey = eastern({ year: "numeric", month: "2-digit", day: "2-digit" });
const clock = eastern({ hour: "numeric", minute: "2-digit" });
const create = (tag, className, textContent = "") => Object.assign(document.createElement(tag), { className, textContent });

function renderRow(record) {
  const row = Object.assign(create("a", "appointment-queue-row"), { href: appointmentUrl(record.id) });
  const time = create("span", "queue-time");
  time.append(create("b", "", clock.format(record.start)), create("span", "", record.end ? "to " + clock.format(record.end) : ""));
  const who = create("span", "queue-who");
  who.append(create("strong", "", record.name), create("span", "", [record.service, record.vehicle].filter(Boolean).join(", ")));
  if (record.dropOff || record.address) who.append(create("span", "", record.dropOff ? "Drop-off" : record.address));
  const side = create("span", "queue-side");
  const cents = record.finalCents ?? record.estimateCents;
  if (cents) side.append(create("b", "", shortMoney(cents)));
  const state = create("span", "queue-status", recordStatus(record));
  state.dataset.status = record.status;
  side.append(state);
  row.append(time, who, side);
  return row;
}

// Rows sit under a heading for their day. Upcoming views run soonest first; the rest show the latest day first.
function appendRows(records) {
  const soonestFirst = !search.value.trim() && ["open", "today"].includes(filter.value);
  if (!soonestFirst) records = [...records].sort((a, b) => b.start - a.start);
  const today = dayKey.format(Date.now()), tomorrow = dayKey.format(Date.now() + 86_400_000);
  const thisYear = eastern({ year: "numeric" }).format(Date.now());
  for (const record of records) {
    const key = dayKey.format(record.start);
    let day = list.querySelector(`[data-day="${key}"]`);
    if (!day) {
      const date = eastern({ weekday: "long", month: "short", day: "numeric", ...(key.endsWith(thisYear) ? {} : { year: "numeric" }) }).format(record.start);
      day = create("section", "queue-day");
      day.dataset.day = key;
      day.toggleAttribute("data-today", key === today);
      const heading = create("h3", "", key === today ? "Today" : key === tomorrow ? "Tomorrow" : date);
      if (key === today || key === tomorrow) heading.append(create("small", "", date));
      day.append(heading, create("div", "queue-day__rows"));
      // Pages load by when a booking was made, so an older page can hold a later day. Keep the days in order.
      day.dataset.start = record.start;
      const next = soonestFirst ? null : [...list.children].find(other => Number(other.dataset.start) < record.start);
      list.insertBefore(day, next ?? null);
    }
    day.lastElementChild.append(renderRow(record));
  }
}

const icons = {
  map: '<path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  phone: '<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.3 1.8.6 2.6a2 2 0 0 1-.5 2.1L8 9.9a16 16 0 0 0 6 6l1.5-1.3a2 2 0 0 1 2.1-.4c.8.3 1.7.5 2.6.6a2 2 0 0 1 1.8 2z"/>',
  chat: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>',
  wrench: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  dots: '<circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/>',
  invoice: '<path d="M6 2h9l5 5v15H6z"/><path d="M14 2v6h6M9 13h8M9 17h5"/>',
  cash: '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.5"/>',
};
const icon = name => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${icons[name]}</svg>`;
const quickLink = (label, href, name, external) => {
  const link = Object.assign(document.createElement("a"), { className: "quick-action", href });
  link.innerHTML = icon(name);
  link.append(Object.assign(document.createElement("span"), { textContent: label }));
  if (external) Object.assign(link, { target: "_blank", rel: "noopener noreferrer" });
  return link;
};
let openDetailView = null;
// Closes the open record view (Job, Payments, …) when the phone's back gesture pops its history entry.
let closeRecordView = null;
addEventListener("popstate", () => {
  if (openDetailView?.key && history.state?.ndRecordView !== openDetailView.key) closeRecordView?.();
});

// Turn one of the older <details> workspaces into a view: the summary becomes its title.
function detailsAsView(details) {
  const summary = details.querySelector(":scope > summary");
  const title = summary?.textContent ?? "";
  summary?.remove();
  const body = document.createElement("div");
  body.append(...details.childNodes);
  return { title, body };
}

function renderDetail(record) {
  byId("owner-detail-heading").textContent = record.name;
  const card = Object.assign(document.createElement("article"), { className: "owner-record" });
  const hub = Object.assign(document.createElement("div"), { className: "record-hub" });
  const viewHost = Object.assign(document.createElement("section"), { className: "record-view", hidden: true });
  card.append(hub, viewHost);

  const views = new Map();
  function addView(key, label, iconName, build, { tone = "", hint = "" } = {}) {
    views.set(key, { label, build });
    const tile = Object.assign(document.createElement("button"), { type: "button", className: "record-tile" + (tone ? " record-tile--" + tone : "") });
    tile.innerHTML = icon(iconName);
    tile.append(Object.assign(document.createElement("strong"), { textContent: label }));
    if (hint) tile.append(Object.assign(document.createElement("span"), { textContent: hint }));
    tile.onclick = () => showRecordView(key, { animate: true });
    return tile;
  }
  function showRecordView(key, { animate = false } = {}) {
    const view = views.get(key);
    if (!view) return;
    openDetailView = { id: record.id, key };
    closeRecordView = () => showHub({ animate: true });
    if (animate) history.pushState({ ...history.state, ndRecordView: key }, "");
    const back = Object.assign(document.createElement("button"), { type: "button", className: "record-view__back", textContent: "Back to appointment" });
    back.onclick = () => {
      if (history.state?.ndRecordView === key) history.back(); // popstate brings the hub back
      else showHub({ animate: true });
    };
    const heading = Object.assign(document.createElement("h3"), { textContent: view.label, tabIndex: -1 });
    const built = view.build();
    viewHost.replaceChildren(back, heading, ...(Array.isArray(built) ? built : [built]));
    hub.hidden = true;
    viewHost.hidden = false;
    document.body.dataset.recordView = key;
    if (animate) window.NDShell?.slide(viewHost, "push");
    heading.focus({ preventScroll: true });
    byId("view-detail").scrollIntoView({ block: "start" });
  }
  function showHub({ animate = false } = {}) {
    openDetailView = { id: record.id, key: null };
    closeRecordView = null;
    delete document.body.dataset.recordView;
    viewHost.hidden = true;
    viewHost.replaceChildren();
    hub.hidden = false;
    if (animate) window.NDShell?.slide(hub, "pop");
    notesCard.sync();
    byId("view-detail").scrollIntoView({ block: "start" });
  }

  // Summary
  const pill = Object.assign(document.createElement("span"), { className: "status-pill", textContent: statusLabels[record.status] ?? record.status });
  pill.dataset.status = record.status;
  const when = Object.assign(document.createElement("p"), { className: "record-when", textContent: record.service + "\n" + appointmentTime(record) });
  hub.append(pill, when);

  // Quick contact and navigation
  const quick = Object.assign(document.createElement("div"), { className: "quick-actions" });
  if (record.address && !record.dropOff) {
    quick.append(quickLink("Directions", `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(record.address)}`, "map", true));
  }
  if (record.phone) quick.append(quickLink("Call", "tel:" + record.phone, "phone"), quickLink("Text", "sms:" + record.phone, "chat"));
  if (record.email) quick.append(quickLink("Email", "mailto:" + record.email, "mail"));
  if (record.clientId) quick.append(quickLink("Client", "/admin/clients?id=" + encodeURIComponent(record.clientId), "user"));
  if (record.status !== "cancelled") quick.append(quickLink("Invoice", "/admin/invoices?appointment=" + encodeURIComponent(record.id), "invoice"));
  if (quick.childElementCount) hub.append(quick);

  // Facts
  const facts = Object.assign(document.createElement("dl"), { className: "record-facts" });
  const fact = (label, value) => {
    if (value == null || value === "") return;
    facts.append(Object.assign(document.createElement("dt"), { textContent: label }), Object.assign(document.createElement("dd"), { textContent: value }));
  };
  if (record.dropOff) fact("Where", "Drop-off at your place" + (record.dropOffAddress ? "" : " (add your home base in Expenses › Settings)"));
  if (record.address) {
    const dd = document.createElement("dd");
    dd.append(Object.assign(document.createElement("a"), {
      href: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(record.address)}`, target: "_blank", rel: "noopener noreferrer", textContent: record.address,
    }));
    facts.append(Object.assign(document.createElement("dt"), { textContent: record.dropOff ? "Customer address" : "Address" }), dd);
  }
  fact("Customer notes", record.customerNotes);
  if (record.items?.length > 1) fact("Services", itemLines(record.items).join("\n"));
  fact("Vehicle", record.vehicle);
  fact("Customized", detailOptionsText(record));
  fact("Phone", record.phone);
  fact("Email", record.email);
  if (record.taxCents) {
    fact("Subtotal", appointmentMoney(record.finalCents));
    fact(`Sales tax (${taxRateLabel(record.taxRateBasisPoints)})`, appointmentMoney(record.taxCents));
  }
  fact(record.finalCents != null ? "Final total" : "Estimate", record.finalCents != null ? appointmentMoney(record.totalCents ?? record.finalCents)
    : record.estimateCents != null ? appointmentMoney(record.estimateCents) + (record.estimateTaxCents ? ` + ${appointmentMoney(record.estimateTaxCents)} tax` : "") : "");
  fact("Deposit", record.paidDeposit ? appointmentMoney(record.paidDeposit) + " received" : record.depositCents ? appointmentMoney(record.depositCents) + " due" : "Waived");
  if (record.balanceCents != null) fact("Balance", record.balanceCents ? appointmentMoney(record.balanceCents) : "Paid");
  hub.append(facts);
  const notesCard = privateNotesCard(record, ownerRequest);
  hub.append(notesCard);

  const alerts = [];
  if (record.rescheduleRequest) alerts.push("The customer asked for a different time. Open Reschedule to review it.");
  if (record.calendarFailed) alerts.push("Calendar sync failed and will retry.");
  if (record.refundState) alerts.push(`Deposit refund: ${record.refundState}`);
  if (record.paymentReview) alerts.push(`Stripe ${record.paymentReview.kind} needs review · ${appointmentMoney(record.paymentReview.amount)} · ${record.paymentReview.stripeObjectId}`);
  for (const text of alerts) hub.append(Object.assign(document.createElement("p"), { className: "appointment-notice", textContent: text }));

  // Primary actions
  const actions = Object.assign(document.createElement("div"), { className: "appointment-actions record-primary" });
  const share = document.createElement("div");
  const url = links.get(record.id);
  if (url && !["draft", "cancelled"].includes(record.status)) share.append(shareActions(record, url));
  if (record.status === "pending_approval") {
    const approve = actionButton("Approve appointment", async () => {
      if (!confirm("Check availability and approve this request?")) return;
      await ownerRequest("approve", { id: record.id }); await refreshList();
    });
    approve.className = "btn primary";
    actions.append(approve);
  }
  // Builds a link button that shows the share tools in the given container (hub or balance view).
  const linkButtonFor = (label, target) => actionButton(label, async () => {
      const session = scope;
      const warning = record.status === "draft"
        ? "Check availability and hold this time for a $50 deposit?"
        : "Generate a customer link? This replaces any earlier shared link for this appointment.";
      if (!window.confirm(warning)) return;
      const sendEmail = !!record.email && window.confirm("Email this link to the customer too? Cancel to create the link only.");
      const { token, code } = await ownerRequest("issue-link", { id: record.id, sendEmail });
      if (session !== scope) return;
      const issued = code ? `${location.origin}/a/${code}` : `${location.origin}/appointment#${record.id}.${token}`;
      links.set(record.id, issued);
      target.replaceChildren(shareActions(record, issued));
      if (record.status === "draft") await refreshList();
      else target.querySelector("input").focus();
      feedback().textContent = "Customer link ready to copy or send.";
    });
  if (["draft", "awaiting_deposit", "confirmed", "in_progress", "pending_approval", "completed"].includes(record.status)) {
    const label = record.status === "draft" ? "Hold time and send deposit link" : record.status === "completed" ? "Send balance link" : "Send customer link";
    const linkButton = linkButtonFor(label, share);
    if (record.status === "draft") linkButton.className = "btn primary";
    actions.append(linkButton);
  }
  hub.append(actions, share);

  // Balance and payments: lead with the payment link while money is still owed.
  function balanceView() {
    const body = detailsAsView(jobWorkspace(record, ownerRequest, refreshList, explain)).body;
    if (!(record.balanceCents > 0) || record.paymentUnderReview || record.paymentPending) return body;
    const block = Object.assign(document.createElement("section"), { className: "balance-link" });
    const target = document.createElement("div");
    const existing = links.get(record.id);
    if (existing) target.append(shareActions(record, existing));
    const button = linkButtonFor("Send balance link · " + appointmentMoney(record.balanceCents), target);
    button.className = "btn primary";
    block.append(Object.assign(document.createElement("p"), { textContent: "Text or email the customer a link to pay the remaining balance online." }), button, target);
    return [block, body];
  }

  // Views
  const tiles = Object.assign(document.createElement("div"), { className: "record-tiles" });
  if (["confirmed", "in_progress", "completed"].includes(record.status)) {
    const completed = record.status === "completed";
    tiles.append(addView("job", completed ? "Balance and payments" : record.status === "in_progress" ? "Job in progress" : "Start job",
      completed ? "cash" : "wrench", () => completed ? balanceView() : jobScreen(record, ownerRequest, refreshList, explain),
      { tone: "gold", hint: completed ? "Record payments and invitations" : "Notes, photos, and closeout" }));
  }
  const jobOpen = record.status === "in_progress";
  if (["confirmed", "pending_approval"].includes(record.status)) {
    const view = () => detailsAsView(rescheduleWorkspace(record, ownerRequest, refreshList, explain)).body;
    tiles.append(addView("reschedule", record.rescheduleRequest ? "Review time request" : record.status === "pending_approval" ? "Offer another time" : "Reschedule",
      "clock", view, { hint: record.rescheduleRequest ? "Customer asked to move" : "Move to a new time" }));
  }
  if (editableStatuses.includes(record.status)) {
    tiles.append(addView("services", "Services and vehicles", "wrench", () => servicesEditor(record), { hint: "Add a service or another vehicle" }));
  }
  tiles.append(addView("customer", "Customer details", "user", () => detailsAsView(contactEditor(record)).body, { hint: "Name, phone, address" }));

  const more = [];
  if (!["draft", "cancelled", "no_show"].includes(record.status)) {
    more.push(actionButton("Revoke customer link", async () => {
      if (!window.confirm("Revoke access from the current customer link?")) return;
      await ownerRequest("revoke-link", { id: record.id });
      links.delete(record.id);
      share.replaceChildren();
      feedback().textContent = "Customer link revoked.";
    }));
  }
  if (["draft", "awaiting_deposit", "pending_approval", "confirmed"].includes(record.status)) {
    more.push(actionButton(record.status === "draft" ? "Discard draft" : "Cancel appointment", async () => {
      if (!window.confirm(record.status === "draft" ? "Discard this appointment draft?" : "Cancel this appointment and release its time?")) return;
      await ownerRequest("cancel", { id: record.id });
      links.delete(record.id);
      await refreshList();
    }));
  }
  if (record.paidDeposit && ["pending_approval", "confirmed"].includes(record.status)) {
    more.push(actionButton("Cancel and refund deposit", async () => {
      const reason = prompt("Why are you refunding this deposit?");
      if (!reason?.trim()) return;
      await ownerRequest("cancel", { id: record.id, refundOverride: true, reason }); await refreshList();
    }));
  }
  if (record.status === "confirmed" && record.start <= Date.now()) {
    more.push(actionButton("Record no-show", async () => {
      const reason = prompt("Add a brief reason.");
      if (!reason?.trim()) return;
      await ownerRequest("no-show", { id: record.id, reason }); await refreshList();
    }));
  }
  if (more.length) {
    tiles.append(addView("more", "Cancel or other actions", "dots", () => {
      const list = Object.assign(document.createElement("div"), { className: "record-danger-actions" });
      for (const button of more) { button.classList.add("btn-danger-outline"); list.append(button); }
      return list;
    }, { hint: "Cancel, refund, no-show" }));
  }
  // Job photos get their own tile so they aren't buried inside Balance and payments after closeout.
  if (["confirmed", "in_progress", "completed"].includes(record.status)) {
    tiles.append(addView("photos", "Job photos", "camera", () => {
      const board = jobPhotoBoard(record.id);
      board.querySelector(":scope > h4")?.remove(); // the view already has a "Job photos" heading
      return board;
    }, { hint: "Before and after shots" }));
  }
  hub.append(tiles);

  if (openDetailView?.id === record.id && views.has(openDetailView.key)) showRecordView(openDetailView.key);
  else if (jobOpen && openDetailView?.id !== record.id && views.has("job")) showRecordView("job");
  else openDetailView = null;
  return card;
}

async function refreshList() {
  const session = scope;
  const id = recordId;
  const status = feedback();
  status.textContent = id ? "Loading appointment." : "Loading appointments.";
  try {
    if (id) {
      const record = await ownerRequest("owner-detail", { id });
      if (session !== scope || recordId !== id) return;
      detail.replaceChildren(renderDetail(record));
      status.textContent = "";
      return;
    }

    const view = filter.value;
    const query = search.value.trim();
    const { records, next, refunds } = await ownerRequest("list", { view, search: query });
    if (session !== scope || recordId) return;
    refundBanner.hidden = !refunds.open;
    refundBanner.textContent = refunds.open
      ? `${refunds.open} deposit refund${refunds.open === 1 ? "" : "s"} in progress${refunds.failed ? `, ${refunds.failed} failed and need${refunds.failed === 1 ? "s" : ""} attention in Stripe` : ""}. Choose “Refunds” to see them.`
      : "";
    list.replaceChildren();
    appendRows(records);
    olderCursor = next;
    loadOlder.hidden = !next;
    status.textContent = records.length ? (query && records.length === 100 ? "Showing the first 100 matches. Add more of the name or number to narrow it." : "")
      : query ? "No appointments match that search." : view === "open" ? "No open appointments. Choose \"Completed\" to see finished jobs." : view === "all" ? "Your first appointment will appear here." : "No appointments match this filter.";
  } catch (error) {
    if (session === scope && recordId === id) {
      status.textContent = id && error.code === "record_not_found" ? "This appointment could not be found." : explain(error);
    }
  }
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (saving) return;
  const payload = Object.fromEntries(new FormData(form));
  const button = form.querySelector("[type=submit]");
  const session = scope;
  saving = button.disabled = true;
  formStatus.textContent = "Saving…";
  try {
    let start;
    try { start = easternStart(payload.start); }
    catch (error) { formStatus.textContent = error.message; return; }
    // Add-ons and other vehicles go with the main service as the booking's items. With "Choose later",
    // the added items are the whole booking, such as a single custom service with its own price.
    let items;
    if (extras.size) {
      try {
        items = fields.service.value ? [primaryItem(), ...extras.validate()] : extras.validate();
        if (!items.length) throw new Error("Add a service, or choose the main service.");
      } catch (error) { formStatus.textContent = error.message; return; }
    }
    const overlapping = !overlapOverride.hidden && lastCheck?.start === start;
    if (overlapping && !fields.allowOverlap.checked) {
      formStatus.textContent = "This time overlaps another booking. Tick “Book it anyway” to keep it, or choose another time.";
      fields.allowOverlap.focus();
      return;
    }
    const record = await ownerRequest("create", {
      ...payload, vehicle: payload.vehicle || vehicleLabels[payload.vehicleType] || "", start, useCalendarSlot: selectedSlot === start, durationMinutes: Number(payload.durationMinutes),
      allowOverlap: overlapping && fields.allowOverlap.checked,
      estimateCents: payload.estimate ? Math.round(Number(payload.estimate) * 100) : null,
      saveClientDefault: !!context.clientId && fields.saveClientDefault.checked, dropOff: fields.dropOff.checked,
      clientId: context.clientId, leadId: context.leadId, requestId, ...(items ? { items } : {}),
    });
    if (session !== scope) return;
    location.assign(appointmentUrl(record.id));
  } catch (error) {
    if (session !== scope) return;
    formStatus.textContent = explain(error);
    // Something was booked since the last check: re-check so the conflict and the override show.
    if (error.code === "time_unavailable") { lastCheck = null; checkStart(); }
  } finally {
    saving = button.disabled = false;
  }
});

fields.deposit.addEventListener("change", () => { syncDeposit(); refreshCalendar(); });

if (!appointmentsEnabled) {
  authStatus.textContent = "Appointments aren't turned on for this site yet.";
} else {
  signIn.addEventListener("click", async () => {
    try { await signInWithPopup(auth, new GoogleAuthProvider()); }
    catch { authStatus.textContent = "Couldn’t sign in. Try again."; }
  });
  signOutButton.addEventListener("click", () => {
    if (hasUnsavedJobNotes() && !confirm("Some job notes are still unsaved. Sign out and discard them?")) return;
    signOut(auth).catch(() => { authStatus.textContent = "Couldn't sign out. Try again."; });
  });
  onAuthStateChanged(auth, async user => {
    const session = ++scope;
    authScope?.abort();
    authScope = new AbortController();
    clearJobNotes();
    links.clear();
    list.replaceChildren();
    detail.replaceChildren();
    pickerReady = false;
    form.reset();
    requestId = crypto.randomUUID();
    fillForm({});
    formStatus.textContent = "";
    workspace.hidden = true;
    signOutButton.hidden = !user;
    signIn.hidden = !!user;
    authStatus.hidden = false;
    authStatus.textContent = user ? "Checking admin access…" : "Sign in to manage appointments.";
    if (!user) return;
    let prefill;
    try { prefill = await ownerRequest("context", { clientId: params.get("client"), leadId: params.get("lead") }); }
    catch (error) {
      if (session !== scope) return;
      if (error.code !== "record_not_found" && error.code !== "invalid_identifier") {
        authStatus.textContent = explain(error);
        return;
      }
      formStatus.textContent = explain(error);
      prefill = {};
    }
    if (session !== scope) return;
    fillForm(prefill);
    authStatus.hidden = true;
    workspace.hidden = false;
    const initialView = recordId ? "detail" : params.has("client") || params.has("lead") ? "new" : "queue";
    byId("back-to-queue").href = appointmentUrl();
    showView(initialView);
    workspace.addEventListener("booking-settings-loaded", event => {
      if (session !== scope) return;
      const settings = event.detail;
      const previous = fields.service.value;
      services = settings.services;
      extras.setServices(services);
      const labels = [...new Set(services.map(service => service.name))];
      if (previous && !labels.includes(previous)) labels.push(previous);
      fields.service.replaceChildren(new Option("Choose later", ""), ...labels.map(name => new Option(name, name)));
      fields.service.value = previous;
      const unique = labels.map(name => services.find(service => service.name === name) ?? { name, duration: 60, cents: 0 });
      servicePickerView = servicePicker(byId("owner-service-picker"), fields.service, unique, {
        valueFor: service => service.name, vehicle: () => fields.vehicleType.value, none: "Choose later",
      });
      const selectedService = services.find(service => service.name === previous);
      if (!pickerReady && selectedService) fillDurationSelect(fields.durationMinutes, selectedService.duration);
      calendar.setHorizon(settings.horizonDays);
      pickerReady = true;
      if (!byId("view-new").hidden) refreshCalendar();
    }, { signal: authScope.signal });
    setupBookingSettings(byId("booking-settings"), ownerRequest, explain);
    setupTaxSettings(byId("tax-settings"), ownerRequest, explain);
    setupFollowUpSettings(byId("follow-up-settings"), ownerRequest, explain);
    await refreshList();
  });
}

filter.addEventListener("change", () => {
  history.replaceState(null, "", appointmentUrl());
  refreshList();
});
let searchTimer;
search.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(refreshList, 350);
});
// "All" pages back through older bookings 50 at a time.
loadOlder.addEventListener("click", async () => {
  if (!olderCursor) return;
  loadOlder.disabled = true;
  try {
    const { records, next } = await ownerRequest("list", { view: "all", before: olderCursor });
    appendRows(records);
    olderCursor = next;
    loadOlder.hidden = !next;
  } catch (error) { listStatus.textContent = explain(error); }
  finally { loadOlder.disabled = false; }
});
byId("export-payments").addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const { csv } = await ownerRequest("payment-export");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    Object.assign(document.createElement("a"), { href: url, download: "detailing-payments.csv" }).click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (error) { listStatus.textContent = explain(error); }
  finally { button.disabled = false; }
});
