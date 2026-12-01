// Unit checks for gift card codes, details and the printable PDF. Run: node scripts/test-gift-cards.mjs [outDir]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { newGiftCode, normalizeGiftCode, giftCardId, parseGiftDetails, validAmount, changeGiftCard, GiftCardError, MIN_CENTS, MAX_CENTS } = require('../functions/lib/gift-card-model.js');
const { giftCardPdf } = require('../functions/lib/gift-card-pdf.js');

// Codes.
const codes = new Set(Array.from({ length: 2000 }, () => newGiftCode()));
assert.equal(codes.size, 2000, 'codes are unique');
for (const code of [...codes].slice(0, 50)) {
  assert.match(code, /^ND-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
  assert.equal(normalizeGiftCode(code), code);
  assert.equal(normalizeGiftCode(code.toLowerCase().replace(/-/g, ' ')), code, 'lower case with spaces');
  assert.equal(normalizeGiftCode(code.slice(3).replace(/-/g, '')), code, 'without the ND prefix or dashes');
}
assert.equal(normalizeGiftCode('ND-7KQ4-M2XZ-9AB0'), null, 'zero is never in a code');
assert.equal(normalizeGiftCode('ND-7KQ4-M2XZ'), null);
assert.equal(normalizeGiftCode(42), null);
assert.equal(normalizeGiftCode('x'.repeat(100)), null);
assert.match(giftCardId('ND-7KQ4-M2XZ-9AB3'), /^[a-f0-9]{64}$/);
assert.notEqual(giftCardId('ND-7KQ4-M2XZ-9AB3'), giftCardId('ND-7KQ4-M2XZ-9AB4'));

// Amounts.
assert.ok(validAmount(5000) && validAmount(MIN_CENTS) && validAmount(MAX_CENTS));
assert.ok(!validAmount(MIN_CENTS - 100) && !validAmount(MAX_CENTS + 100) && !validAmount(5050) && !validAmount('5000'));
assert.ok(validAmount(250000, 500000), 'the owner can issue bigger cards');

// Details.
const rejects = (input, code, requireEmail = true) =>
  assert.throws(() => parseGiftDetails(input, requireEmail), error => error instanceof GiftCardError && error.code === code, code);
const good = parseGiftDetails({ purchaser: { name: ' Alex  Smith ', email: 'Alex@Example.com' }, recipient: { name: 'Sam' }, message: 'Merry\r\n\n\n\nChristmas!' }, true);
assert.deepEqual(good, { purchaser: { name: 'Alex Smith', email: 'alex@example.com' }, recipient: { name: 'Sam', email: '' }, message: 'Merry\n\nChristmas!', deliverTo: 'purchaser' });
rejects({ purchaser: { name: 'Alex' } }, 'purchaser_required');
rejects({ purchaser: { name: 'Alex', email: 'a@b.co' }, deliverTo: 'recipient', recipient: { name: 'Sam' } }, 'recipient_required');
rejects({ purchaser: { name: 'Alex', email: 'a@b.co' }, recipient: { name: 'Sam', email: 'nope' } }, 'invalid_email');
assert.equal(parseGiftDetails({}, false).purchaser.name, '', 'owner-issued cards can skip names');

// Balance changes.
const writes = [];
const tx = { update: (ref, data) => writes.push(data) };
const card = { code: 'ND-7KQ4-M2XZ-9AB3', status: 'active', originalCents: 10000, balanceCents: 10000, redemptions: [] };
const used = changeGiftCard(tx, null, card, { id: 'a', at: 1, by: 'x', cents: 3000, kind: 'manual', ref: null, label: 'x' });
assert.equal(used.balanceCents, 7000);
assert.equal(changeGiftCard(tx, null, used, { id: 'a', at: 2, by: 'x', cents: 3000, kind: 'manual', ref: null, label: 'x' }), used, 'the same use is recorded once');
assert.throws(() => changeGiftCard(tx, null, used, { id: 'b', at: 2, by: 'x', cents: 7001, kind: 'manual', ref: null, label: 'x' }), { code: 'gift_card_short' });
assert.throws(() => changeGiftCard(tx, null, used, { id: 'c', at: 2, by: 'x', cents: -3001, kind: 'restore', ref: null, label: 'x' }), { code: 'gift_card_overfilled' });
assert.throws(() => changeGiftCard(tx, null, { ...used, status: 'void' }, { id: 'd', at: 2, by: 'x', cents: 100, kind: 'manual', ref: null, label: 'x' }), { code: 'gift_card_void' });
assert.equal(changeGiftCard(tx, null, { ...used, status: 'void' }, { id: 'e', at: 2, by: 'x', cents: -3000, kind: 'restore', ref: null, label: 'x' }).balanceCents, 10000, 'a reversal can go back on a void card');
assert.equal(writes.length, 2);

// PDF.
const base = { ...card, purchaser: { name: 'Alex Smith', email: 'alex@example.com' }, recipient: { name: 'Sam Rivers', email: '' },
  message: 'Merry Christmas! Treat the truck to a full detail before the in-laws visit.', deliverTo: 'purchaser', source: 'online',
  sale: { method: 'stripe', reference: '' }, note: '', createdAt: 0, createdBy: 'x', updatedAt: 0 };
const pdfs = {
  'gift-card.pdf': await giftCardPdf(base),
  'gift-card-partly-used.pdf': await giftCardPdf({ ...base, balanceCents: 4250, message: '', recipient: { name: '', email: '' } }),
  'gift-card-long-names.pdf': await giftCardPdf({ ...base, purchaser: { name: 'A'.repeat(80), email: '' }, recipient: { name: 'B'.repeat(80), email: '' }, message: 'M'.repeat(300), originalCents: 100000, balanceCents: 100000 }),
};
for (const [name, pdf] of Object.entries(pdfs)) {
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-', name);
  assert.ok(pdf.length > 5000 && pdf.length < 400_000, `${name} size ${pdf.length}`);
  assert.equal((pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length, 1, `${name} is one page`);
}
const outDir = process.argv[2];
if (outDir) {
  mkdirSync(outDir, { recursive: true });
  for (const [name, pdf] of Object.entries(pdfs)) writeFileSync(path.join(outDir, name), pdf);
}
console.log('Gift card unit checks passed.');
