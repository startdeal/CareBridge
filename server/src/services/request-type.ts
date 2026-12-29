import { REQUEST_MODULE, type RequestType } from '@sscc/shared';

/** Categories of work that is ordered, when it arrives through SocialSell's request form without a service. */
const ORDERED_WORK = ['CUSTOM_DEVELOPMENT', 'INTEGRATION'];

/**
 * What a ticket is, from what SocialSell sends (it names no type itself; an explicit `requestType` wins over this):
 * - a service from the catalogue, or one the customer described, makes it a service request, wherever it was raised;
 * - SocialSell's request form (module "Update requests") is used for services and for changes alike: development and
 *   integration work is a service request, the rest are ordinary update requests;
 * - everything else is technical support.
 * The migration that added the column classifies older tickets by the same rule.
 */
export const requestTypeOf = (t: { module?: string; category?: string; hasService?: boolean }): RequestType =>
  t.hasService ? 'SERVICE_REQUEST'
  : t.module !== REQUEST_MODULE ? 'TECHNICAL_SUPPORT'
  : ORDERED_WORK.includes(t.category ?? '') ? 'SERVICE_REQUEST' : 'UPDATE_REQUEST';
