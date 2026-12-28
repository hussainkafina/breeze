/**
 * The SSH console of a tunnel of type `ssh`: ties the browser's socket
 * (routes/tunnelWs.ts, which owns admission, revocation and teardown) to an SSH
 * client in this process (services/sshConsole.ts) and to the agent, which only
 * carries the encrypted bytes to the device on its network.
 *
 * The agent is asked to connect when the login arrives, not when the session is
 * created: the browser is then attached, so none of the device's first bytes can
 * be lost, and a device does not time out while the operator types a password.
 *
 * Agents may run the data of a tunnel on independent goroutines, so two pieces
 * sent one after the other can reach the device swapped, which ends an SSH
 * connection. So one piece is on its way at a time: the next goes out, with all
 * that was written meanwhile, once the agent has answered for it.
 */
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, withSystemDbAccessContext } from '../db';
import { devices, tunnelSessions } from '../db/schema';
import { createAuditLogAsync } from '../services/auditService';
import { captureException } from '../services/sentry';
import { SshConsole, type SshEndCode } from '../services/sshConsole';
import { getActiveAllowlistPatterns } from '../services/tunnelAllowlist';

/** The agent refuses a larger piece than 1 MiB; an SSH client sends far less. */
const MAX_PIECE_BYTES = 64 * 1024;
const MAX_WAITING_BYTES = 1024 * 1024;
const PIECE_ANSWER_TIMEOUT_MS = 15_000;

const terminalSize = {
  cols: z.number().int().min(1).max(1000),
  rows: z.number().int().min(1).max(1000),
};

const browserMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ssh_login'),
    username: z.string().min(1).max(256),
    password: z.string().max(1024),
    legacyAlgorithms: z.boolean(),
    ...terminalSize,
  }),
  z.object({ type: z.literal('ssh_host_key'), accept: z.boolean() }),
  z.object({ type: z.literal('input'), data: z.string().min(1).max(64 * 1024) }),
  z.object({ type: z.literal('resize'), ...terminalSize }),
]);

export interface TunnelSshContext {
  tunnelId: string;
  userId: string;
  deviceId: string;
  orgId: string;
  ipAddress: string;
  /** False when the agent's socket did not take it. */
  sendToAgent(command: { id: string; type: 'tunnel_open' | 'tunnel_data'; payload: Record<string, unknown> }): boolean;
  sendToBrowser(message: string | Uint8Array<ArrayBuffer>): void;
  /** The console is over and the browser has been told why. */
  onEnd(code: SshEndCode): void;
}

/** Read again at login: the target comes from the row, and its rules may have changed since it was made. */
async function loadTarget(tunnelId: string, deviceId: string) {
  return withSystemDbAccessContext(async () => {
    const [row] = await db
      .select({
        targetHost: tunnelSessions.targetHost,
        targetPort: tunnelSessions.targetPort,
        orgId: tunnelSessions.orgId,
        siteId: devices.siteId,
      })
      .from(tunnelSessions)
      .innerJoin(devices, eq(tunnelSessions.deviceId, devices.id))
      .where(and(eq(tunnelSessions.id, tunnelId), eq(tunnelSessions.deviceId, deviceId), eq(tunnelSessions.type, 'ssh')))
      .limit(1);
    if (!row) return null;
    return { ...row, allowlistRules: await getActiveAllowlistPatterns(row.orgId, row.siteId ?? null) };
  });
}

export class TunnelSsh {
  private readonly console: SshConsole;
  private username: string | null = null;
  private disposed = false;
  private dataSequence = 0;
  private waiting: Buffer[] = [];
  private waitingBytes = 0;
  private pieceOnItsWay: string | null = null;
  private pieceTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly context: TunnelSshContext) {
    this.console = new SshConsole({
      sendToDevice: (data) => {
        this.waiting.push(data);
        this.waitingBytes += data.length;
        // Not from inside the SSH client's own write, which a failure would end.
        queueMicrotask(() => this.sendNextPiece());
      },
      onHostKey: (key) => this.sendJson({ type: 'ssh_host_key', keyType: key.type, fingerprint: key.fingerprint }),
      onReady: () => {
        this.audit('success');
        this.sendJson({ type: 'ssh_ready' });
      },
      onOutput: (data) => context.sendToBrowser(new Uint8Array(data)),
      onEnd: (code, detail) => {
        if (code === 'auth_failed') this.audit('failure');
        clearTimeout(this.pieceTimer);
        this.sendJson({ type: 'ssh_end', code, ...(detail ? { detail: detail.slice(0, 500) } : {}) });
        this.context.onEnd(code);
      },
    });
  }

  /** Bytes of the device, from the agent. */
  receive(data: Uint8Array): void {
    this.console.receive(data);
  }

  /** The agent's answer for one piece of data. */
  pieceAnswered(commandId: string, error?: string): void {
    if (commandId !== this.pieceOnItsWay) return;
    clearTimeout(this.pieceTimer);
    this.pieceOnItsWay = null;
    if (error !== undefined) this.fail(error);
    else this.sendNextPiece();
  }

  private sendNextPiece(): void {
    if (this.disposed || this.waitingBytes === 0) return;
    if (this.waitingBytes > MAX_WAITING_BYTES) {
      this.fail('The agent does not keep up');
      return;
    }
    if (this.pieceOnItsWay) return;
    const all = Buffer.concat(this.waiting);
    const piece = all.subarray(0, MAX_PIECE_BYTES);
    const rest = all.subarray(MAX_PIECE_BYTES);
    this.waiting = rest.length > 0 ? [rest] : [];
    this.waitingBytes = rest.length;
    const id = `tun-data-${this.context.tunnelId}-${++this.dataSequence}`;
    this.pieceOnItsWay = id;
    this.pieceTimer = setTimeout(() => this.fail('The agent did not answer'), PIECE_ANSWER_TIMEOUT_MS);
    const sent = this.context.sendToAgent({
      id,
      type: 'tunnel_data',
      payload: { tunnelId: this.context.tunnelId, data: piece.toString('base64') },
    });
    if (!sent) this.fail('Agent disconnected');
  }

  /** The agent could not connect, or the connection is gone. */
  fail(detail?: string): void {
    this.console.fail(detail);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.pieceTimer);
    this.waiting = [];
    this.waitingBytes = 0;
    this.console.dispose();
  }

  /** A text message of the browser. What is not one of ours is ignored, and never logged: it can hold a password. */
  async handleBrowserMessage(message: unknown): Promise<void> {
    const parsed = browserMessageSchema.safeParse(message);
    if (!parsed.success) return;
    const body = parsed.data;
    switch (body.type) {
      case 'input': this.console.input(body.data); return;
      case 'resize': this.console.resize(body.cols, body.rows); return;
      case 'ssh_host_key': this.console.answerHostKey(body.accept); return;
      case 'ssh_login': break;
    }
    if (this.username !== null) return;
    this.username = body.username;

    let target: Awaited<ReturnType<typeof loadTarget>>;
    try {
      target = await loadTarget(this.context.tunnelId, this.context.deviceId);
    } catch (error) {
      captureException(error);
      target = null;
    }
    if (this.disposed) return;
    if (!target) {
      this.fail('The session could not be read');
      return;
    }
    this.console.start(body);
    const sent = this.context.sendToAgent({
      id: `tun-open-${this.context.tunnelId}`,
      type: 'tunnel_open',
      payload: {
        tunnelId: this.context.tunnelId,
        targetHost: target.targetHost,
        targetPort: target.targetPort,
        tunnelType: 'ssh',
        allowlistRules: target.allowlistRules,
      },
    });
    if (!sent) this.fail('Agent disconnected');
  }

  private sendJson(message: Record<string, unknown>): void {
    this.context.sendToBrowser(JSON.stringify(message));
  }

  private audit(result: 'success' | 'failure'): void {
    const { tunnelId, userId, orgId, deviceId, ipAddress } = this.context;
    void createAuditLogAsync({
      orgId,
      actorType: 'user',
      actorId: userId,
      action: 'tunnel.ssh.login',
      resourceType: 'tunnel_session',
      resourceId: tunnelId,
      details: { deviceId, username: this.username },
      ipAddress,
      result,
    });
  }
}
