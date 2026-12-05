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
  currentBalance: number | null;
  recordedBy: string;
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
  return `BDT ${value.toFixed(2)}`;
}

function buildReceipt(email: DepositReceiptEmail): { subject: string; text: string; html: string } {
  const balance = email.currentBalance === null
    ? "Not available"
    : `${formatAmount(Math.abs(email.currentBalance))}${email.currentBalance < 0 ? " due" : " credit"}`;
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

export async function sendDepositReceiptEmails(
  recipients: string[],
  receipt: DepositReceiptEmail
): Promise<void> {
  const smtpEmail = process.env.SMTP_EMAIL?.trim();
  const smtpPassword = process.env.SMTP_PASSWORD;
  if (!smtpEmail || !smtpPassword) {
    console.warn("Deposit receipt emails were skipped because SMTP is not configured.");
    return;
  }
  if (recipients.length === 0) return;

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user: smtpEmail, pass: smtpPassword },
  });
  const template = buildReceipt(receipt);
  const results = await Promise.allSettled(recipients.map((to) =>
    transporter.sendMail({
      from: { name: "Mess App", address: smtpEmail },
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
    })
  ));
  const failedCount = results.filter((result) => result.status === "rejected").length;
  if (failedCount > 0) {
    console.error("One or more deposit receipt emails failed to send.", {
      failedCount,
      recipientCount: recipients.length,
    });
  }
}
