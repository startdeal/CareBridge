// Finds where the person is for a punch. The first reading is often the worst: a phone starts from the network before
// its GPS answers, and a laptop (no GPS) refines its position as it finds more Wi-Fi networks. So readings are taken for
// a short while and the most precise one is used. A computer may be given longer while none is good enough: its readings
// come and go with the Wi-Fi around it. It stops by itself, and nothing is read after that.
import type { LocationError } from '@sscc/shared';

export interface Reading { latitude: number; longitude: number; /** Metres, rounded up. */ accuracy: number; /** How old it is by now, in milliseconds. */ age: () => number }
export interface Search<C> {
  /** The most precise reading so far, always together with its own check. */
  reading: Reading | null; check: C | 'failed' | null;
  /** Why there is no reading at all; set only when done. */
  error: LocationError | null;
  done: boolean; readings: number; seconds: number; firstAccuracy: number | null;
}
interface Options<C> {
  geo: Geolocation | undefined;
  /** Give up improving after this long. */
  seconds: number;
  /** Without an accepted reading by then, go on until this many seconds, or until one is accepted. */
  longer?: { seconds: number; accepted: (c: C | 'failed' | null) => boolean };
  /** Precise enough to stop at once, in metres. */
  enough: number;
  /** Asks the server about a reading. Called one at a time, and only when a reading is more precise than the last. */
  check?: (r: Reading) => Promise<C>;
  onChange: (s: Search<C>) => void;
}

const FRESH = 60_000, EVERY = 2_000, FAILS = 3;

/** Starts looking; returns a function that stops it. */
export function findLocation<C>({ geo, seconds, longer, enough, check, onChange }: Options<C>): () => void {
  const started = performance.now();
  const s: Search<C> = { reading: null, check: null, error: null, done: false, readings: 0, seconds: 0, firstAccuracy: null };
  let best: Reading | null = null, old: Reading | null = null, checked: Reading | null = null;
  let last: { time: number; off: number } | null = null, checking = false, over = false, stopped = false, fails = 0, extended = false, why: LocationError = 'timeout';
  let watch: number | undefined, again: ReturnType<typeof setTimeout> | undefined;
  const say = () => { if (!stopped) { s.seconds = (performance.now() - started) / 1000; onChange({ ...s }); } };
  const quiet = () => { if (watch !== undefined) geo!.clearWatch(watch); clearTimeout(again); clearTimeout(limit); };
  // An answer that did not come (the connection dropped for a moment) is asked for once more.
  const finish = () => { over = true; quiet(); best ??= old; if (s.check === 'failed') checked = null; settle(); };

  /** Shows the best reading once the server has answered for it, and ends the search when there is nothing left to wait for. */
  const settle = () => {
    if (stopped || checking || s.done) return;
    if (best && best !== checked) {
      const r = best;
      if (check) {
        // The first one is shown at once; later ones replace it together with their answer.
        if (!s.reading) { s.reading = r; say(); }
        checking = true;
        const answered = (c: C | 'failed') => { checking = false; checked = r; s.reading = r; s.check = c; if (!over && (r.accuracy <= enough || (extended && longer!.accepted(c)))) finish(); else settle(); };
        check(r).then(answered, () => answered('failed'));
        return;
      }
      checked = r; s.reading = r;
      if (r.accuracy <= enough && !over) { finish(); return; }
    }
    if (over) { s.done = true; if (!s.reading) s.error = why; }
    say();
  };

  const take = (p: GeolocationPosition) => {
    if (over || stopped) return;
    fails = 0;
    const { latitude, longitude, accuracy } = p.coords;
    // The age is measured on this device alone, so it does not matter whether its clock agrees with the server's. A phone
    // whose clock is wrong may still stamp readings with satellite time; those look old, or from the future, without being
    // so. The next reading then tells: when they are live, the stamp has moved on and the difference has not. Otherwise
    // the device is repeating an old reading, which keeps its age: it is used only if there is no other, and the server
    // refuses it if it is too old.
    const time = p.timestamp || Date.now(), off = Date.now() - time;
    const live = last !== null && time > last.time && Math.abs(off - last.off) < 5_000;
    const repeat = last !== null && time === last.time;
    last = { time, off };
    const fresh = Math.abs(off) <= FRESH || live, was = live && Math.abs(off) > FRESH ? 0 : Math.abs(off) <= FRESH ? Math.max(0, off) : Math.abs(off);
    // Two clocks: the wall clock can be corrected meanwhile, and the other one stops on some phones while they sleep.
    const wall = Date.now(), tick = performance.now();
    const r: Reading = { latitude, longitude, accuracy: Math.ceil(accuracy), age: () => Math.round(was + Math.max(0, Date.now() - wall, performance.now() - tick)) };
    if (!repeat) { s.readings++; s.firstAccuracy ??= r.accuracy; }
    if (!fresh) { if (!old || r.age() < old.age()) old = r; return; }
    if (!best || r.accuracy < best.accuracy) best = r;
    settle();
  };
  const fail = (e: GeolocationPositionError) => {
    if (over || stopped) return;
    if (e.code === e.PERMISSION_DENIED) { why = 'denied'; finish(); return; }
    why = e.code === e.TIMEOUT ? 'timeout' : 'unavailable';
    // Location is switched off, or there is nothing to find it with. With a reading in hand, just keep that one.
    if (why === 'unavailable' && !best && !old && ++fails >= FAILS) finish();
  };

  let limit = setTimeout(() => {
    if (!longer || longer.accepted(s.check)) { finish(); return; }
    extended = true;
    limit = setTimeout(finish, (longer.seconds - seconds) * 1000);
  }, seconds * 1000);
  if (!geo) { why = 'unsupported'; queueMicrotask(finish); } else {
    // Never a saved position (maximumAge 0). The watch keeps the GPS on, so it can settle; asking again as well makes a
    // laptop scan for Wi-Fi again, as its watch is silent while the position stays the same.
    const options: PositionOptions = { enableHighAccuracy: true, maximumAge: 0, timeout: 15_000 };
    const ask = () => { if (!over && !stopped) geo.getCurrentPosition((p) => { take(p); next(); }, (e) => { fail(e); next(); }, options); };
    const next = () => { if (!over && !stopped) again = setTimeout(ask, EVERY); };
    watch = geo.watchPosition(take, (e) => { if (e.code === e.PERMISSION_DENIED) fail(e); }, options);
    if (over) geo.clearWatch(watch);
    ask();
  }
  return () => { stopped = true; quiet(); };
}
