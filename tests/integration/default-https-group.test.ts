import { readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { HyperbrowserClient } from "../../src/client";

/** IANA TLS supported group for the OpenSSL 3.5 default hybrid key share. */
const X25519MLKEM768 = 0x11ec;

const NODE_ENGINE = ">=22.20.0 <23 || >=24.5.0";

type ClientHelloGroups = {
  groups: number[];
  shares: number[];
};

type EngineOperator = ">=" | "<=" | ">" | "<";

const isEngineOperator = (value: string | undefined): value is EngineOperator =>
  value === ">=" || value === "<=" || value === ">" || value === "<";

const compareVersions = (left: string, right: string): number => {
  const parse = (version: string): [number, number, number] => {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
    if (!match) {
      throw new Error(`invalid version ${version}`);
    }
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  };
  const [leftMajor, leftMinor, leftPatch] = parse(left);
  const [rightMajor, rightMinor, rightPatch] = parse(right);
  return leftMajor - rightMajor || leftMinor - rightMinor || leftPatch - rightPatch;
};

/** Interprets the SDK engines range: `>=floor <ceiling` alternatives joined by ` || `. */
const nodeEngineAllows = (version: string, range: string): boolean => {
  const alternatives = range.split("||").map((alternative) => alternative.trim());
  return alternatives.some((alternative) =>
    alternative.split(/\s+/).every((comparator) => {
      const match = /^(>=|<=|>|<)(\d+(?:\.\d+){0,2})$/.exec(comparator);
      if (!match) {
        throw new Error(`unsupported engines comparator ${comparator}`);
      }
      const operator = match[1];
      if (!isEngineOperator(operator)) {
        throw new Error(`unsupported engines comparator ${comparator}`);
      }
      const bound = (match[2] ?? "").split(".");
      while (bound.length < 3) {
        bound.push("0");
      }
      const order = compareVersions(version, bound.join("."));
      switch (operator) {
        case ">=":
          return order >= 0;
        case "<=":
          return order <= 0;
        case ">":
          return order > 0;
        case "<":
          return order < 0;
        default: {
          const unexpected: never = operator;
          throw new Error(`unsupported engines comparator ${unexpected}`);
        }
      }
    })
  );
};

/**
 * Reads supported_groups and key_share from a TLS ClientHello record.
 * Returns undefined until `buf` holds the whole record.
 */
const readClientHelloGroups = (buf: Buffer): ClientHelloGroups | undefined => {
  if (buf.length < 5) {
    return undefined;
  }
  if (buf[0] !== 0x16) {
    throw new Error(`expected a TLS handshake record, got 0x${(buf[0] ?? 0).toString(16)}`);
  }
  const recordEnd = 5 + buf.readUInt16BE(3);
  if (buf.length < recordEnd) {
    return undefined;
  }

  let offset = 5;
  if (buf[offset] !== 0x01) {
    throw new Error(`expected ClientHello, got handshake type ${buf[offset]}`);
  }
  offset += 4;
  offset += 2 + 32;
  if (offset >= recordEnd) {
    throw new Error("truncated ClientHello");
  }
  const sessionIdLength = buf[offset] ?? 0;
  offset += 1 + sessionIdLength;
  if (offset + 2 > recordEnd) {
    throw new Error("truncated ClientHello cipher suites");
  }
  const cipherSuitesLength = buf.readUInt16BE(offset);
  offset += 2 + cipherSuitesLength;
  if (offset >= recordEnd) {
    throw new Error("truncated ClientHello compression methods");
  }
  const compressionLength = buf[offset] ?? 0;
  offset += 1 + compressionLength;
  if (offset + 2 > recordEnd) {
    throw new Error("truncated ClientHello extensions");
  }
  const extensionsLength = buf.readUInt16BE(offset);
  offset += 2;
  const extensionsEnd = offset + extensionsLength;
  if (extensionsEnd > recordEnd) {
    throw new Error("ClientHello extensions exceed the record");
  }

  const groups: number[] = [];
  const shares: number[] = [];
  while (offset + 4 <= extensionsEnd) {
    const extensionType = buf.readUInt16BE(offset);
    const extensionLength = buf.readUInt16BE(offset + 2);
    offset += 4;
    const extensionEnd = offset + extensionLength;
    if (extensionEnd > extensionsEnd) {
      throw new Error("truncated ClientHello extension");
    }
    if (extensionType === 0x000a && extensionLength >= 2) {
      const listLength = buf.readUInt16BE(offset);
      for (let index = offset + 2; index < offset + 2 + listLength; index += 2) {
        groups.push(buf.readUInt16BE(index));
      }
    } else if (extensionType === 0x0033 && extensionLength >= 2) {
      const listLength = buf.readUInt16BE(offset);
      let cursor = offset + 2;
      const listEnd = offset + 2 + listLength;
      while (cursor + 4 <= listEnd) {
        const group = buf.readUInt16BE(cursor);
        const keyLength = buf.readUInt16BE(cursor + 2);
        shares.push(group);
        cursor += 4 + keyLength;
      }
    }
    offset = extensionEnd;
  }

  return { groups, shares };
};

describe("default HTTPS key exchange", () => {
  test("engines require the Node releases that bundle OpenSSL 3.5", () => {
    const packageJson = JSON.parse(
      readFileSync(path.join(__dirname, "../../package.json"), "utf8")
    ) as { engines?: { node?: string } };

    expect(packageJson.engines?.node).toBe(NODE_ENGINE);

    const allowed = ["22.20.0", "22.22.1", "22.23.5", "24.5.0", "25.0.0", "26.8.0"];
    const blocked = ["20.20.2", "22.19.0", "23.0.0", "23.11.0", "24.0.0", "24.4.1"];

    for (const version of allowed) {
      expect(nodeEngineAllows(version, NODE_ENGINE), version).toBe(true);
    }
    for (const version of blocked) {
      expect(nodeEngineAllows(version, NODE_ENGINE), version).toBe(false);
    }
  });

  test("the SDK HTTPS client offers X25519MLKEM768 as its first key share", async () => {
    const openssl = process.versions.openssl ?? "0.0.0";
    expect(compareVersions(openssl, "3.5.0")).toBeGreaterThanOrEqual(0);

    const hellos: ClientHelloGroups[] = [];
    const server = net.createServer((socket) => {
      const chunks: Buffer[] = [];
      socket.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        const parsed = readClientHelloGroups(Buffer.concat(chunks));
        if (!parsed) {
          return;
        }
        hellos.push(parsed);
        socket.destroy();
      });
      socket.on("error", () => undefined);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      server.close();
      throw new Error("expected the ClientHello listener to bind a TCP port");
    }

    try {
      const client = new HyperbrowserClient({
        apiKey: "test-key",
        baseUrl: `https://127.0.0.1:${address.port}`,
        timeout: 1000,
      });
      await expect(client.team.getCreditInfo()).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }

    expect(hellos.length).toBeGreaterThan(0);
    for (const hello of hellos) {
      expect(hello.groups[0], `supported groups ${hello.groups.join(",")}`).toBe(X25519MLKEM768);
      expect(hello.shares[0], `key shares ${hello.shares.join(",")}`).toBe(X25519MLKEM768);
    }
  });
});
