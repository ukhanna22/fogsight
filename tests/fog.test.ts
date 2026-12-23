import { describe, expect, it } from 'vitest';
import { analyze, decodeStats } from '../src/core/fogstats';
import { FogEstimator, FOG_LEVELS, type EstimatorOutput } from '../src/core/estimator';
import { buildCases, cellsFromFrame, solid, toCameraFrame, type LinImage } from './synth';

const W = 512;
const H = 288;
const { cases } = buildCases(W, H);

function run(img: LinImage, noise: number, seconds = 3): EstimatorOutput {
  const est = new FogEstimator();
  let out!: EstimatorOutput;
  // Fresh noise every frame, as from a real sensor.
  for (let i = 0; i < seconds * 10; i++) {
    const frame = toCameraFrame(img, noise, 100 + i);
    out = est.update(analyze(decodeStats(cellsFromFrame(frame, W, H), 64, 36)), 0.1);
  }
  return out;
}

const results = new Map<string, EstimatorOutput>();
for (const c of cases) results.set(c.name, run(c.img, c.noise));
const get = (name: string) => results.get(name)!;

describe('fog estimator on synthetic fog', () => {
  it('clear weather: level Clear, Auto fades to near-zero processing, no warning', () => {
    const r = get('clear');
    expect(r.fogLevel).toBe('Clear');
    expect(r.autoFactor).toBeLessThan(0.05);
    expect(r.noVisibility).toBe(false);
  });

  it('fog level rises with density', () => {
    const order = ['clear', 'light fog (V=400 m)', 'dense fog (V=150 m)', 'severe fog (V=60 m)'].map((n) => get(n));
    for (let i = 1; i < order.length; i++) expect(order[i].fogIndex).toBeGreaterThan(order[i - 1].fogIndex);
    expect(FOG_LEVELS.indexOf(get('dense fog (V=150 m)').fogLevel)).toBeGreaterThanOrEqual(FOG_LEVELS.indexOf('Light'));
    expect(FOG_LEVELS.indexOf(get('severe fog (V=60 m)').fogLevel)).toBeGreaterThanOrEqual(FOG_LEVELS.indexOf('Dense'));
  });

  it('foggy but recoverable scenes do not trigger the no-visibility warning', () => {
    for (const n of ['light fog (V=400 m)', 'dense fog (V=150 m)', 'severe fog (V=60 m)']) expect(get(n).noVisibility, n).toBe(false);
  });

  it('enables processing in fog (Auto)', () => {
    expect(get('dense fog (V=150 m)').autoFactor).toBeGreaterThan(0.9);
  });

  it('near-uniform white frame triggers NO USABLE VISIBILITY', () => {
    expect(get('near-uniform white frame').noVisibility).toBe(true);
  });

  it('a black frame (covered lens) also triggers it', () => {
    expect(run(solid(W, H, 0.0005), 1).noVisibility).toBe(true);
  });

  it('night: headlights are not taken as the airlight', () => {
    const r = get('night fog with headlights (V=120 m)');
    expect(r.isNight).toBe(true);
    expect(Math.max(...r.airlight)).toBeLessThan(0.3);
  });

  it('airlight in day fog is close to the true fog colour', () => {
    const A = get('dense fog (V=150 m)').airlight;
    expect(A[0]).toBeGreaterThan(0.65);
    expect(A[0]).toBeLessThan(0.9);
  });

  it('the warning clears again when visibility returns (hysteresis)', () => {
    const est = new FogEstimator();
    const white = cases.find((c) => c.name === 'near-uniform white frame')!;
    const dense = cases.find((c) => c.name === 'dense fog (V=150 m)')!;
    const feed = (img: LinImage, n: number, s: number) => {
      let o!: EstimatorOutput;
      for (let i = 0; i < s * 10; i++) o = est.update(analyze(decodeStats(cellsFromFrame(toCameraFrame(img, n, i), W, H), 64, 36)), 0.1);
      return o;
    };
    expect(feed(white.img, 2, 2).noVisibility).toBe(true);
    expect(feed(dense.img, 2, 0.5).noVisibility).toBe(true); // not dropped instantly
    expect(feed(dense.img, 2, 4).noVisibility).toBe(false);
  });
});
