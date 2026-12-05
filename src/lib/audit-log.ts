import { auth } from "@/lib/firebase";
import { AUDIT_CATEGORIES, type AuditLogInput } from "@/lib/audit-log-types";
import { createIdempotencyKey } from "@/lib/idempotency";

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

    if (!user) {
      reportAuditFailure(new Error("An authenticated user is required."));
      return;
    }

    void (async () => {
      const response = await fetch("/api/mess-actions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await user.getIdToken(false)}`,
          "Content-Type": "application/json",
          "X-Idempotency-Key": createIdempotencyKey(),
        },
        body: JSON.stringify({
          action: "createAuditLog",
          payload: { action, category: entry.category, summary, monthKey: entry.monthKey },
        }),
        cache: "no-store",
      });
      if (!response.ok) {
        const result: unknown = await response.json().catch(() => null);
        const message = result &&
          typeof result === "object" &&
          !Array.isArray(result) &&
          "error" in result &&
          typeof result.error === "string"
          ? result.error
          : `Audit write failed with HTTP ${response.status}.`;
        reportAuditFailure(new Error(message));
      }
    })().catch((error: unknown) => reportAuditFailure(error));
  } catch (error) {
    reportAuditFailure(error);
  }
}
