import type { ReactNode } from 'react';
import { Link, Navigate, Route, Routes, useLocation } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Compass, Lock } from 'lucide-react';
import type { Permission } from '@sscc/shared';
import { Layout, NAV, opens } from './Layout.tsx';
import { meQuery, returnTo, SessionProvider, useCan, useMe } from './session.tsx';
import { Empty, ErrorState } from './ui.tsx';
import { Account, ChangePassword, Login } from './pages/Auth.tsx';
import { Attendance } from './pages/Attendance.tsx';
import { Audit } from './pages/Audit.tsx';
import { CustomerPage } from './pages/Customer.tsx';
import { Customers } from './pages/Customers.tsx';
import { RoleDashboard } from './pages/RoleDashboards.tsx';
import { LeadPage } from './pages/Lead.tsx';
import { Leads } from './pages/Leads.tsx';
import { LeadImport } from './pages/LeadImport.tsx';
import { LeadImportPage, LeadImports } from './pages/LeadImports.tsx';
import { SalesPerformance } from './pages/SalesPerformance.tsx';
import { Messages } from './pages/Messages.tsx';
import { Notifications } from './pages/Notifications.tsx';
import { Reports } from './pages/Reports.tsx';
import { Roles } from './pages/Roles.tsx';
import { Services } from './pages/Services.tsx';
import { Settings } from './pages/Settings.tsx';
import { TicketPage } from './pages/Ticket.tsx';
import { Tickets } from './pages/Tickets.tsx';
import { UserPage, Users } from './pages/Users.tsx';

function Guard({ p, children }: { p: Permission; children: ReactNode }) {
  const can = useCan();
  const me = useMe();
  const page = NAV.find((n) => n.p === p);
  return (page ? opens(page, can, me) : can(p)) ? children : <div><Empty icon={Lock} title="You don't have access to this page">Ask an administrator if you need it.</Empty></div>;
}
function Home() {
  const can = useCan();
  const me = useMe();
  const first = NAV.find((n) => opens(n, can, me));
  return first ? <Navigate to={first.to} replace /> : <div><Empty icon={Lock} title="No access yet">Your role has no permissions. Ask an administrator to update it.</Empty></div>;
}

/** Sales Executives and Developers see their own attendance and leave, Admin everyone's; nobody else has the page. */
function AttendanceGuard() {
  const me = useMe();
  return NAV.some((n) => n.to === '/attendance' && n.who?.(me)) ? <Attendance /> : <div><Empty icon={Lock} title="You don't have access to this page">Attendance is kept for Sales Executives and Developers, and managed by Admin.</Empty></div>;
}

/** Signed in at /login: on to the page that was asked for, or the start page. */
function AfterLogin() {
  const from = (useLocation().state as { from?: string } | null)?.from;
  return <Navigate to={from && /^\/(?!\/)/.test(from) && from !== '/account' ? from : '/'} replace />;
}

export function App() {
  const { pathname, search, hash } = useLocation();
  const me = useQuery({ ...meQuery, refetchInterval: 60_000 }); // picks up role changes without signing in again
  if (me.data === undefined) return me.error ? <div className="grid min-h-dvh place-items-center"><ErrorState error={me.error} retry={() => void me.refetch()} /></div> : null;
  if (me.data === null) return pathname === '/login' ? <Login /> : <Navigate to="/login" replace state={returnTo(pathname + search + hash)} />;
  if (me.data.mustChangePassword) return <ChangePassword />;
  const g = (p: Permission, el: ReactNode) => <Guard p={p}>{el}</Guard>;
  return (
    <SessionProvider me={me.data}>
      <Routes>
        <Route path="login" element={<AfterLogin />} />
        <Route element={<Layout />}>
          <Route index element={<Home />} />
          <Route path="dashboard" element={g('dashboard.view', <RoleDashboard />)} />
          <Route path="tickets" element={g('tickets.view', <Tickets />)} />
          <Route path="tickets/:ref" element={g('tickets.view', <TicketPage />)} />
          <Route path="customers" element={g('customers.view', <Customers />)} />
          <Route path="customers/:id" element={g('customers.view', <CustomerPage />)} />
          <Route path="leads" element={g('leads.view', <Leads />)} />
          <Route path="leads/performance" element={g('leads.view', <SalesPerformance />)} />
          <Route path="leads/import" element={g('leads.import', <LeadImport />)} />
          <Route path="leads/imports" element={g('leads.import', <LeadImports />)} />
          <Route path="leads/imports/:ref" element={g('leads.import', <LeadImportPage />)} />
          <Route path="leads/:ref" element={g('leads.view', <LeadPage />)} />
          <Route path="services" element={g('services.view', <Services />)} />
          <Route path="reports" element={g('reports.view', <Reports />)} />
          <Route path="users" element={g('users.view', <Users />)} />
          <Route path="users/:id" element={g('users.view', <UserPage />)} />
          <Route path="roles" element={g('roles.manage', <Roles />)} />
          <Route path="audit" element={g('audit.view', <Audit />)} />
          <Route path="attendance" element={<AttendanceGuard />} />
          <Route path="settings" element={g('settings.manage', <Settings />)} />
          <Route path="messages/:id?" element={<Messages />} />
          <Route path="notifications" element={<Notifications />} />
          <Route path="account" element={<Account />} />
          <Route path="*" element={<div><Empty icon={Compass} title="Page not found"><Link to="/" className="link">Go to the start page</Link></Empty></div>} />
        </Route>
      </Routes>
    </SessionProvider>
  );
}
