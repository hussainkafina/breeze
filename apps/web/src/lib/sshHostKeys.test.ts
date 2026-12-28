import { beforeEach, describe, expect, it } from 'vitest';
import { checkHostKey, rememberHostKey } from './sshHostKeys';

const key = { keyType: 'ssh-ed25519', fingerprint: 'SHA256:aaa' };

describe('sshHostKeys', () => {
  beforeEach(() => localStorage.clear());

  it('knows a key only for the asset and port it was accepted for', () => {
    expect(checkHostKey('a1', 22, key)).toBe('new');
    rememberHostKey('a1', 22, key);
    expect(checkHostKey('a1', 22, key)).toBe('known');
    expect(checkHostKey('a1', 2222, key)).toBe('new');
    expect(checkHostKey('a2', 22, key)).toBe('new');
  });

  it('says that a key has changed', () => {
    rememberHostKey('a1', 22, key);
    expect(checkHostKey('a1', 22, { ...key, fingerprint: 'SHA256:bbb' })).toBe('changed');
  });

  it('asks again when what is stored cannot be read', () => {
    localStorage.setItem('breeze.sshHostKeys', '{');
    expect(checkHostKey('a1', 22, key)).toBe('new');
  });
});
