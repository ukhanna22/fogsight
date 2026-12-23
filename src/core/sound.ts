/** Optional warning tone. The AudioContext is created from a tap (iOS requirement). */
export class WarningSound {
  private ctx: AudioContext | null = null;
  private lastBeep = 0;

  unlock(): void {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') void this.ctx.resume();
      return;
    }
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    this.ctx = new AC();
    // A silent buffer played inside the tap unlocks audio on iOS.
    const b = this.ctx.createBuffer(1, 1, 22050);
    const s = this.ctx.createBufferSource();
    s.buffer = b;
    s.connect(this.ctx.destination);
    s.start(0);
  }

  /** Two short tones, at most every 4 seconds. */
  beep(now: number): void {
    if (!this.ctx || now - this.lastBeep < 4000) return;
    this.lastBeep = now;
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    const t = this.ctx.currentTime;
    for (const [start, freq] of [[0, 880], [0.25, 660]] as const) {
      const o = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      o.frequency.value = freq;
      o.type = 'sine';
      g.gain.setValueAtTime(0, t + start);
      g.gain.linearRampToValueAtTime(0.35, t + start + 0.02);
      g.gain.linearRampToValueAtTime(0, t + start + 0.2);
      o.connect(g).connect(this.ctx.destination);
      o.start(t + start);
      o.stop(t + start + 0.22);
    }
  }
}
