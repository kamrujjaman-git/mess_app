import nodemailer from "nodemailer";
import { getAdminAuth, getAdminFirestore } from "@/lib/firebase-admin";
import { withIdempotency } from "@/lib/idempotency";
import { apiResponse, withApiObservability } from "@/lib/observability";
import { consumeRateLimit, rateLimitResponse } from "@/lib/rate-limit";

const EMAIL_RATE_LIMIT = 10;
const EMAIL_RATE_WINDOW_MS = 60 * 60 * 1000;
const SMTP_FAILURE_THRESHOLD = 5;
const SMTP_CIRCUIT_COOLDOWN_MS = 60 * 1000;
const SAFE_EMAIL_TAGS = new Set(["p", "br", "strong", "b", "em", "i", "ul", "ol", "li"]);

interface EmailNotification {
    type: "bazar" | "deposit";
    recipientName: string;
    amount: number;
    date: string;
    category: string;
    items: string;
    note: string;
    recordedBy: string;
    monthLabel: string;
    shareAmount?: number;
    summary?: {
        meals: number;
        totalCost: number;
        deposited: number;
        balance: number;
    };
}

let consecutiveSmtpFailures = 0;
let smtpCircuitOpenUntil = 0;

const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: {
        user: process.env.SMTP_EMAIL,
        pass: process.env.SMTP_PASSWORD,
    },
});

function escapeHtml(value: unknown): string {
    return String(value ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");
}

function sanitizeEmailHtml(value: string): string {
    const tokenPattern = /<[^>]*>/g;
    let result = "";
    let cursor = 0;
    let match: RegExpExecArray | null;

    while ((match = tokenPattern.exec(value)) !== null) {
        result += escapeHtml(value.slice(cursor, match.index));
        const tagMatch = match[0].match(/^<\s*(\/?)\s*([a-z][a-z0-9]*)\b[^>]*>$/i);
        if (tagMatch) {
            const tagName = tagMatch[2].toLowerCase();
            if (SAFE_EMAIL_TAGS.has(tagName)) {
                result += tagName === "br"
                    ? "<br>"
                    : `<${tagMatch[1] ? "/" : ""}${tagName}>`;
            }
        } else {
            result += escapeHtml(match[0]);
        }
        cursor = tokenPattern.lastIndex;
    }

    return result + escapeHtml(value.slice(cursor));
}

function normalizeRecipientEmails(value: unknown): string[] {
    const emailList = Array.isArray(value)
        ? value
        : typeof value === "string"
            ? [value]
            : [];

    return emailList
        .map((email) => String(email).trim())
        .filter((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

class SendEmailError extends Error {
    constructor(message: string, readonly status: number, readonly step: string) {
        super(message);
        this.name = "SendEmailError";
    }
}

function isInvalidIdTokenError(error: unknown): boolean {
    if (!isRecord(error) || typeof error.code !== "string") return false;
    return new Set([
        "auth/argument-error",
        "auth/id-token-expired",
        "auth/id-token-revoked",
        "auth/invalid-id-token",
        "auth/user-disabled",
        "auth/user-not-found",
    ]).has(error.code);
}

async function authorizeRequest(
    request: Request
): Promise<{ allowedRecipients: Set<string>; uid: string }> {
    const authorization = request.headers.get("authorization") ?? "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
    if (!token) {
        throw new SendEmailError("Sign in before sending email notifications.", 401, "authorization");
    }

    let decodedToken: Awaited<ReturnType<ReturnType<typeof getAdminAuth>["verifyIdToken"]>>;
    try {
        decodedToken = await getAdminAuth().verifyIdToken(token, true);
    } catch (error) {
        const invalidToken = isInvalidIdTokenError(error);
        throw new SendEmailError(
            invalidToken
                ? "The session is invalid or expired. Sign in again."
                : "Could not verify your session right now. Try again.",
            invalidToken ? 401 : 503,
            "token-verification"
        );
    }
    if (decodedToken.email_verified !== true || !decodedToken.email) {
        throw new SendEmailError("A verified system account is required.", 403, "account-validation");
    }

    let membersSnapshot;
    try {
        membersSnapshot = await getAdminFirestore().doc("settings/members").get();
    } catch {
        throw new SendEmailError("The member directory is temporarily unavailable.", 503, "member-lookup");
    }
    const members = membersSnapshot.data()?.members;
    if (!Array.isArray(members)) {
        throw new SendEmailError("The member directory is temporarily unavailable.", 503, "member-lookup");
    }

    const currentMembers = members.filter((member) =>
        member &&
        typeof member === "object" &&
        member.status !== "removed" &&
        member.isRemoved !== true &&
        typeof member.email === "string"
    );
    const activeMembers = currentMembers.filter((member) =>
        member.status !== "inactive" &&
        member.active !== false &&
        member.isBlocked !== true
    );
    const allowedRecipients = new Set(
        currentMembers
            .map((member) => String(member.email).trim().toLowerCase())
            .filter((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    );

    const superAdminEmail = (process.env.NEXT_PUBLIC_ADMIN_EMAIL ?? "").trim().toLowerCase();
    const callerEmail = decodedToken.email.trim().toLowerCase();
    const isActiveAdmin = callerEmail === superAdminEmail || activeMembers.some(
        (member) =>
            member.isAdmin === true &&
            typeof member.email === "string" &&
            member.email.trim().toLowerCase() === callerEmail
    );
    if (!isActiveAdmin) {
        throw new SendEmailError("An active administrator account is required.", 403, "account-validation");
    }

    return { allowedRecipients, uid: decodedToken.uid };
}

async function consumeEmailRateLimit(
    uid: string
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
    const firestore = getAdminFirestore();
    const rateLimitRef = firestore.doc(`rate_limits/email_${encodeURIComponent(uid)}`);

    return firestore.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(rateLimitRef);
        const now = Date.now();
        const windowStartedAt = snapshot.get("windowStartedAt");
        const count = snapshot.get("count");
        const windowStart = typeof windowStartedAt === "number" ? windowStartedAt : 0;
        const requestCount = typeof count === "number" ? count : 0;

        if (!snapshot.exists || now - windowStart >= EMAIL_RATE_WINDOW_MS || now < windowStart) {
            transaction.set(rateLimitRef, { windowStartedAt: now, count: 1 });
            return { allowed: true, retryAfterSeconds: 0 };
        }
        if (requestCount >= EMAIL_RATE_LIMIT) {
            return {
                allowed: false,
                retryAfterSeconds: Math.max(
                    1,
                    Math.ceil((windowStart + EMAIL_RATE_WINDOW_MS - now) / 1000)
                ),
            };
        }

        transaction.update(rateLimitRef, { count: requestCount + 1 });
        return { allowed: true, retryAfterSeconds: 0 };
    });
}

function parseEmailNotification(value: unknown): EmailNotification | null {
    if (!isRecord(value) || (value.type !== "bazar" && value.type !== "deposit")) return null;
    const stringField = (field: string, maxLength: number): string =>
        typeof value[field] === "string"
            ? String(value[field]).slice(0, maxLength)
            : "";
    const amount = Number(value.amount);
    const date = stringField("date", 40);
    const recipientName = stringField("recipientName", 120).trim();
    const recordedBy = stringField("recordedBy", 120).trim();
    const monthLabel = stringField("monthLabel", 80).trim();
    if (!recipientName || !date || !recordedBy || !monthLabel || !Number.isFinite(amount) || amount <= 0) {
        return null;
    }

    const summaryValue = isRecord(value.summary) ? value.summary : null;
    const summary = summaryValue
        ? {
            meals: Number(summaryValue.meals),
            totalCost: Number(summaryValue.totalCost),
            deposited: Number(summaryValue.deposited),
            balance: Number(summaryValue.balance),
        }
        : undefined;
    if (summary && Object.values(summary).some((item) => !Number.isFinite(item))) return null;

    const shareAmount = value.shareAmount === undefined ? undefined : Number(value.shareAmount);
    if (shareAmount !== undefined && (!Number.isFinite(shareAmount) || shareAmount < 0)) return null;

    return {
        type: value.type,
        recipientName,
        amount,
        date,
        category: stringField("category", 80),
        items: stringField("items", 500),
        note: stringField("note", 500),
        recordedBy,
        monthLabel,
        ...(shareAmount === undefined ? {} : { shareAmount }),
        ...(summary ? { summary } : {}),
    };
}

function formatEmailAmount(value: number): string {
    return `৳${value.toFixed(2)}`;
}

function buildEmailNotification(notification: EmailNotification): { html: string; text: string; subject: string } {
    const title = notification.type === "bazar" ? "Bazar receipt" : "Deposit confirmation";
    const subject = `${title} for ${notification.recipientName} — ${notification.date}`;
    const details = [
        { label: "Member", value: notification.recipientName },
        { label: "Amount", value: formatEmailAmount(notification.amount) },
        ...(notification.shareAmount === undefined
            ? []
            : [{ label: "Your share", value: formatEmailAmount(notification.shareAmount) }]),
        { label: "Date", value: notification.date },
        { label: "Month", value: notification.monthLabel },
        ...(notification.category
            ? [{ label: "Category", value: notification.category }]
            : []),
        ...(notification.items
            ? [{ label: "Items", value: notification.items }]
            : []),
        ...(notification.note ? [{ label: "Note", value: notification.note }] : []),
        { label: "Recorded by", value: notification.recordedBy },
        ...(notification.summary
            ? [
                { label: "Meals", value: String(notification.summary.meals) },
                { label: "Total cost", value: formatEmailAmount(notification.summary.totalCost) },
                { label: "Deposited to date", value: formatEmailAmount(notification.summary.deposited) },
                {
                    label: notification.summary.balance < 0 ? "Due balance" : "Credit balance",
                    value: formatEmailAmount(Math.abs(notification.summary.balance)),
                },
            ]
            : []),
    ];
    const rows = details.map(({ label, value }) => `
        <tr>
          <td style="padding:12px 16px;border-bottom:1px solid #eee4d8;color:#6b6259;font-size:12px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;vertical-align:top;">${escapeHtml(label)}</td>
          <td style="padding:12px 16px;border-bottom:1px solid #eee4d8;color:#302a25;font-size:14px;font-weight:600;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;">${escapeHtml(value)}</td>
        </tr>
    `).join("");
    const text = [
        `Hello ${notification.recipientName},`,
        "",
        title,
        ...details.map(({ label, value }) => `${label}: ${value}`),
        "",
        "Mess App",
    ].join("\n");
    const html = `
      <div style="margin:0;background:#FAF6F0;padding:32px 16px;font-family:Arial,Helvetica,sans-serif;color:#302a25;">
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:640px;margin:0 auto;border-collapse:separate;border-spacing:0;">
          <tr><td style="overflow:hidden;border:1px solid #eadfd2;border-radius:16px;background:#FAF6F0;">
            <div style="height:7px;background:#DF6C43;"></div>
            <div style="padding:26px 28px 18px;">
              <p style="display:inline-block;margin:0 0 14px;padding:7px 11px;border-radius:999px;background:#f4e4d8;color:#9e482d;font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;">Mess App</p>
              <h1 style="margin:0 0 8px;color:#302a25;font-size:25px;line-height:1.25;">${escapeHtml(title)}</h1>
              <p style="margin:0;color:#6b6259;font-size:15px;line-height:1.6;">Hello ${escapeHtml(notification.recipientName)}, here is your ${notification.type === "bazar" ? "bazar" : "deposit"} update for ${escapeHtml(notification.monthLabel)}.</p>
            </div>
            <div style="padding:0 20px 22px;">
              <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border:1px solid #eadfd2;border-collapse:collapse;background:#fffdf9;">
                <tbody>${rows}</tbody>
              </table>
            </div>
            <div style="border-top:1px solid #eadfd2;padding:16px 24px;text-align:center;color:#6b6259;font-size:12px;">Warm regards,<br><strong style="color:#2E6F56;">Mess App</strong></div>
          </td></tr>
        </table>
      </div>
    `;
    return { html, text, subject };
}

function getSmtpCircuitRetryAfter(now = Date.now()): number {
    if (smtpCircuitOpenUntil <= now) {
        smtpCircuitOpenUntil = 0;
        consecutiveSmtpFailures = 0;
        return 0;
    }
    return Math.max(1, Math.ceil((smtpCircuitOpenUntil - now) / 1000));
}

function recordSmtpFailure(now = Date.now()) {
    consecutiveSmtpFailures += 1;
    if (consecutiveSmtpFailures >= SMTP_FAILURE_THRESHOLD) {
        smtpCircuitOpenUntil = now + SMTP_CIRCUIT_COOLDOWN_MS;
    }
}

function recordSmtpSuccess() {
    consecutiveSmtpFailures = 0;
    smtpCircuitOpenUntil = 0;
}

async function sendEmailAuthorized(
    request: Request,
    authorization: { allowedRecipients: Set<string>; uid: string }
): Promise<Response> {
    let parsedBody: unknown;
    try {
        parsedBody = await request.json();
    } catch {
        return apiResponse(
            { ok: false, error: "A valid JSON request body is required.", step: "body-parsing" },
            400,
            "body-parsing"
        );
    }
    const body = isRecord(parsedBody) ? parsedBody : {};
    const recipientEmails = normalizeRecipientEmails(
        body.emails ?? body.email ?? body.recipientEmail
    ).map((email) => email.toLowerCase());

    if (recipientEmails.some((email) => !authorization.allowedRecipients.has(email))) {
        return apiResponse(
            { ok: false, error: "Recipients must be members of the mess.", step: "recipient-validation" },
            403,
            "recipient-validation"
        );
    }
    if (recipientEmails.length > 20) {
        return apiResponse(
            { ok: false, error: "Too many recipients.", step: "recipient-validation" },
            400,
            "recipient-validation"
        );
    }
    if (recipientEmails.length === 0) {
        return apiResponse({ ok: true, sent: 0, message: "No recipient emails provided." });
    }
    const hasStructuredNotification = typeof body.notification !== "undefined";
    const notification = hasStructuredNotification
        ? parseEmailNotification(body.notification)
        : null;
    if (hasStructuredNotification && !notification) {
        return apiResponse(
            { ok: false, error: "A valid email notification is required.", step: "notification-validation" },
            400,
            "notification-validation"
        );
    }
    if (!process.env.SMTP_EMAIL || !process.env.SMTP_PASSWORD) {
        return apiResponse({
            ok: true,
            sent: 0,
            skipped: true,
            message: "Email service is not configured.",
        });
    }

    const circuitRetryAfter = getSmtpCircuitRetryAfter();
    if (circuitRetryAfter > 0) {
        return apiResponse(
            {
                ok: false,
                error: "Email delivery is temporarily unavailable. Try again shortly.",
                step: "smtp-circuit-open",
            },
            503,
            "smtp-circuit-open",
            { "Retry-After": String(circuitRetryAfter) }
        );
    }

    let emailLimit: { allowed: boolean; retryAfterSeconds: number };
    try {
        emailLimit = await consumeEmailRateLimit(authorization.uid);
    } catch {
        return apiResponse(
            { ok: false, error: "Email service is temporarily unavailable. Try again later.", step: "email-rate-limit" },
            503,
            "email-rate-limit"
        );
    }
    if (!emailLimit.allowed) {
        return rateLimitResponse(
            emailLimit.retryAfterSeconds,
            "Email sending limit reached. Try again later."
        );
    }

    const template = notification ? buildEmailNotification(notification) : null;
    const proposedSubject = template?.subject ??
        (typeof body.subject === "string" && body.subject.trim().length > 0
            ? body.subject
            : "Mess App Notification");
    const subject = proposedSubject.replace(/[\r\n\x00-\x1f\x7f]/g, " ").trim().slice(0, 200);
    const html = template?.html ??
        (typeof body.html === "string" && body.html.trim().length > 0
            ? sanitizeEmailHtml(body.html)
            : `<p>Mess App Update</p><p>Your latest mess update is ready.</p>`);
    const text = template?.text ??
        (typeof body.text === "string" && body.text.trim().length > 0
            ? body.text.slice(0, 10000)
            : "Mess App Update\nYour latest mess update is ready.");

    try {
        const info = await transporter.sendMail({
            from: `Mess App <${process.env.SMTP_EMAIL}>`,
            to: recipientEmails,
            subject,
            text,
            html,
            headers: {
                "X-Priority": "3",
                "X-MSMail-Priority": "Normal",
                Importance: "Normal",
                "X-Mailer": "Nodemailer",
            },
        });
        recordSmtpSuccess();
        return apiResponse({
            ok: true,
            sent: recipientEmails.length,
            messageId: info.messageId ?? null,
        });
    } catch {
        recordSmtpFailure();
        return apiResponse(
            { ok: false, error: "Email delivery failed. The data change was saved, but its notification could not be sent.", step: "smtp-send" },
            502,
            "smtp-send"
        );
    }
}

export async function POST(request: Request) {
    return withApiObservability(request, "/api/send-email", async () => {
        let authorization: { allowedRecipients: Set<string>; uid: string };
        try {
            authorization = await authorizeRequest(request);
        } catch (error) {
            if (error instanceof SendEmailError) {
                return apiResponse(
                    { ok: false, error: error.message, step: error.step },
                    error.status,
                    error.step
                );
            }
            return apiResponse(
                { ok: false, error: "Email authorization is temporarily unavailable.", step: "authorization" },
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
                return rateLimitResponse(
                    localLimit.retryAfterSeconds,
                    "Email sending limit reached. Try again later."
                );
            }
            return sendEmailAuthorized(request, authorization);
        });
    });
}
