import { FilterQuery, Model } from 'mongoose';
import { normalizePhone } from 'src/utils/phone.util';
import { CustomerDocument } from '../interfaces/customer.interface';

/**
 * One person = one customer document.
 *
 * Admin orders, storefront sign-ups, OTP logins, guest checkouts and dropships
 * all read and write the same `customers` collection. A person is identified
 * by their phone number in canonical 11-digit form (`phoneKey`), and that key
 * is unique across live customers. Rows folded into another customer by the
 * merge migration keep `mergedInto` and are never returned as a live match.
 *
 * Every lookup that decides "who is this person" goes through this file so the
 * admin panel and the storefront can never disagree about it again.
 */

/** Live customers only: not merged into another record, not deleted. */
export const LIVE_CUSTOMER: FilterQuery<CustomerDocument> = {
  mergedInto: null,
  isDeleted: { $ne: true },
};

/** Canonical phone key, or null when the value is not a real BD mobile. */
export function phoneKeyOf(...values: (string | undefined | null)[]) {
  for (const v of values) {
    const key = normalizePhone(v || undefined);
    if (key) return key;
  }
  return null;
}

export function emailKeyOf(value?: string | null): string | null {
  const e = String(value || '')
    .trim()
    .toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

/** Every stored spelling a canonical phone may have been saved under. */
function phoneVariants(key: string): string[] {
  const local = key.slice(1); // 1XXXXXXXXX
  return [key, local, `88${key}`, `+88${key}`, `880${local}`];
}

/**
 * The live customer for a phone number.
 *
 * `phoneKey` is the authority. The legacy fallback covers rows written before
 * the key existed (and before the merge migration backfilled it); it is
 * deterministic - oldest first - so two calls never land on different rows.
 */
export async function findLiveCustomerByPhone(
  model: Model<CustomerDocument>,
  phone?: string | null,
  session?: any,
): Promise<CustomerDocument | null> {
  const key = phoneKeyOf(phone);
  if (!key) return null;

  const byKey = await model
    .findOne({ ...LIVE_CUSTOMER, phoneKey: key })
    .session(session || null)
    .exec();
  if (byKey) return byKey;

  const variants = phoneVariants(key);
  return model
    .findOne({
      ...LIVE_CUSTOMER,
      $or: [
        { contactNumber: { $in: variants } },
        { phone: { $in: variants } },
      ],
    })
    .sort({ password: -1, createdAt: 1 })
    .session(session || null)
    .exec();
}

/**
 * The live customer that owns an email address.
 *
 * `emailKey` is set only on sign-in accounts and is unique, so it wins. Older
 * rows only have `emailAddress`; among those a row that can sign in is
 * preferred, then the oldest, so the result is always the same row.
 */
export async function findLiveCustomerByEmail(
  model: Model<CustomerDocument>,
  email?: string | null,
): Promise<CustomerDocument | null> {
  const key = emailKeyOf(email);
  if (!key) return null;

  const byKey = await model.findOne({ ...LIVE_CUSTOMER, emailKey: key }).exec();
  if (byKey) return byKey;

  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return model
    .findOne({
      ...LIVE_CUSTOMER,
      emailAddress: { $regex: `^\\s*${escaped}\\s*$`, $options: 'i' },
    })
    .sort({ password: -1, createdAt: 1 })
    .exec();
}

/**
 * Claim `emailKey` for a sign-in account so email login resolves to it.
 * Best effort: when another live account already owns the address the key is
 * simply left unset (the account still signs in by phone/OTP).
 */
export async function claimEmailKey(
  model: Model<CustomerDocument>,
  customer: CustomerDocument,
): Promise<void> {
  const key = emailKeyOf(customer.emailAddress);
  if (!key || (customer as any).emailKey === key) return;
  const owner = await model
    .findOne({ ...LIVE_CUSTOMER, emailKey: key, _id: { $ne: customer._id } })
    .select('_id')
    .lean()
    .exec();
  if (owner) return;
  try {
    await model.updateOne({ _id: customer._id }, { $set: { emailKey: key } });
    (customer as any).emailKey = key;
  } catch {
    // Lost a race for the key - harmless, see above.
  }
}

/** Follow `mergedInto` to the surviving customer id (max a few hops). */
export async function resolveCanonicalCustomerId(
  model: Model<CustomerDocument>,
  id: string,
): Promise<string> {
  let current = id;
  for (let hop = 0; hop < 5; hop++) {
    const row: any = await model
      .findById(current)
      .select('mergedInto')
      .lean()
      .exec()
      .catch(() => null);
    if (!row?.mergedInto) return current;
    current = String(row.mergedInto);
  }
  return current;
}
