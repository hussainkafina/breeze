/**
 * Network Proxy `http_request` command ids: `http-req-<tunnelId>-<uuid>`.
 *
 * Dependency-free on purpose: the dispatcher (routes/tunnelHttpCore.ts) mints
 * these ids and agentAuthMiddleware recognises an older agent's REST
 * acknowledgement of one (#11464, services/agentTunnelResultRateLimit.ts), so
 * both read the prefix from here and cannot drift apart.
 */
export const TUNNEL_HTTP_COMMAND_ID_PREFIX = 'http-req-';

/**
 * Longest `stdout` of an `http_request` result: the agent's 16 MiB body cap in
 * base64, plus the envelope. The general command cap (5 MB) refused every
 * device file above about 3.7 MB, and the browser saw a timeout.
 */
export const TUNNEL_HTTP_RESULT_MAX_CHARS = 24_000_000;

export function tunnelHttpCommandPrefix(tunnelId: string): string {
  return `${TUNNEL_HTTP_COMMAND_ID_PREFIX}${tunnelId}-`;
}

export function isTunnelHttpCommandId(commandId: string): boolean {
  return commandId.startsWith(TUNNEL_HTTP_COMMAND_ID_PREFIX);
}
