/**
 * Requests to an HTTPS device over connections that stay open (Network Proxy
 * host mode, for the organizations in TUNNEL_KEEP_OPEN_ORGS).
 *
 * The agent's own `http_request` makes a new TCP and TLS connection for every
 * file of a page, which costs a device with a slow processor a tenth of a
 * second or more each. Here the agent only carries bytes (deviceStream.ts) and
 * TLS ends on the server, so a page shares a few connections.
 *
 * This is an optimisation and never the only way: `null` means nothing reached
 * the device's web server, or that asking again is harmless, and the caller
 * uses `http_request`. Not used for plain HTTP, where a new connection is cheap
 * and more requests at once are worth more.
 */
import https from 'node:https';
import { isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import { connect as tlsConnectOver } from 'node:tls';
import { AGENT_STREAM_LIMIT, DeviceStream, countDeviceStreams, type DeviceStreamTarget } from './deviceStream';

/** One of the agent's connections is always left for an SSH console. */
const MAX_KEPT_PER_AGENT = AGENT_STREAM_LIMIT - 1;
const IDLE_MS = 60_000;
/** As the agent's own cap (httpProxyMaxBody). */
const MAX_BODY_BYTES = 16 * 1024 * 1024;
/** The agent's or deviceStream.ts's reason, which says nothing about the device. */
const AGENT_BUSY = /tunnel limit|did not answer|not connected/;
/** Judged only after this many: a device may close a connection now and then and still gain a lot. */
const ENOUGH_TO_JUDGE = 6;
/** Files kept here so that the device only has to say "not changed", which it is asked every time. */
const MAX_SAVED_BYTES = 64 * 1024 * 1024;
const SAVED_TYPES = /^(?:text\/(?:css|javascript)|application\/(?:x-)?javascript|font\/|application\/(?:x-)?font|image\/)/i;

export interface DeviceHttpTarget extends DeviceStreamTarget {
  tunnelId: string;
  skipTlsVerify: boolean;
}
export interface DeviceHttpRequest { method: string; path: string; headers: Record<string, string[]>; body: Buffer }
export interface DeviceHttpResponse { status: number; headers: Record<string, string[]>; bodyB64: string; truncated: boolean }
export type DeviceHttpOutcome =
  | { ok: true; response: DeviceHttpResponse }
  | { ok: false; reason: 'timeout' | 'closed' | 'failed' };

export function keepsConnectionsOpen(orgId: string, raw = process.env.TUNNEL_KEEP_OPEN_ORGS): boolean {
  return (raw ?? '').split(',').some((entry) => entry.trim().toLowerCase() === orgId.toLowerCase());
}

class KeptConnections extends https.Agent {
  private closingAnswers = 0;
  private failures = 0;
  private lastFailure = '';
  /** What the device itself has shown to accept at once. */
  private accepts = MAX_KEPT_PER_AGENT;
  /** Set once this device is better served by `http_request`. */
  unsuitable = false;
  private limit = 1;
  closed = false;
  readonly cancels = new Set<(reason: 'closed') => void>();
  readonly secured = new WeakSet<object>();
  /** For the log line at the end: whether this helped the device. */
  readonly served = { requests: 0, connections: 0, slowestConnectMs: 0, notChanged: 0 };
  private readonly open = new Set<Duplex>();

  constructor(readonly target: DeviceHttpTarget) {
    super({ keepAlive: true, maxSockets: 1, timeout: IDLE_MS });
  }

  /** Also ends what is over the limit once its request is done. The default sets the idle timeout, by the device's own hint. */
  override keepSocketAlive(socket: Duplex): boolean {
    return !this.closed && this.open.size <= this.limit && !socket.destroyed && Boolean(super.keepSocketAlive(socket));
  }

  override createConnection(): Duplex {
    const { target } = this;
    const wire = new DeviceStream(target, true);
    const secure = tlsConnectOver({
      socket: wire,
      host: target.targetHost,
      ...(isIP(target.targetHost) ? {} : { servername: target.targetHost }),
      rejectUnauthorized: !target.skipTlsVerify,
    });
    this.open.add(secure);
    const started = Date.now();
    secure.once('secureConnect', () => {
      this.secured.add(secure);
      this.served.connections += 1;
      this.served.slowestConnectMs = Math.max(this.served.slowestConnectMs, Date.now() - started);
    });
    wire.on('error', (error) => secure.destroy(error));
    // The last bytes may still be on their way, but no new request may follow.
    wire.on('closing', () => { if (this.idle().includes(secure)) secure.destroy(); });
    secure.on('close', () => { this.open.delete(secure); wire.destroy(); });
    return secure;
  }

  private idle(): Duplex[] {
    return Object.values(this.freeSockets).flatMap((sockets) => sockets ?? []);
  }

  allow(share: number): void {
    const count = Math.min(share, this.accepts);
    this.limit = count;
    // Requests that already wait still need one; it is ended after them.
    this.maxSockets = Math.max(1, count);
    for (const socket of this.idle().slice(0, Math.max(0, this.open.size - count))) socket.destroy();
  }

  private giveUp(): void {
    this.unsuitable = true;
    this.allow(0);
  }

  /** The device ends the connection after this answer: no gain when it does so most of the time. */
  answerCloses(): void {
    this.closingAnswers += 1;
    if (this.served.requests >= ENOUGH_TO_JUDGE && this.closingAnswers * 2 > this.served.requests) this.giveUp();
  }

  /**
   * A new connection failed. While others work, the device probably accepts no
   * more than those, so it is asked for fewer; true: ask again over them.
   */
  connectionFailed(socket: object | undefined, error: Error): boolean {
    this.failures += 1;
    this.lastFailure = error.message;
    const others = [...this.open].filter((one) => one !== socket && !one.destroyed).length;
    if (others === 0 || (this.failures >= ENOUGH_TO_JUDGE && this.failures * 2 > this.served.requests)) {
      this.giveUp();
      return false;
    }
    this.accepts = Math.min(this.accepts, others);
    this.allow(this.limit);
    return true;
  }

  summary(): string {
    const { requests, connections, slowestConnectMs, notChanged } = this.served;
    return `requests=${requests} connections=${connections} slowest_connect_ms=${slowestConnectMs} not_changed=${notChanged} `
      + `closing=${this.closingAnswers} failed=${this.failures} at_once=${this.accepts} given_up=${this.unsuitable}`
      + (this.lastFailure ? ` last_failure=${JSON.stringify(this.lastFailure.slice(0, 120))}` : '');
  }

  end(): void {
    this.closed = true;
    for (const cancel of [...this.cancels]) cancel('closed');
    for (const socket of this.open) socket.destroy();
    this.destroy();
  }
}

/** Keyed by tunnel and target: a device's other port has its own connections. */
const kept = new Map<string, { connections: KeptConnections; timer: ReturnType<typeof setTimeout> }>();

function release(key: string): void {
  const entry = kept.get(key);
  if (!entry) return;
  kept.delete(key);
  clearTimeout(entry.timer);
  const { target } = entry.connections;
  console.log(`[device-http] tunnel=${target.tunnelId} port=${target.targetPort} ${entry.connections.summary()}`);
  entry.connections.end();
  shareAgent(target.agentId);
}

/**
 * Divides what the agent can still carry between the pages open on it.
 * Consoles and other live connections come first. Returns each page's part.
 */
function shareAgent(agentId: string, liveToCome = 0): number {
  const pages = [...kept.values()].map((entry) => entry.connections).filter((c) => c.target.agentId === agentId && !c.unsuitable);
  if (pages.length === 0) return 0;
  const room = MAX_KEPT_PER_AGENT - countDeviceStreams(agentId, false) - liveToCome;
  const part = Math.floor(Math.max(0, room) / pages.length);
  for (const page of pages) page.allow(part);
  return part;
}

/** Call before opening a live connection (a console) on the agent. */
export function makeRoomForLiveConnection(agentId: string): void {
  shareAgent(agentId, 1);
}

/** Ends a closed tunnel's connections and answers its waiting requests. */
export function closeKeptConnections(tunnelId: string): void {
  for (const [key, { connections }] of kept) if (connections.target.tunnelId === tunnelId) release(key);
}

function connectionsFor(target: DeviceHttpTarget): KeptConnections | null {
  const key = [target.tunnelId, target.agentId, target.targetHost, target.targetPort, target.skipTlsVerify].join('|');
  let entry = kept.get(key);
  if (entry) clearTimeout(entry.timer);
  else entry = { connections: new KeptConnections(target), timer: undefined as never };
  kept.set(key, entry);
  const expire = () => {
    if (entry.connections.cancels.size > 0) entry.timer = setTimeout(expire, IDLE_MS);
    else release(key);
  };
  entry.timer = setTimeout(expire, IDLE_MS * 2);
  if (entry.connections.unsuitable) return null;
  return shareAgent(target.agentId) > 0 ? entry.connections : null;
}

const canonicalName = (name: string) => name.toLowerCase().replace(/(^|-)[a-z]/g, (letter) => letter.toUpperCase());

function collectHeaders(raw: string[]): Record<string, string[]> {
  const headers: Record<string, string[]> = {};
  for (let i = 0; i < raw.length; i += 2) (headers[canonicalName(raw[i]!)] ??= []).push(raw[i + 1]!);
  return headers;
}

const headerOf = (headers: Record<string, string[]>, name: string) =>
  Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1].join(', ');

/** Oldest first. */
const saved = new Map<string, DeviceHttpResponse>();
let savedBytes = 0;

function forget(key: string): void {
  savedBytes -= saved.get(key)?.bodyB64.length ?? 0;
  saved.delete(key);
}

/** Only scripts, styles, fonts and pictures that the device lets others keep and can say "not changed" about. */
function save(key: string, response: DeviceHttpResponse): void {
  forget(key);
  const { headers, bodyB64 } = response;
  const vary = headerOf(headers, 'vary');
  if (response.status !== 200 || response.truncated || headerOf(headers, 'set-cookie')
    || !SAVED_TYPES.test(headerOf(headers, 'content-type') ?? '')
    || !(headerOf(headers, 'etag') ?? headerOf(headers, 'last-modified'))
    || /no-store|private/i.test(headerOf(headers, 'cache-control') ?? '')
    || (vary && vary.trim().toLowerCase() !== 'accept-encoding')) return;
  saved.set(key, response);
  savedBytes += bodyB64.length;
  for (const oldest of saved.keys()) {
    if (savedBytes <= MAX_SAVED_BYTES) break;
    forget(oldest);
  }
}

/** Null: use `http_request` for this one. */
export async function requestOverKeptConnection(
  target: DeviceHttpTarget, request: DeviceHttpRequest, timeoutMs: number,
): Promise<DeviceHttpOutcome | null> {
  const mayBeSaved = request.method === 'GET' && request.body.length === 0
    && !Object.keys(request.headers).some((name) => /^(?:if-.*|range|authorization)$/i.test(name));
  if (!mayBeSaved) return send(target, request, timeoutMs);

  const key = JSON.stringify([target.agentId, target.targetHost, target.targetPort, target.skipTlsVerify, request.path,
    headerOf(request.headers, 'accept-encoding')]);
  const file = saved.get(key);
  const conditions: Record<string, string[]> = {};
  const etag = file && headerOf(file.headers, 'etag');
  const modified = file && headerOf(file.headers, 'last-modified');
  if (etag) conditions['if-none-match'] = [etag];
  if (modified) conditions['if-modified-since'] = [modified];
  const outcome = await send(target, { ...request, headers: { ...request.headers, ...conditions } }, timeoutMs);
  if (!outcome?.ok) return outcome;
  if (!file || outcome.response.status !== 304) {
    save(key, outcome.response);
    return outcome;
  }
  // Used again: now the newest.
  if (saved.get(key) === file) { saved.delete(key); saved.set(key, file); }
  const cookies = outcome.response.headers['Set-Cookie'];
  return { ok: true, response: { ...file, headers: { ...file.headers, ...(cookies ? { 'Set-Cookie': cookies } : {}) } } };
}

function send(
  target: DeviceHttpTarget, request: DeviceHttpRequest, timeoutMs: number, again = true,
): Promise<DeviceHttpOutcome | null> {
  const started = Date.now();
  const connections = connectionsFor(target);
  if (!connections) return Promise.resolve(null);
  return new Promise((resolve) => {
    let socket: object | undefined;
    let settled = false;
    const settle = (outcome: DeviceHttpOutcome | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      connections.cancels.delete(cancel);
      resolve(outcome);
    };
    const repeatable = request.method === 'GET' || request.method === 'HEAD';
    const failed = (error: Error) => {
      // Also the hang-up after a timeout, which says nothing about new connections.
      if (settled) return;
      if (connections.closed) { settle({ ok: false, reason: 'closed' }); return; }
      const secured = socket !== undefined && connections.secured.has(socket);
      // No TLS connection, or an answer this client cannot read: the agent's own client is the better one.
      if (!secured || repeatable) {
        const othersWork = !req.reusedSocket && !AGENT_BUSY.test(error.message) && connections.connectionFailed(socket, error);
        if (othersWork && again) {
          clearTimeout(timer);
          connections.cancels.delete(cancel);
          void send(target, request, Math.max(1, timeoutMs - (Date.now() - started)), false).then(settle);
        } else {
          settle(null);
        }
      } else {
        settle({ ok: false, reason: 'failed' });
      }
    };
    const headers: Record<string, string | string[]> = {};
    for (const [name, values] of Object.entries(request.headers)) {
      if (!['content-length', 'host'].includes(name.toLowerCase())) headers[canonicalName(name)] = values.length === 1 ? values[0]! : values;
    }
    if (request.body.length > 0 || !repeatable) headers['Content-Length'] = String(request.body.length);

    let req: ReturnType<typeof https.request>;
    const cancel = (reason: 'closed' | 'timeout') => { settle({ ok: false, reason }); req.destroy(); };
    const timer = setTimeout(() => cancel('timeout'), timeoutMs);
    try {
      req = https.request({
        agent: connections, host: target.targetHost, port: target.targetPort, method: request.method, path: request.path, headers,
      });
    } catch {
      // A header or path Node refuses to send.
      settle(null);
      return;
    }
    connections.cancels.add(cancel);
    req.on('socket', (assigned) => { socket = assigned; });
    req.on('error', failed);
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      connections.served.requests += 1;
      if (res.statusCode === 304) connections.served.notChanged += 1;
      const finish = (truncated: boolean) => settle({
        ok: true,
        response: {
          status: res.statusCode ?? 0, headers: collectHeaders(res.rawHeaders),
          bodyB64: Buffer.concat(chunks).subarray(0, MAX_BODY_BYTES).toString('base64'), truncated,
        },
      });
      if (!req.shouldKeepAlive) connections.answerCloses();
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size > MAX_BODY_BYTES) { finish(true); req.destroy(); }
      });
      res.on('end', () => finish(false));
      res.on('error', failed);
    });
    req.end(request.body);
  });
}
