import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Script, createContext } from 'node:vm';
import previewLogin, { previewLoginEnabled } from '../api/preview-admin-login.js';
import adminSession from '../api/admin-session.js';
import { verifyAdminSession } from '../api/admin-auth.js';

const names = ['VERCEL_ENV', 'VERCEL_GIT_COMMIT_REF', 'URBAN_IRON_ADMIN_PASSWORD'];
const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
test.beforeEach(() => {
  process.env.VERCEL_ENV = 'preview';
  process.env.VERCEL_GIT_COMMIT_REF = 'codex/miami-staff-checkin';
  process.env.URBAN_IRON_ADMIN_PASSWORD = 'synthetic-preview-admin-password';
});
test.after(() => {
  for (const name of names) {
    if (original[name] === undefined) delete process.env[name];
    else process.env[name] = original[name];
  }
});
function response() {
  return { statusCode: 200, headers: {}, body: undefined,
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    send(value) { this.body = value; return this; },
    json(value) { this.body = value; return this; }, end() { return this; },
  };
}
function page(req = {}) {
  const res = response(); previewLogin({ method: 'GET', ...req }, res); return res;
}
function browser(html, fetchImpl) {
  let listener;
  let destination;
  const elements = {
    login: { addEventListener(type, fn) { assert.equal(type, 'submit'); listener = fn; } },
    password: { value: 'synthetic-typed-password', focus() {} },
    submit: { disabled: false }, status: { textContent: '' },
  };
  const script = /<script nonce="[^"]+">([\s\S]+?)<\/script>/.exec(html)[1];
  new Script(script).runInContext(createContext({
    document: { getElementById(id) { return elements[id]; } },
    fetch: fetchImpl,
    window: { location: { replace(path) { destination = path; } } },
    localStorage: { setItem() { assert.fail('Never persist login secrets'); } },
    sessionStorage: { setItem() { assert.fail('Never persist login secrets'); } },
    console: { log() { assert.fail('Never log login secrets'); }, error() { assert.fail('Never log login secrets'); } },
  }));
  return { elements, submit: () => listener({ preventDefault() {} }), destination: () => destination };
}

test('route is available only on the exact approved preview branch', () => {
  assert.equal(previewLoginEnabled({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'codex/miami-staff-checkin' }), true);
  for (const env of [
    { VERCEL_ENV: 'production', VERCEL_GIT_COMMIT_REF: 'codex/miami-staff-checkin' },
    { VERCEL_ENV: 'development', VERCEL_GIT_COMMIT_REF: 'codex/miami-staff-checkin' },
    { VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'main' }, {},
  ]) assert.equal(previewLoginEnabled(env), false);
  process.env.VERCEL_ENV = 'production';
  const res = page(); assert.equal(res.statusCode, 404); assert.equal(res.body, undefined);
  process.env.VERCEL_ENV = 'preview'; process.env.VERCEL_GIT_COMMIT_REF = 'main';
  assert.equal(page().statusCode, 404);
});
test('preview page is GET-only and never implements a second password submission endpoint', () => {
  const res = page({ method: 'POST', body: { password: 'untrusted' } });
  assert.equal(res.statusCode, 405); assert.equal(res.headers.Allow, 'GET'); assert.equal(res.body, undefined);
});
test('HTML uses strict nonce CSP, no caching or indexing, and ignores malicious next/query fields', () => {
  const res = page({ url: '/login?next=https://evil.example/<script>steal()</script>&password=URL_SECRET', query: { next: '</script><script>steal()</script>', password: 'URL_SECRET' } });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['Cache-Control'], /no-store/);
  assert.match(res.headers['X-Robots-Tag'], /noindex/);
  assert.match(res.headers['Content-Security-Policy'], /connect-src 'self'/);
  assert.match(res.headers['Content-Security-Policy'], /default-src 'none'/);
  assert.match(res.headers['Content-Security-Policy'], /frame-ancestors 'none'/);
  assert.doesNotMatch(res.headers['Content-Security-Policy'], /unsafe-inline|unsafe-eval/);
  const nonce = /script-src 'nonce-([^']+)'/.exec(res.headers['Content-Security-Policy'])[1];
  assert.ok(res.body.includes(`<script nonce="${nonce}">`)); assert.ok(res.body.includes(`<style nonce="${nonce}">`));
  assert.notEqual(nonce, /script-src 'nonce-([^']+)'/.exec(page().headers['Content-Security-Policy'])[1]);
  for (const forbidden of ['evil.example', 'steal()', 'URL_SECRET', process.env.URBAN_IRON_ADMIN_PASSWORD, 'localStorage', 'sessionStorage', 'console.log']) assert.equal(res.body.includes(forbidden), false);
  assert.match(res.body, /<label for="password">/); assert.match(res.body, /type="password" autocomplete="current-password" required/); assert.match(res.body, /role="status" aria-live="polite"/);
});
test('form posts JSON only to the existing same-origin session API and redirects to fixed races path', async () => {
  let called;
  const ui = browser(page().body, async (url, init) => { called = { url, init }; return { ok: true, json: async () => ({ authenticated: true, token: 'ignored-token' }) }; });
  await ui.submit();
  assert.equal(called.url, '/api/race-admin/admin-session'); assert.equal(called.init.method, 'POST');
  assert.equal(called.init.credentials, 'same-origin'); assert.equal(called.init.cache, 'no-store');
  assert.deepEqual(JSON.parse(called.init.body), { action: 'login', password: 'synthetic-typed-password' });
  assert.equal(ui.destination(), '/races'); assert.equal(ui.elements.password.value, '');
});
test('client errors are generic, clear entered secret, and never reflect provider/session response details', async () => {
  for (const fetchImpl of [
    async () => ({ ok: false, json: async () => ({ error: 'PRIVATE_RESPONSE_SECRET' }) }),
    async () => { throw Error('PRIVATE_RESPONSE_SECRET'); },
  ]) {
    const ui = browser(page().body, fetchImpl); await ui.submit();
    assert.equal(ui.destination(), undefined); assert.equal(ui.elements.password.value, ''); assert.equal(ui.elements.submit.disabled, false);
    assert.equal(ui.elements.status.textContent, 'Unable to sign in. Check your password and try again.');
  }
});
test('existing session endpoint still rejects foreign origin and issues its existing secure cookie for same-origin login', async () => {
  const body = { action: 'login', password: process.env.URBAN_IRON_ADMIN_PASSWORD };
  const denied = response();
  await adminSession({ method: 'POST', headers: { origin: 'https://evil.example', host: 'fixture.vercel.app' }, body }, denied);
  assert.equal(denied.statusCode, 403); assert.equal(denied.headers['Set-Cookie'], undefined);
  const accepted = response();
  await adminSession({ method: 'POST', headers: { origin: 'https://fixture.vercel.app', host: 'fixture.vercel.app' }, body }, accepted);
  assert.equal(accepted.statusCode, 200); assert.deepEqual(accepted.body, { authenticated: true });
  const cookie = accepted.headers['Set-Cookie'];
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /Secure/); assert.match(cookie, /SameSite=Strict/);
  assert.equal(verifyAdminSession(decodeURIComponent(cookie.split(';')[0].split('=')[1])), true);
  assert.equal(JSON.stringify(accepted.body).includes(body.password), false);
});
test('login rewrite targets the gated endpoint and retains race admin assets', async () => {
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.equal(config.rewrites.find((rule) => rule.source === '/login').destination, '/api/preview-admin-login');
  assert.equal(config.rewrites.find((rule) => rule.source === '/races/check-in-admin.js').destination, '/check-in-admin.js');
  assert.equal(config.rewrites.find((rule) => rule.source === '/api/race-admin/:path*').destination, '/api/:path*');
});
