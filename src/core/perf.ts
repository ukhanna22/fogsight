/**
 * Adaptive internal resolution. Latency matters more than sharpness: when the
 * GPU falls behind (frames skipped because the previous one is unfinished) or
 * CPU time per frame rises, typically from heat, the resolution steps down.
 * It steps back up only after a long healthy period.
 */
export const SCALES = [1, 0.85, 0.7, 0.55, 0.45];

export interface PerfSample {
  now: number;
  cpuMs: number;
  /** The frame was skipped because the GPU was still busy. */
  skipped: boolean;
}

export class PerfController {
  level = 0;
  private win: PerfSample[] = [];
  private lastChange = -Infinity;
  private lastDown = -Infinity;
  private healthySince: number | null = null;

  constructor(
    private opts = { windowMs: 1500, cooldownMs: 2000, upAfterMs: 10000, noUpAfterDownMs: 15000, maxCpuMs: 16, skipRate: 0.1 },
  ) {}

  get scale(): number {
    return SCALES[this.level];
  }

  /** Returns true when the level changed. */
  sample(s: PerfSample): boolean {
    this.win.push(s);
    while (this.win.length && s.now - this.win[0].now > this.opts.windowMs) this.win.shift();
    if (s.now - this.lastChange < this.opts.cooldownMs || this.win.length < 10) return false;
    const n = this.win.length;
    const skips = this.win.filter((x) => x.skipped).length;
    const processed = this.win.filter((x) => !x.skipped);
    const cpu = processed.length ? processed.reduce((a, x) => a + x.cpuMs, 0) / processed.length : 0;
    const overloaded = skips / n > this.opts.skipRate || cpu > this.opts.maxCpuMs;
    if (overloaded) {
      this.healthySince = null;
      if (this.level < SCALES.length - 1) {
        this.level++;
        this.lastChange = this.lastDown = s.now;
        this.win = [];
        return true;
      }
      return false;
    }
    const healthy = skips === 0 && cpu < this.opts.maxCpuMs * 0.4;
    if (!healthy) {
      this.healthySince = null;
      return false;
    }
    if (this.healthySince === null) this.healthySince = s.now;
    if (
      this.level > 0 &&
      s.now - this.healthySince >= this.opts.upAfterMs &&
      s.now - this.lastDown >= this.opts.noUpAfterDownMs
    ) {
      this.level--;
      this.lastChange = s.now;
      this.healthySince = null;
      this.win = [];
      return true;
    }
    return false;
  }

  reset(): void {
    this.level = 0;
    this.win = [];
    this.lastChange = -Infinity;
    this.lastDown = -Infinity;
    this.healthySince = null;
  }
}
