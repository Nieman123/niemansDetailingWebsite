"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.emptyBookingSettings = exports.isFullDetail = exports.bookingVehicles = void 0;
exports.bookingPrices = bookingPrices;
exports.bundledPrices = bundledPrices;
exports.bookingVehicle = bookingVehicle;
exports.parseBookingSettings = parseBookingSettings;
exports.easternDate = easternDate;
exports.eastDateTime = eastDateTime;
exports.businessHours = businessHours;
exports.bookingSlots = bookingSlots;
exports.applyServiceChange = applyServiceChange;
const DAY = 86400000;
const MINUTE = 60000;
const zone = "America/New_York";
const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
exports.bookingVehicles = ["sedan", "suv_truck", "van_3row"];
// Quotes already use these rates. Recognize the original Full Detail booking price until it is edited.
function bookingPrices(service) {
    if (service.vehiclePrices)
        return service.vehiclePrices;
    const sedan = service.cents;
    if (service.id === "full" && sedan === 30000)
        return { sedan, suv_truck: 35000, van_3row: 40000 };
    return { sedan, suv_truck: sedan, van_3row: sedan };
}
const isFullDetail = (name) => /\b(full detail|the works)\b/i.test(name);
exports.isFullDetail = isFullDetail;
// What a service costs on a vehicle that also has these other services. public/scripts/bundle-price.mjs shows the same prices.
function bundledPrices(service, others) {
    const cents = service.fullDetailCents;
    if (cents === undefined || (0, exports.isFullDetail)(service.name) || !others.some(other => (0, exports.isFullDetail)(other.name)))
        return bookingPrices(service);
    return { sedan: cents, suv_truck: cents, van_3row: cents };
}
function bookingVehicle(value) {
    return exports.bookingVehicles.find(vehicle => vehicle === value);
}
exports.emptyBookingSettings = {
    enabled: false, days: [], open: "09:00", close: "17:00", minimumHours: 24, horizonDays: 45,
    bufferMinutes: 30, blockedDates: [], postalCodes: [], services: [], revision: "",
};
function integer(input, min, max) {
    return typeof input === "number" && Number.isInteger(input) && input >= min && input <= max;
}
function stringList(input, pattern, max) {
    return Array.isArray(input) && input.length <= max && input.every(item => typeof item === "string" && pattern.test(item));
}
function parseBookingSettings(input) {
    const { enabled, days, open, close, hours, minimumHours, horizonDays, bufferMinutes, blockedDates, postalCodes, services } = input;
    const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
    let dayHours;
    if (hours !== undefined) {
        if (!hours || typeof hours !== "object" || Array.isArray(hours))
            return null;
        dayHours = {};
        for (const [day, value] of Object.entries(hours)) {
            const row = value;
            if (!/^[0-6]$/.test(day) || !row || typeof row.open !== "string" || typeof row.close !== "string" ||
                !clock.test(row.open) || !clock.test(row.close) || row.open >= row.close)
                return null;
            dayHours[day] = { open: row.open, close: row.close };
        }
    }
    if (typeof enabled !== "boolean" || !Array.isArray(days) || days.length > 7 || !days.every(value => integer(value, 0, 6)) ||
        typeof open !== "string" || typeof close !== "string" || !clock.test(open) || !clock.test(close) || open >= close ||
        !integer(minimumHours, 1, 168) || !integer(horizonDays, 1, 90) || !integer(bufferMinutes, 0, 120) ||
        !stringList(blockedDates, /^\d{4}-\d{2}-\d{2}$/, 150) || !stringList(postalCodes, /^\d{5}$/, 150) ||
        !Array.isArray(services) || services.length > 25 || (enabled && (!days.length || !services.length || !postalCodes.length)))
        return null;
    const ids = new Set();
    const catalog = [];
    for (const row of services) {
        if (!row || typeof row.id !== "string" || !/^[a-z][a-z0-9_-]{0,30}$/.test(row.id) || ids.has(row.id) ||
            typeof row.name !== "string" || !row.name.trim() || row.name.length > 100 || !integer(row.duration, 30, 720) || !integer(row.cents, 5000, 10000000))
            return null;
        ids.add(row.id);
        let vehiclePrices;
        if (row.vehiclePrices !== undefined) {
            const prices = row.vehiclePrices;
            if (!prices || typeof prices !== "object" || Array.isArray(prices) ||
                !exports.bookingVehicles.every(vehicle => integer(prices[vehicle], 5000, 10000000)))
                return null;
            vehiclePrices = { sedan: prices.sedan, suv_truck: prices.suv_truck, van_3row: prices.van_3row };
        }
        if (row.featured !== undefined && typeof row.featured !== "boolean")
            return null;
        if (row.description !== undefined && (typeof row.description !== "string" || row.description.length > 140))
            return null;
        if (row.fullDetailCents !== undefined && !integer(row.fullDetailCents, 100, 10000000))
            return null;
        const description = typeof row.description === "string" ? row.description.trim() : "";
        catalog.push({ id: row.id, name: row.name.trim(), duration: row.duration, cents: vehiclePrices?.sedan ?? row.cents,
            ...(vehiclePrices ? { vehiclePrices } : {}), ...(row.featured ? { featured: true } : {}), ...(description ? { description } : {}),
            ...(row.fullDetailCents !== undefined ? { fullDetailCents: row.fullDetailCents } : {}) });
    }
    return { enabled, days, open, close, ...(dayHours ? { hours: dayHours } : {}), minimumHours, horizonDays, bufferMinutes, blockedDates, postalCodes, services: catalog };
}
function easternDate(timestamp) {
    const date = easternParts(timestamp);
    return `${date.year}-${date.month}-${date.day}`;
}
function easternParts(timestamp) {
    return Object.fromEntries(formatter.formatToParts(timestamp).map(part => [part.type, part.value]));
}
function eastDateTime(day, time) {
    const wall = Date.parse(`${day}T${time}:00Z`);
    if (!Number.isFinite(wall))
        return null;
    const valid = [4, 5].map(offset => wall + offset * 60 * MINUTE).filter(value => {
        const part = easternParts(value);
        return `${part.year}-${part.month}-${part.day}T${part.hour}:${part.minute}` === `${day}T${time}`;
    });
    return valid.length === 1 ? valid[0] : null;
}
// The bookable window for one Eastern date, ignoring notice and horizon: null when the day is closed or blocked.
function businessHours(settings, date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || settings.blockedDates.includes(date))
        return null;
    const day = Date.parse(`${date}T12:00:00Z`);
    if (!Number.isFinite(day) || !settings.days.includes(new Date(day).getUTCDay()))
        return null;
    const hours = settings.hours?.[String(new Date(day).getUTCDay())] ?? { open: settings.open, close: settings.close };
    const start = eastDateTime(date, hours.open);
    const end = eastDateTime(date, hours.close);
    return start === null || end === null ? null : { start, end };
}
function bookingSlots(settings, date, service, now) {
    if (!settings.enabled || date < easternDate(now) || date > easternDate(now + settings.horizonDays * DAY))
        return [];
    const window = businessHours(settings, date);
    if (!window)
        return [];
    const { start, end } = window;
    const result = [];
    for (let candidate = start; candidate + service.duration * MINUTE <= end; candidate += 30 * MINUTE) {
        if (candidate >= now + settings.minimumHours * 60 * MINUTE)
            result.push(candidate);
    }
    return result;
}
const serviceKey = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
function applyServiceChange(settings, change) {
    const services = settings.services ?? [];
    const next = services.map(service => ({ ...service }));
    let id;
    if (change.serviceId) {
        const index = next.findIndex(service => service.id === change.serviceId);
        if (index === -1)
            return { ok: false, code: "service_not_found" };
        id = change.serviceId;
        const row = { ...next[index] };
        if (change.name !== undefined)
            row.name = change.name;
        if (change.description !== undefined) {
            if (change.description.trim())
                row.description = change.description;
            else
                delete row.description;
        }
        if (change.duration !== undefined)
            row.duration = change.duration;
        if (change.vehiclePrices) {
            row.vehiclePrices = change.vehiclePrices;
            row.cents = change.vehiclePrices.sedan;
        }
        if (change.fullDetailCents === null)
            delete row.fullDetailCents;
        else if (change.fullDetailCents !== undefined)
            row.fullDetailCents = change.fullDetailCents;
        if (change.featured !== undefined)
            row.featured = change.featured;
        next[index] = row;
    }
    else {
        if (!change.name || !change.duration || !change.vehiclePrices)
            return { ok: false, code: "service_incomplete" };
        if (next.length >= 25)
            return { ok: false, code: "too_many_services" };
        if (change.newId !== undefined) {
            // A chosen id, like the admin app's standard list uses (engine_bay), so "add standard services" won't add it twice.
            if (!/^[a-z][a-z0-9_-]{0,30}$/.test(change.newId))
                return { ok: false, code: "invalid_service" };
            if (next.some(service => service.id === change.newId))
                return { ok: false, code: "service_exists" };
            id = change.newId;
        }
        else {
            const base = serviceKey(change.name).replace(/ /g, "_").slice(0, 28).replace(/^[^a-z]+/, "") || "service";
            id = base;
            for (let n = 2; next.some(service => service.id === id); n++)
                id = `${base}_${n}`;
        }
        next.push({
            id, name: change.name, duration: change.duration, cents: change.vehiclePrices.sedan, vehiclePrices: change.vehiclePrices,
            ...(change.description?.trim() ? { description: change.description } : {}),
            ...(typeof change.fullDetailCents === "number" ? { fullDetailCents: change.fullDetailCents } : {}),
            ...(change.featured ? { featured: true } : {}),
        });
    }
    const after = next.find(service => service.id === id);
    if (next.some(service => service.id !== id && serviceKey(service.name) === serviceKey(after.name)))
        return { ok: false, code: "service_exists" };
    const parsed = parseBookingSettings({ ...settings, services: next });
    if (!parsed)
        return { ok: false, code: "invalid_service" };
    return { ok: true, services: parsed.services, before: services.find(service => service.id === id) ?? null, after: parsed.services.find(service => service.id === id) };
}
