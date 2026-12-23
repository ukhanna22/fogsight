/**
 * Camera manager for the rear camera.
 *
 * iPhone notes:
 * - getUserMedia must first be called from a user tap.
 * - The <video> must be muted + playsinline + autoplay and stay in the DOM.
 * - On visibility change, track mute or track end we fully stop the stream
 *   and open a new one (handled by the app via restart()).
 */
import { pickMainBackCamera, type LensInfo } from './lens';

export type CameraErrorKind = 'insecure' | 'unsupported' | 'denied' | 'notfound' | 'inuse' | 'other';

export class CameraError extends Error {
  constructor(public kind: CameraErrorKind, message: string) {
    super(message);
  }
}

/** Fields that browsers expose beyond the standard TS lib types. */
export interface ExtendedCapabilities {
  torch?: boolean;
  zoom?: { min: number; max: number; step?: number };
  focusMode?: string[];
  focusDistance?: { min: number; max: number; step?: number };
  exposureMode?: string[];
  exposureCompensation?: { min: number; max: number; step?: number };
}

export interface CameraControls {
  torch: boolean;
  zoom: { min: number; max: number; step: number } | null;
  focusFar: boolean;
  exposure: { min: number; max: number; step: number } | null;
}

export interface CameraCallbacks {
  /** Track was muted, ended or otherwise interrupted: the app should restart. */
  onInterrupted(reason: string): void;
}

function classify(err: unknown): CameraError {
  const e = err as { name?: string; message?: string };
  switch (e?.name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return new CameraError('denied', 'Camera permission was denied.');
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
      return new CameraError('notfound', 'No suitable rear camera was found.');
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return new CameraError('inuse', 'The camera is busy (another app or a phone call may be using it).');
    default:
      return new CameraError('other', e?.message || String(err));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class CameraManager {
  stream: MediaStream | null = null;
  track: MediaStreamTrack | null = null;
  lenses: LensInfo[] = [];
  private generation = 0;

  constructor(
    public video: HTMLVideoElement,
    private callbacks: CameraCallbacks,
  ) {
    // Required on iOS for inline, sound-free autoplay of a camera stream.
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('autoplay', '');
  }

  static checkSupport(): void {
    if (!window.isSecureContext) {
      throw new CameraError('insecure', 'The camera needs a secure (https) address.');
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new CameraError('unsupported', 'This browser cannot open the camera.');
    }
  }

  get activeLabel(): string {
    return this.track?.label || '';
  }

  get activeDeviceId(): string | null {
    const s = this.track?.getSettings();
    return s?.deviceId || null;
  }

  get frameSize(): { width: number; height: number } {
    return { width: this.video.videoWidth, height: this.video.videoHeight };
  }

  /**
   * Opens the camera. `preferredId` is the remembered lens. When none is
   * remembered, the main back camera is chosen after enumerating devices.
   * Returns the deviceId actually opened.
   */
  async start(preferredId: string | null): Promise<string | null> {
    CameraManager.checkSupport();
    this.stop();
    const gen = ++this.generation;
    const base: MediaTrackConstraints = {
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30 },
    };
    let stream: MediaStream;
    try {
      stream = await this.open(preferredId ? { ...base, deviceId: { exact: preferredId } } : { ...base, facingMode: { ideal: 'environment' } });
    } catch (err) {
      const c = classify(err);
      if (preferredId && c.kind === 'notfound') {
        // Remembered lens is gone (new phone, reset permissions): fall back.
        stream = await this.open({ ...base, facingMode: { ideal: 'environment' } }).catch((e) => {
          throw classify(e);
        });
        preferredId = null;
      } else {
        throw c;
      }
    }
    if (gen !== this.generation) {
      stream.getTracks().forEach((t) => t.stop());
      throw new CameraError('other', 'Superseded by a newer camera start.');
    }

    await this.refreshLenses();

    // No remembered choice: switch to the main 1x camera if we opened another one.
    if (!preferredId) {
      const current = stream.getVideoTracks()[0]?.getSettings().deviceId;
      const best = pickMainBackCamera(this.lenses);
      if (best && best.deviceId && best.deviceId !== current) {
        stream.getTracks().forEach((t) => t.stop());
        await sleep(150); // iOS needs a moment to release the previous capture session
        try {
          stream = await this.open({ ...base, deviceId: { exact: best.deviceId } });
        } catch {
          stream = await this.open({ ...base, facingMode: { ideal: 'environment' } }).catch((e) => {
            throw classify(e);
          });
        }
      }
    }

    this.attach(stream);
    try {
      await this.video.play();
    } catch {
      /* autoplay of a muted inline stream should not fail; the stall watchdog covers it if it does */
    }
    return this.activeDeviceId;
  }

  private async open(video: MediaTrackConstraints): Promise<MediaStream> {
    return navigator.mediaDevices.getUserMedia({ video, audio: false });
  }

  private attach(stream: MediaStream): void {
    this.stream = stream;
    this.track = stream.getVideoTracks()[0] || null;
    const gen = this.generation;
    if (this.track) {
      const t = this.track;
      t.addEventListener('ended', () => gen === this.generation && this.callbacks.onInterrupted('track ended'));
      t.addEventListener('mute', () => gen === this.generation && this.callbacks.onInterrupted('track muted'));
    }
    this.video.srcObject = stream;
  }

  async refreshLenses(): Promise<void> {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      this.lenses = all
        .filter((d) => d.kind === 'videoinput')
        .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Camera ${i + 1}` }));
    } catch {
      this.lenses = [];
    }
  }

  /** Fully stops the stream and releases the camera. */
  stop(): void {
    this.generation++;
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.track = null;
    this.video.srcObject = null;
  }

  controls(): CameraControls {
    const none: CameraControls = { torch: false, zoom: null, focusFar: false, exposure: null };
    const t = this.track;
    if (!t || typeof t.getCapabilities !== 'function') return none;
    let c: ExtendedCapabilities;
    try {
      c = t.getCapabilities() as ExtendedCapabilities;
    } catch {
      return none;
    }
    const range = (r?: { min: number; max: number; step?: number }) =>
      r && isFinite(r.min) && isFinite(r.max) && r.max > r.min ? { min: r.min, max: r.max, step: r.step || (r.max - r.min) / 20 } : null;
    return {
      torch: c.torch === true,
      zoom: range(c.zoom),
      focusFar: !!(c.focusMode?.includes('manual') && range(c.focusDistance)),
      exposure: c.exposureMode?.includes('continuous') ? range(c.exposureCompensation) : null,
    };
  }

  private async applyAdvanced(constraint: Record<string, unknown>): Promise<boolean> {
    if (!this.track) return false;
    try {
      await this.track.applyConstraints({ advanced: [constraint as MediaTrackConstraintSet] });
      return true;
    } catch {
      return false;
    }
  }

  setTorch(on: boolean): Promise<boolean> {
    return this.applyAdvanced({ torch: on });
  }

  setHardwareZoom(z: number): Promise<boolean> {
    return this.applyAdvanced({ zoom: z });
  }

  /** Locks focus at the far end (useful when autofocus hunts in low contrast) or returns to continuous. */
  setFocusFar(on: boolean): Promise<boolean> {
    if (!on) return this.applyAdvanced({ focusMode: 'continuous' });
    const c = this.track?.getCapabilities?.() as ExtendedCapabilities | undefined;
    const fd = c?.focusDistance;
    if (!fd) return Promise.resolve(false);
    // Larger focusDistance values mean farther away in the Image Capture spec.
    return this.applyAdvanced({ focusMode: 'manual', focusDistance: fd.max });
  }

  setExposureCompensation(v: number): Promise<boolean> {
    return this.applyAdvanced({ exposureMode: 'continuous', exposureCompensation: v });
  }
}
