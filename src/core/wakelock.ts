/** Keeps the screen on while the app is visible. */
type Sentinel = { released: boolean; release(): Promise<void>; addEventListener(t: 'release', cb: () => void): void };

export class ScreenWake {
  private sentinel: Sentinel | null = null;

  static get supported(): boolean {
    return 'wakeLock' in navigator;
  }

  /** Requests the lock. Returns false if unsupported or refused. */
  async request(): Promise<boolean> {
    if (!ScreenWake.supported || document.visibilityState !== 'visible') return false;
    if (this.sentinel && !this.sentinel.released) return true;
    try {
      const wl = (navigator as unknown as { wakeLock: { request(t: 'screen'): Promise<Sentinel> } }).wakeLock;
      this.sentinel = await wl.request('screen');
      this.sentinel.addEventListener('release', () => {
        this.sentinel = null;
      });
      return true;
    } catch {
      this.sentinel = null;
      return false;
    }
  }

  get active(): boolean {
    return !!this.sentinel && !this.sentinel.released;
  }

  async release(): Promise<void> {
    try {
      await this.sentinel?.release();
    } catch {
      /* already released */
    }
    this.sentinel = null;
  }
}
