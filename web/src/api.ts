import { keepPreviousData, QueryClient, useMutation, useQuery } from '@tanstack/react-query';
import type { AttendanceState, AttendanceTiming, LeaveHalf, LeaveStatus, LeaveType, LocationError, AppSettings, CustomerStatus, Permission, Priority, ProposalStatus, RequestType, TicketCategory, TicketStatus, FollowUpKind, LeadKind, LeadSource, LeadStage, PermissionDef, RoleType, TicketSla, MessageAudience } from '@sscc/shared';
import { toast } from './ui.tsx';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public fields: Record<string, string> = {}) { super(message); }
}

export const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 10_000, retry: (n, e) => n < 2 && !(e instanceof ApiError && e.status < 500) } },
});

/** The server's answer to a request it accepted; otherwise throws what it said. */
async function ask(method: string, url: string, body?: unknown): Promise<Response> {
  const form = body instanceof FormData;
  let res: Response;
  try {
    res = await fetch(`/api${url}`, {
      method, credentials: 'same-origin',
      headers: { 'x-sscc-request': '1', ...(body !== undefined && !form && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
    });
  } catch { throw new ApiError(0, 'OFFLINE', 'Cannot reach the server. Check your connection and try again.'); }
  if (!res.ok) {
    const e = (await res.json().catch(() => null))?.error ?? {};
    // The session ended, or an administrator reset the password: let the app shell react.
    if ((res.status === 401 && e.code === 'UNAUTHENTICATED' && url !== '/auth/me') || e.code === 'PASSWORD_CHANGE_REQUIRED') void queryClient.invalidateQueries({ queryKey: ['/auth/me'] });
    throw new ApiError(res.status, e.code ?? 'ERROR', e.message ?? 'The server is not responding. Try again in a moment.', typeof e.details === 'object' && e.details ? e.details : {});
  }
  return res;
}
const send = async <T>(method: string, url: string, body?: unknown) => (await (await ask(method, url, body)).json().catch(() => null)) as T;

/** Saves a file the server makes, such as a report. Unlike a plain link, it can say why the server refused. */
export async function download(url: string) {
  const res = await ask('GET', url);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(await res.blob());
  a.download = /filename="?([^";]+)/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'report.csv';
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}
export const api = {
  get: <T>(url: string) => send<T>('GET', url),
  post: <T = unknown>(url: string, body: unknown = {}) => send<T>('POST', url, body),
  put: <T = unknown>(url: string, body: unknown = {}) => send<T>('PUT', url, body),
  patch: <T = unknown>(url: string, body: unknown = {}) => send<T>('PATCH', url, body),
  del: <T = unknown>(url: string, body?: unknown) => send<T>('DELETE', url, body),
};

/** Builds "/path?a=1" from parameters, leaving out empty ones. */
export const withQuery = (path: string, params: Record<string, string | number | undefined | null>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `${path}?${s}` : path;
};

/** Loads a URL. `null` waits. Lists keep showing the previous page while the next one loads. */
export const useGet = <T>(url: string | null, o: { poll?: number; keep?: boolean } = {}) =>
  useQuery<T>({ queryKey: [url], queryFn: () => api.get<T>(url!), enabled: url !== null, refetchInterval: o.poll, placeholderData: o.keep ? keepPreviousData : undefined });

/** A change on the server: refreshes what is on screen, and shows a toast for the outcome. */
export function useAction<A = void, R = unknown>(fn: (a: A) => Promise<R>, o: { done?: string; onDone?: (r: R, a: A) => void; quiet?: boolean } = {}) {
  return useMutation<R, ApiError, A>({
    mutationFn: fn,
    onSuccess: (r, a) => {
      if (o.done) toast.success(o.done);
      o.onDone?.(r, a);
      void queryClient.invalidateQueries();
    },
    onError: (e) => { if (!o.quiet) toast.error(e.message); },
  });
}

// ---------- Shapes returned by the API ----------
export interface Page<T> { items: T[]; total: number; page: number; pageSize: number }
export interface Person { id: string; name: string }
export interface Me { id: string; name: string; email: string; role: string; /** Picks the dashboard: GENERAL for Admin and Manager. */ roleType: RoleType; /** Admins may bulk-assign any ticket, Developers only their own; the server checks this too. */ isAdmin: boolean; mustChangePassword: boolean; permissions: Permission[]; settings: AppSettings }
/** uploadedBy is null for a file from the customer (sent by SocialSell, or on a message from them). */
export interface FileInfo { id: string; fileName: string; mimeType: string; size: number; createdAt?: string; uploadedBy?: Person | null }
export interface ActivityItem { id: string; type: string; summary: string; isInternal: boolean; actorType: 'USER' | 'CUSTOMER' | 'SYSTEM'; actorName: string; createdAt: string; ticket?: { number: string } | null; customer?: Person & { visible: boolean } }

export interface Installation { id: string; name: string; company: { name: string } }
export const installationName = (i: Installation) => `${i.company.name} · ${i.name}`;

export interface TicketRow {
  id: string; number: string; subject: string; category: TicketCategory; requestType: RequestType; priority: Priority; status: TicketStatus; module: string; source: string; createdAt: string; lastActivityAt: string;
  /** Set when the ticket was deleted in SocialSell: it is read-only and out of the usual lists. */
  deletedAt: string | null;
  customer: { id: string; name: string; company: string }; assignee: Person | null; _count: { replies: number; attachments: number };
  /** The SocialSell it was raised in; null for a ticket made here. */
  installation: Installation | null;
  resolvedAt: string | null;
  /** The ticket's deadline; staff only. */
  sla: TicketSla | null;
}
/** Where a staff reply got to; NOT_SENT: only saved here, nothing could receive it. */
export type ReplyDelivery = 'QUEUED' | 'DELIVERED' | 'FAILED' | 'NOT_SENT';
export interface Reply { id: string; authorType: 'USER' | 'CUSTOMER'; authorName: string; /** The team member who recorded a customer's message; null when the customer sent it, and for staff replies. */ recordedBy: { id: string | null; name: string } | null; /** Written by SocialSell's own support team, there. */ fromSocialSell: boolean; body: string; createdAt: string; attachments: FileInfo[]; /** Null for the customer's own message, and for one written in SocialSell. */ delivery: ReplyDelivery | null }
export interface Note { id: string; author: Person; body: string; createdAt: string; attachments: FileInfo[] }
export interface ProposalBrief { id: string; number: string; title: string; status: ProposalStatus; estimatedPrice: string | null; currency: string; estimatedDays?: number | null; createdAt: string }
export interface Ticket extends Omit<TicketRow, 'customer' | '_count'> {
  description: string; resolution: string; externalRef: string | null; sourceTicketId: string | null; firstResponseAt: string | null; resolvedAt: string | null; closedAt: string | null; reopenCount: number; createdBy: Person | null;
  customer: { id: string; name: string; company: string; email: string; phone: string; plan: string; status: CustomerStatus; socialSellAccountId: string | null; accountManager: Person | null; /** Whether the person can open the customer's page. */ visible: boolean };
  replies: Reply[]; notes: Note[] | null; attachments: FileInfo[]; proposals: ProposalBrief[] | null; activity: ActivityItem[];
  /** What the customer asked for in SocialSell: a catalogue service, or their own under "Other / Custom Service". */
  service: { id: string; name: string; isActive: boolean } | null; customServiceName: string; customServiceDescription: string;
  /** An indicative cost estimate from before proposals became the only quotation. Read-only. */
  estimateAmount: string | null; estimateCurrency: string | null; estimateNote: string; estimateUpdatedAt: string | null; estimateUpdatedBy: string | null;
  /** Fees for the customer to pay in SocialSell; feesAllowed is false for tickets not raised there. */
  fees: TicketFee[]; feesAllowed: boolean; paymentsEnabled: boolean;
  /** The chosen service's fixed price, while it is not charged on this ticket. */
  fixedPriceOffer: { name: string; amount: string; currency: string } | null;
  /** Everything approved, paid and still to pay, as the server works it out. Null for those who may not see payments. */
  balance: Balance | null;
}
interface BalanceTotal { currency: string; charged: string; paid: string; refunded: string; outstanding: string }
export interface Balance extends Omit<BalanceTotal, 'currency'> { currency: string | null; eligible: boolean; reason: { code: string; message: string } | null; payableNow: string; combined: boolean; charges: { state: string }[]; otherCurrencies: BalanceTotal[] }
/** GET /proposals/fees: what a ticket already charges, for the price of a proposal. */
export interface TicketCharge { id: string; number: string; kind: 'FIXED_PRICE' | 'ADDITIONAL'; name: string; description: string; amount: string; currency: string; serviceId: string | null; paid: boolean; includedIn: { id: string; number: string } | null }
/** A fixed fee admins set up, for staff to apply to tickets. */
export interface SupportFee { id: string; name: string; description: string; amount: string; currency: string; isActive: boolean; _count?: { ticketFees: number } }
/** A fee on a ticket: its own copy of the name and amount, whether the customer agreed to it, and its payments. */
export interface TicketFee { id: string; number: string; kind: 'FIXED_PRICE' | 'ADDITIONAL'; supportFeeId: string | null; approval: 'PENDING' | 'APPROVED' | 'DECLINED'; approvalBy: string | null; /** `charged`: that quotation charges it now. */ includedIn: { id: string; number: string; charged: boolean } | null; name: string; description: string; amount: string; currency: string; status: 'OPEN' | 'CANCELLED'; createdById: string | null; createdByName: string; cancelledAt: string | null; cancelledBy: string | null; createdAt: string; payments: PaymentInfo[] }
export interface CustomerRow { id: string; name: string; company: string; email: string; phone: string; socialSellAccountId: string | null; plan: string; status: CustomerStatus; purchaseDate: string | null; createdAt: string; accountManager: Person | null; _count: { tickets: number } }
export interface Customer extends Omit<CustomerRow, '_count'> {
  notes: string; source: string; lastSyncedAt: string | null; createdBy: { name: string } | null;
  tickets: Pick<Ticket, 'id' | 'number' | 'subject' | 'category' | 'priority' | 'status' | 'createdAt' | 'resolvedAt' | 'assignee'>[]; proposals: ProposalBrief[];
  /** The leads this customer came from, and further sales to them (those the person can open). */
  leads?: { id: string; number: string; businessName: string; stage: LeadStage; kind: LeadKind; interestedIn: string; expectedValue: string | null; currency: string; owner: Person | null }[];
  /** Onboarding, renewals and satisfaction checks. Null for those who do not work on sales. */
  followUps: CustomerFollowUp[] | null;
  /** For a Sales role only: where requests and proposals stand, without opening them. */
  progress: { requests: { number: string; subject: string; status: TicketStatus; createdAt: string; lastActivityAt: string }[]; proposals: { number: string; title: string; status: ProposalStatus; sentAt: string | null }[] } | null;
}
export interface CustomerFollowUp { id: string; kind: FollowUpKind; dueAt: string; note: string; completedAt: string | null; completedBy: string | null; outcome: string; createdBy: string; createdAt: string }
/** Amounts in different currencies are never added together. */
export interface Money { currency: string; amount: string }

// ---------- Leads ----------
export interface LeadRow {
  id: string; number: string; businessName: string; contactName: string; email: string; phone: string; businessType: string; source: LeadSource; stage: LeadStage;
  nextFollowUpAt: string | null; lastContactedAt: string | null; createdAt: string; updatedAt: string; convertedAt: string | null; owner: Person | null; /** The customer it was converted into (only its ID: the lead page says more, to those who may see it). */ customer: { id: string } | null;
  kind: LeadKind; interestedIn: string; /** An estimate of what the deal is worth; never counted as revenue. */ expectedValue: string | null; currency: string;
  /** The existing customer a further sale is for. */
  forCustomer: (Person & { visible?: boolean }) | null;
}
export interface LeadHistory { id: string; type: string; summary: string; body: string; actorName: string; createdAt: string }
export interface Lead extends LeadRow {
  place: string; requirements: string; lostReason: string; followUpNote: string; stageChangedAt: string; createdBy: { name: string } | null; convertedBy: { name: string } | null;
  /** The customer it became. Counts are null where the person has no access to them; a customer they cannot open has no name or details. */
  customer: ({ id: string; name: string | null; company: string; email: string; accountManager: { name: string } | null; visible: boolean; tickets: number | null; openTickets: number | null; proposals: number | null; payments: number | null }) | null;
  history: LeadHistory[];
}
type Match = { id: string; name: string; company: string; email: string; phone: string };
/** Customers a lead may already be. An email match the person cannot open is only reported as existing. */
export interface LeadMatches { email: (Match & { visible: true }) | { visible: false } | null; others: Match[] }
export interface Proposal extends ProposalBrief {
  /** Fees of the ticket that the price already contains. */
  includedFees: { id: string; number: string; name: string; amount: string; currency: string }[];
  description: string; internalNotes: string; estimatedDays: number | null; sentAt: string | null; decidedAt: string | null; deliveredAt: string | null; customerId: string; ticketId: string | null; serviceId: string | null; /** A service outside the catalogue. */ customServiceName: string;
  customer: { id: string; name: string; company: string }; ticket: { id: string; number: string; subject: string } | null; service: Person | null; createdBy: Person; editable: boolean; /** The statuses this person may move it to. */ next: ProposalStatus[]; activity: ActivityItem[];
  /** Deleted (archived): kept for the record, hidden from the customer. */
  deletedAt: string | null; deletedByName: string | null; deletable: boolean;
  /** Null for those who may not see payments. */
  payments: PaymentInfo[] | null; paymentsEnabled: boolean;
  /** Delivery through the customer's SocialSell installation, and their response. */
  socialSell: {
    connected: boolean; installation: { name: string; canReceive: boolean } | null;
    /** Delivered without a ticket before SocialSell supported that, so it may not be shown there: it can be sent again. */ notShown: boolean;
    /** Decided there, which is final: changing it makes a new version. */ decided: boolean;
    deliveries: { type: string; status: 'PENDING' | 'DELIVERED' | 'FAILED'; attempts: number; deliveredAt: string | null; lastError: string | null; createdAt: string }[];
    viewedAt: string | null; decision: { status: 'ACCEPTED' | 'REJECTED'; by: 'customer' | 'staff'; name: string; at: string } | null;
  };
}
export interface Service { id: string; name: string; category: string; description: string; basePrice: string | null; /** What basePrice is in; the default currency does not change it. */ currency: string; estimatedDays: number | null; isActive: boolean; /** Left out for someone who only makes technical proposals. */ _count?: { proposals: number; tickets: number } }
export interface Notice { id: string; type: string; title: string; body: string; readAt: string | null; createdAt: string; ticket: { number: string } | null; proposal: { id: string } | null; lead?: { number: string } | null; /** Null once the person is no longer in it. */ conversation?: { id: string } | null; customer: Person | null }

// ---------- Internal messages ----------
export type ConversationKind = 'DIRECT' | 'GROUP' | 'ANNOUNCEMENT';
/** Someone who can be written to. */
export interface Colleague { id: string; name: string; role: string; roleType: RoleType }
export interface Member { id: string; name: string; role: string; isActive: boolean }
export interface ConversationRow { id: string; kind: ConversationKind; title: string; person: { id: string; name: string; isActive: boolean } | null; unread: number; lastMessageAt: string; last: { sender: string; mine: boolean; body: string; files: number; deleted: boolean } | null }
export interface Conversation {
  id: string; kind: ConversationKind; title: string; audience: MessageAudience | null; createdBy: Person; /** The other person of a direct conversation. */ person: Member | null;
  /** Null for people who received an announcement: only its sender sees who else did. */ members: Member[] | null;
  lastSeq: number; readSeq: number; canPost: boolean; canManage: boolean;
}
export interface ChatMessage { id: string; seq: number; body: string; createdAt: string; editedAt: string | null; /** Its text, files and what it answered are no longer given to anyone. */ deleted: boolean; sender: Person; mine: boolean; replyTo: { id: string; seq: number; sender: string; body: string; files: number; deleted: boolean } | null; files: FileInfo[]; /** Your own: how many of the people it went to have read it. */ read: { by: number; of: number } | null }
export interface FoundMessage { id: string; seq: number; createdAt: string; sender: string; mine: boolean; body: string; files: string[]; conversation: { id: string; kind: ConversationKind; title: string } }
export interface Role { id: string; key: string | null; name: string; description: string; isSystem: boolean; type: RoleType; permissions: Permission[]; /** Stored but without effect: from a removed feature, or Admin's alone. */ kept: string[]; updatedAt: string; assignable: boolean; _count: { users: number } }
/** Every permission the server has, new ones marked; and those it no longer has, which roles may still hold. */
export interface PermissionList { permissions: (PermissionDef & { isNew: boolean; addedAt: string | null })[]; retired: { key: string; module: string; label: string; retiredAt: string | null }[] }
export interface User { id: string; name: string; email: string; isActive: boolean; /** Groups and bulk messages, allowed by Admin for this person. Their role may allow it too. */ bulkMessaging: boolean; /** On the person's own page: whether you may change them (they have no more access than you). */ editable?: boolean; mustChangePassword: boolean; lastLoginAt: string | null; createdAt: string; role: { id: string; name: string; key: string | null; /** Whether the role allows groups and bulk messages. */ bulkMessaging: boolean }; _count: { assignedTickets: number } }
export interface ManagerStat { id: string; name: string; isActive: boolean; assigned: number; open: number; urgent: number; completed: number; avgHours: number | null; avgFirstResponseHours: number | null; overdue: number; slaMet: number; slaMissed: number }
export interface Breakdown { byStatus: { status: TicketStatus; count: number }[]; byPriority: { priority: Priority; count: number }[]; totals: { total: number; new: number; pending: number; inProgress: number; completed: number; urgent: number } }
export type PaymentStatus = 'PENDING' | 'SUCCESSFUL' | 'FAILED' | 'REFUNDED';
export type PaymentProviderName = 'mock' | 'razorpay';
/** A payment through the configured provider. References and amounts only. */
export interface PaymentInfo { id: string; provider: PaymentProviderName; providerLabel: string; mode: 'test' | 'live'; orderId: string; paymentId: string | null; /** One of several charges paid with the same order. */ combined: boolean; amount: string; currency: string; status: PaymentStatus; method: string | null; bank: string | null; failureReason: string | null; refundedAmount: string; paidAt: string | null; failedAt: string | null; refundedAt: string | null; createdAt: string; updatedAt: string }
/** GET /payments/settings (admins). Never contains a secret, only whether each is set. */
export interface PaymentSettings {
  provider: PaymentProviderName | 'none'; mode: 'test' | 'live'; ready: boolean; problems: string[]; warnings: string[]; environment: string; methods: string[];
  providers: ({ name: 'mock'; label: string; selected: boolean; modes: string[]; allowedHere: boolean } | { name: 'razorpay'; label: string; selected: boolean; modes: string[]; keyId: string | null; keyKind: 'test' | 'live' | null; keySecretSet: boolean; webhookSecretSet: boolean; webhookPath: string; webhookEvents: string[] })[];
  counts: Partial<Record<PaymentStatus, number>>;
}
/** A payment in the list: for a proposal, or for a fee applied to a ticket. */
export interface PaymentRow extends PaymentInfo {
  kind: 'proposal' | 'fee'; customer: Person; ticket: { id: string; number: string } | null;
  proposal: { id: string; number: string; title: string; status: ProposalStatus; deleted: boolean; customer: Person } | null;
  fee: { id: string; number: string; name: string; status: 'OPEN' | 'CANCELLED' } | null;
}

// ---------- Attendance and leave ----------
export interface Punch { id: string; kind: 'IN' | 'OUT'; latitude: number | null; longitude: number | null; accuracy: number | null; locatedAt: string | null; locationError: LocationError | null; createdAt: string; photoUrl: string }
/** A request to punch out before the working hours end; one for each day. */
export interface EarlyCheckout { id: string; leaveAt: string; reason: string; status: LeaveStatus; decidedAt: string | null; decisionComment: string; createdAt: string; decidedBy: Person | null }
export interface EarlyCheckoutRequest extends EarlyCheckout { date: string; timeZone: string; punchInAt: string; user: Pick<Employee, 'id' | 'name' | 'role'> }
/** Working hours, with the company's time zone: the one used for all attendance and leave. */
export interface Hours { start: string; end: string; timeZone: string }
export interface WorkingHours { hours: Hours; standard: Hours }
/** Someone attendance is kept for, with their role. */
export interface Employee extends Person { email: string; isActive: boolean; role: { name: string; type: RoleType } }
export interface AttendanceRecord {
  id: string; date: string; timeZone: string; punchInAt: string; punchOutAt: string | null; state: AttendanceState; workedMinutes: number | null;
  /** Every punch has its photo; verified when every punch also has its location. */
  verification: 'verified' | 'location_missing';
  /** Against the time rule of that day, and that rule's times ("09:05"); null for days before time rules existed. */
  timing: AttendanceTiming | null; onTimeUntil: string | null; lateUntil: string | null;
  earlyCheckout: EarlyCheckout | null;
  user: Employee; punches: Punch[];
}
export interface MyDay { date: string; state: AttendanceState; record: AttendanceRecord | null; leave: { id: string; type: LeaveType; half: LeaveHalf | null; startDate: string; endDate: string } | null; canPunchIn: boolean; canPunchOut: boolean; hours: Hours; checkout: { endsAt: string; from: string; canRequest: boolean } | null; pendingLeave: number; geofence: { radius: number; maxAccuracy: number } | null }
/** Punch-in times (Admin only). "HH:MM", in the company's time zone (`timeZone` of the list, as is `today`); newest start first. */
export interface AttendanceRule { id: string; startDate: string; onTimeUntil: string; lateUntil: string; timeZone: string; state: 'in_force' | 'upcoming' | 'ended' }
export interface AttendanceRules { rules: AttendanceRule[]; standard: { onTimeUntil: string; lateUntil: string }; today: string; timeZone: string }
/** The office area punches must be made in (Admin only). */
export interface OfficeSettings { office: { latitude: number; longitude: number; radius: number; maxAccuracy: number; updatedAt: string | null; updatedBy: { name: string } | null } | null; limits: { radiusMin: number; radiusMax: number; accuracyMin: number; accuracyMax: number; /** Until Admin sets one. */ maxAccuracy: number } }
/** Whether a location reading would be accepted at the office; the office's own position is not sent. */
export type LocationCheck = { required: false } | { required: true; inside: boolean; accurate: boolean; distance: number; radius: number; maxAccuracy: number; /** The accuracy this reading must have: maxAccuracy, or less near the edge of the area. */ needed: number };
export interface AttendanceRow { key: string; date: string; state: AttendanceState; user: Employee; record: AttendanceRecord | null; leave: { id: string; type: LeaveType; half: LeaveHalf | null } | null }
/** `half` is set for half a day off, and `days` is then 0.5. */
export interface LeaveRequest { id: string; type: LeaveType; startDate: string; endDate: string; half: LeaveHalf | null; days: number; reason: string; status: LeaveStatus; decidedAt: string | null; decisionComment: string; createdAt: string; updatedAt: string; user: Employee; decidedBy: Person | null; /** Set once Admin cancelled the approved leave; the decision stays as it was. */ cancelledAt: string | null; cancelledBy: Person | null; cancelReason: string }
export interface AttendanceSummary { date: string; timeZone: string; people: number; working: number; completed: number; not_started: number; on_leave: number; weekly_holiday: number; incomplete: number; pendingLeave: number; pendingCheckouts: number }
