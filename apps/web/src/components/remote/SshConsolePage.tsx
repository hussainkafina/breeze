// An SSH console on a discovered network device. The SSH client runs in the API
// (apps/api/src/services/sshConsole.ts); this page sends the login once over the
// tunnel's socket, never keeps the password, and draws the shell with xterm.

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, ShieldAlert, Terminal as TerminalIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import '@/lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';
import { ActionError, runAction } from '@/lib/runAction';
import { checkHostKey, rememberHostKey, type SshHostKey } from '@/lib/sshHostKeys';
import { fetchWithAuth } from '@/stores/auth';
import { useNetworkAsset } from '../devices/networkDevice/useNetworkAsset';

const FIELD =
  'mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring';
const PRIMARY =
  'inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50';
const SECONDARY = 'inline-flex h-10 items-center justify-center rounded-md border px-4 text-sm font-medium hover:bg-muted';

// The server refuses a longer input message; a long paste goes in pieces.
const INPUT_CHUNK = 16 * 1024;

/** The end codes of services/sshConsole.ts that have words of their own. */
const END_CODES = [
  'closed', 'auth_failed', 'host_key_refused', 'no_common_algorithm', 'no_answer', 'login_timeout', 'idle', 'connection_failed',
] as const;
type EndCode = (typeof END_CODES)[number] | 'agent_offline' | 'access_ended' | 'connection_lost';

type Phase =
  | { name: 'form' }
  | { name: 'connecting' }
  | { name: 'host_key'; key: SshHostKey; changed: boolean }
  | { name: 'ready' }
  | { name: 'ended' };

type Failure = { code: EndCode; detail?: string } | { message: string };

function endCodeOf(value: unknown): EndCode {
  return END_CODES.find((code) => code === value) ?? 'connection_failed';
}

function endCodeOfClose(closeCode: number): EndCode {
  if (closeCode === 4002) return 'agent_offline';
  if (closeCode === 4003) return 'access_ended';
  return 'connection_lost';
}

async function createTerminal(container: HTMLElement): Promise<{ terminal: Terminal; fit: FitAddon }> {
  const [{ Terminal }, { FitAddon }, { default: css }] = await Promise.all([
    import('@xterm/xterm'),
    import('@xterm/addon-fit'),
    import('@xterm/xterm/css/xterm.css?inline'),
  ]);
  // The same element as RemoteTerminal's, for the same reason: a stylesheet of its own can go stale.
  if (css && !document.getElementById('xterm-css')) {
    const style = document.createElement('style');
    style.id = 'xterm-css';
    style.textContent = css;
    document.head.appendChild(style);
  }
  const terminal = new Terminal({
    cursorBlink: true,
    fontFamily: 'JetBrains Mono, Menlo, Monaco, Consolas, monospace',
    fontSize: 14,
    theme: { background: '#1a1b26', foreground: '#f8f8f2', cursor: '#f8f8f2', selectionBackground: '#33467c' },
    scrollback: 10000,
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open(container);
  fit.fit();
  return { terminal, fit };
}

function ReadFailed({ message, onRetry, testId }: { message: string; onRetry: () => unknown; testId?: string }) {
  const { t } = useTranslation('common');
  return (
    <div role="alert" className="text-sm text-destructive" data-testid={testId}>
      {message}{' '}
      <button type="button" className="underline" onClick={() => void onRetry()}>{t('actions.retry')}</button>
    </div>
  );
}

export default function SshConsolePage({ assetId, initialPort }: { assetId: string; initialPort: number }) {
  const { t } = useTranslation('remote');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { asset, extras, loading, error: assetError, fetchAsset, devices, devicesError, fetchDevices } =
    useNetworkAsset(assetId);

  const online = useMemo(() => devices.filter((d) => d.online), [devices]);
  const [pickedBridge, setPickedBridge] = useState('');
  const bridgeId = online.some((d) => d.id === pickedBridge)
    ? pickedBridge
    : online.find((d) => d.id === extras.suggestedBridgeDeviceId)?.id ?? online[0]?.id ?? '';
  const [portText, setPortText] = useState(String(Number.isInteger(initialPort) ? initialPort : 22));
  const port = Number(portText);
  const portValid = Number.isInteger(port) && port >= 1 && port <= 65535;
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [legacyAlgorithms, setLegacyAlgorithms] = useState(false);

  const [phase, setPhase] = useState<Phase>({ name: 'form' });
  const [failure, setFailure] = useState<Failure | null>(null);
  const [terminalState, setTerminalState] = useState<'loading' | 'ready' | 'failed'>('loading');

  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  // Each login owns a number; what an earlier one still reports is dropped.
  const attemptRef = useRef(0);

  const send = useCallback((message: Record<string, unknown>) => {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let disposed = false;
    let cleanup = () => {};
    createTerminal(container).then(({ terminal, fit }) => {
      if (disposed) {
        terminal.dispose();
        return;
      }
      terminalRef.current = terminal;
      terminal.onData((data) => {
        for (let at = 0; at < data.length; at += INPUT_CHUNK) {
          send({ type: 'input', data: data.slice(at, at + INPUT_CHUNK) });
        }
      });
      terminal.onResize(({ cols, rows }) => send({ type: 'resize', cols, rows }));
      const observer = new ResizeObserver(() => fit.fit());
      observer.observe(container);
      cleanup = () => {
        observer.disconnect();
        terminal.dispose();
        terminalRef.current = null;
      };
      setTerminalState('ready');
    }).catch((err: unknown) => {
      console.error('Failed to initialize the SSH terminal:', err);
      if (!disposed) setTerminalState('failed');
    });
    return () => {
      disposed = true;
      cleanup();
    };
  }, [send]);

  const closeSocket = useCallback(() => {
    attemptRef.current += 1;
    socketRef.current?.close(1000);
    socketRef.current = null;
  }, []);
  useEffect(() => closeSocket, [closeSocket]);

  const connect = async (event: FormEvent) => {
    event.preventDefault();
    const terminal = terminalRef.current;
    if (!terminal || !bridgeId || !portValid || !username) return;
    closeSocket();
    const attempt = attemptRef.current;
    const isStale = () => attemptRef.current !== attempt;
    const login = { username, password };
    setPassword('');
    setFailure(null);
    setPhase({ name: 'connecting' });
    terminal.reset();

    let reachedShell = false;
    const end = (reason: Failure) => {
      if (isStale()) return;
      closeSocket();
      setFailure(reason);
      // What the shell printed last stays readable.
      setPhase(reachedShell ? { name: 'ended' } : { name: 'form' });
    };

    try {
      const friendly = (code: string | undefined) => {
        if (code === 'PROXY_TARGET_DISABLED') return stableT('devices:networkDeviceDetailPage.proxyErrors.disabled');
        if (code === 'MFA_REQUIRED') return stableT('devices:networkDeviceDetailPage.proxyErrors.mfaRequired');
        return undefined;
      };
      const { tunnel } = await runAction<{ tunnel: { id: string } }>({
        request: () =>
          fetchWithAuth('/tunnels/ssh-connect', {
            method: 'POST',
            body: JSON.stringify({ deviceId: bridgeId, discoveredAssetId: assetId, port }),
          }),
        errorFallback: stableT('sshConsolePage.errors.start'),
        friendly,
      });
      if (isStale()) return;
      const { ticket: { ticket } } = await runAction<{ ticket: { ticket: string } }>({
        request: () => fetchWithAuth(`/tunnels/${tunnel.id}/ws-ticket`, { method: 'POST' }),
        errorFallback: stableT('sshConsolePage.errors.start'),
        friendly,
      });
      if (isStale()) return;

      const apiOrigin = (import.meta.env.PUBLIC_API_URL || window.location.origin).replace(/^http/, 'ws');
      const socket = new WebSocket(
        `${apiOrigin}/api/v1/tunnel-ws/${tunnel.id}/ws?ticket=${encodeURIComponent(ticket)}`,
      );
      socket.binaryType = 'arraybuffer';
      socketRef.current = socket;
      socket.onmessage = ({ data }) => {
        if (isStale()) return;
        if (typeof data !== 'string') {
          terminal.write(new Uint8Array(data as ArrayBuffer));
          return;
        }
        const message = JSON.parse(data) as Record<string, unknown>;
        switch (message.type) {
          case 'ping':
            send({ type: 'pong' });
            return;
          case 'connected':
            send({ type: 'ssh_login', ...login, legacyAlgorithms, cols: terminal.cols, rows: terminal.rows });
            login.password = '';
            return;
          case 'ssh_host_key': {
            const key = { keyType: String(message.keyType), fingerprint: String(message.fingerprint) };
            const verdict = checkHostKey(assetId, port, key);
            if (verdict === 'known') send({ type: 'ssh_host_key', accept: true });
            else setPhase({ name: 'host_key', key, changed: verdict === 'changed' });
            return;
          }
          case 'ssh_ready':
            reachedShell = true;
            setPhase({ name: 'ready' });
            terminal.focus();
            return;
          case 'ssh_end':
            end({
              code: endCodeOf(message.code),
              detail: typeof message.detail === 'string' ? message.detail : undefined,
            });
            return;
          default:
        }
      };
      socket.onclose = ({ code }) => end({ code: endCodeOfClose(code) });
    } catch (err) {
      end({ message: err instanceof ActionError ? err.message : stableT('sshConsolePage.errors.start') });
    }
  };

  const answerHostKey = (accept: boolean) => {
    if (phase.name !== 'host_key') return;
    if (!accept) {
      closeSocket();
      setPhase({ name: 'form' });
      return;
    }
    rememberHostKey(assetId, port, phase.key);
    send({ type: 'ssh_host_key', accept: true });
    setPhase({ name: 'connecting' });
  };

  const disconnect = () => {
    closeSocket();
    setFailure({ code: 'closed' });
    setPhase({ name: 'ended' });
  };

  const name = asset ? asset.label || asset.hostname || asset.ip : '';
  const failureText = failure && ('message' in failure ? failure.message : t(/* i18n-dynamic */ `sshConsolePage.end.${failure.code}`));
  const failureDetail = failure && 'detail' in failure ? failure.detail : undefined;
  const inShell = phase.name === 'ready' || phase.name === 'ended';

  return (
    <div className="flex h-full flex-col">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b bg-card px-4">
        <a
          href={`/devices/network/${encodeURIComponent(assetId)}`}
          aria-label={t('common:actions.back')}
          className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <ArrowLeft aria-hidden="true" className="h-4 w-4" />
        </a>
        <TerminalIcon aria-hidden="true" className="h-4 w-4 text-muted-foreground" />
        <h1 className="min-w-0 truncate text-sm font-semibold">
          {t('sshConsolePage.title')}
          {asset && <span className="font-normal text-muted-foreground"> · {name}{name !== asset.ip && ` (${asset.ip})`}</span>}
        </h1>
        <div className="ml-auto flex items-center gap-3">
          {phase.name === 'ended' && (
            <>
              <p role="status" className="text-sm text-muted-foreground" data-testid="ssh-ended">{failureText}</p>
              <button type="button" data-testid="ssh-connect-again" className={PRIMARY} onClick={() => { setFailure(null); setPhase({ name: 'form' }); }}>
                {t('sshConsolePage.connectAgain')}
              </button>
            </>
          )}
          {phase.name === 'ready' && (
            <button type="button" data-testid="ssh-disconnect" className={SECONDARY} onClick={disconnect}>
              {t('sshConsolePage.disconnect')}
            </button>
          )}
        </div>
      </header>

      <div className="relative min-h-0 flex-1 bg-[#1a1b26] p-2">
        {/* Laid out also behind the form: the login tells the device how large it is. */}
        <div ref={containerRef} className="h-full w-full overflow-hidden" data-testid="ssh-terminal" />
        {!inShell && (
          <div className="absolute inset-0 flex items-start justify-center overflow-auto bg-background p-4 sm:p-8">
            <div className="w-full max-w-md rounded-lg border bg-card p-6 shadow-xs">
              {assetError ? (
                <ReadFailed message={assetError} onRetry={() => fetchAsset()} testId="ssh-asset-error" />
              ) : terminalState === 'failed' ? (
                <ReadFailed message={t('sshConsolePage.errors.terminal')} onRetry={() => window.location.reload()} />
              ) : phase.name === 'host_key' ? (
                <section aria-labelledby="ssh-host-key-title" data-testid="ssh-host-key">
                  <h2 id="ssh-host-key-title" className="flex items-center gap-2 text-lg font-semibold">
                    {phase.changed && <ShieldAlert aria-hidden="true" className="h-5 w-5 text-destructive" />}
                    {phase.changed ? t('sshConsolePage.hostKey.changedTitle') : t('sshConsolePage.hostKey.newTitle')}
                  </h2>
                  <p role={phase.changed ? 'alert' : undefined} className={`mt-2 text-sm ${phase.changed ? 'text-destructive' : 'text-muted-foreground'}`}>
                    {phase.changed ? t('sshConsolePage.hostKey.changedBody') : t('sshConsolePage.hostKey.newBody')}
                  </p>
                  <p className="mt-3 break-all rounded-md bg-muted px-3 py-2 font-mono text-xs" data-testid="ssh-fingerprint">
                    {phase.key.keyType} {phase.key.fingerprint}
                  </p>
                  <div className="mt-4 flex justify-end gap-2">
                    <button type="button" autoFocus data-testid="ssh-host-key-refuse" className={SECONDARY} onClick={() => answerHostKey(false)}>
                      {t('common:actions.cancel')}
                    </button>
                    <button type="button" data-testid="ssh-host-key-accept" className={PRIMARY} onClick={() => answerHostKey(true)}>
                      {t('sshConsolePage.hostKey.accept')}
                    </button>
                  </div>
                </section>
              ) : (
                <form onSubmit={(event) => void connect(event)} className="space-y-4" autoComplete="off">
                  {failureText && (
                    <div role="alert" data-testid="ssh-error" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                      <p>{failureText}</p>
                      {failureDetail && <p className="mt-1 break-words text-xs">{failureDetail}</p>}
                    </div>
                  )}
                  <div className="grid grid-cols-3 gap-3">
                    <label className="col-span-2 block text-sm font-medium">
                      {t('sshConsolePage.username')}
                      <input
                        data-testid="ssh-username" required maxLength={256} autoComplete="off" autoCapitalize="none" spellCheck={false}
                        value={username} onChange={(e) => setUsername(e.target.value)} className={FIELD}
                      />
                    </label>
                    <label className="block text-sm font-medium">
                      {t('sshConsolePage.port')}
                      <input
                        data-testid="ssh-port" type="number" required min={1} max={65535}
                        value={portText} onChange={(e) => setPortText(e.target.value)} className={FIELD}
                      />
                    </label>
                  </div>
                  <label className="block text-sm font-medium">
                    {t('sshConsolePage.password')}
                    <input
                      data-testid="ssh-password" type="password" maxLength={1024} autoComplete="new-password"
                      aria-describedby="ssh-password-hint"
                      value={password} onChange={(e) => setPassword(e.target.value)} className={FIELD}
                    />
                  </label>
                  <p id="ssh-password-hint" className="text-xs text-muted-foreground">{t('sshConsolePage.passwordHint')}</p>
                  {devicesError ? (
                    <ReadFailed message={t('devices:networkDeviceDetailPage.proxyErrors.agentListFailed')} onRetry={fetchDevices} />
                  ) : !loading && online.length === 0 ? (
                    <p className="text-sm text-warning-ink" data-testid="ssh-no-agent">
                      {t('devices:networkDeviceDetailPage.proxyErrors.noOnlineAgent', { ip: asset?.ip ?? '' })}
                    </p>
                  ) : (
                    <label className="block text-sm font-medium">
                      {t('discovery:proxyConnect.throughAgent')}
                      <select data-testid="ssh-bridge" value={bridgeId} onChange={(e) => setPickedBridge(e.target.value)} className={FIELD}>
                        {online.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                      </select>
                    </label>
                  )}
                  <div>
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox" data-testid="ssh-legacy" aria-describedby="ssh-legacy-hint"
                        checked={legacyAlgorithms} onChange={(e) => setLegacyAlgorithms(e.target.checked)}
                      />
                      {t('sshConsolePage.legacy')}
                    </label>
                    <p id="ssh-legacy-hint" className="ml-6 text-xs text-muted-foreground">{t('sshConsolePage.legacyHint')}</p>
                  </div>
                  <button
                    type="submit" data-testid="ssh-connect" className={`${PRIMARY} w-full`}
                    disabled={phase.name === 'connecting' || loading || terminalState !== 'ready' || !bridgeId || !portValid || !username}
                  >
                    {phase.name === 'connecting' ? t('sshConsolePage.connecting') : t('discovery:proxyConnect.connect')}
                  </button>
                </form>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
