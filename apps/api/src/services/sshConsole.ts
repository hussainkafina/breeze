/**
 * An interactive SSH shell on a device that runs no agent (a switch, a router),
 * spoken over a byte stream that the caller carries: the bytes for the device go
 * out through `sendToDevice`, the bytes from it come in through `receive`.
 *
 * The SSH client runs here, in the API, because a browser cannot open the
 * encrypted connection itself. So the password passes through this process: it
 * is held only until the login is over, and is never stored or logged.
 */
import { createHash } from 'node:crypto';
import { Duplex } from 'node:stream';
import { Client, utils, type ClientChannel, type ConnectConfig } from 'ssh2';

/** The first bytes of the device must come within this time of the connection being asked for. */
export const SSH_FIRST_BYTE_TIMEOUT_MS = 20_000;
/** From the first byte to a usable shell, including the time to answer a new host key. */
export const SSH_LOGIN_TIMEOUT_MS = 120_000;
/** Below the agent's 5-minute idle reap of a quiet connection. */
export const SSH_KEEPALIVE_MS = 60_000;
/** A shell nobody types in is closed: it is a signed-in console on a network device. */
export const SSH_INPUT_IDLE_MS = 30 * 60_000;

export type SshEndCode =
  | 'closed'
  | 'auth_failed'
  | 'host_key_refused'
  | 'no_common_algorithm'
  | 'no_answer'
  | 'login_timeout'
  | 'idle'
  | 'connection_failed';

export interface SshHostKey {
  type: string;
  /** As OpenSSH prints it: `SHA256:` and unpadded base64. */
  fingerprint: string;
}

export interface SshLogin {
  username: string;
  password: string;
  cols: number;
  rows: number;
  /** Also offer the old algorithms that aged network equipment is limited to. */
  legacyAlgorithms: boolean;
}

export interface SshConsoleHandlers {
  sendToDevice(data: Buffer): void;
  /** The device proved this key; the login waits for {@link SshConsole.answerHostKey}. */
  onHostKey(key: SshHostKey): void;
  onReady(): void;
  onOutput(data: Buffer): void;
  /** Called once, whatever ends the console, except {@link SshConsole.dispose}. */
  onEnd(code: SshEndCode, detail?: string): void;
}

/** What ssh2 can speak but does not offer unless asked, limited to what old equipment needs. */
const LEGACY_ALGORITHMS = {
  kex: { append: [/^diffie-hellman-group(1|14|-exchange)-sha1$/], prepend: [], remove: [] },
  serverHostKey: { append: [/^ssh-(rsa|dss)$/], prepend: [], remove: [] },
  cipher: { append: [/^(aes(128|192|256)|3des)-cbc$/], prepend: [], remove: [] },
  hmac: { append: [/^hmac-(sha1|md5)$/], prepend: [], remove: [] },
} as unknown as ConnectConfig['algorithms'];

export function describeHostKey(blob: Buffer): SshHostKey {
  const parsed = utils.parseKey(blob);
  return {
    type: parsed instanceof Error ? 'unknown' : parsed.type,
    fingerprint: `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`,
  };
}

function endCodeOf(error: Error & { level?: string }): SshEndCode {
  if (error.level === 'client-authentication') return 'auth_failed';
  if (error.level === 'client-timeout') return 'login_timeout';
  if (/no matching .*(algorithm|cipher|MAC|format)/i.test(error.message)) return 'no_common_algorithm';
  return 'connection_failed';
}

export class SshConsole {
  private readonly client = new Client();
  private readonly socket: Duplex;
  private login: SshLogin | null = null;
  private early: Buffer[] = [];
  private started = false;
  private ended = false;
  private shell: ClientChannel | null = null;
  private size: { cols: number; rows: number } | null = null;
  private hostKeyAnswer: ((accept: boolean) => void) | null = null;
  private hostKeyRefused = false;
  private firstByteTimer: ReturnType<typeof setTimeout> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly handlers: SshConsoleHandlers) {
    this.socket = new Duplex({
      read() {},
      write: (chunk: Buffer, _encoding, done) => {
        if (!this.ended) this.handlers.sendToDevice(chunk);
        done();
      },
    });
    this.client.on('ready', () => this.openShell());
    this.client.on('error', (error) => this.end(this.hostKeyRefused ? 'host_key_refused' : endCodeOf(error), error.message));
    this.client.on('close', () => this.end('closed'));
    // Many switches ask for the password this way instead of taking it directly.
    this.client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
      const login = this.login;
      finish(prompts.map((prompt) => (prompt.echo ? login?.username : login?.password) ?? ''));
    });
  }

  /** The connection to the device was asked for; its first bytes start the login. */
  start(login: SshLogin): void {
    if (this.login || this.ended) return;
    this.login = login;
    this.size = { cols: login.cols, rows: login.rows };
    if (this.early.length > 0) this.connect();
    else this.firstByteTimer = setTimeout(() => this.end('no_answer'), SSH_FIRST_BYTE_TIMEOUT_MS);
  }

  receive(data: Uint8Array): void {
    if (this.ended) return;
    const chunk = Buffer.from(data);
    if (this.started) {
      this.socket.push(chunk);
      return;
    }
    // An SSH server speaks first, so waiting for it costs nothing, and nothing
    // is sent before the agent has the connection open.
    this.early.push(chunk);
    if (this.login) this.connect();
  }

  answerHostKey(accept: boolean): void {
    const answer = this.hostKeyAnswer;
    this.hostKeyAnswer = null;
    if (!accept && answer) this.hostKeyRefused = true;
    answer?.(accept);
  }

  input(data: string): void {
    if (!this.shell || this.ended) return;
    this.restartIdleTimer();
    this.shell.write(data);
  }

  resize(cols: number, rows: number): void {
    this.size = { cols, rows };
    this.shell?.setWindow(rows, cols, 0, 0);
  }

  /** The connection to the device is gone, or never came to be. */
  fail(detail?: string): void {
    this.end(this.shell ? 'closed' : 'connection_failed', detail);
  }

  /** End without telling anyone: the browser has left. */
  dispose(): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.firstByteTimer);
    clearTimeout(this.idleTimer);
    this.login = null;
    this.early = [];
    this.hostKeyAnswer = null;
    this.shell = null;
    this.client.removeAllListeners();
    // A late protocol error of a client that is being torn down has no reader.
    this.client.on('error', () => {});
    this.client.destroy();
    this.socket.destroy();
  }

  private connect(): void {
    if (this.started || !this.login) return;
    this.started = true;
    clearTimeout(this.firstByteTimer);
    const { username, password, legacyAlgorithms } = this.login;
    try {
      this.client.connect({
        sock: this.socket,
        username,
        password,
        tryKeyboard: true,
        readyTimeout: SSH_LOGIN_TIMEOUT_MS,
        keepaliveInterval: SSH_KEEPALIVE_MS,
        // Some equipment never answers a keepalive. It is sent only to keep the
        // connection from looking idle; the tunnel itself tells when it is gone.
        keepaliveCountMax: Number.MAX_SAFE_INTEGER,
        ...(legacyAlgorithms ? { algorithms: LEGACY_ALGORITHMS } : {}),
        hostVerifier: (key: Buffer, verify: (accept: boolean) => void) => {
          this.hostKeyAnswer = verify;
          this.handlers.onHostKey(describeHostKey(key));
        },
      });
    } catch (error) {
      this.end('connection_failed', error instanceof Error ? error.message : undefined);
      return;
    }
    for (const chunk of this.early) this.socket.push(chunk);
    this.early = [];
  }

  private openShell(): void {
    this.login = null;
    const { cols, rows } = this.size!;
    this.client.shell({ term: 'xterm-256color', cols, rows, width: 0, height: 0 }, (error, shell) => {
      if (this.ended) return;
      if (error) {
        this.end('connection_failed', error.message);
        return;
      }
      this.shell = shell;
      shell.on('data', (data: Buffer) => this.handlers.onOutput(data));
      shell.stderr.on('data', (data: Buffer) => this.handlers.onOutput(data));
      shell.on('close', () => this.end('closed'));
      if (this.size!.cols !== cols || this.size!.rows !== rows) this.resize(this.size!.cols, this.size!.rows);
      this.restartIdleTimer();
      this.handlers.onReady();
    });
  }

  private restartIdleTimer(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.end('idle'), SSH_INPUT_IDLE_MS);
  }

  private end(code: SshEndCode, detail?: string): void {
    if (this.ended) return;
    this.dispose();
    this.handlers.onEnd(code, detail);
  }
}
