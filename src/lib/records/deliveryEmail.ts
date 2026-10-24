import QRCode from "qrcode";
import type {SendMailParams} from "@/lib/mailer";
import {escapeHtml} from "@/lib/manualVerification/email";

/**
 * The email a clinic sends when it issues a vaccination record: the claim link (button for the
 * phone, QR for a computer) that adds the record to the DogTag app, and the certificate PDF
 * attached. Same look and claim rules as the manual verification email
 * (`lib/manualVerification/email.ts`): opening the link grants nothing - the app redeems it.
 */
export interface RecordDeliveryEmailInput {
  to: string;
  ownerName: string;
  petName: string;
  /** e.g. "Rabies" - the record's `targetDisease`. */
  vaccine: string;
  clinicName: string;
  claimUrl: string;
  expiresAt: Date;
  /** The public origin's host, for the footer (e.g. vet.dogtagapp.com). */
  siteHost: string;
  certificate?: {filename: string; pdf: Buffer};
}

const QR_CID = "dogtag-record-claim-qr";

export async function buildRecordDeliveryEmail(input: RecordDeliveryEmailInput): Promise<SendMailParams> {
  const expires = input.expiresAt.toLocaleDateString("en-US", {year: "numeric", month: "long", day: "numeric", timeZone: "UTC"});
  const subject = `${input.petName}'s ${input.vaccine} vaccination record from ${input.clinicName}`;
  const certificateLine = input.certificate ? "The vaccination certificate is attached as a PDF." : "";

  const text = [
    `Hi ${input.ownerName},`,
    "",
    `${input.clinicName} has issued ${input.petName}'s ${input.vaccine} vaccination record. ${certificateLine}`.trim(),
    "",
    "On your phone, open this link to add the record to the DogTag app:",
    input.claimUrl,
    "",
    "On a computer? Scan the QR code in this email with your phone instead.",
    "",
    `This link works until ${expires}. If it expires, ask ${input.clinicName} to send a new one.`,
    "",
    input.clinicName,
  ].join("\n");

  const qrPng = await QRCode.toBuffer(input.claimUrl, {margin: 2, width: 320, color: {dark: "#1E1A19", light: "#FFFFFF"}});

  const html = `<!doctype html>
<html><body style="margin:0;background:#F2EEEC;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1E1A19">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" style="max-width:480px;background:#FFFFFF;border-radius:16px;padding:28px" cellpadding="0" cellspacing="0">
<tr><td>
<p style="margin:0 0 16px;font-size:16px">Hi ${escapeHtml(input.ownerName)},</p>
<p style="margin:0 0 20px;font-size:16px;line-height:1.5">${escapeHtml(input.clinicName)} has issued <strong>${escapeHtml(input.petName)}'s ${escapeHtml(input.vaccine)} vaccination record</strong>.${input.certificate ? " The vaccination certificate is attached as a PDF." : ""}</p>
<p style="margin:0 0 24px" align="center">
<a href="${escapeHtml(input.claimUrl)}" style="display:inline-block;background:#CE372D;color:#FFFFFF;text-decoration:none;font-weight:600;font-size:16px;padding:14px 24px;border-radius:10px">Add to the DogTag app</a>
</p>
<p style="margin:0 0 8px;font-size:14px;color:#625855" align="center">On a computer? Scan this with your phone:</p>
<p style="margin:0 0 20px" align="center"><img src="cid:${QR_CID}" width="200" height="200" alt="QR code for the same link"></p>
<p style="margin:0;font-size:13px;line-height:1.5;color:#625855">This link works until ${escapeHtml(expires)}. If it expires, ask ${escapeHtml(input.clinicName)} to send a new one.</p>
</td></tr></table>
<p style="margin:16px 0 0;font-size:12px;color:#625855" align="center">${escapeHtml(input.clinicName)} &middot; ${escapeHtml(input.siteHost)}</p>
</td></tr></table>
</body></html>`;

  return {
    to: input.to,
    subject,
    text,
    html,
    attachments: [
      {filename: "dogtag-qr-code.png", content: qrPng.toString("base64"), encoding: "base64", contentType: "image/png", cid: QR_CID},
      ...(input.certificate
        ? [{filename: input.certificate.filename, content: input.certificate.pdf.toString("base64"), encoding: "base64" as const, contentType: "application/pdf"}]
        : []),
    ],
  };
}
