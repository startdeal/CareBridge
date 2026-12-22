import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { ZodError } from 'zod';
import { UPLOAD } from '@sscc/shared';
import { AppError } from '../lib/errors.ts';
import { Prisma } from '../lib/prisma.ts';

export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof ZodError) {
    const fields: Record<string, string> = {};
    for (const i of err.issues) fields[i.path.join('.') || 'form'] ??= i.message;
    const [field, message] = Object.entries(fields)[0] ?? ['form', 'Check the highlighted fields.'];
    return new AppError(400, 'VALIDATION', field === 'form' ? message : `${field}: ${message}`, fields);
  }
  if (err instanceof multer.MulterError) {
    return new AppError(400, 'UPLOAD', err.code === 'LIMIT_FILE_SIZE' ? `Each file must be ${UPLOAD.maxBytes / 1024 / 1024} MB or smaller.` : err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE' ? `Attach at most ${UPLOAD.maxFiles} files.` : 'The upload could not be read.');
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') return new AppError(409, 'DUPLICATE', 'A record with these details already exists.');
    if (err.code === 'P2025') return new AppError(404, 'NOT_FOUND', 'Record not found.');
    if (err.code === 'P2003') return new AppError(409, 'IN_USE', 'This record is linked to other records.');
  }
  const e = err as { status?: number; type?: string };
  if (e?.type === 'entity.too.large') return new AppError(413, 'TOO_LARGE', 'The request is too large.');
  if (e?.status === 415) return new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'This content type or encoding is not supported.');
  if (e?.status === 404) return new AppError(404, 'NOT_FOUND', 'Not found.');
  if (e?.status === 400) return new AppError(400, 'BAD_REQUEST', 'The request could not be read.');
  return new AppError(500, 'INTERNAL', 'Something went wrong on our side. Try again.');
}

export function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction) {
  const e = toAppError(err);
  if (e.status >= 500) console.error(`${req.method} ${req.path}`, err);
  if (res.headersSent) return next(err);
  res.status(e.status).json({ error: { code: e.code, message: e.message, ...(e.details !== undefined && { details: e.details }) } });
}
