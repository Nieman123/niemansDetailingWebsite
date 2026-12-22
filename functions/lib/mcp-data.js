"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.firestoreBusinessData = firestoreBusinessData;
const APPOINTMENT_FIELDS = [
    "status", "start", "end", "service", "vehicle", "items", "name", "address", "dropOff", "customerNotes", "estimateCents", "finalCents", "taxCents",
    "paidDeposit", "payments", "completedAt", "clientId", "workedMs", "depositCents", "bookingChannel", "rescheduleRequest",
];
const CLIENT_FIELDS = ["full_name", "city", "state", "status", "last_service_date", "next_followup_date", "repeat_interval_months", "bookings", "tags", "followup_note", "source"];
const LEAD_FIELDS = ["created_at", "ts", "name", "service", "vehicle", "addons", "quoted_total", "quote_note", "status", "zip", "notes", "page", "utm", "honeypot", "coating_package", "paint_condition", "capture_method"];
const INVOICE_FIELDS = ["number", "status", "billTo.name", "issueDate", "dueDate", "lines", "taxRateBasisPoints", "credits", "payments", "source", "reference"];
const GIFT_FIELDS = ["status", "originalCents", "balanceCents", "purchaser.name", "recipient.name", "source", "createdAt", "redemptions", "voidedAt"];
function firestoreBusinessData(db) {
    const rows = (snapshot) => snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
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
            const { businessReport } = await Promise.resolve().then(() => __importStar(require("./business-report")));
            return businessReport(db, now);
        },
        async bookingServices() {
            const settings = await db.collection("appointmentSettings").doc("booking").get();
            const services = settings.get("services");
            return Array.isArray(services) ? services : [];
        },
        async bookingSettings() {
            return ((await db.collection("appointmentSettings").doc("booking").get()).data() ?? {});
        },
        async checkAppointment(input, now) {
            const { checkConnectorAppointment } = await Promise.resolve().then(() => __importStar(require("./appointments")));
            return checkConnectorAppointment(db, input, now);
        },
        async appointment(id) {
            const doc = await db.collection("appointments").doc(id).get();
            if (!doc.exists)
                return null;
            return Object.fromEntries([["id", doc.id], ...APPOINTMENT_FIELDS.map(field => [field, doc.get(field)])]);
        },
        async client(id) {
            const doc = await db.collection("clients").doc(id).get();
            if (!doc.exists)
                return null;
            return Object.fromEntries([["id", doc.id], ...CLIENT_FIELDS.map(field => [field, doc.get(field)])]);
        },
        async duplicateExpense(date, vendor, totalCents) {
            const { duplicateExpense } = await Promise.resolve().then(() => __importStar(require("./expenses")));
            return duplicateExpense(db, date, vendor, totalCents);
        },
        async hasHomeAddress() {
            const { getExpenseSettings } = await Promise.resolve().then(() => __importStar(require("./expense-mileage")));
            return !!(await getExpenseSettings(db)).homeAddress;
        },
        async invoiceStart(input) {
            const { invoiceContext } = await Promise.resolve().then(() => __importStar(require("./invoices")));
            return (await invoiceContext(db, input));
        },
        async expenseYear(year) {
            const [{ yearRecords, revenueByMonth }, { getExpenseSettings }, { mileageRate }] = await Promise.all([
                Promise.resolve().then(() => __importStar(require("./expenses"))),
                Promise.resolve().then(() => __importStar(require("./expense-mileage"))),
                Promise.resolve().then(() => __importStar(require("./expense-model"))),
            ]);
            const [records, revenue, settings] = await Promise.all([yearRecords(db, year), revenueByMonth(db, year), getExpenseSettings(db)]);
            // Receipt file paths and who logged each expense aren't needed to answer questions.
            const expenses = records.expenses.map(({ receipt: _receipt, createdBy: _by, ...expense }) => expense);
            const trips = records.trips.map(trip => ({ date: trip.date, kind: trip.kind, miles: trip.miles, manualMiles: trip.manualMiles ?? null, purpose: trip.purpose }));
            return { expenses, trips, revenueByMonth: revenue, rateTenths: mileageRate(year, settings.mileageRates) };
        },
    };
}
