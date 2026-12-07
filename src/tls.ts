import type { Agent as HttpAgent } from "node:http";
import https from "node:https";
import net from "node:net";
import { Duplex } from "node:stream";
import tls from "node:tls";
import type { URL } from "node:url";
import { HyperbrowserError } from "./error";
import type {
  HyperbrowserConfig,
  TlsHandshakeCallback,
  TlsHandshakeEvent,
  TlsPolicy,
  TlsPolicyInput,
} from "./types/config";

export const DEFAULT_TLS_POLICY: Readonly<Required<Pick<TlsPolicy, "v1.2" | "v1.3">>> =
  Object.freeze({
    "v1.2": "*",
    "v1.3": "*",
  });

export const TLS13_DEFAULT_CIPHERS: readonly string[] = Object.freeze([
  "TLS_AES_256_GCM_SHA384",
  "TLS_CHACHA20_POLY1305_SHA256",
  "TLS_AES_128_GCM_SHA256",
]);

export const TLS12_SAFE_CIPHERS: readonly string[] = Object.freeze([
  "ECDHE-ECDSA-AES128-GCM-SHA256",
  "ECDHE-RSA-AES128-GCM-SHA256",
  "ECDHE-ECDSA-AES256-GCM-SHA384",
  "ECDHE-RSA-AES256-GCM-SHA384",
  "ECDHE-ECDSA-CHACHA20-POLY1305",
  "ECDHE-RSA-CHACHA20-POLY1305",
]);

export const CLASSICAL_SAFE_GROUPS: readonly string[] = Object.freeze(["X25519", "P-256", "P-384"]);

export const PQC_DEFAULT_GROUP = "X25519MLKEM768";

interface GroupDefinition {
  name: string;
  pqc: boolean;
  tls13Only: boolean;
}

const KNOWN_GROUPS: Readonly<Record<string, GroupDefinition>> = Object.freeze({
  x25519mlkem768: { name: "X25519MLKEM768", pqc: true, tls13Only: true },
  secp256r1mlkem768: { name: "SecP256r1MLKEM768", pqc: true, tls13Only: true },
  secp384r1mlkem1024: { name: "SecP384r1MLKEM1024", pqc: true, tls13Only: true },
  x25519: { name: "X25519", pqc: false, tls13Only: false },
  x448: { name: "X448", pqc: false, tls13Only: false },
  "p-256": { name: "P-256", pqc: false, tls13Only: false },
  prime256v1: { name: "P-256", pqc: false, tls13Only: false },
  secp256r1: { name: "P-256", pqc: false, tls13Only: false },
  "p-384": { name: "P-384", pqc: false, tls13Only: false },
  secp384r1: { name: "P-384", pqc: false, tls13Only: false },
  "p-521": { name: "P-521", pqc: false, tls13Only: false },
  secp521r1: { name: "P-521", pqc: false, tls13Only: false },
});

const KNOWN_TLS13_CIPHERS: Readonly<Record<string, string>> = Object.freeze({
  tls_aes_256_gcm_sha384: "TLS_AES_256_GCM_SHA384",
  tls_chacha20_poly1305_sha256: "TLS_CHACHA20_POLY1305_SHA256",
  tls_aes_128_gcm_sha256: "TLS_AES_128_GCM_SHA256",
  tls_aes_128_ccm_sha256: "TLS_AES_128_CCM_SHA256",
});

const KNOWN_TLS12_CIPHERS: Readonly<Record<string, string>> = Object.freeze({
  "ecdhe-ecdsa-aes128-gcm-sha256": "ECDHE-ECDSA-AES128-GCM-SHA256",
  tls_ecdhe_ecdsa_with_aes_128_gcm_sha256: "ECDHE-ECDSA-AES128-GCM-SHA256",
  "ecdhe-rsa-aes128-gcm-sha256": "ECDHE-RSA-AES128-GCM-SHA256",
  tls_ecdhe_rsa_with_aes_128_gcm_sha256: "ECDHE-RSA-AES128-GCM-SHA256",
  "ecdhe-ecdsa-aes256-gcm-sha384": "ECDHE-ECDSA-AES256-GCM-SHA384",
  tls_ecdhe_ecdsa_with_aes_256_gcm_sha384: "ECDHE-ECDSA-AES256-GCM-SHA384",
  "ecdhe-rsa-aes256-gcm-sha384": "ECDHE-RSA-AES256-GCM-SHA384",
  tls_ecdhe_rsa_with_aes_256_gcm_sha384: "ECDHE-RSA-AES256-GCM-SHA384",
  "ecdhe-ecdsa-chacha20-poly1305": "ECDHE-ECDSA-CHACHA20-POLY1305",
  tls_ecdhe_ecdsa_with_chacha20_poly1305_sha256: "ECDHE-ECDSA-CHACHA20-POLY1305",
  "ecdhe-rsa-chacha20-poly1305": "ECDHE-RSA-CHACHA20-POLY1305",
  tls_ecdhe_rsa_with_chacha20_poly1305_sha256: "ECDHE-RSA-CHACHA20-POLY1305",
});

const NAMED_GROUP_BY_ID: Readonly<Record<number, string>> = Object.freeze({
  0x0017: "P-256",
  0x0018: "P-384",
  0x0019: "P-521",
  0x001d: "X25519",
  0x001e: "X448",
  0x11eb: "SecP256r1MLKEM768",
  0x11ec: "X25519MLKEM768",
  0x11ed: "SecP384r1MLKEM1024",
  0x6399: "X25519Kyber768Draft00",
});

/** RFC 8446 §4.1.3 HelloRetryRequest sentinel Random value. */
const HELLO_RETRY_REQUEST_RANDOM = Buffer.from(
  "cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c",
  "hex"
);

const MAX_SERVER_HELLO_INSPECT_BYTES = 16_384;

const SIG_ALG_OID_NAMES: Readonly<Record<string, string>> = Object.freeze({
  "1.2.840.10045.4.3.2": "ecdsa-with-SHA256",
  "1.2.840.10045.4.3.3": "ecdsa-with-SHA384",
  "1.2.840.10045.4.3.4": "ecdsa-with-SHA512",
  "1.2.840.113549.1.1.11": "sha256WithRSAEncryption",
  "1.2.840.113549.1.1.12": "sha384WithRSAEncryption",
  "1.2.840.113549.1.1.13": "sha512WithRSAEncryption",
  "1.2.840.113549.1.1.10": "rsassaPss",
  "1.2.840.113549.1.1.5": "sha1WithRSAEncryption",
  "1.3.101.112": "Ed25519",
  "1.3.101.113": "Ed448",
  "2.16.840.1.101.3.4.3.17": "ML-DSA-44",
  "2.16.840.1.101.3.4.3.18": "ML-DSA-65",
  "2.16.840.1.101.3.4.3.19": "ML-DSA-87",
  "2.16.840.1.101.3.4.3.20": "SLH-DSA-SHA2-128s",
  "2.16.840.1.101.3.4.3.21": "SLH-DSA-SHA2-128f",
  "2.16.840.1.101.3.4.3.22": "SLH-DSA-SHA2-192s",
  "2.16.840.1.101.3.4.3.23": "SLH-DSA-SHA2-192f",
  "2.16.840.1.101.3.4.3.24": "SLH-DSA-SHA2-256s",
  "2.16.840.1.101.3.4.3.25": "SLH-DSA-SHA2-256f",
  "1.3.6.1.4.1.44363.47.0": "MTC",
  "1.3.6.1.4.1.44363.47.1": "MTC-Proof",
});

const PUBKEY_OID_NAMES: Readonly<Record<string, string>> = Object.freeze({
  "1.2.840.10045.2.1": "ECDSA",
  "1.2.840.113549.1.1.1": "RSA",
  "1.2.840.113549.1.1.10": "RSA-PSS",
  "1.3.101.112": "Ed25519",
  "1.3.101.113": "Ed448",
  "2.16.840.1.101.3.4.3.17": "ML-DSA-44",
  "2.16.840.1.101.3.4.3.18": "ML-DSA-65",
  "2.16.840.1.101.3.4.3.19": "ML-DSA-87",
  "1.3.6.1.4.1.44363.47.0": "MTC",
  "1.3.6.1.4.1.44363.47.1": "MTC",
});

const EC_CURVE_OID_NAMES: Readonly<Record<string, string>> = Object.freeze({
  "1.2.840.10045.3.1.7": "P256",
  "1.3.132.0.34": "P384",
  "1.3.132.0.35": "P521",
});

export interface ResolvedTlsPolicy {
  minVersion: "TLSv1.2" | "TLSv1.3";
  maxVersion: "TLSv1.2" | "TLSv1.3";
  ciphers: string;
  ecdhCurve: string;
  groups: string[];
  tls12Enabled: boolean;
  tls13Enabled: boolean;
}

export interface ResolveTlsPolicyOptions {
  envPolicy?: string;
  supportsGroup?: (group: string) => boolean;
}

const groupSupportCache = new Map<string, boolean>();

export const supportsOpenSslGroup = (group: string): boolean => {
  const cached = groupSupportCache.get(group);
  if (cached !== undefined) {
    return cached;
  }
  try {
    tls.createSecureContext({ ecdhCurve: group });
    groupSupportCache.set(group, true);
    return true;
  } catch {
    groupSupportCache.set(group, false);
    return false;
  }
};

export const resolveLogTls = (
  logTls?: boolean,
  envLogTls: string | undefined = process.env["HYPERBROWSER_LOG_TLS"]
): boolean => {
  if (typeof logTls === "boolean") {
    return logTls;
  }
  if (!envLogTls) {
    return false;
  }
  const normalized = envLogTls.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
};

const deduplicate = (items: readonly string[]): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
};

type CanonicalTlsVersion = "v1.2" | "v1.3";

const normalizeVersionKey = (key: string): CanonicalTlsVersion => {
  switch (key) {
    case "v1.2":
    case "1.2":
    case "TLSv1.2":
      return "v1.2";
    case "v1.3":
    case "1.3":
    case "TLSv1.3":
      return "v1.3";
    default:
      throw new HyperbrowserError(
        `Invalid TLS policy: unsupported TLS version key "${key}" (expected "v1.2" or "v1.3")`
      );
  }
};

interface ParsedVersionRule {
  enabled: boolean;
  wildcard: boolean;
  groups: string[];
  ciphers: string[];
}

const parseVersionRule = (version: CanonicalTlsVersion, value: unknown): ParsedVersionRule => {
  if (value === undefined || value === null) {
    return { enabled: false, wildcard: false, groups: [], ciphers: [] };
  }
  if (value === "*") {
    return { enabled: true, wildcard: true, groups: [], ciphers: [] };
  }
  if (!Array.isArray(value)) {
    throw new HyperbrowserError(
      `Invalid TLS policy: value for "${version}" must be "*", null, or an array of algorithm names`
    );
  }
  if (value.length === 0) {
    return { enabled: false, wildcard: false, groups: [], ciphers: [] };
  }
  if (value.length === 1 && value[0] === "*") {
    return { enabled: true, wildcard: true, groups: [], ciphers: [] };
  }

  const groups: string[] = [];
  const ciphers: string[] = [];

  for (const rawToken of value) {
    if (typeof rawToken !== "string" || rawToken.trim().length === 0) {
      throw new HyperbrowserError(
        `Invalid TLS policy: algorithm entries for "${version}" must be non-empty strings`
      );
    }
    const token = rawToken.trim();
    if (token === "*") {
      throw new HyperbrowserError(
        `Invalid TLS policy: "*" cannot be combined with explicit algorithms in "${version}"`
      );
    }

    const lower = token.toLowerCase();
    const groupDef = KNOWN_GROUPS[lower];
    if (groupDef) {
      if (groupDef.tls13Only && version === "v1.2") {
        throw new HyperbrowserError(
          `Invalid TLS policy: post-quantum group "${groupDef.name}" requires TLS 1.3 and cannot be configured under "${version}"`
        );
      }
      groups.push(groupDef.name);
      continue;
    }

    const tls13Cipher = KNOWN_TLS13_CIPHERS[lower];
    if (tls13Cipher) {
      if (version === "v1.2") {
        throw new HyperbrowserError(
          `Invalid TLS policy: TLS 1.3 cipher suite "${tls13Cipher}" cannot be configured under "${version}"`
        );
      }
      ciphers.push(tls13Cipher);
      continue;
    }

    const tls12Cipher = KNOWN_TLS12_CIPHERS[lower];
    if (tls12Cipher) {
      if (version === "v1.3") {
        throw new HyperbrowserError(
          `Invalid TLS policy: TLS 1.2 cipher suite "${token}" cannot be configured under "${version}"`
        );
      }
      ciphers.push(tls12Cipher);
      continue;
    }

    throw new HyperbrowserError(
      `Invalid TLS policy: unknown or disallowed algorithm "${token}" in "${version}"`
    );
  }

  return {
    enabled: true,
    wildcard: false,
    groups: deduplicate(groups),
    ciphers: deduplicate(ciphers),
  };
};

const parseRawPolicyObject = (raw: TlsPolicyInput): Record<string, unknown> => {
  if (typeof raw === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new HyperbrowserError(
        `Invalid TLS policy JSON: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new HyperbrowserError(
        'Invalid TLS policy: expected a JSON object mapping TLS versions ("v1.2", "v1.3") to "*" or an array of algorithms'
      );
    }
    return parsed as Record<string, unknown>;
  }

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new HyperbrowserError(
      'Invalid TLS policy: expected an object mapping TLS versions ("v1.2", "v1.3") to "*" or an array of algorithms'
    );
  }

  return raw as Record<string, unknown>;
};

export const resolveTlsPolicy = (
  input?: TlsPolicyInput,
  options: ResolveTlsPolicyOptions = {}
): ResolvedTlsPolicy => {
  const envPolicy =
    options.envPolicy !== undefined ? options.envPolicy : process.env["HYPERBROWSER_TLS_POLICY"];
  const effectiveInput: TlsPolicyInput =
    input !== undefined
      ? input
      : envPolicy !== undefined && envPolicy.trim().length > 0
        ? envPolicy.trim()
        : DEFAULT_TLS_POLICY;

  const rawObj = parseRawPolicyObject(effectiveInput);
  const normalizedValues = new Map<CanonicalTlsVersion, unknown>();

  for (const key of Object.keys(rawObj)) {
    const canonical = normalizeVersionKey(key);
    if (normalizedValues.has(canonical)) {
      throw new HyperbrowserError(
        `Invalid TLS policy: duplicate TLS version keys targeting "${canonical}"`
      );
    }
    normalizedValues.set(canonical, rawObj[key]);
  }

  const v12 = parseVersionRule("v1.2", normalizedValues.get("v1.2"));
  const v13 = parseVersionRule("v1.3", normalizedValues.get("v1.3"));

  if (!v12.enabled && !v13.enabled) {
    throw new HyperbrowserError(
      'Invalid TLS policy: at least one TLS version ("v1.2" or "v1.3") must be enabled'
    );
  }

  const supportsGroup = options.supportsGroup ?? supportsOpenSslGroup;

  for (const explicitGroup of deduplicate([...v13.groups, ...v12.groups])) {
    if (!supportsGroup(explicitGroup)) {
      throw new HyperbrowserError(
        `TLS policy requires key-exchange group "${explicitGroup}", which is not supported by the current Node.js/OpenSSL runtime (Node ${process.version}, OpenSSL ${process.versions.openssl ?? "unknown"}). Use Node.js >=22.20.0 or >=24.5.0 (OpenSSL 3.5+) for X25519MLKEM768 support.`
      );
    }
  }

  let groups: string[];
  if (v13.enabled) {
    if (v13.groups.length > 0) {
      groups =
        v12.enabled && v12.groups.length > 0
          ? deduplicate([...v13.groups, ...v12.groups])
          : v13.groups;
    } else {
      const defaultV13Groups = supportsGroup(PQC_DEFAULT_GROUP)
        ? [PQC_DEFAULT_GROUP, ...CLASSICAL_SAFE_GROUPS]
        : [...CLASSICAL_SAFE_GROUPS];
      groups =
        v12.enabled && v12.groups.length > 0
          ? deduplicate([...defaultV13Groups, ...v12.groups])
          : defaultV13Groups;
    }
  } else {
    groups = v12.groups.length > 0 ? v12.groups : [...CLASSICAL_SAFE_GROUPS];
  }

  const effectiveV13Ciphers = v13.enabled
    ? v13.ciphers.length > 0
      ? v13.ciphers
      : [...TLS13_DEFAULT_CIPHERS]
    : [];
  const effectiveV12Ciphers = v12.enabled
    ? v12.ciphers.length > 0
      ? v12.ciphers
      : [...TLS12_SAFE_CIPHERS]
    : [];

  const minVersion = v12.enabled ? "TLSv1.2" : "TLSv1.3";
  const maxVersion = v13.enabled ? "TLSv1.3" : "TLSv1.2";
  const ciphers = [...effectiveV13Ciphers, ...effectiveV12Ciphers].join(":");
  const ecdhCurve = groups.join(":");

  // Only invoke real OpenSSL context validation when not using a synthetic supportsGroup stub.
  if (!options.supportsGroup) {
    try {
      tls.createSecureContext({ minVersion, maxVersion, ciphers, ecdhCurve });
    } catch (error) {
      throw new HyperbrowserError(
        `Invalid TLS policy for current OpenSSL runtime: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  return {
    minVersion,
    maxVersion,
    ciphers,
    ecdhCurve,
    groups,
    tls12Enabled: v12.enabled,
    tls13Enabled: v13.enabled,
  };
};

interface DerElement {
  tag: number;
  contentStart: number;
  contentEnd: number;
  nextOffset: number;
}

const readDerElement = (
  buf: Buffer,
  offset: number,
  limit: number = buf.length
): DerElement | null => {
  if (offset + 2 > limit) {
    return null;
  }
  const tag = buf[offset]!;
  const firstLen = buf[offset + 1]!;
  let length = 0;
  let contentStart = offset + 2;

  if ((firstLen & 0x80) === 0) {
    length = firstLen;
  } else {
    const numOctets = firstLen & 0x7f;
    if (numOctets === 0 || numOctets > 4 || contentStart + numOctets > limit) {
      return null;
    }
    for (let i = 0; i < numOctets; i += 1) {
      length = (length << 8) | buf[contentStart + i]!;
    }
    contentStart += numOctets;
  }

  const contentEnd = contentStart + length;
  if (length < 0 || contentEnd > limit) {
    return null;
  }

  return {
    tag,
    contentStart,
    contentEnd,
    nextOffset: contentEnd,
  };
};

const decodeDerOid = (buf: Buffer, start: number, end: number): string | null => {
  if (start >= end) {
    return null;
  }
  const firstByte = buf[start]!;
  const firstArc = Math.min(2, Math.floor(firstByte / 40));
  const secondArc = firstArc < 2 ? firstByte % 40 : firstByte - 80;
  const arcs: string[] = [String(firstArc), String(secondArc)];

  let value = BigInt(0);
  let inArc = false;
  for (let i = start + 1; i < end; i += 1) {
    const byte = buf[i]!;
    value = (value << BigInt(7)) | BigInt(byte & 0x7f);
    inArc = true;
    if ((byte & 0x80) === 0) {
      arcs.push(value.toString());
      value = BigInt(0);
      inArc = false;
    }
  }
  if (inArc) {
    return null;
  }
  return arcs.join(".");
};

const isMtcOrPqcCertOid = (oid: string): boolean =>
  oid.startsWith("1.3.6.1.4.1.44363.47.") ||
  oid === "1.3.6.1.5.5.7.1.36" ||
  oid.startsWith("2.16.840.1.101.3.4.3.17") ||
  oid.startsWith("2.16.840.1.101.3.4.3.18") ||
  oid.startsWith("2.16.840.1.101.3.4.3.19") ||
  oid.startsWith("2.16.840.1.101.3.4.3.2") ||
  oid.startsWith("2.16.840.1.101.3.4.3.3");

export interface InspectedCertificateDer {
  sigAlgOid: string | null;
  sigAlgName: string | null;
  pubKeyOid: string | null;
  keyAlgName: string | null;
  extensionOids: string[];
  mtcIndicated: boolean;
}

export const inspectCertificateDer = (
  raw: Buffer,
  hints?: { bits?: number; nistCurve?: string }
): InspectedCertificateDer => {
  const empty: InspectedCertificateDer = {
    sigAlgOid: null,
    sigAlgName: null,
    pubKeyOid: null,
    keyAlgName: null,
    extensionOids: [],
    mtcIndicated: false,
  };
  const certSeq = readDerElement(raw, 0);
  if (!certSeq || certSeq.tag !== 0x30) {
    return empty;
  }

  const tbs = readDerElement(raw, certSeq.contentStart, certSeq.contentEnd);
  if (!tbs || tbs.tag !== 0x30) {
    return empty;
  }

  let sigAlgOid: string | null = null;
  const sigAlgSeq = readDerElement(raw, tbs.nextOffset, certSeq.contentEnd);
  if (sigAlgSeq && sigAlgSeq.tag === 0x30) {
    const oidEl = readDerElement(raw, sigAlgSeq.contentStart, sigAlgSeq.contentEnd);
    if (oidEl && oidEl.tag === 0x06) {
      sigAlgOid = decodeDerOid(raw, oidEl.contentStart, oidEl.contentEnd);
    }
  }

  let pubKeyOid: string | null = null;
  let curveOid: string | null = null;
  const extensionOids: string[] = [];

  let cursor = tbs.contentStart;
  const firstTbsField = readDerElement(raw, cursor, tbs.contentEnd);
  if (firstTbsField && firstTbsField.tag === 0xa0) {
    cursor = firstTbsField.nextOffset;
  }

  // Skip serialNumber, signature, issuer, validity, subject (5 DER elements).
  for (let i = 0; i < 5; i += 1) {
    const el = readDerElement(raw, cursor, tbs.contentEnd);
    if (!el) {
      break;
    }
    cursor = el.nextOffset;
  }

  const spki = readDerElement(raw, cursor, tbs.contentEnd);
  if (spki && spki.tag === 0x30) {
    cursor = spki.nextOffset;
    const algSeq = readDerElement(raw, spki.contentStart, spki.contentEnd);
    if (algSeq && algSeq.tag === 0x30) {
      const algOidEl = readDerElement(raw, algSeq.contentStart, algSeq.contentEnd);
      if (algOidEl && algOidEl.tag === 0x06) {
        pubKeyOid = decodeDerOid(raw, algOidEl.contentStart, algOidEl.contentEnd);
        const paramEl = readDerElement(raw, algOidEl.nextOffset, algSeq.contentEnd);
        if (paramEl && paramEl.tag === 0x06) {
          curveOid = decodeDerOid(raw, paramEl.contentStart, paramEl.contentEnd);
        }
      }
    }
  }

  while (cursor < tbs.contentEnd) {
    const optEl = readDerElement(raw, cursor, tbs.contentEnd);
    if (!optEl) {
      break;
    }
    cursor = optEl.nextOffset;
    if (optEl.tag === 0xa3) {
      const extSeq = readDerElement(raw, optEl.contentStart, optEl.contentEnd);
      if (extSeq && extSeq.tag === 0x30) {
        let extCursor = extSeq.contentStart;
        while (extCursor < extSeq.contentEnd) {
          const extEntry = readDerElement(raw, extCursor, extSeq.contentEnd);
          if (!extEntry) {
            break;
          }
          extCursor = extEntry.nextOffset;
          if (extEntry.tag === 0x30) {
            const extOidEl = readDerElement(raw, extEntry.contentStart, extEntry.contentEnd);
            if (extOidEl && extOidEl.tag === 0x06) {
              const extOid = decodeDerOid(raw, extOidEl.contentStart, extOidEl.contentEnd);
              if (extOid) {
                extensionOids.push(extOid);
              }
            }
          }
        }
      }
    }
  }

  const sigAlgName = sigAlgOid ? (SIG_ALG_OID_NAMES[sigAlgOid] ?? sigAlgOid) : null;

  let keyAlgName: string | null = null;
  if (pubKeyOid) {
    const baseKeyName = PUBKEY_OID_NAMES[pubKeyOid];
    if (baseKeyName === "ECDSA") {
      const curveSuffix =
        (curveOid && EC_CURVE_OID_NAMES[curveOid]) ||
        (hints?.nistCurve ? hints.nistCurve.replace("-", "") : undefined);
      keyAlgName = curveSuffix ? `ECDSA-${curveSuffix}` : "ECDSA";
    } else if (baseKeyName === "RSA" || baseKeyName === "RSA-PSS") {
      keyAlgName = hints?.bits ? `${baseKeyName}-${hints.bits}` : baseKeyName;
    } else {
      keyAlgName = baseKeyName ?? pubKeyOid;
    }
  }

  const mtcIndicated =
    (sigAlgOid !== null && isMtcOrPqcCertOid(sigAlgOid)) ||
    (pubKeyOid !== null && isMtcOrPqcCertOid(pubKeyOid)) ||
    extensionOids.some(isMtcOrPqcCertOid);

  return {
    sigAlgOid,
    sigAlgName,
    pubKeyOid,
    keyAlgName,
    extensionOids,
    mtcIndicated,
  };
};

const normalizeCurveOrGroupName = (rawName: string): string => {
  const known = KNOWN_GROUPS[rawName.toLowerCase()];
  return known ? known.name : rawName;
};

export const isPqcKeyExchange = (keyExchange: string | null): boolean => {
  if (!keyExchange) {
    return false;
  }
  const lower = keyExchange.toLowerCase();
  return lower.includes("mlkem") || lower.includes("kyber");
};

const sanitizeTelemetryHost = (rawHost: unknown): string | undefined => {
  if (typeof rawHost !== "string") {
    return undefined;
  }
  const trimmed = rawHost.trim();
  if (!trimmed || trimmed.includes("@") || trimmed.includes("/") || trimmed.includes("?")) {
    return undefined;
  }
  return trimmed;
};

interface ServerHelloScanResult {
  done: boolean;
  keyShareGroup?: number;
  trustAnchorsExtension?: boolean;
}

/**
 * Scans plaintext TLS handshake records from the peer for `ServerHello`
 * (`key_share` extension `0x0033` and `trust_anchors` extension `0x003d`).
 * Handles RFC 8446 `HelloRetryRequest` by recording its group tentatively and
 * continuing until the final `ServerHello` arrives.
 */
export const scanServerHelloRecords = (buf: Buffer): ServerHelloScanResult => {
  let offset = 0;
  let tentativeGroup: number | undefined;
  let trustAnchorsExtension = false;

  while (offset + 5 <= buf.length) {
    const contentType = buf[offset]!;
    const recordLength = buf.readUInt16BE(offset + 3);
    const recordEnd = offset + 5 + recordLength;
    if (recordEnd > buf.length) {
      return {
        done: false,
        keyShareGroup: tentativeGroup,
        trustAnchorsExtension,
      };
    }

    if (contentType === 0x16) {
      let hsOffset = offset + 5;
      while (hsOffset + 4 <= recordEnd) {
        const hsType = buf[hsOffset]!;
        const hsLength =
          (buf[hsOffset + 1]! << 16) | (buf[hsOffset + 2]! << 8) | buf[hsOffset + 3]!;
        const hsBodyStart = hsOffset + 4;
        const hsEnd = hsBodyStart + hsLength;
        if (hsEnd > recordEnd) {
          break;
        }
        if (hsType === 0x02 && hsLength >= 38) {
          const randomSlice = buf.subarray(hsBodyStart + 2, hsBodyStart + 34);
          const isHelloRetryRequest = randomSlice.equals(HELLO_RETRY_REQUEST_RANDOM);
          let cursor = hsBodyStart + 34;
          if (cursor < hsEnd) {
            const sessionIdLength = buf[cursor]!;
            cursor += 1 + sessionIdLength + 2 + 1;
            if (cursor + 2 <= hsEnd) {
              const extTotalLen = buf.readUInt16BE(cursor);
              cursor += 2;
              const extEnd = Math.min(hsEnd, cursor + extTotalLen);
              let foundGroup: number | undefined;
              while (cursor + 4 <= extEnd) {
                const extType = buf.readUInt16BE(cursor);
                const extLen = buf.readUInt16BE(cursor + 2);
                cursor += 4;
                if (cursor + extLen > extEnd) {
                  break;
                }
                if (extType === 0x0033 && extLen >= 2) {
                  foundGroup = buf.readUInt16BE(cursor);
                } else if (extType === 0x003d) {
                  trustAnchorsExtension = true;
                }
                cursor += extLen;
              }
              if (foundGroup !== undefined) {
                tentativeGroup = foundGroup;
              }
            }
          }
          if (!isHelloRetryRequest) {
            return {
              done: true,
              keyShareGroup: tentativeGroup,
              trustAnchorsExtension,
            };
          }
        }
        hsOffset = hsEnd;
      }
    } else if (contentType !== 0x14) {
      return {
        done: true,
        keyShareGroup: tentativeGroup,
        trustAnchorsExtension,
      };
    }

    offset = recordEnd;
  }

  return {
    done: false,
    keyShareGroup: tentativeGroup,
    trustAnchorsExtension,
  };
};

export interface ExtractHandshakeContext {
  host?: string;
  port?: number;
  serverHelloGroup?: number;
  serverHelloTrustAnchors?: boolean;
}

export const extractTlsHandshakeEvent = (
  tlsSocket: tls.TLSSocket,
  context: ExtractHandshakeContext = {}
): TlsHandshakeEvent => {
  const protocol = tlsSocket.getProtocol() ?? null;
  const cipherInfo = tlsSocket.getCipher();
  const cipherSuite = cipherInfo?.name || cipherInfo?.standardName || null;

  let keyExchange: string | null = null;
  const ephemeral =
    typeof tlsSocket.getEphemeralKeyInfo === "function"
      ? (tlsSocket.getEphemeralKeyInfo() as { type?: string; name?: string; size?: number } | null)
      : null;

  if (ephemeral && typeof ephemeral.name === "string" && ephemeral.name.length > 0) {
    keyExchange = normalizeCurveOrGroupName(ephemeral.name);
  } else if (ephemeral && ephemeral.type === "DH" && typeof ephemeral.size === "number") {
    keyExchange = `FFDHE-${ephemeral.size}`;
  } else if (context.serverHelloGroup !== undefined) {
    keyExchange =
      NAMED_GROUP_BY_ID[context.serverHelloGroup] ??
      `0x${context.serverHelloGroup.toString(16).padStart(4, "0")}`;
  }

  const peerCert =
    typeof tlsSocket.getPeerCertificate === "function"
      ? (tlsSocket.getPeerCertificate(false) as tls.PeerCertificate & { sigalg?: string })
      : undefined;

  let certSigAlg: string | null = null;
  let certKeyAlg: string | null = null;
  let mtcIndicated = Boolean(context.serverHelloTrustAnchors);

  if (peerCert && Object.keys(peerCert).length > 0) {
    if (Buffer.isBuffer(peerCert.raw) && peerCert.raw.length > 0) {
      const inspected = inspectCertificateDer(peerCert.raw, {
        bits: peerCert.bits,
        nistCurve: peerCert.nistCurve,
      });
      certSigAlg = inspected.sigAlgName;
      certKeyAlg = inspected.keyAlgName;
      if (inspected.mtcIndicated) {
        mtcIndicated = true;
      }
    }
    if (!certSigAlg && typeof peerCert.sigalg === "string" && peerCert.sigalg.length > 0) {
      certSigAlg = peerCert.sigalg;
      if (/ml-?dsa|slh-?dsa|mtc|merkle/i.test(peerCert.sigalg)) {
        mtcIndicated = true;
      }
    }
    if (!certKeyAlg && typeof peerCert.nistCurve === "string" && peerCert.nistCurve.length > 0) {
      certKeyAlg = `ECDSA-${peerCert.nistCurve.replace("-", "")}`;
    }
  }

  const host = sanitizeTelemetryHost(context.host);
  const port =
    typeof context.port === "number" && Number.isFinite(context.port) && context.port > 0
      ? context.port
      : undefined;

  return {
    event: "tls_handshake",
    component: "node-sdk",
    ...(host !== undefined ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    tls_version: protocol,
    cipher_suite: cipherSuite,
    key_exchange: keyExchange,
    is_pqc: isPqcKeyExchange(keyExchange),
    session_reused:
      typeof tlsSocket.isSessionReused === "function"
        ? Boolean(tlsSocket.isSessionReused())
        : false,
    cert_sig_alg: certSigAlg,
    cert_key_alg: certKeyAlg,
    mtc_indicated: mtcIndicated,
  };
};

export interface CreateTlsAgentOptions {
  policy?: ResolvedTlsPolicy;
  logTls?: boolean;
  onTlsHandshake?: TlsHandshakeCallback;
  ca?: tls.SecureContextOptions["ca"];
  keepAlive?: boolean;
}

const hasBuiltInAgentProxy = (agent: https.Agent): boolean =>
  Object.getOwnPropertySymbols(agent).some(
    (sym) =>
      sym.description === "kProxyConfig" &&
      Boolean((agent as unknown as Record<symbol, unknown>)[sym])
  );

type BaseCreateConnection = (
  options: tls.ConnectionOptions,
  callback?: (err: Error | null, stream: net.Socket) => void
) => net.Socket;

const callSuperCreateConnection = (
  agent: https.Agent,
  options: tls.ConnectionOptions,
  callback?: (err: Error | null, stream: net.Socket) => void
): net.Socket =>
  (
    https.Agent.prototype as unknown as { createConnection: BaseCreateConnection }
  ).createConnection.call(agent, options, callback);

export class HyperbrowserTlsAgent extends https.Agent {
  private readonly logTls: boolean;
  private readonly onTlsHandshake?: TlsHandshakeCallback;
  public readonly resolvedPolicy: ResolvedTlsPolicy;

  constructor(options: CreateTlsAgentOptions = {}) {
    const policy = options.policy ?? resolveTlsPolicy();
    super({
      keepAlive: options.keepAlive ?? true,
      minVersion: policy.minVersion,
      maxVersion: policy.maxVersion,
      ciphers: policy.ciphers,
      ecdhCurve: policy.ecdhCurve,
      ...(options.ca !== undefined ? { ca: options.ca } : {}),
    });
    this.resolvedPolicy = policy;
    this.logTls = Boolean(options.logTls);
    this.onTlsHandshake = options.onTlsHandshake;
  }

  createConnection(
    options: tls.ConnectionOptions,
    callback?: (err: Error | null, stream: net.Socket) => void
  ): net.Socket {
    const telemetryEnabled = this.logTls || Boolean(this.onTlsHandshake);
    if (!telemetryEnabled) {
      return callSuperCreateConnection(this, options, callback);
    }

    const rawOpts = (options ?? {}) as tls.ConnectionOptions & {
      host?: string;
      hostname?: string;
      port?: number | string;
      localAddress?: string;
      localPort?: number;
      family?: number;
      hints?: number;
      lookup?: net.LookupFunction;
      keepAlive?: boolean;
      keepAliveInitialDelay?: number;
    };

    const host = sanitizeTelemetryHost(rawOpts.servername || rawOpts.hostname || rawOpts.host);
    const numericPort = rawOpts.port !== undefined ? Number(rawOpts.port) : undefined;

    if (rawOpts.socket || hasBuiltInAgentProxy(this)) {
      const tlsSocket = callSuperCreateConnection(this, options, callback) as tls.TLSSocket;
      this.attachHandshakeTelemetry(tlsSocket, () => ({ host, port: numericPort }));
      return tlsSocket;
    }

    let serverHelloGroup: number | undefined;
    let serverHelloTrustAnchors = false;
    let inspectBuffer: Buffer = Buffer.alloc(0);
    let inspectDone = false;

    const tcpConnectOpts: net.NetConnectOpts = rawOpts.path
      ? { path: rawOpts.path }
      : {
          host: rawOpts.host || rawOpts.hostname || "localhost",
          port: numericPort ?? 443,
          localAddress: rawOpts.localAddress,
          localPort: rawOpts.localPort,
          family: rawOpts.family,
          hints: rawOpts.hints,
          lookup: rawOpts.lookup,
          keepAlive: rawOpts.keepAlive,
          keepAliveInitialDelay: rawOpts.keepAliveInitialDelay,
        };

    const tcp = net.connect(tcpConnectOpts);
    const duplex = new Duplex({
      read() {
        tcp.resume();
      },
      write(chunk, encoding, cb) {
        tcp.write(chunk, encoding, cb);
      },
      final(cb) {
        tcp.end(cb);
      },
      destroy(err, cb) {
        tcp.destroy(err ?? undefined);
        cb(null);
      },
    });

    tcp.on("data", (chunk: Buffer) => {
      if (!inspectDone) {
        inspectBuffer = inspectBuffer.length === 0 ? chunk : Buffer.concat([inspectBuffer, chunk]);
        const scan = scanServerHelloRecords(inspectBuffer);
        if (scan.keyShareGroup !== undefined) {
          serverHelloGroup = scan.keyShareGroup;
        }
        if (scan.trustAnchorsExtension) {
          serverHelloTrustAnchors = true;
        }
        if (scan.done || inspectBuffer.length >= MAX_SERVER_HELLO_INSPECT_BYTES) {
          inspectDone = true;
          inspectBuffer = Buffer.alloc(0);
        }
      }
      if (!duplex.push(chunk)) {
        tcp.pause();
      }
    });
    tcp.on("end", () => {
      duplex.push(null);
    });
    tcp.on("error", (err) => {
      duplex.destroy(err);
    });
    tcp.on("close", () => {
      if (!duplex.destroyed) {
        duplex.destroy();
      }
    });

    const targetHost = rawOpts.host || rawOpts.hostname;
    const defaultServername =
      rawOpts.servername !== undefined
        ? rawOpts.servername
        : typeof targetHost === "string" && net.isIP(targetHost) === 0
          ? targetHost
          : undefined;

    const tlsOptions: tls.ConnectionOptions = {
      ...rawOpts,
      socket: duplex as unknown as net.Socket,
      ...(defaultServername !== undefined ? { servername: defaultServername } : {}),
    };

    const tlsSocket = callSuperCreateConnection(this, tlsOptions, callback) as tls.TLSSocket;

    tlsSocket.setNoDelay = (noDelay?: boolean) => {
      tcp.setNoDelay(noDelay);
      return tlsSocket;
    };
    tlsSocket.setKeepAlive = (enable?: boolean, initialDelay?: number) => {
      tcp.setKeepAlive(enable, initialDelay);
      return tlsSocket;
    };
    const origUnref = tlsSocket.unref.bind(tlsSocket);
    tlsSocket.unref = () => {
      tcp.unref();
      return origUnref();
    };
    const origRef = tlsSocket.ref.bind(tlsSocket);
    tlsSocket.ref = () => {
      tcp.ref();
      return origRef();
    };

    this.attachHandshakeTelemetry(tlsSocket, () => {
      inspectDone = true;
      inspectBuffer = Buffer.alloc(0);
      return {
        host,
        port: numericPort,
        serverHelloGroup,
        serverHelloTrustAnchors,
      };
    });

    return tlsSocket;
  }

  private attachHandshakeTelemetry(
    tlsSocket: tls.TLSSocket,
    getContext: () => ExtractHandshakeContext
  ): void {
    if (typeof tlsSocket.once !== "function") {
      return;
    }
    tlsSocket.once("secureConnect", () => {
      const event = extractTlsHandshakeEvent(tlsSocket, getContext());
      if (this.logTls) {
        console.log(JSON.stringify(event));
      }
      if (this.onTlsHandshake) {
        try {
          this.onTlsHandshake(event);
        } catch {
          // Never fail in-flight SDK requests due to telemetry listener errors.
        }
      }
    });
  }
}

export type FetchAgentSelector = (parsedUrl: URL) => HttpAgent | undefined;

export const createTlsAgent = (options: CreateTlsAgentOptions = {}): HyperbrowserTlsAgent =>
  new HyperbrowserTlsAgent(options);

export const createAgentSelector = (httpsAgent: https.Agent): FetchAgentSelector => {
  return (parsedUrl: URL) => (parsedUrl.protocol === "https:" ? httpsAgent : undefined);
};

export interface ClientNetworkRuntime {
  httpsAgent: HyperbrowserTlsAgent;
  agentSelector: FetchAgentSelector;
}

export const createClientNetworkRuntime = (
  config: Pick<HyperbrowserConfig, "tlsPolicy" | "logTls" | "onTlsHandshake"> = {}
): ClientNetworkRuntime => {
  const policy = resolveTlsPolicy(config.tlsPolicy);
  const logTls = resolveLogTls(config.logTls);
  const httpsAgent = new HyperbrowserTlsAgent({
    policy,
    logTls,
    onTlsHandshake: config.onTlsHandshake,
  });
  return {
    httpsAgent,
    agentSelector: createAgentSelector(httpsAgent),
  };
};
