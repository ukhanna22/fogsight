/**
 * Synthetic road scenes and fog: I = J * t + A * (1 - t), t = exp(-beta * d),
 * beta = 3.912 / V (V = meteorological visibility in metres). Deterministic
 * (seeded) so tests are repeatable. Shared by the Node and GPU tests.
 */
export interface LinImage {
  w: number;
  h: number;
  /** Linear RGB, top row first. */
  rgb: Float32Array;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gaussian(r: () => number): number {
  const u = Math.max(1e-12, r());
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
}

export const linToSrgb = (c: number) => {
  c = Math.min(1, Math.max(0, c));
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
};
export const srgbToLin = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));

export interface Scene {
  J: LinImage;
  depth: Float32Array;
  /** Pixel boxes of the car's red tail lights (x0, y0, x1, y1). */
  tailLights: [number, number, number, number][];
  /** Pixel boxes of oncoming headlights (night scene only). */
  headLights: [number, number, number, number][];
}

/** A day road scene: sky, grass, road with lane markings, a car ahead, a sign and trees. */
export function roadScene(w: number, h: number, night = false): Scene {
  const rgb = new Float32Array(w * h * 3);
  const depth = new Float32Array(w * h);
  const h0 = Math.round(h * 0.42);
  const f = w * 0.8;
  const camH = 1.3;
  const set = (x: number, y: number, c: [number, number, number], d: number) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = y * w + x;
    rgb[i * 3] = c[0];
    rgb[i * 3 + 1] = c[1];
    rgb[i * 3 + 2] = c[2];
    depth[i] = d;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (y < h0) {
        const v = y / h0;
        set(x, y, [0.45 + 0.15 * v, 0.55 + 0.13 * v, 0.75 + 0.05 * v], 1000);
        continue;
      }
      const dy = y - h0 + 0.5;
      const d = Math.min(1000, (f * camH) / dy);
      const halfRoad = (f * 3.6) / d; // 7.2 m wide road
      const dx = x - w / 2;
      let c: [number, number, number] = [0.03 + 0.01 * (x / w), 0.07, 0.02]; // grass with a gentle gradient
      if (Math.abs(dx) < halfRoad) {
        c = [0.06, 0.06, 0.065];
        const lineW = Math.max(0.6, (f * 0.12) / d);
        if (Math.abs(dx) < lineW && Math.floor(d / 6) % 2 === 0) c = [0.55, 0.55, 0.52];
        if (Math.abs(Math.abs(dx) - halfRoad) < lineW) c = [0.5, 0.5, 0.48];
      }
      set(x, y, c, d);
    }
  }
  const boxAt = (cxM: number, dM: number, wM: number, hM: number, yOffM: number, c: [number, number, number]) => {
    const cx = w / 2 + (f * cxM) / dM;
    const yBase = h0 + (f * camH) / dM - (f * yOffM) / dM;
    const pw = (f * wM) / dM;
    const ph = (f * hM) / dM;
    const x0 = Math.round(cx - pw / 2);
    const x1 = Math.round(cx + pw / 2);
    const y0 = Math.round(yBase - ph);
    const y1 = Math.round(yBase);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) set(x, y, c, dM);
    return [x0, y0, x1, y1] as [number, number, number, number];
  };
  // Trees (dark blobs) far away on both sides.
  // Far to near, so nearer trees are drawn on top.
  for (const [cx, d] of [[-12, 120], [10, 90], [-9, 70], [13, 60]] as const) {
    const px = w / 2 + (f * cx) / d;
    const py = h0 + (f * camH) / d - (f * 4) / d;
    const r = (f * 2.5) / d;
    for (let y = Math.floor(py - r); y < py + r; y++)
      for (let x = Math.floor(px - r); x < px + r; x++) if ((x - px) ** 2 + (y - py) ** 2 < r * r) set(x, y, [0.02, 0.05, 0.02], d);
    boxAt(cx, d, 0.5, 2.6, 0, [0.04, 0.03, 0.02]);
  }
  // Sign on a pole.
  boxAt(5.5, 25, 0.12, 2.2, 0, [0.2, 0.2, 0.2]);
  boxAt(5.5, 25, 1.2, 0.9, 2.0, [0.7, 0.5, 0.02]);
  // Car ahead, with tail lights.
  boxAt(0, 40, 1.8, 1.4, 0.15, [0.03, 0.05, 0.12]);
  const tailLights = [boxAt(-0.65, 40, 0.3, 0.18, 0.8, [0.9, 0.03, 0.02]), boxAt(0.65, 40, 0.3, 0.18, 0.8, [0.9, 0.03, 0.02])];
  const headLights: [number, number, number, number][] = [];
  if (night) {
    for (let i = 0; i < w * h * 3; i++) rgb[i] *= 0.04; // unlit night scene
    for (const b of tailLights) for (let y = b[1]; y < b[3]; y++) for (let x = b[0]; x < b[2]; x++) set(x, y, [0.9, 0.03, 0.02], 40);
    // Own headlight beam lights the near road.
    for (let y = Math.round(h * 0.7); y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const k = 1 + 3 * ((y - h * 0.7) / (h * 0.3));
        for (let c = 0; c < 3; c++) rgb[i * 3 + c] = Math.min(1, rgb[i * 3 + c] * k * 6);
      }
    // Oncoming car: two headlights in the left lane at 60 m.
    for (const cx of [-2.6, -4.2]) headLights.push(boxAt(cx, 60, 0.35, 0.35, 0.7, [1, 1, 0.95]));
  }
  return { J: { w, h, rgb }, depth, tailLights, headLights };
}

/**
 * Applies homogeneous fog of visibility V metres (Infinity = clear). Tail
 * lights are emitters, about 4x brighter than the 0..1 scene range, so they
 * are attenuated from that radiance and then clipped like a camera would.
 */
export function addFog(s: Scene, visibilityM: number, A: [number, number, number] = [0.8, 0.81, 0.83]): LinImage {
  const { w, h, rgb } = s.J;
  const out = new Float32Array(rgb.length);
  const beta = isFinite(visibilityM) ? 3.912 / visibilityM : 0;
  const emitter = new Uint8Array(w * h);
  for (const [x0, y0, x1, y1] of s.tailLights) for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (x >= 0 && y >= 0 && x < w && y < h) emitter[y * w + x] = 1;
  for (let i = 0; i < w * h; i++) {
    const t = Math.exp(-beta * s.depth[i]);
    const k = emitter[i] && isFinite(visibilityM) ? 4 : 1;
    for (let c = 0; c < 3; c++) out[i * 3 + c] = Math.min(1, rgb[i * 3 + c] * k * t + A[c] * (1 - t));
  }
  return { w, h, rgb: out };
}

/** Adds glow around light sources (forward scattering in fog), linear additive. */
export function addGlow(img: LinImage, boxes: [number, number, number, number][], radius: number, strength: number): void {
  const { w, h, rgb } = img;
  for (const b of boxes) {
    const cx = (b[0] + b[2]) / 2;
    const cy = (b[1] + b[3]) / 2;
    const R = radius * 9; // far enough that the cut-off is invisible (exp(-9))
    for (let y = Math.max(0, Math.floor(cy - R)); y < Math.min(h, cy + R); y++)
      for (let x = Math.max(0, Math.floor(cx - R)); x < Math.min(w, cx + R); x++) {
        const g = strength * Math.exp(-Math.hypot(x - cx, y - cy) / radius);
        const i = y * w + x;
        for (let c = 0; c < 3; c++) rgb[i * 3 + c] = Math.min(1, rgb[i * 3 + c] + g);
      }
  }
}

/** Redraws boxes on top (light sources are not attenuated as much as the scene). */
export function paint(img: LinImage, boxes: [number, number, number, number][], c: [number, number, number]): void {
  for (const b of boxes)
    for (let y = b[1]; y < b[3]; y++)
      for (let x = b[0]; x < b[2]; x++) {
        if (x < 0 || y < 0 || x >= img.w || y >= img.h) continue;
        const i = y * img.w + x;
        img.rgb.set(c, i * 3);
      }
}

/** Near-uniform white frame (camera facing a fog wall). */
export function whiteFrame(w: number, h: number): LinImage {
  const rgb = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const v = 0.86 + 0.01 * (y / h);
      rgb.set([v, v, v * 1.01], (y * w + x) * 3);
    }
  return { w, h, rgb };
}

export function solid(w: number, h: number, v: number): LinImage {
  return { w, h, rgb: new Float32Array(w * h * 3).fill(v) };
}

/** Camera simulation: sRGB 8-bit RGBA, top row first, with Gaussian sensor noise (sigma in 0..255 units). */
export function toCameraFrame(img: LinImage, noiseSigma255: number, seed = 1): Uint8ClampedArray {
  const r = mulberry32(seed);
  const out = new Uint8ClampedArray(img.w * img.h * 4);
  for (let i = 0; i < img.w * img.h; i++) {
    const n = noiseSigma255 ? gaussian(r) * noiseSigma255 : 0; // luminance-like noise
    for (let c = 0; c < 3; c++) {
      const chroma = noiseSigma255 ? gaussian(r) * noiseSigma255 * 0.3 : 0;
      out[i * 4 + c] = Math.round(linToSrgb(img.rgb[i * 3 + c]) * 255 + n + chroma);
    }
    out[i * 4 + 3] = 255;
  }
  return out;
}

/**
 * CPU version of the GPU statistics pass (block means + Laplacian noise
 * probe), returning bytes in GL order (bottom row first) for decodeStats().
 */
export function cellsFromFrame(frame: Uint8ClampedArray, w: number, h: number, cw = 64, ch = 36): Uint8Array {
  const lin = new Float32Array(256);
  for (let i = 0; i < 256; i++) lin[i] = srgbToLin(i / 255);
  const sl = (x: number, y: number) => {
    x = Math.min(w - 1, Math.max(0, x));
    y = Math.min(h - 1, Math.max(0, y));
    const i = (y * w + x) * 4;
    return Math.sqrt(0.2126 * lin[frame[i]] + 0.7152 * lin[frame[i + 1]] + 0.0722 * lin[frame[i + 2]]);
  };
  const out = new Uint8Array(cw * ch * 4);
  for (let cy = 0; cy < ch; cy++)
    for (let cx = 0; cx < cw; cx++) {
      const x0 = Math.floor((cx * w) / cw);
      const x1 = Math.floor(((cx + 1) * w) / cw);
      const y0 = Math.floor((cy * h) / ch);
      const y1 = Math.floor(((cy + 1) * h) / ch);
      const s = [0, 0, 0];
      let n = 0;
      for (let y = y0; y < y1; y++)
        for (let x = x0; x < x1; x++) {
          const i = (y * w + x) * 4;
          s[0] += lin[frame[i]];
          s[1] += lin[frame[i + 1]];
          s[2] += lin[frame[i + 2]];
          n++;
        }
      let lap = 0;
      for (const fy of [0.25, 0.75])
        for (const fx of [0.25, 0.75]) {
          const x = Math.floor(x0 + (x1 - x0) * fx);
          const y = Math.floor(y0 + (y1 - y0) * fy);
          lap += Math.abs(4 * sl(x, y) - sl(x + 1, y) - sl(x - 1, y) - sl(x, y + 1) - sl(x, y - 1));
        }
      const o = ((ch - 1 - cy) * cw + cx) * 4; // GL order
      for (let c = 0; c < 3; c++) out[o + c] = Math.round(linToSrgb(s[c] / n) * 255);
      out[o + 3] = Math.round(Math.min(1, lap) * 255);
    }
  return out;
}

/** Standard test cases. */
export function buildCases(w: number, h: number) {
  const day = roadScene(w, h);
  const night = roadScene(w, h, true);
  const nightFog = addFog(night, 120, [0.05, 0.05, 0.06]);
  paint(nightFog, night.headLights, [1, 1, 0.95]);
  addGlow(nightFog, night.headLights, w * 0.02, 0.35);
  paint(nightFog, night.tailLights, [0.9, 0.04, 0.03]);
  return {
    day,
    night,
    cases: [
      { name: 'clear', img: addFog(day, Infinity), noise: 1.5, gt: day.J },
      { name: 'light fog (V=400 m)', img: addFog(day, 400), noise: 2, gt: day.J },
      { name: 'dense fog (V=150 m)', img: addFog(day, 150), noise: 2, gt: day.J },
      { name: 'severe fog (V=60 m)', img: addFog(day, 60), noise: 2.5, gt: day.J },
      { name: 'night fog with headlights (V=120 m)', img: nightFog, noise: 3, gt: night.J },
      { name: 'near-uniform white frame', img: whiteFrame(w, h), noise: 2, gt: null },
    ],
  };
}
