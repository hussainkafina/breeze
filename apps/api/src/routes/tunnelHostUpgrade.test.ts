import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TUNNEL_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const SIBLING_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const AGENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SUFFIX = 'us.breezetunnel.test';

let joinRow: any;
const mocks = vi.hoisted(() => ({
  send: vi.fn(), authorize: vi.fn(), rate: vi.fn(), rules: vi.fn(), audit: vi.fn(async () => undefined), http: vi.fn(),
}));
vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => (joinRow ? [joinRow] : []) }) }) }) })),
    update: vi.fn(() => ({ set: () => ({ where: () => Object.assign(Promise.resolve(), { returning: async () => [{ id: TUNNEL_ID }] }) }) })),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
}));
vi.mock('../db/schema', () => ({ tunnelSessions: {}, devices: {} }));
vi.mock('../services/remoteSessionAuth', () => ({ consumeWsTicket: vi.fn() }));
vi.mock('./agentWs', () => ({ isAgentConnected: vi.fn(() => true), sendCommandToAgent: mocks.send }));
vi.mock('../services/agentCommandAwait', () => ({ sendCommandToAgentAwaitResult: mocks.http }));
vi.mock('../services/remoteAccessPolicy', () => ({ checkRemoteAccess: vi.fn(async () => ({ allowed: true })) }));
vi.mock('../services/remoteWsAuthorization', () => ({ authorizeRemoteSessionContinuation: mocks.authorize }));
vi.mock('../services/clientIp', () => ({ getTrustedClientIp: vi.fn(() => '203.0.113.7'), trustsForwardedHeadersFrom: vi.fn(() => false) }));
vi.mock('../services/tunnelAllowlist', () => ({ getActiveAllowlistPatterns: mocks.rules }));
vi.mock('../services/tunnelOriginOptIn', () => ({ isTunnelOriginEnabledForOrg: vi.fn(async () => true) }));
vi.mock('../services/tunnelHttpBudget', async (original) => ({
  ...(await original<typeof import('../services/tunnelHttpBudget')>()), checkTunnelHttpRate: mocks.rate,
}));
vi.mock('../services/tunnelHttpMetrics', () => ({ recordTunnelHttpOutcome: vi.fn(), recordTunnelRewriteOversize: vi.fn() }));
vi.mock('../services/auditService', () => ({ createAuditLogAsync: mocks.audit }));

import { __resetTunnelOriginConfigForTests } from '../config/tunnelOrigin';
import { receiveDeviceStreamData, settleDeviceStreamCommand } from '../services/deviceStream';
import { __resetTunnelHttpBudgetForTests } from '../services/tunnelHttpBudget';
import { tunnelHostRoutes } from './tunnelHost';
import { installTunnelHostUpgrade } from './tunnelHostUpgrade';
import { HOST_COOKIE_AUDIENCE, signTunnelCookie } from './tunnelHttpCore';

let device: Server;
let api: Server;
let consolePort: number;
let sawByDevice: IncomingMessage | undefined;
let deviceSockets: Duplex[] = [];
const appUpgrade = vi.fn((_req: IncomingMessage, socket: Duplex) => socket.destroy());

/** Does what the Go agent does with the three tunnel commands. */
const agentSockets = new Map<string, Socket>();
function agent(agentId: string, command: { id: string; type: string; payload: any }): boolean {
  const { tunnelId } = command.payload;
  const answer = (error?: string) => settleDeviceStreamCommand(command.id, agentId, error);
  if (command.type === 'tunnel_open') {
    const socket = connect(consolePort, '127.0.0.1', () => answer());
    agentSockets.set(tunnelId, socket);
    socket.on('error', (error) => answer(error.message));
    socket.on('data', (data) => receiveDeviceStreamData(tunnelId, agentId, data));
    socket.on('close', () => settleDeviceStreamCommand(`tun-closed-${tunnelId}`, agentId));
  } else if (command.type === 'tunnel_data') {
    agentSockets.get(tunnelId)!.write(Buffer.from(command.payload.data, 'base64'), () => answer());
  } else {
    agentSockets.get(tunnelId)?.destroy();
  }
  return true;
}

const listen = (server: Server) => new Promise<number>((resolve) => {
  server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
});

beforeEach(async () => {
  vi.clearAllMocks();
  sawByDevice = undefined;
  deviceSockets = [];
  device = createServer((_req, res) => res.end('page'));
  device.on('upgrade', (req, socket) => {
    sawByDevice = req;
    deviceSockets.push(socket);
    if (req.url === '/refused') { socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); return; }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: abc\r\nSet-Cookie: a=b\r\n\r\nhello');
    socket.pipe(socket);
  });
  consolePort = await listen(device);
  api = createServer();
  api.on('upgrade', appUpgrade);
  installTunnelHostUpgrade(api);
  await listen(api);
  vi.stubEnv('TUNNEL_ORIGIN_TEMPLATE', 'https://{id}.us.breezetunnel.test');
  vi.stubEnv('TUNNEL_FRAME_ANCESTOR', 'https://us.breeze-app.test');
  vi.stubEnv('TUNNEL_EXTRA_PORTS', String(consolePort));
  __resetTunnelOriginConfigForTests();
  joinRow = {
    session: { userId: USER_ID, status: 'active', orgId: 'org', type: 'proxy', targetHost: '192.168.1.50', targetPort: 443,
      scheme: 'http', skipTlsVerify: false, createdAt: new Date(), startedAt: null, lastActivityAt: null },
    device: { id: 'dev', siteId: null, status: 'online', agentId: AGENT_ID },
  };
  mocks.authorize.mockResolvedValue({ ok: true, context: {} });
  mocks.rate.mockResolvedValue({ ok: true });
  mocks.rules.mockResolvedValue(['192.168.1.0/24:443']);
  mocks.send.mockImplementation(agent);
});
afterEach(async () => {
  vi.useRealTimers();
  for (const socket of deviceSockets) socket.destroy();
  // Every connection opened on the agent is closed there again.
  const sent = (type: string) => mocks.send.mock.calls.filter(([, command]) => command.type === type).length;
  await vi.waitFor(() => expect(sent('tunnel_close')).toBe(sent('tunnel_open')));
  agentSockets.clear();
  device.close();
  api.close();
  vi.unstubAllEnvs();
  __resetTunnelOriginConfigForTests();
});

const cookieFor = (tunnelId = TUNNEL_ID) =>
  signTunnelCookie(USER_ID, tunnelId, { audience: HOST_COOKIE_AUDIENCE, context: 'tab' }).then((value) => `__Host-bzt-top=${value}`);

async function open(over: { path?: string; headers?: Record<string, string | undefined> } = {}) {
  const headers = Object.fromEntries(Object.entries({
    host: `${TUNNEL_ID}.${SUFFIX}:${consolePort}`,
    'x-breeze-tunnel-site': '1',
    origin: `https://${TUNNEL_ID}.${SUFFIX}:${consolePort}`,
    cookie: `${await cookieFor()}; device=1`,
    connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'key', 'sec-websocket-version': '13',
    ...over.headers,
  }).filter((entry): entry is [string, string] => entry[1] !== undefined));
  return new Promise<{ status: number; headers: IncomingMessage['headers']; socket?: Duplex; first?: Buffer }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: (api.address() as AddressInfo).port, path: over.path ?? '/ws?x=1', headers });
    req.on('upgrade', (res, socket, first) => { socket.on('error', () => {}); resolve({ status: 101, headers: res.headers, socket, first }); });
    req.on('response', (res) => { res.resume(); resolve({ status: res.statusCode!, headers: res.headers }); });
    req.on('error', reject);
    req.end();
  });
}
const read = (socket: Duplex, size: number) => new Promise<Buffer>((resolve) => {
  let all = Buffer.alloc(0);
  const onData = (chunk: Buffer) => {
    all = Buffer.concat([all, chunk]);
    if (all.length >= size) { socket.off('data', onData); resolve(all); }
  };
  socket.on('data', onData);
});
const closed = (socket: Duplex) => new Promise<void>((resolve) => { socket.on('close', () => resolve()); socket.resume(); });

describe('live connections of a device page', () => {
  it('relays bytes both ways, unchanged and in order', async () => {
    const { status, headers, socket, first } = await open();
    expect(status).toBe(101);
    expect(headers['sec-websocket-accept']).toBe('abc');
    expect(headers['set-cookie']).toBeUndefined();
    const greeting = first!.length >= 5 ? first! : Buffer.concat([first!, await read(socket!, 5 - first!.length)]);
    expect(greeting.toString()).toBe('hello');
    const sent = Buffer.from(Array.from({ length: 400_000 }, (_, i) => (i * 7) % 251));
    const back = read(socket!, sent.length);
    socket!.write(sent);
    expect((await back).equals(sent)).toBe(true);
    socket!.destroy();
  });

  it('speaks to the device as the device\'s own page, without the Breeze cookie', async () => {
    const { socket } = await open({ headers: { origin: `https://${TUNNEL_ID}.${SUFFIX}` } });
    expect(sawByDevice!.url).toBe('/ws?x=1');
    expect(sawByDevice!.headers).toMatchObject({
      host: `192.168.1.50:${consolePort}`, origin: 'http://192.168.1.50:443', cookie: 'device=1', 'sec-websocket-key': 'key',
    });
    expect(sawByDevice!.headers['x-breeze-tunnel-site']).toBeUndefined();
    socket!.destroy();
  });

  it('allows the agent only the extra port of the session\'s own device', async () => {
    const { socket } = await open();
    expect(mocks.send.mock.calls[0]![1].payload).toMatchObject({
      targetHost: '192.168.1.50', targetPort: consolePort, allowlistRules: ['192.168.1.0/24:443', `192.168.1.50:${consolePort}`],
    });
    socket!.destroy();
  });

  it('adds no rule when the session\'s own port is no longer allowed', async () => {
    mocks.rules.mockResolvedValue(['10.0.0.0/8:443']);
    const { socket } = await open();
    expect(mocks.send.mock.calls[0]![1].payload.allowlistRules).toEqual(['10.0.0.0/8:443']);
    socket!.destroy();
  });

  it.each([
    ['no cookie', { cookie: undefined }, 401],
    ['no origin', { origin: undefined }, 403],
    ['the origin of a sibling tunnel', { origin: `https://${SIBLING_ID}.${SUFFIX}` }, 403],
    ['a foreign origin', { origin: 'https://evil.test' }, 403],
    ['a port that is not listed', { host: `${TUNNEL_ID}.${SUFFIX}:3999` }, 404],
  ])('refuses %s', async (_name, headers, status) => {
    expect((await open({ headers })).status).toBe(status);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('refuses the cookie of another tunnel', async () => {
    expect((await open({ headers: { cookie: await cookieFor(SIBLING_ID) } })).status).toBe(401);
  });

  it('refuses when the user may no longer use the session', async () => {
    mocks.authorize.mockResolvedValue({ ok: false, status: 403, reason: 'revoked' });
    expect((await open()).status).toBeGreaterThanOrEqual(400);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('refuses above the request rate', async () => {
    mocks.rate.mockResolvedValue({ ok: false, scope: 'user', retryAfterSeconds: 1 });
    expect((await open()).status).toBe(429);
  });

  it('refuses a fifth connection at once, and frees the place afterwards', async () => {
    const four = await Promise.all([open(), open(), open(), open()]);
    expect(four.map(({ status }) => status)).toEqual([101, 101, 101, 101]);
    expect((await open()).status).toBe(429);
    four[0]!.socket!.destroy();
    await vi.waitFor(async () => {
      const again = await open();
      expect(again.status).toBe(101);
      again.socket!.destroy();
    });
    for (const { socket } of four) socket!.destroy();
  });

  it('answers 502 when the device refuses, or the agent does', async () => {
    expect((await open({ path: '/refused' })).status).toBe(502);
    mocks.send.mockImplementation((agentId, command) => {
      if (command.type === 'tunnel_open') queueMicrotask(() => settleDeviceStreamCommand(command.id, agentId, 'blocked'));
      return true;
    });
    expect((await open()).status).toBe(502);
  });

  it('closes the browser\'s side when the device closes, and the device\'s when the browser leaves', async () => {
    const one = await open();
    const browserClosed = closed(one.socket!);
    deviceSockets[0]!.destroy();
    await browserClosed;
    const two = await open();
    const deviceClosed = closed(deviceSockets[1]!);
    two.socket!.destroy();
    await deviceClosed;
  });

  it('ends a running connection once the session is no longer allowed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { socket } = await open();
    const browserClosed = closed(socket!);
    mocks.authorize.mockResolvedValue({ ok: false, status: 403, reason: 'revoked' });
    await vi.advanceTimersByTimeAsync(15_000);
    await browserClosed;
  });

  it('takes data only from the agent the connection was opened on', async () => {
    const { socket } = await open();
    const streamId = mocks.send.mock.calls[0]![1].payload.tunnelId;
    expect(receiveDeviceStreamData(streamId, 'another-agent', Buffer.from('x'))).toBe(false);
    expect(settleDeviceStreamCommand(`tun-closed-${streamId}`, 'another-agent')).toBe(false);
    socket!.destroy();
  });

  it('leaves the app\'s own upgrades, and tunnel hosts Caddy did not vouch for, to the app', async () => {
    await open({ headers: { host: 'us.breeze-app.test', 'x-breeze-tunnel-site': undefined } }).catch(() => undefined);
    await open({ headers: { 'x-breeze-tunnel-site': undefined } }).catch(() => undefined);
    expect(appUpgrade).toHaveBeenCalledTimes(2);
    expect(mocks.send).not.toHaveBeenCalled();
  });
});

describe('pages on an extra port', () => {
  const page = async (path: string, init: { method?: string; port?: number | null; headers?: Record<string, string> } = {}) => {
    const host = `${TUNNEL_ID}.${SUFFIX}${init.port === null ? '' : `:${init.port ?? consolePort}`}`;
    return tunnelHostRoutes.request(`http://${host}${path}`, {
      method: init.method, headers: { host, cookie: await cookieFor(), ...init.headers },
    });
  };
  const usual = `https://${TUNNEL_ID}.${SUFFIX}`;
  beforeEach(() => {
    mocks.http.mockResolvedValue({ status: 'completed', stdout: JSON.stringify({
      status: 200, headers: { 'access-control-allow-origin': ['http://192.168.1.50:443'], 'access-control-allow-credentials': ['true'] },
      bodyB64: Buffer.from('ok').toString('base64'),
    }) });
  });

  it('come from the same port of the device', async () => {
    const res = await page('/index.html', { headers: { 'sec-fetch-site': 'same-site', 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' } });
    expect(res.status).toBe(200);
    const sent = JSON.stringify(mocks.http.mock.calls[0]);
    expect(sent).toContain(`"targetPort":${consolePort}`);
    expect(sent).toContain(`192.168.1.50:${consolePort}`);
  });

  it('may be read by the page on the usual port, when the device allows it', async () => {
    const preflight = await page('/api', { method: 'OPTIONS', headers: {
      cookie: '', origin: usual, 'sec-fetch-site': 'same-site', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-token',
    } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-headers')).toBe('x-token');
    const res = await page('/api', { headers: { origin: usual, 'sec-fetch-site': 'same-site' } });
    expect(res.headers.get('access-control-allow-origin')).toBe(usual);
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
  });

  it('stay closed to a sibling tunnel and without a cookie', async () => {
    const sibling = `https://${SIBLING_ID}.${SUFFIX}`;
    for (const method of ['GET', 'OPTIONS']) {
      const res = await page('/api', { method, headers: { origin: sibling, 'sec-fetch-site': 'same-site', 'access-control-request-method': 'GET' } });
      expect(res.status).toBe(403);
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
    }
    expect((await page('/api', { headers: { cookie: '', 'sec-fetch-site': 'same-origin' } })).status).toBe(401);
    expect(mocks.http).not.toHaveBeenCalled();
  });

  it('tell a window without a login how to get one, and nothing else', async () => {
    const res = await page('/index.html', { headers: { cookie: '', 'sec-fetch-site': 'same-site', 'sec-fetch-dest': 'document' } });
    expect(res.status).toBe(401);
    expect(await res.text()).toContain('Open In New Tab');
    const script = await page('/a.js', { headers: { cookie: '', 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'script' } });
    expect(await script.text()).toBe('Unauthorized');
    expect(mocks.http).not.toHaveBeenCalled();
  });

  it('name the port when the device moves its page to one this session does not reach', async () => {
    const answer = (location: string) => mocks.http.mockResolvedValue({ status: 'completed', stdout: JSON.stringify({
      status: 302, headers: { Location: [location] }, bodyB64: '',
    }) });
    const visit = (dest = 'iframe') => page('/', { port: null, headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': dest } });
    answer('https://192.168.1.50:8443/login');
    const moved = await visit();
    expect(moved.status).toBe(200);
    expect(moved.headers.get('location')).toBeNull();
    expect(await moved.text()).toContain('port <b>8443</b>');
    expect((await visit('empty')).status).toBe(302);
    for (const location of ['/login', 'http://192.168.1.50:443/login', `http://192.168.1.50:${consolePort}/`, 'https://other.test/']) {
      answer(location);
      expect((await visit()).status).toBe(302);
    }
  });

  it('do not exist for a port that is not listed', async () => {
    expect((await page('/', { port: 3999 })).status).toBe(404);
  });
});

describe('a device with a small web server', () => {
  const get = async (path: string, dest: string) => tunnelHostRoutes.request(`http://${TUNNEL_ID}.${SUFFIX}${path}`, {
    headers: { host: `${TUNNEL_ID}.${SUFFIX}`, cookie: await cookieFor(), 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': dest },
  });
  const file = (headers: Record<string, string[]> = {}) => ({ status: 'completed', stdout: JSON.stringify({
    status: 200, headers, bodyB64: Buffer.from('a{}').toString('base64'),
  }) });
  beforeEach(() => { __resetTunnelHttpBudgetForTests(); });

  it('gets fewer requests at once after a failure, and every file of the page arrives', async () => {
    let now = 0;
    let most = 0;
    // Takes two at once and refuses the rest.
    mocks.http.mockImplementation(async () => {
      if (now >= 2) return { status: 'failed', error: 'dial tcp 192.168.1.50:80: connect: connection refused' };
      now += 1;
      most = Math.max(most, now);
      await new Promise((resolve) => { setTimeout(resolve, 10); });
      now -= 1;
      return file({ 'content-type': ['text/css'] });
    });
    const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => get(`/${i}.css`, 'style')));
    expect(answers.map(({ status }) => status)).toEqual(Array(20).fill(200));
    expect(most).toBe(2);
    // The next visit starts with as many as the device can take.
    mocks.http.mockClear();
    await Promise.all(Array.from({ length: 8 }, (_, i) => get(`/${i}.css`, 'style')));
    expect(mocks.http).toHaveBeenCalledTimes(8);
  });

  it('is not slowed down because a background call of its page had no answer', async () => {
    mocks.http.mockResolvedValue({ status: 'failed', error: 'Client.Timeout exceeded' });
    expect((await get('/events', 'empty')).status).toBe(504);
    let now = 0;
    let most = 0;
    mocks.http.mockImplementation(async () => {
      now += 1;
      most = Math.max(most, now);
      await new Promise((resolve) => { setTimeout(resolve, 10); });
      now -= 1;
      return file();
    });
    await Promise.all(Array.from({ length: 12 }, (_, i) => get(`/${i}.js`, 'script')));
    expect(most).toBe(6);
  });

  it('is not asked again for anything but the files of a page', async () => {
    mocks.http.mockResolvedValue({ status: 'failed', error: 'Client.Timeout exceeded' });
    expect((await get('/reboot.cgi', 'empty')).status).toBe(504);
    expect((await get('/', 'iframe')).status).toBe(504);
    expect(mocks.http).toHaveBeenCalledTimes(2);
    expect((await get('/a.css', 'style')).status).toBe(504);
    expect(mocks.http).toHaveBeenCalledTimes(5);
  });

  it('may leave out what kind of file a stylesheet or script is', async () => {
    mocks.http.mockResolvedValue(file());
    expect((await get('/a.css', 'style')).headers.get('content-type')).toBe('text/css');
    expect((await get('/a.js', 'script')).headers.get('content-type')).toBe('text/javascript');
    mocks.http.mockResolvedValue(file({ 'Content-Type': ['text/html'] }));
    expect((await get('/a.js', 'script')).headers.get('content-type')).toBe('text/html');
    mocks.http.mockResolvedValue(file());
    expect((await get('/a', 'empty')).headers.get('content-type')).toBeNull();
  });
});
