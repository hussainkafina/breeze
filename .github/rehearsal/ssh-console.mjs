// Drives the SSH console of a throwaway Breeze as the browser does, over a real
// agent to a real OpenSSH server. Run by .github/workflows/ssh-console-images.yml.
import { execFileSync, spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { createRequire } from 'node:module';

const { chromium } = createRequire(`${process.env.PLAYWRIGHT_DIR}/`)('playwright-core');

const API = 'http://localhost:3001/api/v1';
const { SSHD_IP, AGENT, ENROLLMENT_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
const sql = (query) =>
  execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'breeze', '-d', 'breeze', '-qtAc', query]).toString().trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const bind = await fetch(`${API}/auth/browser-binding/bootstrap`, { method: 'POST' });
const cookie = bind.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
const signIn = await fetch(`${API}/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', cookie },
  body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
});
const { tokens } = await signIn.json();
const call = async (path, body) => {
  const res = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.accessToken}` },
    body: JSON.stringify(body ?? {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};

const [orgId, siteId] = sql('SELECT org_id, id FROM sites ORDER BY created_at LIMIT 1').split('|');
console.log('org and site', orgId, siteId);
const key = await call('/enrollment-keys', { orgId, siteId, name: 'rehearsal', maxUsage: 1, ttlMinutes: 60 });
execFileSync('sudo', [AGENT, 'enroll', key.key, '--server', 'http://localhost:3001', '--enrollment-secret', ENROLLMENT_SECRET], { stdio: 'inherit' });
const log = openSync('agent.log', 'a');
spawn('sudo', [AGENT, 'run'], { detached: true, stdio: ['ignore', log, log] }).unref();

let deviceId = '';
for (let i = 0; i < 60 && !deviceId; i += 1) {
  await sleep(2000);
  deviceId = sql("SELECT id FROM devices WHERE status = 'online' LIMIT 1");
}
if (!deviceId) throw new Error('the agent did not come online');
const assetId = sql(`INSERT INTO discovered_assets (org_id, site_id, ip_address, approval_status, open_ports)
  VALUES ('${orgId}', '${siteId}', '${SSHD_IP}', 'approved', '[{"port":2222,"service":"ssh"}]') RETURNING id`);

async function session(password, typed) {
  const { tunnel } = await call('/tunnels/ssh-connect', { deviceId, discoveredAssetId: assetId, port: 2222 });
  const { ticket: { ticket } } = await call(`/tunnels/${tunnel.id}/ws-ticket`);
  const ws = new WebSocket(`ws://localhost:3001/api/v1/tunnel-ws/${tunnel.id}/ws?ticket=${encodeURIComponent(ticket)}`);
  ws.binaryType = 'arraybuffer';
  const send = (message) => ws.send(JSON.stringify(message));
  let output = '';
  const code = await new Promise((resolve) => {
    setTimeout(() => resolve('test timeout'), 60_000);
    ws.onclose = ({ code: c, reason }) => resolve(`socket closed ${c} ${reason}`);
    ws.onmessage = async ({ data }) => {
      if (typeof data !== 'string') { output += Buffer.from(data).toString(); return; }
      const message = JSON.parse(data);
      console.log('<', data);
      if (message.type === 'connected') send({ type: 'ssh_login', username: 'admin', password, legacyAlgorithms: false, cols: 120, rows: 40 });
      if (message.type === 'ssh_host_key') send({ type: 'ssh_host_key', accept: true });
      if (message.type === 'ping') send({ type: 'pong' });
      if (message.type === 'ssh_ready') for (const input of typed) send({ type: 'input', data: input });
      if (message.type === 'ssh_end') resolve(message.code);
    };
  });
  return { code, output };
}

// One key at a time and as fast as it goes: any two swapped would show.
const text = Array.from({ length: 300 }, (_, i) => i).join('.');
const good = await session('right-password', [...`stty -echo; echo "got:${text}:$((40+2))"\n`, ...'seq 1 5000 | tail -1\n', ...'exit\n']);
console.log(good.output.slice(-3000));
if (good.code !== 'closed') throw new Error(`the session ended with ${good.code}`);
if (!good.output.includes(`got:${text}:42`)) throw new Error('the typed text did not arrive in order');
if (!good.output.includes('5000')) throw new Error('no output of the second command');

const bad = await session('wrong-password', []);
if (bad.code !== 'auth_failed') throw new Error(`a wrong password ended with ${bad.code}`);

// The page itself, in Chrome, behind the bundled Caddy as on a real server.
const browser = await chromium.launch({ channel: 'chrome' });
const page = await browser.newPage({ ignoreHTTPSErrors: true });
page.on('console', (message) => console.log('chrome:', message.text().slice(0, 300)));
try {
  await page.goto('https://localhost/login');
  await page.getByTestId('login-email-input').fill(ADMIN_EMAIL);
  await page.getByTestId('login-password-input').fill(ADMIN_PASSWORD);
  await page.getByTestId('login-submit').click();
  await page.waitForURL((url) => !url.pathname.startsWith('/login'));
  await page.goto(`https://localhost/remote/ssh/${assetId}?port=2222`);
  await page.getByTestId('ssh-username').fill('admin');
  await page.getByTestId('ssh-password').fill('right-password');
  await page.getByTestId('ssh-port').fill('2222');
  await page.getByTestId('ssh-connect').click();
  await page.getByTestId('ssh-host-key-accept').click();
  await page.getByTestId('ssh-disconnect').waitFor();
  await page.keyboard.type('echo page-$((40+2))\n');
  await page.getByTestId('ssh-terminal').getByText('page-42').first().waitFor();
  await page.keyboard.type('exit\n');
  await page.getByTestId('ssh-ended').waitFor();
  console.log('the page works');
} finally {
  await page.screenshot({ path: 'page.png' });
  await browser.close();
}

await sleep(2000);
const audit = sql("SELECT result, details->>'username' FROM audit_logs WHERE action = 'tunnel.ssh.login' ORDER BY timestamp");
console.log('audit:', audit);
if (audit !== 'success|admin\nfailure|admin\nsuccess|admin') throw new Error('the audit log is not as expected');
const leaked = execFileSync('sh', ['-c', 'docker compose logs api 2>&1 | grep -c "right-password\\|wrong-password" || true']).toString().trim();
if (leaked !== '0') throw new Error('a password is in the API log');
console.log('OK');
process.exit(0);
