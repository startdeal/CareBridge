// Live notification updates (Server-Sent Events). While the stream is up, notification polling is switched off;
// whenever it is down (reconnecting, server unavailable, older browser) the usual 20-second polling takes over.
// The same stream says when attendance or leave changes (for Admin, anyone's; otherwise a decision or new times), and
// what is on screen is reloaded.
// It also says when a ticket's files change in SocialSell, so an open ticket shows them without a manual refresh, and
// when an internal conversation has a new message or was read.
import { useEffect, useSyncExternalStore } from 'react';
import type { Query } from '@tanstack/react-query';
import { queryClient } from './api.ts';

let live = false;
const listeners = new Set<() => void>();
function setLive(v: boolean) {
  if (live === v) return;
  live = v;
  listeners.forEach((f) => f());
}
/** True while live updates are arriving, so notification polling can pause. */
export const useLive = () => useSyncExternalStore((f) => { listeners.add(f); return () => { listeners.delete(f); }; }, () => live);

const COUNT = '/notifications/unread-count';
const isNotices = (key: readonly unknown[]) => typeof key[0] === 'string' && key[0].startsWith('/notifications') && key[0] !== COUNT;

/**
 * What a punch, a request, a decision or new times change: for Admin the list, today's summary and waiting requests;
 * for an employee their own day, history and leave. Only those on screen are requested again.
 */
const isAttendance = (key: readonly unknown[]) => typeof key[0] === 'string' && /^\/(attendance(\/summary|\/me|\/me\/history|\/early-checkouts)?|leave(\/me)?)(\?|$)/.test(key[0]);

/**
 * A ticket's files changed in SocialSell (or, without an ID, may have while the stream was down). Its page may be under
 * its ID or its number, so it is found by what was loaded. A ticket looked at earlier is forgotten, so opening it again
 * never shows a removed file from memory; the ticket on screen, and the lists, which count files, are requested again.
 */
function ticketChanged(id?: string) {
  const isTicket = (q: Query) => {
    const data = q.state.data as { id?: string } | undefined;
    return typeof q.queryKey[0] === 'string' && /^\/tickets\/[^/?]+$/.test(q.queryKey[0]) && (!data || (id ? data.id === id : !!data.id));
  };
  const isList = (q: Query) => typeof q.queryKey[0] === 'string' && /^\/tickets(\?|$)/.test(q.queryKey[0]);
  queryClient.removeQueries({ type: 'inactive', predicate: isTicket });
  void queryClient.invalidateQueries({ predicate: (q) => isTicket(q) || isList(q) }, { cancelRefetch: !!id });
}

/**
 * An internal conversation changed (or, without an ID, any may have while the stream was down): the unread count, the
 * list and that conversation are requested again where they are on screen, and forgotten where they are not.
 */
const isMessages = (key: readonly unknown[], id?: string) => typeof key[0] === 'string' && key[0].startsWith('/messages/') && !/^\/messages\/people/.test(key[0]) && (!id || !key[0].startsWith('/messages/conversations/') || key[0].startsWith(`/messages/conversations/${id}`));
const messagesChanged = (id?: string) => void queryClient.invalidateQueries({ predicate: (q) => isMessages(q.queryKey, id) }, { cancelRefetch: !!id });

/** Mount once for a signed-in person. Opens the stream while the tab is visible and closes it when hidden or signed out. */
export function useNotificationStream() {
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    let es: EventSource | null = null;
    let retry: number | undefined;
    let wait = 5_000;
    let connected = false; // had a working stream before, so a new one means updates may have been missed
    const open = () => {
      window.clearTimeout(retry);
      if (es || document.hidden) return;
      const s = new EventSource('/api/notifications/stream'); // same origin, so the session cookie goes with it
      es = s;
      s.addEventListener('open', () => { wait = 5_000; });
      s.addEventListener('ticket', (e) => ticketChanged((JSON.parse((e as MessageEvent<string>).data) as { id: string }).id));
      s.addEventListener('message', (e) => { const { data } = e as MessageEvent<string>; if (data) messagesChanged((JSON.parse(data) as { id: string }).id); });
      s.addEventListener('attendance', () => { void queryClient.invalidateQueries({ predicate: (q) => isAttendance(q.queryKey) }); });
      // The person's own role or its permissions changed: first who they are now (menu and pages follow), then what is on screen.
      s.addEventListener('access', () => { void queryClient.invalidateQueries({ queryKey: ['/auth/me'] }).then(() => queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] !== '/auth/me' })); });
      s.addEventListener('notifications', (e) => {
        // Live from the first message, which the server sends at once, not from the connection opening: a proxy that
        // holds messages back (Cloudflare Quick Tunnels do not support these streams) must leave polling on.
        if (!live && connected) void queryClient.invalidateQueries({ predicate: (q) => isAttendance(q.queryKey) || q.queryKey[0] === '/auth/me' }, { cancelRefetch: false });
        if (!live && connected) { ticketChanged(); messagesChanged(); }
        connected = true;
        setLive(true);
        const { unread } = JSON.parse((e as MessageEvent<string>).data) as { unread: number };
        queryClient.setQueryData([COUNT], { count: unread });
        void queryClient.invalidateQueries({ predicate: (q) => isNotices(q.queryKey) });
      });
      s.addEventListener('error', () => {
        // The server ends the stream when the session ends (signed out in another tab, or deactivated): check at once.
        if (live || s.readyState === EventSource.CLOSED) void queryClient.invalidateQueries({ queryKey: ['/auth/me'] });
        setLive(false); // polling covers the gap while the browser reconnects
        if (s.readyState !== EventSource.CLOSED) return;
        // Refused (signed out, or the server is unavailable): try again later, more slowly each time.
        es = null;
        retry = window.setTimeout(open, wait);
        wait = Math.min(wait * 2, 60_000);
      });
    };
    const close = () => { window.clearTimeout(retry); es?.close(); es = null; setLive(false); };
    // Hidden tabs did not poll before either; on return the stream reopens and sends the current count.
    const onVisibility = () => (document.hidden ? close() : open());
    document.addEventListener('visibilitychange', onVisibility);
    open();
    return () => { document.removeEventListener('visibilitychange', onVisibility); close(); };
  }, []);
}
