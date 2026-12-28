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
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => console.log('chrome:', message.text().slice(0, 300)));

async function connect() {
  await page.goto(`${APP}/devices/network/${ASSET_ID}`);
  await page.getByTestId('network-detail-port-proxy-4444').click();
  await page.getByTestId('proxy-popover-scheme-select').selectOption('https');
  await page.getByTestId('proxy-popover-allow-self-signed').check();
  await page.getByTestId('proxy-popover-connect').click();
  const frame = page.getByTestId('network-proxy-frame');
  await frame.waitFor();
  const got = await frame.getAttribute('data-proxy-mode');
  if (got !== mode) throw new Error(`the page came in ${got} mode`);
  return page.frameLocator('[data-testid="network-proxy-frame"]');
}
const signIn = async (where) => {
  await where.locator('#login').click();
  await where.getByText('signed in as admin').waitFor();
};

try {
  await page.goto(`${APP}/login`);
  await page.getByTestId('login-email-input').fill(ADMIN_EMAIL);
  await page.getByTestId('login-password-input').fill(ADMIN_PASSWORD);
  await page.getByTestId('login-submit').click();
  await page.waitForURL((url) => !url.pathname.startsWith('/login'));

  const frame = await connect();
  if (mode === 'path') {
    // How it is today: the login stops at the blocked storage.
    await frame.locator('#login').click();
    await page.waitForTimeout(5000);
    if (!errors.some((e) => e.includes('sessionStorage'))) throw new Error(`the known fault did not show: ${errors}`);
    console.log('path mode: the login fails as reported');
  } else {
    await signIn(frame);
    console.log('host mode: signed in inside Breeze');
    await connect();
    const [tab] = await Promise.all([context.waitForEvent('page'), page.getByTestId('proxy-open-new-tab').click()]);
    await signIn(tab);
    console.log('host mode: signed in in a new tab', new URL(tab.url()).hostname);
  }
} finally {
  await page.screenshot({ path: `device-${mode}.png` });
  await browser.close();
}
