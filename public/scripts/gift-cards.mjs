// Gift card page: pick an amount, pay through Stripe Checkout, then show the new card when the buyer comes back.
// Also checks a card's balance by code.
const byId = id => document.getElementById(id);
const form = byId("gift-form");
const buyStatus = byId("buy-status");
const buyButton = byId("buy-button");
const dollars = cents => "$" + (cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 });
const ORDER_KEY = "giftCardOrder";
const ORDER_LIFE = 2 * 86_400_000;

const errors = {
  sales_unavailable: "Online gift card sales aren't available right now. Text Nieman at (828) 273-3894 and he'll set one up for you.",
  invalid_amount: "Pick an amount, or enter whole dollars from $25 to $1,000.",
  purchaser_required: "Enter your name and email.",
  invalid_email: "That email address doesn't look right.",
  recipient_required: "Enter their name and email, or choose Email it to me.",
  gift_card_invalid: "That doesn't look like a gift card code. It looks like ND-XXXX-XXXX-XXXX.",
  gift_card_not_found: "That code wasn't found. Check it and try again, or text Nieman.",
  order_unavailable: "That order wasn't found.",
};
const explain = error => errors[error?.code] || "Something went wrong. Try again, or text Nieman at (828) 273-3894.";

async function request(action, body = {}) {
  const response = await fetch(`/api/gift-cards/${action}`, {
    method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.ok) {
    const error = new Error(data?.error || "gift_card_operation_failed");
    error.code = data?.error;
    throw error;
  }
  return data.result;
}

// ---- Amount and live preview ----
let selected = 10000;
const chips = [...document.querySelectorAll(".amount-chip")];
const customField = byId("custom-field");
const customInput = byId("custom-amount");

function amountCents() {
  if (selected !== "custom") return selected;
  const value = Number(customInput.value);
  return Number.isInteger(value) && value >= 25 && value <= 1000 ? value * 100 : null;
}

function updatePreview() {
  const cents = amountCents();
  byId("preview-amount").textContent = cents ? dollars(cents) : "$—";
  const to = form.elements.recipientName.value.trim();
  const from = form.elements.purchaserName.value.trim();
  byId("preview-to").hidden = !to;
  byId("preview-to").textContent = to ? `To ${to}` : "";
  byId("preview-from").hidden = !from;
  byId("preview-from").textContent = from ? `From ${from}` : "";
  buyButton.textContent = cents ? `Continue to payment · ${dollars(cents)}` : "Continue to payment";
}

for (const chip of chips) {
  chip.addEventListener("click", () => {
    selected = chip.dataset.cents === "custom" ? "custom" : Number(chip.dataset.cents);
    for (const other of chips) other.setAttribute("aria-pressed", String(other === chip));
    customField.hidden = selected !== "custom";
    if (selected === "custom") customInput.focus();
    updatePreview();
  });
}
customInput.addEventListener("input", updatePreview);
form.elements.recipientName.addEventListener("input", updatePreview);
form.elements.purchaserName.addEventListener("input", updatePreview);

const recipientEmail = byId("recipient-email-field");
for (const radio of form.elements.deliverTo) {
  radio.addEventListener("change", () => {
    recipientEmail.hidden = form.elements.deliverTo.value !== "recipient";
  });
}

// ---- Buy ----
form.addEventListener("submit", async event => {
  event.preventDefault();
  buyStatus.dataset.tone = "error";
  const cents = amountCents();
  const deliverTo = form.elements.deliverTo.value;
  const values = {
    amountCents: cents,
    purchaser: { name: form.elements.purchaserName.value.trim(), email: form.elements.purchaserEmail.value.trim() },
    recipient: { name: form.elements.recipientName.value.trim(), email: deliverTo === "recipient" ? form.elements.recipientEmail.value.trim() : "" },
    message: form.elements.message.value.trim(),
    deliverTo,
  };
  const focus = (input, message) => { buyStatus.textContent = message; input.focus(); };
  if (!cents) return focus(selected === "custom" ? customInput : chips[1], errors.invalid_amount);
  if (!values.purchaser.name) return focus(form.elements.purchaserName, "Enter your name, so they know who it's from.");
  if (deliverTo === "recipient" && !values.recipient.name) return focus(form.elements.recipientName, "Enter their name.");
  if (deliverTo === "recipient" && !form.elements.recipientEmail.checkValidity() || deliverTo === "recipient" && !values.recipient.email) {
    return focus(form.elements.recipientEmail, "Enter their email address.");
  }
  if (!values.purchaser.email || !form.elements.purchaserEmail.checkValidity()) return focus(form.elements.purchaserEmail, "Enter your email for the receipt.");
  buyButton.disabled = true;
  buyStatus.dataset.tone = "";
  buyStatus.textContent = "Opening secure checkout…";
  try {
    const { url, order } = await request("checkout", values);
    try { localStorage.setItem(ORDER_KEY, JSON.stringify({ ...order, at: Date.now() })); } catch {}
    location.assign(url);
  } catch (error) {
    buyStatus.dataset.tone = "error";
    buyStatus.textContent = explain(error);
    buyButton.disabled = false;
  }
});

// ---- Coming back from Stripe ----
function savedOrder() {
  try {
    const order = JSON.parse(localStorage.getItem(ORDER_KEY) ?? "null");
    return order && /^[a-f0-9]{32}$/.test(order.id) && /^[a-f0-9]{64}$/.test(order.token) && Date.now() - order.at < ORDER_LIFE ? order : null;
  } catch { return null; }
}

const result = byId("order-result");
function fact(list, label, value, className = "") {
  list.append(Object.assign(document.createElement("dt"), { textContent: label }), Object.assign(document.createElement("dd"), { textContent: value, className }));
}

async function showOrder(order, attempt = 0) {
  result.hidden = false;
  byId("result-eyebrow").textContent = "Thank you";
  byId("result-title").textContent = "Finishing up your gift card…";
  byId("result-text").textContent = "Confirming your payment with Stripe.";
  let status;
  try { status = await request("order", { id: order.id, token: order.token }); }
  catch (error) {
    byId("result-title").textContent = "We couldn't load your order";
    byId("result-text").textContent = error.code === "order_unavailable" ? "Check your email for the gift card, or text Nieman at (828) 273-3894." : explain(error);
    return;
  }
  if (status.status === "pending") {
    // Stripe sometimes takes a few seconds to report a payment.
    if (attempt < 8) { setTimeout(() => showOrder(order, attempt + 1), 2500); return; }
    byId("result-title").textContent = "Your payment is still processing";
    byId("result-text").textContent = `Your gift card will be emailed to ${status.purchaserEmail} as soon as it clears. Reload this page in a minute to check.`;
    return;
  }
  if (status.status === "expired") {
    byId("result-eyebrow").textContent = "Not completed";
    byId("result-title").textContent = "That payment wasn't completed";
    byId("result-text").textContent = "No charge was made. You can try again below.";
    try { localStorage.removeItem(ORDER_KEY); } catch {}
    return;
  }
  const card = status.card;
  byId("result-title").textContent = `Your ${dollars(card.originalCents)} gift card is ready`;
  byId("result-text").textContent = status.deliverTo === "recipient"
    ? `We emailed it to ${status.recipientName} at ${status.recipientEmail}, and sent a copy and your receipt to ${status.purchaserEmail}.`
    : `We emailed it to ${status.purchaserEmail}, ready to print or forward. You can also download it here.`;
  const facts = byId("result-facts");
  facts.replaceChildren();
  fact(facts, "Amount", dollars(card.originalCents));
  fact(facts, "Code", card.code, "code");
  if (card.recipientName) fact(facts, "For", card.recipientName);
  fact(facts, "Expires", "Never");
  facts.hidden = false;
  byId("preview-amount").textContent = dollars(card.originalCents);
  byId("preview-code").textContent = card.code;
  byId("preview-to").hidden = !card.recipientName;
  byId("preview-to").textContent = card.recipientName ? `To ${card.recipientName}` : "";
  byId("preview-from").hidden = !card.purchaserName;
  byId("preview-from").textContent = card.purchaserName ? `From ${card.purchaserName}` : "";
  const pdf = byId("result-pdf");
  pdf.hidden = false;
  pdf.onclick = async () => {
    pdf.disabled = true;
    try {
      const file = await request("order-pdf", { id: order.id, token: order.token });
      const bytes = Uint8Array.from(atob(file.pdf), char => char.charCodeAt(0));
      const link = Object.assign(document.createElement("a"), { href: URL.createObjectURL(new Blob([bytes], { type: "application/pdf" })), download: file.filename });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    } catch (error) { byId("result-text").textContent = explain(error); }
    finally { pdf.disabled = false; }
  };
  byId("buy").hidden = true;
  result.scrollIntoView({ block: "start" });
  reportGiftCardPurchase(order.id, card.originalCents);
}

// Report a paid gift card to GA4 and the Meta pixel once. The thank-you view shows again on every reload of
// ?checkout=complete, so remember which orders were already reported, and send a transaction ID so Google and
// Meta can de-duplicate too.
function reportGiftCardPurchase(orderId, cents) {
  const hasGtag = typeof window.gtag === "function";
  const hasPixel = typeof window.fbq === "function";
  if (!hasGtag && !hasPixel) return;
  const key = "giftCardConverted:" + orderId;
  try {
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, "1");
  } catch {}
  const value = cents / 100;
  const transaction = "gc-" + orderId.slice(0, 12);
  if (hasGtag) {
    window.gtag("event", "purchase", { transaction_id: transaction, currency: "USD", value, items: [{ item_name: "Gift card", price: value, quantity: 1 }] });
    window.gtag("event", "gift_card_purchase", { currency: "USD", value });
  }
  if (hasPixel) {
    window.fbq("track", "Purchase", { value, currency: "USD", content_name: "Gift card", content_type: "product", num_items: 1 }, { eventID: transaction });
  }
}

byId("result-another").addEventListener("click", () => {
  try { localStorage.removeItem(ORDER_KEY); } catch {}
  history.replaceState(null, "", location.pathname);
  result.hidden = true;
  byId("buy").hidden = false;
  byId("preview-code").textContent = "ND-••••-••••-••••";
  updatePreview();
  byId("buy").scrollIntoView({ behavior: "smooth" });
});

// ---- Balance ----
byId("balance-form").addEventListener("submit", async event => {
  event.preventDefault();
  const out = byId("balance-result");
  const code = byId("balance-code").value.trim();
  out.dataset.tone = "";
  if (!code) { out.dataset.tone = "error"; out.textContent = "Type the code from your gift card."; return; }
  out.textContent = "Checking…";
  try {
    const card = await request("balance", { code });
    out.dataset.tone = card.status === "active" && card.balanceCents ? "good" : "";
    out.textContent = card.status !== "active" ? `${card.code} is no longer active. Text Nieman if you think that's a mistake.`
      : card.balanceCents ? `${card.code} has ${dollars(card.balanceCents)} left${card.balanceCents !== card.originalCents ? ` of ${dollars(card.originalCents)}` : ""}.`
      : `${card.code} has been fully used.`;
  } catch (error) {
    out.dataset.tone = "error";
    out.textContent = explain(error);
  }
});

// ---- Start ----
updatePreview();
const params = new URLSearchParams(location.search);
const order = savedOrder();
if (params.get("checkout") === "complete") {
  if (order) showOrder(order);
  else {
    result.hidden = false;
    byId("result-title").textContent = "Thank you for your order";
    byId("result-text").textContent = "Your gift card is on its way to your email. If it doesn't arrive in a few minutes, check spam or text Nieman at (828) 273-3894.";
  }
} else if (params.get("checkout") === "back") {
  buyStatus.textContent = "Payment cancelled. No charge was made.";
}

// People land here from gift card ads, so the sticky phone bar offers the gift card instead of "Book now",
// and steps aside while the order form is on screen.
const barButton = document.querySelector(".action-bar .btn-primary");
if (barButton) {
  barButton.href = "#buy";
  barButton.dataset.track = "Action Bar Gift Card";
  barButton.lastChild.textContent = "Buy a gift card";
  barButton.querySelector("use")?.setAttribute("href", "#i-tag");
  barButton.addEventListener("click", event => {
    event.preventDefault();
    byId("buy").scrollIntoView({ behavior: "smooth", block: "start" });
  });
  if ("IntersectionObserver" in window) {
    const bar = barButton.closest(".action-bar");
    new IntersectionObserver(([entry]) => { bar.classList.toggle("action-bar--away", entry.isIntersecting); },
      { rootMargin: "0px 0px -40% 0px" })
      .observe(byId("gift-form"));
  }
}

request("options").then(options => {
  if (options.available) return;
  const notice = byId("sales-notice");
  notice.hidden = false;
  notice.textContent = errors.sales_unavailable;
  buyButton.disabled = true;
}).catch(() => {});
