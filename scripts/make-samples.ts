// Writes synthetic test images to samples/ for the in-app parked test mode.
// Run: npx vite-node scripts/make-samples.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { buildCases, toCameraFrame } from '../tests/synth';
// @ts-expect-error plain JS helper
import { encodePng } from './png.mjs';

const W = 1280;
const H = 720;
mkdirSync('samples', { recursive: true });
for (const c of buildCases(W, H).cases) {
  const name = c.name.toLowerCase().replace(/\(.*?\)/g, '').trim().replace(/[^a-z0-9]+/g, '-');
  writeFileSync(`samples/synthetic-${name}.png`, encodePng(W, H, toCameraFrame(c.img, c.noise, 11)));
  console.log('samples/synthetic-' + name + '.png');
}
