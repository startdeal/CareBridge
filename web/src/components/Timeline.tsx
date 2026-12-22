import { Link } from 'react-router';
import { History } from 'lucide-react';
import type { ActivityItem } from '../api.ts';
import { cx, Empty, fmtDate, fmtTime } from '../ui.tsx';

const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
function dayOf(d: string) {
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 86_400_000);
  return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : fmtDate(d);
}

/** A day log: the time on the left, what happened beside it. */
export function Timeline({ items, showCustomer }: { items: ActivityItem[]; showCustomer?: boolean }) {
  if (!items.length) return <Empty icon={History} title="No activity yet" />;
  return (
    <ol>
      {items.map((a, i) => {
        const day = dayOf(a.createdAt), first = i === 0 || dayOf(items[i - 1]!.createdAt) !== day;
        return (
          <li key={a.id} className={cx(first && i > 0 && 'mt-4')}>
            {first && <p className="pb-1.5 text-sm font-medium">{day}</p>}
            <div className="grid grid-cols-[68px_minmax(0,1fr)] gap-x-3 border-t border-line py-2.5">
              <time dateTime={a.createdAt} title={fmtTime(a.createdAt)} className="num pt-px text-sm text-muted">{clock.format(new Date(a.createdAt))}</time>
              <div className="min-w-0">
                <p className="leading-snug break-words">{a.ticket ? <Link to={`/tickets/${a.ticket.number}`} className="hover:underline">{a.summary}</Link> : a.summary}</p>
                <p className="mt-0.5 text-sm text-muted">{a.actorType === 'CUSTOMER' ? 'Customer' : a.actorName}{showCustomer && a.customer && <>{a.actorType === 'CUSTOMER' ? ' ' : ' for '}{a.customer.visible ? <Link className="hover:underline" to={`/customers/${a.customer.id}`}>{a.customer.name}</Link> : a.customer.name}</>}</p>
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
