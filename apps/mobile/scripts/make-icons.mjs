// Draws the app's icons and splash image from the web app's favicon (apps/web/public/favicon.svg):
// a padlock with three dots on a teal tile. No dependencies: the shapes are drawn with signed
// distance functions, 4x4 supersampled, and written as PNG with node:zlib.
//
//   node apps/mobile/scripts/make-icons.mjs
//
// Writes into apps/mobile/assets/images. Keep the colours in step with the favicon and app.config.ts.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

export const TEAL = [0x1f, 0x5c, 0x52, 255];
const LIGHT = [0xe8, 0xf1, 0xee, 255];
const WHITE = [255, 255, 255, 255];
const NONE = [0, 0, 0, 0];

// The favicon's shapes, in its 32x32 units.
const roundRect = (x, y, w, h, r) => (px, py) => {
  const qx = Math.abs(px - (x + w / 2)) - (w / 2 - r);
  const qy = Math.abs(py - (y + h / 2)) - (h / 2 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r <= 0;
};
const circle = (cx, cy, r) => (px, py) => Math.hypot(px - cx, py - cy) <= r;
// Shackle: the path M11 14 v-2.5 a5 5 0 0 1 10 0 V14, stroked 3 wide.
const shackle = (px, py) => {
  const half = 1.5;
  if (py <= 11.5) return Math.abs(Math.hypot(px - 16, py - 11.5) - 5) <= half;
  if (py > 14) return false;
  return Math.abs(px - 11) <= half || Math.abs(px - 21) <= half;
};
const body = roundRect(7, 14, 18, 12, 3);
const dots = [circle(11.5, 20, 1.8), circle(16, 20, 1.8), circle(20.5, 20, 1.8)];
const inDot = (x, y) => dots.some((d) => d(x, y));

/**
 * The colour at a point in favicon units. `tile`: what is behind the padlock (a shape test and a
 * colour, or null for transparent); `lock` and `dot` colours; NONE for `dot` punches holes.
 */
function painter({ tile, lock, dot }) {
  return (x, y) => {
    if (body(x, y)) return inDot(x, y) ? dot : lock;
    if (shackle(x, y)) return lock;
    if (tile && tile.inside(x, y)) return tile.color;
    return NONE;
  };
}

/** Renders `paint` into a width x height RGBA image; pixel centre p maps to unit (p - origin) / scale. */
function render(width, height, { scale, originX, originY }, paint) {
  const ss = 4;
  const out = Buffer.alloc(width * height * 4);
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const ux = (px + (sx + 0.5) / ss - originX) / scale;
          const uy = (py + (sy + 0.5) / ss - originY) / scale;
          const c = paint(ux, uy);
          const al = c[3] / 255;
          r += c[0] * al; g += c[1] * al; b += c[2] * al; a += al;
        }
      }
      const i = (py * width + px) * 4;
      const n = ss * ss;
      out[i + 3] = Math.round((a / n) * 255);
      if (a > 0) {
        out[i] = Math.round(r / a);
        out[i + 1] = Math.round(g / a);
        out[i + 2] = Math.round(b / a);
      }
    }
  }
  return out;
}

function png(width, height, rgba) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Places the favicon's centre (16, 16) at the image centre, `scale` pixels per unit.
const centred = (size, scale) => ({ scale, originX: size / 2 - 16 * scale, originY: size / 2 - 16 * scale });

const square = () => true;
const images = {
  // Full-bleed: stores and launchers apply their own mask.
  "icon.png": [1024, 1024, centred(1024, 32), painter({ tile: { inside: square, color: TEAL }, lock: LIGHT, dot: TEAL })],
  // Adaptive icon (108 units, 72 visible): the favicon's 32 units fill the visible circle's width.
  "android-icon-foreground.png": [512, 512, centred(512, ((512 * 72) / 108) / 32), painter({ tile: null, lock: LIGHT, dot: TEAL })],
  "android-icon-background.png": [512, 512, centred(512, 16), painter({ tile: { inside: square, color: TEAL }, lock: TEAL, dot: TEAL })],
  // Themed icons use only the alpha: the dots are holes.
  "android-icon-monochrome.png": [432, 432, centred(432, ((432 * 72) / 108) / 32), painter({ tile: null, lock: WHITE, dot: NONE })],
  // Splash: the padlock alone, cropped to units x 6..26, y 4.5..26.5, on the teal splash background.
  "splash-icon.png": [400, 440, { scale: 20, originX: -6 * 20, originY: -4.5 * 20 }, painter({ tile: null, lock: LIGHT, dot: TEAL })],
};

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "assets", "images");
for (const [name, [w, h, place, paint]] of Object.entries(images)) {
  writeFileSync(join(dir, name), png(w, h, render(w, h, place, paint)));
  console.log(`${name} ${w}x${h}`);
}
