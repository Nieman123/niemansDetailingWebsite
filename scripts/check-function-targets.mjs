// Fails when a Cloud Function exported from functions/index.ts is missing from a deploy workflow's --only list.
// Deploys use `firebase deploy --only <targets>`, so a function left off the list is built but never goes live.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const source = readFileSync(new URL("../functions/index.ts", import.meta.url), "utf8");
const exported = [...source.matchAll(/^export const (\w+)\s*=/gm)].map(match => match[1]);
assert.ok(exported.length > 0, "No exported functions found in functions/index.ts");

// Functions a workflow leaves out on purpose, and why.
const skipped = {
  "deploy-staging.yaml": {
    notifyAppointmentBooked: "Telegram is off in staging",
    notifyLeadAddonUpdate: "Telegram is off in staging",
    salesTaxReminders: "Telegram is off in staging",
  },
  "deploy.yaml": {},
};

const problems = [];
for (const [workflow, allowed] of Object.entries(skipped)) {
  const text = readFileSync(new URL(`../.github/workflows/${workflow}`, import.meta.url), "utf8");
  const targets = new Set([...text.matchAll(/functions:(\w+)/g)].map(match => match[1]));
  for (const name of exported) {
    if (!targets.has(name) && !allowed[name]) problems.push(`${workflow} never deploys ${name}. Add functions:${name} to its --only targets.`);
  }
  for (const name of targets) {
    if (!exported.includes(name)) problems.push(`${workflow} deploys functions:${name}, which functions/index.ts doesn't export.`);
  }
}
if (problems.length) {
  for (const problem of problems) console.error(`::error::${problem}`);
  process.exit(1);
}
console.log(`All ${exported.length} exported functions are in the deploy lists.`);
