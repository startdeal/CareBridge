// Checking a phone number and an email address before a form is saved. The server applies the same rules.
import { useState, type ChangeEvent } from 'react';
import { EMAIL_ERROR, EMAIL_PATTERN, PHONE_ERROR, PHONE_PATTERN, normalizePhone } from '@sscc/shared';

/**
 * What a phone field shows after a change from `prev` to `next`. A complete number loses its spaces and +91 at once.
 * Typed letters and symbols are ignored. Pasted text that is not a phone number stays as it is, to be seen and corrected:
 * nothing is cut out or off, which could make a different number of it.
 */
export function enterPhone(prev: string, next: string, how: { inputType?: string; data?: string | null }) {
  const type = how.inputType ?? '', typed = type === 'insertCompositionText' || (type === 'insertText' && (how.data?.length ?? 0) <= 1);
  const value = normalizePhone(next), ok = PHONE_PATTERN.test(value);
  return { value: ok ? value : typed && /[^0-9]/.test(how.data ?? '') ? prev : next, pasted: !typed && !/^(delete|history)/.test(type) };
}

/** Keeps a typed letter or symbol out before it reaches a phone field, so the caret and the selected text stay as they are (onBeforeInput). Enter and pasted text pass. */
export function phoneKeys(x: { preventDefault: () => void }) {
  const { data } = x as { data?: string | null };
  if (data?.length === 1 && /[^0-9\r\n]/.test(data)) x.preventDefault();
}

/** What is wrong, by field. Empty fields are left to the server, which knows whether they are required. */
export function contactErrors(v: { email?: string; phone?: string }): Record<string, string> {
  const email = v.email?.trim(), phone = normalizePhone(v.phone ?? '');
  return { ...(email && !EMAIL_PATTERN.test(email) ? { email: EMAIL_ERROR } : {}), ...(phone && !PHONE_PATTERN.test(phone) ? { phone: PHONE_ERROR } : {}) };
}

/** Stops a form from being saved while a contact detail is wrong. The messages appear at the first try, for a pasted phone number at once, and go once it is corrected. */
export function useContactCheck(v: { email?: string; phone?: string }) {
  const [tried, setTried] = useState(false), [pasted, setPasted] = useState(false);
  const errors = contactErrors(v);
  return {
    errors: tried ? errors : pasted && errors.phone ? { phone: errors.phone } : {},
    submit: (save: () => void) => { setTried(true); if (!Object.keys(errors).length) save(); },
    /** The phone field's new value. */
    phone: (prev: string, x: ChangeEvent<HTMLInputElement>) => { const r = enterPhone(prev, x.target.value, x.nativeEvent as InputEvent); if (r.pasted) setPasted(true); return r.value; },
  };
}
