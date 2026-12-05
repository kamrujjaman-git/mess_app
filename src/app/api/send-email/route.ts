import { getAdminAuth, getAdminFirestore } from "@/lib/firebase-admin";
import {
  consumeDepositEmailRateLimit,
  sendDepositReceiptEmails,
  verifySmtpTransport,
  type DepositReceiptEmail,
} from "@/lib/email";
import { isSuperAdminEmail } from "@/lib/roles";
import { withIdempotency } from "@/lib/idempotency";
import { apiResponse, withApiObservability } from "@/lib/observability";
import { consumeRateLimit, rateLimitResponse } from "@/lib/rate-limit";

const EMAIL_RATE_LIMIT = 10;
const EMAIL_RATE_WINDOW_MS = 60 * 60 * 1000;
const MONTH_KEY_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

interface Authorization {
  uid: string;
  activeRecipients: string[];
}

class SendEmailError extends Error {
  constructor(message: string, readonly status: number, readonly step: string) {
    super(message);
    this.name = "SendEmailError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function activeRecipientEmails(value: unknown): string[] {
  const entries = Array.isArray(value)
    ? value
    : isRecord(value)
      ? Object.values(value)
      : [];
  return [...new Set(entries.flatMap((entry) => {
    if (!isRecord(entry) ||
      entry.status === "inactive" ||
      entry.status === "removed" ||
      entry.active === false ||
      entry.isBlocked === true ||
      entry.isRemoved === true ||
      typeof entry.email !== "string"
    ) {
      return [];
    }
    const email = entry.email.trim().toLowerCase();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? [email] : [];
  }))];
}

async function authorizeRequest(request: Request): Promise<Authorization> {
  const authorization = request.headers.get("authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!token) {
    throw new SendEmailError("Sign in before sending email notifications.", 401, "authorization");
  }

  let decodedToken: Awaited<ReturnType<ReturnType<typeof getAdminAuth>["verifyIdToken"]>>;
  try {
    decodedToken = await getAdminAuth().verifyIdToken(token, true);
  } catch {
    throw new SendEmailError("The session is invalid or could not be verified.", 401, "token-verification");
  }
  if (decodedToken.email_verified !== true || !decodedToken.email) {
    throw new SendEmailError("A verified system account is required.", 403, "account-validation");
  }

  let settings: Record<string, unknown> | undefined;
  try {
    const snapshot = await getAdminFirestore().doc("settings/members").get();
    settings = snapshot.data();
  } catch {
    throw new SendEmailError("The member directory is temporarily unavailable.", 503, "member-lookup");
  }
  if (!settings) {
    throw new SendEmailError("The member directory is temporarily unavailable.", 503, "member-lookup");
  }

  const entries = Array.isArray(settings.members)
    ? settings.members
    : isRecord(settings.members)
      ? Object.values(settings.members)
      : [];
  const activeAdmins = entries.filter((entry) =>
    isRecord(entry) &&
    entry.isAdmin === true &&
    entry.status !== "inactive" &&
    entry.status !== "removed" &&
    entry.active !== false &&
    entry.isBlocked !== true &&
    entry.isRemoved !== true &&
    typeof entry.email === "string"
  );
  const callerEmail = decodedToken.email.trim().toLowerCase();
  if (!isSuperAdminEmail(callerEmail) && !activeAdmins.some((entry) =>
    isRecord(entry) &&
    typeof entry.email === "string" &&
    entry.email.trim().toLowerCase() === callerEmail
  )) {
    throw new SendEmailError("An active administrator account is required.", 403, "account-validation");
  }

  return {
    uid: decodedToken.uid,
    activeRecipients: activeRecipientEmails(settings.members),
  };
}

function parseReceipt(value: unknown): DepositReceiptEmail | null {
  if (!isRecord(value) || value.type !== "deposit") return null;
  const amount = value.amount;
  const currentBalance = value.currentBalance;
  if (
    typeof value.memberName !== "string" ||
    !value.memberName.trim() ||
    typeof value.date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value.date) ||
    typeof value.note !== "string" ||
    typeof value.recordedBy !== "string" ||
    !value.recordedBy.trim() ||
    typeof amount !== "number" ||
    !Number.isFinite(amount) ||
    amount <= 0 ||
    (currentBalance !== null && (typeof currentBalance !== "number" || !Number.isFinite(currentBalance)))
  ) {
    return null;
  }
  return {
    memberName: value.memberName.trim().slice(0, 120),
    amount: Math.round(amount * 100) / 100,
    date: value.date,
    note: value.note.slice(0, 500),
    currentBalance: currentBalance === null
      ? null
      : Math.round(currentBalance * 100) / 100,
    recordedBy: value.recordedBy.trim().slice(0, 120),
  };
}

async function queueDepositReceipt(
  request: Request,
  authorization: Authorization
): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiResponse({ ok: false, error: "A valid JSON request body is required." }, 400, "body-parsing");
  }
  if (!isRecord(body)) {
    return apiResponse({ ok: false, error: "A valid deposit receipt is required." }, 400, "input-validation");
  }
  const receipt = parseReceipt(body.notification);
  const monthKey = typeof body.monthKey === "string" ? body.monthKey : "";
  const depositId = typeof body.depositId === "string" ? body.depositId.trim() : "";
  if (!receipt || !MONTH_KEY_PATTERN.test(monthKey) || !depositId || depositId.includes("/")) {
    return apiResponse({ ok: false, error: "A valid saved deposit is required." }, 400, "input-validation");
  }

  let depositSnapshot;
  try {
    depositSnapshot = await getAdminFirestore()
      .doc(`months/${monthKey}/deposits/${depositId}`)
      .get();
  } catch {
    return apiResponse({ ok: false, error: "Could not verify the saved deposit." }, 503, "deposit-lookup");
  }
  const savedDeposit = depositSnapshot.data();
  if (
    !depositSnapshot.exists ||
    savedDeposit?.amount !== receipt.amount ||
    savedDeposit?.date !== receipt.date ||
    savedDeposit?.memberName !== receipt.memberName ||
    String(savedDeposit?.note ?? "") !== receipt.note
  ) {
    return apiResponse({ ok: false, error: "The deposit receipt does not match a saved deposit." }, 409, "deposit-validation");
  }

  let limit: { allowed: boolean; retryAfterSeconds: number };
  try {
    limit = await consumeDepositEmailRateLimit(getAdminFirestore(), authorization.uid);
  } catch {
    return apiResponse({ ok: false, error: "Email service is temporarily unavailable." }, 503, "email-rate-limit");
  }
  if (!limit.allowed) {
    return rateLimitResponse(limit.retryAfterSeconds, "Email sending limit reached. Try again later.");
  }

  const recipients = authorization.activeRecipients;
  const delivery = await sendDepositReceiptEmails(recipients, receipt);
  if (delivery.failed > 0) {
    return apiResponse({ ok: false, ...delivery }, 502, "email-delivery");
  }
  return apiResponse({ ok: true, ...delivery }, 200, "complete");
}

export async function GET(request: Request) {
  return withApiObservability(request, "/api/send-email", async () => {
    const authorization = request.headers.get("authorization") ?? "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
    if (!token) {
      return apiResponse({ ok: false, error: "A Super Admin session is required." }, 401, "authorization");
    }

    let decodedToken: Awaited<ReturnType<ReturnType<typeof getAdminAuth>["verifyIdToken"]>>;
    try {
      decodedToken = await getAdminAuth().verifyIdToken(token, true);
    } catch {
      return apiResponse({ ok: false, error: "The session is invalid or could not be verified." }, 401, "token-verification");
    }
    if (
      decodedToken.email_verified !== true ||
      typeof decodedToken.email !== "string" ||
      !isSuperAdminEmail(decodedToken.email.trim().toLowerCase())
    ) {
      return apiResponse({ ok: false, error: "Only the Super Admin can verify SMTP." }, 403, "account-validation");
    }

    const health = await verifySmtpTransport();
    return apiResponse(
      health,
      health.verified ? 200 : 503,
      health.configured ? "smtp-verification" : "smtp-configuration"
    );
  });
}

export async function POST(request: Request) {
  return withApiObservability(request, "/api/send-email", async () => {
    let authorization: Authorization;
    try {
      authorization = await authorizeRequest(request);
    } catch (error) {
      if (error instanceof SendEmailError) {
        return apiResponse({ ok: false, error: error.message }, error.status, error.step);
      }
      return apiResponse(
        { ok: false, error: "Email authorization is temporarily unavailable." },
        503,
        "authorization"
      );
    }

    return withIdempotency(request, `send-email:${authorization.uid}`, async () => {
      const localLimit = consumeRateLimit(
        `send-email:${authorization.uid}`,
        { limit: EMAIL_RATE_LIMIT, windowMs: EMAIL_RATE_WINDOW_MS }
      );
      if (!localLimit.allowed) {
        return rateLimitResponse(localLimit.retryAfterSeconds, "Email sending limit reached. Try again later.");
      }
      return queueDepositReceipt(request, authorization);
    });
  });
}
