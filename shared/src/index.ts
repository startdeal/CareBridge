// Single source of truth shared by the API and the web app.

export const PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const;
export type Priority = (typeof PRIORITIES)[number];
export const PRIORITY_LABEL: Record<Priority, string> = { LOW: 'Low', NORMAL: 'Normal', HIGH: 'High', URGENT: 'Urgent' };
export const PRIORITY_HELP: Record<Priority, string> = {
  LOW: 'General questions, minor improvements, non-urgent requests',
  NORMAL: 'Standard support, regular feature requirements, general assistance',
  HIGH: 'Important functionality problems or business-impacting issues',
  URGENT: 'Critical failures or service interruptions that need immediate attention',
};

export const TICKET_STATUSES = [
  'NEW', 'REOPENED', 'UNDER_REVIEW', 'ASSIGNED', 'IN_PROGRESS', 'WAITING_FOR_CUSTOMER',
  'PROPOSAL_SENT', 'AWAITING_APPROVAL', 'FIXED', 'COMPLETED', 'REJECTED', 'CLOSED',
] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];
export const STATUS_LABEL: Record<TicketStatus, string> = {
  NEW: 'New', REOPENED: 'Reopened', UNDER_REVIEW: 'Under Review', ASSIGNED: 'Assigned', IN_PROGRESS: 'In Progress',
  WAITING_FOR_CUSTOMER: 'Waiting for Customer', PROPOSAL_SENT: 'Proposal Sent', AWAITING_APPROVAL: 'Awaiting Approval',
  FIXED: 'Fixed', COMPLETED: 'Completed', REJECTED: 'Rejected', CLOSED: 'Closed',
};
export const FINISHED_STATUSES: readonly TicketStatus[] = ['COMPLETED', 'REJECTED', 'CLOSED'];
export const OPEN_STATUSES: readonly TicketStatus[] = TICKET_STATUSES.filter((s) => !FINISHED_STATUSES.includes(s));
/** "Pending" on the dashboard: open, but neither brand new nor actively being worked on. Fixed waits for confirmation. */
export const PENDING_STATUSES: readonly TicketStatus[] = ['UNDER_REVIEW', 'ASSIGNED', 'WAITING_FOR_CUSTOMER', 'PROPOSAL_SENT', 'AWAITING_APPROVAL', 'FIXED'];
export const isFinished = (s: TicketStatus) => FINISHED_STATUSES.includes(s);

/**
 * Statuses reachable from `from`. Finished tickets only move on to Closed; use "reopen" to go back, which sets
 * Reopened. Otherwise Reopened is reached only from Fixed, when the fix did not hold.
 */
export function nextStatuses(from: TicketStatus): TicketStatus[] {
  if (from === 'CLOSED') return [];
  if (from === 'COMPLETED' || from === 'REJECTED') return ['CLOSED'];
  return TICKET_STATUSES.filter((s) => s !== from && s !== 'NEW' && (s !== 'REOPENED' || from === 'FIXED'));
}

/**
 * The statuses SocialSell (and any API or webhook consumer) knows. Fixed and Reopened are CareBridge's own steps;
 * outside they read as work still going on, exactly as a reopened ticket did before they existed.
 */
export const EXTERNAL_TICKET_STATUSES = ['NEW', 'UNDER_REVIEW', 'ASSIGNED', 'IN_PROGRESS', 'WAITING_FOR_CUSTOMER', 'PROPOSAL_SENT', 'AWAITING_APPROVAL', 'COMPLETED', 'REJECTED', 'CLOSED'] as const satisfies readonly TicketStatus[];
export type ExternalTicketStatus = (typeof EXTERNAL_TICKET_STATUSES)[number];
export const externalStatus = (s: TicketStatus, assigned: boolean): ExternalTicketStatus =>
  s === 'FIXED' || s === 'REOPENED' ? (assigned ? 'IN_PROGRESS' : 'UNDER_REVIEW') : s;

export const TICKET_CATEGORIES = ['SUPPORT', 'BUG', 'FEATURE_REQUEST', 'CUSTOM_DEVELOPMENT', 'INTEGRATION', 'BILLING', 'TRAINING', 'OTHER'] as const;
export type TicketCategory = (typeof TICKET_CATEGORIES)[number];
export const CATEGORY_LABEL: Record<TicketCategory, string> = {
  SUPPORT: 'Support', BUG: 'Bug', FEATURE_REQUEST: 'Feature request', CUSTOM_DEVELOPMENT: 'Custom development',
  INTEGRATION: 'Integration', BILLING: 'Billing', TRAINING: 'Training', OTHER: 'Other',
};

export const CUSTOMER_STATUSES = ['ACTIVE', 'INACTIVE'] as const;
export type CustomerStatus = (typeof CUSTOMER_STATUSES)[number];

export const PROPOSAL_STATUSES = ['DRAFT', 'SENT', 'ACCEPTED', 'REJECTED', 'IN_PROGRESS', 'DELIVERED', 'CANCELLED'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];
export const PROPOSAL_LABEL: Record<ProposalStatus, string> = {
  DRAFT: 'Draft', SENT: 'Sent', ACCEPTED: 'Accepted', REJECTED: 'Rejected', IN_PROGRESS: 'In Progress', DELIVERED: 'Delivered', CANCELLED: 'Cancelled',
};
const PROPOSAL_NEXT: Record<ProposalStatus, ProposalStatus[]> = {
  DRAFT: ['SENT', 'CANCELLED'],
  SENT: ['ACCEPTED', 'REJECTED', 'DRAFT', 'CANCELLED'],
  ACCEPTED: ['IN_PROGRESS', 'CANCELLED'],
  REJECTED: ['DRAFT'],
  IN_PROGRESS: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: ['DRAFT'],
};
export const nextProposalStatuses = (from: ProposalStatus) => PROPOSAL_NEXT[from];

// ---------- Leads ----------
export const LEAD_STAGES = ['NEW', 'CONTACTED', 'INTERESTED', 'MEETING', 'NEGOTIATION', 'PROPOSAL_SENT', 'WON', 'LOST'] as const;
export type LeadStage = (typeof LEAD_STAGES)[number];
export const LEAD_STAGE_LABEL: Record<LeadStage, string> = {
  NEW: 'New', CONTACTED: 'Contacted', INTERESTED: 'Interested', MEETING: 'Meeting/Demo', NEGOTIATION: 'Negotiation', PROPOSAL_SENT: 'Proposal Sent', WON: 'Converted', LOST: 'Lost',
};
/** Stages a lead can be moved to by hand. WON is reached only by converting the lead into a customer. */
export const OPEN_LEAD_STAGES = ['NEW', 'CONTACTED', 'INTERESTED', 'MEETING', 'NEGOTIATION', 'PROPOSAL_SENT'] as const satisfies readonly LeadStage[];
export const LEAD_SOURCES = ['WEBSITE', 'REFERRAL', 'SOCIAL_MEDIA', 'SOCIALSELL', 'COLD_CALL', 'EMAIL_CAMPAIGN', 'EVENT', 'ADVERTISEMENT', 'PARTNER', 'OTHER'] as const;
export type LeadSource = (typeof LEAD_SOURCES)[number];
export const LEAD_SOURCE_LABEL: Record<LeadSource, string> = {
  WEBSITE: 'Website', REFERRAL: 'Referral', SOCIAL_MEDIA: 'Social media', SOCIALSELL: 'SocialSell', COLD_CALL: 'Cold call', EMAIL_CAMPAIGN: 'Email campaign',
  EVENT: 'Event', ADVERTISEMENT: 'Advertisement', PARTNER: 'Partner', OTHER: 'Other',
};
/** New business, or a further sale to a customer the team already has. */
export const LEAD_KINDS = ['NEW_BUSINESS', 'ADDITIONAL_SERVICE', 'CUSTOM_DEVELOPMENT'] as const;
export type LeadKind = (typeof LEAD_KINDS)[number];
export const LEAD_KIND_LABEL: Record<LeadKind, string> = { NEW_BUSINESS: 'New business', ADDITIONAL_SERVICE: 'Additional service', CUSTOM_DEVELOPMENT: 'Custom development' };
/** Offered when marking a lead lost, so reports can group them. Anything else can be typed. */
export const LOST_REASONS = ['Chose a competitor', 'No budget', 'Price too high', 'No response', 'Not the right fit', 'Bad timing'] as const;
/** What a sales person plans for a customer after the sale. */
export const FOLLOW_UP_KINDS = ['ONBOARDING', 'RENEWAL', 'SATISFACTION', 'GENERAL'] as const;
export type FollowUpKind = (typeof FOLLOW_UP_KINDS)[number];
export const FOLLOW_UP_KIND_LABEL: Record<FollowUpKind, string> = { ONBOARDING: 'Onboarding', RENEWAL: 'Renewal', SATISFACTION: 'Satisfaction check', GENERAL: 'General follow-up' };

/** Interactions a person logs on a lead. */
export const LEAD_INTERACTIONS = ['CALL', 'EMAIL', 'MEETING', 'MESSAGE', 'NOTE'] as const;
export type LeadInteraction = (typeof LEAD_INTERACTIONS)[number];
export const LEAD_INTERACTION_LABEL: Record<LeadInteraction, string> = { CALL: 'Call', EMAIL: 'Email', MEETING: 'Meeting or demo', MESSAGE: 'Message', NOTE: 'Note' };

export const ADMIN_ROLE_KEY = 'ADMIN';
export const MANAGER_ROLE_KEY = 'MANAGER';

/** What a permission lets someone do, shown beside it when choosing a role's permissions. */
export const PERMISSION_ACTIONS = ['View', 'Create', 'Edit', 'Delete', 'Assign', 'Manage'] as const;
export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];
export interface PermissionDef { key: string; group: string; label: string; description: string; action: PermissionAction }
const ACTION_OF: Record<string, PermissionAction> = {
  view: 'View', view_all: 'View', create: 'Create', reply: 'Create', propose: 'Create', internal_notes: 'Create', edit: 'Edit', convert: 'Edit',
  change_priority: 'Edit', change_status: 'Edit', delete: 'Delete', assign: 'Assign', manage: 'Manage',
};
const p = (group: string, key: string, label: string, description: string): PermissionDef => ({ group, key, label, description, action: ACTION_OF[key.split('.')[1]!] ?? 'Manage' });
export const PERMISSIONS = [
  p('Dashboard', 'dashboard.view', 'View dashboard', 'See summary figures for the records the user can access'),
  p('Customers', 'customers.view', 'View customers', 'Open customers linked to the user: account manager, creator, or assigned ticket'),
  p('Customers', 'customers.view_all', 'View all customers', 'Open every customer, not only linked ones'),
  p('Customers', 'customers.create', 'Create customers', 'Add customers manually'),
  p('Customers', 'customers.edit', 'Edit customers', 'Change details and activate or deactivate customers'),
  p('Customers', 'customers.delete', 'Delete customers', 'Permanently delete customers that have no tickets or proposals'),
  p('Customers', 'customers.internal_notes', 'Customer internal notes', 'Read and write private notes on customers'),
  p('Leads', 'leads.view', 'View leads', 'Open leads they own or registered'),
  p('Leads', 'leads.view_all', 'View all leads', 'Open every lead, not only their own'),
  p('Leads', 'leads.create', 'Create leads', 'Register new leads, owned by themselves'),
  p('Leads', 'leads.edit', 'Work on leads', 'Change details and stage, log interactions and follow-ups on leads they can open. Needed to own leads'),
  p('Leads', 'leads.assign', 'Assign leads', 'Give leads to a sales person, or take them away'),
  p('Leads', 'leads.convert', 'Convert leads', 'Turn a lead into a customer, reusing the customer record if one exists'),
  p('Tickets', 'tickets.view', 'View tickets', 'Open tickets that are assigned to, created by, or managed by the user'),
  p('Tickets', 'tickets.view_all', 'View all tickets', 'Open every ticket and receive new-ticket notifications'),
  p('Tickets', 'tickets.create', 'Create tickets', 'Raise tickets on behalf of customers'),
  p('Tickets', 'tickets.edit', 'Edit tickets', 'Change subject, description, category, module, resolution and attachments'),
  p('Tickets', 'tickets.assign', 'Assign tickets', 'Assign and reassign tickets to team members'),
  p('Tickets', 'tickets.change_priority', 'Change priority', 'Set Low, Normal, High or Urgent'),
  p('Tickets', 'tickets.change_status', 'Change status', 'Move tickets through the workflow, close and reopen'),
  p('Tickets', 'tickets.reply', 'Reply to customers', 'Post customer-visible replies and log customer messages'),
  p('Tickets', 'tickets.internal_notes', 'Ticket internal notes', 'Read and write private notes on tickets'),
  p('Tickets', 'tickets.propose', 'Send technical proposals', 'Create proposals for tickets assigned to them, and send them to the customer. Only their own, without payments'),
  p('Services', 'services.view', 'View services', 'See the service catalogue and proposals'),
  p('Services', 'services.create', 'Create proposals', 'Create proposals and manage the ones they created'),
  p('Services', 'services.manage', 'Manage services', 'Manage every accessible proposal and the service catalogue'),
  p('Reports', 'reports.view', 'View reports', 'See and export reports for the records the user can access'),
  p('Users', 'users.view', 'View users', 'See team members and their activity'),
  p('Users', 'users.create', 'Create users', 'Add team members'),
  p('Users', 'users.manage', 'Manage users', 'Edit, change role, activate, deactivate and reset passwords'),
  p('Roles and permissions', 'roles.manage', 'Manage roles', 'Create roles, choose their type and permissions'),
  p('Audit', 'audit.view', 'View audit log', 'See the full record of changes'),
  p('Settings and integrations', 'settings.manage', 'Manage settings', 'Change settings, payments and fees, and SocialSell connections. Only the Admin role has this'),
] as const satisfies readonly PermissionDef[];
export type Permission =
  | 'dashboard.view' | `customers.${'view' | 'view_all' | 'create' | 'edit' | 'delete' | 'internal_notes'}`
  | `leads.${'view' | 'view_all' | 'create' | 'edit' | 'assign' | 'convert'}`
  | `tickets.${'view' | 'view_all' | 'create' | 'edit' | 'assign' | 'change_priority' | 'change_status' | 'reply' | 'internal_notes' | 'propose'}`
  | `services.${'view' | 'create' | 'manage'}` | 'reports.view' | `users.${'view' | 'create' | 'manage'}`
  | 'roles.manage' | 'audit.view' | 'settings.manage';
export const ALL_PERMISSIONS = PERMISSIONS.map((x) => x.key) as Permission[];
/** Held by the built-in Admin role alone: they reach keys, connections and payment set-up. No custom role can be given them. */
export const ADMIN_ONLY_PERMISSIONS: readonly Permission[] = ['settings.manage'];
export const isPermission = (k: string): k is Permission => (ALL_PERMISSIONS as string[]).includes(k);

/** Permissions that are meaningless without another one; granting one always grants what it needs. */
export const PERMISSION_REQUIRES: Partial<Record<Permission, Permission>> = {
  'customers.view_all': 'customers.view', 'customers.create': 'customers.view', 'customers.edit': 'customers.view',
  'customers.delete': 'customers.view', 'customers.internal_notes': 'customers.view',
  'leads.view_all': 'leads.view', 'leads.create': 'leads.view', 'leads.edit': 'leads.view', 'leads.assign': 'leads.view', 'leads.convert': 'leads.view',
  'tickets.view_all': 'tickets.view', 'tickets.create': 'tickets.view', 'tickets.edit': 'tickets.view', 'tickets.assign': 'tickets.view',
  'tickets.change_priority': 'tickets.view', 'tickets.change_status': 'tickets.view', 'tickets.reply': 'tickets.view', 'tickets.internal_notes': 'tickets.view', 'tickets.propose': 'tickets.view',
  'services.create': 'services.view', 'services.manage': 'services.view',
  'users.create': 'users.view', 'users.manage': 'users.view',
};

/**
 * Whether someone can meet tickets that are not assigned to them: every ticket, ones they raised, or those of customers
 * they manage. Everyone else only ever has their own, so "Unassigned" and the assignee filter mean nothing to them.
 */
export const seesTeamTickets = (can: (p: Permission) => boolean) => can('tickets.view_all') || can('tickets.create') || can('customers.view');

/**
 * What tickets.propose allows on the person's own proposal: sending it, or taking it back or cancelling it before the
 * customer decides. Recording a decision, and everything after one, is for those who manage proposals.
 */
export const nextTechnicalStatuses = (from: ProposalStatus): ProposalStatus[] =>
  from === 'DRAFT' || from === 'SENT' ? PROPOSAL_NEXT[from].filter((s) => s !== 'ACCEPTED' && s !== 'REJECTED') : [];

/** Ticket statuses about a proposal. Only people who can see proposals set them by hand. */
export const PROPOSAL_TICKET_STATUSES: readonly TicketStatus[] = ['PROPOSAL_SENT', 'AWAITING_APPROVAL'];

export const DEFAULT_MANAGER_PERMISSIONS: Permission[] = [
  'dashboard.view', 'customers.view', 'customers.internal_notes', 'tickets.view', 'tickets.create', 'tickets.edit',
  'tickets.change_priority', 'tickets.change_status', 'tickets.reply', 'tickets.internal_notes',
  'services.view', 'services.create', 'reports.view',
];

/**
 * What a custom role is for. It picks the person's dashboard and caps the permissions the role may hold, so a
 * Developer role can never be given administration, payments or leads, and a Sales role only ever works leads.
 * The Admin role ignores it: Admin always has every permission and the full dashboard.
 */
export const ROLE_TYPES = ['GENERAL', 'DEVELOPER', 'SALES'] as const;
export type RoleType = (typeof ROLE_TYPES)[number];
export const ROLE_TYPE_LABEL: Record<RoleType, string> = { GENERAL: 'General', DEVELOPER: 'Developer', SALES: 'Sales' };
export const ROLE_TYPE_HELP: Record<RoleType, string> = {
  GENERAL: 'Any permissions except managing settings, with the standard dashboard.',
  DEVELOPER: 'Technical tickets: the Developer dashboard, tickets, linked customers, reports and, if chosen, technical proposals for their own tickets. Never users, roles, settings, payments or leads.',
  SALES: 'Leads and sales only: the Sales dashboard, leads and, if chosen, viewing the customers linked to them, with their follow-ups and where their requests and proposals stand. Never opening tickets, changing customers, users, roles, settings or payments.',
};
export function allowedForRoleType(type: RoleType, p: Permission): boolean {
  if (ADMIN_ONLY_PERMISSIONS.includes(p)) return false;
  if (type === 'SALES') return p === 'dashboard.view' || p.startsWith('leads.') || p === 'customers.view';
  if (type === 'DEVELOPER') return p === 'dashboard.view' || p.startsWith('tickets.') || p === 'customers.view' || p === 'reports.view';
  return true;
}

export const NOTIFICATION_TYPES = [
  'TICKET_NEW', 'TICKET_URGENT', 'TICKET_ASSIGNED', 'TICKET_REASSIGNED', 'CUSTOMER_REPLIED', 'MANAGER_REPLIED',
  'PRIORITY_CHANGED', 'STATUS_CHANGED', 'PROPOSAL_SENT', 'PROPOSAL_ACCEPTED', 'PROPOSAL_REJECTED', 'TICKET_COMPLETED',
  /** One notice per person for a whole bulk assignment, instead of one per ticket. */
  'TICKETS_BULK_ASSIGNED',
  /** A Razorpay payment for a proposal was confirmed. */
  'PAYMENT_RECEIVED',
  /** A lead was given to someone, and a lead's follow-up date has arrived. */
  'LEAD_ASSIGNED', 'LEAD_FOLLOW_UP_DUE',
  /** One notice per person for a bulk assignment of leads, instead of one per lead. */
  'LEADS_BULK_ASSIGNED',
  /** An onboarding, renewal or satisfaction follow-up with a customer is due. */
  'CUSTOMER_FOLLOW_UP_DUE',
  /** A ticket's deadline is close, or has passed (ticket deadlines; staff only). */
  'TICKET_DUE_SOON', 'TICKET_OVERDUE',
  /** An employee asked for leave (to Admins), and an Admin approved or rejected it (to the employee). */
  'LEAVE_REQUESTED', 'LEAVE_DECIDED', 'CHECKOUT_REQUESTED', 'CHECKOUT_DECIDED',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const API_SCOPES = ['customers:read', 'customers:write', 'tickets:read', 'tickets:write', 'proposals:read', 'proposals:write', 'events:read'] as const;
export type ApiScope = (typeof API_SCOPES)[number];

export const OUTBOUND_EVENTS = ['ticket.created', 'ticket.assigned', 'ticket.status_changed', 'ticket.priority_changed', 'ticket.reply_added', 'proposal.sent', 'proposal.status_changed'] as const;
export type OutboundEventType = (typeof OUTBOUND_EVENTS)[number];

/** The module SocialSell gives its "Request an update" requests, which arrive as tickets. */
export const REQUEST_MODULE = 'Update requests';

export const UPLOAD = { maxFiles: 5, maxBytes: 10 * 1024 * 1024, extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'pdf', 'txt', 'csv', 'log', 'doc', 'docx', 'xls', 'xlsx', 'pptx', 'zip'] } as const;

/** Currencies in use today (ISO 4217). */
export const CURRENCIES: readonly string[] = (
  'AED AFN ALL AMD AOA ARS AUD AWG AZN BAM BBD BDT BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUP CVE CZK '
  + 'DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY '
  + 'KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD '
  + 'OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL '
  + 'THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VES VND VUV WST XAF XCD XCG XOF XPF YER ZAR ZMW ZWG').split(' ');
export const isCurrency = (code: string) => CURRENCIES.includes(code);

export interface AppSettings { companyName: string; currency: string; plans: string[]; modules: string[]; sla: SlaSettings }

/**
 * Ticket deadlines (SLA), for staff only: never sent to customers or SocialSell. A ticket's deadline is worked out,
 * not stored: its clock starts when it was created, or when tracking started for tickets older than that, or when it
 * was last reopened, whichever is latest; the deadline is that plus the target for its current priority.
 */
export interface SlaSettings {
  /** Hours to resolve a ticket, by priority. */
  targets: Record<Priority, number>;
  /** A ticket is "due soon" this many hours before its deadline. */
  dueSoonHours: number;
  /** When deadline tracking started (ISO). Older tickets count from here, so they are not overdue on day one. */
  startedAt: string;
}
export const DEFAULT_SLA_TARGETS: Record<Priority, number> = { URGENT: 24, HIGH: 48, NORMAL: 120, LOW: 240 };
export const SLA_LIMITS = { maxTargetHours: 8760, maxDueSoonHours: 168 } as const;
/** Waiting on the customer: shown as on hold, with no reminders. The clock still runs. */
export const SLA_ON_HOLD_STATUSES: readonly TicketStatus[] = ['WAITING_FOR_CUSTOMER', 'PROPOSAL_SENT', 'AWAITING_APPROVAL', 'FIXED'];
export const SLA_STATES = ['on_track', 'due_soon', 'overdue', 'on_hold', 'met', 'missed'] as const;
export type SlaState = (typeof SLA_STATES)[number];
export const SLA_STATE_LABEL: Record<SlaState, string> = { on_track: 'On track', due_soon: 'Due soon', overdue: 'Overdue', on_hold: 'On hold', met: 'Met', missed: 'Missed' };
/** A ticket's deadline; null for tickets deleted in SocialSell or finished without being resolved after tracking started. */
export interface TicketSla { dueAt: string; state: SlaState; targetHours: number }

export const DEFAULT_SETTINGS: AppSettings = {
  companyName: 'SocialSell',
  currency: 'INR',
  plans: ['Starter', 'Growth', 'Business', 'Enterprise'],
  modules: ['Account & billing', 'Inbox', 'Catalogue', 'Orders', 'Automation', 'Social channels', 'Reports', 'Other'],
  sla: { targets: DEFAULT_SLA_TARGETS, dueSoonHours: 4, startedAt: '' },
};

// ---------- Attendance and leave (Sales Executives and Developers) ----------
/** The role types attendance, leave and early checkout are for. Admin manages them; other roles have none. */
export const ATTENDANCE_ROLE_TYPES = ['SALES', 'DEVELOPER'] as const;
export type AttendanceRoleType = (typeof ATTENDANCE_ROLE_TYPES)[number];
export const ATTENDANCE_ROLE_LABEL: Record<AttendanceRoleType, string> = { SALES: 'Sales Executives', DEVELOPER: 'Developers' };
export const isAttendanceRole = (t: RoleType): t is AttendanceRoleType => (ATTENDANCE_ROLE_TYPES as readonly RoleType[]).includes(t);
/**
 * A day's attendance: not started; working (punched in, not out); completed; incomplete (an earlier day never
 * punched out); on leave (no punch, approved leave covers the day).
 */
export const ATTENDANCE_STATES = ['not_started', 'working', 'completed', 'incomplete', 'on_leave'] as const;
export type AttendanceState = (typeof ATTENDANCE_STATES)[number];
export const ATTENDANCE_STATE_LABEL: Record<AttendanceState, string> = { not_started: 'Not Started', working: 'Working', completed: 'Completed', incomplete: 'No punch-out', on_leave: 'On leave' };
export const LEAVE_TYPES = ['CASUAL', 'SICK', 'EARNED', 'UNPAID', 'OTHER'] as const;
export type LeaveType = (typeof LEAVE_TYPES)[number];
export const LEAVE_TYPE_LABEL: Record<LeaveType, string> = { CASUAL: 'Casual leave', SICK: 'Sick leave', EARNED: 'Earned leave', UNPAID: 'Unpaid leave', OTHER: 'Other' };
export const LEAVE_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;
export type LeaveStatus = (typeof LEAVE_STATUSES)[number];
export const LEAVE_STATUS_LABEL: Record<LeaveStatus, string> = { PENDING: 'Pending', APPROVED: 'Approved', REJECTED: 'Rejected' };
/** Why a punch has no location. */
export const LOCATION_ERRORS = ['denied', 'unavailable', 'timeout', 'unsupported'] as const;
export type LocationError = (typeof LOCATION_ERRORS)[number];
export const LOCATION_ERROR_LABEL: Record<LocationError, string> = { denied: 'Location permission denied', unavailable: 'Location unavailable', timeout: 'Location timed out', unsupported: 'Device has no location' };
/** How a punch-in compares with the time rule in force that day. */
export const ATTENDANCE_TIMINGS = ['ON_TIME', 'LATE', 'HALF_DAY'] as const;
export type AttendanceTiming = (typeof ATTENDANCE_TIMINGS)[number];
export const ATTENDANCE_TIMING_LABEL: Record<AttendanceTiming, string> = { ON_TIME: 'Present / On Time', LATE: 'Late Coming', HALF_DAY: 'Half Day' };
/** The punch-in times used on days no rule set by Admin covers ("HH:MM", 24-hour). */
export const STANDARD_PUNCH_TIMES = { onTimeUntil: '09:05', lateUntil: '09:30' } as const;
/** The working hours used until Admin saves their own. Punching out before the end needs an approved request. */
export const STANDARD_WORKING_HOURS = { start: '09:00', end: '18:00' } as const;
export const ATTENDANCE_LIMITS = {
  /** A captured photo, as JPEG. */
  photoMaxBytes: 2 * 1024 * 1024,
  /** The camera must be opened (a capture token issued) at most this long before the punch. */
  captureSeconds: 180,
  /** A location reading may be at most this old when the punch arrives. */
  locationMaxAgeSeconds: 300,
  /** A punch-in still open after this long can no longer be punched out; the day shows as having no punch-out. */
  maxShiftHours: 20,
  leaveMaxDays: 60,
  /** Leave may start up to this many days back (sick leave told afterwards) and end up to a year ahead. */
  leavePastDays: 30,
  leaveFutureDays: 365,
  reasonMax: 1000,
  commentMax: 500,
  /** The office area Admin sets: punches are accepted only within this many metres of the office, once it is set. */
  officeRadiusMin: 50,
  officeRadiusMax: 5000,
  /** A reading less precise than this (metres) cannot show whether the person is at the office, so it is refused. */
  locationMaxAccuracy: 100,
} as const;
