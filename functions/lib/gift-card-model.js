"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.giftCardRef = exports.giftCardId = exports.OWNER_MAX_CENTS = exports.MAX_CENTS = exports.MIN_CENTS = exports.PRESET_CENTS = exports.GiftCardError = void 0;
exports.newGiftCode = newGiftCode;
exports.normalizeGiftCode = normalizeGiftCode;
exports.parseGiftDetails = parseGiftDetails;
exports.validAmount = validAmount;
exports.readGiftCard = readGiftCard;
exports.changeGiftCard = changeGiftCard;
exports.publicGiftCard = publicGiftCard;
// Gift cards: a dollar value with its own code, bought on the site or issued by the owner. A card never expires.
// Money is in cents. A card's balance goes down when it pays toward an appointment, an invoice or a job recorded by
// hand, and comes back when that payment is reversed. Every change is kept in its redemptions list.
const node_crypto_1 = require("node:crypto");
class GiftCardError extends Error {
    constructor(status, code) {
        super(code);
        this.status = status;
        this.code = code;
    }
}
exports.GiftCardError = GiftCardError;
exports.PRESET_CENTS = [5000, 10000, 20000, 30000, 40000];
// Custom amounts bought online. The owner can issue any amount up to OWNER_MAX_CENTS.
exports.MIN_CENTS = 2500;
exports.MAX_CENTS = 100000;
exports.OWNER_MAX_CENTS = 500000;
// No 0/O or 1/I, so a code read off paper or over the phone is unambiguous. 12 characters is 60 bits.
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const LENGTH = 12;
function newGiftCode() {
    let raw = "";
    for (let i = 0; i < LENGTH; i++)
        raw += ALPHABET[(0, node_crypto_1.randomInt)(ALPHABET.length)];
    return formatCode(raw);
}
const formatCode = (raw) => `ND-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
// "nd 7kq4-m2xz-9ab3", "ND7KQ4M2XZ9AB3" and "7KQ4M2XZ9AB3" all read as ND-7KQ4-M2XZ-9AB3. Null when it can't be a code.
function normalizeGiftCode(input) {
    if (typeof input !== "string" || input.length > 40)
        return null;
    let raw = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (raw.length === LENGTH + 2 && raw.startsWith("ND"))
        raw = raw.slice(2);
    if (raw.length !== LENGTH || [...raw].some(char => !ALPHABET.includes(char)))
        return null;
    return formatCode(raw);
}
// Cards are keyed by a hash of their code, so a code is never part of a document path or a log line.
const giftCardId = (code) => (0, node_crypto_1.createHash)("sha256").update(`gift-card:${code}`).digest("hex");
exports.giftCardId = giftCardId;
const giftCardRef = (db, code) => db.collection("giftCards").doc((0, exports.giftCardId)(code));
exports.giftCardRef = giftCardRef;
const clean = (value, max) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Who a card is from and for, as typed on the purchase page or the owner's form.
function parseGiftDetails(input, requirePurchaserEmail) {
    const from = (typeof input.purchaser === "object" && input.purchaser !== null ? input.purchaser : {});
    const to = (typeof input.recipient === "object" && input.recipient !== null ? input.recipient : {});
    const purchaser = { name: clean(from.name, 80), email: clean(from.email, 200).toLowerCase() };
    const recipient = { name: clean(to.name, 80), email: clean(to.email, 200).toLowerCase() };
    const message = typeof input.message === "string" ? input.message.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, 300) : "";
    const deliverTo = input.deliverTo === "recipient" ? "recipient" : "purchaser";
    if (requirePurchaserEmail && (!purchaser.name || !EMAIL.test(purchaser.email)))
        throw new GiftCardError(400, "purchaser_required");
    if (purchaser.email && !EMAIL.test(purchaser.email))
        throw new GiftCardError(400, "invalid_email");
    if (recipient.email && !EMAIL.test(recipient.email))
        throw new GiftCardError(400, "invalid_email");
    if (deliverTo === "recipient" && (!recipient.name || !recipient.email))
        throw new GiftCardError(400, "recipient_required");
    return { purchaser, recipient, message, deliverTo };
}
function validAmount(value, max = exports.MAX_CENTS) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= exports.MIN_CENTS && value <= max && value % 100 === 0;
}
// Reads a card by code inside the caller's transaction. Call it before the transaction writes anything.
async function readGiftCard(db, tx, codeInput) {
    const code = normalizeGiftCode(codeInput);
    if (!code)
        throw new GiftCardError(400, "gift_card_invalid");
    const ref = (0, exports.giftCardRef)(db, code);
    const card = (await tx.get(ref)).data();
    if (!card || card.code !== code)
        throw new GiftCardError(404, "gift_card_not_found");
    return { ref, card, code };
}
// Takes cents off a card, or puts them back when cents is negative, and records why.
// Refuses a void card, more than the balance, and a use already recorded under the same ID.
function changeGiftCard(tx, ref, card, use) {
    if (!Number.isSafeInteger(use.cents) || use.cents === 0)
        throw new GiftCardError(400, "invalid_amount");
    if (card.redemptions.some(entry => entry.id === use.id))
        return card;
    if (use.cents > 0 && card.status !== "active")
        throw new GiftCardError(409, "gift_card_void");
    if (use.cents > card.balanceCents)
        throw new GiftCardError(409, card.balanceCents ? "gift_card_short" : "gift_card_empty");
    if (card.balanceCents - use.cents > card.originalCents)
        throw new GiftCardError(409, "gift_card_overfilled");
    if (card.redemptions.length >= 200)
        throw new GiftCardError(409, "gift_card_full");
    const revised = { ...card, balanceCents: card.balanceCents - use.cents, redemptions: [...card.redemptions, use], updatedAt: use.at };
    tx.update(ref, { balanceCents: revised.balanceCents, redemptions: revised.redemptions, updatedAt: use.at });
    return revised;
}
// What a customer may see about a card from its code alone: never who bought it or what it paid for.
function publicGiftCard(card) {
    return { code: card.code, status: card.status, originalCents: card.originalCents, balanceCents: card.balanceCents,
        recipientName: card.recipient.name, lastUsedAt: card.redemptions.filter(use => use.cents > 0).map(use => use.at).pop() ?? null };
}
