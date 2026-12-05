import type { Firestore } from "firebase-admin/firestore";
import {
  calculateMessStats,
  type BazarEntry,
  type DailyMealRecord,
  type DepositEntry,
  type Member,
  type MonthBills,
} from "@/lib/mess";

export async function calculateDepositReceiptBalance(
  firestore: Firestore,
  monthKey: string,
  members: Member[],
  deposit: DepositEntry
): Promise<number> {
  const [monthSnapshot, bazarSnapshot, depositsSnapshot, mealsSnapshot] = await Promise.all([
    firestore.doc(`months/${monthKey}`).get(),
    firestore.collection(`months/${monthKey}/bazar`).get(),
    firestore.collection(`months/${monthKey}/deposits`).get(),
    firestore.collection(`months/${monthKey}/dailyMeals`).get(),
  ]);
  const month = monthSnapshot.data();
  const deposits = depositsSnapshot.docs.map(
    (snapshot) => ({ ...snapshot.data(), id: snapshot.id }) as DepositEntry
  );
  const savedDepositIndex = deposits.findIndex((entry) => entry.id === deposit.id);
  if (savedDepositIndex >= 0) {
    deposits[savedDepositIndex] = { ...deposits[savedDepositIndex], ...deposit };
  } else {
    deposits.push(deposit);
  }

  const bills: MonthBills = {
    houseRent: typeof month?.houseRent === "number" ? month.houseRent : 0,
    buaBill: typeof month?.buaBill === "number" ? month.buaBill : 0,
    otherBills: typeof month?.otherBills === "number" ? month.otherBills : 0,
    otherBillsDescription: typeof month?.otherBillsDescription === "string"
      ? month.otherBillsDescription
      : typeof month?.otherBillsTitle === "string"
        ? month.otherBillsTitle
        : "",
  };
  const stats = calculateMessStats(
    mealsSnapshot.docs.map((snapshot) => snapshot.data() as DailyMealRecord),
    bazarSnapshot.docs.map((snapshot) => ({ ...snapshot.data(), id: snapshot.id }) as BazarEntry),
    deposits,
    bills,
    members
  );
  const normalizedName = deposit.memberName.trim().toLowerCase();
  const member = stats.members.find((summary) => summary.id === deposit.memberId) ??
    stats.members.find((summary) => summary.name.trim().toLowerCase() === normalizedName);
  if (!member || !Number.isFinite(member.finalBalance)) {
    throw new Error("The member's current balance could not be calculated.");
  }
  return member.finalBalance;
}
