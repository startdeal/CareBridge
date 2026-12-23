import { DEFAULT_SETTINGS, PRIORITIES, SLA_LIMITS, type AppSettings, type SlaSettings } from '@sscc/shared';
import { prisma, type Tx } from '../lib/prisma.ts';

const hours = (v: unknown, max: number, fallback: number) => (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= max ? (v as number) : fallback);

/** The stored ticket deadline settings, with anything missing or out of range replaced by its default. */
function slaFrom(v: unknown): SlaSettings {
  const o = (v && typeof v === 'object' ? v : {}) as Partial<Record<keyof SlaSettings, unknown>>;
  const t = (o.targets && typeof o.targets === 'object' ? o.targets : {}) as Record<string, unknown>;
  const d = DEFAULT_SETTINGS.sla;
  return {
    targets: Object.fromEntries(PRIORITIES.map((p) => [p, hours(t[p], SLA_LIMITS.maxTargetHours, d.targets[p])])) as SlaSettings['targets'],
    dueSoonHours: hours(o.dueSoonHours, SLA_LIMITS.maxDueSoonHours, d.dueSoonHours),
    startedAt: typeof o.startedAt === 'string' && !Number.isNaN(Date.parse(o.startedAt)) ? o.startedAt : '',
  };
}

export async function getSettings(db: Tx = prisma): Promise<AppSettings> {
  let rows = await db.setting.findMany();
  const row = rows.find((r) => r.key === 'sla');
  if (!slaFrom(row?.value).startedAt) {
    // The first time deadlines are used: tracking starts now, so tickets already open are not overdue on day one.
    // Written once; a row that is already there (another request got here first) is left as it is.
    const value = { ...slaFrom(row?.value), startedAt: new Date().toISOString() };
    if (row) await db.setting.update({ where: { key: 'sla' }, data: { value } });
    else await db.setting.createMany({ data: [{ key: 'sla', value }], skipDuplicates: true });
    rows = await db.setting.findMany();
  }
  // Attendance settings (the office location) are read only through the attendance service, for Admin and the
  // punch check; they are not part of the settings every signed-in person receives.
  const stored = Object.fromEntries(rows.filter((r) => !r.key.startsWith('attendance.')).map((r) => [r.key, r.value]));
  return { ...DEFAULT_SETTINGS, ...stored, sla: slaFrom(stored.sla) } as AppSettings;
}
