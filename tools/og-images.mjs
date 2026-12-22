// Builds the link-preview images (og:image) in assets/images/og: a collage of real work photos with
// a dark card naming the page, such as "Your appointment". 1200x630, the size every app expects.
// The text sits in the middle third, so apps that crop previews to a square still show it.
//
//   CHROME_PATH="C:/Program Files/Google/Chrome/Application/chrome.exe" node tools/og-images.mjs [name]
//
// Needs puppeteer-core and a local Chrome. The JPGs are committed, so CI doesn't run this.
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import puppeteer from "puppeteer-core";

export const cards = {
  default: { title: "Mobile detailing in Asheville", sub: "At your home or office" },
  appointment: { title: "Your appointment", sub: "Details, changes and payment" },
  maintenance: { title: "Monthly maintenance", sub: "Keep it looking like day one" },
  invoice: { title: "Your invoice", sub: "Pay online in a minute" },
  account: { title: "Your appointments" },
  book: { title: "Book your detail" },
  quote: { title: "Get your price", sub: "Free quote by text" },
  "ceramic-quote": { title: "Ceramic coating quote" },
  "gift-cards": { title: "Gift cards" },
  faq: { title: "Questions, answered" },
  "the-works": { title: "The Works full detail" },
  "quick-once-over": { title: "Quick Once Over" },
  "maintenance-wash": { title: "Maintenance Wash" },
  "maintenance-detail": { title: "Maintenance Detail" },
  "engine-bay-detail": { title: "Engine bay detail" },
  "ceramic-coating": { title: "Ceramic coating" },
  "paint-correction-polishing": { title: "Paint correction" },
  "headlight-restoration": { title: "Headlight restoration" },
  "hard-water-spot-removal": { title: "Hard water spot removal" },
  "metal-polishing": { title: "Metal polishing" },
  "new-car-decontamination-protection": { title: "New car protection" },
  "odor-removal": { title: "Odor removal" },
  "overspray-removal": { title: "Overspray removal" },
  "trim-restoration": { title: "Trim restoration" },
  asheville: { title: "Mobile detailing in Asheville", sub: "At your home or office" },
  arden: { title: "Mobile detailing in Arden", sub: "At your home or office" },
  fletcher: { title: "Mobile detailing in Fletcher", sub: "At your home or office" },
  weaverville: { title: "Mobile detailing in Weaverville", sub: "At your home or office" },
  hendersonville: { title: "Mobile detailing in Hendersonville", sub: "At your home or office" },
  "black-mountain": { title: "Mobile detailing in Black Mountain", sub: "At your home or office" },
};

const root = path.resolve("assets/images");
const photo = file => pathToFileURL(path.join(root, file)).href;
const photos = [
  "carpics/red-e30.jpg", "carpics/srv_pics/rx7-foam.jpeg", "carpics/g-wagen.jpg",
  "carpics/srv_pics/red-wrx.png", "carpics/floor_after_1080.jpg", "carpics/srv_pics/tesla.jpg",
].map(photo);
const logo = photo("ND-logo-white-transparentbg-horizontal.png");
const escape = value => value.replace(/[&<>"]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]);

const page = ({ title, sub = "Mobile detailing · Asheville, NC" }) => `<!doctype html><html><head>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Archivo:wght@700&family=Inter:wght@500&display=block" rel="stylesheet">
<style>
  * { box-sizing: border-box; margin: 0; }
  body { width: 1200px; height: 630px; background: #0b0a10; overflow: hidden; }
  .grid { position: absolute; inset: 0; display: grid; grid-template-columns: repeat(3, 1fr); grid-template-rows: repeat(2, 1fr); gap: 6px; }
  .grid img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .card { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); width: 600px;
    padding: 44px 40px 40px; border-radius: 24px; background: rgba(13, 11, 20, 0.94);
    border: 1px solid rgba(232, 224, 255, 0.16); box-shadow: 0 24px 60px rgba(0, 0, 0, 0.5); text-align: center; }
  .card img { height: 40px; width: auto; display: block; margin: 0 auto 28px; }
  h1 { font: 700 60px/1.04 Archivo, sans-serif; color: #f5f2fb; letter-spacing: -0.01em; text-wrap: balance; }
  p { margin-top: 18px; font: 500 24px/1.3 Inter, sans-serif; color: #b9b3c9; }
</style></head><body>
<div class="grid">${photos.map(src => `<img src="${src}" alt="">`).join("")}</div>
<div class="card"><img src="${logo}" alt=""><h1>${escape(title)}</h1><p>${escape(sub)}</p></div>
</body></html>`;

const executablePath = process.env.CHROME_PATH;
if (!executablePath) throw new Error("Set CHROME_PATH to a local Chrome.");
const only = process.argv[2];
const out = path.resolve("assets/images/og");
mkdirSync(out, { recursive: true });
const browser = await puppeteer.launch({ executablePath, headless: "new", args: ["--allow-file-access-from-files"] });
const tab = await browser.newPage();
await tab.setViewport({ width: 1200, height: 630 });
for (const [name, card] of Object.entries(cards)) {
  if (only && name !== only) continue;
  const file = path.join(tmpdir(), `og-${name}.html`);
  writeFileSync(file, page(card));
  await tab.goto(pathToFileURL(file).href, { waitUntil: "networkidle0" });
  await tab.evaluate(() => document.fonts.ready);
  await tab.screenshot({ path: path.join(out, `${name}.jpg`), type: "jpeg", quality: 84 });
  console.log("og", name);
}
await browser.close();
