import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import type { Agent as HttpAgent, ClientRequest } from "node:http";
import https from "node:https";
import net from "node:net";
import { Duplex } from "node:stream";
import tls from "node:tls";
import { URL } from "node:url";
import { HyperbrowserError } from "./error";
import type {
  HyperbrowserAgentOption,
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
  "1.3.6.1.5.5.7.6.36": "id-alg-unsigned",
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

const INHERITED_GLOBAL_AGENT_TLS_KEYS = [
  "ca",
  "cert",
  "key",
  "pfx",
  "passphrase",
  "crl",
  "dhparam",
  "honorCipherOrder",
  "rejectUnauthorized",
  "secureOptions",
  "sessionIdContext",
  "checkServerIdentity",
  "servername",
  "ALPNProtocols",
  "clientCertEngine",
  "sigalgs",
  "privateKeyIdentifier",
  "privateKeyEngine",
  "ticketKeys",
] as const;

export interface ResolvedTlsPolicy {
  minVersion: "TLSv1.2" | "TLSv1.3";
  maxVersion: "TLSv1.2" | "TLSv1.3";
  ciphers: string;
  ecdhCurve: string;
  groups: string[];
  tls12Enabled: boolean;
  tls13Enabled: boolean;
  tls12HasExplicitGroups?: boolean;
  tls13HasExplicitGroups?: boolean;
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

/**
 * Tokenizes `NODE_OPTIONS` following Node's `ParseNodeOptionsEnvVar` rules:
 * splits on whitespace outside double quotes, strips unescaped `"`, and
 * unescapes `\"` / `\x` sequences inside double quotes. Unclosed quotes yield
 * an empty token list (matching Node rejecting malformed `NODE_OPTIONS`).
 */
export const tokenizeNodeOptions = (raw: string): string[] => {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let inQuotes = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inQuotes && ch === "\\" && i + 1 < raw.length) {
      i += 1;
      current += raw[i]!;
      inToken = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      inToken = true;
      continue;
    }
    if (!inQuotes && (ch === " " || ch === "\t" || ch === "\r" || ch === "\n")) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (inQuotes) {
    return [];
  }
  if (inToken) {
    tokens.push(current);
  }
  return tokens;
};

export const isNodeEnvProxyEnabled = (
  env: NodeJS.ProcessEnv = process.env,
  execArgv: readonly string[] = process.execArgv
): boolean => {
  if (env["NODE_USE_ENV_PROXY"] === "1") {
    return true;
  }
  if (execArgv.includes("--use-env-proxy")) {
    return true;
  }
  const nodeOptions = env["NODE_OPTIONS"];
  if (
    typeof nodeOptions === "string" &&
    tokenizeNodeOptions(nodeOptions).includes("--use-env-proxy")
  ) {
    return true;
  }
  return false;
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

const sameStringSet = (left: readonly string[], right: readonly string[]): boolean => {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  if (leftSet.size !== rightSet.size) {
    return false;
  }
  for (const item of leftSet) {
    if (!rightSet.has(item)) {
      return false;
    }
  }
  return true;
};

const isTls13OnlyGroup = (groupName: string): boolean =>
  Boolean(KNOWN_GROUPS[groupName.toLowerCase()]?.tls13Only);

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

  const v12EffectiveGroups = v12.enabled
    ? v12.groups.length > 0
      ? v12.groups
      : [...CLASSICAL_SAFE_GROUPS]
    : [];

  const defaultV13Groups = supportsGroup(PQC_DEFAULT_GROUP)
    ? [PQC_DEFAULT_GROUP, ...CLASSICAL_SAFE_GROUPS]
    : [...CLASSICAL_SAFE_GROUPS];

  const v13EffectiveGroups = v13.enabled
    ? v13.groups.length > 0
      ? v13.groups
      : defaultV13Groups
    : [];

  if (v12.enabled && v13.enabled) {
    const v13ClassicalGroups = v13EffectiveGroups.filter((group) => !isTls13OnlyGroup(group));
    if (!sameStringSet(v13ClassicalGroups, v12EffectiveGroups)) {
      throw new HyperbrowserError(
        `Invalid TLS policy: OpenSSL shares ecdhCurve across TLS 1.2 and TLS 1.3, so conflicting classical group sets between v1.2 ([${v12EffectiveGroups.join(", ")}]) and v1.3 ([${v13ClassicalGroups.join(", ")}]) cannot both be enforced without weakening one version's pin. Disable v1.2 or align the classical groups across v1.2 and v1.3.`
      );
    }
  }

  const groups =
    v13.enabled && v12.enabled
      ? deduplicate([...v13EffectiveGroups, ...v12EffectiveGroups])
      : v13.enabled
        ? v13EffectiveGroups
        : v12EffectiveGroups;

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
    tls12HasExplicitGroups: v12.groups.length > 0,
    tls13HasExplicitGroups: v13.groups.length > 0,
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

/**
 * Only actual Merkle Tree Certificate / signatureless OIDs (`1.3.6.1.4.1.44363.47.*`,
 * `id-alg-unsigned` `1.3.6.1.5.5.7.6.36`, or PLANTS MTC `1.3.6.1.5.5.7.1.36`) set
 * `mtc_indicated: true`. Standard X.509 ML-DSA / SLH-DSA OIDs report `cert_sig_alg`
 * without setting `mtc_indicated`.
 */
const isMtcCertOid = (oid: string): boolean =>
  oid.startsWith("1.3.6.1.4.1.44363.47.") ||
  oid === "1.3.6.1.5.5.7.6.36" ||
  oid === "1.3.6.1.5.5.7.1.36";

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
    (sigAlgOid !== null && isMtcCertOid(sigAlgOid)) ||
    (pubKeyOid !== null && isMtcCertOid(pubKeyOid)) ||
    extensionOids.some(isMtcCertOid);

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

export interface ServerHelloScanResult {
  done: boolean;
  keyShareGroup?: number;
}

/**
 * Scans plaintext TLS handshake records from the peer for `ServerHello`
 * (`key_share` extension `0x0033`), reassembling handshake messages split
 * across multiple `0x16` TLS records and handling RFC 8446 `HelloRetryRequest`.
 */
export const scanServerHelloRecords = (buf: Buffer): ServerHelloScanResult => {
  let offset = 0;
  let tentativeGroup: number | undefined;
  const handshakeFragments: Buffer[] = [];
  let hsParsedOffset = 0;

  while (offset + 5 <= buf.length) {
    const contentType = buf[offset]!;
    const recordLength = buf.readUInt16BE(offset + 3);
    const recordEnd = offset + 5 + recordLength;
    if (recordEnd > buf.length) {
      return {
        done: false,
        keyShareGroup: tentativeGroup,
      };
    }

    if (contentType === 0x16) {
      if (recordLength > 0) {
        handshakeFragments.push(buf.subarray(offset + 5, recordEnd));
        const handshakeStream =
          handshakeFragments.length === 1
            ? handshakeFragments[0]!
            : Buffer.concat(handshakeFragments);

        while (hsParsedOffset + 4 <= handshakeStream.length) {
          const hsType = handshakeStream[hsParsedOffset]!;
          const hsLength =
            (handshakeStream[hsParsedOffset + 1]! << 16) |
            (handshakeStream[hsParsedOffset + 2]! << 8) |
            handshakeStream[hsParsedOffset + 3]!;
          const hsBodyStart = hsParsedOffset + 4;
          const hsEnd = hsBodyStart + hsLength;
          if (hsEnd > handshakeStream.length) {
            break;
          }
          if (hsType === 0x02 && hsLength >= 38) {
            const randomSlice = handshakeStream.subarray(hsBodyStart + 2, hsBodyStart + 34);
            const isHelloRetryRequest = randomSlice.equals(HELLO_RETRY_REQUEST_RANDOM);
            let cursor = hsBodyStart + 34;
            if (cursor < hsEnd) {
              const sessionIdLength = handshakeStream[cursor]!;
              cursor += 1 + sessionIdLength + 2 + 1;
              if (cursor + 2 <= hsEnd) {
                const extTotalLen = handshakeStream.readUInt16BE(cursor);
                cursor += 2;
                const extEnd = Math.min(hsEnd, cursor + extTotalLen);
                let foundGroup: number | undefined;
                while (cursor + 4 <= extEnd) {
                  const extType = handshakeStream.readUInt16BE(cursor);
                  const extLen = handshakeStream.readUInt16BE(cursor + 2);
                  cursor += 4;
                  if (cursor + extLen > extEnd) {
                    break;
                  }
                  if (extType === 0x0033 && extLen >= 2) {
                    foundGroup = handshakeStream.readUInt16BE(cursor);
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
              };
            }
          }
          hsParsedOffset = hsEnd;
        }
      }
    } else if (contentType !== 0x14) {
      return {
        done: true,
        keyShareGroup: tentativeGroup,
      };
    }

    offset = recordEnd;
  }

  return {
    done: false,
    keyShareGroup: tentativeGroup,
  };
};

export interface ExtractHandshakeContext {
  host?: string;
  port?: number;
  serverHelloGroup?: number;
}

export const resolveSocketKeyExchange = (
  tlsSocket: tls.TLSSocket,
  serverHelloGroup?: number
): string | null => {
  const ephemeral =
    typeof tlsSocket.getEphemeralKeyInfo === "function"
      ? (tlsSocket.getEphemeralKeyInfo() as { type?: string; name?: string; size?: number } | null)
      : null;

  if (ephemeral && typeof ephemeral.name === "string" && ephemeral.name.length > 0) {
    return normalizeCurveOrGroupName(ephemeral.name);
  }
  if (ephemeral && ephemeral.type === "DH" && typeof ephemeral.size === "number") {
    return `FFDHE-${ephemeral.size}`;
  }
  if (serverHelloGroup !== undefined) {
    return (
      NAMED_GROUP_BY_ID[serverHelloGroup] ?? `0x${serverHelloGroup.toString(16).padStart(4, "0")}`
    );
  }
  return null;
};

export const extractTlsHandshakeEvent = (
  tlsSocket: tls.TLSSocket,
  context: ExtractHandshakeContext = {}
): TlsHandshakeEvent => {
  const protocol = tlsSocket.getProtocol() ?? null;
  const cipherInfo = tlsSocket.getCipher();
  const cipherSuite = cipherInfo?.name || cipherInfo?.standardName || null;
  const keyExchange = resolveSocketKeyExchange(tlsSocket, context.serverHelloGroup);

  const peerCert =
    typeof tlsSocket.getPeerCertificate === "function"
      ? (tlsSocket.getPeerCertificate(false) as tls.PeerCertificate & { sigalg?: string })
      : undefined;

  let certSigAlg: string | null = null;
  let certKeyAlg: string | null = null;
  let mtcIndicated = false;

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
      if (/mtc|merkle|id-alg-unsigned/i.test(peerCert.sigalg)) {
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

const emitHandshakeTelemetry = (
  tlsSocket: tls.TLSSocket,
  context: ExtractHandshakeContext,
  logTls: boolean,
  onTlsHandshake?: TlsHandshakeCallback
): void => {
  const event = extractTlsHandshakeEvent(tlsSocket, context);
  if (logTls) {
    console.log(JSON.stringify(event));
  }
  if (onTlsHandshake) {
    try {
      const result = onTlsHandshake(event);
      Promise.resolve(result).catch(() => {
        // Never trigger unhandled rejections from telemetry callbacks.
      });
    } catch {
      // Never fail in-flight SDK requests due to telemetry listener errors.
    }
  }
};

export interface CreateTlsAgentOptions {
  policy?: ResolvedTlsPolicy;
  logTls?: boolean;
  onTlsHandshake?: TlsHandshakeCallback;
  ca?: tls.SecureContextOptions["ca"];
  keepAlive?: boolean;
  customAgent?: HyperbrowserAgentOption;
}

const hasWaitingProxyTunnelSymbol = (socket: unknown): boolean => {
  if (!socket || typeof socket !== "object") {
    return false;
  }
  return Object.getOwnPropertySymbols(socket).some(
    (sym) =>
      sym.description === "kWaitForProxyTunnel" && Boolean((socket as Record<symbol, unknown>)[sym])
  );
};

const kServerHelloState = Symbol("hyperbrowser.serverHelloState");

interface ServerHelloCaptureState {
  keyShareGroup?: number;
}

interface TlsConnectScopeContext {
  captureTelemetry: boolean;
  policy?: ResolvedTlsPolicy;
}

interface ValidatedSessionInfo {
  protocol: string;
  cipherName: string;
  group: string;
}

const tlsConnectScope = new AsyncLocalStorage<TlsConnectScopeContext>();
const capturedSocketStates = new WeakMap<object, ServerHelloCaptureState>();
const validatedSocketGroups = new WeakMap<object, string>();
const sessionListenerAttachedSockets = new WeakSet<object>();
const validatedSessionInfo = new Map<string, ValidatedSessionInfo>();
const MAX_VALIDATED_SESSIONS = 512;
let tlsConnectHookInstalled = false;

const recordValidatedSessionInfo = (sessionBuf: unknown, info: ValidatedSessionInfo): void => {
  if (!Buffer.isBuffer(sessionBuf) || sessionBuf.length === 0) {
    return;
  }
  const key = crypto.createHash("sha256").update(sessionBuf).digest("hex");
  if (!validatedSessionInfo.has(key) && validatedSessionInfo.size >= MAX_VALIDATED_SESSIONS) {
    const oldest = validatedSessionInfo.keys().next().value;
    if (oldest !== undefined) {
      validatedSessionInfo.delete(oldest);
    }
  }
  validatedSessionInfo.set(key, info);
};

const lookupValidatedSessionInfo = (tlsSocket: tls.TLSSocket): ValidatedSessionInfo | null => {
  if (typeof tlsSocket.getSession !== "function") {
    return null;
  }
  const sessionBuf = tlsSocket.getSession();
  if (!Buffer.isBuffer(sessionBuf) || sessionBuf.length === 0) {
    return null;
  }
  const key = crypto.createHash("sha256").update(sessionBuf).digest("hex");
  return validatedSessionInfo.get(key) ?? null;
};

const evaluateSocketPolicyViolation = (
  tlsSocket: tls.TLSSocket,
  policy: ResolvedTlsPolicy
): HyperbrowserError | null => {
  const protocol = typeof tlsSocket.getProtocol === "function" ? tlsSocket.getProtocol() : null;
  if (
    protocol === null ||
    (protocol === "TLSv1.2" && !policy.tls12Enabled) ||
    (protocol === "TLSv1.3" && !policy.tls13Enabled) ||
    (protocol !== "TLSv1.2" && protocol !== "TLSv1.3")
  ) {
    return new HyperbrowserError(
      `Delegated HTTPS connection negotiated "${protocol ?? "unknown"}", which violates the configured TLS policy (${policy.minVersion}..${policy.maxVersion})`
    );
  }

  const cipherName =
    typeof tlsSocket.getCipher === "function" ? tlsSocket.getCipher()?.name : undefined;
  const allowedCiphers = new Set(policy.ciphers.split(":").filter(Boolean));
  if (!cipherName || !allowedCiphers.has(cipherName)) {
    return new HyperbrowserError(
      `Delegated HTTPS connection negotiated cipher "${cipherName ?? "unknown"}", which is not permitted by the configured TLS policy`
    );
  }

  const allowedGroups =
    protocol === "TLSv1.3"
      ? policy.groups
      : policy.groups.filter((group) => !isTls13OnlyGroup(group));

  const isReused =
    typeof tlsSocket.isSessionReused === "function" && Boolean(tlsSocket.isSessionReused());

  const capturedGroup = capturedSocketStates.get(tlsSocket)?.keyShareGroup;
  let keyExchange = resolveSocketKeyExchange(tlsSocket, capturedGroup);
  if (keyExchange === null && validatedSocketGroups.has(tlsSocket)) {
    keyExchange = validatedSocketGroups.get(tlsSocket) ?? null;
  }
  if (keyExchange === null && isReused) {
    const recorded = lookupValidatedSessionInfo(tlsSocket);
    if (recorded && recorded.protocol === protocol) {
      keyExchange = recorded.group;
    }
  }

  if (keyExchange === null) {
    return new HyperbrowserError(
      `Delegated HTTPS connection could not verify negotiated key-exchange group${
        isReused ? " for resumed TLS session" : ""
      } against the configured TLS policy ([${allowedGroups.join(", ")}])`
    );
  }

  if (!allowedGroups.includes(keyExchange)) {
    return new HyperbrowserError(
      `Delegated HTTPS connection negotiated key-exchange group "${keyExchange}", which is not permitted by the configured TLS policy ([${allowedGroups.join(", ")}])`
    );
  }

  validatedSocketGroups.set(tlsSocket, keyExchange);
  const verifiedInfo: ValidatedSessionInfo = {
    protocol,
    cipherName,
    group: keyExchange,
  };
  if (typeof tlsSocket.getSession === "function") {
    recordValidatedSessionInfo(tlsSocket.getSession(), verifiedInfo);
  }
  if (typeof tlsSocket.on === "function" && !sessionListenerAttachedSockets.has(tlsSocket)) {
    sessionListenerAttachedSockets.add(tlsSocket);
    const onSession = (sessionBuf: Buffer) => {
      if (!tlsSocket.destroyed) {
        const latestGroup = validatedSocketGroups.get(tlsSocket);
        if (latestGroup) {
          recordValidatedSessionInfo(sessionBuf, {
            protocol,
            cipherName,
            group: latestGroup,
          });
        }
      }
    };
    tlsSocket.on("session", onSession);
    tlsSocket.once("free", () => {
      tlsSocket.removeListener("session", onSession);
    });
  }
  return null;
};

type UnderlyingDuplexSocket = Duplex & {
  setNoDelay?: (noDelay?: boolean) => unknown;
  setKeepAlive?: (enable?: boolean, initialDelay?: number) => unknown;
  ref?: () => unknown;
  unref?: () => unknown;
  [kServerHelloState]?: ServerHelloCaptureState;
};

const wrapStreamForServerHello = (
  underlying: UnderlyingDuplexSocket,
  state: ServerHelloCaptureState
): UnderlyingDuplexSocket => {
  let inspectBuffer: Buffer = Buffer.alloc(0);
  let inspectDone = false;
  let dataAttached = false;
  const beforeReadable = new Set(underlying.listeners("readable"));

  const duplex = new Duplex({
    read() {
      if (dataAttached) {
        underlying.resume?.();
      }
    },
    write(chunk, encoding, cb) {
      underlying.write(chunk, encoding, cb);
    },
    final(cb) {
      underlying.end(cb);
    },
    destroy(err, cb) {
      if (!underlying.destroyed) {
        underlying.destroy();
      }
      cb(err);
    },
  }) as UnderlyingDuplexSocket;

  duplex[kServerHelloState] = state;

  underlying.on("error", (err) => {
    if (!duplex.destroyed) {
      duplex.destroy(err);
    }
  });
  underlying.on("close", () => {
    if (!duplex.destroyed) {
      duplex.destroy();
    }
  });

  // Defer attaching 'data' by a microtask so Node's built-in establishTunnel
  // finishes its synchronous read() frame, then detach any orphaned 'readable'
  // listener establishTunnel re-added after cleanup().
  queueMicrotask(() => {
    if (duplex.destroyed || underlying.destroyed) {
      return;
    }
    for (const listener of underlying.listeners("readable")) {
      if (!beforeReadable.has(listener) && listener.name === "read") {
        underlying.removeListener("readable", listener as (...args: unknown[]) => void);
      }
    }
    dataAttached = true;
    underlying.on("data", (chunk: Buffer) => {
      if (!inspectDone) {
        inspectBuffer = inspectBuffer.length === 0 ? chunk : Buffer.concat([inspectBuffer, chunk]);
        const scan = scanServerHelloRecords(inspectBuffer);
        if (scan.keyShareGroup !== undefined) {
          state.keyShareGroup = scan.keyShareGroup;
        }
        if (scan.done || inspectBuffer.length >= MAX_SERVER_HELLO_INSPECT_BYTES) {
          inspectDone = true;
          inspectBuffer = Buffer.alloc(0);
        }
      }
      if (!duplex.push(chunk)) {
        underlying.pause?.();
      }
    });
    underlying.on("end", () => {
      duplex.push(null);
    });
    underlying.resume?.();
  });

  return duplex;
};

const normalizeTlsConnectArgs = (
  args: unknown[]
): {
  options: tls.ConnectionOptions & {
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
  callback?: () => void;
} | null => {
  let options: Record<string, unknown> = {};
  let callback: (() => void) | undefined;

  if (typeof args[args.length - 1] === "function") {
    callback = args[args.length - 1] as () => void;
  }

  if (typeof args[0] === "object" && args[0] !== null) {
    options = { ...(args[0] as Record<string, unknown>) };
  } else if (typeof args[0] === "number") {
    if (typeof args[1] === "string") {
      options =
        typeof args[2] === "object" && args[2] !== null
          ? { port: args[0], host: args[1], ...(args[2] as Record<string, unknown>) }
          : { port: args[0], host: args[1] };
    } else if (typeof args[1] === "object" && args[1] !== null) {
      options = { port: args[0], ...(args[1] as Record<string, unknown>) };
    } else {
      options = { port: args[0] };
    }
  } else if (typeof args[0] === "string") {
    options =
      typeof args[1] === "object" && args[1] !== null
        ? { path: args[0], ...(args[1] as Record<string, unknown>) }
        : { path: args[0] };
  } else {
    return null;
  }

  return { options: options as tls.ConnectionOptions, callback };
};

const ensureTlsConnectHook = (): void => {
  if (tlsConnectHookInstalled) {
    return;
  }
  tlsConnectHookInstalled = true;

  const origTlsConnect = tls.connect;
  const hookedConnect = function (this: unknown, ...args: unknown[]): tls.TLSSocket {
    const scope = tlsConnectScope.getStore();
    if (!scope) {
      return (origTlsConnect as (...a: unknown[]) => tls.TLSSocket).apply(this, args);
    }

    const normalized = normalizeTlsConnectArgs(args);
    if (!normalized) {
      return (origTlsConnect as (...a: unknown[]) => tls.TLSSocket).apply(this, args);
    }

    const { callback } = normalized;
    const rawOpts = scope.policy
      ? {
          ...normalized.options,
          minVersion: scope.policy.minVersion,
          maxVersion: scope.policy.maxVersion,
          ciphers: scope.policy.ciphers,
          ecdhCurve: scope.policy.ecdhCurve,
        }
      : normalized.options;

    const shouldCaptureServerHello = scope.captureTelemetry || Boolean(scope.policy);
    if (!shouldCaptureServerHello) {
      return callback ? origTlsConnect(rawOpts, callback) : origTlsConnect(rawOpts);
    }

    const attachPreConnectPolicyGuard = (sock: tls.TLSSocket): void => {
      if (scope.policy && typeof sock.prependOnceListener === "function") {
        const activePolicy = scope.policy;
        sock.prependOnceListener("secureConnect", () => {
          const violation = evaluateSocketPolicyViolation(sock, activePolicy);
          if (violation) {
            sock.destroy(violation);
          }
        });
      }
    };

    const existingSocket = rawOpts.socket as UnderlyingDuplexSocket | undefined;
    if (existingSocket?.[kServerHelloState]) {
      const sock = origTlsConnect(rawOpts);
      capturedSocketStates.set(sock, existingSocket[kServerHelloState]!);
      attachPreConnectPolicyGuard(sock);
      if (callback) {
        sock.once("secureConnect", () => {
          if (!sock.destroyed) {
            callback();
          }
        });
      }
      return sock;
    }

    const state: ServerHelloCaptureState = {};
    const numericPort = rawOpts.port !== undefined ? Number(rawOpts.port) : undefined;
    const underlying: UnderlyingDuplexSocket =
      existingSocket ??
      ((rawOpts.path
        ? net.connect({ path: rawOpts.path })
        : net.connect({
            host: rawOpts.host || rawOpts.hostname || "localhost",
            port: numericPort ?? 443,
            localAddress: rawOpts.localAddress,
            localPort: rawOpts.localPort,
            family: rawOpts.family,
            hints: rawOpts.hints,
            lookup: rawOpts.lookup,
            keepAlive: rawOpts.keepAlive,
            keepAliveInitialDelay: rawOpts.keepAliveInitialDelay,
          })) as unknown as UnderlyingDuplexSocket);

    const targetHost = rawOpts.host || rawOpts.hostname;
    const defaultServername =
      rawOpts.servername !== undefined
        ? rawOpts.servername
        : typeof targetHost === "string" && net.isIP(targetHost) === 0
          ? targetHost
          : undefined;

    const duplex = wrapStreamForServerHello(underlying, state);
    const wrappedOptions: tls.ConnectionOptions = {
      ...rawOpts,
      socket: duplex as unknown as net.Socket,
      ...(defaultServername !== undefined ? { servername: defaultServername } : {}),
    };

    const tlsSocket = origTlsConnect(wrappedOptions);

    if (typeof underlying.setNoDelay === "function") {
      tlsSocket.setNoDelay = (noDelay?: boolean) => {
        underlying.setNoDelay!(noDelay);
        return tlsSocket;
      };
    }
    if (typeof underlying.setKeepAlive === "function") {
      tlsSocket.setKeepAlive = (enable?: boolean, initialDelay?: number) => {
        underlying.setKeepAlive!(enable, initialDelay);
        return tlsSocket;
      };
    }
    if (typeof underlying.unref === "function") {
      const origUnref = tlsSocket.unref.bind(tlsSocket);
      tlsSocket.unref = () => {
        underlying.unref!();
        return origUnref();
      };
    }
    if (typeof underlying.ref === "function") {
      const origRef = tlsSocket.ref.bind(tlsSocket);
      tlsSocket.ref = () => {
        underlying.ref!();
        return origRef();
      };
    }

    capturedSocketStates.set(tlsSocket, state);
    attachPreConnectPolicyGuard(tlsSocket);
    if (callback) {
      tlsSocket.once("secureConnect", () => {
        if (!tlsSocket.destroyed) {
          callback();
        }
      });
    }
    return tlsSocket;
  };

  (tls as unknown as { connect: typeof hookedConnect }).connect = hookedConnect;
};

const isStandardHttpsGlobalAgent = (agent: unknown): agent is https.Agent =>
  Boolean(agent && typeof agent === "object" && (agent as object).constructor === https.Agent);

const extractGlobalAgentTlsDefaults = (): Record<string, unknown> => {
  if (!isStandardHttpsGlobalAgent(https.globalAgent)) {
    return {};
  }
  const source = (https.globalAgent.options ?? {}) as Record<string, unknown>;
  const inherited: Record<string, unknown> = {};
  for (const key of INHERITED_GLOBAL_AGENT_TLS_KEYS) {
    if (source[key] !== undefined) {
      inherited[key] = source[key];
    }
  }
  return inherited;
};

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

const observeTlsSocketHandshake = (
  socket: net.Socket,
  host: string | undefined,
  port: number | undefined,
  loggedSockets: WeakSet<object>,
  logTls: boolean,
  onTlsHandshake?: TlsHandshakeCallback
): void => {
  const tlsSocket = socket as tls.TLSSocket & { secureConnecting?: boolean };
  if (!tlsSocket || loggedSockets.has(tlsSocket)) {
    return;
  }

  const emitOnce = () => {
    if (loggedSockets.has(tlsSocket)) {
      return;
    }
    loggedSockets.add(tlsSocket);
    const state = capturedSocketStates.get(tlsSocket);
    emitHandshakeTelemetry(
      tlsSocket,
      {
        host,
        port,
        serverHelloGroup: state?.keyShareGroup,
      },
      logTls,
      onTlsHandshake
    );
  };

  if (tlsSocket.encrypted && tlsSocket.secureConnecting === false) {
    emitOnce();
    return;
  }

  if (typeof tlsSocket.once === "function") {
    tlsSocket.once("secureConnect", emitOnce);
  }
};

type BaseAddRequest = (req: ClientRequest, options: unknown, ...rest: unknown[]) => unknown;

const callSuperAddRequest = (
  agent: https.Agent,
  req: ClientRequest,
  options: unknown,
  ...rest: unknown[]
): unknown =>
  (https.Agent.prototype as unknown as { addRequest: BaseAddRequest }).addRequest.call(
    agent,
    req,
    options,
    ...rest
  );

const verifySocketSatisfiesPolicy = (
  req: ClientRequest,
  tlsSocket: tls.TLSSocket,
  policy: ResolvedTlsPolicy
): boolean => {
  if (tlsSocket.destroyed) {
    return false;
  }
  const violation = evaluateSocketPolicyViolation(tlsSocket, policy);
  if (violation) {
    tlsSocket.destroy(violation);
    req.destroy(violation);
    return false;
  }
  return true;
};

export class HyperbrowserTlsAgent extends https.Agent {
  public readonly logTls: boolean;
  public readonly onTlsHandshake?: TlsHandshakeCallback;
  public readonly resolvedPolicy: ResolvedTlsPolicy;
  public readonly customAgent?: HyperbrowserAgentOption;
  public readonly loggedSockets = new WeakSet<object>();
  public readonly delegateCache = new WeakMap<HttpAgent, HttpAgent>();
  public unpooledAgent?: HyperbrowserTlsAgent;
  private readonly explicitCa?: tls.SecureContextOptions["ca"];

  constructor(options: CreateTlsAgentOptions = {}) {
    const policy = options.policy ?? resolveTlsPolicy();
    const envProxyOptions: Record<string, unknown> = isNodeEnvProxyEnabled()
      ? { proxyEnv: process.env }
      : {};

    super({
      ...envProxyOptions,
      keepAlive: options.keepAlive ?? true,
      minVersion: policy.minVersion,
      maxVersion: policy.maxVersion,
      ciphers: policy.ciphers,
      ecdhCurve: policy.ecdhCurve,
      ...(options.ca !== undefined ? { ca: options.ca } : {}),
    } as https.AgentOptions);

    this.resolvedPolicy = policy;
    this.logTls = Boolean(options.logTls);
    this.onTlsHandshake = options.onTlsHandshake;
    this.customAgent = options.customAgent;
    this.explicitCa = options.ca;
  }

  private mergeWithCurrentGlobalDefaults(options: unknown): Record<string, unknown> {
    const currentGlobalDefaults = extractGlobalAgentTlsDefaults();
    const base =
      typeof options === "object" && options !== null ? (options as Record<string, unknown>) : {};
    const proto =
      typeof options === "object" && options !== null
        ? Object.getPrototypeOf(options)
        : Object.prototype;
    return Object.assign(
      Object.create(proto),
      currentGlobalDefaults,
      base,
      this.explicitCa !== undefined ? { ca: this.explicitCa } : {}
    ) as Record<string, unknown>;
  }

  addRequest(req: ClientRequest, options: unknown, ...rest: unknown[]): unknown {
    let normalizedOptions = options;
    if (typeof options === "string") {
      normalizedOptions = {
        host: options,
        port: rest[0],
        localAddress: rest[1],
      };
    }
    const mergedOptions =
      typeof normalizedOptions === "object" && normalizedOptions !== null
        ? this.mergeWithCurrentGlobalDefaults(normalizedOptions)
        : normalizedOptions;
    return callSuperAddRequest(this, req, mergedOptions, ...rest);
  }

  createConnection(
    options: tls.ConnectionOptions,
    callback?: (err: Error | null, stream: net.Socket) => void
  ): net.Socket {
    const effectiveOptions = this.mergeWithCurrentGlobalDefaults(options) as tls.ConnectionOptions;

    const telemetryEnabled = this.logTls || Boolean(this.onTlsHandshake);
    if (!telemetryEnabled) {
      return callSuperCreateConnection(this, effectiveOptions, callback);
    }

    ensureTlsConnectHook();

    const rawOpts = (effectiveOptions ?? {}) as tls.ConnectionOptions & {
      host?: string;
      hostname?: string;
      port?: number | string;
    };

    const host = sanitizeTelemetryHost(rawOpts.servername || rawOpts.hostname || rawOpts.host);
    const numericPort = rawOpts.port !== undefined ? Number(rawOpts.port) : undefined;

    const wrappedCallback = callback
      ? (err: Error | null, stream: net.Socket) => {
          if (!err && stream) {
            observeTlsSocketHandshake(
              stream,
              host,
              numericPort,
              this.loggedSockets,
              this.logTls,
              this.onTlsHandshake
            );
          }
          callback(err, stream);
        }
      : undefined;

    const returnedSocket = tlsConnectScope.run({ captureTelemetry: true }, () =>
      callSuperCreateConnection(this, effectiveOptions, wrappedCallback)
    );

    if (returnedSocket && !hasWaitingProxyTunnelSymbol(returnedSocket)) {
      observeTlsSocketHandshake(
        returnedSocket,
        host,
        numericPort,
        this.loggedSockets,
        this.logTls,
        this.onTlsHandshake
      );
    }

    return returnedSocket;
  }
}

const attachDelegatedRequestGuardsAndTelemetry = (
  req: ClientRequest,
  reqOptions: Record<string, unknown>,
  policy: ResolvedTlsPolicy,
  loggedSockets: WeakSet<object>,
  logTls: boolean,
  onTlsHandshake?: TlsHandshakeCallback
): void => {
  const telemetryEnabled = logTls || Boolean(onTlsHandshake);
  const host = sanitizeTelemetryHost(
    reqOptions["servername"] || reqOptions["hostname"] || reqOptions["host"]
  );
  const rawPort = reqOptions["port"];
  const port = rawPort !== undefined ? Number(rawPort) : undefined;

  req.once("socket", (socket: net.Socket) => {
    const tlsSocket = socket as tls.TLSSocket & { secureConnecting?: boolean };
    if (tlsSocket.encrypted && tlsSocket.secureConnecting === false) {
      if (!verifySocketSatisfiesPolicy(req, tlsSocket, policy)) {
        return;
      }
      if (telemetryEnabled) {
        observeTlsSocketHandshake(socket, host, port, loggedSockets, logTls, onTlsHandshake);
      }
      return;
    }

    if (typeof tlsSocket.once === "function") {
      tlsSocket.once("secureConnect", () => {
        if (!verifySocketSatisfiesPolicy(req, tlsSocket, policy)) {
          return;
        }
        if (telemetryEnabled) {
          observeTlsSocketHandshake(socket, host, port, loggedSockets, logTls, onTlsHandshake);
        }
      });
    }
  });
};

const wrapDelegateHttpsAgent = (
  delegate: HttpAgent,
  sourceAgent: HyperbrowserTlsAgent
): HttpAgent => {
  const existing = sourceAgent.delegateCache.get(delegate);
  if (existing) {
    return existing;
  }

  const policy = sourceAgent.resolvedPolicy;
  const telemetryEnabled = sourceAgent.logTls || Boolean(sourceAgent.onTlsHandshake);

  const wrapped = new Proxy(delegate, {
    get(target, prop) {
      if (prop === "addRequest") {
        return (req: ClientRequest, options: unknown, ...rest: unknown[]) => {
          let mergedOptions = options;
          if (typeof options === "object" && options !== null) {
            mergedOptions = Object.assign(Object.create(Object.getPrototypeOf(options)), options, {
              minVersion: policy.minVersion,
              maxVersion: policy.maxVersion,
              ciphers: policy.ciphers,
              ecdhCurve: policy.ecdhCurve,
            });
            attachDelegatedRequestGuardsAndTelemetry(
              req,
              mergedOptions as Record<string, unknown>,
              policy,
              sourceAgent.loggedSockets,
              sourceAgent.logTls,
              sourceAgent.onTlsHandshake
            );
          }

          const invokeAddRequest = () =>
            (
              target as unknown as {
                addRequest: (r: ClientRequest, o: unknown, ...extra: unknown[]) => unknown;
              }
            ).addRequest(req, mergedOptions, ...rest);

          ensureTlsConnectHook();
          return tlsConnectScope.run(
            { policy, captureTelemetry: telemetryEnabled },
            invokeAddRequest
          );
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  sourceAgent.delegateCache.set(delegate, wrapped);
  return wrapped;
};

const assertCompatibleAgentProtocol = (agent: HttpAgent, destinationProtocol: string): void => {
  const agentProtocol = (agent as { protocol?: unknown }).protocol;
  if (
    typeof agentProtocol === "string" &&
    agentProtocol.length > 0 &&
    agentProtocol !== destinationProtocol
  ) {
    throw new HyperbrowserError(
      `Incompatible config.agent protocol "${agentProtocol}" for "${destinationProtocol}" destination; pass a matching protocol agent, a dual-protocol proxy agent (protocol: undefined), or an agent selector (url: URL) => Agent`
    );
  }
};

const toWhatwgUrl = (input: URL | { href?: string } | string): URL => {
  if (input instanceof URL) {
    return input;
  }
  if (typeof input === "string") {
    return new URL(input);
  }
  if (input && typeof input.href === "string") {
    return new URL(input.href);
  }
  throw new HyperbrowserError("Invalid request URL passed to agent selector");
};

export type FetchAgentSelector = (
  parsedUrl: URL | { href: string; protocol?: string }
) => HttpAgent | false | undefined;

export const createTlsAgent = (options: CreateTlsAgentOptions = {}): HyperbrowserTlsAgent =>
  new HyperbrowserTlsAgent(options);

export const createAgentSelector = (httpsAgent: https.Agent): FetchAgentSelector => {
  if (!(httpsAgent instanceof HyperbrowserTlsAgent)) {
    return (rawParsedUrl) => {
      const parsedUrl = toWhatwgUrl(rawParsedUrl);
      return parsedUrl.protocol === "https:" ? httpsAgent : undefined;
    };
  }

  const selectForHttps = (parsedUrl: URL): HttpAgent | false | undefined => {
    if (httpsAgent.customAgent !== undefined) {
      const resolved =
        typeof httpsAgent.customAgent === "function"
          ? httpsAgent.customAgent(parsedUrl)
          : httpsAgent.customAgent;
      if (resolved === false) {
        httpsAgent.unpooledAgent ??= new HyperbrowserTlsAgent({
          policy: httpsAgent.resolvedPolicy,
          logTls: httpsAgent.logTls,
          onTlsHandshake: httpsAgent.onTlsHandshake,
          keepAlive: false,
        });
        return httpsAgent.unpooledAgent;
      }
      if (typeof resolved === "object" && resolved !== null) {
        assertCompatibleAgentProtocol(resolved, "https:");
        return resolved instanceof HyperbrowserTlsAgent
          ? resolved
          : wrapDelegateHttpsAgent(resolved, httpsAgent);
      }
      // `undefined` or runtime JS `true` falls through to default HTTPS selection.
    }

    const currentGlobal = https.globalAgent as unknown as HttpAgent | undefined;
    if (
      currentGlobal &&
      !isStandardHttpsGlobalAgent(currentGlobal) &&
      !(currentGlobal instanceof HyperbrowserTlsAgent)
    ) {
      assertCompatibleAgentProtocol(currentGlobal, "https:");
      return wrapDelegateHttpsAgent(currentGlobal, httpsAgent);
    }

    return httpsAgent;
  };

  return (rawParsedUrl) => {
    const parsedUrl = toWhatwgUrl(rawParsedUrl);
    if (parsedUrl.protocol === "https:") {
      return selectForHttps(parsedUrl);
    }
    if (httpsAgent.customAgent !== undefined) {
      const resolved =
        typeof httpsAgent.customAgent === "function"
          ? httpsAgent.customAgent(parsedUrl)
          : httpsAgent.customAgent;
      if ((resolved as unknown) === true || resolved === undefined) {
        return undefined;
      }
      if (resolved === false) {
        return false;
      }
      if (typeof resolved === "object" && resolved !== null) {
        assertCompatibleAgentProtocol(resolved, parsedUrl.protocol);
        return resolved;
      }
    }
    return undefined;
  };
};

export const resolveWssAgent = (
  targetUrl: string,
  httpsAgent?: https.Agent
): HttpAgent | undefined => {
  const effectiveAgent = httpsAgent ?? createClientNetworkRuntime().httpsAgent;
  const parsed = new URL(targetUrl);
  parsed.protocol = "https:";
  const selected = createAgentSelector(effectiveAgent)(parsed);
  return typeof selected === "object" && selected !== null ? selected : undefined;
};

export interface ClientNetworkRuntime {
  httpsAgent: HyperbrowserTlsAgent;
  agentSelector: FetchAgentSelector;
}

export const createClientNetworkRuntime = (
  config: Pick<HyperbrowserConfig, "tlsPolicy" | "logTls" | "onTlsHandshake" | "agent"> = {}
): ClientNetworkRuntime => {
  const policy = resolveTlsPolicy(config.tlsPolicy);
  const logTls = resolveLogTls(config.logTls);
  const httpsAgent = new HyperbrowserTlsAgent({
    policy,
    logTls,
    onTlsHandshake: config.onTlsHandshake,
    customAgent: config.agent,
  });
  return {
    httpsAgent,
    agentSelector: createAgentSelector(httpsAgent),
  };
};
