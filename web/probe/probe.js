// Week-0 phone probe for the sealed-cards design. Static, no network calls.
'use strict';
const R = {};
const $ = (id) => document.getElementById(id);
const put = (el, k, v) => { R[k] = v; const d = document.createElement('div'); d.textContent = k + ': ' + v; el.appendChild(d); render(); };
function render() { $('report').textContent = JSON.stringify(R, null, 1); }

// 1. Environment
(async () => {
  const env = $('env'); const ua = navigator.userAgent;
  put(env, 'userAgent', ua);
  const viewer = /Twitter for iPhone|TwitterAndroid/i.test(ua) ? 'X app (UA token)' : /; wv\)/.test(ua) ? 'Android WebView' : 'browser (no X token)';
  put(env, 'detected', viewer);
  put(env, 'PublicKeyCredential', typeof window.PublicKeyCredential);
  try { put(env, 'isUVPAA', window.PublicKeyCredential ? String(await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()) : 'n/a'); } catch (e) { put(env, 'isUVPAA', 'error ' + e.name); }
  try { put(env, 'clientCapabilities', PublicKeyCredential && PublicKeyCredential.getClientCapabilities ? JSON.stringify(await PublicKeyCredential.getClientCapabilities()) : 'n/a'); } catch (e) { put(env, 'clientCapabilities', 'error ' + e.name); }
  put(env, 'localStorage', (() => { try { localStorage.setItem('p', '1'); return 'ok'; } catch (e) { return 'blocked'; } })());
  // 3. Fragment
  const h = location.hash; const frag = $('frag');
  put(frag, 'fragment', h || '(none)');
  const want = '#v=1&key=zgifttest1qprobe&height=3590000&amount=0.05';
  put(frag, 'fragment matches test value', h ? String(h === want) : 'open the link that ends with the test fragment');
  // self links for escapes
  const self = location.href.split('#')[0] + want;
  $('safari-link').href = 'x-safari-' + self;
  $('chrome-link').href = 'intent://' + location.host + location.pathname + '#Intent;scheme=https;package=com.android.chrome;end';
  const sw = $('sw'); const m = localStorage.getItem('probe-mark');
  if (m) put(sw, 'survived app switch', 'yes, marked ' + Math.round((Date.now() - Number(m)) / 1000) + ' s ago');
})();

// 2. Passkeys with PRF
const rnd = (n) => crypto.getRandomValues(new Uint8Array(n));
const salt = new TextEncoder().encode('sealed-cards-probe-salt-000000000').slice(0, 32);
$('pk-create').addEventListener('click', async () => {
  const el = $('pk');
  try {
    const c = await navigator.credentials.create({ publicKey: {
      rp: { name: 'Sealed cards probe' }, user: { id: rnd(16), name: 'probe', displayName: 'Probe' },
      challenge: rnd(32), pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      extensions: { prf: { eval: { first: salt } } } } });
    const ext = c.getClientExtensionResults();
    localStorage.setItem('probe-cred', btoa(String.fromCharCode(...new Uint8Array(c.rawId))));
    put(el, 'passkey create', 'ok');
    put(el, 'PRF enabled at create', String(ext.prf && ext.prf.enabled));
    put(el, 'PRF output at create', ext.prf && ext.prf.results ? 'yes' : 'no');
  } catch (e) { put(el, 'passkey create', 'FAILED ' + e.name + ': ' + e.message); }
});
$('pk-get').addEventListener('click', async () => {
  const el = $('pk');
  try {
    const a = await navigator.credentials.get({ publicKey: { challenge: rnd(32), userVerification: 'required',
      extensions: { prf: { eval: { first: salt } } } } });
    const ext = a.getClientExtensionResults();
    put(el, 'passkey get', 'ok');
    put(el, 'PRF output at get', ext.prf && ext.prf.results && ext.prf.results.first ? 'yes (' + ext.prf.results.first.byteLength + ' bytes)' : 'no');
  } catch (e) { put(el, 'passkey get', 'FAILED ' + e.name + ': ' + e.message); }
});

// 4. Jumps: result buttons
document.querySelectorAll('.jump').forEach((row) => {
  const k = row.dataset.k; const span = row.querySelector('.r');
  ['opened app', 'opened web page', 'nothing happened', 'blocked/error'].forEach((label) => {
    const b = document.createElement('button'); b.textContent = label; b.className = 'mini';
    b.addEventListener('click', () => { R['jump ' + k] = label; span.textContent = '→ ' + label; render(); });
    span.after(b);
  });
});

// 5. Clipboard
$('copy-test').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText('https://gift.zodl.com/#v=1&key=zgifttest1qprobe&height=1'); put($('clip'), 'clipboard write', 'ok'); }
  catch (e) { put($('clip'), 'clipboard write', 'FAILED ' + e.name); }
});

// 6. App switch
$('mark').addEventListener('click', () => { localStorage.setItem('probe-mark', String(Date.now())); put($('sw'), 'marked', 'now switch apps, then return'); });

$('copy-all').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(JSON.stringify(R, null, 1)); $('copy-all').textContent = 'Copied'; } catch (e) { $('copy-all').textContent = 'Copy failed: select the text below'; }
});
