// Reads one sheet of an Excel or CSV file as plain text, on a thread of its own: a file made to exhaust memory or time
// takes down only this thread (see sheets.ts). Formulas are never run, macros never opened: only the shown values are read.
import { parentPort, workerData } from 'node:worker_threads';
import { inflateRawSync } from 'node:zlib';
import * as XLSX from 'xlsx';

const { kind, content, sheet, maxRows, maxColumns, maxUnpacked } = workerData as { kind: string; content: Uint8Array; sheet?: string; maxRows: number; maxColumns: number; maxUnpacked: number };
const file = Buffer.from(content);
class Refused extends Error {}

/** An .xlsx is a ZIP. Unpacks it with a limit first, since a few KB can be made to unpack into many GB. */
function checkZip(b: Buffer) {
  const end = b.lastIndexOf(Buffer.from('504b0506', 'hex')), damaged = () => new Refused('This Excel file is damaged. Open it in Excel, save it again and retry.');
  if (end < 0 || end + 22 > b.length) throw damaged();
  const count = b.readUInt16LE(end + 10), names = new Set<string>();
  let at = b.readUInt32LE(end + 16), total = 0;
  if (count > 2000) throw new Refused('This Excel file has too many parts to be read safely.');
  for (let i = 0; i < count; i++) {
    if (at + 46 > b.length || b.readUInt32LE(at) !== 0x02014b50) throw damaged();
    const method = b.readUInt16LE(at + 10), packed = b.readUInt32LE(at + 20), nameLength = b.readUInt16LE(at + 28), local = b.readUInt32LE(at + 42);
    names.add(b.toString('utf8', at + 46, at + 46 + nameLength));
    if (local + 30 > b.length) throw damaged();
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28), data = b.subarray(start, start + packed);
    if (method === 0) total += data.length;
    else if (method === 8) {
      try { total += inflateRawSync(data, { maxOutputLength: Math.max(1, maxUnpacked - total) }).length; }
      catch (e) { throw (e as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' ? new Refused('This Excel file unpacks into far more data than a list of leads needs, so it was not opened.') : damaged(); }
    } else throw damaged();
    if (total >= maxUnpacked) throw new Refused('This Excel file unpacks into far more data than a list of leads needs, so it was not opened.');
    at += 46 + nameLength + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32);
  }
  if (!names.has('xl/workbook.xml')) throw new Refused('This is not an Excel workbook.');
  if ([...names].some((n) => /vbaProject\.bin$/i.test(n))) throw new Refused('This workbook contains macros. Save it as an ordinary .xlsx or CSV file.');
}

/** Text as it was typed, without the invisible characters that come along from other programs. A lone dash means empty. */
const clean = (s: string) => {
  const t = s.replace(/[\u0000-\u001f\u007f\u00a0]+/g, ' ').replace(/[\u200b\u200e\u200f\u202a-\u202e\u2060\ufeff]/g, '').replace(/ {2,}/g, ' ').trim().slice(0, 1000);
  return /^([-\u2013\u2014]+|#?n\/a)$/i.test(t) ? '' : t;
};

/** Numbers as they are (a long phone number is not shown as 9.8E+09), dates as shown, errors as nothing. */
function cellText(c: XLSX.CellObject | undefined) {
  if (!c || c.t === 'z' || c.t === 'e' || c.v === undefined) return '';
  if (c.t === 'n' && !(c.z && XLSX.SSF.is_date(String(c.z)))) return String(c.v);
  return String(c.t === 's' ? c.v : c.w ?? c.v);
}

function csv(b: Buffer) {
  let s: string;
  try { s = new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { s = new TextDecoder('windows-1252').decode(b); } // older Excel
  const first = s.slice(0, 20_000).replace(/"[^"]*"/g, '').split(/[\r\n]/).find((l) => l.trim()) ?? '';
  const comma = [',', ';', '\t', '|'].map((d) => [first.split(d).length, d] as const).reduce((a, x) => (x[0] > a[0] ? x : a))[1];
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quoted) { if (ch !== '"') cell += ch; else if (s[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
    else if (ch === '"' && !cell.trim()) { quoted = true; cell = ''; }
    else if (ch === comma) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && s[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (quoted) throw new Refused('A quotation mark in this CSV file is never closed, so its rows cannot be told apart.');
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function excel(b: Buffer) {
  if (kind === 'xlsx') checkZip(b);
  const names = XLSX.read(b, { type: 'buffer', bookSheets: true }).SheetNames;
  const name = sheet ?? names[0];
  if (name === undefined || !names.includes(name)) throw new Refused('That worksheet is not in the file.');
  const ws = XLSX.read(b, { type: 'buffer', dense: true, sheets: name, cellFormula: false, cellHTML: false, cellNF: true, bookVBA: false }).Sheets[name];
  const data = (ws as unknown as { '!data'?: (XLSX.CellObject | undefined)[][] } | undefined)?.['!data'] ?? [];
  return { names, name, rows: Array.from(data, (r) => Array.from(r ?? [], cellText)) };
}

try {
  const { names, name, rows } = kind === 'csv' ? { names: [''], name: '', rows: csv(file) } : excel(file);
  const filled: { row: number; cells: string[] }[] = [];
  let total = 0, width = 0;
  rows.forEach((r, i) => {
    const cells = r.map(clean);
    while (cells.length && !cells.at(-1)) cells.pop();
    if (!cells.length) return;
    width = Math.max(width, cells.length);
    if (++total <= maxRows + 1) filled.push({ row: i + 1, cells: cells.slice(0, maxColumns) });
  });
  if (width > maxColumns) throw new Refused(`This sheet has ${width} columns. Keep at most ${maxColumns}.`);
  parentPort!.postMessage({ sheets: names, sheet: name, rows: filled, total });
} catch (e) {
  const m = e instanceof Error ? e.message : '';
  parentPort!.postMessage({ refused: e instanceof Refused ? m : /password|encrypt/i.test(m) ? 'This file is protected with a password. Save it without one and retry.' : 'This file could not be read. Open it in Excel, save it again and retry.' });
}
