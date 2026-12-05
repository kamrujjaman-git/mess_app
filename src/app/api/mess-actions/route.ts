import { FieldValue, type Firestore, type Transaction } from "firebase-admin/firestore";
import { after } from "next/server";
import { POST as deleteMember } from "@/app/api/delete-member/route";
import { POST as manageMembers } from "@/app/api/manage-members/route";
import { POST as syncMemberClaims } from "@/app/api/auth/claims/route";
import { getAdminAuth, getAdminFirestore } from "@/lib/firebase-admin";
import { isInvalidIdTokenError, normalizeEmail } from "@/lib/auth-claims";
import {
  calculateMessStats,
  formatCurrency,
  formatMonthKey,
  formatMonthLabel,
  getTimestampMillis,
  getPreviousMonthKey,
  type BillField,
  type BazarEntry,
  type CarryForwardBalance,
  type DailyMealRecord,
  type DepositEntry,
  type Member,
  type MonthBills,
} from "@/lib/mess";
import type { AuditCategory } from "@/lib/audit-log-types";
import { isSuperAdminEmail } from "@/lib/roles";
import {
  sendDepositReceiptEmails,
  type EmailDeliveryResult,
} from "@/lib/email";
import { apiResponse, withApiObservability } from "@/lib/observability";
import { consumeRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { createIdempotencyKey, withIdempotency } from "@/lib/idempotency";

export const runtime = "nodejs";

const MONTH_KEY_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
const CARRY_FORWARD_CHUNK_SIZE = 400;
const MESS_ACTION_RATE_LIMIT = 120;
const MESS_ACTION_RATE_WINDOW_MS = 15 * 60 * 1000;
const MEMBER_DIRECTORY_CACHE_TTL_MS = 30_000;
const DEPOSIT_BALANCE_LOOKUP_TIMEOUT_MS = 1_000;
const DEPOSIT_EMAIL_TIMEOUT_MS = 5_000;
const OPERATIONAL_ACTIONS = new Set([
  "saveDailyMeals",
  "deleteDailyMeals",
  "addBazarEntry",
  "updateBazarEntry",
  "deleteBazarEntry",
  "addDepositEntry",
  "updateDepositEntry",
  "deleteDepositEntry",
  "updateFixedCosts",
  "updateBillField",
  "applyCarryForwardBalances",
  "createActivityLog",
  "createAuditLog",
]);
const SUPER_ADMIN_ACTIONS = new Set([
  "manageMembers",
  "deleteMember",
  "syncMemberClaims",
  "updateUserEmail",
  "setMembers",
  "deleteActivityLog",
]);

type JsonRecord = Record<string, unknown>;

interface ServerMember {
  id: string;
  name: string;
  email: string;
  active: boolean;
  role: string;
}

interface ActionMetadata {
  action: string;
  category: AuditCategory;
  details: string;
  summary: string;
  monthKey: string;
  activityId?: string;
  writeActivity?: boolean;
  writeAudit?: boolean;
}

interface Actor {
  email: string;
  name: string;
}

interface MemberDirectory {
  settings: JsonRecord | undefined;
  members: ServerMember[];
  directoryExists: boolean;
}

let memberDirectoryCache: { value: MemberDirectory; expiresAt: number } | null = null;
let memberDirectoryLoad: Promise<MemberDirectory> | null = null;
let memberDirectoryCacheVersion = 0;

class MessActionError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "MessActionError";
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredRecord(value: unknown, label: string): JsonRecord {
  if (!isRecord(value)) {
    throw new MessActionError(`A valid ${label} is required.`, 400);
  }
  return value;
}

function requiredString(
  value: unknown,
  label: string,
  maximumLength = 500
): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maximumLength) {
    throw new MessActionError(`A valid ${label} is required.`, 400);
  }
  return value.trim();
}

function optionalString(value: unknown, label: string, maximumLength = 500): string {
  if (typeof value === "undefined" || value === null) return "";
  if (typeof value !== "string" || value.length > maximumLength) {
    throw new MessActionError(`A valid ${label} is required.`, 400);
  }
  return value.trim();
}

function requiredMonthKey(value: unknown): string {
  const monthKey = requiredString(value, "month", 7);
  if (!MONTH_KEY_PATTERN.test(monthKey)) {
    throw new MessActionError("A valid month is required.", 400);
  }
  return monthKey;
}

function requiredEntryDate(value: unknown, monthKey: string): string {
  const date = requiredString(value, "date", 10);
  const parsedDate = new Date(`${date}T00:00:00.000Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    date.slice(0, 7) !== monthKey ||
    Number.isNaN(parsedDate.getTime()) ||
    parsedDate.toISOString().slice(0, 10) !== date
  ) {
    throw new MessActionError("The date must be valid and within the selected month.", 400);
  }
  return date;
}

function requiredDocumentId(value: unknown, label: string): string {
  const id = requiredString(value, label, 1500);
  if (id.includes("/")) {
    throw new MessActionError(`A valid ${label} is required.`, 400);
  }
  return id;
}

function requiredNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new MessActionError(`A valid ${label} is required.`, 400);
  }
  return value;
}

function requiredMoneyAmount(value: unknown, label: string): number {
  const amount = Math.round(requiredNumber(value, label) * 100) / 100;
  if (!Number.isFinite(amount)) {
    throw new MessActionError(`A valid ${label} is required.`, 400);
  }
  return amount;
}

function optionalText(value: unknown, label: string, maximumLength = 500): string {
  if (typeof value === "undefined" || value === null) return "";
  if (typeof value !== "string" || value.length > maximumLength) {
    throw new MessActionError(`A valid ${label} is required.`, 400);
  }
  return value;
}

function normalizeBuyerIds(entry: JsonRecord): string[] {
  const candidateIds = Array.isArray(entry.buyerIds)
    ? entry.buyerIds
    : typeof entry.buyerId === "string"
      ? [entry.buyerId]
      : [];
  const ids = [...new Set(candidateIds
    .filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
    .map((id) => requiredDocumentId(id, "buyer ID")))];
  if (ids.length > 100) {
    throw new MessActionError("Too many bazar buyers were selected.", 400);
  }
  return ids;
}

function parseDirectoryMembers(value: unknown, names?: unknown): ServerMember[] {
  const entries = Array.isArray(value)
    ? value.map((member, index) => [`member-${index + 1}`, member] as const)
    : isRecord(value)
      ? Object.entries(value)
      : [];

  if (entries.length === 0 && Array.isArray(names)) {
    return names.map((name, index) => ({
      id: `member-${index + 1}`,
      name: typeof name === "string" ? name : `Member ${index + 1}`,
      email: "",
      active: true,
      role: "",
    }));
  }

  return entries.filter((entry) => isRecord(entry[1])).map(([key, member]) => {
    const data = member as JsonRecord;
    const role = typeof data.role === "string" ? data.role.trim().toLowerCase() : "";
    const status = typeof data.status === "string" ? data.status : "active";
    return {
      id: typeof data.id === "string" ? data.id : key,
      name: typeof data.name === "string" ? data.name : "",
      email: normalizeEmail(data.email) || (key.includes("@") ? normalizeEmail(key) : ""),
      active: status !== "inactive" && status !== "removed" &&
        data.active !== false && data.isBlocked !== true && data.isRemoved !== true,
      role,
    };
  });
}

function invalidateMemberDirectoryCache(): void {
  memberDirectoryCacheVersion += 1;
  memberDirectoryCache = null;
  memberDirectoryLoad = null;
}

async function getMemberDirectory(firestore: Firestore): Promise<MemberDirectory> {
  const now = Date.now();
  if (memberDirectoryCache && memberDirectoryCache.expiresAt > now) {
    return memberDirectoryCache.value;
  }
  if (memberDirectoryLoad) return memberDirectoryLoad;

  const cacheVersion = memberDirectoryCacheVersion;
  const load = (async () => {
    const snapshot = await firestore.doc("settings/members").get();
    const settings = snapshot.data() as JsonRecord | undefined;
    const value = {
      settings,
      members: parseDirectoryMembers(settings?.members, settings?.names),
      directoryExists: snapshot.exists,
    };
    if (cacheVersion === memberDirectoryCacheVersion) {
      memberDirectoryCache = {
        value,
        expiresAt: Date.now() + MEMBER_DIRECTORY_CACHE_TTL_MS,
      };
    }
    return value;
  })();
  memberDirectoryLoad = load;
  try {
    return await load;
  } finally {
    if (memberDirectoryLoad === load) memberDirectoryLoad = null;
  }
}

async function getCurrentMemberBalance(
  firestore: Firestore,
  monthKey: string,
  members: ServerMember[],
  memberId: string,
  memberName: string
): Promise<number | null> {
  const [monthSnapshot, mealsSnapshot, bazarSnapshot, depositsSnapshot] = await Promise.all([
    firestore.doc(`months/${monthKey}`).get(),
    firestore.collection(`months/${monthKey}/dailyMeals`).get(),
    firestore.collection(`months/${monthKey}/bazar`).get(),
    firestore.collection(`months/${monthKey}/deposits`).get(),
  ]);
  const month = monthSnapshot.data();
  const dataMembers: Member[] = members.map((member) => ({
    ...member,
    status: member.active ? "active" : "inactive",
    isAdmin: member.role === "admin" || member.role === "super_admin",
  }));
  const stats = calculateMessStats(
    mealsSnapshot.docs.map((snapshot) => snapshot.data() as DailyMealRecord),
    bazarSnapshot.docs.map((snapshot) => ({ id: snapshot.id, ...snapshot.data() }) as BazarEntry),
    depositsSnapshot.docs.map((snapshot) => ({ id: snapshot.id, ...snapshot.data() }) as DepositEntry),
    {
      houseRent: typeof month?.houseRent === "number" ? month.houseRent : 0,
      buaBill: typeof month?.buaBill === "number" ? month.buaBill : 0,
      otherBills: typeof month?.otherBills === "number" ? month.otherBills : 0,
      otherBillsDescription: typeof month?.otherBillsDescription === "string"
        ? month.otherBillsDescription
        : "",
    } satisfies MonthBills,
    dataMembers
  );
  return stats.members.find((member) =>
    member.id === memberId || member.name === memberName
  )?.finalBalance ?? null;
}

function isAdminFromDirectory(
  email: string,
  settings: JsonRecord | undefined,
  members: ServerMember[]
): boolean {
  const adminEmails = Array.isArray(settings?.adminEmails)
    ? settings.adminEmails.map(normalizeEmail)
    : [];
  return adminEmails.includes(email) || members.some((member) =>
    member.email === email &&
    member.active &&
    member.role === "admin"
  );
}

function validateMemberIds(
  memberIds: string[],
  members: ServerMember[],
  directoryExists: boolean
): void {
  if (!directoryExists) return;
  const knownIds = new Set(members.map((member) => member.id));
  if (memberIds.some((memberId) => !knownIds.has(memberId))) {
    throw new MessActionError(
      "One or more selected members no longer exist. Refresh the dashboard and try again.",
      409
    );
  }
}

function validateDepositMember(
  entry: { memberId: string; memberName: string },
  members: ServerMember[],
  directoryExists: boolean
): void {
  if (!directoryExists) return;
  const exists = entry.memberId
    ? members.some((member) => member.id === entry.memberId)
    : members.some((member) => member.name === entry.memberName);
  if (!exists) {
    throw new MessActionError(
      "The selected deposit member no longer exists. Refresh the dashboard and try again.",
      409
    );
  }
}

async function writeWithLogs(
  firestore: Firestore,
  actor: Actor,
  metadata: ActionMetadata,
  write: (transaction: Transaction) => Promise<unknown> | unknown,
  afterPrimaryWrite?: () => Promise<void> | void
): Promise<void> {
  await firestore.runTransaction(async (transaction) => {
    await write(transaction);
  });
  await afterPrimaryWrite?.();
  after(async () => {
    try {
      await writeActionLogs(firestore, actor, metadata);
    } catch (error: unknown) {
      const code = isRecord(error) && typeof error.code === "string" ? error.code : "unknown";
      console.error("Could not write action logs after the primary update.", {
        action: metadata.action,
        code,
      });
    }
  });
}

async function writeActionLogs(
  firestore: Firestore,
  actor: Actor,
  metadata: ActionMetadata
): Promise<void> {
  const writes: Promise<unknown>[] = [];
  if (metadata.writeActivity !== false) {
    const activityRef = metadata.activityId
      ? firestore.collection("activity_logs").doc(metadata.activityId)
      : firestore.collection("activity_logs").doc();
    writes.push(activityRef.create({
      id: activityRef.id,
      action: metadata.action.trim().slice(0, 120) || "Activity",
      details: metadata.details.trim().slice(0, 2000) || "No details provided.",
      performedBy: actor.email,
      timestamp: new Date().toISOString(),
    }));
  }
  if (metadata.writeAudit !== false) {
    const auditRef = firestore.collection("audit_logs").doc();
    writes.push(auditRef.create({
      action: metadata.action.trim().slice(0, 80),
      category: metadata.category,
      actorEmail: actor.email,
      actorName: actor.name.slice(0, 120),
      summary: metadata.summary.trim().slice(0, 500),
      monthKey: metadata.monthKey,
      createdAt: FieldValue.serverTimestamp(),
    }));
  }
  const results = await Promise.allSettled(writes);
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length > 0) {
    const firstError = failures[0].status === "rejected" ? failures[0].reason : undefined;
    throw firstError ?? new Error("One or more action logs could not be written.");
  }
}

function makeMetadata(
  action: string,
  category: AuditCategory,
  monthKey: string,
  details: string,
  summary: string
): ActionMetadata {
  return { action, category, monthKey, details, summary };
}

async function applyCarryForward(
  firestore: Firestore,
  actor: Actor,
  payload: JsonRecord,
  members: ServerMember[],
  directoryExists: boolean
): Promise<CarryForwardBalance[]> {
  const sourceMonthKey = requiredMonthKey(payload.sourceMonthKey);
  const targetMonthKey = requiredMonthKey(payload.targetMonthKey);
  if (getPreviousMonthKey(targetMonthKey) !== sourceMonthKey) {
    throw new MessActionError(
      "Carry-forward must use the immediately previous calendar month.",
      400
    );
  }
  if (!Array.isArray(payload.selectedBalances)) {
    throw new MessActionError("Select at least one valid balance.", 400);
  }

  const seenIds = new Set<string>();
  const balances = payload.selectedBalances.map((candidate): CarryForwardBalance => {
    const value = requiredRecord(candidate, "carry-forward balance");
    const memberId = requiredDocumentId(value.memberId, "member ID");
    const memberName = requiredString(value.memberName, "member name", 120);
    const amount = Math.round(requiredNumber(value.amount, "balance amount") * 100) / 100;
    if (
      !Number.isFinite(amount) ||
      Math.abs(amount) < 0.01 ||
      (value.kind !== "credit" && value.kind !== "due") ||
      (value.kind === "credit" && amount <= 0) ||
      (value.kind === "due" && amount >= 0) ||
      seenIds.has(memberId)
    ) {
      throw new MessActionError("One or more carry-forward balances are invalid.", 400);
    }
    seenIds.add(memberId);
    return { memberId, memberName, amount, kind: value.kind };
  });

  const activeMembers = new Map(
    members.filter((member) => member.active).map((member) => [member.id, member])
  );
  const sourceMonthLabel = formatMonthLabel(sourceMonthKey);
  const targetDate = `${targetMonthKey}-01`;
  const createdBalances: CarryForwardBalance[] = [];
  const carryForwardCreatedAtBase = Date.now() - balances.length;

  for (let offset = 0; offset < balances.length; offset += CARRY_FORWARD_CHUNK_SIZE) {
    const chunk = balances.slice(offset, offset + CARRY_FORWARD_CHUNK_SIZE);
    const createdChunk = await firestore.runTransaction(async (transaction) => {
      const entries = chunk.map((balance) => {
        const member = activeMembers.get(balance.memberId);
        if (directoryExists && !member) {
          throw new MessActionError(
            `${balance.memberName} is no longer an active member. Refresh the preview and try again.`,
            409
          );
        }
        const entryId = `cf_${sourceMonthKey}_${encodeURIComponent(balance.memberId)}`;
        return {
          balance,
          member,
          ref: firestore.doc(`months/${targetMonthKey}/deposits/${entryId}`),
        };
      });
      const snapshots = await Promise.all(entries.map(({ ref }) => transaction.get(ref)));
      const toCreate = entries.filter((_, index) => !snapshots[index].exists);
      for (const [index, { balance, member, ref }] of toCreate.entries()) {
        transaction.create(ref, {
          memberId: member?.id ?? balance.memberId,
          memberName: member?.name || balance.memberName,
          amount: balance.amount,
          date: targetDate,
          createdAt: carryForwardCreatedAtBase + offset + index,
          note: `Carry forward from ${sourceMonthLabel}`,
          carryForwardFrom: sourceMonthKey,
        });
      }

      return toCreate.map(({ balance }) => balance);
    });
    createdBalances.push(...createdChunk);
    if (createdChunk.length > 0) {
      const credit = createdChunk
        .filter((balance) => balance.amount > 0)
        .reduce((sum, balance) => sum + balance.amount, 0);
      const due = createdChunk
        .filter((balance) => balance.amount < 0)
        .reduce((sum, balance) => sum + Math.abs(balance.amount), 0);
      const metadata = makeMetadata(
        "Carry-forward balance applied",
        "deposits",
        targetMonthKey,
        `Carried forward ${createdChunk.length} balance(s) from ${sourceMonthLabel} to ${formatMonthLabel(targetMonthKey)}.`,
        `Carried forward ${createdChunk.length} member balance(s) (Credit: ৳${formatCurrency(credit)}, Due: ৳${formatCurrency(due)}).`
      );
      after(async () => {
        try {
          await writeActionLogs(firestore, actor, metadata);
        } catch (error) {
          const code = isRecord(error) && typeof error.code === "string" ? error.code : "unknown";
          console.error("Could not write carry-forward logs after the primary update.", { code });
        }
      });
    }
  }

  return createdBalances;
}

function validateMealData(meals: unknown): JsonRecord {
  const mealMap = requiredRecord(meals, "meal selection");
  if (Object.keys(mealMap).length > 500) {
    throw new MessActionError("Too many members were selected.", 400);
  }
  for (const [memberId, mealValue] of Object.entries(mealMap)) {
    requiredDocumentId(memberId, "member ID");
    const values = requiredRecord(mealValue, "member meal selection");
    for (const mealType of ["breakfast", "lunch", "dinner"]) {
      const amount = requiredNumber(values[mealType], `${mealType} meal count`);
      if (amount < 0 || amount > 100) {
        throw new MessActionError("Meal counts are invalid.", 400);
      }
    }
  }
  return mealMap;
}

function validateBills(value: unknown): {
  houseRent: number;
  buaBill: number;
  otherBills: number;
  otherBillsDescription: string;
} {
  const bills = requiredRecord(value, "fixed-cost details");
  const houseRent = requiredMoneyAmount(bills.houseRent, "house rent");
  const buaBill = requiredMoneyAmount(bills.buaBill, "Bua bill");
  const otherBills = requiredMoneyAmount(bills.otherBills, "other bills");
  if ([houseRent, buaBill, otherBills].some((amount) => amount < 0)) {
    throw new MessActionError("Bill amounts cannot be negative.", 400);
  }
  return {
    houseRent,
    buaBill,
    otherBills,
    otherBillsDescription: optionalString(
      bills.otherBillsDescription,
      "other bills description",
      500
    ),
  };
}

async function runOperationalAction(
  firestore: Firestore,
  actor: Actor,
  action: string,
  payload: JsonRecord,
  members: ServerMember[],
  directoryExists: boolean
): Promise<unknown> {
  if (action === "applyCarryForwardBalances") {
    return applyCarryForward(firestore, actor, payload, members, directoryExists);
  }

  const monthKey = requiredMonthKey(payload.monthKey);
  let metadata: ActionMetadata;
  let write: (transaction: Transaction) => Promise<unknown> | unknown;
  let afterPrimaryWrite: (() => void) | undefined;

  switch (action) {
    case "saveDailyMeals": {
      const record = requiredRecord(payload.record, "daily meal record");
      const date = requiredEntryDate(record.date, monthKey);
      const meals = validateMealData(record.meals);
      validateMemberIds(Object.keys(meals), members, directoryExists);
      metadata = makeMetadata(
        "Meal Entry Saved",
        "meals",
        monthKey,
        `Saved meal entries for ${date}.`,
        `Saved meal entries for ${date} across ${Object.keys(meals).length} member(s).`
      );
      write = (transaction) => transaction.set(
        firestore.doc(`months/${monthKey}/dailyMeals/${date}`),
        { date, meals },
        { merge: true }
      );
      break;
    }
    case "deleteDailyMeals": {
      const date = requiredEntryDate(payload.date, monthKey);
      metadata = makeMetadata(
        "Meal Entry Deleted",
        "meals",
        monthKey,
        `Deleted meal entries for ${date}.`,
        `Deleted meal entries for ${date}.`
      );
      write = (transaction) => transaction.delete(
        firestore.doc(`months/${monthKey}/dailyMeals/${date}`)
      );
      break;
    }
    case "addBazarEntry":
    case "updateBazarEntry": {
      const entry = requiredRecord(payload.entry, "bazar entry");
      const date = requiredEntryDate(entry.date, monthKey);
      const amount = requiredMoneyAmount(entry.amount, "amount");
      if (amount <= 0) {
        throw new MessActionError("Amounts must be greater than zero.", 400);
      }
      const description = optionalText(entry.description, "description", 500);
      const buyerIds = normalizeBuyerIds(entry);
      validateMemberIds(buyerIds, members, directoryExists);
      const isUpdate = action === "updateBazarEntry";
      const entryId = isUpdate
        ? requiredDocumentId(payload.id, "bazar entry ID")
        : payload.id === undefined
          ? firestore.collection(`months/${monthKey}/bazar`).doc().id
          : requiredDocumentId(payload.id, "bazar entry ID");
      metadata = makeMetadata(
        isUpdate ? "Bazar Entry Updated" : "Bazar Entry Added",
        "bazar",
        monthKey,
        `${isUpdate ? "Updated" : "Added"} a bazar entry of ৳${formatCurrency(amount)} for ${date}${description ? ` — ${description}` : ""}.`,
        `${isUpdate ? "Updated" : "Added"} a bazar entry of ৳${formatCurrency(amount)} for ${date}${description ? `: ${description}` : ""}.`
      );
      const ref = firestore.doc(`months/${monthKey}/bazar/${entryId}`);
      const createdAt = Date.now();
      const document = {
        date,
        amount,
        description,
        buyerIds,
        buyerId: buyerIds[0] ?? null,
      };
      write = isUpdate
        ? async (transaction) => {
            const existing = await transaction.get(ref);
            if (!existing.exists) {
              throw new MessActionError("This bazar entry no longer exists.", 404);
            }
            const originalCreatedAt = getTimestampMillis(existing.get("createdAt"));
            transaction.update(ref, {
              ...document,
              ...(originalCreatedAt === undefined ? {} : { createdAt: originalCreatedAt }),
              updatedAt: Date.now(),
            });
          }
        : (transaction) => transaction.create(ref, { ...document, createdAt });
      break;
    }
    case "deleteBazarEntry": {
      const entryId = requiredDocumentId(payload.id, "bazar entry ID");
      metadata = makeMetadata(
        "Bazar Entry Deleted",
        "bazar",
        monthKey,
        `Deleted a bazar entry from ${monthKey}.`,
        `Deleted a bazar entry from ${monthKey}.`
      );
      write = (transaction) => transaction.delete(
        firestore.doc(`months/${monthKey}/bazar/${entryId}`)
      );
      break;
    }
    case "addDepositEntry":
    case "updateDepositEntry": {
      const entry = requiredRecord(payload.entry, "deposit entry");
      const date = requiredEntryDate(entry.date, monthKey);
      const amount = requiredMoneyAmount(entry.amount, "amount");
      if (amount <= 0) {
        throw new MessActionError("Amounts must be greater than zero.", 400);
      }
      const memberId = typeof entry.memberId === "string"
        ? entry.memberId.trim()
        : "";
      const memberName = requiredString(entry.memberName, "member name", 120);
      validateDepositMember({ memberId, memberName }, members, directoryExists);
      const note = optionalText(entry.note, "deposit note", 500);
      const isUpdate = action === "updateDepositEntry";
      const entryId = isUpdate
        ? requiredDocumentId(payload.id, "deposit entry ID")
        : payload.id === undefined
          ? firestore.collection(`months/${monthKey}/deposits`).doc().id
          : requiredDocumentId(payload.id, "deposit entry ID");
      metadata = makeMetadata(
        isUpdate ? "Deposit Updated" : "Deposit Added",
        "deposits",
        monthKey,
        `${isUpdate ? "Updated" : "Added"} a deposit of ৳${formatCurrency(amount)} for ${memberName} on ${date}.`,
        `${isUpdate ? "Updated" : "Added"} a deposit of ৳${formatCurrency(amount)} for ${memberName} on ${date}${note ? `: ${note}` : ""}.`
      );
      const ref = firestore.doc(`months/${monthKey}/deposits/${entryId}`);
      const createdAt = Date.now();
      const document = {
        ...(memberId ? { memberId } : {}),
        memberName,
        amount,
        date,
        note,
      };
      write = isUpdate
        ? async (transaction) => {
            const existing = await transaction.get(ref);
            if (!existing.exists) {
              throw new MessActionError("This deposit entry no longer exists.", 404);
            }
            const originalCreatedAt = getTimestampMillis(existing.get("createdAt"));
            transaction.update(ref, {
              ...document,
              ...(originalCreatedAt === undefined ? {} : { createdAt: originalCreatedAt }),
              updatedAt: Date.now(),
            });
          }
        : (transaction) => transaction.create(ref, { ...document, createdAt });
      if (!isUpdate) {
        afterPrimaryWrite = async () => {
          const emailDeadline = Date.now() + DEPOSIT_EMAIL_TIMEOUT_MS;
          const recipients = members
            .filter((member) => member.active)
            .map((member) => member.email.trim().toLowerCase())
            .filter((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
          const uniqueRecipients = [...new Set(recipients)];
          if (uniqueRecipients.length === 0) {
            console.warn("Deposit receipt emails were not sent because no active member has a valid email address.");
            return;
          }
          let balanceTimeoutId: ReturnType<typeof setTimeout> | undefined;
          const currentBalance = await Promise.race([
            getCurrentMemberBalance(
              firestore,
              monthKey,
              members,
              memberId,
              memberName
            ).catch((error) => {
              const code = isRecord(error) && typeof error.code === "string" ? error.code : "unknown";
              console.error("Could not calculate the balance for a deposit receipt.", { code });
              return null;
            }),
            new Promise<null>((resolve) => {
              balanceTimeoutId = setTimeout(() => {
                console.warn("Deposit receipt balance lookup exceeded its 1-second limit.");
                resolve(null);
              }, DEPOSIT_BALANCE_LOOKUP_TIMEOUT_MS);
            }),
          ]);
          if (balanceTimeoutId) clearTimeout(balanceTimeoutId);

          const sendPromise = sendDepositReceiptEmails(uniqueRecipients, {
            memberName,
            amount,
            date,
            note,
            currentBalance,
            recordedBy: actor.name,
          });
          let timeoutId: ReturnType<typeof setTimeout> | undefined;
          const timeoutPromise = new Promise<EmailDeliveryResult>((resolve) => {
            timeoutId = setTimeout(
              () => resolve({
                attempted: uniqueRecipients.length,
                sent: 0,
                failed: uniqueRecipients.length,
                errors: [{
                  recipient: null,
                  code: "SMTP_SEND_TIMEOUT",
                  responseCode: null,
                  command: null,
                  message: "Deposit receipt delivery exceeded the 5-second request limit.",
                }],
              }),
              Math.max(0, emailDeadline - Date.now())
            );
          });
          let delivery: EmailDeliveryResult;
          try {
            delivery = await Promise.race([sendPromise, timeoutPromise]);
          } catch (error) {
            const code = isRecord(error) && typeof error.code === "string" ? error.code : "unknown";
            console.error("Deposit receipt email delivery could not be completed.", { code });
            return;
          } finally {
            if (timeoutId) clearTimeout(timeoutId);
          }
          if (delivery.failed > 0) {
            console.error("Deposit receipt emails were not delivered to all active members.", {
              attempted: delivery.attempted,
              sent: delivery.sent,
              failed: delivery.failed,
              errors: delivery.errors,
            });
          }
        };
      }
      break;
    }
    case "deleteDepositEntry": {
      const entryId = requiredDocumentId(payload.id, "deposit entry ID");
      metadata = makeMetadata(
        "Deposit Deleted",
        "deposits",
        monthKey,
        `Deleted a deposit entry from ${monthKey}.`,
        `Deleted a deposit entry from ${monthKey}.`
      );
      write = (transaction) => transaction.delete(
        firestore.doc(`months/${monthKey}/deposits/${entryId}`)
      );
      break;
    }
    case "updateFixedCosts": {
      const bills = validateBills(payload.bills);
      metadata = makeMetadata(
        "Fixed costs updated",
        "fixed_costs",
        monthKey,
        `Updated monthly fixed costs for ${monthKey}.`,
        `Updated monthly fixed costs for ${monthKey}: Rent ৳${bills.houseRent}, Bua ৳${bills.buaBill}, Other Bills ৳${bills.otherBills}.`
      );
      write = (transaction) => transaction.set(
        firestore.doc(`months/${monthKey}`),
        bills,
        { merge: true }
      );
      break;
    }
    case "updateBillField": {
      const field = payload.field;
      if (field !== "houseRent" && field !== "buaBill" && field !== "otherBills") {
        throw new MessActionError("A valid fixed-cost field is required.", 400);
      }
      const value = requiredMoneyAmount(payload.value, "bill amount");
      if (value < 0) {
        throw new MessActionError("Bill amounts cannot be negative.", 400);
      }
      const labels: Record<BillField, string> = {
        houseRent: "House Rent",
        buaBill: "Bua Bill",
        otherBills: "Other Bills",
      };
      metadata = makeMetadata(
        `${labels[field]} updated`,
        "fixed_costs",
        monthKey,
        `${labels[field]} was set to ৳${formatCurrency(value)} for ${monthKey}.`,
        `${labels[field]} was set to ৳${formatCurrency(value)} for ${monthKey}.`
      );
      write = (transaction) => transaction.set(
        firestore.doc(`months/${monthKey}`),
        { [field]: value },
        { merge: true }
      );
      break;
    }
    case "createActivityLog": {
      const eventAction = requiredString(payload.action, "activity action", 120);
      const details = requiredString(payload.details, "activity details", 2000);
      const category = payload.category;
      if (
        category !== "meals" &&
        category !== "bazar" &&
        category !== "deposits" &&
        category !== "fixed_costs" &&
        category !== "members"
      ) {
        throw new MessActionError("A valid activity category is required.", 400);
      }
      metadata = makeMetadata(
        eventAction,
        category,
        monthKey,
        details,
        details
      );
      metadata.activityId = requiredDocumentId(payload.id, "activity log ID");
      write = () => undefined;
      break;
    }
    case "createAuditLog": {
      const eventAction = requiredString(payload.action, "audit action", 80);
      const summary = requiredString(payload.summary, "audit summary", 500);
      const category = payload.category;
      if (
        category !== "meals" &&
        category !== "bazar" &&
        category !== "deposits" &&
        category !== "fixed_costs" &&
        category !== "members"
      ) {
        throw new MessActionError("A valid audit category is required.", 400);
      }
      metadata = makeMetadata(eventAction, category, monthKey, summary, summary);
      metadata.writeActivity = false;
      write = () => undefined;
      break;
    }
    default:
      throw new MessActionError("The requested action is not supported.", 400);
  }

  return writeWithLogs(firestore, actor, metadata, write, afterPrimaryWrite);
}

function delegatedRequest(
  request: Request,
  path: string,
  token: string,
  payload: unknown
): Request {
  const headers = new Headers({
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  });
  const incomingIdempotencyKey = request.headers.get("x-idempotency-key")?.trim();
  headers.set("X-Idempotency-Key", incomingIdempotencyKey || createIdempotencyKey());
  return new Request(new URL(path, request.url), {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
}

export async function POST(request: Request): Promise<Response> {
  return withApiObservability(request, "/api/mess-actions", async () => {
    const authorization = request.headers.get("authorization") ?? "";
    const token = authorization.startsWith("Bearer ")
      ? authorization.slice(7).trim()
      : "";
    if (!token) {
      return apiResponse(
        { ok: false, error: "A valid Firebase sign-in token is required." },
        401,
        "authorization"
      );
    }

    let decodedToken: Awaited<ReturnType<ReturnType<typeof getAdminAuth>["verifyIdToken"]>>;
    try {
      decodedToken = await getAdminAuth().verifyIdToken(token);
    } catch (error) {
      return isInvalidIdTokenError(error)
        ? apiResponse({ ok: false, error: "The sign-in token is invalid or expired." }, 401, "token-verification")
        : apiResponse({ ok: false, error: "Could not verify the sign-in token. Try again." }, 503, "token-verification");
    }

    const callerEmail = normalizeEmail(decodedToken.email);
    const superAdmin = isSuperAdminEmail(callerEmail);
    if (!callerEmail || (!superAdmin && decodedToken.email_verified !== true)) {
      return apiResponse({ ok: false, error: "A verified account is required." }, 403, "account-validation");
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiResponse({ ok: false, error: "A valid JSON request body is required." }, 400, "body-parsing");
    }
    if (!isRecord(body) || typeof body.action !== "string") {
      return apiResponse({ ok: false, error: "A valid action is required." }, 400, "input-validation");
    }
    const action = body.action.trim();
    const payload = isRecord(body.payload) ? body.payload : {};

    let firestore: Firestore;
    try {
      firestore = getAdminFirestore();
    } catch {
      return apiResponse({ ok: false, error: "The data service is temporarily unavailable." }, 503, "firestore-initialization");
    }

    let directory: MemberDirectory;
    try {
      directory = await getMemberDirectory(firestore);
    } catch {
      return apiResponse({ ok: false, error: "Could not load the member access directory." }, 503, "member-directory");
    }
    const { settings, members, directoryExists } = directory;
    const admin = isAdminFromDirectory(callerEmail, settings, members);
    if (!superAdmin && !admin) {
      return apiResponse({ ok: false, error: "This account is read-only." }, 403, "authorization");
    }

    if (!superAdmin && !OPERATIONAL_ACTIONS.has(action)) {
      return apiResponse(
        { ok: false, error: "Only the Super Admin can manage members or user access." },
        403,
        "authorization"
      );
    }

    const limit = consumeRateLimit(`mess-actions:${decodedToken.uid}`, {
      limit: MESS_ACTION_RATE_LIMIT,
      windowMs: MESS_ACTION_RATE_WINDOW_MS,
    });
    if (!limit.allowed) {
      return rateLimitResponse(limit.retryAfterSeconds, "Mess updates are temporarily limited.");
    }

    if (SUPER_ADMIN_ACTIONS.has(action)) {
      try {
        const path = action === "manageMembers"
          ? "/api/manage-members"
          : action === "deleteMember"
            ? "/api/delete-member"
            : action === "syncMemberClaims"
              ? "/api/auth/claims"
              : null;
        if (path) {
          const handler = action === "manageMembers"
            ? manageMembers
            : action === "deleteMember"
              ? deleteMember
              : syncMemberClaims;
          const response = await handler(delegatedRequest(request, path, token, payload));
          if (action === "manageMembers" || action === "deleteMember") {
            invalidateMemberDirectoryCache();
          }
          return response;
        }

        if (action === "updateUserEmail") {
          const userDocId = requiredDocumentId(payload.userDocId, "user ID");
          const email = requiredString(payload.email, "email", 254);
          const hasName = Object.prototype.hasOwnProperty.call(payload, "name");
          const name = optionalString(payload.name, "name", 120);
          const metadata = makeMetadata(
            "User profile updated",
            "members",
            formatMonthKey(new Date()),
            `Updated user profile ${userDocId}.`,
            `Updated the profile for ${email}.`
          );
          await writeWithLogs(firestore, { email: callerEmail, name: callerEmail }, metadata, (transaction) => {
            const userRef = firestore.doc(`users/${userDocId}`);
            transaction.set(userRef, { email, ...(hasName ? { name } : {}) }, { merge: true });
          });
          invalidateMemberDirectoryCache();
          return apiResponse({ ok: true }, 200, "complete");
        }

        if (action === "setMembers") {
          if (!Array.isArray(payload.members)) {
            return apiResponse({ ok: false, error: "A valid member list is required." }, 400, "input-validation");
          }
          const normalizedMembers = payload.members.map((candidate) => {
            if (!isRecord(candidate)) {
              throw new MessActionError("A valid member record is required.", 400);
            }
            return candidate;
          });
          const activeEmails = [...new Set(normalizedMembers
            .filter((member) => member.active !== false && member.status !== "inactive" && member.status !== "removed")
            .map((member) => normalizeEmail(member.email))
            .filter(Boolean))].sort();
          const adminEmails = [...new Set(normalizedMembers
            .filter((member) =>
              member.active !== false &&
              member.status !== "inactive" &&
              member.status !== "removed" &&
              (member.isAdmin === true || member.role === "admin" || member.role === "super_admin")
            )
            .map((member) => normalizeEmail(member.email))
            .filter(Boolean))].sort();
          const metadata = makeMetadata(
            "Member directory updated",
            "members",
            formatMonthKey(new Date()),
            "Replaced the member directory.",
            `Updated the member directory with ${normalizedMembers.length} member(s).`
          );
          await writeWithLogs(firestore, { email: callerEmail, name: callerEmail }, metadata, (transaction) => {
            transaction.set(firestore.doc("settings/members"), {
              members: normalizedMembers,
              activeEmails,
              adminEmails,
            });
          });
          invalidateMemberDirectoryCache();
          return apiResponse({ ok: true }, 200, "complete");
        }

        if (action === "deleteActivityLog") {
          const logId = requiredDocumentId(payload.logId, "activity log ID");
          const metadata = makeMetadata(
            "Activity log deleted",
            "members",
            formatMonthKey(new Date()),
            `Deleted activity log ${logId}.`,
            `Deleted activity log ${logId}.`
          );
          await writeWithLogs(firestore, { email: callerEmail, name: callerEmail }, metadata, (transaction) => {
            transaction.delete(firestore.doc(`activity_logs/${logId}`));
          });
          return apiResponse({ ok: true }, 200, "complete");
        }
      } catch (error) {
        if (error instanceof MessActionError) {
          return apiResponse({ ok: false, error: error.message }, error.status, "action-validation");
        }
        const code = isRecord(error) && typeof error.code === "string" ? error.code : "unknown";
        console.error("Could not complete the Super Admin action.", { action, code });
        return apiResponse(
          { ok: false, error: "The update could not be completed. Refresh and try again." },
          500,
          "action-write"
        );
      }
    }

    if (!OPERATIONAL_ACTIONS.has(action)) {
      return apiResponse({ ok: false, error: "The requested action is not supported." }, 400, "input-validation");
    }

    const actor: Actor = {
      email: callerEmail,
      name: typeof decodedToken.name === "string" && decodedToken.name.trim()
        ? decodedToken.name.trim().slice(0, 120)
        : callerEmail,
    };

    return withIdempotency(request, `mess-actions:${decodedToken.uid}`, async () => {
      try {
        const result = await runOperationalAction(
          firestore,
          actor,
          action,
          payload,
          members,
          directoryExists
        );
        return apiResponse({ ok: true, result }, 200, "complete");
      } catch (error) {
        if (error instanceof MessActionError) {
          return apiResponse({ ok: false, error: error.message }, error.status, "action-validation");
        }
        const code = isRecord(error) && typeof error.code === "string" ? error.code : "unknown";
        console.error("Could not complete the mess action.", {
          action,
          code,
          uid: decodedToken.uid,
        });
        return apiResponse(
          { ok: false, error: "The update could not be completed. Refresh and try again." },
          500,
          "action-write"
        );
      }
    });
  });
}
