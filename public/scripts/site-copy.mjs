// Published site copy, shared by the browser (published-site-content.mjs) and the build
// (scripts/prepare-staging.mjs), which writes the published text into the pages so crawlers see it.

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

const escape = value => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

// Review cards as HTML. `attributes` is added to each card, for example to mark cards the build wrote.
export function testimonialsHtml(items, attributes = "") {
  return items.map(({ quote, rating, name, place }) => {
    const cite = name ? ` <cite data-initial="${escape(name[0].toUpperCase())}"><span class="testimonial-name">${escape(name)}</span>` +
      (place ? `<span class="testimonial-sep">, </span><span class="testimonial-place">${escape(place)}</span>` : "") + "</cite>" : "";
    return `<blockquote${attributes ? " " + attributes : ""}><p>${escape(quote)}</p><footer>` +
      `<span class="stars" aria-label="${rating} out of 5 stars">${"★".repeat(rating)}</span>${cite}</footer></blockquote>`;
  }).join("");
}
