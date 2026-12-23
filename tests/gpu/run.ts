/**
 * Runs the real WebGL2 pipeline on synthetic fog and checks:
 * - clear images are barely changed (Auto mode)
 * - the white frame triggers NO USABLE VISIBILITY
 * - no edge appears in the output that is absent from the input / ground truth
 * - contrast goes up in fog without the noise swamping it
 * - red/amber lights are never dimmed or desaturated
 */
import { Pipeline, STATS_H, STATS_W } from '../../src/gl/pipeline';
import { analyze, decodeStats } from '../../src/core/fogstats';
import { FogEstimator, type EstimatorOutput } from '../../src/core/estimator';
import { buildParams, processingAmount } from '../../src/core/params';
import { DEFAULT_SETTINGS, type Settings } from '../../src/core/settings';
import { buildCases, toCameraFrame, type LinImage } from '../synth';

const W = 1280;
const H = 720;
type Result = { name: string; pass: boolean; detail: string };
const results: Result[] = [];
const check = (name: string, pass: boolean, detail: string) => results.push({ name, pass, detail });

const display = document.createElement('canvas');
display.width = 320;
display.height = 180;
const pipe = new Pipeline(display);
pipe.setProcessingSize(W, H);
const src = document.createElement('canvas');
src.width = W;
src.height = H;
const sctx = src.getContext('2d', { willReadFrequently: true })!;

function flipRows(a: Uint8Array): Uint8ClampedArray {
  const out = new Uint8ClampedArray(a.length);
  const row = W * 4;
  for (let y = 0; y < H; y++) out.set(a.subarray((H - 1 - y) * row, (H - y) * row), y * row);
  return out;
}

// Diagnostics only: ?only=<substring>&override={"lcBoost":0} runs a subset with parameter overrides.
const query = new URLSearchParams(location.search);
const only = query.get('only');
const override = JSON.parse(query.get('override') || '{}');
const P = (s: Settings, e: EstimatorOutput | null) => ({ ...buildParams(s, e, 'enhanced'), ...override });

function runPipeline(frame: Uint8ClampedArray, settings: Settings, iterations = 40): { out: Uint8ClampedArray; est: EstimatorOutput; ms: number } {
  sctx.putImageData(new ImageData(new Uint8ClampedArray(frame), W, H), 0, 0);
  const est = new FogEstimator();
  let e: EstimatorOutput | null = null;
  for (let i = 0; i < iterations; i++) {
    pipe.process(src, P(settings, e), true);
    e = est.update(analyze(decodeStats(pipe.readStatsSync(), STATS_W, STATS_H)), 0.1);
  }
  const t0 = performance.now();
  pipe.process(src, P(settings, e), false);
  const out = flipRows(pipe.readOutputSync());
  const ms = performance.now() - t0;
  return { out, est: e!, ms };
}

const lumOf = (a: ArrayLike<number>, i: number) => 0.2126 * a[i * 4] + 0.7152 * a[i * 4 + 1] + 0.0722 * a[i * 4 + 2];

function lumImage(a: ArrayLike<number>): Float32Array {
  const l = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) l[i] = lumOf(a, i);
  return l;
}

function linToBytes(img: LinImage): Uint8ClampedArray {
  return toCameraFrame(img, 0);
}

function boxBlur(src: Float32Array, r: number): Float32Array {
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let s = 0;
      for (let k = -r; k <= r; k++) s += src[y * W + Math.min(W - 1, Math.max(0, x + k))];
      tmp[y * W + x] = s / (2 * r + 1);
    }
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let s = 0;
      for (let k = -r; k <= r; k++) s += tmp[Math.min(H - 1, Math.max(0, y + k)) * W + x];
      out[y * W + x] = s / (2 * r + 1);
    }
  return out;
}

function gradient(l: Float32Array): Float32Array {
  const g = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++)
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      g[i] = Math.max(Math.abs(l[i + 1] - l[i - 1]), Math.abs(l[i + W] - l[i - W]));
    }
  return g;
}

function dilate(m: Uint8Array, r: number): Uint8Array {
  const tmp = new Uint8Array(m.length);
  const out = new Uint8Array(m.length);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let v = 0;
      for (let k = -r; k <= r && !v; k++) v = m[y * W + Math.min(W - 1, Math.max(0, x + k))];
      tmp[y * W + x] = v;
    }
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let v = 0;
      for (let k = -r; k <= r && !v; k++) v = tmp[Math.min(H - 1, Math.max(0, y + k)) * W + x];
      out[y * W + x] = v;
    }
  return out;
}

/** Reference edges: anything visible in the noise-free input or present in the ground truth. */
function referenceEdges(refs: Uint8ClampedArray[]): Uint8Array {
  const m = new Uint8Array(W * H);
  for (const r of refs) {
    const g = gradient(lumImage(r));
    for (let i = 0; i < m.length; i++) if (g[i] > 1.5) m[i] = 1;
  }
  return dilate(m, 6);
}

/** Output edges (after a 5x5 blur that suppresses pixel noise) that are not near any reference edge. */
function newEdges(out: Uint8ClampedArray, ref: Uint8Array): { strayFrac: number; stray: number; total: number } {
  const g = gradient(boxBlur(lumImage(out), 2));
  let total = 0;
  let stray = 0;
  const margin = 8;
  for (let y = margin; y < H - margin; y++)
    for (let x = margin; x < W - margin; x++) {
      const i = y * W + x;
      if (g[i] <= 12) continue;
      total++;
      if (!ref[i]) stray++;
    }
  return { strayFrac: total ? stray / total : 0, stray, total };
}

function meanAbsDiff(a: ArrayLike<number>, b: ArrayLike<number>): { mean: number; p99: number } {
  const d: number[] = [];
  let s = 0;
  for (let i = 0; i < W * H; i++)
    for (let c = 0; c < 3; c++) {
      const v = Math.abs(a[i * 4 + c] - b[i * 4 + c]);
      s += v;
      if ((i & 15) === 0) d.push(v);
    }
  d.sort((x, y) => x - y);
  return { mean: s / (W * H * 3), p99: d[Math.floor(d.length * 0.99)] };
}

/** Mean gradient on reference edges (visibility) and noise in flat regions. */
function contrastAndNoise(img: Uint8ClampedArray, gtEdges: Uint8Array, flat: Uint8Array): { edge: number; noise: number } {
  const l = lumImage(img);
  const g = gradient(boxBlur(l, 1));
  let es = 0;
  let en = 0;
  for (let i = 0; i < W * H; i++) if (gtEdges[i]) { es += g[i]; en++; }
  // Noise: residual after a 3x3 blur, inside flat areas.
  const b = boxBlur(l, 1);
  let ns = 0;
  let nn = 0;
  for (let i = 0; i < W * H; i++) if (flat[i]) { ns += (l[i] - b[i]) ** 2; nn++; }
  return { edge: es / Math.max(1, en), noise: Math.sqrt(ns / Math.max(1, nn)) };
}

/**
 * Halo check. In the ground truth, flat asphalt in one image row is one colour
 * at one depth, so after fog it is still uniform per row. After a blur that
 * removes noise, the output across those pixels must stay uniform too; a halo
 * (darkening or brightening near a lane marking or car) shows up as spread.
 */
function haloSpread(img: Uint8ClampedArray, roadFlat: Uint8Array): { worst: number; row: number } {
  const b = boxBlur(lumImage(img), 3);
  let worst = 0;
  let worstRow = -1;
  for (let y = 0; y < H; y += 4) {
    const v: number[] = [];
    for (let x = 0; x < W; x++) if (roadFlat[y * W + x]) v.push(b[y * W + x]);
    if (v.length < 60) continue;
    v.sort((p, q) => p - q);
    const spread = v[Math.floor(v.length * 0.98)] - v[Math.floor(v.length * 0.02)];
    if (spread > worst) {
      worst = spread;
      worstRow = y;
    }
  }
  return { worst, row: worstRow };
}

function thumb(label: string, data: Uint8ClampedArray): void {
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(data), W, H), 0, 0);
  c.title = label;
  const fig = document.createElement('figure');
  fig.style.display = 'inline-block';
  fig.append(c, Object.assign(document.createElement('figcaption'), { textContent: label }));
  document.getElementById('images')!.append(fig);
}

function inBoxes(boxes: [number, number, number, number][], fn: (i: number) => void): void {
  for (const [x0, y0, x1, y1] of boxes) for (let y = y0 + 1; y < y1 - 1; y++) for (let x = x0 + 1; x < x1 - 1; x++) fn(y * W + x);
}
const lin = (v: number) => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};
/** Same rule as the shader's light mask where it is fully on (linear light). */
function visiblyRedAmber(a: ArrayLike<number>, i: number): boolean {
  const r = lin(a[i * 4]), g = lin(a[i * 4 + 1]), b = lin(a[i * 4 + 2]);
  const mx = Math.max(r, g, b);
  return r >= 0.25 && g / r <= 0.75 && b / r <= 0.75 && (mx - Math.min(r, g, b)) / mx >= 0.2;
}
const sat = (a: ArrayLike<number>, i: number) => {
  const r = a[i * 4], g = a[i * 4 + 1], b = a[i * 4 + 2];
  const mx = Math.max(r, g, b);
  return mx ? (mx - Math.min(r, g, b)) / mx : 0;
};

async function main(): Promise<void> {
  const { day, night, cases } = buildCases(W, H);
  const auto: Settings = { ...DEFAULT_SETTINGS, mode: 'auto', strength: 0.8 };
  const dayMode: Settings = { ...DEFAULT_SETTINGS, mode: 'day', strength: 0.8 };
  const monoMode: Settings = { ...DEFAULT_SETTINGS, mode: 'mono', strength: 0.8 };
  const gtDay = linToBytes(day.J);
  const gtNight = linToBytes(night.J);
  const gtDayEdges = (() => {
    const g = gradient(lumImage(gtDay));
    const m = new Uint8Array(W * H);
    for (let i = 0; i < m.length; i++) if (g[i] > 6 && day.depth[i] < 1000) m[i] = 1;
    return m;
  })();
  const flatDay = (() => {
    const g = gradient(lumImage(gtDay));
    const m = new Uint8Array(W * H);
    for (let i = 0; i < m.length; i++) if (g[i] > 0.5) m[i] = 1;
    const d = dilate(m, 8);
    const f = new Uint8Array(W * H);
    for (let i = 0; i < f.length; i++) f[i] = d[i] ? 0 : 1;
    return f;
  })();

  // Flat asphalt: road colour in the ground truth, at least 12 px from any edge.
  const roadFlat = (() => {
    const g = gradient(lumImage(gtDay));
    const e = new Uint8Array(W * H);
    for (let i = 0; i < e.length; i++) if (g[i] > 0.5) e[i] = 1;
    const d = dilate(e, 12);
    const m = new Uint8Array(W * H);
    const road = Math.round(Math.min(1, 0.06 <= 0.0031308 ? 0.06 * 12.92 : 1.055 * Math.pow(0.06, 1 / 2.4) - 0.055) * 255);
    for (let i = 0; i < m.length; i++) if (!d[i] && gtDay[i * 4] === road && gtDay[i * 4 + 1] === road) m[i] = 1;
    return m;
  })();

  for (const c of cases) {
    if (only && !c.name.includes(only)) continue;
    await new Promise((r) => setTimeout(r, 0)); // keep the page responsive
    const frame = toCameraFrame(c.img, c.noise, 7);
    const clean = linToBytes(c.img);
    const isNight = c.name.startsWith('night');
    const gt = c.gt ? (isNight ? gtNight : gtDay) : null;
    const ref = referenceEdges(gt ? [clean, gt] : [clean]);

    const settingsList: [string, Settings][] = c.name === 'clear' ? [['auto', auto], ['day', dayMode]] : [['auto', auto], ['day', dayMode], ['mono', monoMode]];
    for (const [mode, s] of settingsList) {
      const { out, est, ms } = runPipeline(frame, s);
      const tag = `${c.name} [${mode}]`;
      if (mode === 'auto') thumb(`${c.name}: input`, frame);
      thumb(`${tag}: output`, out);

      const ne = newEdges(out, ref);
      if (c.gt) {
        check(`${tag}: no new shapes`, ne.strayFrac < 0.01, `${ne.stray} of ${ne.total} output edge px are away from any input/true edge (${(ne.strayFrac * 100).toFixed(2)}%)`);
      } else {
        check(`${tag}: no new shapes`, ne.total / (W * H) < 0.001, `${ne.total} edge px in a featureless frame`);
      }

      if (c.name === 'clear' && mode === 'auto') {
        const d = meanAbsDiff(out, frame);
        check(`${tag}: barely changed`, d.mean < 1.0 && d.p99 <= 3, `mean |out-in| ${d.mean.toFixed(2)}/255, p99 ${d.p99}/255, auto factor ${est.autoFactor.toFixed(3)}`);
        check(`${tag}: reported Clear`, est.fogLevel === 'Clear', `level ${est.fogLevel}, index ${est.fogIndex.toFixed(2)}`);
      }
      if (c.name === 'near-uniform white frame') {
        check(`${tag}: NO USABLE VISIBILITY`, est.noVisibility, `noVisibility=${est.noVisibility}, structure ${est.structure.toFixed(4)} < ${est.structureMin.toFixed(4)}`);
      }
      if (c.gt && c.name !== 'clear' && !isNight && mode !== 'mono') {
        const a = contrastAndNoise(frame, gtDayEdges, flatDay);
        const b = contrastAndNoise(out, gtDayEdges, flatDay);
        const gain = b.edge / a.edge;
        const cnrIn = a.edge / Math.max(a.noise, 0.3);
        const cnrOut = b.edge / Math.max(b.noise, 0.3);
 // Required contrast gain scales with how much processing was applied (Auto eases off in light fog).
        const amount = processingAmount(s, est);
        const minGain = 1 + 0.4 * amount;
        check(`${tag}: contrast up, noise controlled`, gain > minGain && cnrOut > 0.8 * cnrIn,
          `edge contrast x${gain.toFixed(2)} (needs > x${minGain.toFixed(2)} at amount ${amount.toFixed(2)}); noise ${a.noise.toFixed(2)} -> ${b.noise.toFixed(2)}; CNR ${cnrIn.toFixed(1)} -> ${cnrOut.toFixed(1)}; level ${est.fogLevel}; noVis ${est.noVisibility}`);
        const hIn = haloSpread(frame, roadFlat);
        const hOut = haloSpread(out, roadFlat);
        check(`${tag}: no halos on flat road`, hOut.worst <= hIn.worst + 6,
          `per-row spread of blurred flat asphalt: input ${hIn.worst.toFixed(1)}/255, output ${hOut.worst.toFixed(1)}/255 (worst row ${hOut.row})`);
        check(`${tag}: no false NO USABLE VISIBILITY`, !est.noVisibility, `structure ${est.structure.toFixed(3)} vs min ${est.structureMin.toFixed(3)}`);
      }
      if (c.gt) {
        const boxes = isNight ? [...night.tailLights] : [...day.tailLights];
        let worstR = 0;
        let worstSat = 0;
        let n = 0;
        inBoxes(boxes, (i) => {
          if (!visiblyRedAmber(frame, i)) return;
          n++;
          worstR = Math.min(worstR, out[i * 4] - frame[i * 4]);
          worstSat = Math.min(worstSat, sat(out, i) - sat(frame, i));
        });
        check(`${tag}: tail lights not dimmed or desaturated`, worstR >= -3 && worstSat >= -0.03,
          n ? `${n} visibly red px; worst red change ${worstR}/255, worst saturation change ${worstSat.toFixed(3)}` : 'no visibly red px in the input (the light is lost in fog), nothing to preserve');
      }
      if (isNight) {
        let worst = 0;
        inBoxes(night.headLights, (i) => (worst = Math.min(worst, lumOf(out, i) - lumOf(frame, i))));
        check(`${tag}: headlights not dimmed`, worst >= -3, `worst luminance change ${worst.toFixed(1)}/255`);
        // Two nearby headlights must stay two lights: the dip between them must survive.
        const [a, b] = night.headLights;
        const ay = Math.round((a[1] + a[3]) / 2);
        const ax = Math.round((a[0] + a[2]) / 2);
        const bx = Math.round((b[0] + b[2]) / 2);
        const dip = (img: Uint8ClampedArray) => {
          const lo = Math.min(ax, bx);
          const hi = Math.max(ax, bx);
          let mid = 255;
          for (let x = lo + 3; x <= hi - 3; x++) mid = Math.min(mid, lumOf(img, ay * W + x));
          return Math.min(lumOf(img, ay * W + ax), lumOf(img, ay * W + bx)) - mid;
        };
        const dIn = dip(frame);
        const dOut = dip(out);
        check(`${tag}: two headlights stay distinct`, dOut >= 0.5 * dIn, `brightness dip between the lights: input ${dIn.toFixed(0)}/255, output ${dOut.toFixed(0)}/255`);
        check(`${tag}: airlight ignores headlights`, Math.max(...est.airlight) < 0.3, `airlight ${est.airlight.map((v) => v.toFixed(3)).join(', ')} (night=${est.isNight})`);
      }
      if (mode === 'auto' && c.name === 'dense fog (V=150 m)') check(`timing (software GPU, not representative)`, true, `one frame ${ms.toFixed(1)} ms incl. readback at ${W}x${H}`);
    }
  }
  report();
}

function report(): void {
  const table = document.getElementById('results')!;
  for (const r of results) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td class="${r.pass ? 'pass' : 'fail'}">${r.pass ? 'PASS' : 'FAIL'}</td><td>${r.name}</td><td>${r.detail}</td>`;
    table.append(tr);
  }
  const pass = results.every((r) => r.pass);
  document.getElementById('status')!.textContent = `${results.filter((r) => r.pass).length}/${results.length} passed. Renderer: ${pipe.renderer}, float targets: ${pipe.floatTargets}`;
  (window as unknown as { __FOGSIGHT_RESULTS: unknown }).__FOGSIGHT_RESULTS = { pass, renderer: pipe.renderer, results };
}

main().catch((e) => {
  check('harness', false, String(e?.stack || e));
  report();
});
