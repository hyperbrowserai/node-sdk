import tls from "node:tls";
import { afterEach, describe, expect, test } from "vitest";
import { HyperbrowserClient, HyperbrowserError } from "../../src/client";
import {
  DEFAULT_TLS_POLICY,
  extractTlsHandshakeEvent,
  inspectCertificateDer,
  resolveLogTls,
  resolveTlsPolicy,
  scanServerHelloRecords,
  TLS12_SAFE_CIPHERS,
  TLS13_DEFAULT_CIPHERS,
} from "../../src/tls";
import {
  derElement,
  derOid,
  derSequence,
  generateEcdsaP256Cert,
  generateRsa2048Cert,
} from "../helpers/tls-certs";

const ORIGINAL_TLS_POLICY_ENV = process.env.HYPERBROWSER_TLS_POLICY;
const ORIGINAL_LOG_TLS_ENV = process.env.HYPERBROWSER_LOG_TLS;

afterEach(() => {
  if (ORIGINAL_TLS_POLICY_ENV === undefined) {
    delete process.env.HYPERBROWSER_TLS_POLICY;
  } else {
    process.env.HYPERBROWSER_TLS_POLICY = ORIGINAL_TLS_POLICY_ENV;
  }
  if (ORIGINAL_LOG_TLS_ENV === undefined) {
    delete process.env.HYPERBROWSER_LOG_TLS;
  } else {
    process.env.HYPERBROWSER_LOG_TLS = ORIGINAL_LOG_TLS_ENV;
  }
});

describe("declarative TLS policy resolution", () => {
  test("defaults to Cloudflare-parity v1.2 + v1.3 with X25519MLKEM768 first when OpenSSL supports it", () => {
    expect(DEFAULT_TLS_POLICY).toEqual({ "v1.2": "*", "v1.3": "*" });

    const resolved = resolveTlsPolicy(undefined, {
      envPolicy: "",
      supportsGroup: () => true,
    });

    expect(resolved.minVersion).toBe("TLSv1.2");
    expect(resolved.maxVersion).toBe("TLSv1.3");
    expect(resolved.tls12Enabled).toBe(true);
    expect(resolved.tls13Enabled).toBe(true);
    expect(resolved.ecdhCurve).toBe("X25519MLKEM768:X25519:P-256:P-384");
    expect(resolved.ciphers).toBe([...TLS13_DEFAULT_CIPHERS, ...TLS12_SAFE_CIPHERS].join(":"));
    expect(resolved.ciphers).not.toContain("HIGH");
    expect(resolved.ciphers).not.toContain("RC4");
    expect(resolved.ciphers).not.toContain("3DES");
  });

  test("falls back cleanly to classical X25519:P-256:P-384 on OpenSSL 3.0 when v1.3 is wildcard", () => {
    const resolved = resolveTlsPolicy(
      { "v1.2": "*", "v1.3": "*" },
      { supportsGroup: (group) => group !== "X25519MLKEM768" }
    );

    expect(resolved.minVersion).toBe("TLSv1.2");
    expect(resolved.maxVersion).toBe("TLSv1.3");
    expect(resolved.ecdhCurve).toBe("X25519:P-256:P-384");
  });

  test("disables omitted, null, or empty-array TLS versions and normalizes version key aliases", () => {
    const tls13Only = resolveTlsPolicy({ "TLSv1.3": ["*"] }, { supportsGroup: () => true });
    expect(tls13Only.minVersion).toBe("TLSv1.3");
    expect(tls13Only.maxVersion).toBe("TLSv1.3");
    expect(tls13Only.tls12Enabled).toBe(false);
    expect(tls13Only.tls13Enabled).toBe(true);
    expect(tls13Only.ciphers).toBe(TLS13_DEFAULT_CIPHERS.join(":"));

    const tls13WithEmpty12 = resolveTlsPolicy(
      { "1.2": [], "1.3": "*" },
      { supportsGroup: () => true }
    );
    expect(tls13WithEmpty12.minVersion).toBe("TLSv1.3");
    expect(tls13WithEmpty12.maxVersion).toBe("TLSv1.3");

    const tls12Only = resolveTlsPolicy(
      { "TLSv1.2": "*", "v1.3": null },
      { supportsGroup: () => true }
    );
    expect(tls12Only.minVersion).toBe("TLSv1.2");
    expect(tls12Only.maxVersion).toBe("TLSv1.2");
    expect(tls12Only.tls12Enabled).toBe(true);
    expect(tls12Only.tls13Enabled).toBe(false);
    expect(tls12Only.ecdhCurve).toBe("X25519:P-256:P-384");
    expect(tls12Only.ciphers).toBe(TLS12_SAFE_CIPHERS.join(":"));
  });

  test("strictly requires X25519MLKEM768 when explicitly pinned and fails clearly if OpenSSL lacks it", () => {
    const pinned = resolveTlsPolicy({ "v1.3": ["X25519MLKEM768"] }, { supportsGroup: () => true });
    expect(pinned.minVersion).toBe("TLSv1.3");
    expect(pinned.maxVersion).toBe("TLSv1.3");
    expect(pinned.ecdhCurve).toBe("X25519MLKEM768");
    expect(pinned.ciphers).toBe(TLS13_DEFAULT_CIPHERS.join(":"));

    expect(() =>
      resolveTlsPolicy(
        { "v1.3": ["X25519MLKEM768"] },
        { supportsGroup: (group) => group !== "X25519MLKEM768" }
      )
    ).toThrowError(/X25519MLKEM768.*not supported/i);
  });

  test("accepts IANA and OpenSSL cipher names plus NIST/SEC curve aliases", () => {
    const resolved = resolveTlsPolicy(
      {
        "v1.2": [
          "TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256",
          "ECDHE-RSA-CHACHA20-POLY1305",
          "prime256v1",
        ],
        "v1.3": ["TLS_AES_256_GCM_SHA384", "secp384r1"],
      },
      { supportsGroup: () => true }
    );

    expect(resolved.minVersion).toBe("TLSv1.2");
    expect(resolved.maxVersion).toBe("TLSv1.3");
    expect(resolved.ecdhCurve).toBe("P-384:P-256");
    expect(resolved.ciphers).toBe(
      "TLS_AES_256_GCM_SHA384:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-CHACHA20-POLY1305"
    );
  });

  test("rejects empty policies, malformed JSON, unknown versions, and unsafe or mismatched algorithms", () => {
    expect(() => resolveTlsPolicy({})).toThrow(HyperbrowserError);
    expect(() => resolveTlsPolicy({ "v1.2": [], "v1.3": [] })).toThrow(/at least one TLS version/i);
    expect(() => resolveTlsPolicy("{not-valid-json")).toThrow(/Invalid TLS policy JSON/i);
    expect(() => resolveTlsPolicy("[]")).toThrow(/expected a JSON object/i);
    expect(() => resolveTlsPolicy({ "v1.1": "*" } as any)).toThrow(/unsupported TLS version key/i);
    expect(() => resolveTlsPolicy({ "v1.3": "*", "TLSv1.3": "*" })).toThrow(
      /duplicate TLS version keys/i
    );
    expect(() => resolveTlsPolicy({ "v1.2": ["TLS_RSA_WITH_AES_128_GCM_SHA256"] })).toThrow(
      /unknown or disallowed algorithm/i
    );
    expect(() => resolveTlsPolicy({ "v1.2": ["AES128-GCM-SHA256"] })).toThrow(
      /unknown or disallowed algorithm/i
    );
    expect(() => resolveTlsPolicy({ "v1.2": ["X25519MLKEM768"] })).toThrow(/requires TLS 1.3/i);
    expect(() => resolveTlsPolicy({ "v1.3": ["ECDHE-RSA-AES128-GCM-SHA256"] })).toThrow(
      /TLS 1.2 cipher suite/i
    );
    expect(() => resolveTlsPolicy({ "v1.2": ["TLS_AES_256_GCM_SHA384"] })).toThrow(
      /TLS 1.3 cipher suite/i
    );
    expect(() => resolveTlsPolicy({ "v1.3": ["*", "X25519"] })).toThrow(/"\*" cannot be combined/i);
  });

  test("HyperbrowserClient honors HYPERBROWSER_TLS_POLICY and lets config.tlsPolicy override it", () => {
    process.env.HYPERBROWSER_TLS_POLICY = "{}";
    expect(() => new HyperbrowserClient({ apiKey: "test-key" })).toThrow(HyperbrowserError);

    const client = new HyperbrowserClient({
      apiKey: "test-key",
      tlsPolicy: { "v1.3": "*" },
    });
    expect(client).toBeInstanceOf(HyperbrowserClient);
  });
});

describe("TLS certificate & ServerHello telemetry helpers", () => {
  test("parses classical ECDSA and RSA leaf certificates with mtc_indicated false", () => {
    const ec = generateEcdsaP256Cert();
    const ecInfo = inspectCertificateDer(ec.certDer, { nistCurve: "P-256", bits: 256 });
    expect(ecInfo.sigAlgName).toBe("ecdsa-with-SHA256");
    expect(ecInfo.keyAlgName).toBe("ECDSA-P256");
    expect(ecInfo.mtcIndicated).toBe(false);

    const rsa = generateRsa2048Cert();
    const rsaInfo = inspectCertificateDer(rsa.certDer, { bits: 2048 });
    expect(rsaInfo.sigAlgName).toBe("sha256WithRSAEncryption");
    expect(rsaInfo.keyAlgName).toBe("RSA-2048");
    expect(rsaInfo.mtcIndicated).toBe(false);
  });

  test("detects Merkle Tree Certificate extensions and ML-DSA signature OIDs", () => {
    const mtcExtension = derSequence(
      derOid("1.3.6.1.4.1.44363.47.1"),
      derElement(0x04, Buffer.from([0x01, 0x02]))
    );
    const certWithMtcExt = generateEcdsaP256Cert([mtcExtension]);
    const mtcInfo = inspectCertificateDer(certWithMtcExt.certDer);
    expect(mtcInfo.mtcIndicated).toBe(true);

    // Synthetic DER Certificate header with ML-DSA-65 signatureAlgorithm OID (2.16.840.1.101.3.4.3.18)
    const syntheticTbs = derSequence(derElement(0x02, Buffer.from([0x01])));
    const mldsa65Alg = derSequence(derOid("2.16.840.1.101.3.4.3.18"));
    const sigBits = derElement(0x03, Buffer.from([0x00, 0xaa]));
    const mldsaCertDer = derSequence(syntheticTbs, mldsa65Alg, sigBits);
    const mldsaInfo = inspectCertificateDer(mldsaCertDer);
    expect(mldsaInfo.sigAlgName).toBe("ML-DSA-65");
    expect(mldsaInfo.mtcIndicated).toBe(true);
  });

  test("scans ServerHello records across HelloRetryRequest and trust_anchors extension", () => {
    const hrrRandom = Buffer.from(
      "cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c",
      "hex"
    );
    const normalRandom = Buffer.alloc(32, 0x42);

    const buildServerHelloRecord = (
      random: Buffer,
      groupId: number,
      withKeyExchangeBytes: boolean,
      withTrustAnchors: boolean
    ): Buffer => {
      const keyShareData = withKeyExchangeBytes
        ? Buffer.from([groupId >> 8, groupId & 0xff, 0x00, 0x02, 0xde, 0xad])
        : Buffer.from([groupId >> 8, groupId & 0xff]);
      const keyShareExt = Buffer.concat([
        Buffer.from([0x00, 0x33, 0x00, keyShareData.length]),
        keyShareData,
      ]);
      const trustAnchorExt = withTrustAnchors
        ? Buffer.from([0x00, 0x3d, 0x00, 0x00])
        : Buffer.alloc(0);
      const extensions = Buffer.concat([keyShareExt, trustAnchorExt]);
      const body = Buffer.concat([
        Buffer.from([0x03, 0x03]), // legacy_version
        random,
        Buffer.from([0x00]), // session_id len 0
        Buffer.from([0x13, 0x02]), // TLS_AES_256_GCM_SHA384
        Buffer.from([0x00]), // compression 0
        Buffer.from([extensions.length >> 8, extensions.length & 0xff]),
        extensions,
      ]);
      const hsHeader = Buffer.from([
        0x02,
        (body.length >> 16) & 0xff,
        (body.length >> 8) & 0xff,
        body.length & 0xff,
      ]);
      const hsMsg = Buffer.concat([hsHeader, body]);
      const recHeader = Buffer.from([
        0x16,
        0x03,
        0x03,
        (hsMsg.length >> 8) & 0xff,
        hsMsg.length & 0xff,
      ]);
      return Buffer.concat([recHeader, hsMsg]);
    };

    const hrr = buildServerHelloRecord(hrrRandom, 0x0017, false, false);
    const partialScan = scanServerHelloRecords(hrr);
    expect(partialScan.done).toBe(false);
    expect(partialScan.keyShareGroup).toBe(0x0017);

    const finalSh = buildServerHelloRecord(normalRandom, 0x11ec, true, true);
    const fullScan = scanServerHelloRecords(Buffer.concat([hrr, finalSh]));
    expect(fullScan.done).toBe(true);
    expect(fullScan.keyShareGroup).toBe(0x11ec);
    expect(fullScan.trustAnchorsExtension).toBe(true);
  });

  test("extractTlsHandshakeEvent omits unsafe host strings and resolves HYPERBROWSER_LOG_TLS flags", () => {
    expect(resolveLogTls(undefined, undefined)).toBe(false);
    expect(resolveLogTls(undefined, "0")).toBe(false);
    expect(resolveLogTls(undefined, "1")).toBe(true);
    expect(resolveLogTls(undefined, "TRUE")).toBe(true);
    expect(resolveLogTls(false, "1")).toBe(false);

    const fakeSocket = {
      getProtocol: () => "TLSv1.3",
      getCipher: () => ({
        name: "TLS_AES_256_GCM_SHA384",
        standardName: "TLS_AES_256_GCM_SHA384",
        version: "TLSv1.3",
      }),
      getEphemeralKeyInfo: () => ({}),
      getPeerCertificate: () => ({}),
      isSessionReused: () => false,
    } as unknown as tls.TLSSocket;

    const event = extractTlsHandshakeEvent(fakeSocket, {
      host: "user:secret@api.hyperbrowser.ai/path?token=abc",
      port: 443,
      serverHelloGroup: 0x11ec,
    });

    expect(event).toEqual({
      event: "tls_handshake",
      component: "node-sdk",
      port: 443,
      tls_version: "TLSv1.3",
      cipher_suite: "TLS_AES_256_GCM_SHA384",
      key_exchange: "X25519MLKEM768",
      is_pqc: true,
      session_reused: false,
      cert_sig_alg: null,
      cert_key_alg: null,
      mtc_indicated: false,
    });
    expect(JSON.stringify(event)).not.toContain("secret");
    expect(JSON.stringify(event)).not.toContain("token");
  });
});
