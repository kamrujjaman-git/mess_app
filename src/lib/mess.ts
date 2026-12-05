export const MEMBER_COUNT = 6;

export const DEFAULT_MEMBERS = [
  "Member 1",
  "Member 2",
  "Member 3",
  "Member 4",
  "Member 5",
  "Member 6",
] as const;

export type MemberName = string;

export type MemberStatus = "active" | "inactive" | "removed";

export interface Member {
  id: string;
  name: string;
  email: string;
  status: MemberStatus;
  active?: boolean;
  isAdmin?: boolean;
  isBlocked?: boolean;
  isRemoved?: boolean;
  whatsAppNumber?: string;
  photoURL?: string | null;
}

export interface MemberMeals {
  breakfast: number;
  lunch: number;
  dinner: number;
}

export interface DailyMealRecord {
  date: string;
  meals: Record<string, MemberMeals>;
}

export interface BazarEntry {
  id: string;
  date: string;
  createdAt?: number;
  updatedAt?: number;
  amount: number;
  description: string;
  buyerIds?: string[];
  buyerId?: string | null;
}

export function getTimestampMillis(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (value instanceof Date) {
    const millis = value.getTime();
    return Number.isFinite(millis) ? millis : undefined;
  }
  if (typeof value === "string") {
    const millis = Date.parse(value);
    return Number.isFinite(millis) ? millis : undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;

  const timestamp = value as {
    toMillis?: () => number;
    seconds?: number;
    nanoseconds?: number;
  };
  if (typeof timestamp.toMillis === "function") {
    const millis = timestamp.toMillis();
    return Number.isFinite(millis) ? millis : undefined;
  }
  if (typeof timestamp.seconds === "number") {
    const millis =
      timestamp.seconds * 1000 +
      (typeof timestamp.nanoseconds === "number" ? timestamp.nanoseconds / 1_000_000 : 0);
    return Number.isFinite(millis) ? millis : undefined;
  }
  return undefined;
}

export function compareEntriesLatestFirst<
  T extends { id: string; date: string; createdAt?: number },
>(a: T, b: T): number {
  return (
    b.date.localeCompare(a.date) ||
    (getTimestampMillis(b.createdAt) ?? 0) - (getTimestampMillis(a.createdAt) ?? 0) ||
    b.id.localeCompare(a.id)
  );
}

export function sortEntriesLatestFirst<
  T extends { id: string; date: string; createdAt?: number },
>(entries: readonly T[]): T[] {
  return [...entries].sort(compareEntriesLatestFirst);
}

export function sortByTimestampDescending<T extends { id: string }>(
  entries: readonly T[],
  getTimestamp: (entry: T) => unknown
): T[] {
  return entries
    .map((entry) => ({
      entry,
      timestamp: getTimestampMillis(getTimestamp(entry)) ?? 0,
    }))
    .sort((a, b) => b.timestamp - a.timestamp || b.entry.id.localeCompare(a.entry.id))
    .map(({ entry }) => entry);
}

export function normalizeBazarBuyerIds(
  entry?: Pick<BazarEntry, "buyerIds" | "buyerId"> | null
): string[] {
  const ids = Array.isArray(entry?.buyerIds)
    ? entry.buyerIds.filter((id): id is string => Boolean(id && String(id).trim()))
    : [];

  if (ids.length > 0) return ids;

  if (typeof entry?.buyerId === "string" && entry.buyerId.trim()) {
    return [entry.buyerId.trim()];
  }

  return [];
}

export function getBazarBuyerLabel(
  entry: Pick<BazarEntry, "buyerIds" | "buyerId">,
  members: Member[]
): string {
  const buyerIds = normalizeBazarBuyerIds(entry);

  if (buyerIds.length === 0) {
    return "Unassigned";
  }

  const buyerNames = buyerIds
    .map((id) => members.find((member) => member.id === id)?.name ?? id)
    .filter(Boolean);

  return buyerNames.length > 0 ? buyerNames.join(", ") : "Unassigned";
}

export interface DepositEntry {
  id: string;
  createdAt?: number;
  updatedAt?: number;
  memberId?: string;
  memberName: MemberName;
  amount: number;
  date: string;
  note: string;
  carryForwardFrom?: string;
}

export interface MonthBills {
  houseRent: number;
  buaBill: number;
  otherBills: number;
  otherBillsDescription: string;
}

export type BillField = "houseRent" | "buaBill" | "otherBills";

export const BILL_LABELS: Record<BillField, string> = {
  houseRent: "House Rent",
  buaBill: "Bua Bill",
  otherBills: "Other Bills",
};

export interface MemberSummary {
  id: string;
  name: MemberName;
  totalMeals: number;
  totalDeposited: number;
  mealCost: number;
  fixedCostShare: number;
  mealBalance: number;
  finalBalance: number;
  status: MemberStatus;
  whatsAppNumber?: string;
}

export interface CarryForwardBalance {
  memberId: string;
  memberName: MemberName;
  amount: number;
  kind: "credit" | "due";
}

export interface MessStats {
  totalMeals: number;
  totalBazar: number;
  totalDeposits: number;
  remainingBalance: number;
  mealRate: number;
  fixedCostPerPerson: number;
  totalFixedCosts: number;
  activeMemberCount: number;
  members: MemberSummary[];
}

export function createDefaultMembers(): Member[] {
  return DEFAULT_MEMBERS.map((name, i) => ({
    id: `member-${i + 1}`,
    name,
    email: "",
    status: "active" as const,
    active: true,
    isAdmin: false,
    whatsAppNumber: "",
  }));
}

export function normalizeMemberStatus(
  member:
    | Pick<Member, "status" | "active"> &
        Partial<Pick<Member, "isBlocked" | "isRemoved">>
    | null
    | undefined
): MemberStatus {
  if (!member || member.isBlocked || member.isRemoved) return "inactive";
  if (member.status === "inactive" || member.status === "removed") return "inactive";
  if (member.active === false) return "inactive";
  return "active";
}

export function isMemberActive(
  member:
    | Pick<Member, "status" | "active"> &
        Partial<Pick<Member, "isBlocked" | "isRemoved">>
    | null
    | undefined
): boolean {
  return normalizeMemberStatus(member) === "active";
}

export function getActiveMembers(members: Member[]): Member[] {
  return members.filter((member) => isMemberActive(member));
}

export function normalizeWhatsAppNumber(value: string): string {
  const rawDigits = value.replace(/\D/g, "");
  const digits = rawDigits.startsWith("00") ? rawDigits.slice(2) : rawDigits;
  if (!digits) return "";

  if (/^01\d{9}$/.test(digits)) return `880${digits.slice(1)}`;
  if (/^8801\d{9}$/.test(digits)) return digits;
  if (/^88001\d{9}$/.test(digits)) return `880${digits.slice(4)}`;
  if (digits.startsWith("880")) return "";
  if (digits.startsWith("0") || digits.length < 8 || digits.length > 15) return "";
  return digits;
}

export function buildWhatsAppLink(
  member: Pick<Member, "name" | "whatsAppNumber">,
  message: string
): string {
  const normalizedNumber = normalizeWhatsAppNumber(member.whatsAppNumber ?? "");
  if (!normalizedNumber) return "";
  return `https://wa.me/${normalizedNumber}?text=${encodeURIComponent(message)}`;
}

function formatNotificationDate(date: string): string {
  const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? new Date(`${date}T00:00:00`)
    : new Date(date);
  return Number.isNaN(parsedDate.getTime())
    ? date
    : parsedDate.toLocaleDateString("en-BD", {
        day: "numeric",
        month: "long",
        year: "numeric",
      });
}

export function buildBazarWhatsAppLink(
  member: Pick<Member, "name" | "whatsAppNumber">,
  entry: {
    amount: number;
    date: string;
    description: string;
    buyerCount: number;
  }
): string {
  const name = member.name.trim() || "Member";
  const month = formatMonthLabel(entry.date.slice(0, 7));
  const lines = [
    `Hello ${name},`,
    "",
    `Bazar receipt for ${month}`,
    `Date: ${formatNotificationDate(entry.date)}`,
    `Total bazar amount: ৳${formatCurrency(entry.amount)}`,
  ];
  if (entry.buyerCount > 1) {
    lines.push(`Your share: ৳${formatCurrency(entry.amount / entry.buyerCount)}`);
  }
  lines.push(`Items: ${entry.description.trim() || "Bazar expense"}`, "", "Mess App");
  return buildWhatsAppLink(member, lines.join("\n"));
}

export function buildDepositWhatsAppLink(
  member: Pick<Member, "name" | "whatsAppNumber">,
  entry: { amount: number; date: string; note: string }
): string {
  const name = member.name.trim() || "Member";
  const lines = [
    `Hello ${name},`,
    "",
    "Deposit confirmation",
    `Amount deposited: ৳${formatCurrency(entry.amount)}`,
    `Date: ${formatNotificationDate(entry.date)}`,
  ];
  if (entry.note.trim()) lines.push(`Note: ${entry.note.trim()}`);
  lines.push("", "Mess App");
  return buildWhatsAppLink(member, lines.join("\n"));
}

export function buildMonthlySummaryWhatsAppLink(
  member: Pick<
    MemberSummary,
    "name" | "whatsAppNumber" | "totalMeals" | "mealCost" | "totalDeposited" | "finalBalance"
  >,
  monthKey: string
): string {
  const balance = member.finalBalance > 0
    ? `Credit: ৳${formatCurrency(member.finalBalance)}`
    : member.finalBalance < 0
      ? `Due: ৳${formatCurrency(Math.abs(member.finalBalance))}`
      : "Balance: Settled";
  const message = [
    `Hello ${member.name.trim() || "Member"},`,
    "",
    `Monthly settlement summary — ${formatMonthLabel(monthKey)}`,
    `Meals: ${member.totalMeals}`,
    `Total cost: ৳${formatCurrency(member.mealCost)}`,
    `Deposited: ৳${formatCurrency(member.totalDeposited)}`,
    balance,
    "",
    "Mess App",
  ].join("\n");
  return buildWhatsAppLink(member, message);
}

export function getAllowedMemberEmails(members: Member[]): string[] {
  return members
    .filter((member) => isMemberActive(member) && member.email.trim())
    .map((member) => member.email.trim().toLowerCase());
}

export function userHasMessAccess(
  userEmail: string | null | undefined,
  adminEmail: string,
  members: Member[]
): boolean {
  if (!userEmail) return false;
  const normalized = userEmail.trim().toLowerCase();
  if (adminEmail && normalized === adminEmail.trim().toLowerCase()) return true;
  return getAllowedMemberEmails(members).includes(normalized);
}

export function normalizeMealCount(value: unknown): number {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on") {
      return 1;
    }
    const numeric = Number(normalized);
    if (Number.isFinite(numeric)) {
      return numeric > 0 ? numeric : 0;
    }
    return 0;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const values = [record.breakfast, record.lunch, record.dinner];
    const legacyValues = [record.b, record.l, record.d];
    const mealValues = values.some((item) => typeof item !== "undefined")
      ? values
      : legacyValues;
    return mealValues.reduce<number>((sum, item) => sum + normalizeMealCount(item), 0);
  }
  return 0;
}

export function getMemberTotalMeals(meals: unknown): number {
  if (!meals || typeof meals !== "object") {
    return normalizeMealCount(meals);
  }

  const record = meals as Record<string, unknown>;
  const values: unknown[] = [record.breakfast, record.lunch, record.dinner];
  const legacyValues: unknown[] = [record.b, record.l, record.d];
  const mealValues = values.some((item) => typeof item !== "undefined")
    ? values
    : legacyValues;

  return mealValues.reduce<number>((sum, value) => sum + normalizeMealCount(value), 0);
}

export function sumDailyMealsForMember(
  dailyRecords: DailyMealRecord[],
  memberId: string
): number {
  return dailyRecords.reduce((sum, record) => {
    const memberMeals = record.meals[memberId];
    if (!memberMeals) return sum;
    return sum + getMemberTotalMeals(memberMeals);
  }, 0);
}

function safeRound(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

export function formatCurrency(value: number): string {
  return Number.isFinite(value) ? value.toFixed(2) : "0.00";
}

export function parseMoneyInput(rawAmount: unknown): number {
  const amount = Number(String(rawAmount).trim());
  return Number.isFinite(amount) ? Math.round(amount * 100) / 100 : Number.NaN;
}

export function calculateMessStats(
  dailyRecords: DailyMealRecord[],
  bazarEntries: BazarEntry[],
  depositEntries: DepositEntry[],
  bills: MonthBills,
  members: Member[]
): MessStats {
  const activeMembers = getActiveMembers(members);
  const activeMemberCount = activeMembers.length;

  const totalBazar = safeRound(
    bazarEntries.reduce((sum, entry) => sum + safeRound(entry.amount), 0)
  );

  const totalDeposits = safeRound(
    depositEntries.reduce((sum, entry) => sum + safeRound(entry.amount), 0)
  );

  const remainingBalance = safeRound(totalDeposits - totalBazar);

  const totalMeals = dailyRecords.reduce((sum, record) => {
    return (
      sum +
      members.reduce((memberSum, member) => {
        const meals = record.meals[member.id];
        if (!meals) return memberSum;
        return memberSum + getMemberTotalMeals(meals);
      }, 0)
    );
  }, 0);

  const mealRate = totalMeals > 0 ? totalBazar / totalMeals : 0;

  const totalFixedCosts = safeRound(
    safeRound(bills.houseRent) +
    safeRound(bills.buaBill) +
    safeRound(bills.otherBills)
  );
  const fixedCostPerPerson = 0;

  const memberSummaries: MemberSummary[] = members.map((member) => {
    const personalTotalMeals = sumDailyMealsForMember(
      dailyRecords,
      member.id
    );
    const totalDeposited = safeRound(
      depositEntries
        .filter(
          (d) =>
            d.memberId === member.id ||
            (!d.memberId && d.memberName === member.name)
        )
        .reduce((sum, d) => sum + safeRound(d.amount), 0)
    );
    const mealCost = safeRound(personalTotalMeals * mealRate);
    const mealBalance = safeRound(totalDeposited - mealCost);
    const fixedShare = 0;
    const finalBalance = safeRound(mealBalance);

    return {
      id: member.id,
      name: member.name,
      totalMeals: personalTotalMeals,
      totalDeposited,
      mealCost,
      fixedCostShare: fixedShare,
      mealBalance,
      finalBalance,
      status: normalizeMemberStatus(member),
      whatsAppNumber: member.whatsAppNumber ?? "",
    };
  });

  return {
    totalMeals,
    totalBazar,
    totalDeposits,
    remainingBalance,
    mealRate,
    fixedCostPerPerson,
    totalFixedCosts,
    activeMemberCount,
    members: memberSummaries,
  };
}

export function previewCarryForwardBalances(
  summaries: MemberSummary[]
): CarryForwardBalance[] {
  return summaries.flatMap((summary) => {
    const amount = summary.finalBalance;
    if (
      summary.status !== "active" ||
      !Number.isFinite(amount) ||
      Math.abs(amount) < 0.01
    ) {
      return [];
    }

    return [{
      memberId: summary.id,
      memberName: summary.name,
      amount,
      kind: amount > 0 ? "credit" : "due",
    }];
  });
}

function getBangladeshDateParts(date: Date): { year: string; month: string; day: string } {
  const dateParts = new Intl.DateTimeFormat("en", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const year = dateParts.find((part) => part.type === "year")?.value ?? "";
  const month = dateParts.find((part) => part.type === "month")?.value ?? "";
  const day = dateParts.find((part) => part.type === "day")?.value ?? "";
  return { year, month, day };
}

export function formatMonthKey(date: Date): string {
  const { year, month } = getBangladeshDateParts(date);
  return `${year}-${month}`;
}

export function getPreviousMonthKey(monthKey: string): string {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(monthKey);
  if (!match) {
    throw new Error("A valid month key is required.");
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const previousYear = month === 1 ? year - 1 : year;
  if (previousYear < 0) {
    throw new Error("The month key does not have a previous calendar month.");
  }
  const previousMonth = month === 1 ? 12 : month - 1;
  return `${String(previousYear).padStart(4, "0")}-${String(previousMonth).padStart(2, "0")}`;
}

export function formatMonthLabel(monthKey?: string): string {
  if (!monthKey || !monthKey.includes("-")) {
    return new Date().toLocaleDateString("en-US", {
      month: "long",
      year: "numeric",
    });
  }

  const [year, month] = monthKey.split("-");
  const yearNum = Number(year);
  const monthNum = Number(month);
  if (!Number.isFinite(yearNum) || !Number.isFinite(monthNum)) {
    return new Date().toLocaleDateString("en-US", {
      month: "long",
      year: "numeric",
    });
  }

  const date = new Date(yearNum, monthNum - 1, 1);
  if (Number.isNaN(date.getTime())) {
    return new Date().toLocaleDateString("en-US", {
      month: "long",
      year: "numeric",
    });
  }

  return date.toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
  });
}

export function getTodayDateString(): string {
  const { year, month, day } = getBangladeshDateParts(new Date());
  return `${year}-${month}-${day}`;
}

export function isDateOnOrBeforeToday(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && value <= getTodayDateString();
}

export function emptyMemberMeals(): MemberMeals {
  return { breakfast: 0, lunch: 0, dinner: 0 };
}

export function createEmptyDailyMeals(
  date: string,
  members: Member[]
): DailyMealRecord {
  const meals: Record<string, MemberMeals> = {};
  getActiveMembers(members).forEach((member) => {
    meals[member.id] = emptyMemberMeals();
  });
  return { date, meals };
}

