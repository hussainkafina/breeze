import { generateKeyPairSync } from 'node:crypto';
import { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Server, type ServerChannel, type AuthContext } from 'ssh2';
import {
  SSH_FIRST_BYTE_TIMEOUT_MS,
  SSH_INPUT_IDLE_MS,
  SshConsole,
  type SshEndCode,
  type SshHostKey,
  type SshLogin,
} from './sshConsole';

// A real SSH server (ssh2's own) on the far end of an in-memory stream: the
// handshake, the encryption and the login are the real ones.
const HOST_KEY = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
}).privateKey;

const LOGIN: SshLogin = { username: 'admin', password: 'right', cols: 80, rows: 24, legacyAlgorithms: false };

type ServerOptions = {
  auth?: (ctx: AuthContext) => void;
  algorithms?: ConstructorParameters<typeof Server>[0]['algorithms'];
};

function setup({ auth, algorithms }: ServerOptions = {}) {
  const events = {
    hostKeys: [] as SshHostKey[],
    ready: 0,
    output: '',
    ends: [] as Array<[SshEndCode, string | undefined]>,
  };
  const windows: Array<{ cols: number; rows: number }> = [];
  let channel: ServerChannel | undefined;
  const wire: Buffer[] = [];

  let consoleUnderTest: SshConsole;
  const serverSide = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) {
      setImmediate(() => consoleUnderTest.receive(chunk));
      done();
    },
  });
  const server = new Server({ hostKeys: [HOST_KEY], algorithms }, (client) => {
    client.on('error', () => {});
    client.on('authentication', auth ?? ((ctx) => {
      if (ctx.method === 'password' && ctx.username === 'admin' && ctx.password === 'right') ctx.accept();
      else ctx.reject(['password']);
    }));
    client.on('session', (accept) => {
      const session = accept();
      session.on('pty', (ok, _no, info) => { windows.push({ cols: info.cols, rows: info.rows }); ok(); });
      session.on('window-change', (ok, _no, info) => { windows.push({ cols: info.cols, rows: info.rows }); ok?.(); });
      session.on('shell', (ok) => {
        channel = ok();
        channel.write('switch# ');
        channel.on('data', (data: Buffer) => channel!.write(`echo:${data.toString()}`));
      });
    });
  });

  consoleUnderTest = new SshConsole({
    sendToDevice: (data) => { wire.push(data); setImmediate(() => serverSide.push(data)); },
    onHostKey: (key) => { events.hostKeys.push(key); },
    onReady: () => { events.ready += 1; },
    onOutput: (data) => { events.output += data.toString(); },
    onEnd: (code, detail) => { events.ends.push([code, detail]); },
  });
  return {
    events,
    windows,
    wire,
    console: consoleUnderTest,
    /** What the agent's dial does: from here on the server speaks. */
    deviceConnected: () => server.injectSocket(serverSide as never),
    channel: () => channel!,
  };
}

async function login(t: ReturnType<typeof setup>, over: Partial<SshLogin> = {}) {
  t.console.start({ ...LOGIN, ...over });
  t.deviceConnected();
  await vi.waitFor(() => expect(t.events.hostKeys).toHaveLength(1));
  t.console.answerHostKey(true);
}

describe('SshConsole', () => {
  it('logs in, relays the shell both ways and follows the window size', async () => {
    const t = setup();
    await login(t);
    await vi.waitFor(() => expect(t.events.output).toContain('switch# '));
    expect(t.events.ready).toBe(1);
    t.console.input('show version\r');
    await vi.waitFor(() => expect(t.events.output).toContain('echo:show version\r'));
    t.console.resize(120, 40);
    await vi.waitFor(() => expect(t.windows).toEqual([{ cols: 80, rows: 24 }, { cols: 120, rows: 40 }]));
    t.console.dispose();
    expect(t.events.ends).toEqual([]);
  });

  it('sends no login before the host key is accepted', async () => {
    const attempts: string[] = [];
    const t = setup({ auth: (ctx) => { attempts.push(ctx.method); ctx.reject(['password']); } });
    t.console.start(LOGIN);
    t.deviceConnected();
    await vi.waitFor(() => expect(t.events.hostKeys).toHaveLength(1));
    expect(t.events.hostKeys[0]).toMatchObject({ type: 'ssh-rsa', fingerprint: expect.stringMatching(/^SHA256:[A-Za-z0-9+/]{43}$/) });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(attempts).toEqual([]);
    t.console.answerHostKey(false);
    await vi.waitFor(() => expect(t.events.ends.map(([code]) => code)).toEqual(['host_key_refused']));
    expect(attempts).toEqual([]);
  });

  it('reports a refused password, once', async () => {
    const t = setup();
    await login(t, { password: 'wrong' });
    await vi.waitFor(() => expect(t.events.ends).toHaveLength(1));
    expect(t.events.ends[0]![0]).toBe('auth_failed');
    expect(t.events.ready).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(t.events.ends).toHaveLength(1);
  });

  it('answers a device that asks for the password as a question', async () => {
    const t = setup({
      auth: (ctx) => {
        if (ctx.method !== 'keyboard-interactive') return ctx.reject(['keyboard-interactive']);
        ctx.prompt([{ prompt: 'Password: ', echo: false }], (answers) => {
          if (answers[0] === 'right') ctx.accept();
          else ctx.reject();
        });
      },
    });
    await login(t);
    await vi.waitFor(() => expect(t.events.ready).toBe(1));
    t.console.dispose();
  });

  it('opens the shell of a device that asks for the login inside it', async () => {
    const t = setup({ auth: (ctx) => ctx.accept() });
    await login(t, { password: '' });
    await vi.waitFor(() => expect(t.events.ready).toBe(1));
    t.console.dispose();
  });

  it.each([
    [false, 'no_common_algorithm'],
    [true, 'ready'],
  ])('with old algorithms allowed = %s, an old device gives %s', async (legacyAlgorithms, outcome) => {
    const t = setup({
      algorithms: {
        kex: ['diffie-hellman-group1-sha1'], serverHostKey: ['ssh-rsa'], cipher: ['3des-cbc'], hmac: ['hmac-sha1'],
      },
    });
    t.console.start({ ...LOGIN, legacyAlgorithms });
    t.deviceConnected();
    if (outcome === 'ready') {
      await vi.waitFor(() => expect(t.events.hostKeys).toHaveLength(1));
      t.console.answerHostKey(true);
      await vi.waitFor(() => expect(t.events.ready).toBe(1));
      t.console.dispose();
    } else {
      await vi.waitFor(() => expect(t.events.ends.map(([code]) => code)).toEqual([outcome]));
    }
  });

  it('ends when the device closes the shell', async () => {
    const t = setup();
    await login(t);
    await vi.waitFor(() => expect(t.events.ready).toBe(1));
    t.channel().end();
    t.channel().close();
    await vi.waitFor(() => expect(t.events.ends.map(([code]) => code)).toEqual(['closed']));
  });

  it('sends nothing until the device has spoken, also when it speaks before the login', async () => {
    const t = setup();
    t.deviceConnected();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(t.wire).toHaveLength(0);
    t.console.start(LOGIN);
    await vi.waitFor(() => expect(t.events.hostKeys).toHaveLength(1));
    t.console.dispose();
  });

  it('passes on why the connection could not be opened', () => {
    const t = setup();
    t.console.start(LOGIN);
    t.console.fail('connection refused');
    expect(t.events.ends).toEqual([['connection_failed', 'connection refused']]);
  });

  describe('timeouts', () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
    afterEach(() => { vi.useRealTimers(); });

    it('gives up on a device that says nothing', () => {
      const t = setup();
      t.console.start(LOGIN);
      vi.advanceTimersByTime(SSH_FIRST_BYTE_TIMEOUT_MS);
      expect(t.events.ends).toEqual([['no_answer', undefined]]);
    });

    it('closes a shell nobody types in, counted from the last key', async () => {
      const t = setup();
      const settle = async (done: () => boolean) => {
        for (let i = 0; i < 2000 && !done(); i++) await new Promise((resolve) => setImmediate(resolve));
        expect(done()).toBe(true);
      };
      t.console.start(LOGIN);
      t.deviceConnected();
      await settle(() => t.events.hostKeys.length === 1);
      t.console.answerHostKey(true);
      await settle(() => t.events.ready === 1);
      vi.advanceTimersByTime(SSH_INPUT_IDLE_MS - 1);
      t.console.input('x');
      vi.advanceTimersByTime(SSH_INPUT_IDLE_MS - 1);
      expect(t.events.ends).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(t.events.ends).toEqual([['idle', undefined]]);
    });
  });
});
