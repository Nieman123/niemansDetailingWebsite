"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.RoutingError = exports.defaultExpenseSettings = exports.expenseSettingsRef = exports.jobTripId = exports.tripRef = void 0;
exports.getExpenseSettings = getExpenseSettings;
exports.routeMeters = routeMeters;
exports.refreshJobTrip = refreshJobTrip;
exports.errandMiles = errandMiles;
exports.queueJobDays = queueJobDays;
exports.drainMileageQueue = drainMileageQueue;
exports.monthlyCosts = monthlyCosts;
// Automatic mileage. Each day with finished jobs gets one trip: home base, every job in the order they started,
// then home again. Google's Routes API gives the driving distance. It signs in as the Cloud Functions service
// account, so there's no key to manage; the owner only turns the API on once in Google Cloud.
const app_1 = require("firebase-admin/app");
const firebase_functions_1 = require("firebase-functions");
const appointment_booking_1 = require("./appointment-booking");
const expense_model_1 = require("./expense-model");
const tripRef = (db, id) => db.collection("mileageTrips").doc(id);
exports.tripRef = tripRef;
const jobTripId = (date) => `jobs-${date}`;
exports.jobTripId = jobTripId;
const expenseSettingsRef = (db) => db.collection("expenseSettings").doc("main");
exports.expenseSettingsRef = expenseSettingsRef;
exports.defaultExpenseSettings = { homeAddress: "", autoMileage: true, mileageRates: {} };
async function getExpenseSettings(db) {
    return { ...exports.defaultExpenseSettings, ...(await (0, exports.expenseSettingsRef)(db).get()).data() };
}
class RoutingError extends Error {
    constructor(kind, detail) {
        super(detail);
        this.kind = kind;
    }
}
exports.RoutingError = RoutingError;
// Driving distance in meters through the given addresses, in order.
async function routeMeters(addresses) {
    if (addresses.length < 2)
        return 0;
    const project = process.env.GCLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT ?? "";
    const { access_token } = await (0, app_1.applicationDefault)().getAccessToken();
    const point = (address) => ({ address });
    const response = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
        method: "POST",
        headers: {
            "Content-Type": "application/json", Authorization: `Bearer ${access_token}`,
            "X-Goog-User-Project": project, "X-Goog-FieldMask": "routes.distanceMeters",
        },
        body: JSON.stringify({
            origin: point(addresses[0]), destination: point(addresses[addresses.length - 1]),
            intermediates: addresses.slice(1, -1).map(point), travelMode: "DRIVE", routingPreference: "TRAFFIC_UNAWARE", units: "IMPERIAL",
        }),
        signal: AbortSignal.timeout(15000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
        const message = body.error?.message ?? `HTTP ${response.status}`;
        if (response.status === 403 && /SERVICE_DISABLED|not been used|disabled|PERMISSION_DENIED/i.test(`${body.error?.status} ${message}`))
            throw new RoutingError("routing_off", message);
        throw new RoutingError("failed", message);
    }
    const meters = body.routes?.[0]?.distanceMeters;
    if (typeof meters !== "number")
        throw new RoutingError("failed", "Google couldn't find a driving route between these addresses.");
    return meters;
}
// The finished jobs on an Eastern date, in the order they started. Drop-offs are left out: no driving.
async function jobsOn(db, date) {
    const from = (0, appointment_booking_1.eastDateTime)(date, "00:00");
    const next = new Date(Date.parse(`${date}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
    const rows = await db.collection("appointments").where("start", ">=", from).where("start", "<", (0, appointment_booking_1.eastDateTime)(next, "00:00")).limit(50).get();
    return rows.docs
        .map(doc => ({ id: doc.id, data: doc.data() }))
        .filter(row => row.data.status === "completed" && !row.data.dropOff && typeof row.data.address === "string" && row.data.address.trim())
        .sort((a, b) => (a.data.start ?? 0) - (b.data.start ?? 0))
        .map(row => ({ appointmentId: row.id, name: String(row.data.name ?? "").trim().slice(0, 80) || "Customer", address: row.data.address.trim().slice(0, 300) }));
}
const purposeFor = (stops) => `Customer job${stops.length === 1 ? "" : "s"}: ${stops.map(stop => stop.name.split(" ")[0]).join(", ")}`;
// Rebuilds one day's job trip from that day's finished jobs. A day with no jobs left loses its trip, unless the
// owner typed their own miles for it. Changing the owner's miles is never done here.
async function refreshJobTrip(db, date, settings) {
    const config = settings ?? await getExpenseSettings(db);
    const ref = (0, exports.tripRef)(db, (0, exports.jobTripId)(date));
    const [existing, stops] = await Promise.all([ref.get(), jobsOn(db, date)]);
    const previous = existing.data();
    const now = Date.now();
    if (!stops.length) {
        if (previous && typeof previous.manualMiles !== "number")
            await ref.delete();
        return null;
    }
    const sameStops = previous && previous.status === "ok" && JSON.stringify(previous.stops) === JSON.stringify(stops) && previous.homeAddress === config.homeAddress;
    if (sameStops)
        return previous;
    const base = {
        date, kind: "jobs", purpose: purposeFor(stops), stops, homeAddress: config.homeAddress,
        manualMiles: previous?.manualMiles ?? null, createdAt: previous?.createdAt ?? now, updatedAt: now,
    };
    let trip;
    if (!config.homeAddress) {
        trip = { ...base, miles: null, status: "needs_home", problem: "Add your home base in Expenses > Settings." };
    }
    else {
        try {
            const meters = await routeMeters([config.homeAddress, ...stops.map(stop => stop.address), config.homeAddress]);
            trip = { ...base, miles: (0, expense_model_1.metersToMiles)(meters), status: "ok" };
        }
        catch (error) {
            const kind = error instanceof RoutingError ? error.kind : "failed";
            const detail = error instanceof Error ? error.message : String(error);
            firebase_functions_1.logger.warn("Mileage route not found", { date, kind, detail });
            trip = { ...base, miles: previous?.miles ?? null, status: kind, problem: kind === "routing_off" ? "Turn on the Routes API in Google Cloud." : detail.slice(0, 200) };
        }
    }
    await ref.set(trip);
    return trip;
}
// An errand: home base to a place and back, like a supply run.
async function errandMiles(homeAddress, destination, roundTrip) {
    const meters = await routeMeters(roundTrip ? [homeAddress, destination, homeAddress] : [homeAddress, destination]);
    return (0, expense_model_1.metersToMiles)(meters);
}
// Marks every day with finished jobs in a date range as needing its trip worked out. Used to fill in a year
// that started before automatic mileage existed, and after the home base changes.
async function queueJobDays(db, from, to) {
    const rows = await db.collection("appointments").where("start", ">=", (0, appointment_booking_1.eastDateTime)(from, "00:00")).where("start", "<", (0, appointment_booking_1.eastDateTime)(to, "23:59")).limit(3000).get();
    const days = new Set(rows.docs.filter(doc => doc.get("status") === "completed" && typeof doc.get("start") === "number").map(doc => (0, appointment_booking_1.easternDate)(doc.get("start"))));
    const batch = db.batch();
    for (const day of days)
        batch.set(db.collection("mileageQueue").doc(day), { date: day, queuedAt: Date.now() });
    if (days.size)
        await batch.commit();
    return days.size;
}
// Works through queued days a few at a time, newest first (ties go by date, newest first) so a job finished today shows up right away even
// when a year of older days is still waiting. Called after a job finishes and from the daily run.
async function drainMileageQueue(db, limit = 25) {
    const settings = await getExpenseSettings(db);
    if (!settings.autoMileage)
        return 0;
    const queued = await db.collection("mileageQueue").orderBy("queuedAt", "desc").limit(limit).get();
    let done = 0;
    for (const doc of queued.docs) {
        const trip = await refreshJobTrip(db, doc.id, settings);
        // Leave a day queued only when routing is switched off, so it fills in once the API is on.
        if (trip?.status === "routing_off")
            break;
        await doc.ref.delete();
        done += 1;
    }
    return done;
}
// Expenses and mileage by month, for the Dashboard's profit tiles.
async function monthlyCosts(db, firstMonth) {
    const [expenses, trips, settings] = await Promise.all([
        db.collection("expenses").where("date", ">=", `${firstMonth}-01`).limit(5000).get(),
        db.collection("mileageTrips").where("date", ">=", `${firstMonth}-01`).limit(3000).get(),
        getExpenseSettings(db),
    ]);
    const months = {};
    const row = (month) => months[month] ?? (months[month] = { expenseCents: 0, mileageCents: 0, miles: 0 });
    for (const doc of expenses.docs) {
        const expense = doc.data();
        for (const line of expense.lines ?? [])
            if (expense_model_1.CATEGORIES[line.category]?.line)
                row(expense.date.slice(0, 7)).expenseCents += line.cents;
    }
    for (const doc of trips.docs) {
        const trip = doc.data();
        row(trip.date.slice(0, 7)).miles += (0, expense_model_1.tripMiles)(trip);
    }
    for (const [month, value] of Object.entries(months)) {
        value.miles = Math.round(value.miles * 10) / 10;
        value.mileageCents = Math.round(value.miles * (0, expense_model_1.mileageRate)(month.slice(0, 4), settings.mileageRates) / 10);
    }
    return months;
}
