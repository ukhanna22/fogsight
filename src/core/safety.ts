/**
 * Stopping-distance guidance. This is an estimate for guidance only: real
 * stopping distance depends on the driver, tyres, brakes, slope and road
 * surface. The app never shows a "safe speed".
 */
export const REACTION_TIME_S = 2.5;
export const FRICTION = 0.35; // wet road
export const G = 9.81;

/** v in m/s -> metres: v*2.5 + v^2 / (2 * 0.35 * 9.81). */
export function stoppingDistance(v: number): number {
  const s = Math.max(0, v);
  return s * REACTION_TIME_S + (s * s) / (2 * FRICTION * G);
}

export const kmhToMs = (kmh: number) => kmh / 3.6;
export const msToKmh = (ms: number) => ms * 3.6;

/** True when the estimated stopping distance is longer than the distance the driver can see. */
export function exceedsSight(speedMs: number | null, sightM: number | null): boolean {
  if (speedMs === null || sightM === null) return false;
  return stoppingDistance(speedMs) > sightM;
}
