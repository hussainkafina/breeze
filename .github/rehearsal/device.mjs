// A device web page that signs in the way the Sophos and Linksys pages do:
// it needs sessionStorage, document.cookie, a session cookie and absolute paths.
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
        if (r.ok) location.href = '/home';
      };`);
  }
  if (req.url === '/api/login' && req.method === 'POST') {
    return res.writeHead(200, { 'Set-Cookie': 'JSESSIONID=abc; Path=/; HttpOnly; Secure', 'Content-Type': 'application/json' }).end('{}');
  }
  if (req.url === '/home') {
    const cookies = req.headers.cookie ?? '';
    return html(/JSESSIONID=abc/.test(cookies) ? `<p id="who"></p><script>document.getElementById('who').textContent = 'signed in as ' + sessionStorage.getItem('user')</script><p>script cookie: ${/lang=en/.test(cookies) ? 'kept' : 'blocked'}</p>` : '<p>no session</p>');
  }
  return html('<button id="login">Login</button><script src="/login.js"></script>');
}).listen(4444);
