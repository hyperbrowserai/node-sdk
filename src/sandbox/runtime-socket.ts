import type WebSocket from "ws";
import { HyperbrowserError } from "../error";
import { openRuntimeWebSocket, toWebSocketUrl } from "./ws";

export interface RuntimeSocketConnectionInfo {
  sandboxId: string;
  baseUrl: string;
  token: string;
}

export type RuntimeSocketConnectionResolver = (
  forceRefresh?: boolean
) => Promise<RuntimeSocketConnectionInfo>;

/**
 * Open a runtime websocket. A rejected token is refreshed once, as the HTTP
 * transport does for a 401.
 */
export const connectRuntimeWebSocket = async (
  resolveConnection: RuntimeSocketConnectionResolver,
  buildPath: (connection: RuntimeSocketConnectionInfo) => string,
  runtimeProxyOverride?: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<WebSocket> => {
  const open = async (forceRefresh: boolean): Promise<WebSocket> => {
    const connection = await resolveConnection(forceRefresh);
    const target = toWebSocketUrl(connection.baseUrl, buildPath(connection), runtimeProxyOverride);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${connection.token}`,
    };
    if (target.hostHeader) {
      headers.Host = target.hostHeader;
    }
    return openRuntimeWebSocket(target, headers, options);
  };

  try {
    return await open(false);
  } catch (error) {
    if (!(error instanceof HyperbrowserError) || error.statusCode !== 401) {
      throw error;
    }
    return open(true);
  }
};
