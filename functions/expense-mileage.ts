// Automatic mileage. Each day with finished jobs gets one trip: home base, every job in the order they started,
// then home again. Google's Routes API gives the driving distance. It signs in as the Cloud Functions service
// account, so there's no key to manage; the owner only turns the API on once in Google Cloud.
import { applicationDefault } from "firebase-admin/app";
import type { Firestore } from "firebase-admin/firestore";
import { logger } from "firebase-functions";
import { eastDateTime, easternDate } from "./appointment-booking";
import { CATEGORIES, mileageRate, metersToMiles, tripMiles, type ExpenseRecord, type MileageTrip, type TripStop } from "./expense-model";

export const tripRef = (db: Firestore, id: string) => db.collection("mileageTrips").doc(id);
export const jobTripId = (date: string) => `jobs-${date}`;
export const expenseSettingsRef = (db: Firestore) => db.collection("expenseSettings").doc("main");
export type ExpenseSettings = { homeAddress: string; autoMileage: boolean; mileageRates: Record<string, number>; revision?: string };
export const defaultExpenseSettings: ExpenseSettings = { homeAddress: "", autoMileage: true, mileageRates: {} };
export async function getExpenseSettings(db: Firestore): Promise<ExpenseSettings> {
  return { ...defaultExpenseSettings, ...((await expenseSettingsRef(db).get()).data() as Partial<ExpenseSettings> | undefined) };
}

export class RoutingError extends Error {
  constructor(readonly kind: "routing_off" | "failed", detail: string) { super(detail); }
}

// Driving distance in meters through the given addresses, in order.
export async function routeMeters(addresses: string[]): Promise<number> {
  if (addresses.length < 2) return 0;
  const project = process.env.GCLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT ?? "";
  const { access_token } = await applicationDefault().getAccessToken();
  const point = (address: string) => ({ address });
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
    signal: AbortSignal.timeout(15_000),
  });
  const body = await response.json().catch(() => ({})) as { routes?: Array<{ distanceMeters?: number }>; error?: { status?: string; message?: string } };
  if (!response.ok) {
    const message = body.error?.message ?? `HTTP ${response.status}`;
    if (response.status === 403 && /SERVICE_DISABLED|not been used|disabled|PERMISSION_DENIED/i.test(`${body.error?.status} ${message}`)) throw new RoutingError("routing_off", message);
    throw new RoutingError("failed", message);
  }
  const meters = body.routes?.[0]?.distanceMeters;
  if (typeof meters !== "number") throw new RoutingError("failed", "Google couldn't find a driving route between these addresses.");
  return meters;
}

type AppointmentForTrip = { status?: string; start?: number; address?: string; name?: string; dropOff?: boolean };

// The finished jobs on an Eastern date, in the order they started. Drop-offs are left out: no driving.
async function jobsOn(db: Firestore, date: string): Promise<TripStop[]> {
  const from = eastDateTime(date, "00:00");
  const next = new Date(Date.parse(`${date}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const rows = await db.collection("appointments").where("start", ">=", from).where("start", "<", eastDateTime(next, "00:00")).limit(50).get();
  return rows.docs
    .map(doc => ({ id: doc.id, data: doc.data() as AppointmentForTrip }))
    .filter(row => row.data.status === "completed" && !row.data.dropOff && typeof row.data.address === "string" && row.data.address.trim())
    .sort((a, b) => (a.data.start ?? 0) - (b.data.start ?? 0))
    .map(row => ({ appointmentId: row.id, name: String(row.data.name ?? "").trim().slice(0, 80) || "Customer", address: row.data.address!.trim().slice(0, 300) }));
}

const purposeFor = (stops: TripStop[]) => `Customer job${stops.length === 1 ? "" : "s"}: ${stops.map(stop => stop.name.split(" ")[0]).join(", ")}`;

// Rebuilds one day's job trip from that day's finished jobs. A day with no jobs left loses its trip, unless the
// owner typed their own miles for it. Changing the owner's miles is never done here.
export async function refreshJobTrip(db: Firestore, date: string, settings?: ExpenseSettings) {
  const config = settings ?? await getExpenseSettings(db);
  const ref = tripRef(db, jobTripId(date));
  const [existing, stops] = await Promise.all([ref.get(), jobsOn(db, date)]);
  const previous = existing.data() as MileageTrip | undefined;
  const now = Date.now();
  if (!stops.length) {
    if (previous && typeof previous.manualMiles !== "number") await ref.delete();
    return null;
  }
  const sameStops = previous && previous.status === "ok" && JSON.stringify(previous.stops) === JSON.stringify(stops) && previous.homeAddress === config.homeAddress;
  if (sameStops) return previous;
  const base: Omit<MileageTrip, "miles" | "status"> & { homeAddress: string } = {
    date, kind: "jobs", purpose: purposeFor(stops), stops, homeAddress: config.homeAddress,
    manualMiles: previous?.manualMiles ?? null, createdAt: previous?.createdAt ?? now, updatedAt: now,
  };
  let trip: MileageTrip;
  if (!config.homeAddress) {
    trip = { ...base, miles: null, status: "needs_home", problem: "Add your home base in Expenses > Settings." };
  } else {
    try {
      const meters = await routeMeters([config.homeAddress, ...stops.map(stop => stop.address), config.homeAddress]);
      trip = { ...base, miles: metersToMiles(meters), status: "ok" };
    } catch (error) {
      const kind = error instanceof RoutingError ? error.kind : "failed";
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn("Mileage route not found", { date, kind, detail });
      trip = { ...base, miles: previous?.miles ?? null, status: kind, problem: kind === "routing_off" ? "Turn on the Routes API in Google Cloud." : detail.slice(0, 200) };
    }
  }
  await ref.set(trip);
  return trip;
}

// An errand: home base to a place and back, like a supply run.
export async function errandMiles(homeAddress: string, destination: string, roundTrip: boolean) {
  const meters = await routeMeters(roundTrip ? [homeAddress, destination, homeAddress] : [homeAddress, destination]);
  return metersToMiles(meters);
}

// Marks every day with finished jobs in a date range as needing its trip worked out. Used to fill in a year
// that started before automatic mileage existed, and after the home base changes.
export async function queueJobDays(db: Firestore, from: string, to: string) {
  const rows = await db.collection("appointments").where("start", ">=", eastDateTime(from, "00:00")).where("start", "<", eastDateTime(to, "23:59")).limit(3000).get();
  const days = new Set(rows.docs.filter(doc => doc.get("status") === "completed" && typeof doc.get("start") === "number").map(doc => easternDate(doc.get("start"))));
  const batch = db.batch();
  for (const day of days) batch.set(db.collection("mileageQueue").doc(day), { date: day, queuedAt: Date.now() });
  if (days.size) await batch.commit();
  return days.size;
}

// Works through queued days a few at a time, newest first (ties go by date, newest first) so a job finished today shows up right away even
// when a year of older days is still waiting. Called after a job finishes and from the daily run.
export async function drainMileageQueue(db: Firestore, limit = 25) {
  const settings = await getExpenseSettings(db);
  if (!settings.autoMileage) return 0;
  const queued = await db.collection("mileageQueue").orderBy("queuedAt", "desc").limit(limit).get();
  let done = 0;
  for (const doc of queued.docs) {
    const trip = await refreshJobTrip(db, doc.id, settings);
    // Leave a day queued only when routing is switched off, so it fills in once the API is on.
    if (trip?.status === "routing_off") break;
    await doc.ref.delete();
    done += 1;
  }
  return done;
}

// Expenses and mileage by month, for the Dashboard's profit tiles.
export async function monthlyCosts(db: Firestore, firstMonth: string) {
  const [expenses, trips, settings] = await Promise.all([
    db.collection("expenses").where("date", ">=", `${firstMonth}-01`).limit(5000).get(),
    db.collection("mileageTrips").where("date", ">=", `${firstMonth}-01`).limit(3000).get(),
    getExpenseSettings(db),
  ]);
  const months: Record<string, { expenseCents: number; mileageCents: number; miles: number }> = {};
  const row = (month: string) => months[month] ??= { expenseCents: 0, mileageCents: 0, miles: 0 };
  for (const doc of expenses.docs) {
    const expense = doc.data() as ExpenseRecord;
    for (const line of expense.lines ?? []) if (CATEGORIES[line.category]?.line) row(expense.date.slice(0, 7)).expenseCents += line.cents;
  }
  for (const doc of trips.docs) {
    const trip = doc.data() as MileageTrip;
    row(trip.date.slice(0, 7)).miles += tripMiles(trip);
  }
  for (const [month, value] of Object.entries(months)) {
    value.miles = Math.round(value.miles * 10) / 10;
    value.mileageCents = Math.round(value.miles * mileageRate(month.slice(0, 4), settings.mileageRates) / 10);
  }
  return months;
}

