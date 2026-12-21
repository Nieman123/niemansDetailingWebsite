// Owner workspace shell: navigation (left rail on wide screens, bottom bar on phones) and app-like page transitions.
// Loaded as a classic script in <head> so the pagereveal listener is in place before the first frame,
// and so the nav can be drawn synchronously (inline call right after <nav class="work-nav">).
(() => {
  const icon = paths => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
  // Order matters: it is the left-to-right order of the tabs, which sets the slide direction.
  const sections = [
    { key: "appointments", href: "/admin/appointments", label: "Appointments", stage: true, icon: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v5m10-5v5M3 11h18"/>' },
    { key: "index", href: "/admin", label: "Leads", icon: '<path d="M3 13l3-8h12l3 8v6H3z"/><path d="M3 13h5l2 3h4l2-3h5"/>' },
    { key: "clients", href: "/admin/clients", label: "Clients", icon: '<circle cx="9" cy="8" r="3"/><path d="M3 20v-2a6 6 0 0 1 12 0v2m4-1v-1a6 6 0 0 0-3-5m0-9a3 3 0 0 1 0 6"/>' },
    { key: "invoices", href: "/admin/invoices", label: "Invoices", icon: '<path d="M6 2h9l5 5v15H6z"/><path d="M14 2v6h6M9 13h8M9 17h5"/>' },
    { key: "expenses", href: "/admin/expenses", label: "Expenses", icon: '<path d="M6 2h12v20l-3-2-3 2-3-2-3 2z"/><path d="M9 7h6M9 11h6M9 15h3"/>' },
    { key: "gift-cards", href: "/admin/gift-cards", label: "Gift cards", short: "Gifts", icon: '<rect x="3" y="8" width="18" height="13" rx="2"/><path d="M3 12h18M12 8v13M12 8c-1.5-3-6-3.5-6-1s3 1 6 1c3 0 6 1.5 6-1s-4.5-2-6 1"/>' },
    { key: "content", href: "/admin/content", label: "Publishing", stage: true, also: ["blog"], icon: '<path d="M4 4h16v16H4zM8 8h8m-8 4h8m-8 4h4"/>' },
    { key: "dashboard", href: "/admin/dashboard", label: "Dashboard", stage: true, also: ["health"], icon: '<path d="M4 20V10m6 10V4m6 16v-7m4 7H2"/>' },
  ];
  const moreIcon = '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>';
  // The phone bar holds this many items, counting "More"; the rest go in the More sheet.
  const BAR_SLOTS = 5;

  const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const normalize = pathname => {
    const path = pathname.replace(/\.html$/, "").replace(/\/index$/, "").replace(/\/$/, "") || "/";
    return path === "/admin/blog" ? "/admin/content" : path === "/admin/health" ? "/admin/dashboard" : path;
  };
  const tabIndex = url => sections.findIndex(section => section.href === normalize(url.pathname));
  // A URL that opens one record (or a form for one) is a level below its section's list.
  const DETAIL_PARAMS = ["appointment", "id", "client", "lead", "fromLead", "invoice", "card", "trip"];
  const depth = url => DETAIL_PARAMS.some(param => url.searchParams.has(param)) ? 1 : 0;

  function classify(from, to) {
    const a = tabIndex(from), b = tabIndex(to);
    if (a < 0 || b < 0) return null;
    if (a !== b) {
      if (depth(to) > 0) return "push"; // jumping straight into a record in another section
      return b > a ? "tab-forward" : "tab-back";
    }
    if (depth(to) === depth(from)) return null;
    return depth(to) > depth(from) ? "push" : "pop";
  }
  const reverse = { push: "pop", pop: "push", "tab-forward": "tab-back", "tab-back": "tab-forward" };

  // Cross-document transitions: the page that is arriving picks the animation from where we came from.
  addEventListener("pagereveal", event => {
    const transition = event.viewTransition;
    if (!transition) return;
    const activation = window.navigation?.activation;
    if (reducedMotion() || !activation?.from || !activation.entry || activation.navigationType === "reload") {
      transition.skipTransition();
      return;
    }
    const from = new URL(activation.from.url), to = new URL(activation.entry.url);
    const goingBack = activation.navigationType === "traverse" && activation.from.index > activation.entry.index && activation.entry.index >= 0;
    let type = goingBack ? reverse[classify(to, from)] : classify(from, to);
    if (!type) { transition.skipTransition(); return; }
    transition.types?.add(type);
    // Fallback hook for CSS in browsers that do transitions but not transition types.
    document.documentElement.dataset.ndTransition = type;
    transition.finished.finally(() => delete document.documentElement.dataset.ndTransition);
  });

  // Same-document slides for views shown and hidden inside one page (record views, mobile list/detail).
  function slide(element, type) {
    if (!element || reducedMotion()) return;
    element.removeAttribute("data-nd-slide");
    void element.offsetWidth; // restart the animation if it is already running
    element.dataset.ndSlide = type;
    const done = () => element.removeAttribute("data-nd-slide");
    element.addEventListener("animationend", done, { once: true });
    setTimeout(done, 600);
  }

  function renderNav() {
    const nav = document.querySelector(".work-nav");
    if (!nav || nav.dataset.ready) return;
    nav.dataset.ready = "true";
    const current = sections.find(section => section.key === nav.dataset.section || section.also?.includes(nav.dataset.section));
    const link = (section, className) => {
      const a = document.createElement("a");
      a.href = section.href;
      a.className = className;
      if (section.stage) a.dataset.stageNav = "";
      a.dataset.key = section.key;
      a.innerHTML = `<span class="work-nav__icon">${icon(section.icon)}</span><span class="work-nav__label">${section.label}</span>`;
      if (section === current) a.setAttribute("aria-current", "page");
      return a;
    };
    const bar = sections.map(section => link(section, "work-nav__item"));
    const more = document.createElement("button");
    more.type = "button";
    more.className = "work-nav__item work-nav__more";
    more.setAttribute("aria-haspopup", "dialog");
    more.innerHTML = `<span class="work-nav__icon">${icon(moreIcon)}</span><span class="work-nav__label">More</span>`;

    const sheet = document.createElement("dialog");
    sheet.className = "work-more";
    sheet.setAttribute("aria-label", "More sections");
    sheet.innerHTML = '<div class="work-more__panel"><span class="work-more__grabber" aria-hidden="true"></span><p class="work-more__title">More</p><div class="work-more__grid"></div></div>';
    const grid = sheet.querySelector(".work-more__grid");
    grid.append(...sections.map(section => {
      const a = link(section, "work-more__item");
      a.querySelector(".work-nav__label").textContent = section.label;
      return a;
    }));
    nav.replaceChildren(...bar, more);
    document.body.append(sheet);

    function close() {
      if (!sheet.open || sheet.dataset.closing) return;
      if (reducedMotion()) { sheet.close(); return; }
      sheet.dataset.closing = "true";
      setTimeout(() => { delete sheet.dataset.closing; sheet.close(); }, 200);
    }
    more.onclick = () => { sheet.showModal(); more.setAttribute("aria-expanded", "true"); };
    sheet.addEventListener("close", () => more.setAttribute("aria-expanded", "false"));
    sheet.addEventListener("click", event => { if (event.target === sheet) close(); });
    sheet.addEventListener("cancel", event => { event.preventDefault(); close(); });

    // Which sections go in the bar and which in the sheet. Re-run if some sections get hidden later.
    function layout() {
      const visible = bar.filter(a => !a.hidden);
      const overflow = visible.length > BAR_SLOTS ? visible.slice(BAR_SLOTS - 1) : [];
      for (const a of bar) a.toggleAttribute("data-overflow", overflow.includes(a));
      for (const a of grid.children) {
        const twin = bar.find(item => item.dataset.key === a.dataset.key);
        a.hidden = !overflow.includes(twin);
        a.href = twin.href;
      }
      nav.toggleAttribute("data-has-more", overflow.length > 0);
      more.hidden = !overflow.length;
      const inSheet = overflow.some(a => a.hasAttribute("aria-current"));
      more.toggleAttribute("data-current", inSheet);
      // On phones, show which hidden section is open by borrowing its icon and short label.
      const active = inSheet && sections.find(section => section === current);
      more.querySelector(".work-nav__icon").innerHTML = icon(active ? active.icon : moreIcon);
      more.querySelector(".work-nav__label").textContent = active ? active.short ?? active.label : "More";
      more.setAttribute("aria-label", active ? `More sections, ${active.label} open` : "More sections");
    }
    layout();
    nav.layout = layout;
  }

  window.NDShell = { renderNav, slide, sections };
})();
