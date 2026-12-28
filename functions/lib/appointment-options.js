"use strict";
// "Customize your detail": finishing choices the customer makes from their appointment link.
// Exterior work offers tire shine (a free choice) and paint protection (Ceramic Spray included, or a
// Premium Sealant upgrade). A full detail includes an engine bay wash and offers the Engine Bay Detail
// upgrade. Interior work offers an Overnight Odor Refresh add-on.
// Upgrade prices are frozen on the appointment when chosen, so a later price change never shifts
// what an earlier booking owes.
Object.defineProperty(exports, "__esModule", { value: true });
exports.optionsCents = exports.sameOptions = exports.OptionsError = exports.defaultChoice = exports.optionGroups = void 0;
exports.withoutBookedEngine = withoutBookedEngine;
exports.optionAreas = optionAreas;
exports.availableGroups = availableGroups;
exports.parseOptions = parseOptions;
exports.optionInvoiceLines = optionInvoiceLines;
exports.optionsSummary = optionsSummary;
exports.optionsView = optionsView;
const appointment_booking_1 = require("./appointment-booking");
exports.optionGroups = {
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
exports.defaultChoice = { tireShine: "gloss", protection: "ceramic", engine: "wash", odor: "none" };
class OptionsError extends Error {
    constructor(code) {
        super(code);
        this.code = code;
    }
}
exports.OptionsError = OptionsError;
// Exterior options fit any booking with exterior work, except ceramic coating jobs, which already leave
// the paint better protected than a spray or sealant, and engine bay work, which leaves the paint alone. Interior options fit any booking with interior work.
const interiorOnly = (name) => /interior/i.test(name) && !/exterior|full|complete|works/i.test(name);
const noFinish = (name) => /coating|engine/i.test(name);
const hasInterior = (name) => /interior|full|complete|works/i.test(name);
// Older bookings have no items, only a service name, which may list several joined with " + ".
const bookedItems = (appointment) => appointment.items?.length ? appointment.items : appointment.service.split(" + ").map(name => ({ name }));
// Vehicles getting a full detail, which includes the engine bay wash, without an engine bay detail booked too.
// public/scripts/bundle-price.mjs applies the same rule when the owner edits services.
function engineVehicles(appointment) {
    const items = bookedItems(appointment);
    const byVehicle = new Map();
    for (const item of items)
        byVehicle.set(item.vehicleIndex ?? 0, [...(byVehicle.get(item.vehicleIndex ?? 0) ?? []), item]);
    return {
        open: [...byVehicle.values()].filter(row => row.some(item => (0, appointment_booking_1.isFullDetail)(item.name)) && !row.some(item => /engine/i.test(item.name))),
        booked: items.some(item => /engine/i.test(item.name)),
    };
}
// The upgrade covers one engine bay, so it's offered when it's clear which vehicle it's for. One the customer
// already picked stays until an engine bay detail is booked as its own service.
function offersEngine(appointment) {
    const { open, booked } = engineVehicles(appointment);
    return appointment.detailOptions?.cents?.engine ? open.length > 0 || !booked : open.length === 1;
}
// After the services change: drop an engine bay upgrade that is now booked as a service, so it's charged once.
function withoutBookedEngine(appointment) {
    const options = appointment.detailOptions;
    if (!options?.cents?.engine || offersEngine(appointment))
        return null;
    const { engine: _pick, cents: { engine: _cents, ...cents }, ...rest } = options;
    return { ...rest, cents };
}
function optionAreas(appointment) {
    const names = bookedItems(appointment).map(item => item.name);
    const coating = names.some(name => /coating/i.test(name));
    return {
        exterior: !coating && names.some(name => !noFinish(name) && !interiorOnly(name)),
        engine: offersEngine(appointment),
        interior: names.some(hasInterior),
    };
}
function availableGroups(appointment) {
    const areas = optionAreas(appointment);
    return Object.keys(exports.optionGroups).filter(group => areas[exports.optionGroups[group].area]);
}
// Every offered group needs a valid pick.
function parseOptions(input, groups) {
    const value = (input && typeof input === "object" ? input : {});
    const picked = { cents: {} };
    for (const group of groups) {
        const id = value[group];
        const choice = typeof id === "string" && Object.prototype.hasOwnProperty.call(exports.optionGroups[group].choices, id) ? exports.optionGroups[group].choices[id] : undefined;
        if (!choice)
            throw new OptionsError("invalid_options");
        picked[group] = id;
        if (choice.cents)
            picked.cents[group] = choice.cents;
    }
    return picked;
}
// Bookings saved before a group existed count as having its included choice.
const sameOptions = (previous, picked) => Object.keys(exports.optionGroups).every(group => (previous[group] ?? (picked[group] && exports.defaultChoice[group])) === picked[group]);
exports.sameOptions = sameOptions;
// What the options add to the estimate: nothing until the customer picks an upgrade.
const optionsCents = (options) => Object.values(options?.cents ?? {}).reduce((total, cents) => total + (cents ?? 0), 0);
exports.optionsCents = optionsCents;
const choiceOf = (group, options) => options[group] ? exports.optionGroups[group].choices[options[group]] : undefined;
const money = (cents) => "$" + (cents / 100).toFixed(2).replace(/\.00$/, "");
// Each paid upgrade as its own invoice line, so the customer sees exactly what they're paying for.
function optionInvoiceLines(appointment) {
    const options = appointment.detailOptions;
    if (!options)
        return [];
    return Object.keys(exports.optionGroups).flatMap(group => {
        const cents = options.cents?.[group];
        const choice = choiceOf(group, options);
        if (!cents || !choice)
            return [];
        return [{ description: group === "protection" ? `${choice.name} upgrade (${choice.note.replace(/ of protection$/, "")})` : choice.name, cents }];
    });
}
// One readable line for the calendar and alerts: "High Gloss tires · Premium Sealant (+$75) · Overnight Odor Refresh (+$40)".
function optionsSummary(options) {
    if (!options)
        return "";
    return Object.keys(exports.optionGroups).flatMap(group => {
        const choice = choiceOf(group, options);
        if (!choice || ((group === "odor" || group === "engine") && !options.cents?.[group]))
            return [];
        const cents = options.cents?.[group];
        return [`${choice.name}${group === "tireShine" ? " tires" : ""}${cents ? ` (+${money(cents)})` : ""}`];
    }).join(" · ");
}
// What the customer page and admin need to draw the picker and the picks.
function optionsView(appointment, now = Date.now()) {
    const groups = availableGroups(appointment);
    const options = appointment.detailOptions;
    // With more than one vehicle, say whose engine bay it is.
    const several = new Set(appointment.items?.map(item => item.vehicleIndex)).size > 1;
    const engineFor = several ? engineVehicles(appointment).open[0]?.[0]?.vehicle : "";
    return {
        detailOptions: options
            ? { ...Object.fromEntries(Object.keys(exports.optionGroups).filter(group => options[group]).map(group => [group, options[group]])),
                cents: options.cents ?? {}, totalCents: (0, exports.optionsCents)(options), savedAt: options.savedAt }
            : null,
        optionsAvailable: groups.length > 0,
        optionsEditable: groups.length > 0 && ["awaiting_deposit", "pending_approval", "confirmed"].includes(appointment.status) && appointment.start > now,
        optionGroups: groups.map(group => ({
            id: group, label: exports.optionGroups[group].label, detail: group === "engine" && engineFor ? `For your ${engineFor}.` : exports.optionGroups[group].detail ?? "", defaultChoice: exports.defaultChoice[group],
            choices: Object.entries(exports.optionGroups[group].choices).map(([id, choice]) => ({ id, ...choice })),
        })),
    };
}
