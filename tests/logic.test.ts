import { describe, expect, it } from 'vitest';
import { exceedsSight, kmhToMs, stoppingDistance } from '../src/core/safety';
import { MotionTracker } from '../src/core/motion';
import { StallWatchdog } from '../src/core/watchdog';
import { pickMainBackCamera } from '../src/core/lens';
import { PerfController, SCALES } from '../src/core/perf';
import { sanitize, DEFAULT_SETTINGS } from '../src/core/settings';

describe('stopping distance', () => {
  it('is zero at rest', () => expect(stoppingDistance(0)).toBe(0));
  it('matches v*2.5 + v^2/(2*0.35*9.81)', () => {
    const v = kmhToMs(50);
    expect(stoppingDistance(v)).toBeCloseTo(v * 2.5 + (v * v) / (2 * 0.35 * 9.81), 10);
    expect(stoppingDistance(v)).toBeCloseTo(62.8, 1);
    expect(stoppingDistance(kmhToMs(100))).toBeCloseTo(181.8, 1);
  });
  it('warns only when stopping distance exceeds the chosen sight distance', () => {
    expect(exceedsSight(kmhToMs(30), 50)).toBe(false); // ~30.9 m
    expect(exceedsSight(kmhToMs(50), 50)).toBe(true);
    expect(exceedsSight(kmhToMs(50), null)).toBe(false);
    expect(exceedsSight(null, 50)).toBe(false);
  });
});

describe('motion state', () => {
  it('starts unknown, becomes parked, then moving above 5 km/h', () => {
    const m = new MotionTracker();
    expect(m.get(0)).toBe('unknown');
    m.fix(0, 0);
    expect(m.get(0)).toBe('parked');
    m.fix(kmhToMs(6), 1000);
    expect(m.get(1000)).toBe('moving');
  });
  it('needs 4 s below 3 km/h to return to parked', () => {
    const m = new MotionTracker();
    m.fix(kmhToMs(40), 0);
    m.fix(kmhToMs(2), 1000);
    m.fix(kmhToMs(2), 3000);
    expect(m.get(3000)).toBe('moving');
    m.fix(kmhToMs(2), 5100);
    expect(m.get(5100)).toBe('parked');
  });
  it('stays moving when the fix is lost (fail-safe), unknown after 60 s', () => {
    const m = new MotionTracker();
    m.fix(kmhToMs(80), 0);
    expect(m.get(30000)).toBe('moving');
    expect(m.get(61000)).toBe('unknown');
  });
  it('a stale parked fix becomes unknown', () => {
    const m = new MotionTracker();
    m.fix(0, 0);
    expect(m.get(11000)).toBe('unknown');
  });
});

describe('stall watchdog', () => {
  it('reports stalled 300 ms after the last frame and asks for a restart later', () => {
    const w = new StallWatchdog();
    w.arm(0);
    w.frame(100);
    expect(w.tick(390).state).toBe('live');
    expect(w.tick(401).state).toBe('stalled');
    expect(w.tick(1000).shouldRestart).toBe(false);
    expect(w.tick(1700).shouldRestart).toBe(true);
  });
  it('recovers automatically when frames return', () => {
    const w = new StallWatchdog();
    w.arm(0);
    w.frame(10);
    expect(w.tick(500).state).toBe('stalled');
    w.frame(520);
    expect(w.tick(530).state).toBe('live');
  });
  it('gives up after 3 failed restarts and then needs a tap', () => {
    const w = new StallWatchdog();
    w.arm(0);
    w.frame(0);
    let t = 400;
    for (let i = 0; i < 3; i++) {
      t += 1300;
      expect(w.tick(t).shouldRestart).toBe(true);
      w.restartBegan();
      w.restartFailed(t);
    }
    expect(w.tick(t + 5000).state).toBe('failed');
    w.resetFailures();
    w.arm(t + 5000);
    expect(w.tick(t + 5100).state).toBe('starting');
  });
  it('covers the view if the first frame never arrives', () => {
    const w = new StallWatchdog();
    w.arm(0);
    expect(w.tick(1000).state).toBe('starting');
    expect(w.tick(3100).state).toBe('stalled');
  });
});

describe('lens choice', () => {
  const ios = ['Back Dual Wide Camera', 'Back Ultra Wide Camera', 'Back Triple Camera', 'Back Camera', 'Back Telephoto Camera', 'Front Camera'];
  it('prefers the iPhone main 1x "Back Camera"', () => {
    const best = pickMainBackCamera(ios.map((label, i) => ({ deviceId: String(i), label })));
    expect(best?.label).toBe('Back Camera');
  });
  it('prefers camera2 0 on Android', () => {
    const best = pickMainBackCamera([
      { deviceId: 'a', label: 'camera2 1, facing front' },
      { deviceId: 'b', label: 'camera2 2, facing back' },
      { deviceId: 'c', label: 'camera2 0, facing back' },
    ]);
    expect(best?.deviceId).toBe('c');
  });
  it('returns null when nothing looks like a rear camera', () => {
    expect(pickMainBackCamera([{ deviceId: 'x', label: 'FaceTime HD Camera (front)' }])).toBeNull();
  });
});

describe('adaptive resolution', () => {
  it('steps down when the GPU falls behind and back up after a healthy period', () => {
    const p = new PerfController();
    let t = 0;
    for (let i = 0; i < 60; i++) p.sample({ now: (t += 33), cpuMs: 3, skipped: i % 3 === 0 });
    expect(p.level).toBeGreaterThan(0);
    const lowered = p.level;
    for (let i = 0; i < 1200; i++) p.sample({ now: (t += 33), cpuMs: 3, skipped: false });
    expect(p.level).toBeLessThan(lowered);
    expect(SCALES[p.level]).toBeGreaterThan(SCALES[lowered]);
  });
  it('steps down on high CPU time (heat)', () => {
    const p = new PerfController();
    let t = 0;
    for (let i = 0; i < 60; i++) p.sample({ now: (t += 33), cpuMs: 25, skipped: false });
    expect(p.level).toBeGreaterThan(0);
  });
});

describe('settings', () => {
  it('ignores corrupt values', () => {
    const s = sanitize({ mode: 'party', strength: 9, zoom: 3, sightDistance: 75, debug: 'yes' });
    expect(s.mode).toBe(DEFAULT_SETTINGS.mode);
    expect(s.strength).toBe(1);
    expect(s.zoom).toBe(1);
    expect(s.sightDistance).toBeNull();
    expect(s.debug).toBe(false);
  });
});
