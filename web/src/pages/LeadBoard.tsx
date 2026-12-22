// Leads as a board, one column per stage. Cards are dragged between columns, or moved with the menu on each card
// (keyboard and touch). Converting and losing ask the same questions as on the lead's own page.
import { useState } from 'react';
import { Link } from 'react-router';
import { LEAD_KIND_LABEL, LEAD_STAGE_LABEL, LEAD_STAGES, type LeadStage } from '@sscc/shared';
import { api, useAction, type LeadRow, type Money } from '../api.ts';
import { useCan } from '../session.tsx';
import { cx, LeadBadge, money, sums, Tag } from '../ui.tsx';
import { Convert, MarkLost } from './Lead.tsx';
import { FollowUp } from './Leads.tsx';

export interface BoardData { columns: { stage: LeadStage; total: number; value: Money[]; items: LeadRow[] }[] }

export function LeadBoard({ d, dim, listUrl }: { d: BoardData; dim: boolean; listUrl: (s: LeadStage) => string }) {
  const can = useCan();
  const [dragged, setDragged] = useState<LeadRow | null>(null);
  const [over, setOver] = useState<LeadStage | null>(null);
  const [ask, setAsk] = useState<{ what: 'WON' | 'LOST'; l: LeadRow } | null>(null);
  const move = useAction((x: { l: LeadRow; stage: LeadStage }) => api.patch(`/leads/${x.l.number}`, { stage: x.stage }), { done: 'Stage updated' });

  // Converted is final, and a lost lead is reopened before it can be converted. The server has the same rules.
  const allowed = (l: LeadRow, to: LeadStage) => l.stage !== to && l.stage !== 'WON' && (to === 'WON' ? can('leads.convert') && l.stage !== 'LOST' : can('leads.edit'));
  const go = (l: LeadRow, to: LeadStage) => {
    if (!allowed(l, to)) return;
    if (to === 'WON' || to === 'LOST') setAsk({ what: to, l });
    else move.mutate({ l, stage: to });
  };
  return (
    <>
      <div className={cx('scroll-x flex items-stretch gap-3 pb-3', dim && 'opacity-60')} role="list" aria-label="Leads by stage">{d.columns.map((c) => {
        const target = !!dragged && allowed(dragged, c.stage);
        return (
          <section key={c.stage} role="listitem" data-stage={c.stage} aria-label={`${LEAD_STAGE_LABEL[c.stage]}, ${c.total}`}
            className={cx('flex min-h-56 w-64 shrink-0 flex-col rounded-lg border bg-sunken p-2', target && over === c.stage ? 'border-primary' : target ? 'border-line-strong' : 'border-transparent', dragged && !target && dragged.stage !== c.stage && 'opacity-50')}
            onDragOver={(e) => { if (target) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setOver(c.stage); } }}
            onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver((s) => (s === c.stage ? null : s)); }}
            onDrop={(e) => { e.preventDefault(); setOver(null); if (dragged) go(dragged, c.stage); setDragged(null); }}>
            <header className="flex items-baseline justify-between gap-2 px-1.5 pt-1 pb-2"><LeadBadge s={c.stage} /><span className="num text-sm text-muted">{c.total}</span></header>
            {c.value.length > 0 && <p className="num px-1.5 pb-2 text-sm text-muted" title="Expected deal value">{sums(c.value)}</p>}
            <ul className="space-y-2">{c.items.map((l) => {
              const options = LEAD_STAGES.filter((s) => allowed(l, s));
              const busy = move.isPending && move.variables?.l.id === l.id;
              return (
                <li key={l.id} data-lead={l.number} draggable={options.length > 0 && !busy} className={cx('rounded-md border border-line bg-surface p-3', options.length > 0 && 'cursor-grab', (busy || dragged?.id === l.id) && 'opacity-50')}
                  onDragStart={(e) => { e.dataTransfer.setData('text/plain', l.number); e.dataTransfer.effectAllowed = 'move'; setDragged(l); }} onDragEnd={() => { setDragged(null); setOver(null); }}>
                  <Link to={`/leads/${l.number}`} draggable={false} className="block font-medium break-words hover:underline">{l.businessName}</Link>
                  <span className="block truncate text-sm text-muted">{l.contactName}</span>
                  {l.kind !== 'NEW_BUSINESS' && <Tag>{LEAD_KIND_LABEL[l.kind]}</Tag>}
                  {l.interestedIn && <span className="block truncate text-sm text-muted">{l.interestedIn}</span>}
                  {l.expectedValue !== null && <span className="num block text-sm font-medium">{money(l.expectedValue, l.currency)}</span>}
                  {l.nextFollowUpAt && l.stage !== 'LOST' && <span className="block text-sm text-muted"><FollowUp at={l.nextFollowUpAt} /></span>}
                  <span className="block truncate text-sm text-faint">{l.owner?.name ?? 'Unassigned'}</span>
                  {options.length > 0 && <select aria-label={`Move ${l.businessName} to another stage`} className="input mt-2 !py-1 text-sm" value="" disabled={busy} onChange={(e) => go(l, e.target.value as LeadStage)}><option value="">Move to…</option>{options.map((s) => <option key={s} value={s}>{LEAD_STAGE_LABEL[s]}</option>)}</select>}
                </li>
              );
            })}</ul>
            {c.total > c.items.length && <Link className="link mt-2 px-1.5 text-sm" to={listUrl(c.stage)}>See all {c.total.toLocaleString()} in the list</Link>}
            {!c.items.length && <p className="px-1.5 py-2 text-sm text-faint">No leads</p>}
          </section>
        );
      })}</div>
      {ask?.what === 'WON' && <Convert l={ask.l} onClose={() => setAsk(null)} />}
      {ask?.what === 'LOST' && <MarkLost l={ask.l} onClose={() => setAsk(null)} />}
    </>
  );
}
