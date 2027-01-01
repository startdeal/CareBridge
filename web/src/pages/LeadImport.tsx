import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { CheckCircle2, CircleAlert, FileSpreadsheet, History, TriangleAlert, Upload } from 'lucide-react';
import { LEAD_IMPORT, LEAD_IMPORT_FIELDS, LEAD_IMPORT_LABEL, LEAD_SOURCE_LABEL, LEAD_SOURCES, UPLOAD, type LeadImportField, type LeadImportStatus, type LeadSource } from '@sscc/shared';
import { api, ApiError, useAction, useGet, type Person } from '../api.ts';
import { enterPhone, phoneKeys } from '../contact.ts';
import { useCan, useMe } from '../session.tsx';
import { Button, cx, Empty, Field, Loading, PageHeader, Pager, toast, Views } from '../ui.tsx';

interface SheetData { fileName: string; sheets: string[]; sheet: string; rows: { row: number; cells: string[] }[]; /** All rows with something in them; `rows` stops at the most that can be imported. */ total: number; columns: Partial<Record<LeadImportField, number>>; hasHeader: boolean }
type Values = Record<LeadImportField, string>;
type Row = { row: number; excluded: boolean } & Values;
interface Checked { row: number; status: LeadImportStatus; errors: Partial<Values>; warnings: Partial<Values>; duplicate?: string; duplicateOf?: string; owner: Person | null; source: LeadSource }
type Counts = { total: number; ready: number; invalid: number; duplicate: number; excluded: number };
interface Result { id: string; number: string; imported: number; duplicates: number; invalid: number; excluded: number }

const PAGE = 50;
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
/** "A", "B" … "AA": as Excel names a column without a heading. */
const letter = (i: number): string => (i >= 26 ? letter(Math.floor(i / 26) - 1) : '') + String.fromCharCode(65 + (i % 26));

/** Excel or CSV → columns → a table to check and correct → Confirm import. Nothing is added before that. */
export function LeadImport() {
  const forAnyone = useCan()('leads.import_history');
  const [file, setFile] = useState<File | null>(null);
  const [data, setData] = useState<SheetData | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const read = useAction(({ f, sheet }: { f: File; sheet?: string }) => {
    const body = new FormData();
    if (sheet !== undefined) body.append('sheet', sheet); // before the file, so it is there when the file arrives
    body.append('file', f);
    return api.post<SheetData>('/leads/imports/read', body);
  }, { quiet: true, onDone: (r, a) => { setFile(a.f); setData(r); } });
  const choose = (f: File | undefined) => { if (!f) return; setResult(null); setData(null); read.mutate({ f }); };
  const again = () => { setResult(null); setData(null); setFile(null); read.reset(); };
  return (
    <>
      <PageHeader back={{ to: '/leads', label: 'Leads' }} title="Import leads" sub="Add many leads from an Excel or CSV file. Nothing is added until you confirm."
        actions={<Link className="btn" to="/leads/imports"><History size={16} />Import history</Link>} />
      {result ? <Done r={result} again={again} /> : (
        <div className="space-y-8">
          <section aria-label="File" className={cx('rounded-lg border border-dashed border-line-strong p-5', !data && 'py-10 text-center')}
            onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); choose(e.dataTransfer.files[0]); }}>
            <input ref={input} type="file" className="sr-only" tabIndex={-1} aria-label="Excel or CSV file" accept={LEAD_IMPORT.extensions.map((x) => `.${x}`).join(',')} onChange={(e) => { choose(e.target.files?.[0]); e.target.value = ''; }} />
            <div className={cx('flex flex-wrap items-center gap-3', !data && 'justify-center')}>
              {data && <span className="flex min-w-0 flex-1 items-center gap-2"><FileSpreadsheet size={18} className="shrink-0 text-muted" aria-hidden /><span className="truncate font-medium">{data.fileName}</span></span>}
              <Button kind={data ? undefined : 'primary'} icon={Upload} busy={read.isPending} onClick={() => input.current?.click()}>{data ? 'Choose another file' : 'Choose file'}</Button>
            </div>
            {!data && <p className="mt-3 text-sm text-muted">Excel (.xlsx, .xls) or CSV, up to {LEAD_IMPORT.maxRows.toLocaleString()} leads and {UPLOAD.maxBytes / 1024 / 1024} MB. Useful columns: {LEAD_IMPORT_FIELDS.filter((f) => f !== 'executive' || forAnyone).map((f) => LEAD_IMPORT_LABEL[f]).join(', ')}.</p>}
            {read.error && <p role="alert" className="mt-3 font-medium text-urgent-text">{read.error.message}</p>}
          </section>
          {data && file && <Prepare key={`${file.name}-${file.lastModified}-${data.sheet}`} d={data} busy={read.isPending} onSheet={(sheet) => read.mutate({ f: file, sheet })} onDone={setResult} />}
        </div>
      )}
    </>
  );
}

function Done({ r, again }: { r: Result; again: () => void }) {
  const left = [r.duplicates && plural(r.duplicates, 'duplicate'), r.invalid && `${plural(r.invalid, 'row')} with errors`, r.excluded && `${r.excluded} excluded`].filter(Boolean);
  return (
    <section aria-label="Import finished" className="space-y-4 border-y border-line py-6">
      <p className="flex items-center gap-2 text-lg"><CheckCircle2 size={20} className="shrink-0 text-good" aria-hidden /><span><strong>{plural(r.imported, 'lead')}</strong> added</span></p>
      <p className="text-muted">Import number <span className="num font-medium text-ink">{r.number}</span>.{left.length > 0 && ` Left out: ${left.join(', ')}.`}</p>
      <div className="flex flex-wrap gap-2">
        <Link className="btn btn-primary" to="/leads">View leads</Link>
        <Link className="btn" to={`/leads/imports/${r.number}`}>View this import</Link>
        <Button onClick={again}>Import another file</Button>
      </div>
    </section>
  );
}

/** Columns, sales person and the table of leads for one sheet. */
function Prepare({ d, busy, onSheet, onDone }: { d: SheetData; busy: boolean; onSheet: (s: string) => void; onDone: (r: Result) => void }) {
  const can = useCan(), me = useMe();
  const assigns = can('leads.import_history'); // Admin; everyone else imports for themselves
  const owners = useGet<Person[]>(assigns ? '/leads/owners' : null).data;
  const [columns, setColumns] = useState(d.columns);
  const [hasHeader, setHasHeader] = useState(d.hasHeader);
  const [byFile, setByFile] = useState(assigns && d.columns.executive !== undefined);
  const [ownerId, setOwnerId] = useState(assigns ? '' : me.id); // '' is not chosen yet, 'none' is unassigned
  const [edits, setEdits] = useState<Record<number, Partial<Values>>>({});
  const [excluded, setExcluded] = useState<Set<number>>(new Set());
  const [checked, setChecked] = useState<{ rows: Checked[]; summary: Counts } | null>(null);
  const [problem, setProblem] = useState<string>();
  const [checking, setChecking] = useState(false);
  const [view, setView] = useState<LeadImportStatus | 'all'>('all');
  const [page, setPage] = useState(1);

  const leadCount = d.total - (hasHeader ? 1 : 0), tooMany = leadCount > LEAD_IMPORT.maxRows;
  const width = Math.max(0, ...d.rows.map((r) => r.cells.length));
  const heading = (i: number) => (hasHeader && d.rows[0]?.cells[i]) || `Column ${letter(i)}`;
  const rows = useMemo<Row[]>(() => (tooMany ? [] : d.rows.slice(hasHeader ? 1 : 0)).map((r) => ({
    row: r.row, excluded: excluded.has(r.row),
    ...(Object.fromEntries(LEAD_IMPORT_FIELDS.map((f) => [f, edits[r.row]?.[f] ?? (columns[f] === undefined ? '' : r.cells[columns[f]] ?? '')])) as Values),
  })), [d, hasHeader, columns, edits, excluded, tooMany]);
  const assign = useMemo(() => (byFile ? { mode: 'file' } : { mode: 'one', ownerId: ownerId && ownerId !== 'none' ? ownerId : null }), [byFile, ownerId]);
  const mapped = columns.name !== undefined && (columns.phone !== undefined || columns.email !== undefined);

  // Every change is checked by the server, once it settles. An answer that arrives after a newer change is dropped.
  useEffect(() => {
    setProblem(undefined);
    if (!rows.length || !mapped) { setChecked(null); setChecking(false); return; }
    let live = true;
    setChecking(true);
    const t = window.setTimeout(() => {
      api.post<{ rows: Checked[]; summary: Counts }>('/leads/imports/check', { rows, assign })
        .then((r) => { if (live) setChecked(r); }, (e: unknown) => { if (live) { setChecked(null); setProblem(e instanceof ApiError ? e.message : 'The rows could not be checked. Try again.'); } })
        .finally(() => { if (live) setChecking(false); });
    }, 250);
    return () => { live = false; window.clearTimeout(t); };
  }, [rows, assign, mapped]);

  const save = useAction(() => api.post<Result>('/leads/imports', { rows, assign, fileName: d.fileName, sheetName: d.sheet }), { onDone: (r) => { onDone(r); toast.success(`${plural(r.imported, 'lead')} added`); } });
  const edit = (row: number, f: LeadImportField, v: string) => setEdits((e) => ({ ...e, [row]: { ...e[row], [f]: v } }));
  const byRow = useMemo(() => new Map(checked?.rows.map((r) => [r.row, r])), [checked]);
  const shown = view === 'all' ? rows : rows.filter((r) => byRow.get(r.row)?.status === view);
  const last = Math.max(1, Math.ceil(shown.length / PAGE)), at = Math.min(page, last);
  const s = checked?.summary;
  const needsOwner = !byFile && !ownerId;
  const fields = LEAD_IMPORT_FIELDS.filter((f) => f !== 'executive' || byFile);
  return (
    <>
      {d.sheets.length > 1 && (
        <Field label="Worksheet" className="max-w-sm">{(p) => <select {...p} className="input" value={d.sheet} disabled={busy} onChange={(e) => onSheet(e.target.value)}>{d.sheets.map((x) => <option key={x} value={x}>{x}</option>)}</select>}</Field>
      )}
      {!d.rows.length ? <Empty icon={FileSpreadsheet} title="This sheet is empty">{d.sheets.length > 1 ? 'Choose another worksheet.' : 'Choose another file.'}</Empty> : <>
        <section aria-label="Columns">
          <h2>Columns</h2>
          <p className="mt-1 mb-4 text-muted">Check which column holds what. Name, and Phone or Email, are needed.</p>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {LEAD_IMPORT_FIELDS.filter((f) => f !== 'executive' || assigns).map((f) => (
              <Field key={f} label={LEAD_IMPORT_LABEL[f]} required={f === 'name'}>{(p) => (
                <select {...p} className="input" value={columns[f] ?? ''} onChange={(e) => {
                  const v = e.target.value === '' ? undefined : Number(e.target.value);
                  setColumns({ ...columns, [f]: v });
                  // What was typed over the old column no longer belongs to the new one.
                  setEdits((x) => Object.fromEntries(Object.entries(x).map(([row, { [f]: _, ...rest }]) => [row, rest])));
                  if (f === 'executive') setByFile(v !== undefined);
                }}>
                  <option value="">Not in the file</option>
                  {Array.from({ length: width }, (_, i) => <option key={i} value={i}>{heading(i)}</option>)}
                </select>
              )}</Field>
            ))}
          </div>
          <label className="mt-4 flex items-center gap-2"><input type="checkbox" className="size-4" checked={hasHeader} onChange={(e) => setHasHeader(e.target.checked)} />The first row holds the column names</label>
        </section>
        {assigns ? (
          <fieldset>
            <legend className="mb-3 font-medium">Sales person</legend>
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-2"><input type="radio" name="assign" className="size-4" checked={!byFile} onChange={() => setByFile(false)} />Give all leads to</label>
                <select aria-label="Give all leads to" className="input !w-60" disabled={byFile} value={byFile ? '' : ownerId} onChange={(e) => setOwnerId(e.target.value)}><option value="">Choose a sales person</option>{owners?.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}<option value="none">Nobody yet (unassigned)</option></select>
              </div>
              <label className={cx('flex items-center gap-2', columns.executive === undefined && 'text-muted')}><input type="radio" name="assign" className="size-4" disabled={columns.executive === undefined} checked={byFile} onChange={() => setByFile(true)} />Use the Sales Executive column{columns.executive === undefined && ' (choose it above first)'}</label>
              {byFile && <p className="text-sm text-muted">Names and email addresses are matched to people already in CareBridge. No accounts are created.</p>}
            </div>
          </fieldset>
        ) : <p className="text-muted">The imported leads will be assigned to you.</p>}

        <section aria-label="Leads in the file" className="min-w-0">
          {tooMany ? <p role="alert" className="font-medium text-urgent-text">This sheet has {leadCount.toLocaleString()} leads. Import up to {LEAD_IMPORT.maxRows.toLocaleString()} at a time: split it into smaller files.</p>
            : !rows.length ? <Empty icon={FileSpreadsheet} title="No leads below the column names" />
            : !mapped ? <p className="text-muted">Choose the Name column, and Phone or Email, to see the leads.</p> : <>
            <Views label="Show rows" value={view} onChange={(v) => { setView(v); setPage(1); }} items={[
              { key: 'all', label: 'All', count: rows.length }, { key: 'ready', label: 'Ready', count: s?.ready ?? 0 }, { key: 'invalid', label: 'Needs correcting', count: s?.invalid ?? 0, alert: true }, { key: 'duplicate', label: 'Duplicates', count: s?.duplicate ?? 0 }, { key: 'excluded', label: 'Excluded', count: s?.excluded ?? 0 },
            ]} />
            {problem && <p role="alert" className="mt-3 font-medium text-urgent-text">{problem}</p>}
            {!checked && !problem ? <Loading rows={5} /> : !shown.length ? <p className="py-10 text-center text-muted">No rows here.</p> : (
              <div className={cx('scroll-x', checking && 'opacity-70')} aria-busy={checking}><table className="w-full">
                <thead><tr><th className="th"><span className="sr-only">Include</span></th><th className="th">Row</th><th className="th">Status</th>{fields.map((f) => <th key={f} className="th">{LEAD_IMPORT_LABEL[f]}</th>)}</tr></thead>
                <tbody>{shown.slice((at - 1) * PAGE, at * PAGE).map((r) => {
                  const c = byRow.get(r.row);
                  return (
                    <tr key={r.row} className={cx(r.excluded && 'opacity-60')}>
                      <td className="td align-top"><input type="checkbox" className="mt-2.5 size-4" aria-label={`Include row ${r.row}`} checked={!r.excluded} onChange={(e) => setExcluded((x) => { const n = new Set(x); if (e.target.checked) n.delete(r.row); else n.add(r.row); return n; })} /></td>
                      <td className="td num align-top leading-9 text-muted">{r.row}</td>
                      <td className="td min-w-48 align-top"><StatusCell c={c} /></td>
                      {fields.map((f) => <Cell key={f} f={f} r={r} c={c} owners={owners} onChange={(v) => edit(r.row, f, v)} />)}
                    </tr>
                  );
                })}</tbody>
              </table></div>
            )}
            <Pager page={at} pageSize={PAGE} total={shown.length} onPage={setPage} />
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-5">
              <p className="text-muted">{!s ? '' : needsOwner ? 'Choose who the leads go to.' : s.ready ? <><strong className="text-ink">{plural(s.ready, 'lead')}</strong> will be added.{s.invalid + s.duplicate + s.excluded > 0 && ` ${plural(s.invalid + s.duplicate + s.excluded, 'row')} will be left out.`}</> : 'No row can be imported yet.'}</p>
              <Button kind="primary" busy={save.isPending} disabled={!s?.ready || needsOwner || checking || busy} onClick={() => save.mutate()}>Confirm import</Button>
            </div>
          </>}
        </section>
      </>}
    </>
  );
}

function StatusCell({ c }: { c: Checked | undefined }) {
  const line = 'mt-2 flex items-start gap-1.5 text-sm';
  if (!c) return null;
  if (c.status === 'excluded') return <span className={cx(line, 'text-muted')}>Excluded</span>;
  if (c.status === 'invalid') return <span className={cx(line, 'font-medium text-urgent-text')}><CircleAlert size={15} className="mt-0.5 shrink-0" aria-hidden />Needs correcting</span>;
  if (c.status === 'duplicate') return <span className={cx(line, 'text-wait')}><TriangleAlert size={15} className="mt-0.5 shrink-0" aria-hidden /><span><span className="font-medium">Duplicate</span><span className="block text-xs">{c.duplicateOf ? <>Already a lead: <Link className="link num whitespace-nowrap" to={`/leads/${c.duplicateOf}`} target="_blank">{c.duplicateOf}</Link></> : c.duplicate}</span></span></span>;
  return <span className={cx(line, 'text-good')}><CheckCircle2 size={15} className="mt-0.5 shrink-0" aria-hidden />Ready</span>;
}

/** One value, to correct in place. It is checked again when the field is left, or on Enter. */
function Cell({ f, r, c, owners, onChange }: { f: LeadImportField; r: Row; c: Checked | undefined; owners: Person[] | undefined; onChange: (v: string) => void }) {
  const value = r[f];
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const error = c?.errors[f], note = error ?? c?.warnings[f];
  const p = { className: cx('input', !error && note && '!border-wait'), 'aria-label': `${LEAD_IMPORT_LABEL[f]}, row ${r.row}`, 'aria-invalid': !!error, disabled: r.excluded };
  return (
    <td className={cx('td align-top', f === 'email' ? 'min-w-52' : 'min-w-40')}>
      {f === 'source' ? <select {...p} value={c?.source ?? 'OTHER'} onChange={(e) => onChange(LEAD_SOURCE_LABEL[e.target.value as LeadSource])}>{LEAD_SOURCES.map((x) => <option key={x} value={x}>{LEAD_SOURCE_LABEL[x]}</option>)}</select>
        : f === 'executive' ? <select {...p} value={c?.owner?.id ?? (value ? '?' : '')} onChange={(e) => onChange(e.target.value)}>{value && !c?.owner && <option value="?" disabled>{value}</option>}<option value="">Unassigned</option>{owners?.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
        : <input {...p} value={v} onBeforeInput={f === 'phone' ? phoneKeys : undefined} onChange={(e) => setV(f === 'phone' ? enterPhone(v, e.target.value, e.nativeEvent as InputEvent).value : e.target.value)} onBlur={() => { if (v !== value) onChange(v.trim()); }} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />}
      {note && !r.excluded && <span className={cx('mt-1 block text-xs', error ? 'text-urgent-text' : 'text-muted')}>{note}</span>}
    </td>
  );
}
