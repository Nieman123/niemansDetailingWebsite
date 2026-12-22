import { appointmentsEnabled, auth, db } from "/scripts/firebase-client.js";
import {
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
} from "https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js";
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  Timestamp,
  serverTimestamp,
  updateDoc,
  where,
} from "https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js";

const params = new URLSearchParams(window.location.search);
const preselectedLeadId = params.get("id");
const isLocalHost = /^(localhost|127\.0\.0\.1)$/.test(window.location.hostname);
const isHostingEmulator = isLocalHost && (window.location.port === "5000" || window.location.port === "5010");
const isLoopbackIpHost = window.location.hostname === "127.0.0.1";

const els = {
  status: document.getElementById("admin-status"),
  authView: document.getElementById("auth-view"),
  unauthorizedView: document.getElementById("unauthorized-view"),
  adminView: document.getElementById("admin-view"),
  userEmail: document.getElementById("admin-user-email"),
  userUid: document.getElementById("admin-uid"),
  authHint: document.getElementById("auth-hint"),
  signInBtn: document.getElementById("sign-in-btn"),
  signOutBtn: document.getElementById("sign-out-btn"),
  unauthorizedSignOutBtn: document.getElementById("sign-out-unauthorized-btn"),
  refreshBtn: document.getElementById("refresh-leads-btn"),
  searchInput: document.getElementById("lead-search-input"),
  statusFilter: document.getElementById("lead-status-filter"),
  serviceFilter: document.getElementById("lead-service-filter"),
  rangeFilter: document.getElementById("lead-range-filter"),
  sortFilter: document.getElementById("lead-sort-filter"),
  clearFiltersBtn: document.getElementById("clear-filters-btn"),
  totalCount: document.getElementById("summary-total-count"),
  shownCount: document.getElementById("summary-shown-count"),
  newCount: document.getElementById("summary-new-count"),
  followupCount: document.getElementById("summary-followup-count"),
  funnelRangeLabel: document.getElementById("quote-funnel-range-label"),
  funnelVisitors: document.getElementById("quote-funnel-visitors"),
  funnelSubmissions: document.getElementById("quote-funnel-submissions"),
  funnelConversion: document.getElementById("quote-funnel-conversion"),
  funnelChart: document.getElementById("quote-funnel-chart"),
  leadList: document.getElementById("lead-list"),
  leadListEmpty: document.getElementById("lead-list-empty"),
  leadDetailPlaceholder: document.getElementById("lead-detail-placeholder"),
  leadDetailCard: document.getElementById("lead-detail-card"),
  detailHeaderName: document.getElementById("detail-name"),
  detailHeaderCreated: document.getElementById("detail-created"),
  detailPricePill: document.getElementById("detail-price-pill"),
  detailBody: document.getElementById("lead-detail-body"),
  detailUtm: document.getElementById("lead-detail-utm"),
  detailMeta: document.getElementById("lead-detail-meta"),
  detailSmsBtn: document.getElementById("lead-action-sms"),
  detailCallBtn: document.getElementById("lead-action-call"),
  detailOpenClientLink: document.getElementById("lead-action-open-client"),
  detailCopyLinkBtn: document.getElementById("lead-action-copy-link"),
  detailAddClientBtn: document.getElementById("lead-action-add-client"),
  detailClientLinkStatus: document.getElementById("lead-client-link-status"),
  detailStatusInput: document.getElementById("lead-status-input"),
  detailAdminNoteInput: document.getElementById("lead-admin-note-input"),
  deleteLeadBtn: document.getElementById("delete-lead-btn"),
  saveLeadBtn: document.getElementById("save-lead-btn"),
};

const state = {
  user: null,
  isAdmin: false,
  leads: [],
  quoteSessions: [],
  filteredLeads: [],
  activeLeadId: null,
  preferredLeadId: preselectedLeadId,
  loadingLeads: false,
  savingLead: false,
  deletingLead: false,
};
const QUOTE_FUNNEL_STEPS = [
  { key: "step_1", label: "Step 1: Vehicle" },
  { key: "step_2", label: "Step 2: Service" },
  { key: "contact", label: "Contact details" },
  { key: "submitted", label: "Lead Submitted" },
];
const QUOTE_FUNNEL_BASELINE_ISO = "2026-02-23T14:00:00-05:00";
const QUOTE_FUNNEL_BASELINE_MS = new Date(QUOTE_FUNNEL_BASELINE_ISO).getTime();
const QUOTE_FUNNEL_BASELINE_LABEL = "Feb 23, 2026 at 2:00 PM ET";

let statusTimer;
function setStatus(message, type = "info") {
  if (!els.status) return;
  els.status.textContent = message;
  els.status.dataset.type = type;
  // Confirmations fade after a few seconds so they never cover buttons; errors stay until replaced.
  els.status.classList.remove("is-idle");
  clearTimeout(statusTimer);
  if (type !== "error") statusTimer = setTimeout(() => els.status.classList.add("is-idle"), 4000);
}

function showView(view) {
  if (els.authView) els.authView.hidden = view !== "auth";
  if (els.unauthorizedView) els.unauthorizedView.hidden = view !== "unauthorized";
  if (els.adminView) els.adminView.hidden = view !== "admin";
}

function setControlsDisabled(disabled) {
  const controls = [
    els.refreshBtn,
    els.searchInput,
    els.statusFilter,
    els.serviceFilter,
    els.rangeFilter,
    els.sortFilter,
    els.clearFiltersBtn,
    els.deleteLeadBtn,
    els.saveLeadBtn,
    els.detailAddClientBtn,
  ];
  controls.forEach((control) => {
    if (control) control.disabled = disabled;
  });
}

function parseDate(value) {
  if (!value) return null;
  if (typeof value?.toDate === "function") {
    const date = value.toDate();
    return Number.isNaN(date?.getTime?.()) ? null : date;
  }
  if (typeof value?.seconds === "number") {
    const ms = value.seconds * 1000;
    return Number.isNaN(ms) ? null : new Date(ms);
  }
  if (typeof value === "string") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function leadCreatedDate(lead) {
  return parseDate(lead.created_at) || parseDate(lead.ts);
}

function leadCreatedMs(lead) {
  return leadCreatedDate(lead)?.getTime() || 0;
}

function quoteSessionTimestamp(session) {
  return parseDate(session.last_seen_at)
    || parseDate(session.completed_at)
    || parseDate(session.session_started_at);
}

function quoteSessionMs(session) {
  return quoteSessionTimestamp(session)?.getTime() || 0;
}

function quoteSessionInRange(session, rangeFilter) {
  const sessionMs = quoteSessionMs(session);
  if (!sessionMs) return false;
  const rangeCutoff =
    rangeFilter === "1d" ? daysAgoToMs(1)
    : rangeFilter === "7d" ? daysAgoToMs(7)
    : rangeFilter === "30d" ? daysAgoToMs(30)
    : rangeFilter === "90d" ? daysAgoToMs(90)
    : 0;
  const cutoff = Math.max(QUOTE_FUNNEL_BASELINE_MS, rangeCutoff);
  return sessionMs >= cutoff;
}

function rangeFilterLabel(rangeFilter) {
  switch (rangeFilter) {
    case "1d":
      return "Last 24 hours";
    case "7d":
      return "Last 7 days";
    case "30d":
      return "Last 30 days";
    case "90d":
      return "Last 90 days";
    default:
      return "All time";
  }
}

function quoteSessionReachedStep(session, stepKey) {
  if (stepKey === "submitted" && session.completed === true) return true;
  const steps = Array.isArray(session.steps_seen) ? session.steps_seen : [];
  if (stepKey === "contact") return session.flow_version === "5" ? steps.includes("step_3") : steps.includes("step_4") || steps.includes("step_5");
  return steps.includes(stepKey);
}

function formatDateTime(value) {
  const date = value instanceof Date ? value : parseDate(value);
  if (!date) return "Unknown date";
  return date.toLocaleString([], {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}


function normalizePhoneDigits(input) {
  const digits = String(input || "").replace(/\D/g, "");
  if (digits.length === 10) return digits;
  if (digits.length === 11 && digits.startsWith("1")) return digits.slice(1);
  return digits.slice(0, 10);
}

function formatPhone(input) {
  const digits = normalizePhoneDigits(input);
  if (digits.length !== 10) return input || "N/A";
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}

function leadClientManagerPath(lead) {
  const clientId = String(lead?.client_id || "").trim();
  if (clientId) {
    return `/admin/clients?id=${encodeURIComponent(clientId)}`;
  }
  const leadId = String(lead?.id || "").trim();
  return leadId ? `/admin/clients?fromLead=${encodeURIComponent(leadId)}` : "/admin/clients";
}

function canLeadBecomeClient(lead) {
  if (!lead) return false;
  const hasName = Boolean(String(lead.name || "").trim());
  const hasPhone = normalizePhoneDigits(lead.phone_normalized || lead.phone).length === 10;
  return hasName && hasPhone;
}

function updateLeadClientActions(lead) {
  const booking = document.getElementById("lead-action-appointment");
  if (booking) {
    booking.hidden = !appointmentsEnabled || !lead?.id;
    if (lead?.id) booking.href = `/admin/appointments?lead=${encodeURIComponent(lead.id)}`;
  }
  if (!lead) {
    if (els.detailOpenClientLink) {
      els.detailOpenClientLink.href = "/admin/clients";
      els.detailOpenClientLink.textContent = "Open Client";
    }
    if (els.detailAddClientBtn) {
      els.detailAddClientBtn.disabled = true;
      els.detailAddClientBtn.textContent = "Add/Update Client Record";
    }
    if (els.detailClientLinkStatus) {
      els.detailClientLinkStatus.textContent = "";
    }
    return;
  }

  const hasClient = Boolean(String(lead.client_id || "").trim());
  const isBooked = String(els.detailStatusInput?.value || leadStatus(lead)).toLowerCase() === "booked";
  const eligible = canLeadBecomeClient(lead);
  const clientPath = leadClientManagerPath(lead);

  if (els.detailOpenClientLink) {
    els.detailOpenClientLink.href = clientPath;
    els.detailOpenClientLink.textContent = hasClient ? "Open Client" : "Create Client";
  }

  if (els.detailAddClientBtn) {
    els.detailAddClientBtn.disabled = !eligible;
    els.detailAddClientBtn.textContent = hasClient ? "Update Client Record" : "Add To Client Manager";
  }

  if (els.detailClientLinkStatus) {
    if (hasClient) {
      els.detailClientLinkStatus.textContent = `Linked to client ${lead.client_id}.`;
    } else if (!eligible) {
      els.detailClientLinkStatus.textContent = "Needs both a name and valid US phone number before creating a client.";
    } else if (isBooked) {
      els.detailClientLinkStatus.textContent = "Booked lead ready to move into Client Manager.";
    } else {
      els.detailClientLinkStatus.textContent = "Open Client Manager to save this lead as a client contact.";
    }
  }
}

if (appointmentsEnabled) document.querySelector("[data-appointment-nav]")?.removeAttribute("hidden");

function smsHrefForLead(lead) {
  const digits = normalizePhoneDigits(lead.phone_normalized || lead.phone);
  return digits.length === 10 ? `sms:+1${digits}` : "#";
}

function callHrefForLead(lead) {
  const digits = normalizePhoneDigits(lead.phone_normalized || lead.phone);
  return digits.length === 10 ? `tel:+1${digits}` : "#";
}

function priceLabel(lead) {
  return lead.quoted_total == null ? "Consult" : `$${lead.quoted_total}`;
}

function leadStatus(lead) {
  return String(lead.status || "new").toLowerCase();
}

const addonLabels = {
  wax: "Premium Sealant", pethair: "Pet hair", soiled: "Heavy soil", headlights: "Headlight restoration",
  odor: "Odor treatment", engine: "Engine bay detail", ceramic: "Ceramic consult",
};

function serviceLabel(lead) {
  const map = {
    quick: "Quick Once Over",
    full: "Full Detail",
    interior_only: "Interior Only",
    interior: "Interior Refresh",
    other: "Other",
    ceramic: "Ceramic Coating",
  };
  return map[String(lead.service || "").toLowerCase()] || lead.service || "N/A";
}

function vehicleLabel(lead) {
  if (lead.service === "ceramic") return { sedan: "Sedan/Coupe", suv_truck: "SUV/Crossover", van_3row: "Truck/Van/Other" }[lead.vehicle] || lead.vehicle || "N/A";
  const map = {
    sedan: "Sedan/Coupe",
    suv_truck: "SUV/Truck",
    van_3row: "Van/3-Row SUV",
    suv: "SUV/Crossover",
    truck: "Truck/Van",
  };
  return map[String(lead.vehicle || "").toLowerCase()] || lead.vehicle || "N/A";
}

function daysAgoToMs(days) {
  return Date.now() - days * 24 * 60 * 60 * 1000;
}

function sortLeads(leads, sortKey) {
  const next = [...leads];
  switch (sortKey) {
    case "oldest":
      next.sort((a, b) => leadCreatedMs(a) - leadCreatedMs(b));
      break;
    case "price-high":
      next.sort((a, b) => (Number(b.quoted_total) || -1) - (Number(a.quoted_total) || -1));
      break;
    case "price-low":
      next.sort((a, b) => (Number(a.quoted_total) || 999999) - (Number(b.quoted_total) || 999999));
      break;
    default:
      next.sort((a, b) => leadCreatedMs(b) - leadCreatedMs(a));
      break;
  }
  return next;
}

function leadMatchesSearch(lead, search) {
  if (!search) return true;
  const haystack = [
    lead.id,
    lead.name,
    lead.phone,
    lead.phone_normalized,
    lead.zip,
    lead.notes,
    lead.service,
    lead.vehicle,
    lead.status,
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(search);
}

function applyFilters() {
  const search = (els.searchInput?.value || "").trim().toLowerCase();
  const statusFilter = els.statusFilter?.value || "all";
  const serviceFilter = els.serviceFilter?.value || "all";
  const rangeFilter = els.rangeFilter?.value || "all";
  const sortFilter = els.sortFilter?.value || "newest";

  let leads = [...state.leads];

  if (statusFilter !== "all") {
    leads = leads.filter((lead) => leadStatus(lead) === statusFilter);
  }
  if (serviceFilter !== "all") {
    leads = leads.filter((lead) => String(lead.service || "").toLowerCase() === serviceFilter);
  }
  if (rangeFilter !== "all") {
    const cutoff =
      rangeFilter === "1d" ? daysAgoToMs(1)
      : rangeFilter === "7d" ? daysAgoToMs(7)
      : rangeFilter === "30d" ? daysAgoToMs(30)
      : daysAgoToMs(90);
    leads = leads.filter((lead) => leadCreatedMs(lead) >= cutoff);
  }
  if (search) {
    leads = leads.filter((lead) => leadMatchesSearch(lead, search));
  }

  leads = sortLeads(leads, sortFilter);
  state.filteredLeads = leads;

  renderSummary();
  renderQuoteFunnel();
  renderLeadList();

  if (state.activeLeadId) {
    const stillVisible = leads.some((lead) => lead.id === state.activeLeadId);
    if (!stillVisible) {
      showLeadDetails(null);
    }
  }
}

function renderSummary() {
  const total = state.leads.length;
  const shown = state.filteredLeads.length;
  const newCount = state.leads.filter((lead) => leadStatus(lead) === "new").length;
  const followupCount = state.leads.filter((lead) => {
    const status = leadStatus(lead);
    return status === "new" || status === "contacted";
  }).length;

  if (els.totalCount) els.totalCount.textContent = String(total);
  if (els.shownCount) els.shownCount.textContent = String(shown);
  if (els.newCount) els.newCount.textContent = String(newCount);
  if (els.followupCount) els.followupCount.textContent = String(followupCount);
}

function renderQuoteFunnel() {
  if (!els.funnelChart) return;

  const rangeFilter = els.rangeFilter?.value || "all";
  const sessions = state.quoteSessions.filter((session) => session.page !== "ceramic-quote" && quoteSessionInRange(session, rangeFilter));
  const visitorCount = sessions.length;
  const newFlowSessions = sessions.filter(session => session.flow_version === "5");
  const newFlowLeads = newFlowSessions.filter(session => session.completed === true).length;
  const newFlowRate = newFlowSessions.length ? `${(100 * newFlowLeads / newFlowSessions.length).toFixed(1)}%` : "no data yet";
  const stageCounts = QUOTE_FUNNEL_STEPS.map((step) =>
    sessions.filter((session) => quoteSessionReachedStep(session, step.key)).length
  );
  const submittedCount = stageCounts[stageCounts.length - 1] || 0;
  const conversionPercent = visitorCount ? (submittedCount / visitorCount) * 100 : 0;
  const maxCount = Math.max(...stageCounts, 1);

  if (els.funnelRangeLabel) {
    els.funnelRangeLabel.textContent = `Using ${rangeFilterLabel(rangeFilter)} filter. Baseline starts ${QUOTE_FUNNEL_BASELINE_LABEL}. Contact combines the old step 4 and new step 3. New flow: ${newFlowLeads}/${newFlowSessions.length} sessions submitted (${newFlowRate}); ${sessions.filter(s => s.capture_method === "exit_intent" && s.completed).length} leads came from the mobile reminder.`;
  }
  if (els.funnelVisitors) els.funnelVisitors.textContent = String(visitorCount);
  if (els.funnelSubmissions) els.funnelSubmissions.textContent = String(submittedCount);
  if (els.funnelConversion) els.funnelConversion.textContent = `${conversionPercent.toFixed(1)}%`;

  if (!visitorCount) {
    els.funnelChart.innerHTML = `<p class="funnel-empty">No quote-page session data in this date range yet.</p>`;
    return;
  }

  const rows = QUOTE_FUNNEL_STEPS.map((step, index) => {
    const count = stageCounts[index] || 0;
    const nextCount = stageCounts[index + 1];
    const reachedPct = visitorCount ? (count / visitorCount) * 100 : 0;
    const widthPct = Math.max((count / maxCount) * 100, count > 0 ? 3 : 0);
    let meta = `${reachedPct.toFixed(1)}% of visitors reached this step`;
    if (typeof nextCount === "number") {
      const dropCount = Math.max(count - nextCount, 0);
      const dropPct = count ? (dropCount / count) * 100 : 0;
      meta += `. Drop-off to next step: ${dropCount} (${dropPct.toFixed(1)}%)`;
    } else {
      meta += ". Final step";
    }

    return `
      <article class="funnel-row">
        <div class="funnel-row-head">
          <span>${escapeHtml(step.label)}</span>
          <strong>${count}</strong>
        </div>
        <div class="funnel-bar">
          <span class="funnel-bar-fill" style="width:${widthPct.toFixed(1)}%"></span>
        </div>
        <div class="funnel-row-meta">${escapeHtml(meta)}</div>
      </article>
    `;
  }).join("");

  els.funnelChart.innerHTML = rows;
}

const callIcon = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/></svg>';
const textIcon = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z"/></svg>';
// Call and Text sit beside each row so a follow-up is one tap from the list.
function quickContactHtml(name, sms, call) {
  if (sms === "#" && call === "#") return "";
  const label = escapeHtml(name);
  return `<span class="record-quick">${sms !== "#" ? `<a class="record-quick__btn" href="${escapeHtml(sms)}" aria-label="Text ${label}">${textIcon}</a>` : ""}${call !== "#" ? `<a class="record-quick__btn" href="${escapeHtml(call)}" aria-label="Call ${label}">${callIcon}</a>` : ""}</span>`;
}

function renderLeadList() {
  if (!els.leadList || !els.leadListEmpty) return;

  if (!state.filteredLeads.length) {
    els.leadList.innerHTML = "";
    els.leadListEmpty.hidden = false;
    return;
  }

  els.leadListEmpty.hidden = true;

  els.leadList.innerHTML = state.filteredLeads
    .map((lead) => {
      const status = leadStatus(lead);
      const activeClass = lead.id === state.activeLeadId ? " lead-item-active" : "";
      return `
        <li class="record-row">
          <button type="button" class="lead-item${activeClass}" data-lead-id="${escapeHtml(lead.id)}">
            <span class="lead-item-top">
              <span class="lead-item-name">${escapeHtml(lead.name || "Unnamed lead")}</span>
              <span class="pill pill-status pill-${escapeHtml(status)}">${escapeHtml(status)}</span>
            </span>
            <span class="lead-item-mid">${escapeHtml(serviceLabel(lead))}, ${escapeHtml(vehicleLabel(lead))}</span>
            <span class="lead-item-bottom">
              <span>${escapeHtml(priceLabel(lead))}</span>
              <span>${escapeHtml(formatDateTime(leadCreatedDate(lead)))}</span>
            </span>
          </button>
          ${quickContactHtml(lead.name || "lead", smsHrefForLead(lead), callHrefForLead(lead))}
        </li>
      `;
    })
    .join("");

  els.leadList.querySelectorAll(".lead-item").forEach((button) => {
    button.addEventListener("click", () => {
      const id = button.getAttribute("data-lead-id");
      if (id) selectLead(id);
    });
  });
}

function detailRowsHtml(rows) {
  return rows
    .map(
      (row) => `
      <div class="row">
        <div class="k">${escapeHtml(row.label)}</div>
        <div class="v">${escapeHtml(row.value)}</div>
      </div>
    `
    )
    .join("");
}

function showLeadDetails(lead) {
  state.activeLeadId = lead?.id || null;

  if (!lead) {
    if (els.leadDetailPlaceholder) els.leadDetailPlaceholder.hidden = false;
    if (els.leadDetailCard) els.leadDetailCard.hidden = true;
    if (els.leadList) {
      els.leadList.querySelectorAll(".lead-item-active").forEach((node) => {
        node.classList.remove("lead-item-active");
      });
    }
    updateLeadClientActions(null);
    return;
  }

  if (els.leadDetailPlaceholder) els.leadDetailPlaceholder.hidden = true;
  if (els.leadDetailCard) els.leadDetailCard.hidden = false;

  if (els.detailHeaderName) {
    els.detailHeaderName.textContent = lead.name || "Unnamed lead";
  }
  if (els.detailHeaderCreated) {
    els.detailHeaderCreated.textContent = `Created ${formatDateTime(leadCreatedDate(lead))}`;
  }
  if (els.detailPricePill) {
    els.detailPricePill.textContent = priceLabel(lead);
  }

  if (els.detailBody) {
    const addonText = Array.isArray(lead.addons) && lead.addons.length ? lead.addons.map((addon) => addonLabels[addon] || addon).join(", ") : "None";
    els.detailBody.innerHTML = detailRowsHtml([
      { label: "Service", value: serviceLabel(lead) },
      { label: "Vehicle", value: vehicleLabel(lead) },
      { label: "Quote", value: priceLabel(lead) },
      { label: "Phone", value: formatPhone(lead.phone_normalized || lead.phone || "N/A") },
      ...(lead.service === "ceramic" ? [
        { label: "Coating package", value: { single_step: "Single-step correction + coating", two_step: "Two-step correction + coating", recommend: "Help me choose" }[lead.coating_package] || "N/A" },
        { label: "Paint condition", value: { new: "New / like new", light_swirls: "Light swirls", heavy_swirls: "Visible swirls / dull paint", unsure: "Not sure" }[lead.paint_condition] || "N/A" },
        { label: "Vehicle details", value: lead.vehicle_details || "Not provided" },
      ] : []),
      { label: "Add-ons", value: addonText },
      { label: "ZIP", value: lead.zip || "N/A" },
      { label: "Customer notes", value: lead.notes || "None" },
      { label: "Client record", value: lead.client_id ? "Linked" : "Not linked" },
    ]);
  }

  if (els.detailUtm) {
    els.detailUtm.textContent = JSON.stringify(lead.utm || {}, null, 2);
  }
  if (els.detailMeta) {
    els.detailMeta.innerHTML = detailRowsHtml([
      { label: "Submitted", value: formatDateTime(leadCreatedDate(lead)) },
      { label: "Lead ID", value: lead.id || "N/A" },
      { label: "Referrer", value: lead.referrer || "N/A" },
      { label: "User Agent", value: lead.user_agent || "N/A" },
      { label: "IP", value: lead.ip || "N/A" },
      { label: "Internal Note", value: lead.admin_note || "None" },
    ]);
  }

  const smsHref = smsHrefForLead(lead);
  const callHref = callHrefForLead(lead);
  if (els.detailSmsBtn) {
    els.detailSmsBtn.href = smsHref;
    els.detailSmsBtn.setAttribute("aria-disabled", smsHref === "#" ? "true" : "false");
  }
  if (els.detailCallBtn) {
    els.detailCallBtn.href = callHref;
    els.detailCallBtn.setAttribute("aria-disabled", callHref === "#" ? "true" : "false");
  }

  if (els.detailStatusInput) {
    els.detailStatusInput.value = leadStatus(lead);
  }
  if (els.detailAdminNoteInput) {
    els.detailAdminNoteInput.value = lead.admin_note || "";
  }

  updateLeadClientActions(lead);

  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.set("id", lead.id);
  history.replaceState(null, "", nextUrl.toString());
}

function selectLead(leadId) {
  const lead = state.leads.find((item) => item.id === leadId);
  if (!lead) {
    showLeadDetails(null);
    return;
  }
  showLeadDetails(lead);
  renderLeadList();
}

async function checkAdmin(uid) {
  if (isHostingEmulator) {
    return true;
  }
  const snap = await getDoc(doc(db, "adminUsers", uid));
  return snap.exists();
}

async function ensureLeadPresent(leadId) {
  if (!leadId) return;
  const exists = state.leads.some((lead) => lead.id === leadId);
  if (exists) return;

  const snap = await getDoc(doc(db, "leads", leadId));
  if (!snap.exists()) return;
  state.leads.unshift({ id: snap.id, ...snap.data() });
}

async function loadLeads() {
  if (state.loadingLeads) return;
  state.loadingLeads = true;
  setControlsDisabled(true);
  setStatus("Loading leads and quote sessions...");

  try {
    const preferredLeadId = state.activeLeadId || state.preferredLeadId;
    const leadsQuery = query(collection(db, "leads"), orderBy("ts", "desc"), limit(300));
    const quoteSessionsQuery = query(
      collection(db, "quotePageSessions"),
      where("last_seen_at", ">=", Timestamp.fromMillis(QUOTE_FUNNEL_BASELINE_MS)),
      orderBy("last_seen_at", "desc"),
      limit(2000)
    );
    const [leadsResult, quoteSessionsResult] = await Promise.allSettled([
      getDocs(leadsQuery),
      getDocs(quoteSessionsQuery),
    ]);

    if (leadsResult.status !== "fulfilled") {
      throw leadsResult.reason;
    }

    state.leads = leadsResult.value.docs.map((docSnap) => ({ id: docSnap.id, ...docSnap.data() }));

    if (quoteSessionsResult.status === "fulfilled") {
      state.quoteSessions = quoteSessionsResult.value.docs.map((docSnap) => ({ id: docSnap.id, ...docSnap.data() }));
    } else {
      state.quoteSessions = [];
      console.error("Failed to load quote sessions", quoteSessionsResult.reason);
    }

    if (preferredLeadId) {
      await ensureLeadPresent(preferredLeadId);
    }

    applyFilters();

    if (preferredLeadId) {
      selectLead(preferredLeadId);
    } else if (!state.activeLeadId && state.filteredLeads.length) {
      selectLead(state.filteredLeads[0].id);
    } else if (state.activeLeadId) {
      selectLead(state.activeLeadId);
    }
    state.preferredLeadId = null;

    if (quoteSessionsResult.status === "fulfilled") {
      setStatus(`Loaded ${state.leads.length} leads and ${state.quoteSessions.length} quote sessions.`);
    } else {
      setStatus(`Loaded ${state.leads.length} leads. Quote funnel data unavailable.`, "error");
    }
  } catch (error) {
    console.error("Failed to load leads", error);
    setStatus("Could not load leads. Check Firestore rules/indexes.", "error");
  } finally {
    state.loadingLeads = false;
    setControlsDisabled(false);
  }
}

async function saveLeadEdits() {
  if (!state.user || !state.isAdmin || !state.activeLeadId || state.savingLead || state.deletingLead) return;
  const lead = state.leads.find((item) => item.id === state.activeLeadId);
  if (!lead) return;

  const nextStatus = String(els.detailStatusInput?.value || "new").toLowerCase();
  const adminNote = (els.detailAdminNoteInput?.value || "").trim().slice(0, 2000);

  state.savingLead = true;
  setControlsDisabled(true);
  setStatus("Saving lead updates...");

  try {
    await updateDoc(doc(db, "leads", state.activeLeadId), {
      status: nextStatus,
      admin_note: adminNote || null,
      admin_updated_by: state.user.uid,
      admin_updated_at: serverTimestamp(),
    });

    const idx = state.leads.findIndex((item) => item.id === state.activeLeadId);
    if (idx >= 0) {
      state.leads[idx] = {
        ...state.leads[idx],
        status: nextStatus,
        admin_note: adminNote || null,
        admin_updated_by: state.user.uid,
      };
    }
    applyFilters();
    selectLead(state.activeLeadId);
    setStatus("Lead updated.");
  } catch (error) {
    console.error("Failed to save lead updates", error);
    setStatus("Could not save lead updates.", "error");
  } finally {
    state.savingLead = false;
    setControlsDisabled(false);
  }
}

function clearLeadIdQueryParam() {
  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.delete("id");
  history.replaceState(null, "", nextUrl.toString());
}

async function deleteActiveLead() {
  if (!state.user || !state.isAdmin || !state.activeLeadId || state.deletingLead || state.savingLead) return;

  const leadId = state.activeLeadId;
  const lead = state.leads.find((item) => item.id === leadId);
  if (!lead) return;

  const confirmed = window.confirm(
    `Delete lead "${lead.name || lead.id}"? This cannot be undone.`
  );
  if (!confirmed) return;

  const currentFilteredIds = state.filteredLeads.map((item) => item.id);
  const currentIndex = currentFilteredIds.indexOf(leadId);

  state.deletingLead = true;
  setControlsDisabled(true);
  setStatus("Deleting lead...");

  try {
    await deleteDoc(doc(db, "leads", leadId));

    state.leads = state.leads.filter((item) => item.id !== leadId);
    state.activeLeadId = null;
    applyFilters();

    const nextLeadId =
      state.filteredLeads[currentIndex]?.id ||
      state.filteredLeads[currentIndex - 1]?.id ||
      null;

    if (nextLeadId) {
      selectLead(nextLeadId);
    } else {
      showLeadDetails(null);
      clearLeadIdQueryParam();
    }

    setStatus("Lead deleted.");
  } catch (error) {
    console.error("Failed to delete lead", error);
    setStatus("Could not delete lead.", "error");
  } finally {
    state.deletingLead = false;
    setControlsDisabled(false);
  }
}

async function copyCurrentLeadLink() {
  if (!state.activeLeadId) return;
  const url = new URL(window.location.href);
  url.searchParams.set("id", state.activeLeadId);
  try {
    await navigator.clipboard.writeText(url.toString());
    setStatus("Lead link copied to clipboard.");
  } catch {
    setStatus("Could not copy link.", "error");
  }
}

function openClientManagerForActiveLead() {
  if (!state.activeLeadId) return;
  const lead = state.leads.find((item) => item.id === state.activeLeadId);
  if (!lead) return;

  if (!canLeadBecomeClient(lead)) {
    setStatus("Lead needs both a name and valid US phone before creating a client.", "error");
    return;
  }

  const nextPath = leadClientManagerPath(lead);
  window.location.href = nextPath;
}

function bindEvents() {
  if (els.signInBtn) {
    els.signInBtn.addEventListener("click", async () => {
      if (isHostingEmulator && isLoopbackIpHost) {
        const normalizedUrl = new URL(window.location.href);
        normalizedUrl.hostname = "localhost";
        window.location.replace(normalizedUrl.toString());
        return;
      }

      try {
        setStatus("Signing in...");
        await signInWithPopup(auth, new GoogleAuthProvider());
      } catch (error) {
        console.error("Sign in failed", error);
        if (error?.code === "auth/unauthorized-domain") {
          setStatus("Use http://localhost:5010/admin/ for local sign-in (not 127.0.0.1).", "error");
          return;
        }
        setStatus("Sign in failed. Check Google Auth settings.", "error");
      }
    });
  }

  if (els.signOutBtn) {
    els.signOutBtn.addEventListener("click", async () => {
      await signOut(auth);
    });
  }

  if (els.unauthorizedSignOutBtn) {
    els.unauthorizedSignOutBtn.addEventListener("click", async () => {
      await signOut(auth);
    });
  }

  if (els.refreshBtn) {
    els.refreshBtn.addEventListener("click", loadLeads);
  }

  const filterControls = [
    els.searchInput,
    els.statusFilter,
    els.serviceFilter,
    els.rangeFilter,
    els.sortFilter,
  ];
  filterControls.forEach((control) => {
    if (!control) return;
    const eventName = control === els.searchInput ? "input" : "change";
    control.addEventListener(eventName, applyFilters);
  });

  if (els.clearFiltersBtn) {
    els.clearFiltersBtn.addEventListener("click", () => {
      if (els.searchInput) els.searchInput.value = "";
      if (els.statusFilter) els.statusFilter.value = "all";
      if (els.serviceFilter) els.serviceFilter.value = "all";
      if (els.rangeFilter) els.rangeFilter.value = "all";
      if (els.sortFilter) els.sortFilter.value = "newest";
      applyFilters();
    });
  }

  if (els.saveLeadBtn) {
    els.saveLeadBtn.addEventListener("click", saveLeadEdits);
  }

  if (els.deleteLeadBtn) {
    els.deleteLeadBtn.addEventListener("click", deleteActiveLead);
  }

  if (els.detailCopyLinkBtn) {
    els.detailCopyLinkBtn.addEventListener("click", copyCurrentLeadLink);
  }

  if (els.detailAddClientBtn) {
    els.detailAddClientBtn.addEventListener("click", openClientManagerForActiveLead);
  }

  if (els.detailStatusInput) {
    els.detailStatusInput.addEventListener("change", () => {
      if (!state.activeLeadId) return;
      const lead = state.leads.find((item) => item.id === state.activeLeadId);
      if (lead) updateLeadClientActions(lead);
    });
  }

}

async function handleAuth(user) {
  state.user = user;

  if (!user) {
    state.isAdmin = false;
    if (els.authHint) {
      els.authHint.textContent = "You must be listed in adminUsers/<uid> to access admin tools.";
    }
    if (els.userEmail) els.userEmail.textContent = "-";
    if (els.userUid) els.userUid.textContent = "-";
    showView("auth");
    setStatus("Sign in to access admin dashboard.");
    return;
  }

  if (els.userEmail) els.userEmail.textContent = user.email || "(no email)";
  if (els.userUid) els.userUid.textContent = user.uid;
  if (els.authHint) {
    els.authHint.textContent = `Signed in as ${user.email || user.uid}`;
  }

  try {
    setStatus("Checking admin access...");
    state.isAdmin = await checkAdmin(user.uid);
    if (!state.isAdmin) {
      showView("unauthorized");
      setStatus("You are signed in but not listed in adminUsers.", "error");
      return;
    }

    showView("admin");
    await loadLeads();
    if (isHostingEmulator) {
      setStatus("Admin dashboard ready (local emulator admin bypass enabled).");
      return;
    }
    setStatus("Admin dashboard ready.");
  } catch (error) {
    console.error("Admin check failed", error);
    showView("unauthorized");
    setStatus("Could not verify admin access.", "error");
  }
}

bindEvents();
onAuthStateChanged(auth, (user) => {
  handleAuth(user).catch((error) => {
    console.error("Unexpected auth handler error", error);
    setStatus("Unexpected authentication error.", "error");
  });
});
