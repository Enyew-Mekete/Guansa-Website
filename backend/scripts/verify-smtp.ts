import dotenv from 'dotenv';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import {
  sendDiagnosticTestEmail,
  verifyEmailTransport,
} from '../server/services/notificationService.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootEnvPath = path.resolve(__dirname, '../../.env');
const nodeExtraCaBeforeDotenv = process.env.NODE_EXTRA_CA_CERTS?.trim() || '';
dotenv.config({ path: rootEnvPath });

function getArgValue(prefix: string): string | undefined {
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length).trim() : undefined;
}

function describeCaEnv(label: string, value: string | undefined): string {
  if (!value) return '(unset)';
  const cleaned = value.trim().replace(/^['"]|['"]$/g, '');
  const resolved = path.resolve(cleaned);
  if (!fs.existsSync(resolved)) {
    return `FILE NOT FOUND (${resolved})`;
  }
  const content = fs.readFileSync(resolved, 'utf8');
  const certCount = (content.match(/-----BEGIN CERTIFICATE-----/g) || []).length;
  if (certCount === 0) {
    return `INVALID FORMAT — not PEM (${resolved})`;
  }
  return `valid PEM (${certCount} cert${certCount === 1 ? '' : 's'}) at ${resolved}`;
}

function formatDn(dn: Record<string, string | string[]> | undefined): string {
  if (!dn) return '(unknown)';
  const parts: string[] = [];
  for (const key of ['CN', 'O', 'OU', 'C']) {
    const val = dn[key];
    if (val) parts.push(`${key}=${Array.isArray(val) ? val.join(',') : val}`);
  }
  return parts.length ? parts.join(', ') : JSON.stringify(dn);
}

/**
 * Read-only TLS handshake inspection to reveal the certificate issuer chain
 * when verification fails. Sends NO SMTP commands, NO credentials, and NO data.
 */
async function inspectServerCertificateChain(host: string, port: number): Promise<void> {
  console.log(`\nInspecting TLS certificate chain presented by ${host}:${port} (read-only, no credentials sent)...`);

  const inspectTlsSocket = (baseSocket?: net.Socket) =>
    new Promise<void>((resolve) => {
      const tlsSocket = tls.connect(
        {
          host,
          port,
          socket: baseSocket,
          servername: host,
          minVersion: 'TLSv1.2',
          // Diagnostic-only handshake: immediately destroyed after reading public X.509 cert metadata.
          rejectUnauthorized: false,
        },
        () => {
          const authError = tlsSocket.authorizationError;
          console.log(`TLS Authorized with current store: ${tlsSocket.authorized ? 'YES' : `NO (${String(authError)})`}`);
          let cert = tlsSocket.getPeerCertificate(true);
          const seen = new Set<string>();
          let depth = 0;
          while (cert && Object.keys(cert).length > 0 && depth < 10) {
            const fp = cert.fingerprint256 || `${depth}`;
            if (seen.has(fp)) break;
            seen.add(fp);
            console.log(`  [${depth}] Subject: ${formatDn(cert.subject as unknown as Record<string, string>)}`);
            console.log(`      Issuer : ${formatDn(cert.issuer as unknown as Record<string, string>)}`);
            console.log(`      Valid  : ${cert.valid_from} -> ${cert.valid_to}`);
            if (!cert.issuerCertificate || cert.issuerCertificate === cert) break;
            cert = cert.issuerCertificate;
            depth += 1;
          }
          tlsSocket.destroy();
          resolve();
        },
      );
      tlsSocket.setTimeout(10000, () => {
        console.log('  TLS handshake inspection timed out.');
        tlsSocket.destroy();
        resolve();
      });
      tlsSocket.on('error', (err) => {
        console.log(`  TLS inspection error: ${err.message}`);
        tlsSocket.destroy();
        resolve();
      });
    });

  if (port === 465) {
    await inspectTlsSocket();
    return;
  }

  // Perform plain STARTTLS negotiation first on port 587 (no AUTH, no credentials).
  await new Promise<void>((resolve) => {
    const socket = net.connect({ host, port });
    let buffer = '';
    let step = 0;

    socket.setTimeout(10000, () => {
      console.log('  STARTTLS inspection timed out.');
      socket.destroy();
      resolve();
    });
    socket.on('error', (err) => {
      console.log(`  TCP connection error: ${err.message}`);
      socket.destroy();
      resolve();
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (!buffer.endsWith('\r\n')) return;
      const lines = buffer.trim().split('\r\n');
      const lastLine = lines[lines.length - 1] || '';
      if (!/^\d{3} /.test(lastLine)) return;
      buffer = '';

      if (step === 0 && lastLine.startsWith('220 ')) {
        step = 1;
        socket.write('EHLO guansa-diagnostic.local\r\n');
      } else if (step === 1 && lastLine.startsWith('250 ')) {
        step = 2;
        socket.write('STARTTLS\r\n');
      } else if (step === 2 && lastLine.startsWith('220 ')) {
        socket.removeAllListeners('data');
        socket.removeAllListeners('error');
        socket.removeAllListeners('timeout');
        void inspectTlsSocket(socket).then(resolve);
      } else {
        console.log(`  Unexpected SMTP greeting/response: ${lastLine}`);
        socket.destroy();
        resolve();
      }
    });
  });
}

async function testSystemCaTrust(host: string, port: number): Promise<boolean | null> {
  const tlsWithSystemCa = tls as typeof tls & {
    getCACertificates?: (type: 'default' | 'system' | 'bundled' | 'extra') => string[];
  };
  if (typeof tlsWithSystemCa.getCACertificates !== 'function') return null;

  let systemCerts: string[] = [];
  try {
    systemCerts = tlsWithSystemCa.getCACertificates('system');
  } catch {
    return null;
  }
  if (!systemCerts.length) return false;

  const combinedCa = [...tls.rootCertificates, ...systemCerts];

  const checkTls = (baseSocket?: net.Socket) =>
    new Promise<boolean>((resolve) => {
      const sock = tls.connect(
        { host, port, socket: baseSocket, servername: host, minVersion: 'TLSv1.2', ca: combinedCa, rejectUnauthorized: true },
        () => {
          sock.destroy();
          resolve(true);
        },
      );
      sock.setTimeout(8000, () => {
        sock.destroy();
        resolve(false);
      });
      sock.on('error', () => {
        sock.destroy();
        resolve(false);
      });
    });

  if (port === 465) return checkTls();

  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host, port });
    let buffer = '';
    let step = 0;
    socket.setTimeout(8000, () => {
      socket.destroy();
      resolve(false);
    });
    socket.on('error', () => {
      socket.destroy();
      resolve(false);
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (!buffer.endsWith('\r\n')) return;
      const lines = buffer.trim().split('\r\n');
      const lastLine = lines[lines.length - 1] || '';
      if (!/^\d{3} /.test(lastLine)) return;
      buffer = '';
      if (step === 0 && lastLine.startsWith('220 ')) {
        step = 1;
        socket.write('EHLO guansa-diagnostic.local\r\n');
      } else if (step === 1 && lastLine.startsWith('250 ')) {
        step = 2;
        socket.write('STARTTLS\r\n');
      } else if (step === 2 && lastLine.startsWith('220 ')) {
        socket.removeAllListeners('data');
        socket.removeAllListeners('error');
        socket.removeAllListeners('timeout');
        void checkTls(socket).then(resolve);
      } else {
        socket.destroy();
        resolve(false);
      }
    });
  });
}

async function main(): Promise<void> {
  const nodeExtraCaAfterDotenv = process.env.NODE_EXTRA_CA_CERTS?.trim() || '';
  console.log("Guansa Ma'ed SMTP Diagnostic");
  console.log('----------------------------');
  console.log('Loaded .env path:', rootEnvPath);
  console.log('Node.js version:', process.version);
  console.log('NODE_EXTRA_CA_CERTS (OS before .env):', nodeExtraCaBeforeDotenv ? 'set' : '(unset)');
  console.log('NODE_EXTRA_CA_CERTS (resolved)      :', describeCaEnv('NODE_EXTRA_CA_CERTS', nodeExtraCaAfterDotenv));
  console.log('SMTP_CA_CERT_PATH                   :', describeCaEnv('SMTP_CA_CERT_PATH', process.env.SMTP_CA_CERT_PATH));
  console.log('SMTP_USE_SYSTEM_CA                  :', process.env.SMTP_USE_SYSTEM_CA || '(unset)');

  if (!nodeExtraCaBeforeDotenv && nodeExtraCaAfterDotenv) {
    console.log(
      '\nNOTE: NODE_EXTRA_CA_CERTS was defined inside .env rather than the OS environment.\n' +
        '      notificationService now loads it explicitly too, OR you can set it in Windows via setx.',
    );
  }

  const result = await verifyEmailTransport();
  console.log('\nSMTP Verification Result:');
  console.log(JSON.stringify(result, null, 2));

  if (!result.ok) {
    const host = result.host || 'smtp.gmail.com';
    const port = result.port || 587;
    if (/certificate|TLS|CERT|ISSUER/i.test(`${result.errorCode ?? ''} ${result.errorMessage ?? ''}`)) {
      await inspectServerCertificateChain(host, port);
      const trustedBySystemCa = await testSystemCaTrust(host, port);
      if (trustedBySystemCa === true) {
        console.log(
          '\nGOOD NEWS: Your Windows/OS System CA Store ALREADY trusts this certificate chain!\n' +
            'Add this line to your root .env (keeps strict TLS verification enabled):\n' +
            '  SMTP_USE_SYSTEM_CA=true\n' +
            'Or run Node with: --use-system-ca',
        );
      } else if (trustedBySystemCa === false) {
        console.log(
          '\nThe Windows/OS System CA Store did NOT trust this chain either.\n' +
            'Check the [1]/[2] Issuer printed above: export that Root CA as a Base-64 PEM file\n' +
            'and point SMTP_CA_CERT_PATH to it, or exclude smtp.gmail.com from your antivirus SSL scanner.',
        );
      }
    }
    process.exitCode = 1;
    return;
  }

  const sendTestRecipient = getArgValue('--send-test=');
  if (sendTestRecipient) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(sendTestRecipient)) {
      console.error('\nInvalid --send-test email address.');
      process.exitCode = 1;
      return;
    }
    console.log(`\nSending non-OTP test email to ${sendTestRecipient}...`);
    const delivery = await sendDiagnosticTestEmail(sendTestRecipient);
    console.log(JSON.stringify(delivery, null, 2));
    if (!delivery.ok) {
      process.exitCode = 1;
    }
  } else {
    console.log('\nTip: pass --send-test=your-email@gmail.com to send a non-OTP test email.');
  }
}

main().catch((error: unknown) => {
  console.error('[verify-smtp] Unexpected error:', error instanceof Error ? error.message : error);
  process.exit(1);
});
