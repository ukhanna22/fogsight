/**
 * Parked / moving state from GPS speed. Fail-safe: once moving, losing the GPS
 * fix keeps the driving UI (for 60 s) instead of unlocking the settings.
 */
export type MotionState = 'parked' | 'moving' | 'unknown';

export const MOVING_MS = 5 / 3.6; // above 5 km/h
export const PARKED_MS = 3 / 3.6; // below 3 km/h ...
export const PARKED_HOLD_S = 4; // ... for 4 s
export const FIX_TIMEOUT_S = 10;
export const MOVING_FIX_LOSS_S = 60;

export class MotionTracker {
  private state: MotionState = 'unknown';
  private slowSince: number | null = null;
  private lastFixAt: number | null = null;
  speed: number | null = null;

  /** Feed a GPS speed in m/s (null if unknown) at time `now` (ms). */
  fix(speed: number | null, now: number): void {
    if (speed === null || !isFinite(speed)) return;
    this.speed = Math.max(0, speed);
    this.lastFixAt = now;
    if (this.speed > MOVING_MS) {
      this.state = 'moving';
      this.slowSince = null;
      return;
    }
    if (this.state === 'moving') {
      if (this.speed < PARKED_MS) {
        if (this.slowSince === null) this.slowSince = now;
        if (now - this.slowSince >= PARKED_HOLD_S * 1000) this.state = 'parked';
      } else {
        this.slowSince = null;
      }
    } else {
      this.state = 'parked';
    }
  }

  /** Current state, accounting for a lost fix. */
  get(now: number): MotionState {
    if (this.lastFixAt === null) return 'unknown';
    const age = (now - this.lastFixAt) / 1000;
    if (this.state === 'moving') return age > MOVING_FIX_LOSS_S ? 'unknown' : 'moving';
    if (age > FIX_TIMEOUT_S) return 'unknown';
    return this.state;
  }

  /** Speed if the fix is fresh, else null. */
  currentSpeed(now: number): number | null {
    if (this.lastFixAt === null || now - this.lastFixAt > FIX_TIMEOUT_S * 1000) return null;
    return this.speed;
  }

  reset(): void {
    this.state = 'unknown';
    this.slowSince = null;
    this.lastFixAt = null;
    this.speed = null;
  }
}
