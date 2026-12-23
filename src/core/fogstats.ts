/**
 * Scene statistics from the 64x36 readback. Pure functions: the same code runs
 * in the app and in the Node unit tests.
 */
export interface CellImage {
  w: number;
  h: number;
  /** Linear RGB, row-major, top row first. */
  rgb: Float32Array;
  /** Per-cell pixel noise sigma in the sqrt-luminance domain. */
  noise: Float32Array;
}

export interface FrameStats {
  airlight: [number, number, number];
  /** Median dark-channel transmission over the lower two thirds (road area). */
  tMedian: number;
  /** 90th percentile of local relative contrast at cell scale. */
  structure: number;
  /** Structure threshold below which the frame has no recoverable detail. */
  structureMin: number;
  /** Robust pixel noise sigma (sqrt-luminance domain). */
  noiseSigma: number;
  meanLum: number;
  /** Global Michelson-style contrast (p95 - p5) / (p95 + p5). */
  contrast: number;
  lum: Float32Array;
  tCells: Float32Array;
}

export const LUMA: [number, number, number] = [0.2126, 0.7152, 0.0722];

export function srgbToLin(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** Converts the GL readback (bottom row first, sRGB bytes) into a CellImage. */
export function decodeStats(bytes: Uint8Array, w: number, h: number): CellImage {
  const rgb = new Float32Array(w * h * 3);
  const noise = new Float32Array(w * h);
  const lut = new Float32Array(256);
  for (let i = 0; i < 256; i++) lut[i] = srgbToLin(i / 255);
  for (let y = 0; y < h; y++) {
    const src = (h - 1 - y) * w; // flip to top-first
    for (let x = 0; x < w; x++) {
      const si = (src + x) * 4;
      const di = y * w + x;
      rgb[di * 3] = lut[bytes[si]];
      rgb[di * 3 + 1] = lut[bytes[si + 1]];
      rgb[di * 3 + 2] = lut[bytes[si + 2]];
      // alpha stores 4 x mean |Laplacian|; for Gaussian noise E|L| = 3.57 sigma.
      noise[di] = bytes[si + 3] / 255 / 4 / 3.57;
    }
  }
  return { w, h, rgb, noise };
}

function sortedCopy(values: ArrayLike<number>): Float32Array {
  return Float32Array.from(values).sort(); // typed sort is numeric and fast
}

function pick(sorted: Float32Array, p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))];
}

function percentile(values: ArrayLike<number>, p: number): number {
  return pick(sortedCopy(values), p);
}

/** Square min filter of the given radius on a w x h grid (separable, clamped edges). */
function erode(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const lo = x - r < 0 ? 0 : x - r;
      const hi = x + r > w - 1 ? w - 1 : x + r;
      let m = src[row + lo];
      for (let k = lo + 1; k <= hi; k++) if (src[row + k] < m) m = src[row + k];
      tmp[row + x] = m;
    }
  }
  for (let y = 0; y < h; y++) {
    const lo = y - r < 0 ? 0 : y - r;
    const hi = y + r > h - 1 ? h - 1 : y + r;
    for (let x = 0; x < w; x++) {
      let m = tmp[lo * w + x];
      for (let k = lo + 1; k <= hi; k++) if (tmp[k * w + x] < m) m = tmp[k * w + x];
      out[y * w + x] = m;
    }
  }
  return out;
}

/** Box mean of the given radius, ignoring cells outside the grid (separable). */
function boxBlur(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const lo = x - r < 0 ? 0 : x - r;
      const hi = x + r > w - 1 ? w - 1 : x + r;
      let s = 0;
      for (let k = lo; k <= hi; k++) s += src[row + k];
      tmp[row + x] = s / (hi - lo + 1);
    }
  }
  for (let y = 0; y < h; y++) {
    const lo = y - r < 0 ? 0 : y - r;
    const hi = y + r > h - 1 ? h - 1 : y + r;
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let k = lo; k <= hi; k++) s += tmp[k * w + x];
      out[y * w + x] = s / (hi - lo + 1);
    }
  }
  return out;
}

/**
 * Airlight: mean of the brightest-in-dark-channel cells, using a 5x5-cell
 * eroded image. Erosion removes anything smaller than about 5 cells (about
 * 100 px at 720p), so headlights, tail lights, street lamps and their glow
 * cores cannot be picked as the fog colour.
 */
export function estimateAirlight(img: CellImage): [number, number, number] {
  const { w, h, rgb } = img;
  const n = w * h;
  const ch = [0, 1, 2].map((c) => {
    const a = new Float32Array(n);
    for (let i = 0; i < n; i++) a[i] = rgb[i * 3 + c];
    return erode(a, w, h, 2);
  });
  const dark = new Float32Array(n);
  for (let i = 0; i < n; i++) dark[i] = Math.min(ch[0][i], ch[1][i], ch[2][i]);
  // Threshold for the top 1% of the dark channel (at least 8 cells).
  const top = Math.max(8, Math.round(n * 0.01));
  const thr = Float32Array.from(dark).sort()[n - top];
  const A: [number, number, number] = [0, 0, 0];
  let count = 0;
  for (let i = 0; i < n && count < top; i++) {
    if (dark[i] < thr) continue;
    for (let c = 0; c < 3; c++) A[c] += ch[c][i];
    count++;
  }
  for (let c = 0; c < 3; c++) A[c] /= count;
  // Fog is close to neutral: pull a coloured estimate 30% toward grey.
  const g = (A[0] + A[1] + A[2]) / 3;
  return A.map((v) => Math.min(1, Math.max(0.03, v * 0.7 + g * 0.3))) as [number, number, number];
}

export function analyze(img: CellImage, airlightOverride?: [number, number, number]): FrameStats {
  const { w, h, rgb } = img;
  const n = w * h;
  const A = airlightOverride ?? estimateAirlight(img);
  const lum = new Float32Array(n);
  const dn = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const r = rgb[i * 3];
    const g = rgb[i * 3 + 1];
    const b = rgb[i * 3 + 2];
    lum[i] = r * LUMA[0] + g * LUMA[1] + b * LUMA[2];
    dn[i] = Math.min(r / A[0], g / A[1], b / A[2]);
  }
  const dnE = erode(dn, w, h, 2);
  const tCells = new Float32Array(n);
  for (let i = 0; i < n; i++) tCells[i] = Math.min(1, Math.max(0, 1 - 0.95 * dnE[i]));

  const lower: number[] = [];
  for (let y = Math.floor(h / 3); y < h; y++) for (let x = 0; x < w; x++) lower.push(tCells[y * w + x]);
  const tMedian = percentile(lower, 0.5);

  let meanLum = 0;
  for (let i = 0; i < n; i++) meanLum += lum[i];
  meanLum /= n;

  const base = boxBlur(lum, w, h, 2);
  const rel = new Float32Array(n);
  for (let i = 0; i < n; i++) rel[i] = Math.abs(lum[i] - base[i]) / (base[i] + 0.01);
  const structure = percentile(rel, 0.9);

  const noiseSigma = percentile(img.noise, 0.2);
  // Noise left in a cell average (about 40 effective samples), relative to the mean.
  const sigmaLin = 2 * Math.sqrt(Math.max(meanLum, 0)) * noiseSigma;
  const noiseRel = sigmaLin / 6.3 / (meanLum + 0.01);
  const structureMin = Math.max(0.012, 3.5 * noiseRel);

  const lumSorted = sortedCopy(lum);
  const p95 = pick(lumSorted, 0.95);
  const p5 = pick(lumSorted, 0.05);
  const contrast = (p95 - p5) / (p95 + p5 + 1e-4);

  return { airlight: A, tMedian, structure, structureMin, noiseSigma, meanLum, contrast, lum, tCells };
}

/** Black and white points of the predicted recovered luminance, for the global stretch. */
export function recoveredLevels(stats: FrameStats, A: [number, number, number], t0: number): { lo: number; hi: number } {
  const AY = A[0] * LUMA[0] + A[1] * LUMA[1] + A[2] * LUMA[2];
  const j = new Float32Array(stats.lum.length);
  for (let i = 0; i < j.length; i++) j[i] = Math.max(0, (stats.lum[i] - AY) / Math.max(stats.tCells[i], t0) + AY);
  j.sort();
  const lo = Math.min(0.3, Math.max(0, pick(j, 0.02)));
  const hi = Math.min(1, Math.max(lo + 0.5, pick(j, 0.98)));
  return { lo, hi };
}
