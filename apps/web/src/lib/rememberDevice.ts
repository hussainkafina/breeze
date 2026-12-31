// "Remember this device" on the sign-in form: this browser is not signed out
// for inactivity. Only the client-side idle clock is skipped. The server still
// ends the session at the refresh cookie's 7 unused days, the session's 30-day
// absolute limit, or a password, MFA or account change.
//
// Holds the user id, so an account that signs in later on the same browser
// (SSO included) does not inherit another account's choice.
const REMEMBER_DEVICE_KEY = 'breeze.rememberDevice';

export function setDeviceRemembered(userId: string, remember: boolean): void {
  if (!remember) {
    clearDeviceRemembered();
    return;
  }
  try {
    localStorage.setItem(REMEMBER_DEVICE_KEY, userId);
  } catch {
    // Storage can be blocked (privacy settings): the idle timeout stays on.
  }
}

export function clearDeviceRemembered(): void {
  try {
    localStorage.removeItem(REMEMBER_DEVICE_KEY);
  } catch {
    // Nothing was stored.
  }
}

export function isDeviceRemembered(userId: string | undefined): boolean {
  try {
    return Boolean(userId) && localStorage.getItem(REMEMBER_DEVICE_KEY) === userId;
  } catch {
    return false;
  }
}
