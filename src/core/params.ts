/** Maps user settings + estimator output to shader parameters. */
import type { EstimatorOutput } from './estimator';
import type { Settings } from './settings';
import { IDENTITY_PARAMS, type PipelineParams, type View } from '../gl/pipeline';

export const CONTRAST_LIMITS = { low: 0.2, medium: 0.35, high: 0.55 } as const;

export function processingAmount(settings: Settings, est: EstimatorOutput | null): number {
  if (!est) return 0;
  return settings.mode === 'auto' ? settings.strength * est.autoFactor : settings.strength;
}

export function buildParams(settings: Settings, est: EstimatorOutput | null, view: View): PipelineParams {
  const amount = processingAmount(settings, est);
  const mono = settings.mode === 'mono';
  const nightMix = !est ? 0 : settings.mode === 'day' ? 0 : settings.mode === 'night' ? 0.7 : est.nightMix;
  return {
    ...IDENTITY_PARAMS,
    airlight: est ? est.airlight : IDENTITY_PARAMS.airlight,
    omega: 0.95 * amount,
    t0: est ? est.t0 : 0.1,
    nightMix,
    lcBoost: amount * (mono ? 1.6 : 1.1),
    lcLimit: CONTRAST_LIMITS[settings.contrastLimit],
    levelsLo: est ? est.levelsLo : 0,
    levelsHi: est ? est.levelsHi : 1,
    levelsMix: 0.5 * amount,
    denoise: amount,
    sharpen: 0.3 * amount,
    shoulder: amount,
    noise: est ? est.noise : 0.005,
    mono,
    zoom: settings.zoom,
    view,
    dim: settings.nightDim ? 0.7 : 1,
  };
}
