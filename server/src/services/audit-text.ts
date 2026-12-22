import { prisma } from '../lib/prisma.ts';

/**
 * Audit entries in words, for the screens that list them. The stored records stay as they are (IDs in `details`);
 * people are named here, when the entries are read, so older entries read the same way as new ones.
 */
type Entry = { action: string; entityType: string; entityName: string; actorName: string; details: unknown };
type Change = { from: unknown; to: unknown };

/** Detail fields that hold a person's user ID. */
const PERSON_FIELDS = ['ownerId', 'assigneeId', 'accountManagerId'] as const;
const isChange = (v: unknown): v is Change => !!v && typeof v === 'object' && 'from' in v && 'to' in v;

/** "LD-2026-00006 FlexFit" → "LD-2026-00006 (FlexFit)". */
const leadLabel = (entityName: string) => {
  const [number, ...rest] = entityName.split(' ');
  return rest.length ? `${number} (${rest.join(' ')})` : entityName;
};

/** The sentence for a lead's owner changing, or null when the entry is not one. */
export function leadAssignmentText(e: Entry, name: (id: unknown) => string) {
  const d = e.details as Record<string, unknown> | null;
  if (e.action === 'lead.bulk_assign' && d && Array.isArray(d.leads)) {
    const n = d.leads.length, shown = d.leads.slice(0, 10).join(', ');
    return `${e.actorName} assigned ${n} lead${n === 1 ? '' : 's'} to ${name(d.ownerId)} in one action: ${shown}${n > 10 ? ` and ${n - 10} more` : ''}.`;
  }
  if (e.entityType !== 'Lead' || !d || !isChange(d.ownerId)) return null;
  const { from, to } = d.ownerId, lead = leadLabel(e.entityName);
  if (e.action === 'lead.create') return `${e.actorName} added lead ${lead} and assigned it to ${name(to)}.`;
  if (!to) return `${e.actorName} unassigned lead ${lead} (previously ${name(from)}).`;
  if (!from) return `${e.actorName} assigned lead ${lead} to ${name(to)} (previously Unassigned).`;
  return `${e.actorName} reassigned lead ${lead} from ${name(from)} to ${name(to)}.`;
}

/**
 * Adds to each entry `summary` (a sentence, where one is written for the action) and `people` (the names of the
 * people its details refer to by ID), looked up in one query.
 */
export async function describeAudit<T extends Entry>(items: T[]) {
  const ids = new Set<string>();
  for (const x of items) {
    const d = x.details as Record<string, unknown> | null;
    if (!d || typeof d !== 'object') continue;
    for (const k of PERSON_FIELDS) for (const v of isChange(d[k]) ? [d[k].from, d[k].to] : [d[k]]) if (typeof v === 'string' && v) ids.add(v);
  }
  const names = new Map(ids.size ? (await prisma.user.findMany({ where: { id: { in: [...ids] } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]) : []);
  const name = (id: unknown) => (typeof id === 'string' && id ? names.get(id) ?? 'a removed user' : 'Unassigned');
  return items.map((x) => {
    const d = x.details as Record<string, unknown> | null;
    const people: Record<string, string> = {};
    if (d && typeof d === 'object') for (const k of PERSON_FIELDS) for (const v of isChange(d[k]) ? [d[k].from, d[k].to] : [d[k]]) if (typeof v === 'string' && names.has(v)) people[v] = names.get(v)!;
    return { ...x, summary: leadAssignmentText(x, name), people };
  });
}
