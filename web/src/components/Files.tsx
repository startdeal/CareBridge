import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Download, Eye, File, FileArchive, FileImage, FileSpreadsheet, FileText, Paperclip, Presentation, X, type LucideIcon } from 'lucide-react';
import { UPLOAD } from '@sscc/shared';
import type { FileInfo } from '../api.ts';
import { Button, Dialog, fmtSize, toast } from '../ui.tsx';

const IMAGES = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif'];
const extOf = (name: string) => name.split('.').pop()?.toLowerCase() ?? '';

/** A plain name for the file's type, from its extension (the server checked the contents match it). */
export function fileKind(name: string): { label: string; icon: LucideIcon; image: boolean } {
  const e = extOf(name);
  if (IMAGES.includes(e)) return { label: `${e === 'jpeg' ? 'JPG' : e.toUpperCase()} image`, icon: FileImage, image: true };
  const k: Record<string, [string, LucideIcon]> = {
    pdf: ['PDF document', FileText], docx: ['Word document', FileText], doc: ['Word document', FileText], xlsx: ['Excel spreadsheet', FileSpreadsheet], xls: ['Excel spreadsheet', FileSpreadsheet], csv: ['CSV file', FileSpreadsheet],
    pptx: ['PowerPoint presentation', Presentation], zip: ['ZIP archive', FileArchive], txt: ['Text file', FileText], log: ['Log file', FileText],
  };
  const [label, icon] = k[e] ?? ['File', File];
  return { label, icon, image: false };
}

/** Everything a customer or colleague can send at once is on view; only longer lists fold. */
const SHOWN = UPLOAD.maxFiles * 2;

/** Files with their type and size; images can be previewed, every file downloaded. */
/** showSource: say who added each file (the customer, or a team member). */
export function FileList({ files, ticketId, href, showSource }: { files: FileInfo[]; showSource?: boolean } & ({ ticketId: string; href?: never } | { ticketId?: never; /** Where a file that is not on a ticket is. */ href: (f: FileInfo) => string })) {
  const [all, setAll] = useState(false);
  const [preview, setPreview] = useState<FileInfo | null>(null);
  if (!files.length) return null;
  const shown = all ? files : files.slice(0, SHOWN);
  const url = href ?? ((f: FileInfo) => `/api/tickets/${ticketId}/attachments/${f.id}`);
  return (
    <div>
      <ul className="grid gap-2 sm:grid-cols-2">
        {shown.map((f) => {
          const k = fileKind(f.fileName);
          return (
            <li key={f.id} className="flex min-w-0 items-center gap-3 rounded-md border border-line-strong py-2 pr-1.5 pl-3">
              <k.icon size={18} className="shrink-0 text-muted" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium" title={f.fileName}>{f.fileName}</span>
                <span className="block text-xs text-muted">{k.label} · {fmtSize(f.size)}{showSource && f.uploadedBy !== undefined && <> · {f.uploadedBy ? `Added by ${f.uploadedBy.name}` : 'From the customer'}</>}</span>
              </span>
              {k.image && <Button kind="ghost" sm icon={Eye} aria-label={`Preview ${f.fileName}`} title="Preview" onClick={() => setPreview(f)} />}
              <a href={url(f)} download={f.fileName} aria-label={`Download ${f.fileName}`} title="Download" className="grid size-8 shrink-0 place-items-center rounded-md text-muted hover:bg-hover hover:text-ink"><Download size={16} /></a>
            </li>
          );
        })}
      </ul>
      {files.length > SHOWN && <button type="button" className="link mt-2 text-sm" aria-expanded={all} onClick={() => setAll(!all)}>{all ? 'Show fewer files' : `Show all ${files.length} files`}</button>}
      {preview && files.some((f) => f.id === preview.id) && <Preview f={preview} url={url(preview)} onClose={() => setPreview(null)} />}
    </div>
  );
}

/** Fetched as data and shown as an image, so the file is never opened as a page. */
function Preview({ f, url, onClose }: { f: FileInfo; url: string; onClose: () => void }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let made: string | null = null;
    let live = true;
    fetch(url, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
      .then((b) => { if (live) { made = URL.createObjectURL(new Blob([b], { type: f.mimeType })); setSrc(made); } })
      .catch(() => live && setFailed(true));
    return () => { live = false; if (made) URL.revokeObjectURL(made); };
  }, [url, f.mimeType]);
  return (
    <Dialog title={f.fileName} side onClose={onClose}
      footer={<footer className="flex shrink-0 items-center justify-between gap-2 border-t border-line px-6 py-4"><span className="text-sm text-muted">{fileKind(f.fileName).label} · {fmtSize(f.size)}</span><a className="btn" href={url} download={f.fileName}><Download size={16} />Download</a></footer>}>
      <div className="grid flex-1 place-items-center p-6">
        {failed ? <p className="text-muted">The preview could not be loaded. Download the file instead.</p>
          : src ? <img src={src} alt={f.fileName} className="max-h-full max-w-full rounded-md border border-line object-contain" />
          : <div aria-busy aria-label="Loading" className="skeleton h-64 w-full" />}
      </div>
    </Dialog>
  );
}

const ACCEPTED = 'Images, PDF, Word, Excel, PowerPoint, text, CSV or ZIP';
export const UPLOAD_HINT = `${ACCEPTED}. Up to ${UPLOAD.maxFiles} files, ${UPLOAD.maxBytes / 1024 / 1024} MB each.`;

/** A small picture of a chosen image, from the file itself; other files, and images that cannot be shown, get their icon. */
function Thumb({ file }: { file: File }) {
  const [src, setSrc] = useState<string | null>(null);
  const k = fileKind(file.name);
  useEffect(() => {
    if (!k.image) return;
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file, k.image]);
  return (
    <span className="grid size-10 shrink-0 place-items-center overflow-hidden rounded bg-sunken">
      {src ? <img src={src} alt="" className="size-full object-cover" onError={() => setSrc(null)} /> : <k.icon size={18} className="text-muted" aria-hidden />}
    </span>
  );
}

const fileKey = (f: File) => `${f.name}-${f.size}-${f.lastModified}`;

/** Choose several files at once, add more, take any away. `error`: why the server refused one. */
export function FilePicker({ files, onChange, error, children }: { files: File[]; onChange: (f: File[]) => void; error?: string; children?: ReactNode }) {
  const ref = useRef<HTMLInputElement>(null);
  const hint = useId();
  const full = files.length >= UPLOAD.maxFiles;
  const same = (a: File, b: File) => fileKey(a) === fileKey(b); // the server also skips identical content
  const add = (list: File[]) => {
    const ok = list.filter((f, i) => {
      if (!(UPLOAD.extensions as readonly string[]).includes(extOf(f.name))) { toast.error(`"${f.name}" is not an accepted file type. ${ACCEPTED} only.`); return false; }
      if (f.size > UPLOAD.maxBytes) { toast.error(`"${f.name}" is larger than ${UPLOAD.maxBytes / 1024 / 1024} MB.`); return false; }
      if (!f.size) { toast.error(`"${f.name}" is empty.`); return false; }
      if (files.some((x) => same(x, f)) || list.slice(0, i).some((x) => same(x, f))) { toast.error(`"${f.name}" is already chosen.`); return false; }
      return true;
    });
    const left = files.length + ok.length - UPLOAD.maxFiles;
    if (left > 0) toast.error(`Attach at most ${UPLOAD.maxFiles} files. Not added: ${ok.slice(-left).map((f) => f.name).join(', ')}.`);
    onChange([...files, ...ok].slice(0, UPLOAD.maxFiles));
  };
  return (
    <div>
      {files.length > 0 && (
        <ul className="mb-2 grid gap-2 sm:grid-cols-2" aria-label="Chosen files">
          {files.map((f, i) => {
            const k = fileKind(f.name);
            return (
              <li key={fileKey(f)} className="flex min-w-0 items-center gap-3 rounded-md border border-line-strong py-1.5 pr-1.5 pl-2">
                <Thumb file={f} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium" title={f.name}>{f.name}</span>
                  <span className="block truncate text-xs text-muted">{k.label} · {fmtSize(f.size)}</span>
                </span>
                <button type="button" className="grid size-8 shrink-0 place-items-center rounded-md text-muted hover:bg-hover hover:text-ink" aria-label={`Remove ${f.name}`} title="Remove" onClick={() => onChange(files.filter((_, n) => n !== i))}><X size={16} /></button>
              </li>
            );
          })}
        </ul>
      )}
      {error && <p role="alert" className="mb-2 text-sm font-medium text-urgent-text">{error}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2">
          <Button kind="ghost" sm icon={Paperclip} disabled={full} aria-describedby={hint} onClick={() => ref.current?.click()}>{files.length ? 'Add more files' : 'Choose files'}</Button>
          <span id={hint} className="text-xs text-faint">{files.length > 0 && <span className="num" aria-live="polite">{files.length} of {UPLOAD.maxFiles} chosen. </span>}{UPLOAD_HINT}</span>
        </span>
        <input ref={ref} type="file" multiple hidden accept={UPLOAD.extensions.map((e) => `.${e}`).join(',')} onChange={(e) => { add([...(e.target.files ?? [])]); e.target.value = ''; }} />
        {children}
      </div>
    </div>
  );
}

/** Form data when there are files, so the same endpoint serves both. */
export function withFiles(fields: Record<string, string | undefined>, files: File[]) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) f.set(k, v);
  files.forEach((x) => f.append('files', x));
  return f;
}
