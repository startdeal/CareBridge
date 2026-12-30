import { useCallback } from 'react';
import { FileClock } from 'lucide-react';
import { permissionLabel } from '@sscc/shared';
import { useGet, withQuery, type Page } from '../api.ts';
import { dayEnd, dayStart, useFilters } from '../filters.ts';
import { useCan } from '../session.tsx';
import { DateFilter, Empty, fmtTime, Load, PageHeader, Pager, SearchBox, useLastPage } from '../ui.tsx';

interface Entry {
  id: string; actorName: string; action: string; entityType: string; entityName: string; details: Record<string, unknown> | null; ip: string | null; createdAt: string;
  /** The entry as a sentence, where the server writes one (a lead assigned or reassigned). */ summary: string | null;
  /** Names of the people the details refer to by user ID. */ people: Record<string, string>;
}
const LABELS: Record<string, string> = {
  'auth.login': 'Signed in', 'auth.logout': 'Signed out', 'auth.login_failed': 'Failed sign-in', 'auth.password_changed': 'Changed password',
  'ticket.create': 'Created ticket', 'ticket.update': 'Edited ticket', 'ticket.assign': 'Assigned ticket', 'ticket.priority': 'Changed priority of', 'ticket.status': 'Changed status of', 'ticket.reopen': 'Reopened', 'ticket.sla_due_soon': 'Sent a deadline reminder for', 'ticket.sla_overdue': 'Sent an overdue alert for', 'ticket.reply': 'Replied on', 'ticket.customer_reply': 'Customer message on', 'ticket.note': 'Added note to', 'ticket.attach': 'Attached files to', 'ticket.delete': 'Deleted in SocialSell:',
  'customer.create': 'Added customer', 'customer.update': 'Edited customer', 'customer.delete': 'Deleted customer', 'customer.activate': 'Activated customer', 'customer.deactivate': 'Deactivated customer', 'customer.note': 'Added customer note',
  'proposal.create': 'Created proposal', 'proposal.update': 'Edited proposal', 'proposal.status': 'Moved proposal', 'proposal.resend': 'Sent proposal to SocialSell again', 'proposal.delete': 'Deleted proposal', 'proposal.sync_socialsell': 'Synced proposals to SocialSell', 'payment.sync_socialsell': 'Sent payment records to SocialSell', 'service.sync_socialsell': 'Sent the service catalogue to SocialSell', 'payment.received': 'Payment received', 'payment.refunded': 'Payment refunded', 'payment.refund': 'Refunded a payment', 'ticket.estimate': 'Changed cost estimate', 'ticket.fee.apply': 'Applied a fee to a ticket', 'ticket.fee.cancel': 'Cancelled a ticket fee', 'fee.create': 'Added a fee', 'fee.update': 'Edited a fee', 'service.create': 'Added service', 'service.update': 'Edited service', 'service.delete': 'Deleted service',
  'user.create': 'Added user', 'user.update': 'Edited user', 'user.update_self': 'Updated own name', 'user.activate': 'Activated user', 'user.deactivate': 'Deactivated user', 'user.reset_password': 'Reset password of', 'user.bulk_messaging': 'Changed bulk messaging for',
  'message.group_create': 'Created a message group', 'message.group_members': 'Changed the members of a message group', 'message.announce': 'Sent a bulk message', 'message.edit': 'Edited their own message', 'message.delete': 'Deleted their own message',
  'lead.create': 'Added lead', 'lead.update': 'Edited lead', 'lead.stage': 'Moved lead', 'lead.assign': 'Assigned lead', 'lead.bulk_assign': 'Assigned leads in bulk:', 'lead.convert': 'Converted lead', 'lead.delete': 'Deleted lead', 'lead.bulk_delete': 'Deleted leads in bulk:', 'lead.import': 'Imported leads:', 'lead.import_delete': 'Deleted leads of import', 'sales.target': 'Changed sales target of', 'customer.follow_up': 'Changed a follow-up with',
  'attendance.punch_in': 'Punched in:', 'attendance.punch_out': 'Punched out:', 'leave.request': 'Asked for leave:', 'leave.update': 'Edited leave request:', 'leave.withdraw': 'Withdrew leave request:', 'leave.approve': 'Approved leave of', 'leave.reject': 'Rejected leave of', 'leave.cancel': 'Cancelled approved leave of',
  'attendance.hours': 'Changed:', 'attendance.checkout_request': 'Asked for early checkout:', 'attendance.checkout_approve': 'Approved early checkout of', 'attendance.checkout_reject': 'Rejected early checkout of',
  'attendance.office': 'Changed:', 'attendance.rule_create': 'Added time rule:', 'attendance.rule_update': 'Edited time rule:', 'attendance.rule_delete': 'Deleted time rule:',
  'role.create': 'Created role', 'role.update': 'Edited role', 'role.delete': 'Deleted role', 'permission.sync': 'Updated the', 'permission.review': 'Marked as seen: new', 'settings.update': 'Changed settings', 'report.export': 'Exported report',
  'api_key.create': 'Created API key', 'api_key.revoke': 'Revoked API key', 'webhook.create': 'Added webhook', 'webhook.update': 'Edited webhook', 'webhook.delete': 'Deleted webhook',
  'company.create': 'Added company', 'company.update': 'Edited company', 'installation.create': 'Added installation', 'installation.update': 'Edited installation', 'credential.regenerate': 'Created new key for', 'credential.revoke': 'Revoked key of', 'inbound_event.retry': 'Retried', 'outbound_delivery.retry': 'Resent',
};
/** Record types whose stored name does not read well. */
const RECORD: Record<string, string> = { ApiKey: 'API key', LeadImport: 'Lead import', SalesTarget: 'Sales target', TicketFee: 'Ticket fee', SupportFee: 'Fee list', EarlyCheckout: 'Early checkout', LeaveRequest: 'Leave request', AttendanceRule: 'Punch-in times' };
export const actionLabel = (a: string) => LABELS[a] ?? a;

/** Fields that hold a person's user ID: shown by name, "Unassigned" when empty. */
const PERSON = new Set(['ownerId', 'assigneeId', 'accountManagerId']);
const FIELD: Record<string, string> = { ownerId: 'Sales person', assigneeId: 'Assigned to', accountManagerId: 'Account manager', dueAt: 'Deadline', bulkMessaging: 'Bulk messaging' };
/** Fields of role entries that hold permission keys: shown by name, in full. */
const PERMISSION_FIELD: Record<string, string> = { permissions: 'Permissions', added: 'Permissions added', removed: 'Permissions removed', returned: 'Permissions back again', retired: 'Permissions no longer in use', reviewed: 'Permissions' };
function show(v: unknown, people: Record<string, string> = {}, person = false): string {
  if (person && (v === null || v === '')) return 'Unassigned';
  if (v === null || v === '') return 'empty';
  if (Array.isArray(v)) return v.join(', ') || 'none';
  if (typeof v === 'object' && v && 'from' in v && 'to' in v) return `${show(v.from, people, person)} → ${show(v.to, people, person)}`;
  if (person && typeof v === 'string') return people[v] ?? 'a removed user';
  return String(v);
}
/** The details of an entry, without the fields its sentence already says. */
const Details = ({ x }: { x: Entry }) => {
  const rows = Object.entries(x.details ?? {}).filter(([k]) => !(x.summary && ['ownerId', 'leads', 'count'].includes(k)));
  const role = x.entityType === 'Role';
  return rows.length > 0 && <span className="text-sm break-words text-muted">{rows.map(([k, v]) => role && PERMISSION_FIELD[k] && Array.isArray(v) ? `${PERMISSION_FIELD[k]}: ${v.map((p) => permissionLabel(String(p))).join(', ') || 'none'}` : `${FIELD[k] ?? k}: ${k === 'dueAt' && typeof v === 'string' ? fmtTime(v) : show(v, x.people, PERSON.has(k)).slice(0, 160)}`).join(' · ')}</span>;
};

export function Audit() {
  const can = useCan();
  const f = useFilters();
  const q = useGet<Page<Entry>>(withQuery('/audit', { page: f.get('page') || 1, pageSize: 50, q: f.get('q'), entityType: f.get('type'), from: dayStart(f.get('from')), to: dayEnd(f.get('to')) }), { keep: true });
  useLastPage(q.data, (p) => f.set({ page: String(p) }, true));
  const setQ = useCallback((v: string) => f.set({ q: v }), [f.set]);
  return (
    <>
      <PageHeader title="Audit log" sub="Every change, who made it, and when." />
      <section className="min-w-0">
        <div className="filters grid grid-cols-2 gap-2 !pt-0 sm:flex">
          <SearchBox className="col-span-2 sm:flex-1" value={f.get('q')} onChange={setQ} placeholder="Search by person, action or record" />
          <select aria-label="Records" className="input max-sm:col-span-2 sm:!w-36" value={f.get('type')} onChange={(e) => f.set({ type: e.target.value })}><option value="">Everything</option>{['Ticket', 'Customer', 'Lead', 'LeadImport', 'SalesTarget', 'Proposal', 'TicketFee', 'SupportFee', 'Service', 'User', 'Role', 'Settings', 'Company', 'Installation', 'ApiKey', 'Webhook', 'Report', ...(can('attendance.view_all') ? ['Attendance', 'EarlyCheckout', 'LeaveRequest'] : []), 'AttendanceRule'].map((t) => <option key={t} value={t}>{RECORD[t] ?? t}</option>)}</select>
          <DateFilter aria-label="From" className="input sm:!w-38" value={f.get('from')} onChange={(from) => f.set({ from })} />
          <DateFilter aria-label="To" className="input sm:!w-38" value={f.get('to')} onChange={(to) => f.set({ to })} />
        </div>
        <Load q={q}>{(d) => d.items.length ? <>
          <div className="scroll-x"><table className="w-full">
            <thead><tr><th className="th">When</th><th className="th">Who</th><th className="th">What</th><th className="th">IP address</th></tr></thead>
            <tbody>{d.items.map((x) => (
              <tr key={x.id}>
                <td className="td num whitespace-nowrap text-muted">{fmtTime(x.createdAt)}</td>
                <td className="td font-medium whitespace-nowrap">{x.actorName}</td>
                <td className="td min-w-60"><span className="block">{x.summary ?? <>{actionLabel(x.action)} <span className="font-medium">{x.entityName}</span></>}</span><Details x={x} /></td>
                <td className="td num text-sm text-faint">{x.ip?.replace('::ffff:', '')}</td>
              </tr>
            ))}</tbody>
          </table></div>
          <Pager {...d} onPage={(p) => f.set({ page: String(p) }, true)} />
        </> : <Empty icon={FileClock} title="Nothing found" />}</Load>
      </section>
    </>
  );
}
