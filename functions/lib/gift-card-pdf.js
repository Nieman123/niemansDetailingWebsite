"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.giftCardPdf = giftCardPdf;
// A printable gift card: one Letter page with the card itself near the top (dark plum, gold trim, white logo) and
// how to use it underneath, so it can be printed and cut out, or tucked into a holiday card whole.
const pdfkit_1 = __importDefault(require("pdfkit"));
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const C = {
    plum: "#2a1b5c", plumDeep: "#1a1140", purple: "#6b3fd8", gold: "#e4bb5c", goldInk: "#8a6514",
    ink: "#16131f", text: "#3a3550", muted: "#6f6987", line: "#dcd7ea", soft: "#d9d0f5",
};
const PAGE = { width: 612, height: 792, margin: 54 };
const CARD = { width: 468, height: 280 };
let logo;
function logoImage() {
    if (logo === undefined) {
        try {
            logo = (0, node_fs_1.readFileSync)((0, node_path_1.join)(__dirname, "..", "assets", "invoice-logo.png"));
        }
        catch {
            logo = null;
        }
    }
    return logo;
}
const dollars = (cents) => "$" + (cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 });
function giftCardPdf(card, site = "niemansdetailing.com") {
    const doc = new pdfkit_1.default({ size: "LETTER", margin: PAGE.margin,
        info: { Title: `Nieman's Detailing gift card ${card.code}`, Author: "Nieman's Detailing", Creator: "Nieman's Detailing" } });
    const chunks = [];
    doc.on("data", chunk => chunks.push(chunk));
    const done = new Promise((resolve, reject) => {
        doc.on("end", () => resolve(Buffer.concat(chunks)));
        doc.on("error", reject);
    });
    const x = (PAGE.width - CARD.width) / 2;
    const y = 64;
    // Cut guide around the card.
    doc.save().roundedRect(x - 10, y - 10, CARD.width + 20, CARD.height + 20, 20).dash(4, { space: 4 }).lineWidth(0.6).strokeColor(C.line).stroke().restore();
    doc.font("Helvetica").fontSize(7).fillColor(C.muted).text("Cut along the dotted line", x - 10, y - 24, { width: CARD.width + 20, align: "right" });
    // The card.
    doc.save().roundedRect(x, y, CARD.width, CARD.height, 16).fill(C.plum).restore();
    doc.save().roundedRect(x, y, CARD.width, CARD.height, 16).clip();
    doc.circle(x + CARD.width + 20, y - 30, 170).fillOpacity(0.35).fill(C.purple);
    doc.circle(x - 40, y + CARD.height + 50, 120).fillOpacity(0.5).fill(C.plumDeep);
    doc.restore();
    doc.save().roundedRect(x + 8, y + 8, CARD.width - 16, CARD.height - 16, 11).lineWidth(1.2).strokeColor(C.gold).stroke().restore();
    const pad = 30;
    const image = logoImage();
    if (image)
        doc.image(image, x + pad, y + pad, { width: 200 });
    else
        doc.font("Helvetica-Bold").fontSize(16).fillColor("#ffffff").text("NIEMAN'S DETAILING", x + pad, y + pad);
    doc.font("Helvetica-Bold").fontSize(10).fillColor(C.gold)
        .text("GIFT CARD", x + pad, y + pad + 4, { width: CARD.width - pad * 2, align: "right", characterSpacing: 3 });
    const shown = card.status === "active" ? card.balanceCents : 0;
    doc.font("Helvetica-Bold").fontSize(58).fillColor("#ffffff").text(dollars(shown), x + pad, y + 78, { width: 260 });
    const partly = shown !== card.originalCents;
    doc.font("Helvetica").fontSize(9).fillColor(C.soft)
        .text(card.status === "void" ? "This card is no longer valid." : partly ? `Remaining of ${dollars(card.originalCents)}` : "Toward any detailing service", x + pad, y + 146, { width: 260 });
    // To and from, on the right.
    const names = [];
    if (card.recipient.name)
        names.push(["To", card.recipient.name]);
    if (card.purchaser.name)
        names.push(["From", card.purchaser.name]);
    let ny = y + 86;
    for (const [label, value] of names) {
        doc.font("Helvetica-Bold").fontSize(7.5).fillColor(C.gold).text(label.toUpperCase(), x + 300, ny, { width: 140, characterSpacing: 1.5 });
        doc.font("Helvetica-Bold").fontSize(12).fillColor("#ffffff").text(value, x + 300, ny + 11, { width: 140, height: 15, ellipsis: true, lineBreak: false });
        ny += 40;
    }
    if (card.message) {
        doc.font("Helvetica-Oblique").fontSize(9.5).fillColor(C.soft)
            .text(`“${card.message}”`, x + pad, y + 168, { width: CARD.width - pad * 2, height: 36, ellipsis: true, lineGap: 1 });
    }
    // Code strip.
    const stripY = y + CARD.height - 64;
    doc.save().roundedRect(x + pad, stripY, CARD.width - pad * 2, 36, 8).fill("#ffffff").restore();
    doc.save().rect(x + pad, stripY, 5, 36).fill(C.gold).restore();
    doc.font("Helvetica-Bold").fontSize(7).fillColor(C.goldInk).text("CODE", x + pad + 16, stripY + 7, { characterSpacing: 1.5 });
    doc.font("Courier-Bold").fontSize(16).fillColor(C.ink).text(card.code, x + pad + 16, stripY + 16, { characterSpacing: 1 });
    doc.font("Helvetica-Bold").fontSize(8).fillColor(C.plum).text("NEVER EXPIRES", x + pad, stripY + 14, { width: CARD.width - pad * 2 - 14, align: "right", characterSpacing: 1.2 });
    // How to use it.
    let ty = y + CARD.height + 44;
    const heading = (value) => {
        doc.font("Helvetica-Bold").fontSize(8).fillColor(C.goldInk).text(value.toUpperCase(), PAGE.margin, ty, { characterSpacing: 1.4 });
        ty = doc.y + 6;
    };
    heading("How to use your gift card");
    const steps = [
        `Book your detail at ${site}/schedule, or call or text Nieman at (828) 273-3894.`,
        "Mention your gift card code when you book, or show this card at your appointment.",
        "The card's value comes off your total. If the service costs more, you pay the difference. Any amount left stays on the card for next time.",
    ];
    steps.forEach((step, index) => {
        doc.save().circle(PAGE.margin + 8, ty + 6, 8).fill(C.purple).restore();
        doc.font("Helvetica-Bold").fontSize(8.5).fillColor("#ffffff").text(String(index + 1), PAGE.margin, ty + 2.5, { width: 16, align: "center" });
        doc.font("Helvetica").fontSize(10).fillColor(C.text).text(step, PAGE.margin + 26, ty, { width: PAGE.width - PAGE.margin * 2 - 26, lineGap: 1.5 });
        ty = doc.y + 9;
    });
    ty += 8;
    heading("Good to know");
    doc.font("Helvetica").fontSize(9.5).fillColor(C.text).text([
        "This card never expires and has no fees.",
        `Check your balance any time at ${site}/gift-cards.`,
        "Keep your code private, like cash. If you lose it, Nieman can look it up by the buyer's email.",
        "Nieman's Detailing is a mobile detailing service in Asheville, NC and the surrounding area.",
    ].join("\n"), PAGE.margin, ty, { width: PAGE.width - PAGE.margin * 2, lineGap: 3 });
    const bottom = PAGE.height - 46;
    doc.page.margins.bottom = 0;
    doc.save().moveTo(PAGE.margin, bottom - 8).lineTo(PAGE.width - PAGE.margin, bottom - 8).lineWidth(0.5).strokeColor(C.line).stroke().restore();
    doc.font("Helvetica").fontSize(8).fillColor(C.muted)
        .text(`Nieman's Detailing   ·   (828) 273-3894   ·   ${site}`, PAGE.margin, bottom, { width: PAGE.width - PAGE.margin * 2, align: "center", lineBreak: false });
    doc.end();
    return done;
}
