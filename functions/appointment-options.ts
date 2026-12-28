// "Customize your detail": finishing choices the customer makes from their appointment link.
// Exterior work offers tire shine (a free choice) and paint protection (Ceramic Spray included, or a
// Premium Sealant upgrade). A full detail includes an engine bay wash and offers the Engine Bay Detail
// upgrade. Interior work offers an Overnight Odor Refresh add-on.
// Upgrade prices are frozen on the appointment when chosen, so a later price change never shifts
// what an earlier booking owes.

import { isFullDetail } from "./appointment-booking";

export type OptionGroup = "tireShine" | "protection" | "engine" | "odor";
type Choice = { name: string; note: string; cents: number };
type GroupInfo = { label: string; area: "exterior" | "engine" | "interior"; detail?: string; choices: Record<string, Choice> };

export const optionGroups: Record<OptionGroup, GroupInfo> = {
  tireShine: { label: "Tire shine", area: "exterior", choices: {
    gloss: { name: "High Gloss", note: "Deep, wet-look shine", cents: 0 },
    matte: { name: "Natural Matte", note: "Clean, satin factory finish", cents: 0 },
  } },
  protection: { label: "Paint protection", area: "exterior", choices: {
    ceramic: { name: "Ceramic Spray", note: "3–4 months of protection", cents: 0 },
    sealant: { name: "Premium Sealant", note: "6+ months of protection", cents: 7500 },
  } },
  // The upgrade costs what the Engine Bay Detail service costs when booked with a full detail.
  engine: { label: "Engine bay", area: "engine", choices: {
    wash: { name: "Engine Bay Wash", note: "Quick degrease and spray down", cents: 0 },
    detail: { name: "Engine Bay Detail", note: "Scrubbed, rinsed, dried and dressed", cents: 5000 },
  } },
  odor: { label: "Odor treatment", area: "interior",
    detail: "Works overnight: we set it up after your detail, and your car stays closed until morning.",
    choices: {
      none: { name: "No thanks", note: "Standard interior freshening", cents: 0 },
      refresh: { name: "Overnight Odor Refresh", note: "Chlorine dioxide treatment that clears stale odors", cents: 4000 },
    } },
};
// The choice used until the customer picks one.
export const defaultChoice: Record<OptionGroup, string> = { tireShine: "gloss", protection: "ceramic", engine: "wash", odor: "none" };

export type DetailOptions = {
  tireShine?: string;
  protection?: string;
  engine?: string;
  odor?: string;
  // What each priced choice adds to the estimate, in cents, frozen when chosen.
  cents: Partial<Record<OptionGroup, number>>;
  savedAt: number;
  savedBy: string;
};

export class OptionsError extends Error {
  constructor(readonly code: string) { super(code); }
}

// Exterior options fit any booking with exterior work, except ceramic coating jobs, which already leave
// the paint better protected than a spray or sealant, and engine bay work, which leaves the paint alone. Interior options fit any booking with interior work.
const interiorOnly = (name: string) => /interior/i.test(name) && !/exterior|full|complete|works/i.test(name);
const noFinish = (name: string) => /coating|engine/i.test(name);
const hasInterior = (name: string) => /interior|full|complete|works/i.test(name);
type Booked = { items?: Array<{ name: string; vehicleIndex?: number; vehicle?: string }>; service: string; detailOptions?: DetailOptions | null };

// Older bookings have no items, only a service name, which may list several joined with " + ".
const bookedItems = (appointment: Booked): NonNullable<Booked["items"]> =>
  appointment.items?.length ? appointment.items : appointment.service.split(" + ").map(name => ({ name }));

// Vehicles getting a full detail, which includes the engine bay wash, without an engine bay detail booked too.
// public/scripts/bundle-price.mjs applies the same rule when the owner edits services.
function engineVehicles(appointment: Booked) {
  const items = bookedItems(appointment);
  const byVehicle = new Map<number, typeof items>();
  for (const item of items) byVehicle.set(item.vehicleIndex ?? 0, [...(byVehicle.get(item.vehicleIndex ?? 0) ?? []), item]);
  return {
    open: [...byVehicle.values()].filter(row => row.some(item => isFullDetail(item.name)) && !row.some(item => /engine/i.test(item.name))),
    booked: items.some(item => /engine/i.test(item.name)),
  };
}
// The upgrade covers one engine bay, so it's offered when it's clear which vehicle it's for. One the customer
// already picked stays until an engine bay detail is booked as its own service.
function offersEngine(appointment: Booked) {
  const { open, booked } = engineVehicles(appointment);
  return appointment.detailOptions?.cents?.engine ? open.length > 0 || !booked : open.length === 1;
}

// After the services change: drop an engine bay upgrade that is now booked as a service, so it's charged once.
export function withoutBookedEngine(appointment: Booked): DetailOptions | null {
  const options = appointment.detailOptions;
  if (!options?.cents?.engine || offersEngine(appointment)) return null;
  const { engine: _pick, cents: { engine: _cents, ...cents }, ...rest } = options;
  return { ...rest, cents };
}

export function optionAreas(appointment: Booked) {
  const names = bookedItems(appointment).map(item => item.name);
  const coating = names.some(name => /coating/i.test(name));
  return {
    exterior: !coating && names.some(name => !noFinish(name) && !interiorOnly(name)),
    engine: offersEngine(appointment),
    interior: names.some(hasInterior),
  };
}
export function availableGroups(appointment: Booked) {
  const areas = optionAreas(appointment);
  return (Object.keys(optionGroups) as OptionGroup[]).filter(group => areas[optionGroups[group].area]);
}

// Every offered group needs a valid pick.
export function parseOptions(input: unknown, groups: OptionGroup[]): Pick<DetailOptions, OptionGroup | "cents"> {
  const value = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const picked: Pick<DetailOptions, OptionGroup | "cents"> = { cents: {} };
  for (const group of groups) {
    const id = value[group];
    const choice = typeof id === "string" && Object.prototype.hasOwnProperty.call(optionGroups[group].choices, id) ? optionGroups[group].choices[id] : undefined;
    if (!choice) throw new OptionsError("invalid_options");
    picked[group] = id as string;
    if (choice.cents) picked.cents[group] = choice.cents;
  }
  return picked;
}

// Bookings saved before a group existed count as having its included choice.
export const sameOptions = (previous: DetailOptions, picked: Pick<DetailOptions, OptionGroup | "cents">) =>
  (Object.keys(optionGroups) as OptionGroup[]).every(group => (previous[group] ?? (picked[group] && defaultChoice[group])) === picked[group]);

// What the options add to the estimate: nothing until the customer picks an upgrade.
export const optionsCents = (options?: Pick<DetailOptions, "cents"> | null) =>
  Object.values(options?.cents ?? {}).reduce((total, cents) => total + (cents ?? 0), 0);

const choiceOf = (group: OptionGroup, options: DetailOptions) => options[group] ? optionGroups[group].choices[options[group]!] : undefined;
const money = (cents: number) => "$" + (cents / 100).toFixed(2).replace(/\.00$/, "");

// Each paid upgrade as its own invoice line, so the customer sees exactly what they're paying for.
export function optionInvoiceLines(appointment: { detailOptions?: DetailOptions | null }) {
  const options = appointment.detailOptions;
  if (!options) return [];
  return (Object.keys(optionGroups) as OptionGroup[]).flatMap(group => {
    const cents = options.cents?.[group];
    const choice = choiceOf(group, options);
    if (!cents || !choice) return [];
    return [{ description: group === "protection" ? `${choice.name} upgrade (${choice.note.replace(/ of protection$/, "")})` : choice.name, cents }];
  });
}

// One readable line for the calendar and alerts: "High Gloss tires · Premium Sealant (+$75) · Overnight Odor Refresh (+$40)".
export function optionsSummary(options?: DetailOptions | null) {
  if (!options) return "";
  return (Object.keys(optionGroups) as OptionGroup[]).flatMap(group => {
    const choice = choiceOf(group, options);
    if (!choice || ((group === "odor" || group === "engine") && !options.cents?.[group])) return [];
    const cents = options.cents?.[group];
    return [`${choice.name}${group === "tireShine" ? " tires" : ""}${cents ? ` (+${money(cents)})` : ""}`];
  }).join(" · ");
}

// What the customer page and admin need to draw the picker and the picks.
export function optionsView(appointment: Booked & { status: string; start: number }, now = Date.now()) {
  const groups = availableGroups(appointment);
  const options = appointment.detailOptions;
  // With more than one vehicle, say whose engine bay it is.
  const several = new Set(appointment.items?.map(item => item.vehicleIndex)).size > 1;
  const engineFor = several ? engineVehicles(appointment).open[0]?.[0]?.vehicle : "";
  return {
    detailOptions: options
      ? { ...Object.fromEntries((Object.keys(optionGroups) as OptionGroup[]).filter(group => options[group]).map(group => [group, options[group]])),
        cents: options.cents ?? {}, totalCents: optionsCents(options), savedAt: options.savedAt }
      : null,
    optionsAvailable: groups.length > 0,
    optionsEditable: groups.length > 0 && ["awaiting_deposit", "pending_approval", "confirmed"].includes(appointment.status) && appointment.start > now,
    optionGroups: groups.map(group => ({
      id: group, label: optionGroups[group].label, detail: group === "engine" && engineFor ? `For your ${engineFor}.` : optionGroups[group].detail ?? "", defaultChoice: defaultChoice[group],
      choices: Object.entries(optionGroups[group].choices).map(([id, choice]) => ({ id, ...choice })),
    })),
  };
}
