"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ReceiptError = void 0;
exports.receiptPayments = receiptPayments;
exports.appointmentReceipt = appointmentReceipt;
exports.appointmentReceiptPdf = appointmentReceiptPdf;
exports.receiptEmailContent = receiptEmailContent;
exports.emailAppointmentReceipt = emailAppointmentReceipt;
const invoice_model_1 = require("./invoice-model");
const invoice_pdf_1 = require("./invoice-pdf");
const invoices_1 = require("./invoices");
const appointment_email_1 = require("./appointment-email");
const VEHICLES = { sedan: "Sedan / coupe", suv_truck: "SUV / truck", van_3row: "3-row SUV / full-size truck / van" };
const easternDay = (time) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(time);
const METHODS = { cash: "cash", check: "check", venmo: "Venmo", cash_app: "Cash App", gift_card: "gift card", stripe: "card" };
const money = (cents) => "$" + (cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
class ReceiptError extends Error {
    constructor(status, code, reason = "") {
        super(code);
        this.status = status;
        this.code = code;
        this.reason = reason;
    }
}
exports.ReceiptError = ReceiptError;
// Payments that count on a receipt: reversed payments and their reversals cancel out, checks still clearing or
// returned are left off, and check clearance markers carry no money.
function receiptPayments(appointment) {
    const payments = appointment.payments ?? [];
    const reversed = new Set(payments.filter(entry => entry.method === "reversal").map(entry => entry.reference));
    return payments
        .filter(entry => entry.amount > 0 && !reversed.has(entry.id) && !["pending", "returned"].includes(entry.clearance ?? ""))
        .map(entry => ({
        id: entry.id, method: entry.method, reference: entry.method === "stripe" ? "" : entry.reference, date: easternDay(entry.at),
        cents: entry.amount, recordedAt: entry.at, by: "", ...(entry.tipCents ? { tipCents: entry.tipCents } : {}),
    }));
}
// The receipt laid out like an invoice: the job's lines and tax, the deposit as a credit, then each payment.
function appointmentReceipt(id, appointment) {
    if (appointment.finalCents === undefined)
        throw new ReceiptError(409, "receipt_unavailable");
    const deposit = appointment.refund?.state === "succeeded" ? 0 : appointment.paidDeposit ?? 0;
    const payments = receiptPayments(appointment);
    if (!payments.length && !deposit)
        throw new ReceiptError(409, "no_payments");
    const lines = appointment.invoiceLines?.length
        ? appointment.invoiceLines.map(line => ({ description: line.description, quantity: 1, unitCents: line.cents }))
        : [{ description: appointment.service || "Detailing service", quantity: 1, unitCents: appointment.finalCents }];
    const day = easternDay(appointment.start);
    return {
        number: id.slice(0, 8).toUpperCase(), status: "open", source: { kind: "appointment", appointmentId: id, clientId: null },
        billTo: { name: appointment.name, attention: "", address: String(appointment.address ?? "").split(/,\s*(?=[^,]+,\s*[A-Z]{2}\b)/).join("\n"),
            email: appointment.email ?? "", phone: appointment.phone ?? "" },
        reference: "", issueDate: day, terms: "due_on_receipt", dueDate: day, serviceDate: day,
        serviceDetail: [appointment.service, VEHICLES[appointment.vehicle] ?? appointment.vehicle].filter(Boolean).join(" · "),
        lines, taxRateBasisPoints: appointment.taxCents ? appointment.taxRateBasisPoints ?? 0 : 0,
        credits: deposit ? [{ description: "Deposit paid online", cents: deposit }] : [],
        payments, notes: "", receiptNote: "", createdAt: 0, createdBy: "", updatedAt: 0,
    };
}
// The receipt PDF, laid out exactly like the invoice PDF but titled RECEIPT.
async function appointmentReceiptPdf(db, id, appointment) {
    const receipt = appointmentReceipt(id, appointment);
    const settings = await (0, invoices_1.getInvoiceSettings)(db);
    const totals = (0, invoice_model_1.invoiceTotals)(receipt);
    const pdf = await (0, invoice_pdf_1.invoicePdf)(receipt, settings, "receipt", undefined, [
        ["Receipt date", (0, invoice_pdf_1.friendlyDate)(totals.lastPaymentDate ?? receipt.issueDate)], ["Receipt no.", receipt.number],
        ["Service date", (0, invoice_pdf_1.friendlyDate)(receipt.serviceDate)],
    ]);
    const name = appointment.name.replace(/[^\w]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
    return { pdf, filename: `Niemans-Detailing-Receipt-${receipt.number}${name ? `-${name}` : ""}.pdf` };
}
// The receipt email: what was paid, any tip, what's left, and a button to download the PDF.
// latest, when given, is the payment this email is about.
function receiptEmailContent(id, appointment, pdfUrl, latest) {
    const receipt = appointmentReceipt(id, appointment);
    const totals = (0, invoice_model_1.invoiceTotals)(receipt);
    const tips = receipt.payments.reduce((total, payment) => total + (payment.tipCents ?? 0), 0);
    const thanks = latest
        ? `I received your ${METHODS[latest.method] ? `${METHODS[latest.method]} ` : ""}payment of ${money(latest.cents + (latest.tipCents ?? 0))}.${latest.tipCents ? " Thank you so much for the tip!" : ""}`
        : `Thanks for choosing Nieman's Detailing.${tips ? " And thank you so much for the tip!" : ""}`;
    return {
        eyebrow: "Receipt", heading: totals.balanceCents ? "Payment received. Thank you!" : "Paid in full. Thank you!",
        paragraphs: [`${thanks} Your receipt is below, and you can download a PDF copy for your records.`],
        details: [
            ["Service", appointment.service || "Detailing service"], ["Service date", (0, invoice_pdf_1.friendlyDate)(receipt.serviceDate)],
            ["Total", money(totals.totalCents)], ["Paid", money(totals.creditCents + totals.paidCents)],
            ...(tips ? [["Tip", money(tips)]] : []),
            ["Balance remaining", money(totals.balanceCents)],
        ],
        action: { label: "Download PDF receipt", url: pdfUrl },
    };
}
// Sends the receipt right away with the PDF attached too, for the owner's Email receipt button.
async function emailAppointmentReceipt(db, id, appointment, to, key, pdfUrl) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to))
        throw new ReceiptError(400, "invalid_email");
    const content = receiptEmailContent(id, appointment, pdfUrl);
    const { pdf, filename } = await appointmentReceiptPdf(db, id, appointment);
    const sent = await (0, appointment_email_1.sendEmailNow)({
        to, subject: "Your receipt from Nieman's Detailing", idempotencyKey: `appointment/${id}/receipt/${key}`,
        attachment: { filename, content: pdf }, content,
    });
    if (!sent.ok) {
        const [code, ...reason] = sent.error.split(":");
        throw new ReceiptError(code === "test_recipient_only" || code === "email_not_configured" ? 409 : 502, code, reason.join(":").trim().slice(0, 300));
    }
    return { to, at: Date.now() };
}
