/**
 * Stall watchdog. Pure logic with an injected clock so it can be unit tested.
 *
 * Rule: if no new frame has been *rendered* for `stallMs` (300 ms), the view is
 * reported as stalled and must be covered. After `restartAfterMs` of stall the
 * caller should fully restart the camera stream. After `maxRestarts`
 * consecutive failed restarts the state becomes 'failed' and the UI shows a big
 * "Tap to restart camera" button.
 */
export type WatchdogState = 'idle' | 'starting' | 'live' | 'stalled' | 'failed';

export interface WatchdogOptions {
  stallMs: number;
  startupGraceMs: number;
  restartAfterMs: number;
  maxRestarts: number;
}

export const DEFAULT_WATCHDOG: WatchdogOptions = {
  stallMs: 300,
  startupGraceMs: 3000,
  restartAfterMs: 1200,
  maxRestarts: 3,
};

export class StallWatchdog {
  private opts: WatchdogOptions;
  private armedAt: number | null = null;
  private lastFrameAt: number | null = null;
  private stallSince: number | null = null;
  private restarting = false;
  private failures = 0;
  private failed = false;

  constructor(opts: Partial<WatchdogOptions> = {}) {
    this.opts = { ...DEFAULT_WATCHDOG, ...opts };
  }

  /** Call when a stream has been (re)started and frames are expected. */
  arm(now: number): void {
    this.armedAt = now;
    this.lastFrameAt = null;
    this.stallSince = null;
    this.restarting = false;
    this.failed = false;
  }

  /** Call when the camera is intentionally stopped (app hidden, test mode). */
  disarm(): void {
    this.armedAt = null;
    this.lastFrameAt = null;
    this.stallSince = null;
    this.restarting = false;
  }

  /** Call every time a new camera frame has actually been drawn on screen. */
  frame(now: number): void {
    this.lastFrameAt = now;
    this.stallSince = null;
    this.failures = 0;
    this.failed = false;
  }

  restartBegan(): void {
    this.restarting = true;
  }

  restartSucceeded(now: number): void {
    this.arm(now);
  }

  restartFailed(now: number): void {
    this.restarting = false;
    this.failures += 1;
    this.stallSince = now; // wait another restartAfterMs before the next try
    if (this.failures >= this.opts.maxRestarts) this.failed = true;
  }

  /** Manual restart from the big button clears the failure counter. */
  resetFailures(): void {
    this.failures = 0;
    this.failed = false;
  }

  get failureCount(): number {
    return this.failures;
  }

  /** Evaluate at a fixed interval (for example every 50 ms). */
  tick(now: number): { state: WatchdogState; shouldRestart: boolean; msSinceFrame: number | null } {
    if (this.armedAt === null) return { state: 'idle', shouldRestart: false, msSinceFrame: null };
    if (this.failed) return { state: 'failed', shouldRestart: false, msSinceFrame: this.since(now) };

    let stalled: boolean;
    let starting = false;
    if (this.lastFrameAt === null) {
      // Before the first frame we are "starting", not "live". The view is still
      // covered (nothing live to show) but we give the camera time to open.
      starting = now - this.armedAt <= this.opts.startupGraceMs;
      stalled = !starting;
    } else {
      stalled = now - this.lastFrameAt > this.opts.stallMs;
    }

    if (!stalled) {
      this.stallSince = null;
      return { state: starting ? 'starting' : 'live', shouldRestart: false, msSinceFrame: this.since(now) };
    }
    // The stall began when the last frame became too old (or the startup grace ended).
    if (this.stallSince === null) {
      this.stallSince = this.lastFrameAt !== null ? this.lastFrameAt + this.opts.stallMs : this.armedAt + this.opts.startupGraceMs;
    }
    const shouldRestart = !this.restarting && now - this.stallSince >= this.opts.restartAfterMs;
    return { state: 'stalled', shouldRestart, msSinceFrame: this.since(now) };
  }

  private since(now: number): number | null {
    return this.lastFrameAt === null ? null : now - this.lastFrameAt;
  }
}
