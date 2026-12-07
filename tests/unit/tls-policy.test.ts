import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { URL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { HyperbrowserClient, HyperbrowserError } from "../../src/client";
import {
  createClientNetworkRuntime,
  DEFAULT_TLS_POLICY,
  extractTlsHandshakeEvent,
  inspectCertificateDer,
  isNodeEnvProxyEnabled,
  resolveLogTls,
  resolveTlsPolicy,
  scanServerHelloRecords,
  TLS12_SAFE_CIPHERS,
  TLS13_DEFAULT_CIPHERS,
} from "../../src/tls";
import {
  derElement,
  derInteger,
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

  test("accepts IANA/OpenSSL cipher names, NIST/SEC curve aliases, and aligned cross-version groups", () => {
    const resolved = resolveTlsPolicy(
      {
        "v1.2": [
          "TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256",
          "ECDHE-RSA-CHACHA20-POLY1305",
          "prime256v1",
        ],
        "v1.3": ["TLS_AES_256_GCM_SHA384", "X25519MLKEM768", "secp256r1"],
      },
      { supportsGroup: () => true }
    );

    expect(resolved.minVersion).toBe("TLSv1.2");
    expect(resolved.maxVersion).toBe("TLSv1.3");
    expect(resolved.ecdhCurve).toBe("X25519MLKEM768:P-256");
    expect(resolved.ciphers).toBe(
      "TLS_AES_256_GCM_SHA384:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-CHACHA20-POLY1305"
    );

    const cipherOnlyV12WithWildcardV13 = resolveTlsPolicy(
      {
        "v1.2": ["ECDHE-ECDSA-AES128-GCM-SHA256"],
        "v1.3": "*",
      },
      { supportsGroup: () => true }
    );
    expect(cipherOnlyV12WithWildcardV13.ecdhCurve).toBe("X25519MLKEM768:X25519:P-256:P-384");
    expect(cipherOnlyV12WithWildcardV13.ciphers).toBe(
      [...TLS13_DEFAULT_CIPHERS, "ECDHE-ECDSA-AES128-GCM-SHA256"].join(":")
    );
  });

  test("fails closed when both v1.2 and v1.3 are enabled with conflicting classical group sets", () => {
    expect(() =>
      resolveTlsPolicy({ "v1.2": "*", "v1.3": ["X25519MLKEM768"] }, { supportsGroup: () => true })
    ).toThrow(/OpenSSL shares ecdhCurve across TLS 1\.2 and TLS 1\.3/i);

    expect(() =>
      resolveTlsPolicy({ "v1.2": ["P-256"], "v1.3": "*" }, { supportsGroup: () => true })
    ).toThrow(/OpenSSL shares ecdhCurve across TLS 1\.2 and TLS 1\.3/i);

    expect(() =>
      resolveTlsPolicy({ "v1.2": ["X25519"], "v1.3": ["P-256"] }, { supportsGroup: () => true })
    ).toThrow(/OpenSSL shares ecdhCurve across TLS 1\.2 and TLS 1\.3/i);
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

  test("detects Node env-proxy flags accurately via isNodeEnvProxyEnabled and quoted NODE_OPTIONS", () => {
    expect(isNodeEnvProxyEnabled({}, [])).toBe(false);
    expect(isNodeEnvProxyEnabled({ NODE_USE_ENV_PROXY: "0" }, [])).toBe(false);
    expect(isNodeEnvProxyEnabled({ NODE_USE_ENV_PROXY: "1" }, [])).toBe(true);
    expect(isNodeEnvProxyEnabled({}, ["--use-env-proxy"])).toBe(true);
    expect(
      isNodeEnvProxyEnabled({ NODE_OPTIONS: "--max-old-space-size=4096 --use-env-proxy" }, [])
    ).toBe(true);
    expect(isNodeEnvProxyEnabled({ NODE_OPTIONS: '"--use-env-proxy"' }, [])).toBe(true);
    expect(
      isNodeEnvProxyEnabled({ NODE_OPTIONS: '--title="escaped \\" quote" "--use-env-proxy"' }, [])
    ).toBe(true);
    expect(isNodeEnvProxyEnabled({ NODE_OPTIONS: '--title="--use-env-proxy"' }, [])).toBe(false);
    expect(isNodeEnvProxyEnabled({ NODE_OPTIONS: '"--use-env-proxy' }, [])).toBe(false);
    expect(isNodeEnvProxyEnabled({ NODE_OPTIONS: "--use-env-proxy-bogus" }, [])).toBe(false);
  });
});

describe("TLS certificate & ServerHello telemetry helpers", () => {
  test("encodes minimal DER integers without illegal leading zero padding", () => {
    expect(derInteger(Buffer.from([0x00, 0x01]))).toEqual(Buffer.from([0x02, 0x01, 0x01]));
    expect(derInteger(Buffer.from([0x00, 0x80]))).toEqual(Buffer.from([0x02, 0x02, 0x00, 0x80]));
    expect(derInteger(Buffer.from([0x00, 0x00]))).toEqual(Buffer.from([0x02, 0x01, 0x00]));
  });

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

  test("sets mtcIndicated true only for MTC / id-alg-unsigned OIDs and false for standard X.509 ML-DSA", () => {
    const mtcExtension = derSequence(
      derOid("1.3.6.1.4.1.44363.47.1"),
      derElement(0x04, Buffer.from([0x01, 0x02]))
    );
    const certWithMtcExt = generateEcdsaP256Cert([mtcExtension]);
    const mtcInfo = inspectCertificateDer(certWithMtcExt.certDer);
    expect(mtcInfo.mtcIndicated).toBe(true);

    const syntheticTbs = derSequence(derElement(0x02, Buffer.from([0x01])));
    const sigBits = derElement(0x03, Buffer.from([0x00]));

    // id-alg-unsigned (1.3.6.1.5.5.7.6.36) -> mtcIndicated: true
    const unsignedCertDer = derSequence(
      syntheticTbs,
      derSequence(derOid("1.3.6.1.5.5.7.6.36")),
      sigBits
    );
    const unsignedInfo = inspectCertificateDer(unsignedCertDer);
    expect(unsignedInfo.sigAlgName).toBe("id-alg-unsigned");
    expect(unsignedInfo.mtcIndicated).toBe(true);

    // Standard X.509 ML-DSA-65 (2.16.840.1.101.3.4.3.18) -> sigAlgName: "ML-DSA-65", mtcIndicated: false
    const mldsaCertDer = derSequence(
      syntheticTbs,
      derSequence(derOid("2.16.840.1.101.3.4.3.18")),
      sigBits
    );
    const mldsaInfo = inspectCertificateDer(mldsaCertDer);
    expect(mldsaInfo.sigAlgName).toBe("ML-DSA-65");
    expect(mldsaInfo.mtcIndicated).toBe(false);
  });

  test("scans ServerHello records across HelloRetryRequest and multi-record split handshakes", () => {
    const hrrRandom = Buffer.from(
      "cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c",
      "hex"
    );
    const normalRandom = Buffer.alloc(32, 0x42);

    const buildServerHelloHandshakeMsg = (
      random: Buffer,
      groupId: number,
      withKeyExchangeBytes: boolean
    ): Buffer => {
      const keyShareData = withKeyExchangeBytes
        ? Buffer.from([groupId >> 8, groupId & 0xff, 0x00, 0x02, 0xde, 0xad])
        : Buffer.from([groupId >> 8, groupId & 0xff]);
      const keyShareExt = Buffer.concat([
        Buffer.from([0x00, 0x33, 0x00, keyShareData.length]),
        keyShareData,
      ]);
      // Include extension 0x003d (RFC 9853 rrc) to verify it is ignored and does not affect MTC
      const rrcExt = Buffer.from([0x00, 0x3d, 0x00, 0x00]);
      const extensions = Buffer.concat([rrcExt, keyShareExt]);
      const body = Buffer.concat([
        Buffer.from([0x03, 0x03]),
        random,
        Buffer.from([0x00]),
        Buffer.from([0x13, 0x02]),
        Buffer.from([0x00]),
        Buffer.from([extensions.length >> 8, extensions.length & 0xff]),
        extensions,
      ]);
      const hsHeader = Buffer.from([
        0x02,
        (body.length >> 16) & 0xff,
        (body.length >> 8) & 0xff,
        body.length & 0xff,
      ]);
      return Buffer.concat([hsHeader, body]);
    };

    const wrapTlsHandshakeRecord = (payload: Buffer): Buffer =>
      Buffer.concat([
        Buffer.from([0x16, 0x03, 0x03, (payload.length >> 8) & 0xff, payload.length & 0xff]),
        payload,
      ]);

    const hrrRecord = wrapTlsHandshakeRecord(
      buildServerHelloHandshakeMsg(hrrRandom, 0x0017, false)
    );
    const partialScan = scanServerHelloRecords(hrrRecord);
    expect(partialScan.done).toBe(false);
    expect(partialScan.keyShareGroup).toBe(0x0017);

    const finalHsMsg = buildServerHelloHandshakeMsg(normalRandom, 0x11ec, true);
    const singleRecordFinal = wrapTlsHandshakeRecord(finalHsMsg);
    const singleRecordScan = scanServerHelloRecords(Buffer.concat([hrrRecord, singleRecordFinal]));
    expect(singleRecordScan).toEqual({ done: true, keyShareGroup: 0x11ec });

    // Split the exact same ServerHello handshake message across two TLS 0x16 records
    const splitPoint = 20;
    const twoRecordFinal = Buffer.concat([
      wrapTlsHandshakeRecord(finalHsMsg.subarray(0, splitPoint)),
      wrapTlsHandshakeRecord(finalHsMsg.subarray(splitPoint)),
    ]);
    const splitFirstHalfOnly = scanServerHelloRecords(
      Buffer.concat([hrrRecord, wrapTlsHandshakeRecord(finalHsMsg.subarray(0, splitPoint))])
    );
    expect(splitFirstHalfOnly.done).toBe(false);

    const twoRecordScan = scanServerHelloRecords(Buffer.concat([hrrRecord, twoRecordFinal]));
    expect(twoRecordScan).toEqual(singleRecordScan);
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

  test("validates config.agent protocol, normalizes legacy url.parse objects to WHATWG URL, and normalizes agent: true", () => {
    const httpsOnlyAgent = new https.Agent();
    const httpOnlyAgent = new http.Agent();
    const dualProtocolProxyAgent = new http.Agent();
    (dualProtocolProxyAgent as http.Agent & { protocol?: string }).protocol = undefined;

    try {
      // Protocol-specific https.Agent succeeds on https: and rejects http: without spoofing .protocol
      const withHttpsAgent = createClientNetworkRuntime({ agent: httpsOnlyAgent });
      expect(() => withHttpsAgent.agentSelector(new URL("http://api.example.test/v1"))).toThrow(
        /Incompatible config\.agent protocol "https:"/i
      );
      expect(withHttpsAgent.agentSelector(new URL("https://api.example.test/v1"))).toBeDefined();

      // Protocol-specific http.Agent succeeds on http: and rejects https: before any request is written
      const withHttpAgent = createClientNetworkRuntime({ agent: httpOnlyAgent });
      expect(withHttpAgent.agentSelector(new URL("http://api.example.test/v1"))).toBe(
        httpOnlyAgent
      );
      expect(() => withHttpAgent.agentSelector(new URL("https://api.example.test/v1"))).toThrow(
        /Incompatible config\.agent protocol "http:"/i
      );

      // Dual-protocol proxy agent (protocol === undefined) works on both http: and https:
      const withDualAgent = createClientNetworkRuntime({ agent: dualProtocolProxyAgent });
      expect(withDualAgent.agentSelector(new URL("http://api.example.test/v1"))).toBe(
        dualProtocolProxyAgent
      );
      expect(withDualAgent.agentSelector(new URL("https://api.example.test/v1"))).toBeDefined();

      // Legacy node-fetch url.parse object (no .searchParams) is converted to a WHATWG URL for selectors
      const seenDirectFlags: boolean[] = [];
      const withSelector = createClientNetworkRuntime({
        agent: (parsed) => {
          expect(parsed).toBeInstanceOf(URL);
          const isDirect = parsed.searchParams.get("direct") === "1";
          seenDirectFlags.push(isDirect);
          if (isDirect) {
            return false;
          }
          return parsed.protocol === "http:" ? httpOnlyAgent : httpsOnlyAgent;
        },
      });
      const legacyHttpUrl = { href: "http://api.example.test/v1?direct=1", protocol: "http:" };
      const legacyHttpsUrl = { href: "https://api.example.test/v1?direct=0", protocol: "https:" };
      expect(withSelector.agentSelector(legacyHttpUrl)).toBe(false);
      expect(withSelector.agentSelector(legacyHttpsUrl)).toBeDefined();
      expect(seenDirectFlags).toEqual([true, false]);

      // agent: false disables pooling consistently; runtime JS `true` normalizes to default selection
      const withFalse = createClientNetworkRuntime({ agent: false });
      expect(withFalse.agentSelector(new URL("http://api.example.test/v1"))).toBe(false);
      expect(typeof withFalse.agentSelector(new URL("https://api.example.test/v1"))).toBe("object");

      const withRuntimeTrue = createClientNetworkRuntime({ agent: true as any });
      expect(withRuntimeTrue.agentSelector(new URL("http://api.example.test/v1"))).toBeUndefined();
      expect(withRuntimeTrue.agentSelector(new URL("https://api.example.test/v1"))).toBe(
        withRuntimeTrue.httpsAgent
      );

      const defaultRuntime = createClientNetworkRuntime();
      expect(defaultRuntime.agentSelector(new URL("http://api.example.test/v1"))).toBeUndefined();
    } finally {
      httpsOnlyAgent.destroy();
      httpOnlyAgent.destroy();
      dualProtocolProxyAgent.destroy();
    }
  });
});
