import { shortMoney, durationLabel } from "./appointment-utils.mjs?v=20261221";

// Renders a service catalog as radio cards (featured) and chips (everything else),
// and keeps a native <select> in sync so existing form code keeps reading select.value.
export function servicePicker(container, select, services, { valueFor = service => service.id, vehicle = () => "", none } = {}) {
  const group = `service-${Math.random().toString(36).slice(2, 8)}`;
  const featured = services.filter(service => service.featured);
  const lead = featured.length ? featured : services.slice(0, 1);
  const rest = services.filter(service => !lead.includes(service));
  container.replaceChildren();
  container.classList.add("service-picker");
  select.hidden = true;
  select.tabIndex = -1;

  function priceText(service) {
    const prices = service.vehiclePrices ?? { sedan: service.cents };
    const chosen = vehicle();
    if (chosen && prices[chosen] != null) return shortMoney(prices[chosen]);
    const values = Object.values(prices);
    const min = Math.min(...values), max = Math.max(...values);
    return min === max ? shortMoney(min) : "From " + shortMoney(min);
  }

  function option(service, size) {
    const label = document.createElement("label");
    label.className = "service-choice service-choice--" + size;
    const input = Object.assign(document.createElement("input"), { type: "radio", name: group, value: service ? valueFor(service) : "" });
    input.className = "sr-only";
    const name = Object.assign(document.createElement("span"), { className: "service-choice__name", textContent: service ? service.name : none });
    label.append(input, name);
    if (service && size === "lead") {
      if (service.description) label.append(Object.assign(document.createElement("span"), { className: "service-choice__desc", textContent: service.description }));
      label.append(Object.assign(document.createElement("span"), { className: "service-choice__meta", textContent: durationLabel(service.duration) }));
    }
    if (service) {
      const price = Object.assign(document.createElement("span"), { className: "service-choice__price", textContent: priceText(service) });
      price.dataset.serviceValue = valueFor(service);
      label.append(price);
    }
    input.addEventListener("change", () => {
      select.value = input.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      const drawer = input.closest("details");
      if (drawer) drawer.open = true;
    });
    return label;
  }

  const leadGroup = Object.assign(document.createElement("div"), { className: "service-picker__lead" });
  leadGroup.append(...lead.map(service => option(service, "lead")));
  container.append(leadGroup);
  // Niche services sit in a collapsed drawer so the featured package leads; it opens on its own
  // whenever one of them is the current choice.
  let drawer = null;
  if (rest.length || none) {
    const more = Object.assign(document.createElement("div"), { className: "service-picker__more" });
    more.append(...rest.map(service => option(service, "chip")));
    if (none) more.append(option(null, "chip"));
    drawer = Object.assign(document.createElement("details"), { className: "service-picker__drawer" });
    const summary = Object.assign(document.createElement("summary"), { className: "service-picker__label" });
    // Safari ignores flex on <summary>, so the layout lives on an inner row.
    const row = Object.assign(document.createElement("span"), { className: "service-picker__summary" });
    row.append(Object.assign(document.createElement("span"), { textContent: lead.length ? "Other services" : "Services" }));
    summary.append(row);
    drawer.append(summary, more);
    container.append(drawer);
  }

  const sync = () => {
    for (const input of container.querySelectorAll("input")) input.checked = input.value === select.value;
    if (drawer && drawer.querySelector(".service-picker__more input:checked")) drawer.open = true;
  };
  sync();
  return {
    sync,
    refreshPrices() {
      for (const service of services) {
        const node = container.querySelector(`[data-service-value="${CSS.escape(valueFor(service))}"]`);
        if (node) node.textContent = priceText(service);
      }
    },
  };
}

// Nieman's current bookable services. Durations are starting points to adjust in Settings.
export const standardServices = [
  { id: "full", name: "The Works (Full Detail)", featured: true, description: "Interior and exterior, wheels, engine bay wash, steam cleaning, and TEC582 ceramic spray sealant.", duration: 240, vehiclePrices: { sedan: 30000, suv_truck: 35000, van_3row: 40000 } },
  { id: "quick", name: "Quick Once Over", description: "Lighter one-time detail with an SiO₂ spray sealant.", duration: 150, vehiclePrices: { sedan: 20000, suv_truck: 25000, van_3row: 30000 } },
  { id: "interior_only", name: "Interior Only", description: "Full interior clean without exterior service.", duration: 180, vehiclePrices: { sedan: 20000, suv_truck: 25000, van_3row: 30000 } },
  { id: "headlights", name: "Headlight Restoration", duration: 90, vehiclePrices: { sedan: 12000, suv_truck: 12000, van_3row: 12000 } },
  { id: "trim", name: "Trim Restoration", duration: 120, vehiclePrices: { sedan: 12000, suv_truck: 12000, van_3row: 12000 } },
  { id: "new_car", name: "New Car Decontamination", duration: 180, vehiclePrices: { sedan: 12500, suv_truck: 12500, van_3row: 12500 } },
  { id: "hard_water", name: "Hard Water Spot Removal", duration: 90, vehiclePrices: { sedan: 8000, suv_truck: 8000, van_3row: 8000 } },
  { id: "monthly_mini", name: "Maintenance Wash", description: "Wash, quick vacuum and wipe-down within 60 days of a full detail.", duration: 75, vehiclePrices: { sedan: 10000, suv_truck: 14000, van_3row: 14000 } },
  { id: "maintenance_detail", name: "Maintenance Detail", description: "Monthly detail to bring it back, within 60 days of a full detail.", duration: 150, vehiclePrices: { sedan: 20000, suv_truck: 22500, van_3row: 25000 } },
  { id: "engine_bay", name: "Engine Bay Detail", description: "Degreased, scrubbed, dried and dressed. $50 with a full detail.", duration: 60, fullDetailCents: 5000, vehiclePrices: { sedan: 12000, suv_truck: 12000, van_3row: 12000 } },
];
