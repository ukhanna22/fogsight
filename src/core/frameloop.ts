/**
 * Drives processing from the newest available frame only.
 *
 * With requestVideoFrameCallback (iOS 15.4+, Chrome 83+) the callback fires
 * once per *new* decoded frame, so an old frame is never processed twice and
 * nothing is queued. Without it we poll with requestAnimationFrame and only
 * process when the frame counter or currentTime has advanced.
 */
export interface FrameInfo {
  /** performance.now() when the callback ran. */
  now: number;
  /** Capture timestamp in performance.now() units, when the browser exposes one. */
  captureTime: number | null;
  /** Frames the browser presented since the previous callback (1 = none dropped). */
  presentedDelta: number;
}

type VideoWithRVFC = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: number, meta: VideoFrameMetadataLike) => void) => number;
  cancelVideoFrameCallback?: (h: number) => void;
};

interface VideoFrameMetadataLike {
  presentedFrames?: number;
  captureTime?: number;
}

export const hasRVFC = (): boolean => 'requestVideoFrameCallback' in HTMLVideoElement.prototype;

export class FrameLoop {
  private running = false;
  private rvfcHandle = 0;
  private rafHandle = 0;
  private lastPresented = -1;
  private lastTime = -1;
  private lastCount = -1;
  private video: VideoWithRVFC | null = null;

  constructor(private onFrame: (info: FrameInfo) => void) {}

  get usingRVFC(): boolean {
    return !!this.video?.requestVideoFrameCallback;
  }

  /** Processes each new frame of a playing <video> (camera or test file). */
  startVideo(video: HTMLVideoElement): void {
    this.stop();
    this.running = true;
    this.video = video as VideoWithRVFC;
    const v = this.video;
    if (v.requestVideoFrameCallback) {
      const cb = (now: number, meta: VideoFrameMetadataLike) => {
        if (!this.running) return;
        this.rvfcHandle = v.requestVideoFrameCallback!(cb); // re-arm first, never miss the next frame
        const presented = meta.presentedFrames ?? -1;
        const delta = this.lastPresented >= 0 && presented >= 0 ? presented - this.lastPresented : 1;
        this.lastPresented = presented;
        this.onFrame({ now, captureTime: typeof meta.captureTime === 'number' ? meta.captureTime : null, presentedDelta: Math.max(1, delta) });
      };
      this.rvfcHandle = v.requestVideoFrameCallback(cb);
      return;
    }
    const poll = () => {
      if (!this.running) return;
      this.rafHandle = requestAnimationFrame(poll);
      const q = (v as HTMLVideoElement).getVideoPlaybackQuality?.();
      const count = q ? q.totalVideoFrames : -1;
      const t = v.currentTime;
      const isNew = count >= 0 ? count !== this.lastCount || t !== this.lastTime : t !== this.lastTime;
      if (!isNew || v.readyState < 2) return;
      const delta = this.lastCount >= 0 && count >= 0 ? count - this.lastCount : 1;
      this.lastCount = count;
      this.lastTime = t;
      this.onFrame({ now: performance.now(), captureTime: null, presentedDelta: Math.max(1, delta) });
    };
    this.rafHandle = requestAnimationFrame(poll);
  }

  /** Re-renders a still image (test mode) at up to 30 fps so setting changes show at once. */
  startStill(): void {
    this.stop();
    this.running = true;
    let last = 0;
    const loop = (now: number) => {
      if (!this.running) return;
      this.rafHandle = requestAnimationFrame(loop);
      if (now - last < 33) return;
      last = now;
      this.onFrame({ now, captureTime: null, presentedDelta: 1 });
    };
    this.rafHandle = requestAnimationFrame(loop);
  }

  stop(): void {
    this.running = false;
    if (this.video?.cancelVideoFrameCallback && this.rvfcHandle) this.video.cancelVideoFrameCallback(this.rvfcHandle);
    if (this.rafHandle) cancelAnimationFrame(this.rafHandle);
    this.rvfcHandle = 0;
    this.rafHandle = 0;
    this.lastPresented = -1;
    this.lastTime = -1;
    this.lastCount = -1;
    this.video = null;
  }
}
