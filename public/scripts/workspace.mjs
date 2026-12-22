import { appointmentsPreview } from "./firebase-config.mjs";
// The nav itself is drawn by admin-shell.js as soon as it is parsed, so it never pops in.
window.NDShell?.renderNav();
const nav = document.querySelector(".work-nav");
for (const link of document.querySelectorAll("[data-stage-nav]")) {
  if (!appointmentsPreview) {
    if (link.closest(".work-nav") && link.dataset.key === "content") link.href = "/admin/blog";
    else link.hidden = true;
  }
}
nav?.layout?.();
if (!appointmentsPreview) document.querySelector("[data-work-home]").href = "/admin";

const directory = document.querySelector("#admin-view .sidebar");
const detail = document.querySelector("#admin-view .main");
if (directory && detail) {
  const mobile = window.matchMedia("(max-width: 800px)");
  const back = Object.assign(document.createElement("button"), {type:"button", className:"mobile-list-back", textContent:"‹ " + (document.body.dataset.records || "Back to list")});
  detail.prepend(back);
  let selected;
  function openRecord(button) {
    if (!mobile.matches) return;
    selected = button;
    const wasOpen = document.body.dataset.recordOpen;
    document.body.dataset.recordOpen = "true";
    // A history entry lets the phone's back gesture return to the list instead of leaving the page.
    if (!wasOpen) {
      history.pushState({ ...history.state, ndRecordOpen: true }, "");
      window.NDShell?.slide(detail, "push");
    }
    back.focus();
    window.scrollTo(0,0);
  }
  function closeRecord() {
    if (!document.body.dataset.recordOpen) return;
    delete document.body.dataset.recordOpen;
    window.NDShell?.slide(directory, "pop");
    (selected?.isConnected ? selected : directory.querySelector("input, button"))?.focus();
  }
  addEventListener("popstate", () => { if (!history.state?.ndRecordOpen) closeRecord(); });
  document.addEventListener("click", event => {
    const button = event.target.closest(".lead-item, .client-item, .followup-open-btn, #post-list li, #new-post-btn, #new-client-btn");
    if (button) openRecord(button);
  });
  back.onclick = () => {
    if (history.state?.ndRecordOpen) history.back(); // popstate closes it
    else closeRecord();
  };
  if (new URLSearchParams(location.search).has("id") || new URLSearchParams(location.search).has("fromLead")) {
    if (mobile.matches) document.body.dataset.recordOpen = "true";
  }
}

// Quick filter chips mirror a native <select>, so the existing filter code keeps working.
for (const row of document.querySelectorAll(".chip-filter[data-for]")) {
  const select = document.getElementById(row.dataset.for);
  if (!select) continue;
  const values = (row.dataset.values || "").split(",").filter(Boolean);
  const labels = (row.dataset.labels || "").split(",");
  // Follow data-values, not the select's own order, so each label lands on its own option.
  const options = values.length ? values.map(value => [...select.options].find(option => option.value === value)) : [...select.options];
  const chips = options.map((option, index) => {
    const chip = Object.assign(document.createElement("button"), {type:"button", className:"chip-filter__chip", textContent: labels[index] || (option.value === "all" ? "All" : option.textContent)});
    chip.dataset.value = option.value;
    chip.onclick = () => { select.value = option.value; select.dispatchEvent(new Event("change", {bubbles:true})); };
    return chip;
  });
  row.setAttribute("role", "group");
  row.append(...chips);
  const sync = () => chips.forEach(chip => chip.setAttribute("aria-pressed", String(chip.dataset.value === select.value)));
  select.addEventListener("change", sync);
  // Clear filters sets the value without an event, so re-check after clicks too.
  document.addEventListener("click", () => setTimeout(sync));
  sync();
}

// Rarely used record sections start folded on phones.
if (window.matchMedia("(max-width: 800px)").matches) {
  for (const section of document.querySelectorAll("details[data-mobile-collapsed]")) section.open = false;
}
