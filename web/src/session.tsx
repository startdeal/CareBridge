import { createContext, useContext, type ReactNode } from 'react';
import type { Permission } from '@sscc/shared';
import { api, ApiError, queryClient, useAction, type Me } from './api.ts';

const Ctx = createContext<Me | null>(null);
export const SessionProvider = ({ me, children }: { me: Me; children: ReactNode }) => <Ctx value={me}>{children}</Ctx>;
export const useMe = () => useContext(Ctx)!;
/** Decides what to show. The server checks every permission again on its own. */
export function useCan() {
  const me = useMe();
  return (p: Permission) => me.permissions.includes(p);
}
/** What the person may do with other people's sales targets. */
export function useTargetRights() {
  const can = useCan(), add = can('leads.targets_create'), change = can('leads.targets_edit'), remove = can('leads.targets_delete');
  return { add, change, remove, any: add || change || remove };
}

const ended = (e: unknown) => e instanceof ApiError && e.status === 401;
/** Who is signed in, as the server sees it; null when nobody is. */
export const meQuery = {
  queryKey: ['/auth/me'],
  queryFn: (): Promise<Me | null> => api.get<Me>('/auth/me').catch((e) => { if (ended(e)) return null; throw e; }),
  staleTime: 30_000,
};

let signingOut = false;
/** Where to go after signing in again: the page the session ended on, but not after choosing to sign out. */
export const returnTo = (from: string) => (signingOut ? null : { from });

/** Ends the session on the server, forgets everything loaded for it, and starts a clean page at the sign-in form. */
async function signOut() {
  signingOut = true;
  await api.post('/auth/logout').catch((e) => { if (!ended(e)) { signingOut = false; throw e; } }); // already ended counts as signed out
  await queryClient.cancelQueries(); // an answer still on its way must not bring the person back
  queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== meQuery.queryKey[0] });
  queryClient.setQueryData(meQuery.queryKey, null);
  location.replace('/login');
}
export const useSignOut = () => useAction(signOut);

/**
 * Back and Forward can revive a page exactly as it was left, signed-in content included, without loading it again
 * (the browser's back/forward cache). Such a page stays hidden until the server confirms the same person is still
 * signed in; otherwise it is loaded afresh. Moves within the app recheck the session too.
 */
export function guardBackForward() {
  const page = document.documentElement.style;
  window.addEventListener('pagehide', (e) => { if (e.persisted) page.opacity = '0'; });
  window.addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    void (async () => {
      const before = queryClient.getQueryData<Me | null>(meQuery.queryKey)?.id;
      await queryClient.cancelQueries({ queryKey: meQuery.queryKey });
      const now = await queryClient.fetchQuery({ ...meQuery, staleTime: 0, retry: false }).catch(() => undefined);
      if (now === undefined || now?.id !== before) location.reload();
      else page.opacity = '';
    })();
  });
  window.addEventListener('popstate', () => void queryClient.invalidateQueries({ queryKey: meQuery.queryKey }));
}
