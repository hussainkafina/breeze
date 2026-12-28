// A device web page that signs in the way the Sophos and Linksys pages do:
// it needs sessionStorage, document.cookie, a session cookie and absolute paths,
// and checks the headers its own page sends: a token, X-Requested-With, Referer.
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';

const page = (body) => `<!DOCTYPE html><meta charset="utf-8"><title>Device</title>${body}`;
createServer({ cert: readFileSync('/c/cert.pem'), key: readFileSync('/c/key.pem') }, (req, res) => {
  const html = (body, headers = {}) => res.writeHead(200, { 'Content-Type': 'text/html', ...headers }).end(page(body));
  if (req.url === '/login.js') {
    return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(`
      document.getElementById('login').onclick = async () => {
        sessionStorage.setItem('user', 'admin');
        document.cookie = 'lang=en; path=/';
        const r = await fetch('/api/login', { method: 'POST', body: 'user=admin', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
        if (!r.ok) return;
        const headers = { Authorization: 'Bearer ' + (await r.json()).token, 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': 'csrf' };
        const status = await fetch('/api/system/status', { headers });
        if (status.ok) location.href = '/home';
        else document.body.append('loading... ' + status.status + ' ' + await status.text());
      };`);
  }
  if (req.url === '/api/login' && req.method === 'POST') {
    return res.writeHead(200, { 'Set-Cookie': 'JSESSIONID=abc; Path=/; HttpOnly; Secure', 'Content-Type': 'application/json' }).end('{"token":"t0ken"}');
  }
  if (req.url === '/api/system/status') {
    const missing = Object.entries({
      authorization: 'Bearer t0ken', 'x-requested-with': 'XMLHttpRequest', 'x-csrf-token': 'csrf',
      referer: `https://${req.headers.host}/`,
    }).filter(([name, value]) => req.headers[name] !== value).map(([name]) => name);
    return res.writeHead(missing.length ? 401 : 200).end(`missing: ${missing}`);
  }
  if (req.url === '/home') {
    const cookies = req.headers.cookie ?? '';
    return html(/JSESSIONID=abc/.test(cookies) ? `<p id="who"></p><script>document.getElementById('who').textContent = 'signed in as ' + sessionStorage.getItem('user')</script><p>script cookie: ${/lang=en/.test(cookies) ? 'kept' : 'blocked'}</p>` : '<p>no session</p>');
  }
  return html('<button id="login">Login</button><script src="/login.js"></script>');
}).listen(4444);
