// Builds the admin PWA icons from the traced ND monogram (assets/images/nd-monogram.svg).
// Run with `node tools/build-admin-icons.mjs`; the PNGs it writes are committed under public/admin/icons/.
//
// - Maskable icons fill the whole square with the brand background. The monogram sits inside the
//   central 80% safe zone, so Android can crop it to a circle, squircle or rounded square cleanly.
// - "any" icons are a rounded square with the same art, for desktop installs and the launch splash.
import { mkdirSync, readFileSync } from "node:fs";
import sharp from "sharp";

const out = "public/admin/icons";
mkdirSync(out, { recursive: true });
const monogram = readFileSync("assets/images/nd-monogram.svg", "utf8");
const [, , , vbWidth, vbHeight] = monogram.match(/viewBox="([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+)"/).map(Number);
const path = monogram.match(/<path[^>]*\/>/)[0];
const viewBox = monogram.match(/viewBox="([^"]+)"/)[1];

function art(size, { logoWidth, radius = 0 }) {
  const width = size * logoWidth;
  const height = width * vbHeight / vbWidth;
  const x = (size - width) / 2;
  // Optical centre: the D's bowl reads heavier low, so nudge the mark up slightly.
  const y = (size - height) / 2 - size * 0.01;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <defs>
    <radialGradient id="glow" cx="22%" cy="12%" r="95%">
      <stop offset="0" stop-color="#4a2a9e"/>
      <stop offset=".55" stop-color="#1a1236"/>
      <stop offset="1" stop-color="#0a0912"/>
    </radialGradient>
  </defs>
  <rect width="${size}" height="${size}" rx="${radius}" fill="url(#glow)"/>
  <rect x="${size * 0.3}" y="${size * 0.79}" width="${size * 0.4}" height="${size * 0.014}" rx="${size * 0.007}" fill="#e4bb5c"/>
  <svg x="${x}" y="${y}" width="${width}" height="${height}" viewBox="${viewBox}">${path}</svg>
</svg>`;
}

const jobs = [
  // Maskable: safe zone is a circle of radius 40%, so the mark stays within ~56% of the width.
  ["maskable-512.png", 512, { logoWidth: 0.54 }],
  ["maskable-192.png", 192, { logoWidth: 0.54 }],
  ["icon-512.png", 512, { logoWidth: 0.62, radius: 512 * 0.22 }],
  ["icon-192.png", 192, { logoWidth: 0.62, radius: 192 * 0.22 }],
  ["apple-touch-icon-180.png", 180, { logoWidth: 0.6 }],
];
for (const [name, size, options] of jobs) {
  await sharp(Buffer.from(art(size, options))).png({ compressionLevel: 9 }).toFile(`${out}/${name}`);
  console.log(`${out}/${name}`);
}
// Stripe Checkout branding and older links use this path.
await sharp(Buffer.from(art(512, { logoWidth: 0.54 }))).png({ compressionLevel: 9 }).toFile("public/admin/appointment-icon-512.png");
