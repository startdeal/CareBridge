// Opening an Excel or CSV file someone uploaded. The file stays in memory and is never stored.
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { Worker } from 'node:worker_threads';
import { LEAD_IMPORT, UPLOAD } from '@sscc/shared';
import { AppError } from './errors.ts';
import { cleanName, contentMatches, ext } from './uploads.ts';

const refuse = (m: string) => new AppError(400, 'UPLOAD', m);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: UPLOAD.maxBytes, files: 1, fields: 5, fieldSize: 1_000 } }).single('file');

/** One spreadsheet, in the field `file`. */
export const receiveSheet = (req: Request, res: Response, next: NextFunction) => upload(req, res, (e: unknown) => {
  next(e instanceof multer.MulterError && e.code !== 'LIMIT_FILE_SIZE' ? refuse('Choose one Excel or CSV file.') : e);
});

export interface SheetRow { /** Its number in the file, as Excel shows it. */ row: number; cells: string[] }
export interface Sheet { fileName: string; sheets: string[]; sheet: string; rows: SheetRow[]; /** Rows with something in them, including the column names. */ total: number }

// Run from the sources, or from the build (see the build script).
const WORKER = import.meta.url.endsWith('.ts') ? new URL('./sheet-worker.ts', import.meta.url) : new URL('./lib/sheet-worker.js', import.meta.url);
const TIME = 20_000;

/** Checks the file as every upload is checked (type, content, size), then reads one sheet as text: the one named, or the first. */
export async function readSheet(f: Express.Multer.File | undefined, sheet?: string): Promise<Sheet> {
  if (!f) throw refuse('Choose an Excel or CSV file.');
  const fileName = cleanName(f.originalname), kind = ext(fileName);
  if (!(LEAD_IMPORT.extensions as readonly string[]).includes(kind)) throw refuse(`"${fileName}" is not an Excel (.xlsx, .xls) or CSV file.`);
  if (!f.buffer.length || !contentMatches(kind, f.buffer.subarray(0, 4096))) throw refuse(`"${fileName}" is empty or its content does not match its file type.`);
  const read = await new Promise<Omit<Sheet, 'fileName'> | { refused: string }>((ok, fail) => {
    const w = new Worker(WORKER, { workerData: { kind, content: f.buffer, sheet, maxRows: LEAD_IMPORT.maxRows, maxColumns: LEAD_IMPORT.maxColumns, maxUnpacked: 100 * 1024 * 1024 }, resourceLimits: { maxOldGenerationSizeMb: 768 } });
    const giveUp = () => { clearTimeout(timer); void w.terminate(); fail(refuse('This file is too large or too complex to read. Split it into smaller files.')); };
    const timer = setTimeout(giveUp, TIME);
    w.once('message', (m) => { clearTimeout(timer); void w.terminate(); ok(m); });
    w.once('error', (e: Error & { code?: string }) => { if (e.code !== 'ERR_WORKER_OUT_OF_MEMORY') console.error('[sheets]', e); giveUp(); });
  });
  if ('refused' in read) throw refuse(read.refused);
  return { fileName, ...read };
}
