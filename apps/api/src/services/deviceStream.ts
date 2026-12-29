/**
 * A TCP connection to a device on a customer's network, as a Node stream: the
 * bridging agent dials the device and only carries bytes (`tunnel_open`,
 * `tunnel_data`, `tunnel_close`). It has no `tunnel_sessions` row of its own;
 * the caller owns admission and ends it.
 *
 * Agents may run the data of a tunnel on independent goroutines, so one piece
 * is on its way at a time, as for the SSH console (routes/tunnelSsh.ts).
 */
import { randomUUID } from 'node:crypto';
import { Duplex } from 'node:stream';

/** Connections a 0.133.0 agent carries at once, SSH consoles included (defaultMaxSessions). */
export const AGENT_STREAM_LIMIT = 5;
const MAX_PIECE_BYTES = 64 * 1024;
const ANSWER_TIMEOUT_MS = 15_000;
/** The agent cannot be told to pause: a reader this far behind is cut off. */
const MAX_UNREAD_BYTES = 32 * 1024 * 1024;
/** The agent's close notice may overtake the last data. */
const CLOSE_GRACE_MS = 500;
/**
 * Pieces per stream. Their own allowance: the agent's general one (300 at once,
 * 60 a second) drops parts of any large file, which breaks the TLS connection.
 */
const PIECES_AT_ONCE = 6_000;
const PIECES_PER_SECOND = 3_000;
/** Pieces of a stream that has ended may still be on their way for this long. */
const ENDED_MS = 60_000;

export interface DeviceStreamTarget {
  agentId: string;
  targetHost: string;
  targetPort: number;
  allowlistRules: string[];
  sendToAgent(agentId: string, command: { id: string; type: string; payload: Record<string, unknown> }): boolean;
}

const deviceStreams = new Map<string, DeviceStream>();
/** Stream id to its agent, for ENDED_MS after the end. */
const endedStreams = new Map<string, string>();

export class DeviceStream extends Duplex {
  readonly id = randomUUID();
  private sequence = 0;
  private pieces = { left: PIECES_AT_ONCE, at: Date.now() };
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  private waiting: { commandId: string; settle: (error?: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;

  /** `kept`: one of the connections services/deviceHttp.ts keeps open, not a live one. */
  constructor(private readonly target: DeviceStreamTarget, readonly kept = false) {
    super({ allowHalfOpen: false });
    deviceStreams.set(this.id, this);
  }

  get agentId(): string { return this.target.agentId; }

  override _construct(callback: (error?: Error | null) => void): void {
    // `target` is assigned only once the base constructor has returned.
    queueMicrotask(() => {
      const { targetHost, targetPort, allowlistRules } = this.target;
      this.command(`tun-open-${this.id}`, 'tunnel_open', { targetHost, targetPort, tunnelType: 'proxy', allowlistRules }, callback);
    });
  }

  override _read(): void { /* the agent pushes */ }

  override _writev(chunks: Array<{ chunk: Buffer }>, callback: (error?: Error | null) => void): void {
    const all = Buffer.concat(chunks.map(({ chunk }) => chunk));
    const sendFrom = (offset: number) => {
      if (offset >= all.length) { callback(); return; }
      const data = all.subarray(offset, offset + MAX_PIECE_BYTES).toString('base64');
      this.command(`tun-data-${this.id}-${++this.sequence}`, 'tunnel_data', { data }, (error) => {
        if (error) callback(error);
        else sendFrom(offset + MAX_PIECE_BYTES);
      });
    };
    sendFrom(0);
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    deviceStreams.delete(this.id);
    endedStreams.set(this.id, this.agentId);
    setTimeout(() => endedStreams.delete(this.id), ENDED_MS).unref();
    clearTimeout(this.closeTimer);
    const { waiting } = this;
    this.waiting = null;
    clearTimeout(waiting?.timer);
    this.target.sendToAgent(this.agentId, {
      id: `tun-close-${this.id}`, type: 'tunnel_close', payload: { tunnelId: this.id },
    });
    callback(error);
  }

  receive(data: Uint8Array): void {
    if (this.destroyed || this.readableEnded) return;
    const now = Date.now();
    const left = Math.min(PIECES_AT_ONCE, this.pieces.left + (now - this.pieces.at) * PIECES_PER_SECOND / 1000);
    this.pieces = { left: left - 1, at: now };
    // Never leave a piece out: what follows would be garbage.
    if (left < 1) { this.destroy(new Error('the agent sends too many pieces')); return; }
    this.push(Buffer.from(data));
    if (this.readableLength > MAX_UNREAD_BYTES) this.destroy(new Error('the browser does not keep up'));
  }

  answered(commandId: string, error?: string): void {
    if (this.waiting?.commandId !== commandId) return;
    this.waiting.settle(error === undefined ? undefined : new Error(error));
  }

  closedByDevice(): void {
    this.emit('closing');
    this.closeTimer = setTimeout(() => this.push(null), CLOSE_GRACE_MS);
  }

  private command(commandId: string, type: string, payload: Record<string, unknown>, done: (error?: Error) => void): void {
    const settle = (error?: Error) => {
      clearTimeout(this.waiting?.timer);
      this.waiting = null;
      done(error);
    };
    this.waiting = {
      commandId, settle, timer: setTimeout(() => settle(new Error('the agent did not answer')), ANSWER_TIMEOUT_MS),
    };
    const sent = this.target.sendToAgent(this.agentId, { id: commandId, type, payload: { tunnelId: this.id, ...payload } });
    if (!sent) settle(new Error('the agent is not connected'));
  }
}

export function countDeviceStreams(agentId: string, kept: boolean): number {
  return [...deviceStreams.values()].filter((stream) => stream.agentId === agentId && stream.kept === kept).length;
}

/** Whether a frame from an agent belongs to a stream this server opened on that agent, or did until just now. */
export function isDeviceStreamFrame(frame: unknown, agentId: string): boolean {
  if (!(frame instanceof ArrayBuffer) && !Buffer.isBuffer(frame)) return false;
  const bytes = Buffer.isBuffer(frame) ? frame : Buffer.from(frame);
  if (bytes.length <= 37 || bytes[0] !== 0x03) return false;
  const id = bytes.toString('latin1', 1, 37);
  return (deviceStreams.get(id)?.agentId ?? endedStreams.get(id)) === agentId;
}

/** Bytes from an agent; false when they belong to no stream of that agent. */
export function receiveDeviceStreamData(id: string, agentId: string, data: Uint8Array): boolean {
  const stream = deviceStreams.get(id);
  if (stream?.agentId !== agentId) return endedStreams.get(id) === agentId;
  stream.receive(data);
  return true;
}

/** An agent's `tun-…` result; false when it belongs to no stream of that agent. */
export function settleDeviceStreamCommand(commandId: string, agentId: string, error?: string): boolean {
  const match = /^tun-(open|data|closed)-([0-9a-f-]{36})(?:-\d+)?$/.exec(commandId);
  const stream = match && deviceStreams.get(match[2]!);
  if (!stream || stream.agentId !== agentId) return false;
  if (match[1] === 'closed') stream.closedByDevice();
  else stream.answered(commandId, error);
  return true;
}
