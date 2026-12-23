/** Persistent user settings (localStorage only; nothing leaves the phone). */
export type Mode = 'auto' | 'day' | 'night' | 'mono';
export type ContrastLimit = 'low' | 'medium' | 'high';
export type Zoom = 1 | 1.5 | 2;
export type SightDistance = 25 | 50 | 100 | 200;

export interface Settings {
  acceptedNoticeVersion: number;
  mode: Mode;
  strength: number;
  contrastLimit: ContrastLimit;
  zoom: Zoom;
  sightDistance: SightDistance | null;
  sound: boolean;
  gpsEnabled: boolean;
  lensId: string | null;
  lensLabel: string | null;
  nightDim: boolean;
  debug: boolean;
}

export const NOTICE_VERSION = 1;

export const DEFAULT_SETTINGS: Settings = {
  acceptedNoticeVersion: 0,
  mode: 'auto',
  strength: 0.8,
  contrastLimit: 'medium',
  zoom: 1,
  sightDistance: null,
  sound: false,
  gpsEnabled: false,
  lensId: null,
  lensLabel: null,
  nightDim: false,
  debug: false,
};

const KEY = 'fogsight.settings.v1';
const MODES: Mode[] = ['auto', 'day', 'night', 'mono'];
const LIMITS: ContrastLimit[] = ['low', 'medium', 'high'];
const ZOOMS: Zoom[] = [1, 1.5, 2];
const SIGHTS: SightDistance[] = [25, 50, 100, 200];

/** Validates stored data field by field so a corrupt value can never crash startup. */
export function sanitize(raw: unknown): Settings {
  const s: Settings = { ...DEFAULT_SETTINGS };
  if (!raw || typeof raw !== 'object') return s;
  const r = raw as Record<string, unknown>;
  if (typeof r.acceptedNoticeVersion === 'number') s.acceptedNoticeVersion = r.acceptedNoticeVersion;
  if (MODES.includes(r.mode as Mode)) s.mode = r.mode as Mode;
  if (typeof r.strength === 'number' && isFinite(r.strength)) s.strength = Math.min(1, Math.max(0, r.strength));
  if (LIMITS.includes(r.contrastLimit as ContrastLimit)) s.contrastLimit = r.contrastLimit as ContrastLimit;
  if (ZOOMS.includes(r.zoom as Zoom)) s.zoom = r.zoom as Zoom;
  if (SIGHTS.includes(r.sightDistance as SightDistance)) s.sightDistance = r.sightDistance as SightDistance;
  if (typeof r.sound === 'boolean') s.sound = r.sound;
  if (typeof r.gpsEnabled === 'boolean') s.gpsEnabled = r.gpsEnabled;
  if (typeof r.lensId === 'string') s.lensId = r.lensId;
  if (typeof r.lensLabel === 'string') s.lensLabel = r.lensLabel;
  if (typeof r.nightDim === 'boolean') s.nightDim = r.nightDim;
  if (typeof r.debug === 'boolean') s.debug = r.debug;
  return s;
}

export function loadSettings(): Settings {
  try {
    return sanitize(JSON.parse(localStorage.getItem(KEY) || 'null'));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(s: Settings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* storage full or disabled: settings just won't persist */
  }
}
