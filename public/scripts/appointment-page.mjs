import { appointmentMoney, appointmentRequest, appointmentTime, calendarFile, googleCalendarUrl, outlookCalendarUrl, taxRateLabel } from "./appointment-utils.mjs?v=20261221";
import { reportBookingConversion } from "./booking-analytics.mjs";
import { slotCalendar, slotPicker } from "./slot-picker.mjs?v=20261221";
import { tipPicker } from "./tip-picker.mjs";

const byId = id => document.getElementById(id);
const status = byId("appointment-status");
const message = byId("appointment-message");
const returned = new URLSearchParams(location.search).get("checkout");
// Short links look like /a/Xk3p9QmT2w. The server swaps the code for the long link's id and token.
const shortCode = /^\/a\/([A-Za-z0-9]{10})\/?$/.exec(location.pathname)?.[1];
let shortLinkError;
let fragment = location.hash;
if (shortCode) {
  try {
    const { id, token } = await appointmentRequest("resolve-short-link", { code: shortCode, kind: "appointment" });
    fragment = `#${id}.${token}`;
  } catch (error) { shortLinkError = error; fragment = ""; }
} else if (!fragment) {
  try { fragment = sessionStorage.getItem("appointmentCheckoutReturn") ?? ""; } catch {}
}
const link = /^#([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(fragment);
if (link) {
  try { sessionStorage.setItem("appointmentCheckoutReturn", fragment); history.replaceState(null, "", location.pathname); } catch {}
}

// The short link to copy: the one the customer opened, or a new one for a long link (cached per tab).
async function shareUrl(id, token) {
  if (shortCode) return `${location.origin}/a/${shortCode}`;
  const key = "appointmentShortLink";
  try {
    const cached = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (cached?.fragment === fragment) return `${location.origin}/a/${cached.code}`;
  } catch {}
  try {
    const { code } = await appointmentRequest("short-link", { id, token });
    try { sessionStorage.setItem(key, JSON.stringify({ fragment, code })); } catch {}
    return `${location.origin}/a/${code}`;
  } catch {
    return `${location.origin}/appointment${fragment}`;
  }
}

const appointmentStatuses = {
  awaiting_deposit: "This time is on hold while the deposit is due.",
  pending_approval: "Deposit received. Nieman will review your appointment request.",
  confirmed: "Your appointment is confirmed.",
  in_progress: "Your detail is in progress.",
  completed: "Your detail is complete.",
  cancelled: "This appointment was cancelled.",
  no_show: "This appointment was marked as a no-show.",
};
const errors = {
  checkout_active: "A payment session is still open. Use its back link or wait for it to expire before cancelling.",
  checkout_finished: "Stripe has finished this session. Open your appointment again to check the result.",
  checkout_too_close: "The payment deadline is too close. Text Nieman to arrange a new time.",
  stripe_unavailable: "Online payments are currently unavailable. Please text Nieman.",
  calendar_unavailable: "We couldn't verify your appointment time right now. Try again in a few minutes.",
  time_unavailable: "This time needs to be reconfirmed. Please text Nieman before paying a deposit.",
  check_pending: "A check is pending clearance. Text Nieman for help with your balance.",
  invalid_tip: "That tip amount doesn't work. Pick another amount, up to the balance.",
  gift_card_invalid: "That doesn't look like a gift card code. It looks like ND-XXXX-XXXX-XXXX.",
  gift_card_not_found: "That gift card code wasn't found. Check it and try again.",
  gift_card_void: "That gift card isn't active. Text Nieman for help.",
  gift_card_empty: "That gift card has already been used up.",
  gift_card_after_job: "A gift card can be applied once the job is finished. Mention it to Nieman at your appointment.",
  nothing_due: "There's nothing left to pay.",
  options_locked: "Your detail has started, so the options are set. Text Nieman if you need a change.",
  invalid_options: "Make a choice in each section.",
  status_changed: "The appointment status changed. Reopen your link for the latest details.",
  cancellation_terms_changed: "The cancellation terms changed. Reopen the appointment to review the latest terms.",
};
const statusLabels = {
  awaiting_deposit: "Deposit due", pending_approval: "Awaiting approval", confirmed: "Confirmed",
  in_progress: "In progress", completed: "Complete", cancelled: "Cancelled", no_show: "No-show",
};
let appointment;
let busy = false;
// The tip chooser for a balance payment, rebuilt when the balance changes.
let tips = null;
let tipsFor = null;

function render() {
  const { service, vehicle, address, estimateCents, finalCents, balanceCents, depositCents, paidDeposit, refundState } = appointment;
  status.textContent = appointmentStatuses[appointment.status] || "Appointment details";
  if (appointment.hasRescheduleRequest) status.textContent += " Your request for a new time is awaiting review.";
  byId("appointment-service").textContent = service;
  byId("appointment-time").textContent = appointmentTime(appointment);
  byId("appointment-when").textContent = appointmentTime(appointment);
  const badge = byId("appointment-badge");
  badge.textContent = statusLabels[appointment.status] || "";
  badge.dataset.status = appointment.status;
  badge.hidden = !badge.textContent;
  byId("appointment-address").textContent = appointment.dropOff
    ? (address ? `Drop-off at Nieman’s: ${address}` : "Drop-off at Nieman’s. He’ll text you the address.")
    : address || "Nieman will text you to confirm the address.";
  byId("save-link-hint").hidden = appointment.hasEmail;
  byId("appointment-vehicle").textContent = vehicle;
  byId("vehicle-label").hidden = byId("appointment-vehicle").hidden = !vehicle;
  const price = finalCents ?? estimateCents;
  // Sales tax: the invoiced amount once the job is done, otherwise an estimate at the booking's rate.
  const tax = finalCents !== null ? appointment.taxCents ?? 0 : appointment.estimateTaxCents ?? 0;
  const final = finalCents !== null;
  byId("estimate-label").hidden = byId("appointment-estimate").hidden = price === null;
  byId("estimate-label").textContent = tax ? (final ? "Subtotal" : "Estimated subtotal") : final ? "Final total" : "Estimated total";
  if (price !== null) byId("appointment-estimate").textContent = appointmentMoney(price);
  byId("tax-label").hidden = byId("appointment-tax").hidden = byId("total-label").hidden = byId("appointment-total").hidden = !tax || price === null;
  if (tax && price !== null) {
    byId("tax-label").textContent = `${final ? "" : "Estimated "}Sales tax (${taxRateLabel(appointment.taxRateBasisPoints)})`;
    byId("appointment-tax").textContent = appointmentMoney(tax);
    byId("total-label").textContent = final ? "Final total" : "Estimated total";
    byId("appointment-total").textContent = appointmentMoney(price + tax) + (final && appointment.taxId ? ` · NC sales tax account ${appointment.taxId}` : "");
  }
  byId("balance-label").hidden = byId("appointment-balance").hidden = balanceCents === null;
  if (balanceCents !== null) {
    byId("appointment-balance").textContent = appointment.paymentUnderReview ? "Under review" : balanceCents ? appointmentMoney(balanceCents) : "Paid";
  }
  const invoiceLines = appointment.invoiceLines ?? [];
  byId("invoice-detail").hidden = !invoiceLines.length;
  byId("invoice-lines").replaceChildren(...invoiceLines.map(line =>
    Object.assign(document.createElement("li"), { textContent: `${line.description} · ${appointmentMoney(line.cents)}` })));
  const refunds = { queued: "Refund requested", pending: "Refund pending", succeeded: "Refund issued", failed: "Refund requires review" };
  byId("appointment-deposit").textContent = refunds[refundState] ||
    (paidDeposit ? `${appointmentMoney(paidDeposit)} received` : depositCents ? `${appointmentMoney(depositCents)} required` : "No deposit required");
  renderCustomize();
  byId("appointment-preparation").textContent = appointment.preparation;
  byId("preparation").hidden = appointment.status === "cancelled" || !appointment.preparation;
  byId("appointment-details").hidden = false;
  byId("calendar-actions").hidden = appointment.status !== "confirmed";
  byId("google-calendar").href = googleCalendarUrl(appointment);
  byId("outlook-calendar").href = outlookCalendarUrl(appointment);
  const dueDeposit = appointment.status === "awaiting_deposit" && appointment.depositDeadline > Date.now();
  const dueBalance = appointment.status === "completed" && balanceCents >= 50;
  byId("payment-actions").hidden = appointment.paymentUnderReview || appointment.paymentPending || (!dueDeposit && !dueBalance);
  if (appointment.paymentUnderReview) status.textContent += " A payment is under review. Contact Nieman before paying again.";
  else if (appointment.paymentPending) status.textContent += " A check is pending clearance.";
  byId("payment-heading").textContent = dueDeposit ? `Pay ${appointmentMoney(depositCents)} deposit` : `Pay ${appointmentMoney(balanceCents)} balance`;
  byId("tip-options").hidden = !dueBalance;
  byId("gift-apply").hidden = !dueBalance;
  if (!dueBalance) { tips = null; tipsFor = null; byId("tip-total").hidden = true; }
  else if (tipsFor !== balanceCents) {
    tipsFor = balanceCents;
    // Percentages are of the service before tax, the way tips usually work.
    tips = tipPicker(byId("tip-picker"), {
      baseCents: finalCents ?? balanceCents, maxCents: balanceCents,
      onChange: tip => {
        byId("tip-total").hidden = !tip;
        byId("tip-total").textContent = `Total today: ${appointmentMoney(balanceCents + tip)} (${appointmentMoney(balanceCents)} balance + ${appointmentMoney(tip)} tip)`;
        byId("pay-appointment").textContent = tip ? `Pay ${appointmentMoney(balanceCents + tip)}` : "Continue to Payment";
      },
    });
  }
  byId("payment-policy").textContent = dueDeposit
    ? `${appointment.preapproved ? "Paying confirms this preapproved appointment. " : "Payment sends this appointment to Nieman for approval. "}${appointment.depositPolicy}`
    : "The final total and the amount already paid are shown above.";
  byId("manage-actions").hidden = !["awaiting_deposit", "pending_approval", "confirmed"].includes(appointment.status) || appointment.start <= Date.now();
  byId("request-move").hidden = appointment.status === "awaiting_deposit";
  const offer = appointment.alternateOffer;
  byId("alternate-offer").hidden = appointment.status !== "pending_approval" || !offer;
  if (offer) byId("alternate-time").textContent = `Nieman offered ${appointmentTime({ start: offer.start, end: offer.start + appointment.end - appointment.start })}.`;
}

// "Customize your detail": tire shine and paint protection, chosen from a sheet of option cards.
const optionIcons = {
  gloss: '<svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="13" fill="#0d0b16" stroke="currentColor" stroke-width="2"/><circle cx="16" cy="16" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5" opacity=".55"/><path d="M8.5 11.5a9 9 0 0 1 6-5" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/><circle cx="21.5" cy="8.8" r="1.3" fill="#fff"/></svg>',
  matte: '<svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="13" fill="#24212e" stroke="currentColor" stroke-width="2"/><circle cx="16" cy="16" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5" opacity=".55"/><g fill="currentColor" opacity=".35"><circle cx="10" cy="12" r=".9"/><circle cx="13" cy="8.5" r=".9"/><circle cx="22" cy="11" r=".9"/><circle cx="9.5" cy="20" r=".9"/><circle cx="22.5" cy="21" r=".9"/><circle cx="17" cy="25" r=".9"/></g></svg>',
  ceramic: '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M16 3l10 4v8c0 6.5-4.3 11.6-10 14-5.7-2.4-10-7.5-10-14V7z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M11.5 16.5l3 3 6-6.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  sealant: '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M16 3l10 4v8c0 6.5-4.3 11.6-10 14-5.7-2.4-10-7.5-10-14V7z" fill="currentColor" fill-opacity=".18" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M16 9.5l1.9 4 4.3.5-3.2 3 .9 4.3-3.9-2.2-3.9 2.2.9-4.3-3.2-3 4.3-.5z" fill="currentColor"/></svg>',
  wash: '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M16 4c5 6.2 8.5 10.4 8.5 15a8.5 8.5 0 0 1-17 0C7.5 14.4 11 10.2 16 4z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M11.8 19.5a4.4 4.4 0 0 0 3.6 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  detail: '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M8 12h4l2-3h6l2 3h3v4h3v8h-3v2H12l-4-4H6v-7h2z" fill="currentColor" fill-opacity=".18" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M13 5h8M17 5v4M3 15v7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  none: '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M9 21c-2.8 0-5-2-5-4.6 0-2.3 1.8-4.2 4.1-4.5C8.8 8.5 11.7 6 15.2 6c3.3 0 6.1 2.2 6.9 5.3h.4c3 0 5.5 2.2 5.5 4.9S25.5 21 22.5 21z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>',
  refresh: '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M22.5 5.5a9.5 9.5 0 1 0 4 13.6 8 8 0 0 1-4-13.6z" fill="currentColor" fill-opacity=".2" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>',
};
const optionPrice = cents => cents ? `+${appointmentMoney(cents).replace(/\.00$/, "")}` : "Included";
const groupsOf = () => appointment.optionGroups ?? [];
const choiceFor = (group, id) => groupsOf().find(item => item.id === group)?.choices.find(choice => choice.id === id);

function renderCustomize() {
  const card = byId("customize");
  const saved = appointment.detailOptions;
  const groups = groupsOf();
  card.hidden = !appointment.optionsAvailable || (!saved && !appointment.optionsEditable) || appointment.status === "cancelled";
  if (card.hidden) return;
  card.classList.toggle("is-set", !!saved);
  const offers = groups.map(group => group.id);
  const pitch = [
    offers.includes("tireShine") ? "your tire finish" : "",
    offers.includes("protection") ? "paint protection" : "",
    offers.includes("engine") ? "engine bay cleaning" : "",
    offers.includes("odor") ? "an overnight odor treatment" : "",
  ].filter(Boolean);
  const list = pitch.length > 1 ? pitch.slice(0, -1).join(", ") + (pitch.length > 2 ? "," : "") + " and " + pitch.at(-1) : pitch[0];
  byId("customize-lede").textContent = saved
    ? appointment.optionsEditable ? "Your finishing touches are saved. You can change them until your appointment." : "Your finishing touches for this detail."
    : `Choose ${list}. ${offers.includes("protection") ? "Ceramic Spray is included, or upgrade to Premium Sealant for 6+ months." : "Takes a few seconds."}`;
  const picks = byId("customize-picks");
  picks.hidden = !saved;
  if (saved) {
    picks.replaceChildren(...groups.filter(group => saved[group.id]).map(group => {
      const choice = choiceFor(group.id, saved[group.id]);
      const cents = saved.cents?.[group.id] ?? 0;
      const item = document.createElement("li");
      if (cents) item.className = "is-upgrade";
      const icon = Object.assign(document.createElement("span"), { className: "customize-picks__icon", innerHTML: optionIcons[saved[group.id]] ?? "" });
      const text = document.createElement("span");
      text.append(Object.assign(document.createElement("small"), { textContent: group.label }),
        Object.assign(document.createElement("strong"), { textContent: choice?.name ?? saved[group.id] }));
      item.append(icon, text);
      if (cents) item.append(Object.assign(document.createElement("em"), { textContent: optionPrice(cents) }));
      return item;
    }));
  }
  const open = byId("open-customize");
  open.hidden = !appointment.optionsEditable;
  open.textContent = saved ? "Change my choices" : "Customize your detail";
}

function setupCustomize(command) {
  const sheet = byId("customize-sheet");
  const form = byId("customize-form");
  const save = byId("save-customize");
  const error = byId("customize-error");
  const open = byId("open-customize");
  const holder = byId("customize-groups");
  const picked = group => form.querySelector(`input[name="${group}"]:checked`)?.value;
  function total() {
    const base = appointment.estimateCents;
    const label = byId("customize-total");
    if (base == null) { label.textContent = ""; return; }
    const extra = groupsOf().reduce((sum, group) => sum + (choiceFor(group.id, picked(group.id))?.cents ?? 0), 0);
    const next = base - (appointment.detailOptions?.totalCents ?? 0) + extra;
    label.replaceChildren(Object.assign(document.createElement("span"), { textContent: appointment.estimateTaxCents ? "Estimated subtotal" : "Estimated total" }),
      Object.assign(document.createElement("strong"), { textContent: appointmentMoney(next) }));
    if (next !== base) label.append(Object.assign(document.createElement("small"), { textContent: `${next > base ? "+" : "−"}${appointmentMoney(Math.abs(next - base))} from your current estimate` }));
  }
  function build() {
    const saved = appointment.detailOptions;
    holder.replaceChildren(...groupsOf().map(group => {
      const fieldset = Object.assign(document.createElement("fieldset"), { className: "option-group" });
      fieldset.append(Object.assign(document.createElement("legend"), { textContent: group.label }));
      const cards = Object.assign(document.createElement("div"), { className: "option-cards" });
      // Until the customer chooses, start on the included option.
      const current = saved?.[group.id] ?? group.defaultChoice;
      cards.append(...group.choices.map(choice => {
        const label = Object.assign(document.createElement("label"), { className: "option-card" });
        if (choice.cents) label.classList.add("option-card--premium");
        const input = Object.assign(document.createElement("input"), { type: "radio", name: group.id, value: choice.id, checked: current === choice.id, className: "option-card__input" });
        input.onchange = () => { error.textContent = ""; total(); };
        const icon = Object.assign(document.createElement("span"), { className: "option-card__icon", innerHTML: optionIcons[choice.id] ?? "" });
        const body = Object.assign(document.createElement("span"), { className: "option-card__body" });
        body.append(Object.assign(document.createElement("strong"), { textContent: choice.name }), Object.assign(document.createElement("span"), { textContent: choice.note }));
        if (choice.id === "sealant") body.append(Object.assign(document.createElement("span"), { className: "option-card__tag", textContent: "Longest lasting" }));
        label.append(input, icon, body);
        if (group.id !== "tireShine") label.append(Object.assign(document.createElement("span"), { className: "option-card__price", textContent: choice.cents ? optionPrice(choice.cents) : group.id === "odor" ? "" : "Included" }));
        return label;
      }));
      fieldset.append(cards);
      if (group.detail) fieldset.append(Object.assign(document.createElement("p"), { className: "option-group__detail", textContent: group.detail }));
      return fieldset;
    }));
    error.textContent = "";
    total();
  }
  open.onclick = () => { build(); sheet.showModal(); };
  byId("close-customize").onclick = () => sheet.close();
  sheet.addEventListener("click", event => { if (event.target === sheet) sheet.close(); });
  sheet.addEventListener("close", () => { if (!open.hidden) open.focus(); });
  form.onsubmit = async event => {
    event.preventDefault();
    if (busy) return;
    const options = Object.fromEntries(groupsOf().map(group => [group.id, picked(group.id)]));
    if (Object.values(options).some(value => !value)) { error.textContent = errors.invalid_options; return; }
    busy = true;
    save.disabled = true;
    save.textContent = "Saving…";
    try {
      const before = appointment.detailOptions?.totalCents ?? 0;
      appointment = await command("save-options", { options });
      render();
      sheet.close();
      const change = (appointment.detailOptions?.totalCents ?? 0) - before;
      byId("customize-note").textContent = "Saved." + (change > 0 ? ` ${appointmentMoney(change)} was added to your estimate.` : change < 0 ? ` ${appointmentMoney(-change)} was taken off your estimate.` : "");
    } catch (failure) {
      error.textContent = errors[failure.code] || "Your choices couldn't be saved. Try again or text Nieman.";
      if (failure.code === "options_locked" || failure.code === "status_changed") { appointment = await command("details").catch(() => appointment); render(); }
    } finally {
      busy = false;
      save.disabled = false;
      save.textContent = "Save my choices";
    }
  };
}

// Deposit terms for a requested time, under the 96-hour policy. A move never restores a refund window that has passed.
function moveDepositNote(start) {
  if (!(appointment.paidDeposit > 0)) return "";
  if (appointment.status === "confirmed" && !appointment.depositRefundable) {
    return "Your deposit is already inside the 96-hour window, so it stays nonrefundable at the new time.";
  }
  if (start - Date.now() < 96 * 3_600_000) {
    return "This time is less than 96 hours away. Once Nieman approves it, your deposit becomes nonrefundable.";
  }
  return "Your deposit carries over. Cancel at least 96 hours before the new time for a refund.";
}

// One "Add to calendar" button opens a sheet with Google, Apple (.ics file), and Outlook.
function setupCalendarSheet(id) {
  const sheet = byId("calendar-sheet");
  const open = byId("open-calendar");
  open.onclick = () => sheet.showModal();
  byId("close-calendar").onclick = () => sheet.close();
  // A tap on the backdrop lands on the dialog element itself.
  sheet.addEventListener("click", event => { if (event.target === sheet) sheet.close(); });
  sheet.addEventListener("close", () => open.focus());
  for (const link of sheet.querySelectorAll("a.calendar-option")) link.addEventListener("click", () => sheet.close());
  byId("apple-calendar").onclick = () => {
    const file = new Blob([calendarFile(id, appointment)], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(file);
    Object.assign(document.createElement("a"), { href: url, download: "detailing-appointment.ics" }).click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    sheet.close();
  };
}

// Request a new time from the same calendar as /schedule: only times open under the booking rules.
function setupMove(command) {
  const form = byId("request-move");
  const panel = byId("move-panel");
  const opener = byId("open-move");
  const choice = byId("move-choice");
  const send = byId("send-move");
  const { root, status: calendarStatus, retry } = slotCalendar("move", "Open dates");
  byId("move-calendar").append(root);
  let picked = null;
  let calendar;
  const toggle = open => {
    panel.hidden = !open;
    opener.hidden = open;
    opener.setAttribute("aria-expanded", String(open));
  };
  opener.onclick = () => {
    toggle(true);
    calendar ??= slotPicker(root, {
      status: calendarStatus, retry,
      getSlots: month => command("reschedule-availability", { month }),
      empty: "No openings this month. Try another month, or text Nieman.",
      unavailable: error => errors[error.code] || "The calendar couldn't load. Try again.",
      onClear() { picked = null; choice.hidden = true; },
      onSelect(value) {
        picked = value;
        byId("move-time").textContent = appointmentTime({ start: value, end: value + appointment.end - appointment.start });
        const note = moveDepositNote(value);
        byId("move-deposit").textContent = note;
        byId("move-deposit").hidden = !note;
        choice.hidden = false;
        send.focus({ preventScroll: true });
        send.scrollIntoView({ block: "nearest" });
      },
    });
    calendar.load();
  };
  byId("close-move").onclick = () => { toggle(false); opener.focus(); };
  form.onsubmit = run(async () => {
    if (!picked) { message.textContent = "Choose a new time first."; return; }
    try {
      appointment = await command("request-reschedule", { start: picked });
    } catch (error) {
      if (error.code !== "time_unavailable") throw error;
      await calendar.load();
      message.textContent = "That time was just taken. Choose another opening.";
      return;
    }
    render();
    toggle(false);
    message.textContent = "Request sent. Your current appointment time is still reserved.";
  }, send);
}

function run(action, button) {
  return async event => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    button.disabled = true;
    message.textContent = "";
    try { await action(); }
    catch (error) { message.textContent = errors[error.code] || (error.code ? "The request could not be completed. Try again or text Nieman." : error.message); }
    finally { busy = false; button.disabled = false; }
  };
}

async function openAppointment() {
  if (!link) {
    if (shortLinkError) throw shortLinkError;
    status.textContent = "Open the appointment link Nieman sent you, or sign in to your account.";
    return;
  }
  const [, id, token] = link;
  const command = (name, body = {}) => appointmentRequest(name, { ...body, id, token });
  appointment = await command(returned === "complete" ? "recheck-payment" : "details");
  render();
  reportBookingConversion(id, appointment);
  if (returned === "complete" && appointment.status === "awaiting_deposit") message.textContent = "Payment is being verified. Keep your appointment link to check again.";
  setupCalendarSheet(id);
  setupCustomize(command);
  const pay = byId("pay-appointment");
  pay.onclick = run(async () => {
    if (!byId("accept-payment").checked) { message.textContent = "Accept the terms to continue."; return; }
    try { sessionStorage.setItem("appointmentCheckoutReturn", fragment); }
    catch { message.textContent = "Enable site storage so you can return from checkout."; return; }
    if (tips?.overMax) { message.textContent = "A tip can be up to the balance amount."; return; }
    const { url } = await command("checkout", { accepted: true, ...(tips?.tipCents ? { tipCents: tips.tipCents } : {}) });
    location.assign(url);
  }, pay);
  const giftButton = byId("gift-button");
  byId("gift-form").onsubmit = run(async () => {
    const code = byId("gift-code").value.trim();
    if (!code) { message.textContent = "Type the code from the gift card."; byId("gift-code").focus(); return; }
    appointment = await command("apply-gift-card", { code });
    const { cents, cardLeftCents } = appointment.giftCardApplied;
    render();
    byId("gift-code").value = "";
    message.textContent = `Applied ${appointmentMoney(cents)} from the gift card.` +
      (appointment.balanceCents ? ` ${appointmentMoney(appointment.balanceCents)} is still due.` : " Your balance is paid in full. Thank you!") +
      (cardLeftCents ? ` ${appointmentMoney(cardLeftCents)} is left on the card.` : "");
  }, giftButton);
  setupMove(command);
  const cancel = byId("cancel-appointment");
  cancel.onclick = run(async () => {
    const consequence = appointment.paidDeposit ?
      appointment.depositRefundable ? "Your deposit will be refunded." : "Your deposit is nonrefundable." : "";
    if (!confirm(`Cancel this appointment? ${consequence}`)) return;
    appointment = await command("customer-cancel", { accepted: true, expectedRefund: appointment.depositRefundable });
    render();
  }, cancel);
  const accept = byId("accept-alternate");
  accept.onclick = run(async () => {
    if (!appointment.alternateOffer || !confirm("Accept the proposed time and carry your deposit to it?")) return;
    appointment = await command("accept-alternate", { start: appointment.alternateOffer.start, accepted: true });
    render();
  }, accept);
  const account = byId("save-appointment-account");
  account.onclick = run(async () => {
    sessionStorage.setItem("appointmentAccountClaim", JSON.stringify({ id, token }));
    location.assign("/account");
  }, account);
  const copy = byId("copy-appointment-link");
  copy.onclick = run(async () => {
    // Safari only allows a clipboard write right after the tap, so hand it the pending text when it can take one.
    if (window.ClipboardItem && navigator.clipboard.write) {
      const text = shareUrl(id, token).then(url => new Blob([url], { type: "text/plain" }));
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": text })]);
    } else {
      await navigator.clipboard.writeText(await shareUrl(id, token));
    }
    message.textContent = "Appointment link copied.";
  }, copy);
}

openAppointment().catch(error => {
  status.textContent = error.code === "link_unavailable" || error.code === "not_found"
    ? "This link has expired or been replaced. Text Nieman for a fresh link."
    : "We couldn't load your appointment. Reopen the link to try again, or text Nieman.";
});
