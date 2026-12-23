/**
 * Lens choice. iPhones expose several back cameras to the web: the main 1x
 * wide ("Back Camera"), ultra-wide, telephoto and "virtual" multi-lens devices
 * (Dual / Triple) that switch lenses on their own. For a stable, undistorted
 * road view we prefer the main 1x wide camera. Labels are only available after
 * camera permission has been granted.
 */
export interface LensInfo {
  deviceId: string;
  label: string;
}

export function scoreLens(label: string): number {
  const l = label.toLowerCase().trim();
  if (!l) return 0;
  if (/front|facing front|user|selfie|frontkamera|avant|frontal|anteriore/.test(l)) return -100;
  let s = 0;
  if (l === 'back camera' || l === 'rear camera') s += 60;
  if (/back|rear|environment|facing back|arrière|rück|trasera|posterior|traseira/.test(l)) s += 20;
  // Android Chrome: "camera2 0, facing back" is normally the main sensor.
  if (/camera2? 0\b|camera 0\b/.test(l)) s += 30;
  if (/ultra|0[.,]5|uw\b/.test(l)) s -= 40;
  if (/tele/.test(l)) s -= 35;
  if (/dual|triple|dual-|dualer|doppia|tripla/.test(l)) s -= 30;
  if (/depth|infrared|ir camera|truedepth/.test(l)) s -= 80;
  return s;
}

/** Returns the most likely main back camera, or null if nothing looks like one. */
export function pickMainBackCamera(devices: LensInfo[]): LensInfo | null {
  let best: LensInfo | null = null;
  let bestScore = 0;
  for (const d of devices) {
    const s = scoreLens(d.label);
    if (s > bestScore) {
      best = d;
      bestScore = s;
    }
  }
  return best;
}

/** Short human name for the debug panel and lens picker. */
export function describeLens(label: string): string {
  const s = scoreLens(label);
  if (s <= -100) return label + ' (front)';
  if (/ultra/i.test(label)) return label + ' (ultra-wide, not recommended)';
  if (/tele/i.test(label)) return label + ' (telephoto)';
  if (/dual|triple/i.test(label)) return label + ' (auto-switching, not recommended)';
  if (s >= 60) return label + ' (main 1x, recommended)';
  return label || 'Camera';
}
