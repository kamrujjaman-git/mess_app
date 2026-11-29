import { collection, doc, serverTimestamp, setDoc } from "firebase/firestore";
import { auth, db } from "@/lib/firebase";
import { AUDIT_CATEGORIES, type AuditLogInput } from "@/lib/audit-log-types";

export { AUDIT_CATEGORIES } from "@/lib/audit-log-types";
export type { AuditCategory, AuditLogEntry, AuditLogInput } from "@/lib/audit-log-types";

const MONTH_KEY_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

function reportAuditFailure(error?: unknown, path?: string): void {
  const code = error && typeof error === "object" && "code" in error &&
      typeof error.code === "string"
    ? error.code
    : error
      ? "unknown"
      : "invalid-payload";
  const message = error instanceof Error
    ? error.message
    : error && typeof error === "object" && "message" in error &&
        typeof error.message === "string"
      ? error.message
      : error
        ? String(error)
        : "Audit event validation failed.";
  console.error("[audit-log] Failed to persist an audit event.", {
    path: path ?? null,
    projectId: db.app.options.projectId ?? null,
    databaseId: "(default)",
    authAndFirestoreShareApp: auth.app === db.app,
    hasCurrentUser: Boolean(auth.currentUser),
    code,
    message,
  });
}

export function recordAuditLog(entry: AuditLogInput): void {
  try {
    const user = auth.currentUser;
    const actorEmail = user?.email?.trim().toLowerCase() ?? "";
    const actorName = entry.actorName?.trim() ||
      user?.displayName?.trim() ||
      actorEmail.split("@")[0] ||
      "";
    const action = entry.action.trim().slice(0, 80);
    const summary = entry.summary.trim().slice(0, 500);

    if (
      !actorEmail ||
      actorEmail.length > 254 ||
      !actorName ||
      actorName.length > 120 ||
      !action ||
      !summary ||
      !MONTH_KEY_PATTERN.test(entry.monthKey) ||
      !AUDIT_CATEGORIES.includes(entry.category)
    ) {
      reportAuditFailure();
      return;
    }

    const auditRef = doc(collection(db, "audit_logs"));
    void setDoc(auditRef, {
      action,
      category: entry.category,
      actorEmail,
      actorName,
      summary,
      monthKey: entry.monthKey,
      createdAt: serverTimestamp(),
    }).catch((error: unknown) => reportAuditFailure(error, auditRef.path));
  } catch (error) {
    reportAuditFailure(error);
  }
}
