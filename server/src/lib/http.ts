import type { Request } from 'express';
import { z } from 'zod';
import { EMAIL_ERROR, EMAIL_PATTERN, PHONE_ERROR, PHONE_PATTERN, isCurrency, normalizePhone } from '@sscc/shared';

export const parse = <S extends z.ZodType>(schema: S, data: unknown): z.output<S> => schema.parse(data);

export const text = (max: number) => z.string().trim().max(max);
export const required = (max: number, label = 'This field') => z.string().trim().min(1, `${label} is required`).max(max);
export const emailField = z.string().trim().toLowerCase().max(254).pipe(z.email({ pattern: EMAIL_PATTERN, error: EMAIL_ERROR }));
/** Saved as ten digits, given with or without spaces and +91. Empty where a phone number is optional. */
export const phoneField = z.string().transform(normalizePhone).refine((v) => v === '' || PHONE_PATTERN.test(v), PHONE_ERROR);
/** A real currency, in capitals. */
export const currencyField = z.string().trim().toUpperCase().refine(isCurrency, 'Choose a valid currency code, such as INR or USD');
export const idField = z.string().min(1).max(64);
/** Query lists arrive as "A,B,C". Unknown values are rejected. */
export const csvEnum = <const T extends readonly [string, ...string[]]>(values: T) =>
  z.string().optional().transform((v) => (v ? v.split(',').filter(Boolean) : [])).pipe(z.array(z.enum(values)));

export const pageFields = {
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
};
export const paging = (q: { page: number; pageSize: number }) => ({ skip: (q.page - 1) * q.pageSize, take: q.pageSize });
export const paged = <T>(items: T[], total: number, q: { page: number; pageSize: number }) => ({ items, total, page: q.page, pageSize: q.pageSize });

/** Accepts "2026-01-31" or a full timestamp. A bare `to` date includes that whole day. */
export const dateRange = z.object({ from: z.string().max(40).optional(), to: z.string().max(40).optional() }).transform((v, ctx) => {
  const conv = (s: string | undefined, end: boolean) => {
    if (!s) return undefined;
    const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T${end ? '23:59:59.999' : '00:00:00.000'}Z` : s);
    if (Number.isNaN(d.getTime())) { ctx.addIssue({ code: 'custom', message: `"${s}" is not a valid date` }); return undefined; }
    return d;
  };
  return { gte: conv(v.from, false), lte: conv(v.to, true) };
});
export type DateRange = z.output<typeof dateRange>;
export const dateFilter = (r: DateRange) => (r.gte || r.lte ? { ...(r.gte && { gte: r.gte }), ...(r.lte && { lte: r.lte }) } : undefined);

export const timezone = z.string().max(60).refine((tz) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } }, 'Unknown time zone').default('UTC');

/** A date and time from the browser (ISO), or empty to clear. */
export const when = z.union([z.literal(''), z.string().max(40)]).nullable().transform((v, ctx) => {
  if (!v) return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) { ctx.addIssue({ code: 'custom', message: 'Enter a valid date and time' }); return z.NEVER; }
  return d;
});

export const param = (req: Request, name: string) => String(req.params[name] ?? '');

/** CSV that is safe to open in spreadsheets: cells starting with a formula character are neutralised. */
export function toCsv(rows: Record<string, unknown>[], columns: [key: string, header: string][]) {
  const cell = (v: unknown) => {
    let s = v == null ? '' : v instanceof Date ? v.toISOString() : String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return '﻿' + [columns.map(([, h]) => cell(h)).join(','), ...rows.map((r) => columns.map(([k]) => cell(r[k])).join(','))].join('\r\n');
}
