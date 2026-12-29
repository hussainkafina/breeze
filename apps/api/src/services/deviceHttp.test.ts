import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, type Server } from 'node:https';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeKeptConnections, keepsConnectionsOpen, makeRoomForLiveConnection, requestOverKeptConnection, type DeviceHttpTarget } from './deviceHttp';
import { DeviceStream, countDeviceStreams, receiveDeviceStreamData, settleDeviceStreamCommand } from './deviceStream';

const AGENT = 'agent-1';
let tls: { key: Buffer; cert: Buffer };
let device: Server;
let port: number;
let handshakes = 0;
let handler: (req: IncomingMessage, res: ServerResponse) => void;
const agentSockets = new Map<string, Socket>();

/** Does what the Go agent does with the three tunnel commands, its limit of five included. */
const sendToAgent = vi.fn((agentId: string, command: { id: string; type: string; payload: any }): boolean => {
  const { tunnelId } = command.payload;
  const answer = (error?: string) => { settleDeviceStreamCommand(command.id, agentId, error); };
  if (command.type === 'tunnel_open') {
    if (agentSockets.size >= 5) { answer('concurrent tunnel limit reached (5)'); return true; }
    const socket = connect(port, '127.0.0.1', () => answer());
    agentSockets.set(tunnelId, socket);
    socket.on('error', (error) => answer(error.message));
    socket.on('data', (data: Buffer) => receiveDeviceStreamData(tunnelId, agentId, data));
    socket.on('close', () => { agentSockets.delete(tunnelId); settleDeviceStreamCommand(`tun-closed-${tunnelId}`, agentId); });
  } else if (command.type === 'tunnel_data') {
    agentSockets.get(tunnelId)?.write(Buffer.from(command.payload.data, 'base64'), () => answer());
  } else {
    agentSockets.get(tunnelId)?.destroy();
  }
  return true;
});

const target = (over: Partial<DeviceHttpTarget> = {}): DeviceHttpTarget => ({
  tunnelId: 'tunnel-1', agentId: AGENT, targetHost: '127.0.0.1', targetPort: port, allowlistRules: [], skipTlsVerify: true, sendToAgent, ...over,
});
const ask = (path = '/', over: Partial<DeviceHttpTarget> = {}, method = 'GET', body = '', timeout = 5_000) =>
  requestOverKeptConnection(target(over), { method, path, headers: { 'x-csrf': ['t'], host: ['wrong'] }, body: Buffer.from(body) }, timeout);
const text = (outcome: Awaited<ReturnType<typeof ask>>) => (outcome?.ok ? Buffer.from(outcome.response.bodyB64, 'base64').toString() : outcome);

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'device-http-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=device',
    '-keyout', join(dir, 'k'), '-out', join(dir, 'c')], { stdio: 'ignore' });
  tls = { key: readFileSync(join(dir, 'k')), cert: readFileSync(join(dir, 'c')) };
  rmSync(dir, { recursive: true });
});
beforeEach(async () => {
  handshakes = 0;
  sendToAgent.mockClear();
  handler = (req, res) => res.end(`answer ${req.url}`);
  device = createServer(tls, (req, res) => handler(req, res));
  device.on('secureConnection', () => { handshakes += 1; });
  await new Promise<void>((resolve) => { device.listen(0, '127.0.0.1', resolve); });
  port = (device.address() as AddressInfo).port;
});
afterEach(async () => {
  for (const id of ['tunnel-1', 'tunnel-2']) closeKeptConnections(id);
  await vi.waitFor(() => expect(agentSockets.size).toBe(0));
  device.closeAllConnections();
  device.close();
});

describe('requests over kept connections', () => {
  it('is only for the named organizations', () => {
    expect(keepsConnectionsOpen('a', undefined)).toBe(false);
    expect(keepsConnectionsOpen('a', '')).toBe(false);
    expect(keepsConnectionsOpen('a', 'b, A')).toBe(true);
  });

  it('loads a page of many files over at most four connections, and later clicks over the same ones', async () => {
    const answers = await Promise.all(Array.from({ length: 40 }, (_, i) => ask(`/file${i}`)));
    expect(answers.map(text)).toEqual(Array.from({ length: 40 }, (_, i) => `answer /file${i}`));
    expect(handshakes).toBeLessThanOrEqual(4);
    const before = handshakes;
    expect(text(await ask('/click'))).toBe('answer /click');
    expect(handshakes).toBe(before);
  });

  it('passes on the request, the status and repeated headers, and keeps large bodies whole', async () => {
    const big = Buffer.alloc(3_000_000, 'x');
    let seen: Record<string, unknown> = {};
    handler = (req, res) => {
      const parts: Uint8Array[] = [];
      req.on('data', (d: Buffer) => { parts.push(d); }).on('end', () => {
        seen = { method: req.method, host: req.headers.host, raw: req.rawHeaders, length: Buffer.concat(parts).length };
        res.writeHead(201, [['Set-Cookie', 'a=1'], ['Set-Cookie', 'b=2']] as never);
        res.end(big);
      });
    };
    const outcome = await ask('/save?x=1', {}, 'POST', 'y'.repeat(200_000));
    expect(seen).toMatchObject({ method: 'POST', host: `127.0.0.1:${port}`, length: 200_000 });
    expect(seen.raw).toContain('X-Csrf');
    expect(outcome).toMatchObject({ ok: true, response: { status: 201, headers: { 'Set-Cookie': ['a=1', 'b=2'] }, truncated: false } });
    expect(text(outcome)).toHaveLength(big.length);
  });

  it('answers null when the certificate is not trusted, and sends nothing to the device', async () => {
    const seen = vi.fn();
    handler = seen;
    expect(await ask('/', { skipTlsVerify: false }, 'POST', 'x')).toBeNull();
    expect(seen).not.toHaveBeenCalled();
    sendToAgent.mockClear();
    expect(await ask('/', { skipTlsVerify: false })).toBeNull();
    expect(sendToAgent).not.toHaveBeenCalled();
  });

  it('gives up on a device that closes every connection', async () => {
    handler = (_req, res) => { res.setHeader('connection', 'close'); res.end('x'); };
    expect(text(await ask())).toBe('x');
    expect(text(await ask())).toBe('x');
    expect(await ask()).toBeNull();
  });

  it('opens a new connection when the device has closed the idle one', async () => {
    expect(text(await ask('/1'))).toBe('answer /1');
    device.closeAllConnections();
    await vi.waitFor(() => expect(countDeviceStreams(AGENT, true)).toBe(0));
    expect(text(await ask('/2', {}, 'POST', 'x'))).toBe('answer /2');
  });

  it('never sends a change twice when the device breaks off', async () => {
    const seen = vi.fn();
    handler = (req) => { seen(req.url); req.socket.destroy(); };
    expect(await ask('/save', {}, 'POST', 'x')).toEqual({ ok: false, reason: 'failed' });
    expect(seen).toHaveBeenCalledTimes(1);
    expect(await ask('/read')).toBeNull();
  });

  it('ends on time and when the tunnel is closed', async () => {
    handler = () => { /* never answers */ };
    expect(await ask('/', {}, 'GET', '', 300)).toEqual({ ok: false, reason: 'timeout' });
    const waiting = ask('/');
    await vi.waitFor(() => expect(agentSockets.size).toBeGreaterThan(0));
    closeKeptConnections('tunnel-1');
    expect(await waiting).toEqual({ ok: false, reason: 'closed' });
  });

  it('shares the agent between pages and steps back for live connections', async () => {
    const load = (tunnelId: string) => Promise.all(Array.from({ length: 12 }, () => ask('/', { tunnelId })));
    await load('tunnel-1');
    expect(countDeviceStreams(AGENT, true)).toBeLessThanOrEqual(4);
    await load('tunnel-2');
    await vi.waitFor(() => expect(countDeviceStreams(AGENT, true)).toBeLessThanOrEqual(4));
    const live: DeviceStream[] = [];
    for (let i = 0; i < 4; i += 1) {
      makeRoomForLiveConnection(AGENT);
      const stream = new DeviceStream(target());
      live.push(stream.on('error', () => undefined));
      await vi.waitFor(() => expect(countDeviceStreams(AGENT, true) + live.length).toBeLessThanOrEqual(5));
    }
    await vi.waitFor(() => expect(agentSockets.size).toBeLessThanOrEqual(5));
    expect(await ask()).toBeNull();
    expect(live.every((stream) => !stream.destroyed)).toBe(true);
    for (const stream of live) stream.destroy();
  });
});
