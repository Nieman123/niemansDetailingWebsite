import { appointmentRequest } from "./appointment-utils.mjs";

// Published testimonials are plain text: reviews separated by a blank line, each ending with a star
// line and attribution, such as `"Great work!"` then `★★★★★ Mindy, Asheville`.
const STARS = /[★⭐]/gu;
const DASH = /^[-–—]\s*/;
export function parseTestimonials(text) {
  return String(text).replace(/\r\n?/g, "\n").split(/\n\s*\n/).map(block => block.trim()).filter(Boolean).map(block => {
    let quote = block, cite = "", rating = 5;
    const lead = /^([★⭐]{1,5})\s*/u.exec(quote);
    if (lead) { rating = lead[1].match(STARS).length; quote = quote.slice(lead[0].length); }
    const tail = /^([\s\S]*?)\s*([★⭐]{1,5})\s*([^\n★⭐]*)$/u.exec(quote);
    if (tail) {
      [, quote, , cite] = tail;
      rating = tail[2].match(STARS).length;
    } else {
      const lines = quote.split("\n");
      if (lines.length > 1 && DASH.test(lines.at(-1).trim())) cite = lines.pop();
      quote = lines.join("\n");
    }
    const [name = "", ...place] = cite.trim().replace(DASH, "").split(",");
    return { quote: quote.trim(), rating, name: name.trim(), place: place.join(",").trim() };
  }).filter(item => item.quote);
}

function testimonialCard({ quote, rating, name, place }) {
  const node = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text) element.textContent = text;
    return element;
  };
  const card = node("blockquote");
  const footer = node("footer");
  const stars = node("span", "stars", "★".repeat(rating));
  stars.setAttribute("aria-label", `${rating} out of 5 stars`);
  footer.append(stars);
  if (name) {
    const cite = node("cite");
    cite.dataset.initial = name[0].toUpperCase();
    cite.append(node("span", "testimonial-name", name));
    if (place) cite.append(node("span", "testimonial-sep", ", "), node("span", "testimonial-place", place));
    footer.append(" ", cite);
  }
  card.append(node("p", "", quote), footer);
  return card;
}

function showTestimonials(mount, value) {
  const items = parseTestimonials(value);
  if (!items.length) return false;
  mount.before(...items.map(testimonialCard));
  mount.parentElement.dataset.count = items.length;
  return true;
}

const mounts = [...document.querySelectorAll("[data-site-copy]")];
if (mounts.length) {
  appointmentRequest("site-content").then(content => {
    for (const mount of mounts) {
      const key = mount.dataset.siteCopy;
      const value = content[key];
      if (!value || value === mount.dataset.originalCopy) continue;
      if (!(key === "testimonials" && showTestimonials(mount, value))) {
        mount.textContent = value;
        mount.hidden = false;
        if (mount.classList.contains("site-copy-override")) mount.style.whiteSpace = "pre-line";
      }
      for (const original of document.querySelectorAll('[data-original-section="' + key + '"]')) {
        original.hidden = true;
        original.style.display = "none";
      }
    }
  }).catch(() => {});
}
