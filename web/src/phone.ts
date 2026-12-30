// Phone numbers as people type them, turned into what a dialer and WhatsApp need.

/** The team's own country (India): numbers written without a country code belong to it. */
const HOME = '91', HOME_DIGITS = 10;

/**
 * `dial` is what to call or copy: +<country code><number>, or the digits as written when the country cannot be told
 * (a short or incomplete number). `whatsapp` is the number in the form wa.me wants, or null when it is not complete.
 */
export function phoneNumber(phone: string): { dial: string; whatsapp: string | null } {
  const raw = phone.trim();
  let d = raw.replace(/\D/g, ''), full = false;
  if (raw.startsWith('+') || d.startsWith('00')) {
    d = raw.replace(/\(0\)/, '').replace(/\D/g, '').replace(/^00/, ''); // "+44 (0)20 …": that 0 is only for calls within the country
    if (d.startsWith(`${HOME}0`) && d.length === HOME.length + 1 + HOME_DIGITS) d = HOME + d.slice(HOME.length + 1);
    full = true;
  } else {
    const local = d.replace(/^0/, '');
    if (local.length === HOME_DIGITS) { d = HOME + local; full = true; }
    else if (local.length === HOME.length + HOME_DIGITS && local.startsWith(HOME)) { d = local; full = true; }
    else if (d.length > HOME_DIGITS && !/^(0|18[06]0)/.test(d)) full = true; // too long for a local number, so it starts with a country code (1800 and 1860 are toll-free numbers at home)
  }
  const complete = full && d.length >= 8 && d.length <= 15 && (!d.startsWith(HOME) || d.length === HOME.length + HOME_DIGITS);
  return { dial: full ? `+${d}` : d, whatsapp: complete ? d : null };
}
