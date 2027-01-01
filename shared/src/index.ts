// Single source of truth shared by the API and the web app.

// ---------- Contact details ----------
/** A phone number as it is saved: exactly ten digits and nothing else. */
export const PHONE_PATTERN = /^[0-9]{10}$/;
export const PHONE_ERROR = 'Enter a valid phone number: exactly 10 digits, numbers only (+91 is optional)';
/** A number without its spaces (and the invisible marks contact apps copy along) and India's +91 or 91, when that leaves ten digits. Anything else is left as it is, to be refused. */
export const normalizePhone = (v: string) => /^(?:\+?91)?([0-9]{10})$/.exec(v.replace(/[\s\u200B-\u200F\u202A-\u202E\u2060-\u2069]/g, ''))?.[1] ?? v.trim();
export const EMAIL_PATTERN = /^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;
export const EMAIL_ERROR = 'Enter a valid email address';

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
export const LEAD_STAGES = ['NEW', 'CONTACTED', 'INTERESTED', 'FOLLOW_UP', 'WON', 'LOST'] as const;
export type LeadStage = (typeof LEAD_STAGES)[number];
export const LEAD_STAGE_LABEL: Record<LeadStage, string> = {
  NEW: 'New', CONTACTED: 'Contacted', INTERESTED: 'Interested', FOLLOW_UP: 'Follow-up', WON: 'Converted', LOST: 'Lost',
};
/** Stages that Follow-up took the place of. Leads that have one keep it in the database and count as Follow-up everywhere. */
export const OLD_FOLLOW_UP_STAGES = ['MEETING', 'NEGOTIATION', 'PROPOSAL_SENT'] as const;
export type StoredLeadStage = LeadStage | (typeof OLD_FOLLOW_UP_STAGES)[number];
const oldStages: readonly string[] = OLD_FOLLOW_UP_STAGES;
/** The stage a lead is at, from the one in the database. */
export const leadStage = (s: StoredLeadStage) => (oldStages.includes(s) ? 'FOLLOW_UP' : s) as LeadStage;
/** What to look for in the database to find the leads at these stages. */
export const storedLeadStages = (stages: readonly LeadStage[]): StoredLeadStage[] => stages.flatMap((s): StoredLeadStage[] => (s === 'FOLLOW_UP' ? [s, ...OLD_FOLLOW_UP_STAGES] : [s]));
/** Stages a lead can be moved to by hand. WON is reached only by converting the lead into a customer. */
export const OPEN_LEAD_STAGES = ['NEW', 'CONTACTED', 'INTERESTED', 'FOLLOW_UP'] as const satisfies readonly LeadStage[];
export const LEAD_SOURCES = ['WEBSITE', 'REFERRAL', 'SOCIAL_MEDIA', 'SOCIALSELL', 'COLD_CALL', 'EMAIL_CAMPAIGN', 'EVENT', 'ADVERTISEMENT', 'PARTNER', 'OTHER'] as const;
export type LeadSource = (typeof LEAD_SOURCES)[number];
export const LEAD_SOURCE_LABEL: Record<LeadSource, string> = {
  WEBSITE: 'Website', REFERRAL: 'Referral', SOCIAL_MEDIA: 'Social media', SOCIALSELL: 'SocialSell', COLD_CALL: 'Cold call', EMAIL_CAMPAIGN: 'Email campaign',
  EVENT: 'Event', ADVERTISEMENT: 'Advertisement', PARTNER: 'Partner', OTHER: 'Other',
};
/** New business, or a further sale to a customer the team already has. */
/** What a file of leads may hold (the size limit is UPLOAD's). */
export const LEAD_IMPORT = { extensions: ['xlsx', 'xls', 'csv'], maxRows: 1000, maxColumns: 50 } as const;
export const LEAD_IMPORT_FIELDS = ['name', 'phone', 'email', 'place', 'company', 'source', 'service', 'executive'] as const;
export type LeadImportField = (typeof LEAD_IMPORT_FIELDS)[number];
export const LEAD_IMPORT_LABEL: Record<LeadImportField, string> = { name: 'Name', phone: 'Phone', email: 'Email', place: 'Place', company: 'Company', source: 'Lead Source', service: 'Service', executive: 'Sales Executive' };
export type LeadImportStatus = 'ready' | 'invalid' | 'duplicate' | 'excluded';
export const LEAD_KINDS = ['NEW_BUSINESS', 'ADDITIONAL_SERVICE', 'CUSTOM_DEVELOPMENT'] as const;
export type LeadKind = (typeof LEAD_KINDS)[number];
export const LEAD_KIND_LABEL: Record<LeadKind, string> = { NEW_BUSINESS: 'New business', ADDITIONAL_SERVICE: 'Additional service', CUSTOM_DEVELOPMENT: 'Custom development' };
/** Offered when marking a lead lost, so reports can group them. Anything else can be typed. */
export const LOST_REASONS = ['Chose a competitor', 'No budget', 'Price too high', 'No response', 'Not the right fit', 'Bad timing'] as const;
/** What a sales person plans for a customer after the sale. */
export const FOLLOW_UP_KINDS = ['ONBOARDING', 'RENEWAL', 'SATISFACTION', 'GENERAL'] as const;
export type FollowUpKind = (typeof FOLLOW_UP_KINDS)[number];
export const FOLLOW_UP_KIND_LABEL: Record<FollowUpKind, string> = { ONBOARDING: 'Onboarding', RENEWAL: 'Renewal', SATISFACTION: 'Satisfaction check', GENERAL: 'General follow-up' };

/** Contacts with a lead in its history. Calls are recorded with how they went; the others were typed in by hand, which is no longer offered, and stay. */
export const LEAD_INTERACTIONS = ['CALL', 'EMAIL', 'MEETING', 'MESSAGE', 'NOTE'] as const;
export type LeadInteraction = (typeof LEAD_INTERACTIONS)[number];
/** How a call to a lead went. Part of the call in the lead's history, and separate from the lead's stage. */
export const CALL_OUTCOMES = ['CONNECTED', 'NOT_ANSWERED', 'BUSY', 'CALL_LATER'] as const;
export type CallOutcome = (typeof CALL_OUTCOMES)[number];
export const CALL_OUTCOME_LABEL: Record<CallOutcome, string> = { CONNECTED: 'Connected', NOT_ANSWERED: 'Not Answered', BUSY: 'Busy', CALL_LATER: 'Call Later' };

export const ADMIN_ROLE_KEY = 'ADMIN';
export const MANAGER_ROLE_KEY = 'MANAGER';

// Permissions are declared in permissions.ts, one entry each.
import type { Permission } from './permissions.ts';
export * from './permissions.ts';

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
  GENERAL: 'Any permissions except the ones only Admin has, with the standard dashboard.',
  DEVELOPER: 'Technical tickets: the Developer dashboard, tickets, linked customers, reports and, if chosen, technical proposals for their own tickets. Never users, roles, settings, payments or leads. Can also be allowed groups and bulk messages.',
  SALES: 'Leads and sales only: the Sales dashboard, leads and, if chosen, viewing the customers linked to them, with their follow-ups and where their requests and proposals stand. Never opening tickets, changing customers, users, roles, settings or payments. Can also be allowed groups and bulk messages.',
};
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
  /** Something between CareBridge, SocialSell and the payment provider failed and needs an Admin. */
  'INTEGRATION_FAILED',
  /** The provider reported another amount than the order's, so the payment was not recorded (to Admins). */
  'PAYMENT_MISMATCH',
  /** A colleague's internal message. One unread notice per conversation, however many messages arrive. */
  'MESSAGE_RECEIVED',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const API_SCOPES = ['customers:read', 'customers:write', 'tickets:read', 'tickets:write', 'proposals:read', 'proposals:write', 'events:read'] as const;
export type ApiScope = (typeof API_SCOPES)[number];

export const OUTBOUND_EVENTS = ['ticket.created', 'ticket.assigned', 'ticket.status_changed', 'ticket.priority_changed', 'ticket.reply_added', 'proposal.sent', 'proposal.status_changed'] as const;
export type OutboundEventType = (typeof OUTBOUND_EVENTS)[number];

/** The module SocialSell gives its "Request an update" requests, which arrive as tickets. */
export const REQUEST_MODULE = 'Update requests';

/** What a ticket is. SocialSell sends service requests and update requests with the same module, so it is worked out (server services/request-type.ts). */
export const REQUEST_TYPES = ['TECHNICAL_SUPPORT', 'SERVICE_REQUEST', 'UPDATE_REQUEST'] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];
export const REQUEST_TYPE_LABEL: Record<RequestType, string> = { TECHNICAL_SUPPORT: 'Technical support', SERVICE_REQUEST: 'Service request', UPDATE_REQUEST: 'Update request' };

/** Who a bulk message goes to. */
export const MESSAGE_AUDIENCES = ['EVERYONE', 'DEVELOPERS', 'SALES', 'SELECTED'] as const;
export type MessageAudience = (typeof MESSAGE_AUDIENCES)[number];
export const MESSAGE_AUDIENCE_LABEL: Record<MessageAudience, string> = { EVERYONE: 'Everyone', DEVELOPERS: 'All Developers', SALES: 'All Sales Executives', SELECTED: 'Selected people' };
export const MESSAGE_MAX = 5000;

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
 * punched out); on leave (no punch, approved leave covers the whole day); weekly holiday (a Sunday without a punch,
 * also within approved leave).
 */
export const ATTENDANCE_STATES = ['not_started', 'working', 'completed', 'incomplete', 'on_leave', 'weekly_holiday'] as const;
export type AttendanceState = (typeof ATTENDANCE_STATES)[number];
export const ATTENDANCE_STATE_LABEL: Record<AttendanceState, string> = { not_started: 'Not Started', working: 'Working', completed: 'Completed', incomplete: 'No punch-out', on_leave: 'On leave', weekly_holiday: 'Weekly holiday' };
export const LEAVE_TYPES = ['CASUAL', 'SICK', 'EARNED', 'UNPAID', 'OTHER'] as const;
export type LeaveType = (typeof LEAVE_TYPES)[number];
export const LEAVE_TYPE_LABEL: Record<LeaveType, string> = { CASUAL: 'Casual leave', SICK: 'Sick leave', EARNED: 'Earned leave', UNPAID: 'Unpaid leave', OTHER: 'Other' };
/** Half a day off: which half. The other half is a normal working one. */
export const LEAVE_HALVES = ['FIRST', 'SECOND'] as const;
export type LeaveHalf = (typeof LEAVE_HALVES)[number];
export const LEAVE_HALF_LABEL: Record<LeaveHalf, string> = { FIRST: 'First half', SECOND: 'Second half' };
/** "3 days", or "Half day, first half". */
export const leaveLength = (l: { days: number; half: LeaveHalf | null }) => (l.half ? `Half day, ${LEAVE_HALF_LABEL[l.half].toLowerCase()}` : `${l.days} ${l.days === 1 ? 'day' : 'days'}`);
/** The working week is Monday to Saturday, so a Sunday is never a day of leave. Days are "YYYY-MM-DD". */
export const SUNDAY_HOLIDAY = 'Sunday is a weekly holiday. Leave is not required for this day.';
const dayNumber = (day: string) => Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000);
export const isSunday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay() === 0;
/** The days from `from` to `to`, both included: all of them, the Sundays, and the days of leave left without those. */
export function leaveDays(from: string, to: string) {
  const a = dayNumber(from), b = dayNumber(to), sundaysUpTo = (n: number) => Math.floor((n + 4) / 7); // day 0 was a Thursday
  const total = b - a + 1, sundays = sundaysUpTo(b) - sundaysUpTo(a - 1);
  return { total, sundays, leave: total - sundays };
}
export const LEAVE_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN', 'CANCELLED'] as const;
export type LeaveStatus = (typeof LEAVE_STATUSES)[number];
export const LEAVE_STATUS_LABEL: Record<LeaveStatus, string> = { PENDING: 'Pending', APPROVED: 'Approved', REJECTED: 'Rejected', WITHDRAWN: 'Withdrawn', CANCELLED: 'Cancelled' };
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
/**
 * The working hours, and the company's time zone, used until Admin saves their own. Punching out before the end needs an
 * approved request. The time zone decides which day it is and what the clock says for everyone's attendance and leave.
 */
export const STANDARD_WORKING_HOURS = { start: '09:00', end: '18:00', timeZone: 'Asia/Kolkata' } as const;
/** "YYYY-MM-DD" of an instant, in a time zone. */
export const dayIn = (d: Date, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
/** "HH:MM", 24-hour, of an instant, in a time zone. */
export const clockIn = (d: Date, tz: string) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
/** The moment a clock in `tz` shows this day and time. Twice, for a clock change between the first guess and the answer. */
export function instantAt(day: string, time: string, tz: string) {
  const want = Date.parse(`${day}T${time}:00Z`);
  let t = want;
  for (let i = 0; i < 2; i++) t += want - Date.parse(`${dayIn(new Date(t), tz)}T${clockIn(new Date(t), tz)}:00Z`);
  return new Date(t);
}
export const PAST_LEAVE = 'You cannot apply for leave on past dates.';
/** Which of the dates asks for leave before today, if either. A request being changed (`was`) may keep the days it already has. */
export function pastLeave(today: string, next: { startDate: string; endDate: string }, was?: { startDate: string; endDate: string }): 'startDate' | 'endDate' | null {
  if (!was || next.startDate < was.startDate || next.startDate > was.endDate) return next.startDate < today ? 'startDate' : null;
  const dayAfter = new Date(Date.parse(was.endDate) + 86_400_000).toISOString().slice(0, 10);
  return next.endDate > was.endDate && dayAfter < today ? 'endDate' : null;
}
/** Why an employee's screen could not confirm that they are at the office (reported to the server's log). */
export const LOCATION_PROBLEMS = [...LOCATION_ERRORS, 'inaccurate', 'outside'] as const;
export type LocationProblem = (typeof LOCATION_PROBLEMS)[number];
export const ATTENDANCE_LIMITS = {
  /** A captured photo, as JPEG. */
  photoMaxBytes: 2 * 1024 * 1024,
  /** The camera must be opened (a capture token issued) at most this long before the punch. */
  captureSeconds: 180,
  /** A location reading may be at most this old when the punch arrives. */
  locationMaxAgeSeconds: 300,
  /** A punch-in still open after this long can no longer be punched out; the day shows as having no punch-out. */
  maxShiftHours: 20,
  /** Calendar days one request may span, Sundays included. */
  leaveMaxDays: 60,
  /** Leave starts today at the earliest (pastLeave) and ends at most a year ahead. */
  leaveFutureDays: 365,
  reasonMax: 1000,
  commentMax: 500,
  /** The office area Admin sets: punches are accepted only within this many metres of the office, once it is set. */
  officeRadiusMin: 50,
  officeRadiusMax: 5000,
  /**
   * How precise a reading must be, in metres (apart from the radius): Admin's setting, within these limits, and what
   * applies until Admin sets one. A reading less precise than locationMaxAccuracy is accepted only if Admin allows it
   * and the person is inside the radius even if the reading is wrong by that much (requiredAccuracy).
   */
  accuracyMin: 50,
  accuracyMax: 300,
  locationMaxAccuracy: 100,
  /** A punch keeps reading the location for at most this long, to get a more precise one. */
  locateSeconds: 25,
  /** On a computer, which has no GPS and settles slowly, it goes on until here while no reading was good enough. */
  locateSecondsComputer: 60,
} as const;
