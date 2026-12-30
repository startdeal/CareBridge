/**
 * Asking how a call went, once the person is back from the phone's dialer. A tap on Call only notes that a call may
 * follow. The question comes when the page was left for the dialer and is seen again, and nothing is recorded unless
 * the person answers it. The note is kept for this tab only, because phones often reload a page after a long call.
 */
export interface PendingCall { /** One per tap: the server saves it once, however often it is sent. */ id: string; user: string; lead: string; name: string; at: number; left: boolean }

const KEY = 'carebridge-call';
/** Leaving the page later than this after the tap has nothing to do with the call. */
const LEAVES_WITHIN = 60_000;
const FORGOTTEN_AFTER = 12 * 3_600_000;

let memory: PendingCall | null = null; // when storage is unavailable
const read = (): PendingCall | null => { try { return JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as PendingCall | null; } catch { return memory; } };
const write = (c: PendingCall | null) => { memory = c; try { if (c) sessionStorage.setItem(KEY, JSON.stringify(c)); else sessionStorage.removeItem(KEY); } catch { /* storage unavailable */ } };

export function startCall(c: Pick<PendingCall, 'user' | 'lead' | 'name'>) {
  write({ ...c, id: [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''), at: Date.now(), left: false });
}
/** Answered, or no call was made. Another call that has started since is left alone. */
export function endCall(id: string) { if (read()?.id === id) write(null); }

/** Calls `ask` each time the person is back from a call that has not been answered for yet. Returns a stop function. */
export function watchCalls(user: string, ask: (c: PendingCall) => void) {
  const away = () => {
    const c = read();
    if (c && !c.left) write(Date.now() - c.at <= LEAVES_WITHIN ? { ...c, left: true } : null);
  };
  const back = () => {
    if (document.hidden) return;
    const c = read();
    if (!c?.left) return;
    if (c.user !== user || Date.now() - c.at > FORGOTTEN_AFTER) write(null); else ask(c);
  };
  const seen = () => (document.hidden ? away() : back());
  // A dialer that covers the page hides it; one that opens beside it (laptops, split screen) only takes the focus.
  document.addEventListener('visibilitychange', seen);
  window.addEventListener('blur', away);
  window.addEventListener('focus', back);
  window.addEventListener('pagehide', away);
  window.addEventListener('pageshow', back);
  back(); // the page was loaded again during the call
  return () => {
    document.removeEventListener('visibilitychange', seen);
    window.removeEventListener('blur', away);
    window.removeEventListener('focus', back);
    window.removeEventListener('pagehide', away);
    window.removeEventListener('pageshow', back);
  };
}
