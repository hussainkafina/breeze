// Usage: node device-pages.mjs path|host. Signs in to device.mjs through Breeze in Chrome.
import { createRequire } from 'node:module';

const { chromium } = createRequire(`${process.env.PLAYWRIGHT_DIR}/`)('playwright-core');
const { APP, ASSET_ID, ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
const mode = process.argv[2];
const browser = await chromium.launch({
  channel: 'chrome',
  args: ['--host-resolver-rules=MAP *.duckdns.org 127.0.0.1, MAP rmm.breeze-rehearsal.com 127.0.0.1'],
});
const context = await browser.newContext({ ignoreHTTPSErrors: true });
// The welcome dialogs of a new installation.
await context.addInitScript(() => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync('.dialog-backdrop { display: none !important; }');
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
});
const page = await context.newPage();
const errors = [];
context.on('weberror', (error) => errors.push(error.error().message));
context.on('console', (message) => console.log('chrome:', message.text().slice(0, 300)));

async function connect() {
  await page.goto(`${APP}/devices/network/${ASSET_ID}`);
  await page.getByTestId('network-detail-port-proxy-4444').click();
  await page.getByTestId('proxy-popover-scheme-select').selectOption('https');
  await page.getByTestId('proxy-popover-allow-self-signed').check();
  // Breeze opens the device in a new tab.
  const [proxy] = await Promise.all([context.waitForEvent('page'), page.getByTestId('proxy-popover-connect').click()]);
  const frame = proxy.getByTestId('network-proxy-frame');
  await frame.waitFor();
  const got = await frame.getAttribute('data-proxy-mode');
  if (got !== mode) throw new Error(`the page came in ${got} mode`);
  return { proxy, frame: proxy.frameLocator('[data-testid="network-proxy-frame"]') };
}
const signIn = async (where) => {
  await where.locator('#login').click();
  await where.getByText('signed in as admin').waitFor();
  return where.getByText('script cookie:').innerText();
};

try {
  await page.goto(`${APP}/login`);
  await page.getByTestId('login-email-input').fill(ADMIN_EMAIL);
  await page.getByTestId('login-password-input').fill(ADMIN_PASSWORD);
  await page.getByTestId('login-submit').click();
  await page.waitForURL((url) => !url.pathname.startsWith('/login'));

  const { frame } = await connect();
  if (mode === 'path') {
    // How it is today: the login stops at the blocked storage.
    await frame.locator('#login').click();
    await page.waitForTimeout(5000);
    if (!errors.some((e) => e.includes('sessionStorage'))) throw new Error(`the known fault did not show: ${errors}`);
    console.log('path mode: the login fails as reported');
  } else {
    // Chrome keeps cookies that the device's scripts set out of a frame of another site.
    console.log('host mode: signed in inside Breeze;', await signIn(frame));
    const { proxy } = await connect();
    const [tab] = await Promise.all([context.waitForEvent('page'), proxy.getByTestId('proxy-open-new-tab').click()]);
    const cookie = await signIn(tab);
    console.log('host mode: signed in in a new tab;', cookie, new URL(tab.url()).hostname);
    if (!cookie.endsWith('kept')) throw new Error('the tab lost a cookie of the device');
  }
} finally {
  for (const [i, tab] of context.pages().entries()) {
    console.log(i, new URL(tab.url()).pathname, (await tab.locator('body').innerText()).slice(0, 300));
    await tab.screenshot({ path: `device-${mode}-${i}.png` });
  }
  await browser.close();
}
