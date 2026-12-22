import { keepPreviousData, QueryClient, useMutation, useQuery } from '@tanstack/react-query';
import type { AppSettings, CustomerStatus, Permission, Priority, ProposalStatus, TicketCategory, TicketStatus, FollowUpKind, LeadKind, LeadSource, LeadStage, RoleType, TicketSla } from '@sscc/shared';
import { toast } from './ui.tsx';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public fields: Record<string, string> = {}) { super(message); }
}

export const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 10_000, retry: (n, e) => n < 2 && !(e instanceof ApiError && e.status < 500) } },
});

async function send<T>(method: string, url: string, body?: unknown): Promise<T> {
  const form = body instanceof FormData;
  let res: Response;
  try {
    res = await fetch(`/api${url}`, {
      method, credentials: 'same-origin',
      headers: { 'x-sscc-request': '1', ...(body !== undefined && !form && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
    });
  } catch { throw new ApiError(0, 'OFFLINE', 'Cannot reach the server. Check your connection and try again.'); }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const e = data?.error ?? {};
    // The session ended, or an administrator reset the password: let the app shell react.
    if ((res.status === 401 && e.code === 'UNAUTHENTICATED' && url !== '/auth/me') || e.code === 'PASSWORD_CHANGE_REQUIRED') void queryClient.invalidateQueries({ queryKey: ['/auth/me'] });
    throw new ApiError(res.status, e.code ?? 'ERROR', e.message ?? 'The server is not responding. Try again in a moment.', typeof e.details === 'object' && e.details ? e.details : {});
  }
  return data as T;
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

export interface TicketRow {
  id: string; number: string; subject: string; category: TicketCategory; priority: Priority; status: TicketStatus; module: string; source: string; createdAt: string; lastActivityAt: string;
  /** Set when the ticket was deleted in SocialSell: it is read-only and out of the usual lists. */
  deletedAt: string | null;
  customer: { id: string; name: string; company: string }; assignee: Person | null; _count: { replies: number; attachments: number };
  resolvedAt: string | null;
  /** The ticket's deadline; staff only. */
  sla: TicketSla | null;
}
export interface Reply { id: string; authorType: 'USER' | 'CUSTOMER'; authorName: string; body: string; createdAt: string; attachments: FileInfo[] }
export interface Note { id: string; author: Person; body: string; createdAt: string; attachments: FileInfo[] }
export interface ProposalBrief { id: string; number: string; title: string; status: ProposalStatus; estimatedPrice: string | null; currency: string; estimatedDays?: number | null; createdAt: string }
export interface Ticket extends Omit<TicketRow, 'customer' | '_count'> {
  description: string; resolution: string; externalRef: string | null; sourceTicketId: string | null; firstResponseAt: string | null; resolvedAt: string | null; closedAt: string | null; reopenCount: number; createdBy: Person | null;
  customer: { id: string; name: string; company: string; email: string; phone: string; plan: string; status: CustomerStatus; socialSellAccountId: string | null; accountManager: Person | null; /** Whether the person can open the customer's page. */ visible: boolean };
  replies: Reply[]; notes: Note[] | null; attachments: FileInfo[]; proposals: ProposalBrief[] | null; activity: ActivityItem[];
  /** Indicative cost estimate shared with the customer; not a quote or an amount to pay. */
  estimateAmount: string | null; estimateCurrency: string | null; estimateNote: string; estimateUpdatedAt: string | null; estimateUpdatedBy: string | null;
  /** Fixed fees for the customer to pay in SocialSell; feesAllowed is false for tickets not raised there. */
  fees: TicketFee[]; feesAllowed: boolean; paymentsEnabled: boolean;
}
/** A fixed fee admins set up, for staff to apply to tickets. */
export interface SupportFee { id: string; name: string; description: string; amount: string; currency: string; isActive: boolean; _count?: { ticketFees: number } }
/** A fee applied to a ticket: its own copy of the name and amount, and its payments. */
export interface TicketFee { id: string; number: string; name: string; description: string; amount: string; currency: string; status: 'OPEN' | 'CANCELLED'; createdById: string | null; createdByName: string; cancelledAt: string | null; cancelledBy: string | null; createdAt: string; payments: PaymentInfo[] }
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
  requirements: string; lostReason: string; followUpNote: string; stageChangedAt: string; createdBy: { name: string } | null; convertedBy: { name: string } | null;
  /** The customer it became. Counts are null where the person has no access to them; a customer they cannot open has no name or details. */
  customer: ({ id: string; name: string | null; company: string; email: string; accountManager: { name: string } | null; visible: boolean; tickets: number | null; openTickets: number | null; proposals: number | null; payments: number | null }) | null;
  history: LeadHistory[];
}
type Match = { id: string; name: string; company: string; email: string; phone: string };
/** Customers a lead may already be. An email match the person cannot open is only reported as existing. */
export interface LeadMatches { email: (Match & { visible: true }) | { visible: false } | null; others: Match[] }
export interface Proposal extends ProposalBrief {
  description: string; internalNotes: string; estimatedDays: number | null; sentAt: string | null; decidedAt: string | null; deliveredAt: string | null; customerId: string; ticketId: string | null; serviceId: string | null;
  customer: { id: string; name: string; company: string }; ticket: { id: string; number: string; subject: string } | null; service: Person | null; createdBy: Person; editable: boolean; /** The statuses this person may move it to. */ next: ProposalStatus[]; activity: ActivityItem[];
  /** Deleted (archived): kept for the record, hidden from the customer. */
  deletedAt: string | null; deletedByName: string | null; deletable: boolean;
  /** Null for those who may not see payments. */
  payments: PaymentInfo[] | null; paymentsEnabled: boolean;
  /** Delivery through the customer's SocialSell installation, and their response. */
  socialSell: {
    connected: boolean; installation: { name: string; canReceive: boolean } | null;
    deliveries: { type: string; status: 'PENDING' | 'DELIVERED' | 'FAILED'; attempts: number; deliveredAt: string | null; lastError: string | null; createdAt: string }[];
    viewedAt: string | null; decision: { status: 'ACCEPTED' | 'REJECTED'; by: 'customer' | 'staff'; name: string; at: string } | null;
  };
}
export interface Service { id: string; name: string; category: string; description: string; basePrice: string | null; /** What basePrice is in; the default currency does not change it. */ currency: string; estimatedDays: number | null; isActive: boolean; _count: { proposals: number } }
export interface Notice { id: string; type: string; title: string; body: string; readAt: string | null; createdAt: string; ticket: { number: string } | null; proposal: { id: string } | null; lead?: { number: string } | null; customer: Person | null }
export interface Role { id: string; key: string | null; name: string; description: string; isSystem: boolean; type: RoleType; permissions: Permission[]; assignable: boolean; _count: { users: number } }
export interface User { id: string; name: string; email: string; isActive: boolean; mustChangePassword: boolean; lastLoginAt: string | null; createdAt: string; role: { id: string; name: string; key: string | null }; _count: { assignedTickets: number } }
export interface ManagerStat { id: string; name: string; isActive: boolean; assigned: number; open: number; urgent: number; completed: number; avgHours: number | null; avgFirstResponseHours: number | null; overdue: number; slaMet: number; slaMissed: number }
export interface Breakdown { byStatus: { status: TicketStatus; count: number }[]; byPriority: { priority: Priority; count: number }[]; totals: { total: number; new: number; pending: number; inProgress: number; completed: number; urgent: number } }
export type PaymentStatus = 'PENDING' | 'SUCCESSFUL' | 'FAILED' | 'REFUNDED';
export type PaymentProviderName = 'mock' | 'razorpay';
/** A payment through the configured provider. References and amounts only. */
export interface PaymentInfo { id: string; provider: PaymentProviderName; providerLabel: string; mode: 'test' | 'live'; orderId: string; paymentId: string | null; amount: string; currency: string; status: PaymentStatus; method: string | null; bank: string | null; failureReason: string | null; refundedAmount: string; paidAt: string | null; failedAt: string | null; refundedAt: string | null; createdAt: string; updatedAt: string }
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
