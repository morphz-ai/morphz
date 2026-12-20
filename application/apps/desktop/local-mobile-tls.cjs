const { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } = require("node:crypto");
const { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");

const TLS_FILENAME = "local-mobile-tls.json";
const DEFAULT_VALIDITY_DAYS = 800; // Strictly under Apple's 825-day TLS limit.
const RENEW_WITHIN_MS = 30 * 24 * 60 * 60 * 1000;

function derLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLength(buf.length), buf]);
}

function derSeq(items) {
  return derTag(0x30, items);
}

function derSet(items) {
  return derTag(0x31, items);
}

function derCtx(num, content, constructed = true) {
  const tag = (constructed ? 0xa0 : 0x80) | num;
  return derTag(tag, content);
}

function derOid(dotted) {
  const parts = dotted.split(".").map((p) => Number(p));
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i];
    if (val === 0) {
      out.push(0);
      continue;
    }
    const octets = [];
    while (val > 0) {
      octets.unshift(val & 0x7f);
      val >>>= 7;
    }
    for (let j = 0; j < octets.length - 1; j++) octets[j] |= 0x80;
    out.push(...octets);
  }
  return derTag(0x06, Buffer.from(out));
}

function derInt(bufOrNum) {
  let buf = Buffer.isBuffer(bufOrNum) ? bufOrNum : Buffer.from([bufOrNum]);
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0 && (buf[start + 1] & 0x80) === 0) {
    start++;
  }
  buf = buf.subarray(start);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf]);
  return derTag(0x02, buf);
}

function derOctetString(buf) {
  return derTag(0x04, buf);
}

function derBitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function derUtf8String(text) {
  return derTag(0x0c, Buffer.from(text, "utf8"));
}

function derBoolean(val) {
  return derTag(0x01, Buffer.from([val ? 0xff : 0x00]));
}

function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, "0");
  const yr = date.getUTCFullYear() % 100;
  const s = `${pad(yr)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(s, "ascii"));
}

function derGeneralizedTime(date) {
  const pad = (n) => String(n).padStart(2, "0");
  const s = `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x18, Buffer.from(s, "ascii"));
}

function derTime(date) {
  return date.getUTCFullYear() >= 2050 ? derGeneralizedTime(date) : derUtcTime(date);
}

function encodeIpv4(ip) {
  const parts = String(ip).trim().split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return Buffer.from(parts);
}

function derToPem(label, der) {
  const b64 = der.toString("base64");
  const lines = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

function fingerprintFromDer(der) {
  return createHash("sha256").update(der).digest("hex").toLowerCase();
}

function normalizeSanIps(ips) {
  const unique = new Set(["127.0.0.1"]);
  for (const raw of Array.isArray(ips) ? ips : []) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (encodeIpv4(trimmed)) unique.add(trimmed);
  }
  return [...unique].sort();
}

function generateSelfSignedCert({ sanIps = ["127.0.0.1"], validityDays = DEFAULT_VALIDITY_DAYS, commonName = "Morphz Local Mobile" } = {}) {
  const normalizedIps = normalizeSanIps(sanIps);
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" });

  // ecdsa-with-SHA256 OID: 1.2.840.10045.4.3.2
  const sigAlg = derSeq([derOid("1.2.840.10045.4.3.2")]);
  // Subject/Issuer: CN=Morphz Local Mobile
  const name = derSeq([derSet([derSeq([derOid("2.5.4.3"), derUtf8String(commonName)])])]);
  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const now = new Date();
  const notBefore = new Date(now.getTime() - 5 * 60 * 1000); // 5m clock skew tolerance
  const notAfter = new Date(now.getTime() + validityDays * 24 * 60 * 60 * 1000);

  // BasicConstraints (2.5.29.19): critical, CA:FALSE
  const extBasicConstraints = derSeq([
    derOid("2.5.29.19"),
    derBoolean(true),
    derOctetString(derSeq([])),
  ]);

  // KeyUsage (2.5.29.15): critical, digitalSignature (bit 0 = 0x80)
  const extKeyUsage = derSeq([
    derOid("2.5.29.15"),
    derBoolean(true),
    derOctetString(derTag(0x03, Buffer.from([0x07, 0x80]))),
  ]);

  // ExtendedKeyUsage (2.5.29.37): id-kp-serverAuth (1.3.6.1.5.5.7.3.1)
  const extExtKeyUsage = derSeq([
    derOid("2.5.29.37"),
    derOctetString(derSeq([derOid("1.3.6.1.5.5.7.3.1")])),
  ]);

  // SubjectAltName (2.5.29.17): iPAddress [7] IMPLICIT OCTET STRING
  const sanEntries = normalizedIps.map((ip) => derCtx(7, encodeIpv4(ip), false));
  const extSan = derSeq([
    derOid("2.5.29.17"),
    derOctetString(derSeq(sanEntries)),
  ]);

  // SubjectKeyIdentifier (2.5.29.14)
  const ski = createHash("sha1").update(spkiDer).digest();
  const extSki = derSeq([
    derOid("2.5.29.14"),
    derOctetString(derOctetString(ski)),
  ]);

  const tbs = derSeq([
    derCtx(0, derInt(2)), // v3
    derInt(serial),
    sigAlg,
    name, // issuer
    derSeq([derTime(notBefore), derTime(notAfter)]),
    name, // subject
    spkiDer,
    derCtx(3, derSeq([extBasicConstraints, extKeyUsage, extExtKeyUsage, extSan, extSki])),
  ]);

  const signature = sign("sha256", tbs, privateKey);
  const certDer = derSeq([tbs, sigAlg, derBitString(signature)]);
  const certPem = derToPem("CERTIFICATE", certDer);

  // Self-verify generated X.509 v3 certificate parses cleanly in OpenSSL/Node.
  const parsed = new X509Certificate(certPem);
  const certFingerprint = fingerprintFromDer(parsed.raw);
  if (!parsed.verify(publicKey)) {
    throw new Error("Generated local mobile TLS certificate failed self-signature verification.");
  }

  return {
    version: 1,
    keyPem,
    certPem,
    certFingerprint,
    sanIps: normalizedIps,
    notAfter: notAfter.toISOString(),
  };
}

function readPrivateTlsJson(filePath) {
  if (!existsSync(filePath)) return null;
  const info = lstatSync(filePath, { throwIfNoEntry: false });
  if (
    !info ||
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.size > 64 * 1024 ||
    (process.platform !== "win32" && ((info.mode & 0o077) || info.uid !== process.getuid()))
  ) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.keyPem !== "string" ||
      typeof parsed.certPem !== "string" ||
      typeof parsed.certFingerprint !== "string" ||
      !/^[a-f0-9]{64}$/.test(parsed.certFingerprint)
    ) {
      return null;
    }
    const cert = new X509Certificate(parsed.certPem);
    const actualFp = fingerprintFromDer(cert.raw);
    if (actualFp !== parsed.certFingerprint) return null;
    const expiryMs = Date.parse(cert.validTo);
    if (!Number.isFinite(expiryMs) || expiryMs - Date.now() < RENEW_WITHIN_MS) {
      return null;
    }
    return {
      version: 1,
      keyPem: parsed.keyPem,
      certPem: parsed.certPem,
      certFingerprint: actualFp,
      sanIps: normalizeSanIps(parsed.sanIps),
      notAfter: new Date(expiryMs).toISOString(),
    };
  } catch {
    return null;
  }
}

function writePrivateTlsJson(filePath, value) {
  const temp = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600, flag: "wx" });
  renameSync(temp, filePath);
}

/**
 * Loads or generates a persistent self-signed EC P-256 X.509 v3 certificate
 * covering 127.0.0.1 and all discovered LAN/Tailscale IPv4 addresses.
 */
function ensureLocalMobileTlsCertificate(directory, requiredIps = []) {
  const filePath = join(directory, TLS_FILENAME);
  const desiredIps = normalizeSanIps(requiredIps);
  const existing = readPrivateTlsJson(filePath);
  if (existing) {
    const covered = new Set(existing.sanIps);
    if (desiredIps.every((ip) => covered.has(ip))) {
      return existing;
    }
  }
  const generated = generateSelfSignedCert({ sanIps: desiredIps });
  writePrivateTlsJson(filePath, generated);
  return generated;
}

module.exports = {
  TLS_FILENAME,
  ensureLocalMobileTlsCertificate,
  fingerprintFromDer,
  generateSelfSignedCert,
  normalizeSanIps,
};
