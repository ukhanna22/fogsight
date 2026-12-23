/**
 * Turns per-frame statistics into smoothed pipeline parameters and the fog
 * warnings. Parameters are smoothed over time; pixels never are.
 */
import { recoveredLevels, type FrameStats } from './fogstats';

export type FogLevel = 'Clear' | 'Light' | 'Dense' | 'Severe';
export const FOG_LEVELS: FogLevel[] = ['Clear', 'Light', 'Dense', 'Severe'];

export interface EstimatorOutput {
  airlight: [number, number, number];
  t0: number;
  noise: number;
  isNight: boolean;
  nightMix: number;
  fogIndex: number;
  fogLevel: FogLevel;
  noVisibility: boolean;
  /** 0 in clear weather, 1 in fog: Auto mode multiplies the strength by this. */
  autoFactor: number;
  levelsLo: number;
  levelsHi: number;
  tMedian: number;
  structure: number;
  structureMin: number;
  contrast: number;
}

const ema = (prev: number, x: number, dt: number, tau: number) => prev + (x - prev) * (1 - Math.exp(-dt / tau));
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const smoothstep = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/**
 * Fog index 0 (clear) .. 1 (severe). Both cues must agree (geometric mean):
 * - transmission: the dark-channel veil over the road area;
 * - structure: local relative contrast, which fog removes with distance.
 * A featureless but clear road has low structure and high transmission, so it
 * stays "Clear". Thresholds are tuned on synthetic fog, not calibrated in metres.
 */
export function fogIndexOf(tMedian: number, structure: number): number {
  const byT = clamp01((0.92 - tMedian) / 0.35);
  const s = Math.max(structure, 1e-4);
  const byS = clamp01((Math.log(0.5) - Math.log(s)) / (Math.log(0.5) - Math.log(0.03)));
  return Math.sqrt(byT * byS);
}

export function levelOf(fogIndex: number): FogLevel {
  if (fogIndex < 0.12) return 'Clear';
  if (fogIndex < 0.38) return 'Light';
  if (fogIndex < 0.7) return 'Dense';
  return 'Severe';
}

const LEVEL_EDGES = [0.12, 0.38, 0.7];

export class FogEstimator {
  private s: {
    A: [number, number, number];
    noise: number;
    t: number;
    structure: number;
    structureMin: number;
    contrast: number;
    meanLum: number;
    lo: number;
    hi: number;
    nightMix: number;
  } | null = null;
  private isNight = false;
  private level: FogLevel = 'Clear';
  private pendingLevel: FogLevel | null = null;
  private pendingFor = 0;
  private noVis = false;
  private noVisCandidateFor = 0;
  private noVisClearFor = 0;

  reset(): void {
    this.s = null;
    this.isNight = false;
    this.level = 'Clear';
    this.pendingLevel = null;
    this.pendingFor = 0;
    this.noVis = false;
    this.noVisCandidateFor = 0;
    this.noVisClearFor = 0;
  }

  update(st: FrameStats, dt: number): EstimatorOutput {
    dt = Math.min(Math.max(dt, 0), 1);
    const t0Target = (noise: number) => Math.min(0.5, Math.max(0.12, noise / 0.03));
    if (!this.s) {
      const t0 = t0Target(st.noiseSigma);
      const lv = recoveredLevels(st, st.airlight, t0);
      this.s = {
        A: [...st.airlight],
        noise: st.noiseSigma,
        t: st.tMedian,
        structure: st.structure,
        structureMin: st.structureMin,
        contrast: st.contrast,
        meanLum: st.meanLum,
        lo: lv.lo,
        hi: lv.hi,
        nightMix: 0,
      };
      this.isNight = st.meanLum < 0.06;
      this.level = levelOf(fogIndexOf(st.tMedian, st.structure));
    } else {
      const s = this.s;
      for (let c = 0; c < 3; c++) s.A[c] = ema(s.A[c], st.airlight[c], dt, 1.0);
      s.noise = ema(s.noise, st.noiseSigma, dt, 1.0);
      s.t = ema(s.t, st.tMedian, dt, 0.7);
      s.structure = ema(s.structure, st.structure, dt, 0.3);
      s.structureMin = ema(s.structureMin, st.structureMin, dt, 0.5);
      s.contrast = ema(s.contrast, st.contrast, dt, 0.7);
      s.meanLum = ema(s.meanLum, st.meanLum, dt, 1.0);
      const lv = recoveredLevels(st, s.A, t0Target(s.noise));
      s.lo = ema(s.lo, lv.lo, dt, 1.0);
      s.hi = ema(s.hi, lv.hi, dt, 1.0);
    }
    const s = this.s;

    // Day / night with hysteresis.
    if (this.isNight && s.meanLum > 0.1) this.isNight = false;
    else if (!this.isNight && s.meanLum < 0.06) this.isNight = true;
    s.nightMix = ema(s.nightMix, this.isNight ? 0.7 : 0, dt, 2.0);

    // Fog level with hysteresis: a new level must hold for 1.5 s, past a 0.03 margin.
    const fogIndex = fogIndexOf(s.t, s.structure);
    const raw = levelOf(fogIndex);
    if (raw !== this.level) {
      const cur = FOG_LEVELS.indexOf(this.level);
      const nxt = FOG_LEVELS.indexOf(raw);
      const edge = LEVEL_EDGES[Math.min(cur, nxt)];
      const pastMargin = Math.abs(fogIndex - edge) > 0.03;
      if (pastMargin && raw === this.pendingLevel) {
        this.pendingFor += dt;
        if (this.pendingFor >= 1.5) {
          this.level = raw;
          this.pendingLevel = null;
          this.pendingFor = 0;
        }
      } else if (pastMargin) {
        this.pendingLevel = raw;
        this.pendingFor = dt;
      }
    } else {
      this.pendingLevel = null;
      this.pendingFor = 0;
    }

    // No usable visibility: enter after 0.5 s, leave after 1.5 s.
    const candidate = s.structure < s.structureMin || s.t < 0.05 || s.meanLum < 0.002;
    if (candidate) {
      this.noVisCandidateFor += dt;
      this.noVisClearFor = 0;
      if (this.noVisCandidateFor >= 0.5) this.noVis = true;
    } else {
      this.noVisClearFor += dt;
      this.noVisCandidateFor = 0;
      if (this.noVisClearFor >= 1.5) this.noVis = false;
    }

    return {
      airlight: [s.A[0], s.A[1], s.A[2]],
      t0: t0Target(s.noise),
      noise: s.noise,
      isNight: this.isNight,
      nightMix: s.nightMix,
      fogIndex,
      fogLevel: this.level,
      noVisibility: this.noVis,
      autoFactor: smoothstep(0.08, 0.3, fogIndex),
      levelsLo: s.lo,
      levelsHi: s.hi,
      tMedian: s.t,
      structure: s.structure,
      structureMin: s.structureMin,
      contrast: s.contrast,
    };
  }
}
