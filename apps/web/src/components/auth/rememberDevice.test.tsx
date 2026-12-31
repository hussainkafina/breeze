import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  apiLogin: vi.fn(),
  apiVerifyMFA: vi.fn(),
  apiLogout: vi.fn().mockResolvedValue({ kind: 'complete' }),
  fetchAndApplyPreferences: vi.fn(),
  fetchWithAuth: vi.fn().mockResolvedValue({ ok: false, status: 500 }),
  handleSessionExpired: vi.fn(),
  restoreAccessTokenFromCookieDetailed: vi.fn().mockResolvedValue('transient'),
}));
vi.mock('../../lib/navigation', () => ({ navigateTo: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../lib/loginContext', () => ({
  getLoginContext: vi.fn().mockResolvedValue({ branding: null, partnerSso: null }),
}));

import AdminSessionManager from './AdminSessionManager';
import LoginPage from './LoginPage';
import { apiLogin, apiLogout, apiVerifyMFA, useAuthStore } from '../../stores/auth';
import { isDeviceRemembered, setDeviceRemembered } from '../../lib/rememberDevice';

const user = { id: 'u1', email: 'jane@example.com', name: 'Jane', mfaEnabled: true };
const tokens = { accessToken: 'a', expiresInSeconds: 900 };
const signedIn = { success: true, user, tokens } as never;

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404 }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function submitPassword(tick: boolean) {
  render(<LoginPage />);
  fireEvent.change(await screen.findByTestId('login-email-input'), { target: { value: user.email } });
  fireEvent.change(screen.getByTestId('login-password-input'), { target: { value: 'password-123' } });
  if (tick) fireEvent.click(screen.getByTestId('login-remember-device'));
  fireEvent.click(screen.getByTestId('login-submit'));
}

describe('Remember this device at sign-in', () => {
  it('is off unless ticked, and an unticked sign-in ends an earlier choice', async () => {
    setDeviceRemembered('u1', true);
    vi.mocked(apiLogin).mockResolvedValueOnce(signedIn);
    await submitPassword(false);
    await screen.findByTestId('login-welcome');
    expect(isDeviceRemembered('u1')).toBe(false);
  });

  it('applies to a sign-in without MFA', async () => {
    vi.mocked(apiLogin).mockResolvedValueOnce(signedIn);
    await submitPassword(true);
    await screen.findByTestId('login-welcome');
    expect(isDeviceRemembered('u1')).toBe(true);
    expect(isDeviceRemembered('u2')).toBe(false);
  });

  it('applies only once the MFA step has passed', async () => {
    vi.mocked(apiLogin).mockResolvedValueOnce({
      success: true,
      mfaRequired: true,
      tempToken: 't',
      mfaMethod: 'totp',
      challenge: {
        tempToken: 't',
        primary: 'totp',
        methods: ['totp'],
        allowedMethods: { totp: true, sms: false, passkey: false },
        phoneLast4: null,
      },
    } as never);
    vi.mocked(apiVerifyMFA).mockResolvedValueOnce(signedIn);
    await submitPassword(true);
    await screen.findByTestId('mfa-digit-0');
    expect(isDeviceRemembered('u1')).toBe(false);
    for (let i = 0; i < 6; i++) {
      fireEvent.change(screen.getByTestId(`mfa-digit-${i}`), { target: { value: String(i) } });
    }
    fireEvent.click(screen.getByTestId('mfa-submit'));
    await waitFor(() => expect(isDeviceRemembered('u1')).toBe(true));
  });
});

describe('Remember this device and the idle timeout', () => {
  async function idleForThreeHours() {
    vi.useFakeTimers();
    act(() => useAuthStore.getState().login(user as never, tokens as never));
    render(<AdminSessionManager />);
    await act(async () => { await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000); });
  }

  it('keeps a remembered browser signed in, without a warning', async () => {
    setDeviceRemembered('u1', true);
    await idleForThreeHours();
    expect(apiLogout).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog') ?? screen.queryByRole('dialog')).toBeNull();
  });

  it('still signs out when another account was the remembered one', async () => {
    setDeviceRemembered('u2', true);
    await idleForThreeHours();
    expect(apiLogout).toHaveBeenCalled();
  });

  it('forgets the device on sign-out', () => {
    setDeviceRemembered('u1', true);
    act(() => useAuthStore.getState().logout());
    expect(isDeviceRemembered('u1')).toBe(false);
  });
});
