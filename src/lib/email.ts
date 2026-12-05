import nodemailer from "nodemailer";
import type { Firestore } from "firebase-admin/firestore";
import { SUPER_ADMIN_EMAIL } from "@/lib/roles";

const EMAIL_RATE_LIMIT = 10;
const EMAIL_RATE_WINDOW_MS = 60 * 60 * 1000;

export interface DepositReceiptEmail {
  memberName: string;
  amount: number;
  date: string;
  note: string;
  currentBalance: number;
  recordedBy: string;
}

export interface EmailDeliveryError {
  recipient: string | null;
  code: string | null;
  responseCode: number | null;
  command: string | null;
  message: string;
}

export interface EmailDeliveryResult {
  attempted: number;
  sent: number;
  failed: number;
  errors: EmailDeliveryError[];
}

export interface SmtpHealthResult {
  configured: boolean;
  smtpUserMasked: string | null;
  verified: boolean;
  error: Omit<EmailDeliveryError, "recipient"> | null;
}

interface SmtpCredentials {
  email: string;
  password: string;
}

function stripSurroundingQuotes(value: string | undefined): string {
  const trimmed = value?.trim() ?? "";
  const quoted = trimmed.match(/^(['"])([\s\S]*)\1$/);
  return quoted ? quoted[2].trim() : trimmed;
}

function getSmtpCredentials(): SmtpCredentials {
  return {
    email: stripSurroundingQuotes(process.env.SMTP_EMAIL),
    password: stripSurroundingQuotes(process.env.SMTP_PASSWORD).replace(/\s+/g, ""),
  };
}

function maskEmail(email: string): string {
  const [localPart, domain] = email.split("@");
  if (!localPart || !domain) return "configured";
  return `${localPart.slice(0, 1)}***@${domain}`;
}

function createSmtpTransporter(credentials: SmtpCredentials) {
  return nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    auth: { user: credentials.email, pass: credentials.password },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function getSmtpErrorDetails(
  error: unknown,
  password: string
): Omit<EmailDeliveryError, "recipient"> {
  const record = isRecord(error) ? error : {};
  const rawMessage = error instanceof Error
    ? error.message
    : typeof record.message === "string"
      ? record.message
      : String(error);
  return {
    code: typeof record.code === "string" ? record.code : null,
    responseCode: typeof record.responseCode === "number" ? record.responseCode : null,
    command: typeof record.command === "string" ? record.command : null,
    message: password ? rawMessage.split(password).join("[REDACTED]") : rawMessage,
  };
}

function notConfiguredError(): Omit<EmailDeliveryError, "recipient"> {
  return {
    code: "SMTP_NOT_CONFIGURED",
    responseCode: null,
    command: null,
    message: "SMTP_EMAIL or SMTP_PASSWORD is not configured.",
  };
}

export async function verifySmtpTransport(): Promise<SmtpHealthResult> {
  const credentials = getSmtpCredentials();
  const configured = Boolean(credentials.email && credentials.password);
  const smtpUserMasked = credentials.email ? maskEmail(credentials.email) : null;
  if (!configured) {
    return {
      configured: false,
      smtpUserMasked,
      verified: false,
      error: notConfiguredError(),
    };
  }

  let transporter: ReturnType<typeof createSmtpTransporter> | undefined;
  try {
    transporter = createSmtpTransporter(credentials);
    await transporter.verify();
    return { configured: true, smtpUserMasked, verified: true, error: null };
  } catch (error) {
    const details = getSmtpErrorDetails(error, credentials.password);
    console.error("SMTP health verification failed.", details);
    return { configured: true, smtpUserMasked, verified: false, error: details };
  } finally {
    transporter?.close();
  }
}

export async function consumeDepositEmailRateLimit(
  firestore: Firestore,
  uid: string
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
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
        retryAfterSeconds: Math.max(1, Math.ceil((windowStart + EMAIL_RATE_WINDOW_MS - now) / 1000)),
      };
    }

    transaction.update(rateLimitRef, { count: requestCount + 1 });
    return { allowed: true, retryAfterSeconds: 0 };
  });
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatAmount(value: number): string {
  return `BDT ${Math.abs(value).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function buildReceipt(email: DepositReceiptEmail): { subject: string; text: string; html: string } {
  const balance = `${email.currentBalance < 0 ? "-" : ""}${formatAmount(email.currentBalance)}`;
  const rows = [
    ["Member name", email.memberName],
    ["Deposit amount", formatAmount(email.amount)],
    ["Date", email.date],
    ["Note", email.note || "No note"],
    ["Updated current balance", balance],
    ["Recorded by", email.recordedBy],
  ];
  const subject = `Deposit receipt for ${email.memberName} - ${email.date}`;
  const text = [
    `Deposit receipt for ${email.memberName}`,
    "",
    ...rows.map(([label, value]) => `${label}: ${value}`),
    "",
    "Mess App",
  ].join("\n");
  const htmlRows = rows.map(([label, value]) => `
    <tr>
      <th scope="row" style="padding:12px 14px;border-bottom:1px solid #e8e1d7;text-align:left;color:#66736a;font-size:13px;font-weight:600;vertical-align:top;">${escapeHtml(label)}</th>
      <td style="padding:12px 14px;border-bottom:1px solid #e8e1d7;text-align:right;color:#26342d;font-size:14px;line-height:1.5;overflow-wrap:anywhere;">${escapeHtml(value)}</td>
    </tr>
  `).join("");
  const html = `
    <!doctype html>
    <html lang="en">
      <body style="margin:0;padding:24px 12px;background:#f7f4ed;color:#26342d;font-family:Arial,Helvetica,sans-serif;">
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:600px;margin:0 auto;border:1px solid #e8e1d7;border-radius:16px;background:#fffdf8;">
          <tr><td style="padding:24px 24px 12px;">
            <p style="margin:0 0 8px;color:#52735f;font-size:12px;font-weight:700;">Mess App</p>
            <h1 style="margin:0;color:#26342d;font-size:22px;line-height:1.3;">Deposit receipt</h1>
            <p style="margin:8px 0 0;color:#66736a;font-size:14px;line-height:1.5;">A deposit entry has been recorded.</p>
          </td></tr>
          <tr><td style="padding:12px 16px 20px;">
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;background:#fffdf8;">
              <tbody>${htmlRows}</tbody>
            </table>
          </td></tr>
          <tr><td style="padding:16px 24px;border-top:1px solid #e8e1d7;text-align:center;color:#66736a;font-size:12px;">Mess App</td></tr>
        </table>
      </body>
    </html>
  `;
  return { subject, text, html };
}

function getRecipientAddress(value: unknown): string {
  if (typeof value === "string") return value.trim().toLowerCase();
  if (isRecord(value) && typeof value.address === "string") {
    return value.address.trim().toLowerCase();
  }
  return "";
}

export async function sendDepositReceiptEmails(
  recipients: string[],
  receipt: DepositReceiptEmail
): Promise<EmailDeliveryResult> {
  const validRecipients = [...new Set(recipients
    .map((recipient) => recipient.trim().toLowerCase())
    .filter((recipient) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)))];
  if (validRecipients.length === 0) {
    return { attempted: 0, sent: 0, failed: 0, errors: [] };
  }

  const credentials = getSmtpCredentials();
  if (!credentials.email || !credentials.password) {
    const details = notConfiguredError();
    console.error("Deposit receipt email delivery failed.", details);
    return {
      attempted: validRecipients.length,
      sent: 0,
      failed: validRecipients.length,
      errors: [{ recipient: null, ...details }],
    };
  }

  let transporter: ReturnType<typeof createSmtpTransporter> | undefined;
  try {
    const mailer = createSmtpTransporter(credentials);
    transporter = mailer;
    const template = buildReceipt(receipt);
    const results = await Promise.allSettled(validRecipients.map(async (to) => {
      const info = await mailer.sendMail({
        from: { name: "Mess App", address: credentials.email },
        replyTo: { name: "Mess App", address: SUPER_ADMIN_EMAIL },
        to,
        subject: template.subject,
        text: template.text,
        html: template.html,
        headers: {
          "X-Priority": "3",
          "X-MSMail-Priority": "Normal",
          Importance: "Normal",
        },
      });
      const accepted = Array.isArray(info.accepted) && info.accepted.some((recipient: unknown) =>
        getRecipientAddress(recipient) === to
      );
      if (!accepted) {
        const response = typeof info.response === "string" ? info.response : "SMTP did not accept this recipient.";
        const responseCode = Number(response.match(/^(\d{3})/)?.[1]);
        const error = new Error(response);
        Object.assign(error, {
          code: "SMTP_RECIPIENT_REJECTED",
          responseCode: Number.isFinite(responseCode) ? responseCode : null,
          command: "RCPT TO",
        });
        throw error;
      }
    }));

    const errors: EmailDeliveryError[] = [];
    let sent = 0;
    results.forEach((result, index) => {
      if (result.status === "fulfilled") {
        sent += 1;
        return;
      }
      const details = getSmtpErrorDetails(result.reason, credentials.password);
      const deliveryError = {
        recipient: maskEmail(validRecipients[index]),
        ...details,
      };
      errors.push(deliveryError);
      console.error("Deposit receipt email delivery failed.", deliveryError);
    });
    return {
      attempted: validRecipients.length,
      sent,
      failed: validRecipients.length - sent,
      errors,
    };
  } catch (error) {
    const details = getSmtpErrorDetails(error, credentials.password);
    console.error("Deposit receipt email delivery could not be completed.", details);
    return {
      attempted: validRecipients.length,
      sent: 0,
      failed: validRecipients.length,
      errors: [{ recipient: null, ...details }],
    };
  } finally {
    transporter?.close();
  }
}
