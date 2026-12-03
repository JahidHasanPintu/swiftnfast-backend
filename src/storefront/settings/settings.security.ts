/**
 * Settings exposure rules.
 *
 * The Settings collection holds both public site config (exchange rates,
 * contact info, social links) and secrets (payment gateway tokens, SMS API
 * key, ...). Secrets must never leave the server:
 *
 *  - The unauthenticated GET /api/v1/settings returns ONLY keys on the
 *    PUBLIC_SETTING_KEYS allowlist. Anything new is private until added here.
 *  - The admin listing returns every key, but sensitive values are replaced
 *    with SECRET_MASK. Admins can set/replace a secret, never read it back.
 */

export const SECRET_MASK = '********';

/** Keys safe to serve to anonymous visitors. Allowlist: add new public keys here. */
export const PUBLIC_SETTING_KEYS: ReadonlySet<string> = new Set([
  // Exchange rates
  'usd_rate',
  'gbp_rate',
  'aed_rate',
  // Contact
  'contact',
  'phone',
  'email',
  'address',
  // Social links
  'fb_link',
  'instagram_link',
  'linkedin_link',
  'x_link',
  'youtube_link',
  'tiktok_link',
]);

export function isPublicSettingKey(key: unknown): boolean {
  return typeof key === 'string' && PUBLIC_SETTING_KEYS.has(key);
}

/**
 * True when a non-public key's value must be hidden from admins too.
 * Every non-public key is treated as a secret unless it is clearly harmless
 * config; being over-cautious only costs an admin the ability to *read* a value.
 */
const NON_SECRET_PRIVATE_KEYS: ReadonlySet<string> = new Set([
  'sms_sender_id',
  'sms_base_url',
]);

export function isSecretSettingKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  if (PUBLIC_SETTING_KEYS.has(key)) return false;
  if (NON_SECRET_PRIVATE_KEYS.has(key)) return false;
  return true;
}

/** Plain-object copy of a setting with its value masked if it is secret. */
export function maskSetting(doc: any): any {
  if (!doc) return null;
  const plain: any =
    typeof (doc as any).toObject === 'function' ? (doc as any).toObject() : { ...doc };
  const secret = isSecretSettingKey(plain.key);
  if (secret) {
    plain.value = plain.value ? SECRET_MASK : '';
  }
  plain.is_secret = secret;
  return plain;
}

/** True when a submitted value is just the mask echoed back (i.e. "unchanged"). */
export function isMaskEcho(value: unknown): boolean {
  return typeof value === 'string' && /^[*•]+$/.test(value.trim());
}
