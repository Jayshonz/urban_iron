import { randomBytes } from 'node:crypto';

export function previewLoginEnabled(env = process.env) {
  return env.VERCEL_ENV === 'preview'
    && env.VERCEL_GIT_COMMIT_REF === 'codex/miami-staff-checkin';
}

export default function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (!previewLoginEnabled()) return res.status(404).end();
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).end();
  }
  const nonce = randomBytes(18).toString('base64');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`);
  // Query parameters are intentionally unused. No password, token or redirect target
  // is reflected, stored or forwarded. Authentication remains in the existing API.
  return res.status(200).send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow,noarchive">
<title>Urban Iron preview admin sign-in</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;background:#f6f6f3;color:#171717;font:16px/1.5 system-ui,sans-serif;padding:24px;min-height:100vh;display:grid;place-items:center}main{width:100%;max-width:420px;background:white;border:1px solid #d8d8d4;border-radius:12px;padding:24px}h1{font-size:24px;margin:0 0 8px}p{margin:0 0 20px}label{display:block;font-weight:600;margin-bottom:6px}input,button{width:100%;min-height:48px;font:inherit;border-radius:8px}input{padding:10px;border:1px solid #777}button{margin-top:16px;border:1px solid #171717;background:#171717;color:white;font-weight:600;cursor:pointer}button:disabled{opacity:.6;cursor:wait}input:focus-visible,button:focus-visible{outline:3px solid #bc5428;outline-offset:3px}.muted{color:#555;font-size:14px}#status{min-height:24px;margin-top:16px;margin-bottom:0}
</style>
</head>
<body><main>
<h1>Urban Iron admin sign-in</h1>
<p class="muted">Preview environment · Use the existing admin password.</p>
<form id="login" method="post" action="/api/race-admin/admin-session">
<input type="hidden" name="action" value="login">
<label for="password">Admin password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button id="submit" type="submit">Sign in</button>
<p id="status" role="status" aria-live="polite"></p>
</form>
</main>
<script nonce="${nonce}">
const form = document.getElementById('login');
const password = document.getElementById('password');
const button = document.getElementById('submit');
const status = document.getElementById('status');
let busy = false;
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy) return;
  busy = true;
  button.disabled = true;
  status.textContent = 'Signing in…';
  try {
    const response = await fetch('/api/race-admin/admin-session', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'login', password: password.value }),
    });
    const result = await response.json();
    if (!response.ok || result.authenticated !== true) throw new Error('Sign-in failed');
    password.value = '';
    window.location.replace('/races');
  } catch {
    status.textContent = 'Unable to sign in. Check your password and try again.';
    password.focus();
  } finally {
    password.value = '';
    busy = false;
    button.disabled = false;
  }
});
</script>
</body></html>`);
}
