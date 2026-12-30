// Importing leads from Excel or CSV, and the history of imports: one's own, or everyone's for Admin (services/lead-imports.ts
// decides which). Mounted at /leads/imports.
import { Router } from 'express';
import { z } from 'zod';
import { LEAD_IMPORT, LEAD_IMPORT_FIELDS, type LeadImportField } from '@sscc/shared';
import { idField, pageFields, paged, paging, param, parse, required, text } from '../lib/http.ts';
import { readSheet, receiveSheet } from '../lib/sheets.ts';
import { cleanName } from '../lib/uploads.ts';
import { requirePermission } from '../middleware/auth.ts';
import { deleteImported, detectColumns, getImport, importLeads, listImports, previewRows } from '../services/lead-imports.ts';

const cell = z.string().max(1000).default('').transform((s) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim());
const cells = Object.fromEntries(LEAD_IMPORT_FIELDS.map((f) => [f, cell])) as Record<LeadImportField, typeof cell>;
const checkSchema = z.object({
  rows: z.array(z.object({ row: z.number().int().min(1).max(10_000_000), excluded: z.boolean().default(false), ...cells }).strict())
    .min(1, 'The file has no leads in it').max(LEAD_IMPORT.maxRows, `Import up to ${LEAD_IMPORT.maxRows} leads at a time`)
    .refine((r) => new Set(r.map((x) => x.row)).size === r.length, 'Each row may be sent once'),
  assign: z.discriminatedUnion('mode', [z.object({ mode: z.literal('one'), ownerId: idField.nullable() }).strict(), z.object({ mode: z.literal('file') }).strict()]),
}).strict();
const importSchema = checkSchema.extend({ fileName: required(200, 'File name').transform((n) => cleanName(n, false)), sheetName: text(100).default('') });

export const leadImportsRouter = Router();

/** Reads one sheet of the file and says which column looks like what. Nothing is stored, neither file nor leads. */
leadImportsRouter.post('/read', requirePermission('leads.import'), receiveSheet, async (req, res) => {
  const { sheet } = parse(z.object({ sheet: z.string().max(100).optional() }), req.body ?? {});
  const s = await readSheet(req.file, sheet);
  res.json({ ...s, ...detectColumns(s.rows) });
});

/** Says for each row whether it can be imported, and why not. Changes nothing. */
leadImportsRouter.post('/check', requirePermission('leads.import'), async (req, res) => {
  const b = parse(checkSchema, req.body);
  res.json(await previewRows(req.auth, b.rows, b.assign));
});

/** Confirm Import: every row is checked again, whatever the page showed. */
leadImportsRouter.post('/', requirePermission('leads.import'), async (req, res) => {
  res.status(201).json(await importLeads(req.auth, parse(importSchema, req.body)));
});

leadImportsRouter.get('/', requirePermission('leads.import'), async (req, res) => {
  const q = parse(z.object(pageFields), req.query);
  const { items, total } = await listImports(req.auth, paging(q));
  res.json(paged(items, total, q));
});

leadImportsRouter.get('/:ref', requirePermission('leads.import'), async (req, res) => {
  res.json(await getImport(req.auth, param(req, 'ref')));
});

/** Without `leadIds`: every lead of the import that nobody has worked on. */
leadImportsRouter.delete('/:ref/leads', requirePermission('leads.import'), async (req, res) => {
  const b = parse(z.object({ leadIds: z.array(z.uuid('Invalid lead ID')).min(1, 'Choose at least one lead').max(LEAD_IMPORT.maxRows).transform((x) => [...new Set(x)]).optional() }).strict(), req.body ?? {});
  res.json(await deleteImported(req.auth, param(req, 'ref'), b.leadIds));
});
