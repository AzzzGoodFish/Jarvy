import type { Session } from "electron";
import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";

/** The window trusts only the Jarvy the person checked (A96): for its host, a certificate issued by the root they
 * accepted by its fingerprint and valid for the target hostname/IP; nothing else, whatever the system trusts. */
export function pin(session: Session, server: string, ca: string | null): void {
  if (!ca) { session.setCertificateVerifyProc((_request, callback) => callback(-3)); return; }
  const host = new URL(server).hostname.replace(/^\[|\]$/g, ""), root = new X509Certificate(ca);
  session.setCertificateVerifyProc((request, callback) => {
    if (request.hostname.replace(/^\[|\]$/g, "") !== host) return callback(-3);
    callback(issued(request.certificate.data, root, host) ? 0 : -2);
  });
}

/** Whether a certificate (PEM) is issued by `root`, within validity dates, and matches `expectedHost` (SAN/CN). */
export function issued(pem: string, root: X509Certificate, expectedHost?: string): boolean {
  try {
    const cert = new X509Certificate(pem), now = Date.now();
    if (now < Date.parse(cert.validFrom) || now > Date.parse(cert.validTo)) return false;
    if (expectedHost) {
      const cleanHost = expectedHost.replace(/^\[|\]$/g, "");
      const hostOk = isIP(cleanHost) !== 0 ? cert.checkIP(cleanHost) === cleanHost : Boolean(cert.checkHost(cleanHost));
      if (!hostOk) return false;
    }
    if (cert.fingerprint256 === root.fingerprint256) return true;
    return cert.checkIssued(root) && cert.verify(root.publicKey);
  } catch { return false; }
}
