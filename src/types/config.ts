import type { Agent as HttpAgent } from "node:http";
import type { URL } from "node:url";

export type TlsVersionPolicyValue = "*" | readonly string[] | null;

export interface TlsPolicy {
  "v1.2"?: TlsVersionPolicyValue;
  "v1.3"?: TlsVersionPolicyValue;
  "1.2"?: TlsVersionPolicyValue;
  "1.3"?: TlsVersionPolicyValue;
  "TLSv1.2"?: TlsVersionPolicyValue;
  "TLSv1.3"?: TlsVersionPolicyValue;
}

export type TlsPolicyInput = TlsPolicy | string;

export interface TlsHandshakeEvent {
  event: "tls_handshake";
  component: "node-sdk";
  host?: string;
  port?: number;
  tls_version: string | null;
  cipher_suite: string | null;
  key_exchange: string | null;
  is_pqc: boolean;
  session_reused: boolean;
  cert_sig_alg: string | null;
  cert_key_alg: string | null;
  mtc_indicated: boolean;
}

export type TlsHandshakeCallback = (event: TlsHandshakeEvent) => unknown;

export type HyperbrowserAgentOption =
  | HttpAgent
  | boolean
  | ((parsedUrl: URL) => HttpAgent | boolean | undefined);

export interface HyperbrowserConfig {
  apiKey?: string;
  baseUrl?: string;
  timeout?: number;
  runtimeProxyOverride?: string;
  tlsPolicy?: TlsPolicyInput;
  logTls?: boolean;
  onTlsHandshake?: TlsHandshakeCallback;
  agent?: HyperbrowserAgentOption;
}
