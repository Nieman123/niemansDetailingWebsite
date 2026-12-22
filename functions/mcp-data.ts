// Read-only access to the business data for the Claude connector. Every query names the fields it needs with
// select(), so customer contact details, payment processor IDs, pay-link hashes, gift card codes and sign-in
// tokens are never even loaded. Phone and email are loaded only when the owner turned on shareContactDetails.
//
// Nothing here writes. In production the connector also runs as a service account that can only read this
// database (docs/claude-connector.md), so a bug here couldn't change business data either. Adding an appointment
// is saved by a separate function that runs as the site (mcp-appointment-saver.ts).
import type { Firestore } from "firebase-admin/firestore";
import type { ConnectorAppointmentResult } from "./appointments";

export type Row = Record<string, unknown>;

export interface BusinessData {
  appointmentsStarting(fromMs: number, toMs: number): Promise<Row[]>;
  appointmentsCompletedSince(sinceMs: number): Promise<Row[]>;
  clients(withContact: boolean): Promise<Row[]>;
  leadsSince(since: Date): Promise<Row[]>;
  openInvoices(): Promise<Row[]>;
  giftCards(): Promise<Row[]>;
  businessReport(now: number): Promise<Row>;
  expenseYear(year: string): Promise<{ expenses: Row[]; trips: Row[]; revenueByMonth: Record<string, number>; rateTenths: number }>;
  // The services in admin Settings > Services: name, length and prices.
  bookingServices(): Promise<Row[]>;
  // The whole booking settings document (hours, services, revision), for previewing a service change.
  bookingSettings(): Promise<Row>;
  // Runs the admin form's checks on an appointment Claude wants to add, filling in a saved client's details,
  // without saving anything.
  checkAppointment(input: Row, now: number): Promise<ConnectorAppointmentResult>;
  // One appointment or client by id, with the same limited fields as the lists.
  appointment(id: string): Promise<Row | null>;
  client(id: string): Promise<Row | null>;
  // An expense already logged with the same date, vendor and total.
  duplicateExpense(date: string, vendor: string, totalCents: number): Promise<Row | null>;
  hasHomeAddress(): Promise<boolean>;
  // What the New invoice form would start from for an appointment or client: bill-to, lines, credits, tax, terms.
  invoiceStart(input: { appointmentId?: string; clientId?: string }): Promise<Row>;
}

const APPOINTMENT_FIELDS = [
  "status", "start", "end", "service", "vehicle", "items", "name", "address", "dropOff", "customerNotes", "estimateCents", "finalCents", "taxCents",
  "paidDeposit", "payments", "completedAt", "clientId", "workedMs", "depositCents", "bookingChannel", "rescheduleRequest",
];
const CLIENT_FIELDS = ["full_name", "city", "state", "status", "last_service_date", "next_followup_date", "repeat_interval_months", "bookings", "tags", "followup_note", "source"];
const LEAD_FIELDS = ["created_at", "ts", "name", "service", "vehicle", "addons", "quoted_total", "quote_note", "status", "zip", "notes", "page", "utm", "honeypot", "coating_package", "paint_condition", "capture_method"];
const INVOICE_FIELDS = ["number", "status", "billTo.name", "issueDate", "dueDate", "lines", "taxRateBasisPoints", "credits", "payments", "source", "reference"];
const GIFT_FIELDS = ["status", "originalCents", "balanceCents", "purchaser.name", "recipient.name", "source", "createdAt", "redemptions", "voidedAt"];

export function firestoreBusinessData(db: Firestore): BusinessData {
  const rows = (snapshot: FirebaseFirestore.QuerySnapshot) => snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  return {
    async appointmentsStarting(fromMs, toMs) {
      return rows(await db.collection("appointments").where("start", ">=", fromMs).where("start", "<", toMs).select(...APPOINTMENT_FIELDS).limit(500).get());
    },
    async appointmentsCompletedSince(sinceMs) {
      return rows(await db.collection("appointments").where("completedAt", ">=", sinceMs).select(...APPOINTMENT_FIELDS).limit(3000).get());
    },
    async clients(withContact) {
      return rows(await db.collection("clients").select(...CLIENT_FIELDS, ...(withContact ? ["email", "phone"] : [])).limit(5000).get());
    },
    async leadsSince(since) {
      return rows(await db.collection("leads").where("created_at", ">=", since).select(...LEAD_FIELDS).limit(1000).get());
    },
    async openInvoices() {
      return rows(await db.collection("invoices").where("status", "==", "open").select(...INVOICE_FIELDS).limit(500).get());
    },
    async giftCards() {
      return rows(await db.collection("giftCards").select(...GIFT_FIELDS).limit(3000).get());
    },
    async businessReport(now) {
      const { businessReport } = await import("./business-report");
      return businessReport(db, now) as unknown as Row;
    },
    async bookingServices() {
      const settings = await db.collection("appointmentSettings").doc("booking").get();
      const services = settings.get("services");
      return Array.isArray(services) ? services as Row[] : [];
    },
    async bookingSettings() {
      return ((await db.collection("appointmentSettings").doc("booking").get()).data() ?? {}) as Row;
    },
    async checkAppointment(input, now) {
      const { checkConnectorAppointment } = await import("./appointments");
      return checkConnectorAppointment(db, input, now);
    },
    async appointment(id) {
      const doc = await db.collection("appointments").doc(id).get();
      if (!doc.exists) return null;
      return Object.fromEntries([["id", doc.id], ...APPOINTMENT_FIELDS.map(field => [field, doc.get(field)])]);
    },
    async client(id) {
      const doc = await db.collection("clients").doc(id).get();
      if (!doc.exists) return null;
      return Object.fromEntries([["id", doc.id], ...CLIENT_FIELDS.map(field => [field, doc.get(field)])]);
    },
    async duplicateExpense(date, vendor, totalCents) {
      const { duplicateExpense } = await import("./expenses");
      return duplicateExpense(db, date, vendor, totalCents);
    },
    async hasHomeAddress() {
      const { getExpenseSettings } = await import("./expense-mileage");
      return !!(await getExpenseSettings(db)).homeAddress;
    },
    async invoiceStart(input) {
      const { invoiceContext } = await import("./invoices");
      return (await invoiceContext(db, input)) as unknown as Row;
    },
    async expenseYear(year) {
      const [{ yearRecords, revenueByMonth }, { getExpenseSettings }, { mileageRate }] = await Promise.all([
        import("./expenses"), import("./expense-mileage"), import("./expense-model"),
      ]);
      const [records, revenue, settings] = await Promise.all([yearRecords(db, year), revenueByMonth(db, year), getExpenseSettings(db)]);
      // Receipt file paths and who logged each expense aren't needed to answer questions.
      const expenses = records.expenses.map(({ receipt: _receipt, createdBy: _by, ...expense }) => expense as unknown as Row);
      const trips = records.trips.map(trip => ({ date: trip.date, kind: trip.kind, miles: trip.miles, manualMiles: trip.manualMiles ?? null, purpose: trip.purpose } as Row));
      return { expenses, trips, revenueByMonth: revenue, rateTenths: mileageRate(year, settings.mileageRates) };
    },
  };
}
