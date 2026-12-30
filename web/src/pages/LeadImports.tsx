import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { History, Lock, Trash2, Upload } from 'lucide-react';
import type { LeadStage } from '@sscc/shared';
import { api, useAction, useGet, withQuery, type Page, type Person } from '../api.ts';
import { useFilters } from '../filters.ts';
import { useCan } from '../session.tsx';
import { Button, cx, Empty, fmtTime, LeadBadge, Load, PageHeader, Pager, RowLink, toast, useConfirm, useLastPage } from '../ui.tsx';

interface Batch { id: string; number: string; fileName: string; sheetName: string; total: number; imported: number; duplicates: number; invalid: number; excluded: number; createdAt: string; createdBy: Person; /** Leads it still has. */ remaining: number }
interface BatchLead { id: string; number: string; businessName: string; contactName: string; phone: string; email: string; stage: LeadStage; owner: Person | null; /** Why it cannot be deleted with the import; null when nobody has worked on it. */ kept: string | null }
interface BatchDetail extends Batch { leads: BatchLead[]; deletions: { id: string; actorName: string; createdAt: string; leads: string[] }[] }
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const leftOut = (b: Batch) => [b.duplicates && plural(b.duplicates, 'duplicate'), b.invalid && `${b.invalid} with errors`, b.excluded && `${b.excluded} excluded`].filter(Boolean).join(', ') || 'None';
const PAGE = 50;

/** Every confirmed import for Admin; for everyone else, their own. */
export function LeadImports() {
  const f = useFilters(), all = useCan()('leads.import_history');
  const q = useGet<Page<Batch>>(withQuery('/leads/imports', { page: f.get('page') || 1 }), { keep: true });
  useLastPage(q.data, (p) => f.set({ page: String(p) }, true));
  return (
    <>
      <PageHeader back={{ to: '/leads', label: 'Leads' }} title="Import history" sub={all ? 'Leads added from Excel and CSV files' : 'Leads you added from Excel and CSV files'} actions={<Link className="btn btn-primary" to="/leads/import"><Upload size={16} />Import leads</Link>} />
      <Load q={q}>{(d) => !d.items.length ? <Empty icon={History} title="No imports yet">Imported files are listed here, with the leads each one added.</Empty> : <>
        <div className="scroll-x"><table className="w-full">
          <thead><tr><th className="th">Import</th><th className="th">File</th>{all && <th className="th">Imported by</th>}<th className="th">When</th><th className="th text-right">Added</th><th className="th">Left out</th><th className="th text-right">Leads now</th></tr></thead>
          <tbody>{d.items.map((b) => (
            <RowLink key={b.id} to={`/leads/imports/${b.number}`}>
              <td className="td num whitespace-nowrap"><Link className="font-medium" to={`/leads/imports/${b.number}`}>{b.number}</Link></td>
              <td className="td max-w-72 min-w-40"><span className="block truncate" title={b.fileName}>{b.fileName}</span>{b.sheetName && <span className="block truncate text-sm text-muted">{b.sheetName}</span>}</td>
              {all && <td className="td whitespace-nowrap">{b.createdBy.name}</td>}
              <td className="td num whitespace-nowrap text-muted">{fmtTime(b.createdAt)}</td>
              <td className="td num text-right">{b.imported.toLocaleString()}</td>
              <td className="td whitespace-nowrap text-muted">{leftOut(b)}</td>
              <td className="td num text-right">{b.remaining.toLocaleString()}</td>
            </RowLink>
          ))}</tbody>
        </table></div>
        <Pager {...d} onPage={(p) => f.set({ page: String(p) }, true)} />
      </>}</Load>
    </>
  );
}

export function LeadImportPage() {
  const { ref } = useParams();
  return <Load q={useGet<BatchDetail>(`/leads/imports/${ref}`)} rows={10}>{(b) => <Detail key={b.id} b={b} />}</Load>;
}

function Detail({ b }: { b: BatchDetail }) {
  const confirm = useConfirm();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(1);
  const free = b.leads.filter((l) => !l.kept), chosen = free.filter((l) => picked.has(l.id)), at = Math.min(page, Math.max(1, Math.ceil(b.leads.length / PAGE)));
  const del = useAction((leadIds?: string[]) => api.del<{ deleted: number; kept: { number: string; reason: string }[] }>(`/leads/imports/${b.id}/leads`, leadIds ? { leadIds } : {}), {
    onDone: (r) => { setPicked(new Set()); const msg = `${plural(r.deleted, 'lead')} deleted${r.kept.length ? `, ${r.kept.length} kept` : ''}`; if (r.deleted) toast.success(msg); else toast.warn(msg); },
  });
  const ask = async (leads: BatchLead[], all: boolean) => {
    const kept = all ? b.leads.length - leads.length : 0;
    if (await confirm({ title: `Delete ${plural(leads.length, 'lead')}?`, danger: true, confirm: `Delete ${plural(leads.length, 'lead')}`, body: <>{leads.length === 1 ? <><strong>{leads[0]!.number} {leads[0]!.businessName}</strong> is</> : 'They are'} removed for good, and this cannot be undone.{kept > 0 && ` ${plural(kept, 'lead')} marked Kept ${kept === 1 ? 'stays' : 'stay'}.`} Leads from elsewhere are not touched.</> })) del.mutate(all ? undefined : leads.map((l) => l.id));
  };
  const facts: [string, string][] = [['File', b.fileName + (b.sheetName ? ` (${b.sheetName})` : '')], ['Imported by', b.createdBy.name], ['When', fmtTime(b.createdAt)], ['Rows in the file', b.total.toLocaleString()], ['Leads added', b.imported.toLocaleString()], ['Left out', leftOut(b)]];
  return (
    <>
      <PageHeader back={{ to: '/leads/imports', label: 'Import history' }} title={b.number} sub={`${plural(b.remaining, 'lead')} of ${b.imported.toLocaleString()} still here`}
        actions={free.length > 0 && <Button kind="danger" icon={Trash2} busy={del.isPending} onClick={() => void ask(free, true)}>{free.length === b.leads.length ? 'Delete this import\'s leads' : `Delete ${plural(free.length, 'untouched lead')}`}</Button>} />
      <div className="space-y-10">
        <dl className="grid grid-cols-1 gap-x-8 gap-y-4 border-y border-line py-5 min-[420px]:grid-cols-2 lg:grid-cols-3">{facts.map(([k, v]) => <div key={k} className="min-w-0"><dt className="text-sm text-muted">{k}</dt><dd className="break-words">{v}</dd></div>)}</dl>
        <section aria-label="Leads">
          <div className="mb-2 flex min-h-9 flex-wrap items-center gap-3"><h2>Leads</h2>{chosen.length > 0 && <><span className="text-muted">{chosen.length} selected</span><Button sm kind="danger" icon={Trash2} busy={del.isPending} onClick={() => void ask(chosen, false)}>Delete selected</Button><Button sm kind="ghost" onClick={() => setPicked(new Set())}>Clear selection</Button></>}</div>
          {b.leads.length > free.length && <p className="mb-3 max-w-[72ch] text-muted">Leads that somebody has worked on, or that have gone to someone else, are kept.</p>}
          {!b.leads.length ? <Empty icon={History} title="No leads left">All leads of this import were deleted.</Empty> : <>
            <div className="scroll-x"><table className="w-full">
              <thead><tr><th className="th w-8"><span className="sr-only">Select</span></th><th className="th">Lead</th><th className="th">Contact</th><th className="th">Stage</th><th className="th">Sales person</th><th className="th">Deletion</th></tr></thead>
              <tbody>{b.leads.slice((at - 1) * PAGE, at * PAGE).map((l) => (
                <RowLink key={l.id} to={`/leads/${l.number}`}>
                  <td className="td">{!l.kept && <input type="checkbox" className="size-4" aria-label={`Select ${l.number}`} checked={picked.has(l.id)} onChange={(e) => setPicked((x) => { const n = new Set(x); if (e.target.checked) n.add(l.id); else n.delete(l.id); return n; })} />}</td>
                  <td className="td min-w-44"><Link className="block font-medium" to={`/leads/${l.number}`}>{l.businessName}</Link><span className="num text-sm text-muted">{l.number}</span></td>
                  <td className="td min-w-40"><span className="block">{l.contactName}</span><span className="text-sm text-muted">{l.phone || l.email}</span></td>
                  <td className="td"><LeadBadge s={l.stage} /></td>
                  <td className="td whitespace-nowrap">{l.owner?.name ?? <span className="text-faint">Unassigned</span>}</td>
                  <td className={cx('td min-w-40 text-sm', l.kept ? 'text-ink' : 'text-muted')}>{l.kept ? <span className="flex items-center gap-1.5"><Lock size={13} className="shrink-0" aria-hidden />Kept: {l.kept.toLowerCase()}</span> : 'Can be deleted'}</td>
                </RowLink>
              ))}</tbody>
            </table></div>
            <Pager page={at} pageSize={PAGE} total={b.leads.length} onPage={setPage} />
          </>}
        </section>
        {b.deletions.length > 0 && <section aria-label="Deleted">
          <h2 className="mb-2">Deleted</h2>
          <ul className="border-t border-line">{b.deletions.map((x) => (
            <li key={x.id} className="border-b border-line py-3"><p>{x.actorName} deleted {plural(x.leads.length, 'lead')} <span className="num text-sm text-muted">{fmtTime(x.createdAt)}</span></p><details className="mt-1 text-sm text-muted"><summary className="cursor-pointer">Which ones</summary><p className="mt-1 break-words">{x.leads.join(', ')}</p></details></li>
          ))}</ul>
        </section>}
      </div>
    </>
  );
}
