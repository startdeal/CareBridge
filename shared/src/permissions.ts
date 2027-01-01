// The permission registry: every permission in the app, declared once, by module. Everything else follows from here:
// the `Permission` type the API checks and pages accept, the Permission table (updated when the server starts), the
// role editor, what each role type may hold, and what one permission needs another for.
//
// Adding a feature: declare its permission below, then use the key in the API (requirePermission) and the page (useCan).
//   * Admin has it at once. No other role does until Admin adds it, and it is marked New in the role editor.
//   * Never rename a key or use an old one for something else: roles hold it by its key. To rename one, add a database
//     migration that moves the rows in RolePermission.
//   * Removing a declaration retires it. Roles keep the stored key, without effect, in case it returns.
// See docs/PERMISSIONS.md.
import type { RoleType } from './index.ts';

/** What a permission lets someone do, shown beside it when choosing a role's permissions. */
export const PERMISSION_ACTIONS = ['View', 'Create', 'Edit', 'Delete', 'Assign', 'Approve', 'Export', 'Manage'] as const;
export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];
export interface PermissionSpec {
  action: PermissionAction;
  label: string;
  description: string;
  /** Part of the module, when it has several. The module's own name otherwise. */
  feature?: string;
  /** Meaningless without this one; granting it always grants what it needs. */
  requires?: string;
  /** Role types besides General that may hold it. None unless said, so a new one never reaches them by accident. */
  roleTypes?: readonly Exclude<RoleType, 'GENERAL'>[];
  /** Held by the built-in Admin role alone. No other role can be given it. */
  adminOnly?: true;
}
const permissions = <const T extends Record<string, PermissionSpec>>(module: string, list: T) => ({ module, list });

const MODULES = [
  permissions('Dashboard', {
    'dashboard.view': { action: 'View', label: 'View dashboard', description: 'See summary figures for the records the user can access', roleTypes: ['DEVELOPER', 'SALES'] },
  }),
  permissions('Customers', {
    'customers.view': { feature: 'Customer records', action: 'View', label: 'View customers', description: 'Open customers linked to the user: account manager, creator, or assigned ticket', roleTypes: ['DEVELOPER', 'SALES'] },
    'customers.view_all': { feature: 'Customer records', action: 'View', label: 'View all customers', description: 'Open every customer, not only linked ones', requires: 'customers.view' },
    'customers.create': { feature: 'Customer records', action: 'Create', label: 'Create customers', description: 'Add customers manually', requires: 'customers.view' },
    'customers.edit': { feature: 'Customer records', action: 'Edit', label: 'Edit customers', description: 'Change details and activate or deactivate customers', requires: 'customers.view' },
    'customers.delete': { feature: 'Customer records', action: 'Delete', label: 'Delete customers', description: 'Permanently delete customers that have no tickets or proposals', requires: 'customers.view' },
    'customers.assign_manager': { feature: 'Customer records', action: 'Assign', label: 'Choose account managers', description: 'Choose or change who manages a customer', requires: 'customers.view', adminOnly: true },
    'customers.internal_notes': { feature: 'Notes', action: 'Create', label: 'Customer internal notes', description: 'Read and write private notes on customers', requires: 'customers.view' },
  }),
  permissions('Leads', {
    'leads.view': { feature: 'Lead records', action: 'View', label: 'View leads', description: 'Open leads they own or registered', roleTypes: ['SALES'] },
    'leads.view_all': { feature: 'Lead records', action: 'View', label: 'View all leads', description: 'Open every lead, not only their own', requires: 'leads.view', roleTypes: ['SALES'] },
    'leads.create': { feature: 'Lead records', action: 'Create', label: 'Create leads', description: 'Register new leads, owned by themselves', requires: 'leads.view', roleTypes: ['SALES'] },
    'leads.edit': { feature: 'Lead records', action: 'Edit', label: 'Work on leads', description: 'Change details and stage, record calls and plan follow-ups on leads they can open. Needed to own leads', requires: 'leads.view', roleTypes: ['SALES'] },
    'leads.convert': { feature: 'Lead records', action: 'Edit', label: 'Convert leads', description: 'Turn a lead into a customer, reusing the customer record if one exists', requires: 'leads.view', roleTypes: ['SALES'] },
    'leads.delete': { feature: 'Lead records', action: 'Delete', label: 'Delete leads', description: 'Permanently delete leads they own that are not converted. Admin can delete any lead', requires: 'leads.edit', roleTypes: ['SALES'] },
    'leads.assign': { feature: 'Assignment', action: 'Assign', label: 'Assign leads', description: 'Give leads to a sales person, or take them away', requires: 'leads.view', roleTypes: ['SALES'] },
    'leads.bulk_assign': { feature: 'Assignment', action: 'Assign', label: 'Assign leads in bulk', description: 'Give many leads to a sales person in one action', requires: 'leads.view', adminOnly: true },
    'leads.import': { feature: 'Import', action: 'Create', label: 'Import leads', description: 'Add many leads from an Excel or CSV file, owned by themselves, and see and delete their own imports', requires: 'leads.create', roleTypes: ['SALES'] },
    'leads.import_history': { feature: 'Import', action: 'Manage', label: 'Manage lead imports', description: 'See everyone\'s imports and delete the leads they added, and import leads for any sales person', requires: 'leads.view', adminOnly: true },
    // Not for Sales roles: they would set their own, and never see what colleagues should reach.
    'leads.targets_create': { feature: 'Sales targets', action: 'Create', label: 'Add sales targets', description: 'Set a monthly sales target for a Sales Executive who has none, or for all of them at once', requires: 'leads.view_all' },
    'leads.targets_edit': { feature: 'Sales targets', action: 'Edit', label: 'Update sales targets', description: 'Change monthly sales targets that are already set', requires: 'leads.view_all' },
    'leads.targets_delete': { feature: 'Sales targets', action: 'Delete', label: 'Delete sales targets', description: 'Remove monthly sales targets', requires: 'leads.view_all' },
  }),
  permissions('Tickets', {
    'tickets.view': { feature: 'Ticket records', action: 'View', label: 'View tickets', description: 'Open tickets that are assigned to, created by, or managed by the user', roleTypes: ['DEVELOPER'] },
    'tickets.view_all': { feature: 'Ticket records', action: 'View', label: 'View all tickets', description: 'Open every ticket and receive new-ticket notifications', requires: 'tickets.view', roleTypes: ['DEVELOPER'] },
    'tickets.create': { feature: 'Ticket records', action: 'Create', label: 'Create tickets', description: 'Raise tickets on behalf of customers', requires: 'tickets.view', roleTypes: ['DEVELOPER'] },
    'tickets.edit': { feature: 'Ticket records', action: 'Edit', label: 'Edit tickets', description: 'Change subject, description, category, module, resolution and attachments', requires: 'tickets.view', roleTypes: ['DEVELOPER'] },
    'tickets.assign': { feature: 'Workflow', action: 'Assign', label: 'Assign tickets', description: 'Assign and reassign tickets to team members', requires: 'tickets.view', roleTypes: ['DEVELOPER'] },
    'tickets.change_priority': { feature: 'Workflow', action: 'Edit', label: 'Change priority', description: 'Set Low, Normal, High or Urgent', requires: 'tickets.view', roleTypes: ['DEVELOPER'] },
    'tickets.change_status': { feature: 'Workflow', action: 'Edit', label: 'Change status', description: 'Move tickets through the workflow, close and reopen', requires: 'tickets.view', roleTypes: ['DEVELOPER'] },
    'tickets.reply': { feature: 'Conversation', action: 'Create', label: 'Reply to customers', description: 'Post customer-visible replies and log customer messages', requires: 'tickets.view', roleTypes: ['DEVELOPER'] },
    'tickets.internal_notes': { feature: 'Conversation', action: 'Create', label: 'Ticket internal notes', description: 'Read and write private notes on tickets', requires: 'tickets.view', roleTypes: ['DEVELOPER'] },
    'tickets.propose': { feature: 'Proposals', action: 'Create', label: 'Send technical proposals', description: 'Create proposals with their final price for tickets assigned to them, and send them to the customer. Only their own, without payments', requires: 'tickets.view', roleTypes: ['DEVELOPER'] },
  }),
  permissions('Services', {
    'services.view': { feature: 'Services and proposals', action: 'View', label: 'View services', description: 'See the service catalogue and proposals' },
    'services.create': { feature: 'Services and proposals', action: 'Create', label: 'Create proposals', description: 'Create proposals with their final price, and manage and send the ones they created', requires: 'services.view' },
    'services.manage': { feature: 'Services and proposals', action: 'Manage', label: 'Manage services', description: 'Manage every accessible proposal and the service catalogue', requires: 'services.view' },
    'services.sync': { feature: 'SocialSell', action: 'Manage', label: 'Sync to SocialSell', description: 'Send older proposals, payment records and the whole service catalogue to SocialSell', requires: 'services.view', adminOnly: true },
  }),
  permissions('Payments', {
    'payments.export': { action: 'Export', label: 'Export payments', description: 'Download the payments report, with totals', adminOnly: true },
    'payments.refund': { action: 'Manage', label: 'Refund payments', description: 'Refund a customer\'s payment', adminOnly: true },
  }),
  permissions('Messages', {
    // Direct messages and replies need no permission: everyone who can sign in has them. Admin can also allow this one for
    // a single person (User.bulkMessaging); either is enough, and neither takes the other away.
    'messages.bulk': { action: 'Manage', label: 'Allow groups and bulk messages', description: 'Create and manage message groups, and message many people at once. Direct messages need no permission', roleTypes: ['DEVELOPER', 'SALES'] },
  }),
  permissions('Attendance', {
    'attendance.view_all': { feature: 'Records', action: 'View', label: 'View attendance', description: 'See everyone\'s attendance, punch photos, locations and leave. Sales and Developer roles always have their own', adminOnly: true },
    'attendance.approve': { feature: 'Leave and early checkout', action: 'Approve', label: 'Approve leave and early checkout', description: 'Approve or reject requests', requires: 'attendance.view_all', adminOnly: true },
    'attendance.manage': { feature: 'Attendance settings', action: 'Manage', label: 'Manage attendance settings', description: 'Set the punch-in times, working hours and office location', requires: 'attendance.view_all', adminOnly: true },
  }),
  permissions('Reports', {
    'reports.view': { action: 'View', label: 'View reports', description: 'See and export reports for the records the user can access', roleTypes: ['DEVELOPER'] },
  }),
  permissions('Users', {
    'users.view': { action: 'View', label: 'View users', description: 'See team members and their activity' },
    'users.create': { action: 'Create', label: 'Create users', description: 'Add team members', requires: 'users.view' },
    'users.manage': { action: 'Manage', label: 'Manage users', description: 'Edit, change role, activate, deactivate and reset passwords', requires: 'users.view' },
  }),
  permissions('Roles and permissions', {
    'roles.manage': { action: 'Manage', label: 'Manage roles', description: 'Create roles, choose their type and permissions', adminOnly: true },
  }),
  permissions('Audit', {
    'audit.view': { action: 'View', label: 'View audit log', description: 'See the full record of changes' },
  }),
  permissions('Settings and integrations', {
    'settings.manage': { action: 'Manage', label: 'Manage settings', description: 'Change settings, payments and fees, and SocialSell connections', adminOnly: true },
  }),
] as const;

type KeyOf<M> = M extends { list: infer L } ? keyof L : never;
export type Permission = KeyOf<(typeof MODULES)[number]>;

/** A permission as the database, the API and the role editor see it. */
export interface PermissionDef {
  key: string; module: string; feature: string; action: PermissionAction; label: string; description: string;
  requires: string | null; roleTypes: readonly RoleType[]; adminOnly: boolean;
}
export const PERMISSIONS: readonly PermissionDef[] = MODULES.flatMap(({ module, list }) =>
  Object.entries(list as Record<string, PermissionSpec>).map(([key, s]) => ({
    key, module, feature: s.feature ?? module, action: s.action, label: s.label, description: s.description,
    requires: s.requires ?? null, roleTypes: s.adminOnly ? [] : ['GENERAL', ...(s.roleTypes ?? [])], adminOnly: !!s.adminOnly,
  })));
const BY_KEY = new Map(PERMISSIONS.map((x) => [x.key, x]));

export const ALL_PERMISSIONS = PERMISSIONS.map((x) => x.key) as Permission[];
/** Held by the built-in Admin role alone: they reach roles, keys, connections, money and everyone's attendance. */
export const ADMIN_ONLY_PERMISSIONS: readonly Permission[] = PERMISSIONS.filter((x) => x.adminOnly).map((x) => x.key as Permission);
export const isPermission = (k: string): k is Permission => BY_KEY.has(k);
export const permissionLabel = (k: string) => BY_KEY.get(k)?.label ?? k;
export const allowedForRoleType = (type: RoleType, p: Permission): boolean => BY_KEY.get(p)!.roleTypes.includes(type);

/** The permissions together with everything they need. */
export function withRequired(perms: readonly Permission[]): Permission[] {
  const out = new Set<string>(perms);
  for (const k of out) { const r = BY_KEY.get(k)?.requires; if (r) out.add(r); } // also visits the ones added on the way
  return [...out] as Permission[];
}

/** Mistakes in a set of declarations, in words; none when it is sound. The server refuses to store a faulty set. */
export function permissionProblems(list: readonly PermissionDef[] = PERMISSIONS): string[] {
  const keys = new Map(list.map((x) => [x.key, x])), out: string[] = [], seen = new Set<string>();
  for (const x of list) {
    if (seen.has(x.key)) out.push(`${x.key} is declared twice`);
    seen.add(x.key);
    if (!/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(x.key)) out.push(`${x.key} is not a key like "module.action"`);
    if (!x.label.trim() || !x.description.trim()) out.push(`${x.key} needs a label and a description`);
    if (!PERMISSION_ACTIONS.includes(x.action)) out.push(`${x.key} has an unknown action`);
    if (!x.requires) continue;
    const r = keys.get(x.requires);
    if (!r) out.push(`${x.key} needs ${x.requires}, which is not declared`);
    else for (const t of x.roleTypes) if (!r.roleTypes.includes(t)) out.push(`${x.key} is for ${t} roles, but ${r.key}, which it needs, is not`);
    for (let at = r, n = 0; at?.requires; at = keys.get(at.requires)) if (at.requires === x.key || ++n > list.length) { out.push(`${x.key} needs itself`); break; }
  }
  return out;
}
