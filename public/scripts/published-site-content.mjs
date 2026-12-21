import { appointmentRequest } from "./appointment-utils.mjs?v=20261221";
import { parseTestimonials, testimonialsHtml } from "./site-copy.mjs";

// The build writes the published copy into each page (so crawlers see it) and records it in
// data-original-copy. This only changes the page when something newer was published since that build.
function showTestimonials(mount, value) {
  const items = parseTestimonials(value);
  if (!items.length) return false;
  mount.insertAdjacentHTML("beforebegin", testimonialsHtml(items));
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
