// Reads a receipt with Claude: a photo of a paper receipt, a screenshot of an Amazon order, a PDF invoice, or
// pasted text. Returns the store, date, total, tax and each item with a suggested category.
// The API key is pasted once in the admin app (Expenses > Settings) and kept in a Firestore document that no
// browser can read (firestore.rules denies everything not listed).
import Anthropic from "@anthropic-ai/sdk";
import type { Firestore } from "firebase-admin/firestore";
import { CATEGORIES, CATEGORY_KEYS, ExpenseError, type ReceiptReading } from "./expense-model";

const MODEL = "claude-opus-5-5";
export const aiKeyRef = (db: Firestore) => db.collection("privateSettings").doc("anthropic");

export async function anthropicKey(db: Firestore): Promise<string | null> {
  if (process.env.FUNCTIONS_EMULATOR === "true" && process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY;
  const key = (await aiKeyRef(db).get()).get("apiKey");
  return typeof key === "string" && key.startsWith("sk-ant-") ? key : null;
}

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["is_receipt", "vendor", "date", "total", "tax", "items", "confidence", "unsure_about"],
  properties: {
    is_receipt: { type: "boolean", description: "False if this isn't a receipt, order confirmation or bill." },
    vendor: { type: "string", description: "Store or company, short, like \"Amazon\", \"Lowe's\", \"Chemical Guys\"." },
    date: { anyOf: [{ type: "string" }, { type: "null" }], description: "Purchase or order date as YYYY-MM-DD, or null if none is shown." },
    total: { type: "number", description: "Total actually paid in dollars, after discounts, shipping and tax." },
    tax: { type: "number", description: "Sales tax in dollars, 0 if none is shown." },
    items: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["description", "amount", "category"],
        properties: {
          description: { type: "string", description: "Short plain name of the item, like \"Microfiber towels, 24 pack\"." },
          amount: { type: "number", description: "Price for this line in dollars before tax (quantity times unit price)." },
          category: { type: "string", enum: CATEGORY_KEYS },
        },
      },
    },
    confidence: { type: "string", enum: ["high", "low"] },
    unsure_about: { type: "string", description: "One short sentence on what to double check when confidence is low, else empty." },
  },
} as const;

const SYSTEM = `You read receipts for Nieman's Detailing, a one-person mobile car detailing business in Asheville, NC. The owner drives to customers' homes in his own vehicle and claims mileage at the IRS standard rate.

Pull out the store, purchase date, total paid, sales tax and every line item, and pick a category for each item:
${CATEGORY_KEYS.map(key => `- ${key}: ${CATEGORIES[key].label}. ${CATEGORIES[key].hint}.`).join("\n")}

Guidance:
- Detailing chemicals, soaps, polish, sealants, towels, pads, brushes, buckets, spray bottles, hoses and small tools are supplies.
- Gas, oil changes, tires and car washes for the work vehicle are vehicle, because mileage covers them.
- Food at a restaurant is meals. Groceries, clothes, toys, home goods and anything that isn't plausibly for a detailing business are personal.
- An Amazon or other online order screenshot is a receipt. Use the order date and the order total. List each product; ignore "buy again" suggestions and ads.
- Shipping, fees and discounts are not items; they are reflected in the total.
- Use confidence "low" when the image is blurry or cut off, the total is unclear, or you had to guess at a business vs personal split. Say what to check in unsure_about.`;

export type ReceiptInput = { kind: "image"; mediaType: "image/jpeg" | "image/png" | "image/webp" | "image/gif"; base64: string }
  | { kind: "pdf"; base64: string } | { kind: "text"; text: string };

export async function readReceipt(db: Firestore, input: ReceiptInput, today: string): Promise<ReceiptReading> {
  const apiKey = await anthropicKey(db);
  if (!apiKey) throw new ExpenseError(409, "ai_not_configured");
  const client = new Anthropic({ apiKey, timeout: 90_000, maxRetries: 2 });
  const source: Anthropic.Beta.BetaContentBlockParam = input.kind === "image"
    ? { type: "image", source: { type: "base64", media_type: input.mediaType, data: input.base64 } }
    : input.kind === "pdf" ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: input.base64 } }
      : { type: "text", text: `<receipt_text>\n${input.text.slice(0, 20_000)}\n</receipt_text>` };
  let response: Anthropic.Beta.BetaMessage;
  try {
    response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 8000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA as unknown as Record<string, unknown> } },
      system: SYSTEM,
      messages: [{ role: "user", content: [source, { type: "text", text: `Today is ${today}. Read this receipt.` }] }],
    });
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) throw new ExpenseError(409, "ai_key_rejected");
    if (error instanceof Anthropic.BadRequestError) throw new ExpenseError(422, "receipt_unreadable");
    if (error instanceof Anthropic.RateLimitError) throw new ExpenseError(503, "ai_busy");
    throw new ExpenseError(502, "ai_unavailable");
  }
  if (response.stop_reason === "refusal") throw new ExpenseError(422, "receipt_unreadable");
  const textBlock = response.content.find((block): block is Anthropic.Beta.BetaTextBlock => block.type === "text");
  try {
    const reading = JSON.parse(textBlock?.text ?? "") as ReceiptReading;
    if (typeof reading !== "object" || reading === null || !Array.isArray(reading.items)) throw new Error("shape");
    return reading;
  } catch {
    throw new ExpenseError(422, "receipt_unreadable");
  }
}

// A quick call that proves a pasted key works before it's saved.
export async function checkKey(apiKey: string) {
  const client = new Anthropic({ apiKey, timeout: 20_000, maxRetries: 1 });
  try {
    await client.models.retrieve(MODEL);
    return true;
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) return false;
    throw new ExpenseError(502, "ai_unavailable");
  }
}
