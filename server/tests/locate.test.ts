// The search for a location that the punch screen runs (web/src/locate.ts), with a pretend device and clock.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type R = { latitude: number; longitude: number; accuracy: number; age: () => number };
type S = { reading: R | null; check: unknown; error: string | null; done: boolean; readings: number; seconds: number; firstAccuracy: number | null };
type Find = (o: { geo: unknown; seconds: number; enough: number; longer?: { seconds: number; accepted: (c: unknown) => boolean }; check?: (r: R) => Promise<unknown>; onChange: (s: S) => void }) => () => void;
// By a path the type check does not follow: that file is written for the browser and is checked with the web app.
const file = new URL('../../web/src/locate.ts', import.meta.url).href;
const { findLocation } = await import(file) as { findLocation: Find };

/** A device whose readings are given by when it is asked: accuracy in metres, an error code, or null for no answer. */
function device(answer: (seconds: number, n: number) => number | null | { error: number } | { accuracy: number; timestamp: number }) {
  const t0 = Date.now(), watching = new Set<number>(); let n = 0, asked = 0;
  const options: unknown[] = [];
  return {
    watching, options, get asked() { return asked; },
    geo: {
      watchPosition: (_ok: unknown, _fail: unknown, o: unknown) => { options.push(o); watching.add(++n); return n; },
      clearWatch: (id: number) => { watching.delete(id); },
      getCurrentPosition: (ok: (p: unknown) => void, fail: (e: unknown) => void, o: unknown) => {
        options.push(o);
        const a = answer((Date.now() - t0) / 1000, asked++);
        setTimeout(() => {
          if (a === null) return;
          if (typeof a === 'object' && 'error' in a) fail({ code: a.error, PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 });
          else ok({ coords: { latitude: 12, longitude: 77, accuracy: typeof a === 'number' ? a : a.accuracy }, timestamp: typeof a === 'number' ? Date.now() : a.timestamp });
        }, 100);
      },
    },
  };
}
const verdict = (needed: number) => (r: R) => Promise.resolve({ accurate: r.accuracy <= needed });
function run(d: ReturnType<typeof device> | null, o: { enough?: number; longer?: boolean; check?: (r: R) => Promise<unknown> } = {}) {
  const seen: S[] = [];
  const stop = findLocation({ geo: d?.geo, seconds: 25, enough: o.enough ?? 50, check: o.check, longer: o.longer ? { seconds: 60, accepted: (c) => !!(c as { accurate?: boolean } | null)?.accurate } : undefined, onChange: (s) => seen.push(s) });
  return { seen, stop, last: () => seen.at(-1)! };
}
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('finding the location for a punch', () => {
  it('waits for a better reading on a laptop instead of judging the first one', async () => {
    const d = device((s) => (s < 6 ? 212 : s < 12 ? 139 : 96)), s = run(d, { check: verdict(100) });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(s.last()).toMatchObject({ done: false, reading: { accuracy: 212 }, check: { accurate: false } });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(s.last()).toMatchObject({ done: false, reading: { accuracy: 96 }, check: { accurate: true } }); // may punch already
    await vi.advanceTimersByTimeAsync(12_000);
    expect(s.last()).toMatchObject({ done: true, error: null, firstAccuracy: 212, reading: { accuracy: 96 } });
    // A reading is never shown with the answer for another one.
    for (const x of s.seen) if (x.check) expect((x.check as { accurate: boolean }).accurate).toBe(x.reading!.accuracy <= 100);
    expect(d.options).toEqual(d.options.map(() => ({ enableHighAccuracy: true, maximumAge: 0, timeout: 15_000 })));
  });

  it('stops after the time is up, keeps the most precise reading, and reads nothing more', async () => {
    const d = device((_s, n) => [139, 212, 180][n % 3]!), check = vi.fn(verdict(100)), s = run(d, { check });
    await vi.advanceTimersByTimeAsync(26_000);
    expect(s.last()).toMatchObject({ done: true, reading: { accuracy: 139 }, check: { accurate: false } });
    expect(s.last().seconds).toBeCloseTo(25, 0);
    expect(check).toHaveBeenCalledTimes(1); // only a more precise reading is worth asking about
    const n = d.asked, updates = s.seen.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect([d.asked, s.seen.length, d.watching.size]).toEqual([n, updates, 0]);
  });

  it('gives a computer longer while no reading is good enough, and stops as soon as one is', async () => {
    const d = device((s) => (s < 10 ? 212 : s < 33 ? 139 : 96)), s = run(d, { check: verdict(100), longer: true });
    await vi.advanceTimersByTimeAsync(26_000);
    expect(s.last()).toMatchObject({ done: false, reading: { accuracy: 139 }, check: { accurate: false } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.last()).toMatchObject({ done: true, reading: { accuracy: 96 }, check: { accurate: true } });
    expect(d.watching.size).toBe(0);
    // Never past its limit, and never accepting what is not good enough.
    const poor = device(() => 139), p = run(poor, { check: verdict(100), longer: true });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(p.last().done).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(p.last()).toMatchObject({ done: true, reading: { accuracy: 139 }, check: { accurate: false } });
    const asked = poor.asked;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(poor.asked).toBe(asked);
    // With an accepted reading it ends at the usual time; so does a phone, accepted or not.
    const good = run(device(() => 90), { check: verdict(100), longer: true }), phone = run(device(() => 139), { check: verdict(100) });
    await vi.advanceTimersByTimeAsync(26_000);
    expect([good.last().done, phone.last().done]).toEqual([true, true]);
    // A slow start: the first answer only after half a minute.
    const slow = run(device((s) => (s < 30 ? { error: 3 } : 80)), { check: verdict(100), longer: true });
    await vi.advanceTimersByTimeAsync(34_000);
    expect(slow.last()).toMatchObject({ done: true, error: null, reading: { accuracy: 80 } });
  });

  it('ends at once on a phone with a precise reading', async () => {
    const d = device(() => 12.2), s = run(d, { check: verdict(100) });
    await vi.advanceTimersByTimeAsync(200);
    expect(s.last()).toMatchObject({ done: true, reading: { accuracy: 13 }, readings: 1, check: { accurate: true } });
    expect(d.watching.size).toBe(0);
    expect(s.last().reading!.age()).toBe(100); // the time since the device gave it
    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.last().reading!.age()).toBe(30_100);
    expect(d.asked).toBe(1);
  });

  it('takes the first reading when no office area is set', async () => {
    const s = run(device(() => 900), { enough: Infinity });
    await vi.advanceTimersByTimeAsync(200);
    expect(s.last()).toMatchObject({ done: true, check: null, reading: { accuracy: 900 } });
  });

  it('says why there is no location', async () => {
    const denied = run(device(() => ({ error: 1 })));
    await vi.advanceTimersByTimeAsync(200);
    expect(denied.last()).toMatchObject({ done: true, error: 'denied', reading: null });
    const off = run(device(() => ({ error: 2 })));
    await vi.advanceTimersByTimeAsync(7_000);
    expect(off.last()).toMatchObject({ done: true, error: 'unavailable' });
    const silent = run(device(() => null));
    await vi.advanceTimersByTimeAsync(25_100);
    expect(silent.last()).toMatchObject({ done: true, error: 'timeout' });
    const none = run(null);
    await vi.advanceTimersByTimeAsync(10);
    expect(none.last()).toMatchObject({ done: true, error: 'unsupported' });
  });

  it('gets past a moment without a location, and keeps a reading if a later one fails', async () => {
    const d = device((_s, n) => (n === 0 ? { error: 2 } : n === 1 ? 80 : { error: 2 })), s = run(d, { check: verdict(100) });
    await vi.advanceTimersByTimeAsync(26_000);
    expect(s.last()).toMatchObject({ done: true, error: null, reading: { accuracy: 80 }, check: { accurate: true } });
  });

  it('does not take an old reading for a new one, but allows for a clock that is wrong', async () => {
    const saved = Date.now() - 10 * 60_000;
    // The device repeats a precise reading from ten minutes ago, then has a real, less precise one.
    const a = run(device((_s, n) => (n < 2 ? { accuracy: 5, timestamp: saved } : 90)), { check: verdict(100) });
    await vi.advanceTimersByTimeAsync(26_000);
    expect(a.last()).toMatchObject({ done: true, reading: { accuracy: 90 } });
    // With only the old one, its true age is passed on, and the server refuses it.
    const s2 = Date.now() - 10 * 60_000, b = run(device(() => ({ accuracy: 5, timestamp: s2 })), { check: verdict(100) });
    await vi.advanceTimersByTimeAsync(26_000);
    expect(b.last().reading!.age()).toBeGreaterThan(300_000);
    // A phone whose clock is ten minutes slow or fast: the stamps move with the time, so the readings are live.
    for (const wrong of [-10, 10]) {
      const c = run(device(() => ({ accuracy: 15, timestamp: Date.now() + wrong * 60_000 })), { check: verdict(100) });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(c.last()).toMatchObject({ done: true, reading: { accuracy: 15 } });
      expect(c.last().reading!.age()).toBeLessThan(5_000);
    }
  });

  it('asks again when the connection drops, and stops when the screen closes', async () => {
    let n = 0;
    const s = run(device(() => 20), { check: () => (n++ ? Promise.resolve({ accurate: true }) : Promise.reject(new Error('offline'))) });
    await vi.advanceTimersByTimeAsync(300);
    expect(s.last()).toMatchObject({ done: true, check: { accurate: true } });
    const down = run(device(() => 20), { check: () => Promise.reject(new Error('offline')) });
    await vi.advanceTimersByTimeAsync(300);
    expect(down.last()).toMatchObject({ done: true, check: 'failed' });
    const d = device(() => 200), closed = run(d, { check: verdict(100) });
    await vi.advanceTimersByTimeAsync(3_000);
    closed.stop();
    const [asked, updates] = [d.asked, closed.seen.length];
    await vi.advanceTimersByTimeAsync(60_000);
    expect([d.asked, closed.seen.length, d.watching.size]).toEqual([asked, updates, 0]);
  });
});
