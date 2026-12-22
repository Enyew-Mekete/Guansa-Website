import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import nodemailer, { type Transporter } from 'nodemailer';

export interface DispatchOptions {
  phone: string;
  email: string;
  name: string;
  code: string;
}

export interface ProviderStatus {
  name: string;
  configured: boolean;
  sent: boolean;
  provider: string;
  error?: string;
}

export interface DispatchResult {
  emailSent: boolean;
  smsSent: boolean;
  emailProvider: string;
  smsProvider: string;
  etherealPreviewUrl?: string;
  emailError?: string;
  emailErrorCode?: string;
  error?: string;
  providers: {
    gmailSmtp: ProviderStatus;
    twilioSms: ProviderStatus;
    africasTalkingSms: ProviderStatus;
    telegram: ProviderStatus;
  };
}

export interface EmailTransportVerificationResult {
  ok: boolean;
  host?: string;
  port?: number;
  secure?: boolean;
  requireTLS?: boolean;
  provider: string;
  caSource: string;
  errorCode?: string;
  errorMessage?: string;
  hint?: string;
  providersConfigured: {
    gmailSmtp: boolean;
    twilioSms: boolean;
    africasTalkingSms: boolean;
    telegram: boolean;
  };
}

interface EmailTransportConfig {
  transporter: Transporter;
  fromEmail: string;
  host: string;
  port: number;
  secure: boolean;
  requireTLS: boolean;
  provider: string;
  caSource: string;
}

interface SmsAttemptResult {
  sent: boolean;
  configured: boolean;
  provider: string;
  error?: string;
}

interface ClassifiedSmtpError {
  code: string;
  message: string;
  hint: string;
}

type MailRecipient = string | { address: string };

const TLS_ERROR_CODES = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

function readTrimmedEnv(...keys: string[]): string | undefined {
  for (const key of keys) {
    const raw = process.env[key];
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim();
    }
  }
  return undefined;
}

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function getMailRecipientAddress(recipient: MailRecipient): string {
  return (typeof recipient === 'string' ? recipient : recipient.address).toLowerCase();
}

function normalizeEthiopianPhone(phone: string): string {
  const trimmed = phone.trim();
  const digits = trimmed.replace(/\D/g, '');

  if (digits.startsWith('251')) {
    return `+${digits}`;
  }
  if (digits.startsWith('0') && digits.length === 10) {
    return `+251${digits.slice(1)}`;
  }
  if (digits.length === 9) {
    return `+251${digits}`;
  }
  return trimmed.startsWith('+') ? `+${digits}` : trimmed;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return entities[character];
  });
}

function readPemBundle(envName: string, rawPath: string): { pem: string; resolvedPath: string } {
  const resolvedPath = path.resolve(stripOuterQuotes(rawPath));
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(
      `${envName} does not point to an existing file (${resolvedPath}). Provide a valid PEM root CA bundle path.`,
    );
  }
  const customPem = fs.readFileSync(resolvedPath, 'utf8');
  if (!customPem.includes('-----BEGIN CERTIFICATE-----')) {
    throw new Error(
      `${envName} (${resolvedPath}) must be a PEM-encoded certificate starting with -----BEGIN CERTIFICATE----- (not binary DER).`,
    );
  }
  return { pem: customPem, resolvedPath };
}

function getSystemCaCertificates(): string[] | null {
  const tlsWithSystemCa = tls as typeof tls & {
    getCACertificates?: (type: 'default' | 'system' | 'bundled' | 'extra') => string[];
  };
  if (typeof tlsWithSystemCa.getCACertificates !== 'function') {
    return null;
  }
  try {
    const certs = tlsWithSystemCa.getCACertificates('system');
    return Array.isArray(certs) && certs.length > 0 ? certs : null;
  } catch {
    return null;
  }
}

function loadTrustedCaCertificates(): { ca?: string[]; caSource: string } {
  const extraCaPath = readTrimmedEnv('SMTP_CA_CERT_PATH');
  const nodeExtraCa = readTrimmedEnv('NODE_EXTRA_CA_CERTS');
  const useSystemCa = readTrimmedEnv('SMTP_USE_SYSTEM_CA')?.toLowerCase() === 'true';

  const mergedCa: string[] = [...tls.rootCertificates];
  const sources: string[] = ['Node.js default roots'];
  let hasCustomCa = false;

  if (useSystemCa) {
    const systemCerts = getSystemCaCertificates();
    if (!systemCerts) {
      throw new Error(
        'SMTP_USE_SYSTEM_CA=true requires Node.js 22.15+ / 24+ with OS certificate store access.',
      );
    }
    mergedCa.push(...systemCerts);
    sources.push(`OS system CA store (${systemCerts.length} certs)`);
    hasCustomCa = true;
  }

  // Explicitly load NODE_EXTRA_CA_CERTS here as well in case it was defined in .env
  // (Node itself only reads NODE_EXTRA_CA_CERTS before dotenv.config() runs).
  // If a stale global OS NODE_EXTRA_CA_CERTS points to a missing file, warn and
  // match Node's own ignore behavior so SMTP_USE_SYSTEM_CA / SMTP_CA_CERT_PATH still work.
  if (nodeExtraCa) {
    try {
      const { pem } = readPemBundle('NODE_EXTRA_CA_CERTS', nodeExtraCa);
      mergedCa.push(pem);
      sources.push('NODE_EXTRA_CA_CERTS');
      hasCustomCa = true;
    } catch (error) {
      console.warn(
        '[Email Gateway] Ignoring invalid/missing NODE_EXTRA_CA_CERTS:',
        error instanceof Error ? error.message : error,
      );
      sources.push('NODE_EXTRA_CA_CERTS (ignored — file missing or invalid)');
    }
  }

  if (extraCaPath) {
    const { pem } = readPemBundle('SMTP_CA_CERT_PATH', extraCaPath);
    mergedCa.push(pem);
    sources.push('SMTP_CA_CERT_PATH');
    hasCustomCa = true;
  }

  return {
    ca: hasCustomCa ? mergedCa : undefined,
    caSource: sources.join(' + '),
  };
}

export function classifySmtpError(error: unknown): ClassifiedSmtpError {
  const err = error as { code?: unknown; responseCode?: unknown; message?: unknown } | undefined;
  const code = typeof err?.code === 'string' ? err.code : '';
  const responseCode = typeof err?.responseCode === 'number' ? err.responseCode : undefined;
  const rawMessage = error instanceof Error ? error.message : 'Unknown email delivery error.';

  if (
    TLS_ERROR_CODES.has(code) ||
    /self[- ]signed certificate|unable to verify the first certificate|unable to get local issuer certificate/i.test(rawMessage)
  ) {
    return {
      code: code || 'TLS_CERT_ERROR',
      message: `TLS certificate verification failed: ${rawMessage}`,
      hint:
        'A proxy, antivirus TLS scanner, or incomplete certificate chain is interrupting the SMTP connection. ' +
        'Keep TLS verification enabled and trust the inspecting root CA via NODE_EXTRA_CA_CERTS or SMTP_CA_CERT_PATH (PEM), ' +
        'or exclude smtp.gmail.com from antivirus SSL scanning. Do NOT set rejectUnauthorized: false.',
    };
  }

  if (code === 'EAUTH' || responseCode === 535 || responseCode === 534 || /Invalid login|Username and Password not accepted/i.test(rawMessage)) {
    return {
      code: code || 'EAUTH',
      message: 'Gmail SMTP authentication failed. Check SMTP_USER and the 16-character Google App Password in SMTP_PASS.',
      hint: 'Enable 2-Step Verification on the Google account, generate a fresh 16-character App Password, update SMTP_PASS in .env, and restart the server.',
    };
  }

  if (code === 'ETIMEDOUT' || code === 'ESOCKET' || code === 'ECONNREFUSED' || code === 'ECONNRESET') {
    return {
      code,
      message: `Unable to reach the SMTP server (${code}). Check SMTP_HOST, SMTP_PORT, firewall, and outbound network rules.`,
      hint: 'Try SMTP_PORT=587 (STARTTLS) if port 465 is blocked, or check outbound firewall/ISP restrictions.',
    };
  }

  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EHOSTUNREACH') {
    return {
      code,
      message: `SMTP host lookup or routing failed (${code}). Check DNS and SMTP_HOST.`,
      hint: 'Verify SMTP_HOST is set to smtp.gmail.com and that the server has working DNS resolution.',
    };
  }

  return {
    code: code || 'SMTP_ERROR',
    message: rawMessage,
    hint: 'Review SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, and SMTP_FROM configuration and re-run npm run verify:smtp.',
  };
}

export function getNotificationProviderStatus(): EmailTransportVerificationResult['providersConfigured'] {
  return {
    gmailSmtp: Boolean(
      readTrimmedEnv('SMTP_USER', 'GMAIL_USER') &&
      readTrimmedEnv('SMTP_PASS', 'GMAIL_APP_PASSWORD'),
    ),
    twilioSms: Boolean(
      readTrimmedEnv('TWILIO_ACCOUNT_SID') &&
      readTrimmedEnv('TWILIO_AUTH_TOKEN') &&
      readTrimmedEnv('TWILIO_PHONE_NUMBER'),
    ),
    africasTalkingSms: Boolean(
      readTrimmedEnv('AFRICASTALKING_API_KEY') &&
      readTrimmedEnv('AFRICASTALKING_USERNAME'),
    ),
    telegram: Boolean(
      readTrimmedEnv('TELEGRAM_BOT_TOKEN') &&
      readTrimmedEnv('TELEGRAM_CHAT_ID'),
    ),
  };
}

/**
 * Creates a real, TLS-verified SMTP transporter supporting:
 * - Port 587 with mandatory STARTTLS (requireTLS: true)
 * - Port 465 with implicit TLS (secure: true)
 *
 * Certificate validation is ALWAYS enabled. To trust a corporate/inspection
 * root CA, set NODE_EXTRA_CA_CERTS or SMTP_CA_CERT_PATH to a valid PEM file.
 */
export function createEmailTransporter(): EmailTransportConfig {
  const smtpUser = readTrimmedEnv('SMTP_USER', 'GMAIL_USER');
  const smtpPass = readTrimmedEnv('SMTP_PASS', 'GMAIL_APP_PASSWORD');

  if (!smtpUser || !smtpPass) {
    throw new Error(
      'Gmail OTP is not configured. Set SMTP_USER to your Gmail address and SMTP_PASS to a 16-character Google App Password in the root .env file, then restart the server.',
    );
  }

  if (/YOUR_|APP_PASSWORD|CHANGEME/i.test(smtpPass)) {
    throw new Error(
      'SMTP_PASS is still a placeholder. Replace it in .env with a real 16-character Google App Password, then restart the server.',
    );
  }

  const smtpHost =
    readTrimmedEnv('SMTP_HOST') ||
    (smtpUser.toLowerCase().endsWith('@gmail.com') ? 'smtp.gmail.com' : undefined);

  if (!smtpHost) {
    throw new Error('SMTP_HOST is not configured.');
  }

  const rawPort = readTrimmedEnv('SMTP_PORT');
  const smtpPort = rawPort ? Number(rawPort) : 587;
  if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) {
    throw new Error('SMTP_PORT must be a valid port number (recommended: 587 for STARTTLS or 465 for implicit TLS).');
  }

  const isGmail = smtpHost.toLowerCase().includes('gmail');
  const gmailAppPassword = smtpPass.replace(/\s/g, '');
  if (isGmail && !/^[a-z0-9]{16}$/i.test(gmailAppPassword)) {
    throw new Error(
      'Gmail SMTP_PASS must be a 16-character Google App Password (letters and numbers only, spaces optional).',
    );
  }

  const { ca, caSource } = loadTrustedCaCertificates();
  const secure = smtpPort === 465;
  const requireTLS = !secure && smtpPort === 587;
  const rawFrom = readTrimmedEnv('SMTP_FROM');
  const fromEmail = rawFrom ? stripOuterQuotes(rawFrom) : smtpUser;

  const transporter = nodemailer.createTransport({
    host: smtpHost,
    port: smtpPort,
    secure,
    requireTLS,
    auth: {
      user: smtpUser,
      pass: isGmail ? gmailAppPassword : smtpPass,
    },
    tls: {
      // Strictly keep certificate verification enabled.
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      servername: smtpHost,
      ...(ca ? { ca } : {}),
    },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000,
  });

  return {
    transporter,
    fromEmail,
    host: smtpHost,
    port: smtpPort,
    secure,
    requireTLS,
    provider: isGmail ? 'Gmail SMTP' : 'Custom SMTP Server',
    caSource,
  };
}

/**
 * Safely verifies SMTP configuration, TLS trust chain, and authentication
 * using Nodemailer's transporter.verify(). Never logs passwords or OTPs.
 */
export async function verifyEmailTransport(): Promise<EmailTransportVerificationResult> {
  const providersConfigured = getNotificationProviderStatus();
  let emailConfig: EmailTransportConfig | undefined;

  try {
    emailConfig = createEmailTransporter();
    await emailConfig.transporter.verify();
    return {
      ok: true,
      host: emailConfig.host,
      port: emailConfig.port,
      secure: emailConfig.secure,
      requireTLS: emailConfig.requireTLS,
      provider: emailConfig.provider,
      caSource: emailConfig.caSource,
      providersConfigured,
    };
  } catch (error) {
    const classified = classifySmtpError(error);
    return {
      ok: false,
      host: emailConfig?.host ?? readTrimmedEnv('SMTP_HOST'),
      port: emailConfig?.port ?? (readTrimmedEnv('SMTP_PORT') ? Number(readTrimmedEnv('SMTP_PORT')) : undefined),
      secure: emailConfig?.secure,
      requireTLS: emailConfig?.requireTLS,
      provider: emailConfig?.provider ?? 'Gmail SMTP',
      caSource: emailConfig?.caSource ?? 'Unavailable',
      errorCode: classified.code,
      errorMessage: classified.message,
      hint: classified.hint,
      providersConfigured,
    };
  } finally {
    emailConfig?.transporter.close();
  }
}

/**
 * Sends a non-OTP connectivity test email to confirm real Gmail delivery.
 */
export async function sendDiagnosticTestEmail(recipientEmail: string): Promise<{
  ok: boolean;
  messageId?: string;
  provider: string;
  errorCode?: string;
  errorMessage?: string;
  hint?: string;
}> {
  let emailConfig: EmailTransportConfig | undefined;
  try {
    emailConfig = createEmailTransporter();
    await emailConfig.transporter.verify();
    const info = await emailConfig.transporter.sendMail({
      from: emailConfig.fromEmail,
      to: recipientEmail,
      subject: "Guansa Ma'ed Admin Portal - SMTP Connectivity Test",
      text:
        "This is a connectivity test from the Guansa Ma'ed Admin Portal backend.\n" +
        'No OTP code or credential is included in this message.',
      html:
        '<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;border:2px solid #344BC2;border-radius:12px;">' +
        '<h2 style="color:#344BC2;margin:0 0 12px;">Guansa Ma\'ed SMTP Test Successful</h2>' +
        '<p style="color:#334155;font-size:14px;line-height:1.5;">Your Gmail SMTP connection, TLS certificate verification, and authentication are working properly.</p>' +
        '<p style="color:#64748b;font-size:12px;">No OTP code or sensitive data was included in this test email.</p>' +
        '</div>',
    });
    const accepted = Array.isArray(info.accepted) ? info.accepted : [];
    const rejected = Array.isArray(info.rejected) ? info.rejected : [];
    const recipientAccepted = accepted.some(
      (entry: MailRecipient) => getMailRecipientAddress(entry) === recipientEmail.toLowerCase(),
    );
    const recipientRejected = rejected.some(
      (entry: MailRecipient) => getMailRecipientAddress(entry) === recipientEmail.toLowerCase(),
    );
    if (!recipientAccepted || recipientRejected) {
      throw new Error('The SMTP server did not accept the test recipient.');
    }
    return { ok: true, messageId: info.messageId, provider: emailConfig.provider };
  } catch (error) {
    const classified = classifySmtpError(error);
    return {
      ok: false,
      provider: emailConfig?.provider ?? 'Gmail SMTP',
      errorCode: classified.code,
      errorMessage: classified.message,
      hint: classified.hint,
    };
  } finally {
    emailConfig?.transporter.close();
  }
}

async function tryTwilioSms(formattedPhone: string, smsMessage: string): Promise<SmsAttemptResult> {
  const accountSid = readTrimmedEnv('TWILIO_ACCOUNT_SID');
  const authToken = readTrimmedEnv('TWILIO_AUTH_TOKEN');
  const twilioNumber = readTrimmedEnv('TWILIO_PHONE_NUMBER');

  if (!accountSid || !authToken || !twilioNumber) {
    return {
      sent: false,
      configured: false,
      provider: 'Twilio SMS (not configured)',
    };
  }

  try {
    const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`;
    const body = new URLSearchParams({
      To: formattedPhone,
      From: twilioNumber,
      Body: smsMessage,
    });

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64'),
      },
      body: body.toString(),
    });

    if (response.ok) {
      console.info('[Twilio] SMS request accepted.');
      return { sent: true, configured: true, provider: 'Twilio SMS' };
    }

    console.warn(`[Twilio] Request failed with HTTP ${response.status}.`);
    return {
      sent: false,
      configured: true,
      provider: 'Twilio SMS',
      error: `Twilio returned HTTP ${response.status}.`,
    };
  } catch {
    console.warn('[Twilio] SMS request failed.');
    return {
      sent: false,
      configured: true,
      provider: 'Twilio SMS',
      error: 'Twilio request failed.',
    };
  }
}

async function tryAfricasTalkingSms(formattedPhone: string, smsMessage: string): Promise<SmsAttemptResult> {
  const atApiKey = readTrimmedEnv('AFRICASTALKING_API_KEY');
  const atUsername = readTrimmedEnv('AFRICASTALKING_USERNAME');

  if (!atApiKey || !atUsername) {
    return {
      sent: false,
      configured: false,
      provider: "Africa's Talking SMS (not configured)",
    };
  }

  try {
    const body = new URLSearchParams({
      username: atUsername,
      to: formattedPhone,
      message: smsMessage,
    });

    const response = await fetch('https://api.africastalking.com/version1/messaging', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        apiKey: atApiKey,
        Accept: 'application/json',
      },
      body: body.toString(),
    });

    if (response.ok) {
      const result = (await response.json()) as {
        SMSMessageData?: { Recipients?: Array<{ statusCode?: number }> };
      };
      const recipients = result?.SMSMessageData?.Recipients;
      const accepted =
        Array.isArray(recipients) &&
        recipients.some((recipient) => recipient.statusCode === 101 || recipient.statusCode === 100);

      if (accepted) {
        console.info("[Africa's Talking] SMS request accepted.");
        return { sent: true, configured: true, provider: "Africa's Talking SMS" };
      }

      console.warn("[Africa's Talking] Response did not confirm acceptance.");
      return {
        sent: false,
        configured: true,
        provider: "Africa's Talking SMS",
        error: "Africa's Talking did not confirm SMS acceptance.",
      };
    }

    console.warn(`[Africa's Talking] Request failed with HTTP ${response.status}.`);
    return {
      sent: false,
      configured: true,
      provider: "Africa's Talking SMS",
      error: `Africa's Talking returned HTTP ${response.status}.`,
    };
  } catch {
    console.warn("[Africa's Talking] SMS request failed.");
    return {
      sent: false,
      configured: true,
      provider: "Africa's Talking SMS",
      error: "Africa's Talking request failed.",
    };
  }
}

async function tryTelegramNotification(code: string): Promise<SmsAttemptResult> {
  const telegramToken = readTrimmedEnv('TELEGRAM_BOT_TOKEN');
  const telegramChatId = readTrimmedEnv('TELEGRAM_CHAT_ID');

  if (!telegramToken || !telegramChatId) {
    return {
      sent: false,
      configured: false,
      provider: 'Telegram Notification (not configured)',
    };
  }

  try {
    const url = `https://api.telegram.org/bot${telegramToken}/sendMessage`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: telegramChatId,
        text:
          `Guansa Ma'ed Admin verification\n\n` +
          `Passcode: ${code}\n` +
          `Expires in 5 minutes.`,
      }),
    });

    const result = (await response.json()) as { ok?: boolean };
    if (response.ok && result?.ok === true) {
      console.info('[Telegram] Notification accepted.');
      return {
        sent: true,
        configured: true,
        provider: 'Telegram Notification (not SMS)',
      };
    }

    return {
      sent: false,
      configured: true,
      provider: 'Telegram Notification (not SMS)',
      error: 'Telegram did not confirm message acceptance.',
    };
  } catch {
    console.warn('[Telegram] Notification request failed.');
    return {
      sent: false,
      configured: true,
      provider: 'Telegram Notification (not SMS)',
      error: 'Telegram request failed.',
    };
  }
}

/**
 * Main dispatcher: sends OTP email and optional SMS/Telegram notifications.
 *
 * SECURITY:
 * - Run this module only on the server.
 * - Generate and verify OTPs on the server.
 * - Never log OTP codes, SMTP passwords, or API tokens.
 * - Never report a notification as sent unless the provider confirms acceptance.
 */
export async function dispatchOtpNotifications({
  phone,
  email,
  name,
  code,
}: DispatchOptions): Promise<DispatchResult> {
  const notConfigured = (label: string): ProviderStatus => ({
    name: label,
    configured: false,
    sent: false,
    provider: `${label} (not configured)`,
  });

  if (!/^\d{6}$/.test(code)) {
    return {
      emailSent: false,
      smsSent: false,
      emailProvider: 'Not attempted',
      smsProvider: 'Not attempted',
      error: 'The OTP must contain exactly six digits.',
      providers: {
        gmailSmtp: notConfigured('Gmail SMTP'),
        twilioSms: notConfigured('Twilio SMS'),
        africasTalkingSms: notConfigured("Africa's Talking SMS"),
        telegram: notConfigured('Telegram Notification'),
      },
    };
  }

  let emailSent = false;
  let emailProvider = 'Unavailable';
  let emailError: string | undefined;
  let emailErrorCode: string | undefined;
  let emailConfigured = false;
  let emailConfig: EmailTransportConfig | undefined;

  const safeName = escapeHtml(name);
  const safePhone = escapeHtml(phone);
  const safeEmail = escapeHtml(email);

  // 1. REAL EMAIL DELIVERY (TLS certificate verification strictly enforced)
  try {
    emailConfig = createEmailTransporter();
    emailConfigured = true;
    emailProvider = emailConfig.provider;

    const htmlBody = `
      <div style="
        font-family:Arial,sans-serif;
        max-width:600px;
        margin:0 auto;
        background:#ffffff;
        border:2px solid #344BC2;
        border-radius:16px;
        overflow:hidden;
      ">
        <div style="
          background:#344BC2;
          padding:24px;
          text-align:center;
          color:#ffffff;
        ">
          <h1 style="margin:0;font-size:24px;">
            Guansa Ma'ed ጓንሳ ማዕድ
          </h1>
          <p style="margin:6px 0 0;color:#f59e0b;">
            Ethiopian Restaurant Admin Security
          </p>
        </div>

        <div style="padding:32px 24px;color:#344BC2;">
          <p style="font-size:16px;font-weight:bold;">
            Hello ${safeName},
          </p>

          <p style="font-size:14px;line-height:1.6;color:#333333;">
            A request was made to sign in to the Guansa Ma'ed Admin Portal.
          </p>

          <div style="margin:28px 0;text-align:center;">
            <span style="
              display:inline-block;
              font-family:monospace;
              font-size:32px;
              font-weight:800;
              letter-spacing:8px;
              color:#344BC2;
              background:#f1f5f9;
              padding:16px 28px;
              border-radius:12px;
              border:2px dashed #344BC2;
            ">${code}</span>
          </div>

          <p style="font-size:13px;color:#64748b;">
            This one-time code expires in
            <strong>5 minutes</strong>. Never share it with anyone.
          </p>

          <div style="
            border-top:1px solid #e2e8f0;
            padding-top:16px;
            font-size:12px;
            color:#64748b;
          ">
            <p>Registered phone: ${safePhone}</p>
            <p>Registered email: ${safeEmail}</p>
            <p>Guansa Ma'ed Restaurant · Addis Ababa, Ethiopia</p>
          </div>
        </div>
      </div>
    `;

    const info = await emailConfig.transporter.sendMail({
      from: emailConfig.fromEmail,
      to: email,
      subject: "Guansa Ma'ed Admin Portal - Verification Code",
      text:
        `Hello ${name},\n\n` +
        `Your Guansa Ma'ed Admin Portal verification code is ${code}.\n` +
        `It expires in 5 minutes. Do not share this code.`,
      html: htmlBody,
    });

    const acceptedRecipients = Array.isArray(info.accepted) ? info.accepted : [];
    const rejectedRecipients = Array.isArray(info.rejected) ? info.rejected : [];
    const recipientAccepted = acceptedRecipients.some(
      (recipient: MailRecipient) => getMailRecipientAddress(recipient) === email.toLowerCase(),
    );
    const recipientRejected = rejectedRecipients.some(
      (recipient: MailRecipient) => getMailRecipientAddress(recipient) === email.toLowerCase(),
    );

    if (!recipientAccepted || recipientRejected) {
      throw new Error('The SMTP server did not accept the recipient.');
    }

    emailSent = true;
    // Never log OTPs, recipient credentials, or SMTP passwords.
    console.info(`[Email Gateway] Message accepted by ${emailProvider}.`, {
      messageId: info.messageId,
      port: emailConfig.port,
      tlsMode: emailConfig.secure ? 'implicit-tls' : emailConfig.requireTLS ? 'starttls' : 'smtp',
    });
  } catch (error) {
    const classified = classifySmtpError(error);
    emailProvider = 'Failed';
    emailErrorCode = classified.code;
    emailError = classified.message;
    console.error(`[Email Gateway Error] [${classified.code}] ${classified.message}`);
  } finally {
    emailConfig?.transporter.close();
  }

  // 2. OPTIONAL SMS / TELEGRAM DELIVERY (attempts run only when configured)
  const formattedPhone = normalizeEthiopianPhone(phone);
  const smsMessage =
    `[Guansa Ma'ed] Hello ${name}, your verification code is ${code}. ` +
    `It expires in 5 minutes. Do not share it.`;

  const twilioResult = await tryTwilioSms(formattedPhone, smsMessage);
  const atResult = twilioResult.sent
    ? {
        sent: false,
        configured: Boolean(readTrimmedEnv('AFRICASTALKING_API_KEY') && readTrimmedEnv('AFRICASTALKING_USERNAME')),
        provider: "Africa's Talking SMS (skipped — Twilio accepted)",
      }
    : await tryAfricasTalkingSms(formattedPhone, smsMessage);
  const telegramResult =
    twilioResult.sent || atResult.sent
      ? {
          sent: false,
          configured: Boolean(readTrimmedEnv('TELEGRAM_BOT_TOKEN') && readTrimmedEnv('TELEGRAM_CHAT_ID')),
          provider: 'Telegram Notification (skipped — SMS accepted)',
        }
      : await tryTelegramNotification(code);

  const secondaryWinner = [twilioResult, atResult, telegramResult].find((entry) => entry.sent);
  const smsErrors = [twilioResult.error, atResult.error, telegramResult.error].filter(
    (value): value is string => Boolean(value),
  );

  if (!secondaryWinner) {
    console.warn('[SMS Gateway] No configured provider accepted the notification.');
  }

  const errors = [emailError, ...smsErrors].filter((value): value is string => Boolean(value));

  return {
    emailSent,
    smsSent: Boolean(secondaryWinner),
    emailProvider,
    smsProvider: secondaryWinner ? secondaryWinner.provider : 'Unavailable (no confirmed provider)',
    emailError,
    emailErrorCode,
    error: errors.length ? errors.join(' ') : undefined,
    providers: {
      gmailSmtp: {
        name: 'Gmail SMTP',
        configured: emailConfigured,
        sent: emailSent,
        provider: emailProvider,
        error: emailError,
      },
      twilioSms: {
        name: 'Twilio SMS',
        configured: twilioResult.configured,
        sent: twilioResult.sent,
        provider: twilioResult.provider,
        error: twilioResult.error,
      },
      africasTalkingSms: {
        name: "Africa's Talking SMS",
        configured: atResult.configured,
        sent: atResult.sent,
        provider: atResult.provider,
        error: atResult.error,
      },
      telegram: {
        name: 'Telegram Notification',
        configured: telegramResult.configured,
        sent: telegramResult.sent,
        provider: telegramResult.provider,
        error: telegramResult.error,
      },
    },
  };
}
