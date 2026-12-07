import crypto from "node:crypto";

const encodeDerLength = (length: number): Buffer => {
  if (length < 0x80) {
    return Buffer.from([length]);
  }
  const bytes: number[] = [];
  let rem = length;
  while (rem > 0) {
    bytes.unshift(rem & 0xff);
    rem >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};

export const derElement = (tag: number, content: Buffer): Buffer =>
  Buffer.concat([Buffer.from([tag]), encodeDerLength(content.length), content]);

export const derSequence = (...items: Buffer[]): Buffer => derElement(0x30, Buffer.concat(items));

export const derSet = (...items: Buffer[]): Buffer => derElement(0x31, Buffer.concat(items));

export const derOid = (oid: string): Buffer => {
  const arcs = oid.split(".").map((part) => BigInt(part));
  const bytes: number[] = [Number(arcs[0]! * BigInt(40) + arcs[1]!)];
  for (let i = 2; i < arcs.length; i += 1) {
    let val = arcs[i]!;
    if (val === BigInt(0)) {
      bytes.push(0);
      continue;
    }
    const sub: number[] = [];
    while (val > BigInt(0)) {
      sub.unshift(Number(val & BigInt(0x7f)));
      val >>= BigInt(7);
    }
    for (let j = 0; j < sub.length - 1; j += 1) {
      sub[j] = sub[j]! | 0x80;
    }
    bytes.push(...sub);
  }
  return derElement(0x06, Buffer.from(bytes));
};

export const derInteger = (buf: Buffer): Buffer => {
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0x00) {
    start += 1;
  }
  const stripped = buf.length === 0 ? Buffer.from([0x00]) : buf.subarray(start);
  const needsZeroPad = (stripped[0]! & 0x80) !== 0;
  return derElement(0x02, needsZeroPad ? Buffer.concat([Buffer.from([0x00]), stripped]) : stripped);
};

const derBitString = (buf: Buffer): Buffer =>
  derElement(0x03, Buffer.concat([Buffer.from([0x00]), buf]));

const derUtcTime = (date: Date): Buffer => {
  const pad = (n: number) => String(n).padStart(2, "0");
  const str =
    pad(date.getUTCFullYear() % 100) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    "Z";
  return derElement(0x17, Buffer.from(str, "ascii"));
};

const derUtf8String = (value: string): Buffer => derElement(0x0c, Buffer.from(value, "utf8"));

const toPem = (label: string, der: Buffer): string => {
  const b64 = der.toString("base64");
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
};

export interface SelfSignedCertBundle {
  keyPem: string;
  certPem: string;
  certDer: Buffer;
}

const buildLocalhostSelfSignedCert = (
  privateKey: crypto.KeyObject,
  publicKey: crypto.KeyObject,
  sigAlgOid: string,
  includeNullParam: boolean,
  extraExtensions: Buffer[] = []
): SelfSignedCertBundle => {
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const sigAlgId = includeNullParam
    ? derSequence(derOid(sigAlgOid), Buffer.from([0x05, 0x00]))
    : derSequence(derOid(sigAlgOid));

  const cnAttr = derSequence(derOid("2.5.4.3"), derUtf8String("localhost"));
  const name = derSequence(derSet(cnAttr));

  const now = Date.now();
  const validity = derSequence(
    derUtcTime(new Date(now - 60_000)),
    derUtcTime(new Date(now + 24 * 3600_000))
  );

  // subjectAltName = DNS:localhost (0x82), IP:127.0.0.1 (0x87)
  const sanValue = derSequence(
    derElement(0x82, Buffer.from("localhost", "ascii")),
    derElement(0x87, Buffer.from([127, 0, 0, 1]))
  );
  const sanExt = derSequence(derOid("2.5.29.17"), derElement(0x04, sanValue));
  const extensions = derElement(0xa3, derSequence(sanExt, ...extraExtensions));

  const tbs = derSequence(
    derElement(0xa0, derInteger(Buffer.from([0x02]))), // v3
    derInteger(crypto.randomBytes(12)),
    sigAlgId,
    name,
    validity,
    name,
    spkiDer,
    extensions
  );

  const signature = crypto.sign("sha256", tbs, privateKey);
  const certDer = derSequence(tbs, sigAlgId, derBitString(signature));
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  const certPem = toPem("CERTIFICATE", certDer);

  return { keyPem, certPem, certDer };
};

export const generateEcdsaP256Cert = (extraExtensions: Buffer[] = []): SelfSignedCertBundle => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  return buildLocalhostSelfSignedCert(
    privateKey,
    publicKey,
    "1.2.840.10045.4.3.2",
    false,
    extraExtensions
  );
};

export const generateRsa2048Cert = (): SelfSignedCertBundle => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  return buildLocalhostSelfSignedCert(privateKey, publicKey, "1.2.840.113549.1.1.11", true);
};
