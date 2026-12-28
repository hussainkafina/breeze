// Enrols the agent and adds the device; prints the asset's id.
import { execFileSync, spawn } from 'node:child_process';
import { openSync } from 'node:fs';

const { APP, DEVICE_IP, AGENT, ENROLLMENT_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
const API = `${APP}/api/v1`;
const sql = (query) =>
  execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'breeze', '-d', 'breeze', '-qtAc', query]).toString().trim();
const post = async (path, body, headers = {}) => {
  const res = await fetch(`${API}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: APP, ...headers }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`POST ${path}: ${res.status} ${await res.text()}`);
  return res;
};
const bind = await fetch(`${API}/auth/browser-binding/bootstrap`, { method: 'POST', headers: { Origin: APP } });
const cookie = bind.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
const { tokens } = await (await post('/auth/login', { email: ADMIN_EMAIL, password: ADMIN_PASSWORD }, { cookie })).json();
const [orgId, siteId] = sql('SELECT org_id, id FROM sites ORDER BY created_at LIMIT 1').split('|');
const { key } = await (await post('/enrollment-keys', { orgId, siteId, name: 'rehearsal', maxUsage: 1, ttlMinutes: 60 }, { Authorization: `Bearer ${tokens.accessToken}` })).json();
execFileSync('sudo', [AGENT, 'enroll', key, '--server', APP, '--enrollment-secret', ENROLLMENT_SECRET], { stdio: ['ignore', 2, 2] });
const log = openSync('agent.log', 'a');
spawn('sudo', [AGENT, 'run'], { detached: true, stdio: ['ignore', log, log] }).unref();
let deviceId = '';
for (let i = 0; i < 60 && !deviceId; i += 1) {
  await new Promise((resolve) => setTimeout(resolve, 2000));
  deviceId = sql("SELECT id FROM devices WHERE status = 'online' LIMIT 1");
}
if (!deviceId) throw new Error('the agent did not come online');
console.log(sql(`INSERT INTO discovered_assets (org_id, site_id, ip_address, approval_status, open_ports)
  VALUES ('${orgId}', '${siteId}', '${DEVICE_IP}', 'approved', '[{"port":4444,"service":"https"}]') RETURNING id`));
process.exit(0);
