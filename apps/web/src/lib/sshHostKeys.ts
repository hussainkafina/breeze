/**
 * The host keys an operator has accepted, kept in this browser as an SSH client
 * keeps `known_hosts`. A device whose key is another one than last time was
 * replaced or reset, or something else answers at its address.
 */
export type SshHostKey = { keyType: string; fingerprint: string };
export type HostKeyVerdict = 'known' | 'new' | 'changed';

const STORAGE_KEY = 'breeze.sshHostKeys';

function readAll(): Record<string, SshHostKey> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, SshHostKey>) : {};
  } catch {
    return {};
  }
}

const entryOf = (assetId: string, port: number) => `${assetId}:${port}`;

export function checkHostKey(assetId: string, port: number, key: SshHostKey): HostKeyVerdict {
  const all = readAll();
  const entry = entryOf(assetId, port);
  if (!Object.hasOwn(all, entry)) return 'new';
  return all[entry]?.fingerprint === key.fingerprint ? 'known' : 'changed';
}

export function rememberHostKey(assetId: string, port: number, key: SshHostKey): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readAll(), [entryOf(assetId, port)]: key }));
  } catch {
    // Storage is full or blocked: the operator is asked again next time.
  }
}
