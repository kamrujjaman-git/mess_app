import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  orderBy,
  where,
  Unsubscribe,
} from "firebase/firestore";
import { auth, db } from "./firebase";
import { createIdempotencyKey } from "./idempotency";
import {
  BazarEntry,
  DailyMealRecord,
  DepositEntry,
  MonthBills,
  Member,
  BillField,
  CarryForwardBalance,
  createDefaultMembers,
  createEmptyDailyMeals,
  formatMonthKey,
  getPreviousMonthKey,
  getTimestampMillis,
  getAllowedMemberEmails,
  getActiveMembers,
  isDateOnOrBeforeToday,
  sortByTimestampDescending,
  sortEntriesLatestFirst,
} from "./mess";
import { isSuperAdminEmail } from "./roles";

function monthDoc(monthKey: string) {
  return doc(db, "months", monthKey);
}

function dailyMealsCollection(monthKey: string) {
  return collection(db, "months", monthKey, "dailyMeals");
}

function bazarCollection(monthKey: string) {
  return collection(db, "months", monthKey, "bazar");
}

function depositsCollection(monthKey: string) {
  return collection(db, "months", monthKey, "deposits");
}

const MONTH_KEY_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
export function getCarryForwardDepositId(
  sourceMonthKey: string,
  memberId: string
): string {
  if (!MONTH_KEY_PATTERN.test(sourceMonthKey) || !memberId.trim()) {
    throw new Error("A valid source month and member are required.");
  }
  return `cf_${sourceMonthKey}_${encodeURIComponent(memberId)}`;
}

function assertEntryDate(monthKey: string, date: string): void {
  if (!date.startsWith(`${monthKey}-`) || !isDateOnOrBeforeToday(date)) {
    throw new Error("Entries can only be saved for valid dates in the selected month up to today.");
  }
}

function assertPositiveAmount(amount: number): void {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Amounts must be greater than zero.");
  }
}

function assertNonNegativeAmount(amount: number): void {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error("Bill amounts cannot be negative.");
  }
}

function normalizeEntryTimestamps(data: Record<string, unknown>): Record<string, unknown> {
  const normalized = { ...data };
  for (const field of ["createdAt", "updatedAt"] as const) {
    const timestamp = getTimestampMillis(data[field]);
    delete normalized[field];
    if (timestamp !== undefined) normalized[field] = timestamp;
  }
  return normalized;
}

function parseBazarEntry(id: string, data: Record<string, unknown>): BazarEntry {
  return { ...normalizeEntryTimestamps(data), id } as BazarEntry;
}

function parseDepositEntry(id: string, data: Record<string, unknown>): DepositEntry {
  return { ...normalizeEntryTimestamps(data), id } as DepositEntry;
}

function assertSuperAdmin(): string {
  const user = auth.currentUser;
  const userEmail = user?.email?.trim() ?? "";
  if (!user || !user.emailVerified || !isSuperAdminEmail(userEmail)) {
    throw new Error("Only the Super Admin can delete members.");
  }
  return userEmail;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCarryForwardBalance(value: unknown): value is CarryForwardBalance {
  return isRecord(value) &&
    typeof value.memberId === "string" &&
    typeof value.memberName === "string" &&
    typeof value.amount === "number" &&
    (value.kind === "credit" || value.kind === "due");
}

async function postMessAction(
  action: string,
  payload: Record<string, unknown>
): Promise<unknown> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error("Sign in again before saving changes.");
  }

  const response = await fetch("/api/mess-actions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${await user.getIdToken(false)}`,
      "Content-Type": "application/json",
      "X-Idempotency-Key": createIdempotencyKey(),
    },
    body: JSON.stringify({ action, payload }),
    cache: "no-store",
  });

  let result: unknown;
  try {
    result = await response.json();
  } catch {
    result = null;
  }
  if (!response.ok) {
    throw new Error(
      isRecord(result) && typeof result.error === "string"
        ? result.error
        : "The update could not be completed. Refresh and try again."
    );
  }
  if (!isRecord(result) || result.ok !== true) {
    throw new Error("The update could not be confirmed. Refresh and try again.");
  }
  return result.result;
}

async function postMemberMutation(payload: Record<string, unknown>): Promise<void> {
  await postMessAction("manageMembers", payload);
}

function parseMembers(data: Record<string, unknown> | undefined): Member[] {
  if (!data) return createDefaultMembers();

  const memberRecords = Array.isArray(data.members)
    ? data.members.map((member, index) => [`member-${index + 1}`, member] as const)
    : data.members && typeof data.members === "object"
      ? Object.entries(data.members as Record<string, unknown>)
      : null;

  if (memberRecords) {
    return memberRecords.map(([key, value], index) => {
      const member = value && typeof value === "object" && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {};
      const role = typeof member.role === "string" ? member.role.trim().toLowerCase() : "";
      return {
        id: typeof member.id === "string" ? member.id : key,
        name: String(member.name ?? `Member ${index + 1}`),
        email: String(member.email ?? (key.includes("@") ? key : "")),
        status: member.status === "removed"
          ? "removed"
          : member.status === "inactive" || member.active === false
            ? "inactive"
            : "active",
        active:
          member.active === false
            ? false
            : member.status !== "inactive" && member.status !== "removed",
        isAdmin: member.isAdmin === true || role === "admin" || role === "super_admin",
        isBlocked: member.isBlocked === true,
        isRemoved: member.isRemoved === true || member.status === "removed",
        whatsAppNumber: String(member.whatsAppNumber ?? "").trim(),
        photoURL: typeof member.photoURL === "string" ? member.photoURL : null,
      };
    });
  }

  if (Array.isArray(data.names)) {
    return (data.names as string[]).map((name, i) => ({
      id: `member-${i + 1}`,
      name,
      email: "",
      status: "active" as const,
      active: true,
      isAdmin: false,
      whatsAppNumber: "",
    }));
  }

  return createDefaultMembers();
}

export async function getMembers(): Promise<Member[]> {
  const snap = await getDoc(doc(db, "settings", "members"));
  return parseMembers(snap.exists() ? snap.data() : undefined);
}

export async function getActiveMemberEmails(): Promise<string[]> {
  const members = await getMembers();
  return getAllowedMemberEmails(members);
}

export async function getUserByUid(uid: string): Promise<Member | null> {
  const snap = await getDoc(doc(db, "users", uid));
  if (!snap.exists()) return null;
  const data = snap.data();

  const status = data.status === "removed"
    ? "removed"
    : data.status === "inactive" || data.active === false
      ? "inactive"
      : "active";

  return {
    id: uid,
    name: String(data.name ?? ""),
    email: String(data.email ?? ""),
    status,
    active: data.active === false ? false : status !== "inactive" && status !== "removed",
    isAdmin: Boolean(data.isAdmin),
    isBlocked: Boolean(data.isBlocked),
    isRemoved: Boolean(data.isRemoved) || status === "removed",
    whatsAppNumber: String(data.whatsAppNumber ?? "").trim(),
    photoURL: typeof data.photoURL === "string" ? data.photoURL : null,
  };
}

export async function getUserByEmail(email: string): Promise<Member | null> {
  const q = query(collection(db, "users"), where("email", "==", email));
  const snap = await getDocs(q);
  if (snap.empty) return null;
  const d = snap.docs[0];
  const data = d.data();
  const status = data.status === "removed"
    ? "removed"
    : data.status === "inactive" || data.active === false
      ? "inactive"
      : "active";

  return {
    id: d.id,
    name: String(data.name ?? ""),
    email: String(data.email ?? ""),
    status,
    active: data.active === false ? false : status !== "inactive" && status !== "removed",
    isAdmin: Boolean(data.isAdmin),
    isBlocked: Boolean(data.isBlocked),
    isRemoved: Boolean(data.isRemoved) || status === "removed",
    whatsAppNumber: String(data.whatsAppNumber ?? "").trim(),
    photoURL: typeof data.photoURL === "string" ? data.photoURL : null,
  };
}

export async function updateUserEmail(userDocId: string, email: string, name?: string): Promise<void> {
  await postMessAction("updateUserEmail", { userDocId, email, name });
}

export async function setMembers(members: Member[]): Promise<void> {
  await postMessAction("setMembers", { members });
}

export function subscribeToMembers(
  callback: (members: Member[]) => void,
  onError?: (error: Error) => void
): Unsubscribe {
  return onSnapshot(doc(db, "settings", "members"), (snap) => {
    callback(parseMembers(snap.exists() ? snap.data() : undefined));
  }, onError);
}

export async function addMember(
  name: string,
  email: string,
  whatsAppNumber?: string,
  id = crypto.randomUUID()
): Promise<Member> {
  const newMember: Member = {
    id,
    name: name.trim(),
    email: email.trim().toLowerCase(),
    status: "active",
    active: true,
    isAdmin: false,
    whatsAppNumber: String(whatsAppNumber ?? "").trim(),
  };
  await postMemberMutation({ operation: "add", member: newMember });
  return newMember;
}

export async function updateMember(updated: Member): Promise<void> {
  const normalizedMember = {
    ...updated,
    name: updated.name.trim(),
    email: updated.email.trim().toLowerCase(),
  };

  await postMemberMutation({ operation: "update", member: normalizedMember });
}

export async function syncMemberClaims(memberId: string): Promise<void> {
  await postMessAction("syncMemberClaims", { memberId });
}

const memberDeletionRequests = new Map<string, Promise<void>>();

export async function deleteMember(memberId: string): Promise<void> {
  assertSuperAdmin();
  const existingRequest = memberDeletionRequests.get(memberId);
  if (existingRequest) return existingRequest;

  const deletionRequest = (async () => {
    await postMessAction("deleteMember", { memberId });
  })();
  memberDeletionRequests.set(memberId, deletionRequest);
  try {
    await deletionRequest;
  } finally {
    if (memberDeletionRequests.get(memberId) === deletionRequest) {
      memberDeletionRequests.delete(memberId);
    }
  }
}

export async function setMemberStatus(
  memberId: string,
  status: Member["status"]
): Promise<void> {
  await postMemberMutation({ operation: "status", memberId, status });
}

export async function getMonthBills(monthKey: string): Promise<MonthBills> {
  const snap = await getDoc(monthDoc(monthKey));
  if (snap.exists()) {
    const data = snap.data();
    return {
      houseRent: data.houseRent ?? 0,
      buaBill: data.buaBill ?? 0,
      otherBills: data.otherBills ?? 0,
      otherBillsDescription: String(data.otherBillsDescription ?? ""),
    };
  }
  return { houseRent: 0, buaBill: 0, otherBills: 0, otherBillsDescription: "" };
}

export async function updateMonthBills(
  monthKey: string,
  bills: MonthBills
): Promise<void> {
  assertNonNegativeAmount(bills.houseRent);
  assertNonNegativeAmount(bills.buaBill);
  assertNonNegativeAmount(bills.otherBills);
  await postMessAction("updateFixedCosts", { monthKey, bills });
}

export async function updateBillField(
  monthKey: string,
  field: BillField,
  value: number
): Promise<void> {
  assertNonNegativeAmount(value);
  await postMessAction("updateBillField", { monthKey, field, value });
}

export async function deleteBillField(
  monthKey: string,
  field: BillField
): Promise<void> {
  await updateBillField(monthKey, field, 0);
}

export async function getDailyMeals(
  monthKey: string
): Promise<DailyMealRecord[]> {
  const q = query(dailyMealsCollection(monthKey), orderBy("date", "asc"));
  const snap = await getDocs(q);
  return snap.docs.map((d) => d.data() as DailyMealRecord);
}

export async function saveDailyMeals(
  monthKey: string,
  record: DailyMealRecord,
  performedBy?: string
): Promise<void> {
  assertEntryDate(monthKey, record.date);
  await postMessAction("saveDailyMeals", { monthKey, record, performedBy });
}

export async function deleteDailyMeals(
  monthKey: string,
  date: string,
  performedBy?: string
): Promise<void> {
  assertEntryDate(monthKey, date);
  await postMessAction("deleteDailyMeals", { monthKey, date, performedBy });
}

export async function getBazarEntries(
  monthKey: string
): Promise<BazarEntry[]> {
  const q = query(bazarCollection(monthKey), orderBy("date", "desc"));
  const snap = await getDocs(q);
  return sortEntriesLatestFirst(snap.docs.map((d) => parseBazarEntry(d.id, d.data())));
}

function normalizeBazarBuyerIds(entry: Omit<BazarEntry, "id">): string[] {
  const buyerIds = Array.isArray(entry.buyerIds)
    ? entry.buyerIds.filter((id): id is string => Boolean(id && String(id).trim()))
    : [];

  if (buyerIds.length > 0) return buyerIds;

  if (entry.buyerId && String(entry.buyerId).trim()) {
    return [String(entry.buyerId).trim()];
  }

  return [];
}

export async function addBazarEntry(
  monthKey: string,
  entry: Omit<BazarEntry, "id">,
  performedBy?: string,
  id = crypto.randomUUID()
): Promise<void> {
  assertEntryDate(monthKey, entry.date);
  assertPositiveAmount(entry.amount);
  const buyerIds = normalizeBazarBuyerIds(entry);
  await postMessAction("addBazarEntry", {
    monthKey,
    id,
    entry: { ...entry, buyerIds, buyerId: buyerIds[0] ?? null },
    performedBy,
  });
}

export async function updateBazarEntry(
  monthKey: string,
  id: string,
  entry: Omit<BazarEntry, "id">,
  performedBy?: string
): Promise<void> {
  assertEntryDate(monthKey, entry.date);
  assertPositiveAmount(entry.amount);
  const buyerIds = normalizeBazarBuyerIds(entry);
  await postMessAction("updateBazarEntry", {
    monthKey,
    id,
    entry: { ...entry, buyerIds, buyerId: buyerIds[0] ?? null },
    performedBy,
  });
}

export async function deleteBazarEntry(
  monthKey: string,
  id: string,
  performedBy?: string
): Promise<void> {
  await postMessAction("deleteBazarEntry", { monthKey, id, performedBy });
}

export async function getDepositEntries(
  monthKey: string
): Promise<DepositEntry[]> {
  const q = query(depositsCollection(monthKey), orderBy("date", "desc"));
  const snap = await getDocs(q);
  return sortEntriesLatestFirst(snap.docs.map((d) => parseDepositEntry(d.id, d.data())));
}

export async function applyCarryForwardBalances(
  sourceMonthKey: string,
  targetMonthKey: string,
  selectedBalances: CarryForwardBalance[]
): Promise<CarryForwardBalance[]> {
  if (
    !MONTH_KEY_PATTERN.test(sourceMonthKey) ||
    !MONTH_KEY_PATTERN.test(targetMonthKey) ||
    getPreviousMonthKey(targetMonthKey) !== sourceMonthKey
  ) {
    throw new Error("Carry-forward must use the immediately previous calendar month.");
  }
  const result = await postMessAction("applyCarryForwardBalances", {
    sourceMonthKey,
    targetMonthKey,
    selectedBalances,
  });
  if (!Array.isArray(result) || !result.every(isCarryForwardBalance)) {
    throw new Error("The carry-forward result could not be confirmed. Refresh and try again.");
  }
  return result;
}

export async function addDepositEntry(
  monthKey: string,
  entry: Omit<DepositEntry, "id">,
  performedBy?: string,
  id = crypto.randomUUID()
): Promise<void> {
  assertEntryDate(monthKey, entry.date);
  assertPositiveAmount(entry.amount);
  await postMessAction("addDepositEntry", {
    monthKey,
    id,
    entry,
    performedBy,
  });
}

export async function updateDepositEntry(
  monthKey: string,
  id: string,
  entry: Omit<DepositEntry, "id">,
  performedBy?: string
): Promise<void> {
  assertEntryDate(monthKey, entry.date);
  assertPositiveAmount(entry.amount);
  await postMessAction("updateDepositEntry", { monthKey, id, entry, performedBy });
}

export async function deleteDepositEntry(
  monthKey: string,
  id: string,
  performedBy?: string
): Promise<void> {
  await postMessAction("deleteDepositEntry", { monthKey, id, performedBy });
}

export interface MonthData {
  bills: MonthBills;
  dailyMeals: DailyMealRecord[];
  bazar: BazarEntry[];
  deposits: DepositEntry[];
  members: Member[];
}

export interface ActivityLog {
  id: string;
  action: string;
  details: string;
  performedBy: string;
  timestamp: string;
}

export async function createActivityLog(
  action: string,
  details: string,
  performedBy?: string
): Promise<ActivityLog> {
  const user = auth.currentUser;
  if (!user?.email) {
    throw new Error("An authenticated user email is required for activity logs.");
  }
  const log: ActivityLog = {
    id: crypto.randomUUID(),
    action: action.trim().slice(0, 120) || "Activity",
    details: details.trim() || "No details provided.",
    performedBy: user.email.trim().toLowerCase(),
    timestamp: new Date().toISOString(),
  };
  await postMessAction("createActivityLog", {
    id: log.id,
    action: log.action,
    details: log.details,
    category: "members",
    monthKey: formatMonthKey(new Date()),
    performedBy,
  });
  return log;
}

export async function getActivityLogs(): Promise<ActivityLog[]> {
  const q = query(collection(db, "activity_logs"), orderBy("timestamp", "desc"));
  const snap = await getDocs(q);

  return sortByTimestampDescending(snap.docs.map((docSnap) => ({
    id: docSnap.id,
    ...(docSnap.data() as Omit<ActivityLog, "id">),
  })) as ActivityLog[], (log) => log.timestamp);
}

export async function deleteActivityLog(logId: string): Promise<void> {
  await postMessAction("deleteActivityLog", { logId });
}

export function getMonthKeyFromTimestamp(timestamp: string): string | null {
  const value = new Date(timestamp);
  if (Number.isNaN(value.getTime())) return null;

  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

export function isActivityLogForMonth(
  log: Pick<ActivityLog, "timestamp">,
  monthKey: string | null | undefined
): boolean {
  if (!monthKey) return true;
  const logMonthKey = getMonthKeyFromTimestamp(log.timestamp);
  return logMonthKey === monthKey;
}

export function subscribeToMonthData(
  monthKey: string,
  callback: (data: MonthData) => void,
  onError?: (error: Error) => void
): Unsubscribe {
  let bills: MonthBills = { houseRent: 0, buaBill: 0, otherBills: 0, otherBillsDescription: "" };
  let members: Member[] = [];
  let dailyMeals: DailyMealRecord[] = [];
  let bazar: BazarEntry[] = [];
  let deposits: DepositEntry[] = [];
  let errorReported = false;

  function handleError(error: Error) {
    if (errorReported) return;
    errorReported = true;
    onError?.(error);
  }

  function emit() {
    callback({ bills, dailyMeals, bazar, deposits, members });
  }

  const unsubMembers = onSnapshot(doc(db, "settings", "members"), (snap) => {
    members = parseMembers(snap.exists() ? snap.data() : undefined);
    emit();
  }, handleError);

  const unsubBills = onSnapshot(monthDoc(monthKey), (snap) => {
    if (snap.exists()) {
      const data = snap.data();
      bills = {
        houseRent: data.houseRent ?? 0,
        buaBill: data.buaBill ?? 0,
        otherBills: data.otherBills ?? 0,
        otherBillsDescription: String(data.otherBillsDescription ?? ""),
      };
    } else {
      bills = { houseRent: 0, buaBill: 0, otherBills: 0, otherBillsDescription: "" };
    }
    emit();
  }, handleError);

  const unsubMeals = onSnapshot(
    query(dailyMealsCollection(monthKey), orderBy("date", "asc")),
    (snap) => {
      dailyMeals = snap.docs.map((d) => d.data() as DailyMealRecord);
      emit();
    },
    handleError
  );

  const unsubBazar = onSnapshot(
    query(bazarCollection(monthKey), orderBy("date", "desc")),
    (snap) => {
      bazar = sortEntriesLatestFirst(
        snap.docs.map((d) => parseBazarEntry(d.id, d.data()))
      );
      emit();
    },
    handleError
  );

  const unsubDeposits = onSnapshot(
    query(depositsCollection(monthKey), orderBy("date", "desc")),
    (snap) => {
      deposits = sortEntriesLatestFirst(
        snap.docs.map((d) => parseDepositEntry(d.id, d.data()))
      );
      emit();
    },
    handleError
  );

  return () => {
    unsubMembers();
    unsubBills();
    unsubMeals();
    unsubBazar();
    unsubDeposits();
  };
}

export { createEmptyDailyMeals, getActiveMembers };
