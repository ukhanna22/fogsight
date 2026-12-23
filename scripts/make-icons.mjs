// Generates the app icons as PNG files with no dependencies.
// Design: dark sky, soft fog bands, a road with amber centre dashes.
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, pixel) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b] = pixel((x + 0.5) / size, (y + 0.5) / size);
      const i = y * (size * 4 + 1) + 1 + x * 4;
      raw[i] = r; raw[i + 1] = g; raw[i + 2] = b; raw[i + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const smooth = (e0, e1, x) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };

/** u, v in 0..1 over the artwork; `pad` shrinks it for maskable safe zones. */
function art(pad) {
  return (x, y) => {
    const u = (x - pad) / (1 - 2 * pad);
    const v = (y - pad) / (1 - 2 * pad);
    let c = [12, 16, 22];
    const horizon = 0.5;
    if (v > horizon) {
      const d = (v - horizon) / (1 - horizon); // 0 at horizon, 1 at bottom
      const half = 0.03 + d * 0.42;
      const inRoad = Math.abs(u - 0.5) < half;
      if (inRoad) {
        c = [44, 48, 56];
        const dash = Math.abs(u - 0.5) < 0.006 + d * 0.035 && Math.floor(Math.pow(d, 0.5) * 7) % 2 === 0;
        if (dash) c = [255, 176, 0];
        const edge = Math.abs(Math.abs(u - 0.5) - half) < 0.004 + d * 0.012;
        if (edge) c = [210, 214, 220];
      }
    }
    // Fog: strongest near the horizon, in soft bands.
    const fog = Math.exp(-Math.pow((v - 0.47) / 0.16, 2)) * 0.85 + Math.exp(-Math.pow((v - 0.3) / 0.07, 2)) * 0.25;
    c = mix(c, [196, 202, 210], Math.min(0.9, fog) * smooth(-0.2, 0.2, 0.5 - Math.abs(u - 0.5)) + 0.05);
    return c.map((n) => Math.round(Math.min(255, Math.max(0, n))));
  };
}

mkdirSync('public/icons', { recursive: true });
const out = [
  ['icon-192.png', 192, 0],
  ['icon-512.png', 512, 0],
  ['icon-maskable-512.png', 512, 0.1],
  ['apple-touch-icon.png', 180, 0],
  ['favicon-32.png', 32, 0],
];
for (const [name, size, pad] of out) writeFileSync('public/icons/' + name, png(size, art(pad)));
console.log('icons written:', out.map((o) => o[0]).join(', '));
