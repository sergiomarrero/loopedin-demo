// Phone normalization — ONE implementation for every place a phone enters the
// system (app register, OTP login, Twilio webhooks). Phone is the join key
// between an app member and the same person texting us, so every path must
// store the identical E.164 string or we silently fork the member into two
// rows. US numbers are the default market; anything else must arrive with a
// leading "+" so we never guess a country code.

export function normalizePhone(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  // Twilio prefixes WhatsApp senders; strip it so both channels share a key.
  const bare = s.startsWith('whatsapp:') ? s.slice('whatsapp:'.length).trim() : s;
  const digits = bare.replace(/\D/g, '');
  // An explicit "+" means the sender already told us the country code, so it
  // is taken as written. This check MUST come before the US defaults: a Danish
  // "+45 12 34 56 78" is 10 digits, and defaulting it to +1 would key the
  // conversation to a US stranger's number and text them our replies.
  if (bare.startsWith('+')) {
    if (digits.length < 8 || digits.length > 15 || digits.startsWith('0')) return null; // E.164 bounds; no country code starts with 0
    return `+${digits}`;
  }
  if (digits.length === 10) return `+1${digits}`; // US default (national format)
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`; // 1-prefixed national format
  return null;
}
