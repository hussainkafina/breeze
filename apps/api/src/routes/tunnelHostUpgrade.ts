/**
 * WebSockets of a device page in Network Proxy host mode, for example the
 * remote console of a server's management controller. The upgrade is taken off
 * the HTTP server before the app sees it, passes the same checks as any other
 * request of the page (routes/tunnelHost.ts), and is then relayed byte for byte
 * over a connection the bridging agent opens to the device. TLS to the device
 * ends here, under the session's own certificate choice.
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { isIP } from 'node:net';
import { connect as tlsConnectOver } from 'node:tls';
import { parse as parseCookies } from 'hono/utils/cookie';
import { getTunnelExtraPorts, getTunnelOriginConfig, buildTunnelOrigin, matchTunnelAddress } from '../config/tunnelOrigin';
import { TUNNEL_SITE_ASSERTION_HEADER, decideTunnelHost } from '../middleware/tunnelHostDispatch';
import { createAuditLogAsync } from '../services/auditService';
import { makeRoomForLiveConnection } from '../services/deviceHttp';
import { DeviceStream } from '../services/deviceStream';
import { captureException } from '../services/sentry';
import { checkTunnelHttpRate } from '../services/tunnelHttpBudget';
import { recordTunnelHttpOutcome } from '../services/tunnelHttpMetrics';
import { sendCommandToAgent } from './agentWs';
import { isReservedTunnelPath } from './tunnelHostAdmission';
import { TUNNEL_FRAME_COOKIE, TUNNEL_TAB_COOKIE, buildHostModeUpstreamHeaders } from './tunnelHostHeaders';
import {
  HOST_COOKIE_AUDIENCE, bumpTunnelActivity, destinationRules, deviceTargetOrigin, onExtraPort,
  runTunnelRequestGates, tunnelScheme, verifyTunnelCookie,
} from './tunnelHttpCore';

/** An agent carries five connections at once, SSH consoles included. */
const MAX_SOCKETS_PER_TUNNEL = 4;
/** How often a running connection must pass the session's checks again. */
const RECHECK_MS = 15_000;
const HANDSHAKE_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_HEAD_BYTES = 16 * 1024;
const FORWARDED_HANDSHAKE_HEADERS = ['sec-websocket-accept', 'sec-websocket-protocol', 'sec-websocket-extensions'];

const liveConnections = new Map<string, number>();

function refuseUpgrade(socket: Duplex, status: string, outcome: Parameters<typeof recordTunnelHttpOutcome>[1]): void {
  recordTunnelHttpOutcome('host', outcome);
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

async function upgradeUser(req: IncomingMessage, tunnelId: string): Promise<string | null> {
  const cookies = parseCookies(req.headers.cookie ?? '');
  for (const [context, name] of [['frame', TUNNEL_FRAME_COOKIE], ['tab', TUNNEL_TAB_COOKIE]] as const) {
    const userId = await verifyTunnelCookie(cookies[name], tunnelId, { audience: HOST_COOKIE_AUDIENCE, context });
    if (userId) return userId;
  }
  return null;
}

/** The device's answer to the handshake: the head for the browser, and what follows it. Null when it is no upgrade. */
function readUpgradeAnswer(received: Buffer): { head: string; rest: Buffer } | null {
  const end = received.indexOf('\r\n\r\n');
  const [status = '', ...lines] = received.subarray(0, end).toString('latin1').split('\r\n');
  if (!/^HTTP\/1\.1 101(?: |$)/.test(status)) return null;
  const kept = lines.filter((line) => FORWARDED_HANDSHAKE_HEADERS.includes(line.slice(0, line.indexOf(':')).trim().toLowerCase()));
  return {
    head: ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', ...kept, '', ''].join('\r\n'),
    rest: received.subarray(end + 4),
  };
}

async function relayUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
  const config = getTunnelOriginConfig();
  const extraPorts = getTunnelExtraPorts();
  const address = config && matchTunnelAddress(req.headers.host, config, extraPorts);
  const path = req.url ?? '';
  if (!config || !address || !path.startsWith('/') || isReservedTunnelPath(path.split('?')[0]!)) {
    refuseUpgrade(socket, '404 Not Found', 'host_rejected');
    return;
  }
  const { tunnelId, extraPort } = address;
  const origins = [null, ...extraPorts].map((port) => ({ port, tunnel: buildTunnelOrigin(config, tunnelId, port) }));
  // A browser always names the page's origin on a WebSocket: only this tunnel's own pages.
  if (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket' || !origins.some(({ tunnel }) => tunnel === req.headers.origin)) {
    refuseUpgrade(socket, '403 Forbidden', 'admission_refused');
    return;
  }
  const userId = await upgradeUser(req, tunnelId);
  if (!userId) {
    refuseUpgrade(socket, '401 Unauthorized', 'auth_failed');
    return;
  }
  const gate = await runTunnelRequestGates(tunnelId, userId);
  if (!gate.ok) {
    refuseUpgrade(socket, `${gate.status} Refused`, 'gate_denied');
    return;
  }
  const session = onExtraPort(gate.session, extraPort);
  if ((liveConnections.get(tunnelId) ?? 0) >= MAX_SOCKETS_PER_TUNNEL
    || !(await checkTunnelHttpRate({ userId, tunnelId, agentId: session.agentId })).ok) {
    refuseUpgrade(socket, '429 Too Many Requests', 'rate_limited');
    return;
  }
  const allowlistRules = await destinationRules(session);
  await bumpTunnelActivity(tunnelId, session.lastActivityAt);
  if (socket.destroyed) return;

  makeRoomForLiveConnection(session.agentId);
  const wire = new DeviceStream({
    agentId: session.agentId,
    targetHost: session.targetHost,
    targetPort: session.targetPort,
    allowlistRules,
    sendToAgent: sendCommandToAgent,
  });
  const device: Duplex = tunnelScheme(session) === 'https'
    ? tlsConnectOver({
      socket: wire,
      ...(isIP(session.targetHost) ? {} : { servername: session.targetHost }),
      rejectUnauthorized: !session.skipTlsVerify,
    })
    : wire;

  liveConnections.set(tunnelId, (liveConnections.get(tunnelId) ?? 0) + 1);
  let established = false;
  let over = false;
  const end = (reason?: string) => {
    if (over) return;
    over = true;
    clearTimeout(handshakeTimer);
    clearInterval(recheck);
    const left = (liveConnections.get(tunnelId) ?? 1) - 1;
    if (left > 0) liveConnections.set(tunnelId, left);
    else liveConnections.delete(tunnelId);
    if (reason) console.warn(`[tunnel-host] live connection ended tunnel=${tunnelId} port=${session.targetPort} reason=${reason}`);
    if (!established && !socket.destroyed) refuseUpgrade(socket, '502 Bad Gateway', 'dispatch_failed');
    else socket.destroy();
    device.destroy();
    wire.destroy();
  };
  const handshakeTimer = setTimeout(() => end('the device did not answer'), HANDSHAKE_TIMEOUT_MS);
  // Close, sign-out, a policy change and the session's age all end it here.
  const recheck = setInterval(() => {
    runTunnelRequestGates(tunnelId, userId)
      .then((again) => (again.ok ? bumpTunnelActivity(tunnelId, again.session.lastActivityAt) : end(again.reason)))
      .catch((error) => { captureException(error); end('recheck_failed'); });
  }, RECHECK_MS);

  for (const stream of new Set([socket, device, wire])) {
    stream.on('error', (error: Error) => end(error.message.slice(0, 200)));
    stream.on('close', () => end());
  }
  // The HTTP server's sockets stay half open: either side finishing ends it.
  socket.on('end', () => end());
  socket.on('finish', () => end());

  const requestHeaders = Object.fromEntries(
    Object.entries(req.headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
  const forwarded = buildHostModeUpstreamHeaders(requestHeaders, {
    tunnelOrigin: buildTunnelOrigin(config, tunnelId, extraPort),
    targetOrigin: deviceTargetOrigin(session),
    otherPorts: origins.map(({ port, tunnel }) => ({ tunnel, device: deviceTargetOrigin(onExtraPort(gate.session, port)) })),
  });
  delete forwarded['accept-encoding'];
  for (const name of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions']) {
    if (requestHeaders[name]) forwarded[name] = [requestHeaders[name]];
  }
  device.write([
    `GET ${path} HTTP/1.1`,
    `Host: ${new URL(deviceTargetOrigin(session)).host}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    ...Object.entries(forwarded).flatMap(([name, values]) => values.map((value) => `${name}: ${value}`)),
    '', '',
  ].join('\r\n'), 'latin1');

  let received = Buffer.alloc(0);
  const onData = (chunk: Buffer) => {
    received = Buffer.concat([received, chunk]);
    if (!received.includes('\r\n\r\n')) {
      if (received.length > MAX_RESPONSE_HEAD_BYTES) end('the device sent no valid answer');
      return;
    }
    device.off('data', onData);
    device.pause();
    const answer = readUpgradeAnswer(received);
    if (!answer) {
      end('the device refused the live connection');
      return;
    }
    established = true;
    clearTimeout(handshakeTimer);
    recordTunnelHttpOutcome('host', 'proxied');
    void createAuditLogAsync({
      orgId: session.orgId,
      actorType: 'user',
      actorId: userId,
      action: 'tunnel.proxy.live_connection',
      resourceType: 'tunnel_session',
      resourceId: tunnelId,
      details: { deviceId: session.deviceId, targetHost: session.targetHost, targetPort: session.targetPort },
      result: 'success',
    });
    socket.write(answer.head, 'latin1');
    if (answer.rest.length > 0) socket.write(answer.rest);
    if (head.length > 0) device.write(head);
    socket.pipe(device);
    device.pipe(socket);
  };
  device.on('data', onData);
}

/** Takes the upgrades of tunnel hosts; every other upgrade goes to the listeners that were there. */
export function installTunnelHostUpgrade(server: Pick<Server, 'listeners' | 'removeAllListeners' | 'on'>): void {
  const others = server.listeners('upgrade') as Array<(...args: unknown[]) => void>;
  server.removeAllListeners('upgrade');
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const assertion = req.headers[TUNNEL_SITE_ASSERTION_HEADER];
    const decision = decideTunnelHost(req.headers.host, assertion === undefined ? undefined : String(assertion), getTunnelOriginConfig());
    if (decision.kind !== 'tunnel') {
      for (const listener of others) listener.call(server, req, socket, head);
      return;
    }
    const swallow = () => { /* the browser left */ };
    socket.on('error', swallow);
    relayUpgrade(req, socket, head).catch((error) => {
      captureException(error);
      console.error(`[tunnel-host] live connection failed ${error instanceof Error ? error.name : typeof error}`);
      socket.destroy();
    });
  });
}
