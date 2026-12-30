import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync } from 'node:fs';
import { open, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Request, Response } from 'express';
import multer from 'multer';
import { UPLOAD } from '@sscc/shared';
import { config } from '../config.ts';
import { AppError } from './errors.ts';

mkdirSync(config.uploadDir, { recursive: true });

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', pdf: 'application/pdf', zip: 'application/zip',
  doc: 'application/msword', xls: 'application/vnd.ms-excel',
  txt: 'text/plain', csv: 'text/csv', log: 'text/plain',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
export const ext = (name: string) => path.extname(name).slice(1).toLowerCase();

/** The content must match the extension; the browser-supplied type is never trusted. */
export function contentMatches(e: string, head: Buffer) {
  const hex = head.toString('hex');
  switch (e) {
    case 'png': return hex.startsWith('89504e470d0a1a0a');
    case 'jpg': case 'jpeg': return hex.startsWith('ffd8ff');
    case 'gif': return hex.startsWith('474946383');
    case 'webp': return hex.startsWith('52494646') && head.subarray(8, 12).toString() === 'WEBP';
    case 'avif': return head.subarray(4, 8).toString('latin1') === 'ftyp' && ['avif', 'avis'].includes(head.subarray(8, 12).toString('latin1'));
    case 'doc': case 'xls': return hex.startsWith('d0cf11e0a1b11ae1'); // older Office files
    case 'pdf': return hex.startsWith('255044462d');
    case 'zip': case 'docx': case 'xlsx': case 'pptx': return /^504b(0304|0506)/.test(hex);
    default: return !head.includes(0); // plain text
  }
}

export function cleanName(raw: string, latin1 = true) {
  const utf8 = latin1 ? Buffer.from(raw, 'latin1').toString('utf8') : raw; // multipart names arrive as latin1
  const name = utf8.includes('�') ? raw : utf8;
  return name.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').slice(-150) || 'file';
}

/** Reads multipart bodies; JSON bodies pass straight through. Files get random names outside any web root. */
export const receiveFiles = multer({
  storage: multer.diskStorage({ destination: config.uploadDir, filename: (_r, _f, cb) => cb(null, randomUUID()) }),
  limits: { fileSize: UPLOAD.maxBytes, files: UPLOAD.maxFiles, fields: 30, fieldSize: 100_000 },
  fileFilter: (_r, f, cb) => ((UPLOAD.extensions as readonly string[]).includes(ext(f.originalname)) ? cb(null, true) : cb(new AppError(400, 'UPLOAD', `"${cleanName(f.originalname)}" is not an accepted file type.`))),
}).array('files', UPLOAD.maxFiles);

export interface StoredFile { fileName: string; storageKey: string; mimeType: string; size: number; sha256: string }

const uploaded = (req: Request) => (req.files as Express.Multer.File[] | undefined) ?? [];

async function inspect(f: Express.Multer.File): Promise<StoredFile> {
  const fileName = cleanName(f.originalname);
  const h = await open(f.path, 'r');
  const head = Buffer.alloc(Math.min(4096, f.size));
  try { await h.read(head, 0, head.length, 0); } finally { await h.close(); }
  if (f.size === 0 || !contentMatches(ext(fileName), head)) throw new AppError(400, 'UPLOAD', `"${fileName}" is empty or its content does not match its file type.`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(f.path)) hash.update(chunk as Buffer);
  return { fileName, storageKey: f.filename, mimeType: MIME[ext(fileName)]!, size: f.size, sha256: hash.digest('hex') };
}

/** Validates uploaded files, runs `fn`, and removes the files again if anything fails. */
export async function withFiles<T>(req: Request, fn: (files: StoredFile[]) => Promise<T>): Promise<T> {
  try {
    return await fn(await Promise.all(uploaded(req).map(inspect)));
  } catch (e) {
    await discardFiles(req);
    throw e;
  }
}
export const discardFiles = (req: Request) => Promise.all(uploaded(req).map((f) => rm(f.path, { force: true })));
export const removeStored = (storageKey: string) => rm(path.join(config.uploadDir, path.basename(storageKey)), { force: true });

/** The extension for a declared type, when the file name's own extension does not say it. */
const EXT_FOR: Record<string, string> = { 'image/jpeg': 'jpg', 'text/plain': 'txt' };
for (const [e, m] of Object.entries(MIME)) EXT_FOR[m] ??= e;

/**
 * A file that arrived as bytes (from SocialSell), checked like an upload: size, the SHA-256 it was sent with, an
 * accepted type, and content that matches that type. The sender's declared type only picks the extension when the
 * name has none or a different one ("photo.png" that is really a JPEG is stored as "photo.png.jpg"); the content
 * must then match it. Written under a random name; the caller links it or removes it.
 */
export async function storeReceived(f: { fileName: string; contentType: string; size: number; sha256: string; content: Buffer }): Promise<StoredFile> {
  const fail = (why: string) => new AppError(422, 'UPLOAD', why);
  if (!f.content.length || f.content.length !== f.size) throw fail('The file is empty, or its size does not match the size sent.');
  if (f.content.length > UPLOAD.maxBytes) throw fail(`The file is larger than ${UPLOAD.maxBytes / 1024 / 1024} MB.`);
  const sha256 = createHash('sha256').update(f.content).digest('hex');
  if (sha256 !== f.sha256.toLowerCase()) throw fail('The file does not match the SHA-256 sent with it; it may have been cut short.');
  let fileName = cleanName(f.fileName, false);
  const declared = EXT_FOR[f.contentType.toLowerCase()];
  if (!declared || !(UPLOAD.extensions as readonly string[]).includes(declared)) throw fail(`"${fileName}" is not an accepted file type (${f.contentType.slice(0, 80)}).`);
  if (MIME[ext(fileName)] !== MIME[declared]) fileName = `${fileName.slice(0, 140)}.${declared}`;
  if (!contentMatches(ext(fileName), f.content.subarray(0, 4096))) throw fail(`"${fileName}": its content does not match its file type.`);
  const storageKey = randomUUID();
  await writeFile(path.join(config.uploadDir, storageKey), f.content, { flag: 'wx' });
  return { fileName, storageKey, mimeType: MIME[ext(fileName)]!, size: f.content.length, sha256 };
}

/** Always a download, never rendered inline by the browser. */
export function sendFile(res: Response, f: { fileName: string; storageKey: string; mimeType: string }) {
  res.attachment(f.fileName);
  res.set({ 'Content-Type': f.mimeType, 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, no-store' });
  return new Promise<void>((ok, fail) =>
    res.sendFile(f.storageKey, { root: config.uploadDir, cacheControl: false }, (e) => (e && !res.headersSent ? fail(new AppError(404, 'NOT_FOUND', 'File not found.')) : ok())));
}
