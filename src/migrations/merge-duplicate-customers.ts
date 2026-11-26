import mongoose from 'mongoose';
import 'dotenv/config';
import * as fs from 'fs';

/**
 * Merge duplicate customers into one record per person.
 *
 * Background: admin orders, storefront sign-ups and checkouts all write the
 * same `customers` collection, but for years several paths inserted a fresh
 * row instead of finding the existing person (the legacy admin flow created
 * one row per order). The result was thousands of rows for a few hundred
 * people, and storefront logins landing on a different row from the one the
 * admin panel filed their orders under.
 *
 * A person is identified by their phone number in canonical 11-digit form
 * (same rule as src/order/customer/customer-identity.ts). For every phone
 * shared by more than one live row this script:
 *
 *   1. keeps the OLDEST row (its _id and admin customerId survive),
 *   2. fills it with the most recent non-empty profile values from the group
 *      and the password of the most recently updated sign-in account,
 *   3. repoints every reference to the other rows at it (orders, payments,
 *      carts, addresses, payment methods, pre-stock orders, dropships, and the
 *      PFU2-xxxx string ids used by purchases / cancelled-orders),
 *   4. recomputes its lifetime grandTotal / totalAdvance from its order lines
 *      (as update-order.service does),
 *   5. marks the other rows `mergedInto: <kept id>`, isDeleted, and strips
 *      their credentials - they are kept, never deleted,
 *   6. stores a full before-image of everything it touched in
 *      `customer_merge_backup`, so a run can be undone with --undo <runId>.
 *
 * Afterwards it backfills `phoneKey` on every live row, assigns `emailKey` to
 * sign-in accounts, and builds the unique indexes that stop new duplicates.
 *
 * Usage (ALWAYS dry-run first - MONGODB_URI is the live Atlas cluster):
 *   npm run migrate:merge-duplicate-customers -- --dry-run --report report.json
 *   npm run migrate:merge-duplicate-customers -- --apply --report report.json
 *   npm run migrate:merge-duplicate-customers -- --undo <runId>
 *
 * Flags:
 *   --skip-mixed-names   leave groups whose rows carry different names alone
 *   --ignore-unknown     apply even if an unlisted collection references a
 *                        duplicate (otherwise the run refuses to apply)
 */

const uri = process.env.MONGODB_URI;
if (!uri) {
  console.error('MONGODB_URI is not set in .env');
  process.exit(1);
}

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const APPLY = flag('--apply');
const UNDO = opt('--undo');
const REPORT = opt('--report');
const SKIP_MIXED = flag('--skip-mixed-names');
const IGNORE_UNKNOWN = flag('--ignore-unknown');

type Id = mongoose.Types.ObjectId;
const { ObjectId } = mongoose.Types;

/**
 * References to a customer's _id, by collection. Stored either as an ObjectId
 * or as its 24-char hex string; the type is preserved when repointing.
 * (purchases / cancelled-orders hold either this or the PFU2-xxxx string;
 * payments.pendingOrderData.userId is an online payment still in flight.)
 */
const OBJECT_ID_REFS: Record<string, string[]> = {
  orders: ['customerId', 'customer', 'userId'],
  payments: ['customerId', 'pendingOrderData.userId'],
  purchases: ['customerId'],
  'cancelled-orders': ['customerId'],
  dropships: ['customerId'],
  carts: ['userId'],
  pfu2_shipping_addresses: ['userId'],
  pfu2_billing_addresses: ['userId'],
  pfu2_payment_methods: ['userId'],
  prestockorders: ['userId'],
};
/** References by the admin's PFU2-xxxx customerId string. */
const STRING_ID_REFS: Record<string, string[]> = {
  purchases: ['customerId'],
  'cancelled-orders': ['customerId'],
};
const BACKUP = 'customer_merge_backup';

// ---- identity rules (mirror src/order/customer/customer-identity.ts) ------
function normalizePhone(raw?: string): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const d = raw.replace(/\D/g, '');
  if (d.length === 13 && d.startsWith('880')) return `0${d.slice(3)}`;
  if (d.length === 12 && d.startsWith('88')) return `0${d.slice(2)}`;
  if (d.length === 11 && d.startsWith('0')) return d;
  if (d.length === 10 && d.startsWith('1')) return `0${d}`;
  return null;
}
const phoneKeyOf = (c: any) =>
  normalizePhone(c.contactNumber) || normalizePhone(c.phone);
const emailKeyOf = (v?: string) => {
  const e = String(v || '')
    .trim()
    .toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
};
const meaningful = (v: any) => {
  if (v === null || v === undefined) return false;
  if (v instanceof Date) return !isNaN(v.getTime());
  const s = String(v).trim();
  return s !== '' && s.toUpperCase() !== 'N/A' && s !== 'null';
};
const nameKey = (v: any) =>
  String(v || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
const getPath = (doc: any, path: string) =>
  path.split('.').reduce((v, k) => (v == null ? v : v[k]), doc);
const time = (d: any) => (d ? new Date(d).getTime() || 0 : 0);
const mask = (p: string) => `${p.slice(0, 5)}******`;

/** Newest first, by last update then creation. */
const byRecency = (a: any, b: any) =>
  time(b.updatedAt) - time(a.updatedAt) ||
  time(b.createdAt) - time(a.createdAt);

const PROFILE_FIELDS = [
  'customerName',
  'emailAddress',
  'shippingAddress',
  'districtName',
  'address',
  'customerDateOfBirth',
  'dateOfBirth',
];

interface GroupPlan {
  phoneKey: string;
  keep: any;
  dups: any[];
  mixedNames: boolean;
  set: Record<string, any>;
  stringIdRewrites: { from: string; to: string }[];
  skippedStringIds: string[];
}

function planGroup(phoneKey: string, rows: any[]): GroupPlan {
  const sorted = [...rows].sort(
    (a, b) =>
      time(a.createdAt) - time(b.createdAt) ||
      String(a._id).localeCompare(String(b._id)),
  );
  const keep = sorted[0];
  const dups = sorted.slice(1);
  const recent = [...rows].sort(byRecency);
  const set: Record<string, any> = { phoneKey };

  for (const field of PROFILE_FIELDS) {
    const src = recent.find((r) => meaningful(r[field]));
    if (src && String(src[field]) !== String(keep[field])) {
      set[field] = src[field];
    }
  }

  const adminId = sorted.find((r) => meaningful(r.customerId))?.customerId;
  if (adminId && adminId !== keep.customerId) set.customerId = adminId;

  const joined = sorted
    .map((r) => r.customerJoiningDate)
    .filter(meaningful)
    .sort((a, b) => time(a) - time(b))[0];
  if (joined && time(joined) !== time(keep.customerJoiningDate)) {
    set.customerJoiningDate = joined;
  }

  // Sign-in credentials: the most recently updated account with a password -
  // that is the password the shopper most likely remembers.
  const auth = recent.find((r) => !!r.password);
  if (auth && auth.password !== keep.password) {
    set.password = auth.password;
    if (auth.passwordChangedAt) set.passwordChangedAt = auth.passwordChangedAt;
    set.needsPasswordChange = !!auth.needsPasswordChange;
    if (auth.role) set.role = auth.role;
  }
  if (rows.some((r) => r.isVerified === true) && keep.isVerified !== true) {
    set.isVerified = true;
  }
  if (rows.some((r) => r.status === 'blocked') && keep.status !== 'blocked') {
    set.status = 'blocked';
  }

  const keepStringId = set.customerId ?? keep.customerId;
  const stringIds = [
    ...new Set(rows.map((r) => r.customerId).filter(meaningful)),
  ].filter((s) => s !== keepStringId);

  return {
    phoneKey,
    keep,
    dups,
    mixedNames: new Set(rows.map((r) => nameKey(r.customerName))).size > 1,
    set,
    stringIdRewrites: stringIds.map((from) => ({ from, to: keepStringId })),
    skippedStringIds: [],
  };
}

async function main() {
  await mongoose.connect(uri as string);
  const db = mongoose.connection.db;
  console.log(`Connected to ${db.databaseName}`);

  if (UNDO) {
    await undo(db, UNDO);
    await mongoose.disconnect();
    return;
  }

  const runId = `merge-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const customers = db.collection('customers');
  const all = await customers.find({}).toArray();
  const live = all.filter((c: any) => !c.mergedInto);

  // ---- 1. group live rows by phone -------------------------------------
  const byPhone = new Map<string, any[]>();
  for (const c of live) {
    const key = phoneKeyOf(c);
    if (!key) continue;
    if (!byPhone.has(key)) byPhone.set(key, []);
    byPhone.get(key)!.push(c);
  }
  let plans = [...byPhone.entries()]
    .filter(([, rows]) => rows.length > 1)
    .map(([key, rows]) => planGroup(key, rows));

  const mixed = plans.filter((p) => p.mixedNames);
  // Phones of groups left unmerged: their rows keep sharing a number, so they
  // must not get a phoneKey or the unique index could not be built.
  const unmergedPhones = new Set<string>();
  if (SKIP_MIXED) {
    for (const p of mixed) unmergedPhones.add(p.phoneKey);
    plans = plans.filter((p) => !p.mixedNames);
  }

  // String ids may only be rewritten when no customer outside the group uses
  // them - otherwise another person's purchases would be moved.
  const stringIdOwners = new Map<string, Set<string>>();
  for (const c of live) {
    if (!meaningful(c.customerId)) continue;
    const key = phoneKeyOf(c) || `id:${c._id}`;
    if (!stringIdOwners.has(c.customerId)) {
      stringIdOwners.set(c.customerId, new Set());
    }
    stringIdOwners.get(c.customerId)!.add(key);
  }
  for (const p of plans) {
    p.stringIdRewrites = p.stringIdRewrites.filter((r) => {
      const owners = stringIdOwners.get(r.from);
      const exclusive = !owners || (owners.size === 1 && owners.has(p.phoneKey));
      if (!exclusive) p.skippedStringIds.push(r.from);
      return exclusive && !!r.to;
    });
  }

  const dupToKeep = new Map<string, Id>();
  for (const p of plans) for (const d of p.dups) dupToKeep.set(String(d._id), p.keep._id);
  const dupIds = [...dupToKeep.keys()].map((s) => new ObjectId(s));
  const dupHex = [...dupToKeep.keys()];

  // ---- 2. find every reference to a duplicate ----------------------------
  // refs[collection][field] = [{ _id, dupId, asString }]
  const refs: Record<string, Record<string, { _id: any; dup: string; asString: boolean }[]>> = {};
  for (const [coll, fields] of Object.entries(OBJECT_ID_REFS)) {
    refs[coll] = {};
    for (const field of fields) {
      const docs = await db
        .collection(coll)
        .find(
          { [field]: { $in: [...dupIds, ...dupHex] } },
          { projection: { [field]: 1 } },
        )
        .toArray();
      refs[coll][field] = docs.map((d: any) => ({
        _id: d._id,
        dup: String(getPath(d, field)),
        asString: typeof getPath(d, field) === 'string',
      }));
    }
  }
  const stringRefCounts: Record<string, number> = {};
  for (const [coll, fields] of Object.entries(STRING_ID_REFS)) {
    for (const field of fields) {
      const from = plans.flatMap((p) => p.stringIdRewrites.map((r) => r.from));
      stringRefCounts[`${coll}.${field}`] = from.length
        ? await db.collection(coll).countDocuments({ [field]: { $in: from } })
        : 0;
    }
  }

  // ---- 3. safety net: references in collections this script does not know
  const known = new Set(['customers', BACKUP, ...Object.keys(OBJECT_ID_REFS)]);
  const dupSet = new Set(dupHex);
  const unknown: Record<string, number> = {};
  const collections = (await db.listCollections().toArray()).map((c) => c.name);
  for (const coll of collections) {
    if (coll.startsWith('system.')) continue;
    const cursor = db.collection(coll).find({});
    for await (const doc of cursor) {
      const visit = (value: any, path: string, depth: number) => {
        if (value == null || depth > 2) return;
        if (value instanceof ObjectId || typeof value === 'string') {
          const s = String(value);
          if (s.length === 24 && dupSet.has(s) && path !== '_id') {
            const handled =
              known.has(coll) &&
              (coll === 'customers' ||
                (OBJECT_ID_REFS[coll] || []).includes(path));
            if (!handled) unknown[`${coll}.${path}`] = (unknown[`${coll}.${path}`] || 0) + 1;
          }
          return;
        }
        if (Array.isArray(value)) {
          value.forEach((v) => visit(v, `${path}[]`, depth + 1));
        } else if (typeof value === 'object' && !(value instanceof Date)) {
          for (const [k, v] of Object.entries(value)) {
            visit(v, path ? `${path}.${k}` : k, depth + 1);
          }
        }
      };
      visit(doc, '', 0);
    }
  }

  // ---- 4. emailKey ownership for sign-in accounts (after the merge) ------
  const mergedAway = new Set(dupHex);
  const signIn = live
    .filter((c: any) => !mergedAway.has(String(c._id)))
    .map((c: any) => {
      const plan = plans.find((p) => String(p.keep._id) === String(c._id));
      return { ...c, ...(plan?.set || {}) };
    })
    .filter((c: any) => !!c.password && emailKeyOf(c.emailAddress));
  const emailOwners = new Map<string, any[]>();
  for (const c of signIn) {
    const e = emailKeyOf(c.emailAddress)!;
    if (!emailOwners.has(e)) emailOwners.set(e, []);
    emailOwners.get(e)!.push(c);
  }
  const emailConflicts = [...emailOwners.entries()].filter(([, r]) => r.length > 1);

  // ---- report ------------------------------------------------------------
  const refTotals: Record<string, number> = {};
  for (const [coll, fields] of Object.entries(refs)) {
    for (const [field, list] of Object.entries(fields)) {
      if (list.length) refTotals[`${coll}.${field}`] = list.length;
    }
  }
  const needsKey = (c: any) =>
    !!phoneKeyOf(c) &&
    !c.phoneKey &&
    !mergedAway.has(String(c._id)) &&
    !unmergedPhones.has(phoneKeyOf(c)!) &&
    !plans.some((p) => String(p.keep._id) === String(c._id));
  const singlesNeedingKey = live.filter(needsKey).length;

  console.log('\n=== Customer merge', APPLY ? '(APPLY)' : '(DRY RUN)', runId, '===');
  console.log(`customers: ${all.length} total, ${live.length} live`);
  console.log(
    `duplicate groups: ${plans.length} (${dupIds.length} rows to fold into ${plans.length} customers)` +
      (SKIP_MIXED ? `, ${mixed.length} mixed-name groups skipped` : ''),
  );
  console.log(`groups whose rows carry different names: ${mixed.length}`);
  console.log(`groups where >1 row has a password: ${plans.filter((p) => [p.keep, ...p.dups].filter((r) => r.password).length > 1).length}`);
  console.log('references to repoint:', JSON.stringify(refTotals));
  console.log('PFU2-id string references to repoint:', JSON.stringify(stringRefCounts));
  console.log(`string ids left alone (shared outside the group): ${plans.reduce((s, p) => s + p.skippedStringIds.length, 0)}`);
  console.log(`live rows that will get phoneKey: ${singlesNeedingKey + plans.length}`);
  console.log(`sign-in accounts: ${signIn.length}, email conflicts between different people: ${emailConflicts.length}`);
  console.log('UNKNOWN references (not handled):', Object.keys(unknown).length ? JSON.stringify(unknown) : 'none');
  console.log('\nLargest groups:');
  for (const p of [...plans].sort((a, b) => b.dups.length - a.dups.length).slice(0, 5)) {
    console.log(`  ${mask(p.phoneKey)}  ${p.dups.length + 1} rows  keep ${p.keep._id}${p.mixedNames ? '  [mixed names]' : ''}`);
  }

  if (REPORT) {
    const report = {
      runId,
      mode: APPLY ? 'apply' : 'dry-run',
      database: db.databaseName,
      summary: {
        customers: all.length,
        live: live.length,
        groups: plans.length,
        rowsMerged: dupIds.length,
        refTotals,
        stringRefCounts,
        unknown,
      },
      mixedNameGroups: mixed.map((p) => ({
        phoneKey: p.phoneKey,
        keep: String(p.keep._id),
        names: [...new Set([p.keep, ...p.dups].map((r) => String(r.customerName || '').trim()))],
      })),
      emailConflicts: emailConflicts.map(([email, rows]) => ({
        email,
        customers: rows.map((r: any) => ({ id: String(r._id), phoneKey: phoneKeyOf(r), name: r.customerName })),
        emailKeyGoesTo: String([...rows].sort(byRecency)[0]._id),
      })),
      groups: plans.map((p) => ({
        phoneKey: p.phoneKey,
        keep: String(p.keep._id),
        merged: p.dups.map((d) => String(d._id)),
        mixedNames: p.mixedNames,
        changes: Object.keys(p.set).filter((k) => k !== 'password'),
        passwordFrom: p.set.password
          ? String([p.keep, ...p.dups].find((r) => r.password === p.set.password)?._id)
          : undefined,
        stringIdRewrites: p.stringIdRewrites,
        skippedStringIds: p.skippedStringIds,
      })),
    };
    fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
    console.log(`\nFull report written to ${REPORT}`);
  }

  if (!APPLY) {
    console.log('\nDry run only - nothing was changed. Re-run with --apply to merge.');
    await mongoose.disconnect();
    return;
  }
  if (Object.keys(unknown).length && !IGNORE_UNKNOWN) {
    console.error('\nRefusing to apply: unknown references found (see above). Add them to OBJECT_ID_REFS or pass --ignore-unknown.');
    await mongoose.disconnect();
    process.exit(2);
  }

  // ---- 5. apply, one group per transaction -------------------------------
  const backup = db.collection(BACKUP);
  let done = 0;
  for (const p of plans) {
    const dupIdSet = new Set(p.dups.map((d) => String(d._id)));
    const refChanges: { collection: string; field: string; ids: any[]; asString: boolean; from: Record<string, any> }[] = [];
    for (const [coll, fields] of Object.entries(refs)) {
      for (const [field, list] of Object.entries(fields)) {
        for (const asString of [false, true]) {
          const mine = list.filter((r) => dupIdSet.has(r.dup) && r.asString === asString);
          if (!mine.length) continue;
          const from: Record<string, any> = {};
          for (const r of mine) from[String(r._id)] = asString ? r.dup : new ObjectId(r.dup);
          refChanges.push({ collection: coll, field, ids: mine.map((r) => r._id), asString, from });
        }
      }
    }
    const stringChanges: { collection: string; field: string; ids: any[]; from: string }[] = [];
    for (const r of p.stringIdRewrites) {
      for (const [coll, fields] of Object.entries(STRING_ID_REFS)) {
        for (const field of fields) {
          const ids = (await db.collection(coll).find({ [field]: r.from }, { projection: { _id: 1 } }).toArray()).map((d: any) => d._id);
          if (ids.length) stringChanges.push({ collection: coll, field, ids, from: r.from });
        }
      }
    }

    const session = mongoose.connection.getClient().startSession();
    try {
      await session.withTransaction(async () => {
        await backup.insertOne(
          {
            runId,
            at: new Date(),
            phoneKey: p.phoneKey,
            keepId: p.keep._id,
            keepBefore: p.keep,
            merged: p.dups,
            refChanges,
            stringChanges,
          },
          { session },
        );

        for (const c of refChanges) {
          await db.collection(c.collection).updateMany(
            { _id: { $in: c.ids } },
            { $set: { [c.field]: c.asString ? String(p.keep._id) : p.keep._id } },
            { session },
          );
        }
        for (const c of stringChanges) {
          const to = p.stringIdRewrites.find((r) => r.from === c.from)!.to;
          await db.collection(c.collection).updateMany(
            { _id: { $in: c.ids } },
            { $set: { [c.field]: to } },
            { session },
          );
        }

        await customers.updateMany(
          { _id: { $in: p.dups.map((d) => d._id) } },
          {
            $set: { mergedInto: p.keep._id, mergedAt: new Date(), isDeleted: true, status: 'inactive' },
            $unset: { password: '', otp: '', otpExpiry: '', resetToken: '', resetTokenExpiry: '', phoneKey: '', emailKey: '' },
          },
          { session },
        );

        // Lifetime totals, exactly as update-order.service computes them.
        const lines = await db
          .collection('orders')
          .find({ customerId: p.keep._id }, { projection: { totalPrice: 1, uniPrice: 1, quantity: 1, advancePayment: 1 }, session })
          .toArray();
        const set = { ...p.set };
        if (lines.length) {
          set.grandTotal = lines.reduce((s: number, o: any) => s + (o.totalPrice || (o.uniPrice || 0) * (o.quantity || 0)), 0);
          set.totalAdvance = lines.reduce((s: number, o: any) => s + (o.advancePayment || 0), 0);
        }
        await customers.updateOne({ _id: p.keep._id }, { $set: set }, { session });
      });
    } finally {
      await session.endSession();
    }
    done++;
    if (done % 25 === 0 || done === plans.length) console.log(`  merged ${done}/${plans.length}`);
  }

  // ---- 6. backfill phoneKey on every other live row ----------------------
  const keyOps = live
    .filter(needsKey)
    .map((c: any) => ({ updateOne: { filter: { _id: c._id }, update: { $set: { phoneKey: phoneKeyOf(c) } } } }));
  if (keyOps.length) await customers.bulkWrite(keyOps, { ordered: false });
  console.log(`phoneKey backfilled on ${keyOps.length} other rows`);

  // ---- 7. emailKey for sign-in accounts (one owner per address) ----------
  const emailOps: any[] = [];
  for (const [email, rows] of emailOwners) {
    const owner = [...rows].sort(byRecency)[0];
    emailOps.push({ updateOne: { filter: { _id: owner._id }, update: { $set: { emailKey: email } } } });
  }
  await customers.updateMany({ mergedInto: null, emailKey: { $exists: true } }, { $unset: { emailKey: '' } });
  if (emailOps.length) await customers.bulkWrite(emailOps, { ordered: false });
  console.log(`emailKey set on ${emailOps.length} sign-in accounts`);

  // ---- 8. indexes that stop new duplicates -------------------------------
  await customers.createIndex(
    { phoneKey: 1 },
    { name: 'phoneKey_1', unique: true, partialFilterExpression: { phoneKey: { $type: 'string' } } },
  );
  await customers.createIndex(
    { emailKey: 1 },
    { name: 'emailKey_1', unique: true, partialFilterExpression: { emailKey: { $type: 'string' } } },
  );
  await customers.createIndex({ mergedInto: 1 }, { name: 'mergedInto_1' });
  console.log('unique indexes phoneKey_1 / emailKey_1 in place');

  console.log(`\nDone. Undo with: npm run migrate:merge-duplicate-customers -- --undo ${runId}`);
  await mongoose.disconnect();
}

/** Restore every customer and reference a run touched, newest group first. */
async function undo(db: any, runId: string) {
  const entries = await db.collection(BACKUP).find({ runId }).sort({ at: -1 }).toArray();
  if (!entries.length) {
    console.error(`No backup entries for ${runId}`);
    process.exit(1);
  }
  // A restored duplicate would collide with the surviving row's phoneKey.
  await db.collection('customers').dropIndex('phoneKey_1').catch(() => undefined);
  await db.collection('customers').dropIndex('emailKey_1').catch(() => undefined);
  for (const e of entries) {
    for (const c of e.refChanges) {
      const ops = Object.entries(c.from).map(([id, from]) => ({
        updateOne: { filter: { _id: new ObjectId(id) }, update: { $set: { [c.field]: from } } },
      }));
      if (ops.length) await db.collection(c.collection).bulkWrite(ops, { ordered: false });
    }
    for (const c of e.stringChanges) {
      await db.collection(c.collection).updateMany({ _id: { $in: c.ids } }, { $set: { [c.field]: c.from } });
    }
    for (const doc of [e.keepBefore, ...e.merged]) {
      await db.collection('customers').replaceOne({ _id: doc._id }, doc);
    }
  }
  console.log(`Restored ${entries.length} groups from ${runId}. Unique indexes were dropped; re-run the merge to rebuild them.`);
}

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
