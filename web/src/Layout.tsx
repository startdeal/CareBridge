import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { Bell, Blocks, CalendarCheck, ChartNoAxesColumn, FileClock, Inbox, KeyRound, LayoutDashboard, LogOut, Menu, MessagesSquare, Moon, Plus, Search, Settings, Sun, Target, UserCog, Users, X, type LucideIcon } from 'lucide-react';
import { isAttendanceRole, type Permission } from '@sscc/shared';
import { api, queryClient, useAction, useGet, type Me, type Notice, type Page } from './api.ts';
import { CallOutcomePrompt } from './LeadContact.tsx';
import { NoticeList } from './pages/Notifications.tsx';
import { useCan, useMe, useSignOut } from './session.tsx';
import { Avatar, Button, cx, Load, PageBoundary } from './ui.tsx';
import { useLive, useNotificationStream } from './live.ts';

interface NavItem { to: string; label: string; icon: LucideIcon; p?: Permission; /** Instead of a permission: who the page is for. */ who?: (me: Me) => boolean; /** Also needs one of these, or the page would have nothing on it. */ any?: Permission[]; admin?: boolean }
export const NAV: NavItem[] = [
  { to: '/dashboard', label: 'Dashboard', icon: LayoutDashboard, p: 'dashboard.view' },
  { to: '/tickets', label: 'Tickets', icon: Inbox, p: 'tickets.view' },
  { to: '/customers', label: 'Customers', icon: Users, p: 'customers.view' },
  { to: '/leads', label: 'Leads', icon: Target, p: 'leads.view' },
  { to: '/services', label: 'Services', icon: Blocks, p: 'services.view' },
  { to: '/messages', label: 'Messages', icon: MessagesSquare, who: () => true },
  { to: '/attendance', label: 'Attendance', icon: CalendarCheck, who: (me) => keepsAttendance(me) },
  { to: '/reports', label: 'Reports', icon: ChartNoAxesColumn, p: 'reports.view', any: ['tickets.view', 'customers.view'] },
  { to: '/users', label: 'Team', icon: UserCog, p: 'users.view', admin: true },
  { to: '/attendance', label: 'Attendance', icon: CalendarCheck, who: (me) => me.isAdmin, admin: true },
  { to: '/roles', label: 'Roles', icon: KeyRound, p: 'roles.manage', admin: true },
  { to: '/audit', label: 'Audit log', icon: FileClock, p: 'audit.view', admin: true },
  { to: '/settings', label: 'Settings', icon: Settings, p: 'settings.manage', admin: true },
];

/** The pages this person has. Routes and the start page use the same list as the menu. */
export const opens = (n: NavItem, can: (p: Permission) => boolean, me: Me) => (n.who ? n.who(me) : !!n.p && can(n.p)) && (!n.any || n.any.some(can));
/** Attendance and leave are kept for people with a Sales or Developer role; Admin manages everyone's. The server checks the same. */
export const keepsAttendance = (me: Me) => !me.isAdmin && isAttendanceRole(me.roleType);

/** The wordmark takes the colour of the text around it. */
export const Logo = ({ className }: { className?: string }) => (
  <span className={cx('flex items-center gap-2 text-[17px] leading-none font-semibold tracking-[-0.02em]', className)}>
    <svg viewBox="0 0 28 14" aria-hidden className="h-[11px] shrink-0" fill="var(--primary)"><path d="M0 0h28v14h-4.5a9.5 8.5 0 0 0-19 0H0z" /></svg>CareBridge
  </span>
);

export function useTheme() {
  const [theme, set] = useState(document.documentElement.dataset.theme);
  return { theme, toggle: () => {
    const t = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem('sscc-theme', t); } catch { /* storage unavailable */ }
    set(t);
  } };
}

export function ThemeToggle({ className }: { className?: string }) {
  const { theme, toggle } = useTheme();
  const label = theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
  return <Button kind="ghost" icon={theme === 'dark' ? Sun : Moon} aria-label={label} title={label} onClick={toggle} className={className} />;
}

/** How many internal messages are waiting; nothing when none are. */
const Unread = ({ n, className }: { n: number; className?: string }) => (n > 0 ? <span className={cx('num min-w-[18px] rounded-full bg-primary px-1 text-center text-[11px] leading-[18px] font-semibold text-on-primary', className)}>{n > 99 ? '99+' : n}<span className="sr-only"> unread</span></span> : null);

/** Closes a popup on outside click or Escape. */
export function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) close(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key); };
  });
  return ref;
}

function Bells() {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  useNotificationStream();
  const live = useLive(); // while live updates arrive, polling pauses; otherwise it is the fallback
  const count = useGet<{ count: number }>('/notifications/unread-count', { poll: live ? undefined : 20_000 }).data?.count ?? 0;
  const list = useGet<Page<Notice>>(open ? '/notifications?pageSize=8' : null);
  const readAll = useAction(() => api.post('/notifications/read-all'));
  return (
    <div className="relative" ref={ref}>
      <Button kind="ghost" aria-label={count ? `Notifications, ${count} unread` : 'Notifications'} aria-expanded={open} onClick={() => { setOpen(!open); void queryClient.invalidateQueries({ queryKey: ['/notifications?pageSize=8'] }); }} className="btn-icon relative">
        <Bell size={18} />{count > 0 && <span className="num absolute -top-px -right-0.5 min-w-[17px] rounded-full bg-primary px-1 text-center text-[10.5px] leading-[17px] font-semibold text-on-primary">{count > 99 ? '99+' : count}</span>}
      </Button>
      {open && (
        <div className="menu fixed inset-x-3 top-16 z-40 overflow-hidden sm:absolute sm:inset-auto sm:top-11 sm:right-0 sm:w-[400px]">
          <div className="flex items-center justify-between border-b border-line px-4 py-3"><h2>Notifications</h2>{count > 0 && <button className="link text-sm" onClick={() => readAll.mutate()}>Mark all as read</button>}</div>
          <div className="max-h-[60dvh] overflow-y-auto px-4"><Load q={list} rows={4}>{(d) => <NoticeList items={d.items} onOpen={() => setOpen(false)} />}</Load></div>
          <Link to="/notifications" onClick={() => setOpen(false)} className="link block border-t border-line py-2.5 text-center">See all notifications</Link>
        </div>
      )}
    </div>
  );
}

function UserMenu() {
  const me = useMe();
  const go = useNavigate();
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const out = useSignOut();
  const item = 'flex w-full items-center gap-2.5 px-4 py-2 text-left hover:bg-hover';
  return (
    <div className="relative" ref={ref}>
      <button aria-label="Your account" aria-expanded={open} onClick={() => setOpen(!open)} className="ml-1.5 flex rounded-full"><Avatar name={me.name} size={32} /></button>
      {open && (
        <div className="menu absolute top-11 right-0 z-40 w-60 overflow-hidden py-1.5">
          <div className="border-b border-line px-4 pt-1.5 pb-3"><p className="truncate font-medium">{me.name}</p><p className="truncate text-sm text-muted">{me.email}</p><p className="text-sm text-muted">{me.role}, {me.settings.companyName}</p></div>
          <button className={cx(item, 'mt-1.5')} onClick={() => { setOpen(false); void go('/account'); }}><UserCog size={16} />Your account</button>
          <button className={item} onClick={() => out.mutate()}><LogOut size={16} />Sign out</button>
        </div>
      )}
    </div>
  );
}

/** Opens the ticket list with this search, from any page. */
function TicketSearch() {
  const go = useNavigate();
  return (
    <form role="search" className="relative hidden w-72 sm:block" onSubmit={(e) => { e.preventDefault(); const box = e.currentTarget.elements.namedItem('q') as HTMLInputElement; const q = box.value.trim(); if (q) { box.value = ''; box.blur(); void go(`/tickets?view=all&q=${encodeURIComponent(q)}`); } }}>
      <Search size={16} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-faint" />
      <input name="q" type="search" className="input" style={{ paddingLeft: 36 }} placeholder="Find a ticket" aria-label="Find a ticket" />
    </form>
  );
}

const base = (n: NavItem, path: string) => path === n.to || path.startsWith(`${n.to}/`);

export function Layout() {
  const me = useMe();
  const can = useCan();
  const [menu, setMenu] = useState(false);
  const { pathname, search } = useLocation();
  const queues = useGet<{ open: number }>(can('tickets.view') ? '/tickets/queues' : null, { poll: 30_000 }).data;
  // New messages arrive through the same live stream as notifications; polling only covers for it while it is down.
  const unread = useGet<{ count: number }>('/messages/unread-count', { poll: useLive() ? undefined : 20_000 }).data?.count ?? 0;
  useEffect(() => { window.scrollTo(0, 0); setMenu(false); }, [pathname]);
  const items = NAV.filter((n) => opens(n, can, me));
  const main = items.filter((n) => !n.admin), admin = items.filter((n) => n.admin);
  const newTicket = can('tickets.create') && can('customers.view'); // a ticket is raised for a customer
  // These pages have their own "New ticket" button.
  const ownButton = pathname === '/tickets' || pathname.startsWith('/customers/');
  const link = (n: NavItem) => (
    <NavLink key={n.to} to={n.to} className="nav-item"><n.icon size={17} strokeWidth={1.6} />{n.label}{n.to === '/tickets' && !!queues?.open && <span className="num ml-auto text-sm" title={`${queues.open} open`}>{queues.open}</span>}{n.to === '/messages' && <Unread n={unread} className="ml-auto" />}</NavLink>
  );
  // The bottom bar on phones and tablets has room for four pages; the rest are behind "More".
  const bar = main.slice(0, 4), rest = [...main.slice(4), ...admin];
  const cell = (on: boolean) => cx('flex min-w-0 flex-1 flex-col items-center justify-center gap-1 py-2.5 text-xs leading-none font-medium', on ? 'text-accent' : 'text-muted');
  return (
    <div className="min-h-dvh pb-20 lg:grid lg:grid-cols-[224px_minmax(0,1fr)] lg:pb-0">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:bg-surface focus:px-3 focus:py-2">Skip to content</a>
      <aside className="sticky top-0 flex h-dvh flex-col overflow-y-auto border-r border-line bg-side px-3 pb-5 max-lg:hidden">
        <Link to="/" title={me.settings.companyName} className="flex h-16 shrink-0 items-center px-3"><Logo /></Link>
        <nav aria-label="Main" className="mt-2 space-y-0.5">{main.map(link)}</nav>
        {admin.length > 0 && <nav aria-label="Admin" className="mt-7 space-y-0.5"><p className="px-3 pb-1.5 text-sm text-faint">Admin</p>{admin.map(link)}</nav>}
      </aside>
      <div className="min-w-0">
        <header className="sticky top-0 z-30 border-b border-line bg-bg">
          <div className="mx-auto flex h-14 max-w-[1280px] items-center gap-1 px-4 sm:px-8 lg:h-16 lg:px-10">
            <Link to="/" title={me.settings.companyName} className="mr-5 lg:hidden"><Logo /></Link>
            {can('tickets.view') && <TicketSearch />}
            <div className="ml-auto flex items-center gap-1">
              {newTicket && !ownButton && <Link to="/tickets?new=1" className="btn btn-sm mr-2 max-lg:hidden"><Plus size={15} />New ticket</Link>}
              <ThemeToggle /><Bells /><UserMenu />
            </div>
          </div>
        </header>
        <main id="main" className="mx-auto max-w-[1280px] px-4 py-7 sm:px-8 lg:px-10 lg:py-9"><PageBoundary at={pathname + search}><Outlet /></PageBoundary></main>
      </div>

      <CallOutcomePrompt />
      {menu && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-black/40" onClick={() => setMenu(false)} />
          <div className="absolute inset-x-0 bottom-0 max-h-[80dvh] overflow-y-auto rounded-t-lg bg-bg px-5 pt-5 pb-24">
            {newTicket && <Link to="/tickets?new=1" onClick={() => setMenu(false)} className="btn btn-primary mb-3 w-full"><Plus size={16} />New ticket</Link>}
            <nav aria-label="More" className="grid sm:grid-cols-2 sm:gap-x-8">{rest.map((n) => <NavLink key={n.to} to={n.to} onClick={() => setMenu(false)} className="flex items-center gap-3 border-b border-line py-3 font-medium aria-[current=page]:text-accent"><n.icon size={18} strokeWidth={1.6} />{n.label}{n.to === '/messages' && <Unread n={unread} className="ml-auto" />}</NavLink>)}</nav>
          </div>
        </div>
      )}
      <nav aria-label="Pages" className="fixed inset-x-0 bottom-0 z-50 flex border-t border-line bg-side pb-[env(safe-area-inset-bottom)] lg:hidden">
        {bar.map((n) => <NavLink key={n.to} to={n.to} className={({ isActive }) => cell(isActive && !menu)}><span className="relative"><n.icon size={20} strokeWidth={1.6} />{n.to === '/messages' && <Unread n={unread} className="absolute -top-2 left-3" />}</span><span className="max-w-full truncate px-1 py-px">{n.label}</span></NavLink>)}
        {(rest.length > 0 || newTicket) && <button aria-expanded={menu} onClick={() => setMenu(!menu)} className={cell(menu || rest.some((n) => base(n, pathname)))}>{menu ? <X size={20} strokeWidth={1.6} /> : <span className="relative"><Menu size={20} strokeWidth={1.6} />{rest.some((n) => n.to === '/messages') && <Unread n={unread} className="absolute -top-2 left-3" />}</span>}<span className="py-px">{menu ? 'Close' : 'More'}</span></button>}
      </nav>
    </div>
  );
}
