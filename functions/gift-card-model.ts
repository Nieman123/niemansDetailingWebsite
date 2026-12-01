// Gift cards: a dollar value with its own code, bought on the site or issued by the owner. A card never expires.
// Money is in cents. A card's balance goes down when it pays toward an appointment, an invoice or a job recorded by
// hand, and comes back when that payment is reversed. Every change is kept in its redemptions list.
import { createHash, randomInt } from "node:crypto";
import type { DocumentReference, Firestore, Transaction } from "firebase-admin/firestore";

export type GiftCardUse = {
  id: string; at: number; by: string;
  // Positive cents come off the card; negative cents go back on it (a reversed payment or an owner correction).
  cents: number;
  kind: "appointment" | "invoice" | "manual" | "restore";
  // The appointment or invoice ID it paid toward, when there is one.
  ref: string | null;
  label: string;
};

export type GiftCard = {
  code: string;
  status: "active" | "void";
  originalCents: number;
  balanceCents: number;
  purchaser: { name: string; email: string };
  recipient: { name: string; email: string };
  message: string;
  // Who the card email goes to: the buyer to print or forward it, or straight to the recipient.
  deliverTo: "purchaser" | "recipient";
  source: "online" | "owner";
  // How the card was paid for. Online sales keep the Stripe session; owner-issued cards keep the method typed.
  sale: { method: string; reference: string; orderId?: string; session?: string; intent?: string };
  // The owner's private note.
  note: string;
  redemptions: GiftCardUse[];
  emails?: Array<{ to: string; kind: string; at: number }>;
  createdAt: number; createdBy: string; updatedAt: number;
  voidedAt?: number | null; voidReason?: string;
};

export class GiftCardError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export const PRESET_CENTS = [5000, 10000, 20000, 30000, 40000];
// Custom amounts bought online. The owner can issue any amount up to OWNER_MAX_CENTS.
export const MIN_CENTS = 2500;
export const MAX_CENTS = 100_000;
export const OWNER_MAX_CENTS = 500_000;

// No 0/O or 1/I, so a code read off paper or over the phone is unambiguous. 12 characters is 60 bits.
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const LENGTH = 12;

export function newGiftCode() {
  let raw = "";
  for (let i = 0; i < LENGTH; i++) raw += ALPHABET[randomInt(ALPHABET.length)];
  return formatCode(raw);
}

const formatCode = (raw: string) => `ND-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;

// "nd 7kq4-m2xz-9ab3", "ND7KQ4M2XZ9AB3" and "7KQ4M2XZ9AB3" all read as ND-7KQ4-M2XZ-9AB3. Null when it can't be a code.
export function normalizeGiftCode(input: unknown) {
  if (typeof input !== "string" || input.length > 40) return null;
  let raw = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (raw.length === LENGTH + 2 && raw.startsWith("ND")) raw = raw.slice(2);
  if (raw.length !== LENGTH || [...raw].some(char => !ALPHABET.includes(char))) return null;
  return formatCode(raw);
}

// Cards are keyed by a hash of their code, so a code is never part of a document path or a log line.
export const giftCardId = (code: string) => createHash("sha256").update(`gift-card:${code}`).digest("hex");
export const giftCardRef = (db: Firestore, code: string) => db.collection("giftCards").doc(giftCardId(code));

const clean = (value: unknown, max: number) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Who a card is from and for, as typed on the purchase page or the owner's form.
export function parseGiftDetails(input: Record<string, unknown>, requirePurchaserEmail: boolean) {
  const from = (typeof input.purchaser === "object" && input.purchaser !== null ? input.purchaser : {}) as Record<string, unknown>;
  const to = (typeof input.recipient === "object" && input.recipient !== null ? input.recipient : {}) as Record<string, unknown>;
  const purchaser = { name: clean(from.name, 80), email: clean(from.email, 200).toLowerCase() };
  const recipient = { name: clean(to.name, 80), email: clean(to.email, 200).toLowerCase() };
  const message = typeof input.message === "string" ? input.message.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, 300) : "";
  const deliverTo = input.deliverTo === "recipient" ? "recipient" as const : "purchaser" as const;
  if (requirePurchaserEmail && (!purchaser.name || !EMAIL.test(purchaser.email))) throw new GiftCardError(400, "purchaser_required");
  if (purchaser.email && !EMAIL.test(purchaser.email)) throw new GiftCardError(400, "invalid_email");
  if (recipient.email && !EMAIL.test(recipient.email)) throw new GiftCardError(400, "invalid_email");
  if (deliverTo === "recipient" && (!recipient.name || !recipient.email)) throw new GiftCardError(400, "recipient_required");
  return { purchaser, recipient, message, deliverTo };
}

export function validAmount(value: unknown, max = MAX_CENTS) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= MIN_CENTS && value <= max && value % 100 === 0;
}

// Reads a card by code inside the caller's transaction. Call it before the transaction writes anything.
export async function readGiftCard(db: Firestore, tx: Transaction, codeInput: unknown) {
  const code = normalizeGiftCode(codeInput);
  if (!code) throw new GiftCardError(400, "gift_card_invalid");
  const ref = giftCardRef(db, code);
  const card = (await tx.get(ref)).data() as GiftCard | undefined;
  if (!card || card.code !== code) throw new GiftCardError(404, "gift_card_not_found");
  return { ref, card, code };
}

// Takes cents off a card, or puts them back when cents is negative, and records why.
// Refuses a void card, more than the balance, and a use already recorded under the same ID.
export function changeGiftCard(tx: Transaction, ref: DocumentReference, card: GiftCard, use: GiftCardUse) {
  if (!Number.isSafeInteger(use.cents) || use.cents === 0) throw new GiftCardError(400, "invalid_amount");
  if (card.redemptions.some(entry => entry.id === use.id)) return card;
  if (use.cents > 0 && card.status !== "active") throw new GiftCardError(409, "gift_card_void");
  if (use.cents > card.balanceCents) throw new GiftCardError(409, card.balanceCents ? "gift_card_short" : "gift_card_empty");
  if (card.balanceCents - use.cents > card.originalCents) throw new GiftCardError(409, "gift_card_overfilled");
  if (card.redemptions.length >= 200) throw new GiftCardError(409, "gift_card_full");
  const revised: GiftCard = { ...card, balanceCents: card.balanceCents - use.cents, redemptions: [...card.redemptions, use], updatedAt: use.at };
  tx.update(ref, { balanceCents: revised.balanceCents, redemptions: revised.redemptions, updatedAt: use.at });
  return revised;
}

// What a customer may see about a card from its code alone: never who bought it or what it paid for.
export function publicGiftCard(card: GiftCard) {
  return { code: card.code, status: card.status, originalCents: card.originalCents, balanceCents: card.balanceCents,
    recipientName: card.recipient.name, lastUsedAt: card.redemptions.filter(use => use.cents > 0).map(use => use.at).pop() ?? null };
}
