import '@/lib/i18n';

import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '@/stores/auth';
import SshConsolePage from './SshConsolePage';

const xterm = vi.hoisted(() => ({
  written: [] as string[],
  type: (_data: string) => {},
}));
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 100;
    rows = 30;
    loadAddon() {}
    open() {}
    reset() { xterm.written.length = 0; }
    focus() {}
    dispose() {}
    write(data: Uint8Array) { xterm.written.push(new TextDecoder().decode(data)); }
    onData(callback: (data: string) => void) { xterm.type = callback; }
    onResize() {}
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }));
vi.mock('@xterm/xterm/css/xterm.css?inline', () => ({ default: '' }));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../devices/networkDevice/useNetworkAsset', () => ({
  useNetworkAsset: () => ({
    asset: { id: 'asset-1', label: 'Core switch', hostname: '', ip: '10.0.0.5' },
    extras: { suggestedBridgeDeviceId: 'dev-2' },
    loading: false,
    devices: [
      { id: 'dev-1', name: 'One', online: true },
      { id: 'dev-2', name: 'Two', online: true },
      { id: 'dev-3', name: 'Three', online: false },
    ],
    devicesError: false,
    devicesLoaded: true,
    fetchAsset: vi.fn(),
    fetchDevices: vi.fn(),
  }),
}));

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 1;
  binaryType = '';
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  sent: Array<Record<string, unknown>> = [];
  constructor(readonly url: string) { FakeSocket.all.push(this); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  say(message: object) { act(() => this.onmessage?.({ data: JSON.stringify(message) })); }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const HOST_KEY = { type: 'ssh_host_key', keyType: 'ssh-ed25519', fingerprint: 'SHA256:aaa' };

/** Fills in the form, presses Connect, and answers as the server does until the login is sent. */
async function signIn() {
  await userEvent.type(screen.getByTestId('ssh-username'), 'admin');
  await userEvent.type(screen.getByTestId('ssh-password'), 's3cret');
  await waitFor(() => expect(screen.getByTestId('ssh-connect')).toBeEnabled());
  const before = FakeSocket.all.length;
  await userEvent.click(screen.getByTestId('ssh-connect'));
  await waitFor(() => expect(FakeSocket.all).toHaveLength(before + 1));
  const socket = FakeSocket.all.at(-1)!;
  socket.say({ type: 'connected' });
  return socket;
}

describe('SshConsolePage', () => {
  beforeEach(() => {
    localStorage.clear();
    FakeSocket.all = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.mocked(fetchWithAuth).mockReset().mockImplementation(async (path) =>
      String(path).endsWith('/ws-ticket') ? json({ ticket: { ticket: 'T 1', expiresInSeconds: 60 } }) : json({ tunnel: { id: 'tun-1' } }, 201));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('signs in through the discovering agent, asks about a new host key once, and runs the shell', async () => {
    render(<SshConsolePage assetId="asset-1" initialPort={22} />);
    const socket = await signIn();
    expect(JSON.parse(vi.mocked(fetchWithAuth).mock.calls[0]![1]!.body as string)).toEqual({
      deviceId: 'dev-2', discoveredAssetId: 'asset-1', port: 22,
    });
    expect(socket.url).toMatch(/^ws.*\/api\/v1\/tunnel-ws\/tun-1\/ws\?ticket=T%201$/);
    expect(socket.url).not.toContain('s3cret');
    expect(socket.sent).toEqual([
      { type: 'ssh_login', username: 'admin', password: 's3cret', legacyAlgorithms: false, cols: 100, rows: 30 },
    ]);

    socket.say(HOST_KEY);
    expect(screen.getByTestId('ssh-fingerprint')).toHaveTextContent('ssh-ed25519 SHA256:aaa');
    expect(socket.sent).toHaveLength(1);
    await userEvent.click(screen.getByTestId('ssh-host-key-accept'));
    expect(socket.sent[1]).toEqual({ type: 'ssh_host_key', accept: true });

    socket.say({ type: 'ssh_ready' });
    act(() => socket.onmessage?.({ data: new TextEncoder().encode('switch# ').buffer }));
    expect(xterm.written).toEqual(['switch# ']);
    act(() => xterm.type('x'.repeat(40_000)));
    expect(socket.sent.slice(2).map((m) => (m.data as string).length)).toEqual([16384, 16384, 7232]);

    socket.say({ type: 'ssh_end', code: 'closed' });
    expect(screen.getByTestId('ssh-ended')).toHaveTextContent('The session has ended.');
    await userEvent.click(screen.getByTestId('ssh-connect-again'));
    expect(screen.getByTestId('ssh-username')).toHaveValue('admin');
    expect(screen.getByTestId('ssh-password')).toHaveValue('');

    // The key is known now.
    await userEvent.clear(screen.getByTestId('ssh-username'));
    const second = await signIn();
    second.say(HOST_KEY);
    expect(screen.queryByTestId('ssh-host-key')).toBeNull();
    expect(second.sent[1]).toEqual({ type: 'ssh_host_key', accept: true });
  });

  it('warns when the key has changed, and Cancel sends nothing', async () => {
    localStorage.setItem('breeze.sshHostKeys', JSON.stringify({ 'asset-1:22': { keyType: 'ssh-ed25519', fingerprint: 'SHA256:old' } }));
    render(<SshConsolePage assetId="asset-1" initialPort={22} />);
    const socket = await signIn();
    socket.say(HOST_KEY);
    expect(screen.getByRole('alert')).toHaveTextContent('Continue only if you know why.');
    await userEvent.click(screen.getByTestId('ssh-host-key-refuse'));
    expect(socket.sent).toHaveLength(1);
    expect(socket.readyState).toBe(3);
    expect(screen.getByTestId('ssh-connect')).toBeInTheDocument();
    expect(localStorage.getItem('breeze.sshHostKeys')).toContain('SHA256:old');
  });

  it.each([
    ['a refused login', (s: FakeSocket) => s.say({ type: 'ssh_end', code: 'auth_failed' }), 'The device refused the user name or password.'],
    ['a code it does not know', (s: FakeSocket) => s.say({ type: 'ssh_end', code: 'new_code', detail: 'reason' }), 'The connection to the device failed.'],
    ['a bridge that went away', (s: FakeSocket) => act(() => s.onclose?.({ code: 4002 })), 'The bridge computer went offline.'],
  ])('goes back to the form and says why after %s', async (_name, happen, text) => {
    render(<SshConsolePage assetId="asset-1" initialPort={22} />);
    happen(await signIn());
    expect(screen.getByTestId('ssh-error')).toHaveTextContent(text);
    expect(screen.getByTestId('ssh-username')).toHaveValue('admin');
  });

  it('says why the server refused to make a session', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(json({ error: 'x', code: 'PROXY_TARGET_DISABLED' }, 403));
    render(<SshConsolePage assetId="asset-1" initialPort={2222} />);
    await userEvent.type(screen.getByTestId('ssh-username'), 'admin');
    await waitFor(() => expect(screen.getByTestId('ssh-connect')).toBeEnabled());
    await userEvent.click(screen.getByTestId('ssh-connect'));
    expect(await screen.findByTestId('ssh-error')).toHaveTextContent(/administrator disabled/);
    expect(FakeSocket.all).toEqual([]);
  });

  it('closes the session when the page goes', async () => {
    const { unmount } = render(<SshConsolePage assetId="asset-1" initialPort={22} />);
    const socket = await signIn();
    unmount();
    expect(socket.readyState).toBe(3);
  });
});
