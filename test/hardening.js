'use strict';
/* Server hardening: security headers, static file safety, JSON-only POSTs, rate limits,
   maze-opening limits, name cleaning, bad messages, where passkeys are allowed, how a secret is
   handled, and upgrading a server from Discord login (old settings, old database, admin sign-in link). */
const { spawn } = require('child_process');
const http = require('http');
const os = require('os'), fs = require('fs'), path = require('path');
const PORT = 23000 + (Math.random() * 400 | 0), PORT2 = PORT + 500;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'munch-hard-')), DATA2 = fs.mkdtempSync(path.join(os.tmpdir(), 'munch-hard2-'));
const SECRET = 'S3cr3t-file-0123456789abcdefghij';
const DB = require('../server/db.js');   // loads node:sqlite quietly
const { DatabaseSync } = require('node:sqlite');
const crypto = require('crypto');
const { SoftKey, signUp, post: kpost } = require('./softkey.js');
const procs = [];
const fail = msg => { console.error('FAIL:', msg); done(1); };
function done(code) { for (const p of procs) try { p.kill(); } catch (e) { /* ignore */ } for (const d of [DATA, DATA2, DATA2 + '-b', DATA2 + '-c', DATA2 + '-d']) fs.rmSync(d, { recursive: true, force: true }); process.exit(code); }
setTimeout(() => fail('timed out'), 60000);
const wait = ms => new Promise(r => setTimeout(r, ms));
function start(port, env) {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], { env: { PATH: process.env.PATH, PORT: String(port), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(srv); srv.out = '';
  srv.stdout.on('data', d => { srv.out += d; }); srv.stderr.on('data', d => { srv.out += d; });
  return new Promise(r => { const t = setInterval(() => { if (/listening/.test(srv.out)) { clearInterval(t); r(srv); } }, 50); });
}
/* raw request: lets us send odd paths and Host headers that fetch would tidy up */
function raw(port, reqPath, headers = {}, method = 'GET', body = '') {
  return new Promise(res => {
    const r = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, rs => { let b = ''; rs.on('data', c => b += c); rs.on('end', () => res({ status: rs.statusCode, headers: rs.headers, body: b })); });
    r.on('error', e => res({ status: 0, error: e.message })); r.end(body);
  });
}
function client(port, join) {
  return new Promise(res => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`), c = { ws, msgs: [], last: {} };
    ws.onopen = () => ws.send(JSON.stringify(Object.assign({ t: 'join', tok: 'h' + Math.random() }, join)));
    ws.onmessage = e => { const m = JSON.parse(e.data); c.msgs.push(m); c.last[m.t] = m; if (m.t === 'welcome' || m.t === 'error') res(c); };
    ws.onerror = () => res(c);
  });
}

(async () => {
  const srv = await start(PORT, { DATA_DIR: DATA });

  // headers
  const home = await raw(PORT, '/');
  const csp = home.headers['content-security-policy'] || '';
  if (!/default-src 'self'/.test(csp) || !/script-src 'self'(;|$)/.test(csp) || !/frame-ancestors 'none'/.test(csp) || /unsafe-(inline|eval)/.test(csp)) fail('strict CSP: ' + csp);
  if (home.headers['x-frame-options'] !== 'DENY' || home.headers['x-content-type-options'] !== 'nosniff' || home.headers['referrer-policy'] !== 'no-referrer' || !home.headers['permissions-policy']) fail('security headers');
  if (home.headers['strict-transport-security']) fail('no HSTS on plain http');
  console.log('ok  security headers (strict CSP, no framing, nosniff, no referrer)');

  // static files: no way out of public/, no dotfiles, no sneaky encodings
  for (const p of ['/../server/index.js', '/%2e%2e/server/index.js', '/..%2fserver%2findex.js', '/%2e%2e%2f%2e%2e%2fetc%2fpasswd', '/.git/config', '/sounds/../../package.json', '/foo%00.js', '/%E0%A4%A']) {
    const r = await raw(PORT, p);
    if (r.status === 200 || /require\(|"scripts"|root:/.test(r.body || '')) fail('must not serve ' + p + ' (' + r.status + ')');
  }
  if ((await raw(PORT, '/' + 'a'.repeat(600))).status !== 414) fail('very long paths are refused');
  if ((await raw(PORT, '/', {}, 'PUT')).status !== 405) fail('only GET/HEAD/POST');
  console.log('ok  static files: no path traversal, no dotfiles, odd methods and huge paths refused');

  // POSTs must be JSON (a form on another site can't send JSON without asking first)
  const form = await raw(PORT, '/api/me/name', { 'Content-Type': 'application/x-www-form-urlencoded' }, 'POST', 'name=x');
  if (form.status !== 415) fail('form posts are refused: ' + form.status);
  const cross = await raw(PORT, '/api/me/name', { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, 'POST', '{"name":"x"}');
  if (cross.status !== 403) fail('cross-site posts are refused: ' + cross.status);
  const big = await raw(PORT, '/api/me/name', { 'Content-Type': 'application/json' }, 'POST', JSON.stringify({ name: 'x'.repeat(5000) }));
  if (big.status === 200) fail('oversized bodies are refused');
  console.log('ok  POSTs: JSON only, same site only, small bodies only');

  // player text is cleaned: no invisible/bidi/control characters; look-alike full-width letters normalised
  const nm = await client(PORT, { nm: '‮Ｂｏｂ​\u0007⁦', seed: 'names', lname: 'Party\u0000‮ Time' });
  const row = nm.last.welcome.roster[0];
  if (row[1] !== 'Bob' || nm.last.welcome.title !== 'Party Time') fail('names cleaned: ' + JSON.stringify(row[1]) + ' / ' + JSON.stringify(nm.last.welcome.title));
  const zalgo = await client(PORT, { nm: 'Ź̂̃̄̅a', seed: 'names2' });
  if (zalgo.last.welcome.roster[0][1] !== 'Z\u0301\u0302\u0303a'.normalize('NFKC')) fail('stacked accents are trimmed: ' + JSON.stringify(zalgo.last.welcome.roster[0][1]));
  console.log('ok  names and lobby names: normalised, invisible and control characters removed');

  // junk messages: ignored, and the server keeps going
  const junk = nm.ws;
  for (const m of ['[1,2,3]', 'null', '"x"', '{"t":5}', '{"t":"eat","i":{"length":1e9}}', '{"t":"p","x":"1e999","y":null}', '{"t":"eat","i":[1e300,-5,"x",null]}',
    '{"t":"vote","y":{"toString":1}}', '{"__proto__":{"t":"ready"}}', '{"t":"setup","mods":"9999999999"}', '{"t":"role","r":-1}', '{"t":"teststat","st":{"clearXp":999999}}',
    '{"t":"join","nm":{"a":1}}', '{"t":"emo","e":"constructor"}', '{"t":"grab","id":{}}', '{"t":"' + 'x'.repeat(1000) + '"}']) junk.send(m);
  await wait(300);
  const health = await (await fetch(`http://127.0.0.1:${PORT}/healthz`)).json();
  if (!health.ok || junk.readyState !== 1) fail('junk messages must not hurt the server');
  if (nm.msgs.some(m => m.t === 'xp')) fail('test hooks are off on a normal server');
  console.log('ok  malformed and hostile messages are ignored; test cheats are off');

  if (/\[ws\] message .* failed/.test(srv.out)) fail('a junk message hit a code path that threw: ' + srv.out.split('\n').filter(l => /failed/.test(l)).join(' | '));
  // opening mazes is limited per address
  let refused = 0;
  for (let i = 0; i < 16; i++) { const c = await client(PORT, { nm: 'm' + i, seed: 'spam' + i }); if (c.last.error) refused++; c.ws.close(); }
  if (refused < 1) fail('opening lots of mazes from one address is limited');
  console.log('ok  one address can’t open endless mazes (' + refused + ' refused)');

  // API rate limit (the page itself isn't limited)
  let limited = 0;
  for (let i = 0; i < 260; i++) if ((await raw(PORT, '/api/info')).status === 429) limited++;
  if (!limited || (await raw(PORT, '/')).status !== 200) fail('API requests are rate limited per address');
  console.log('ok  API requests are rate limited per address');

  // sign-ins are rate limited per address too
  let authLimited = 0;
  for (let i = 0; i < 45; i++) if ((await raw(PORT, '/auth/passkey/login-options', { 'Content-Type': 'application/json', Origin: `http://localhost:${PORT}`, Host: `localhost:${PORT}` }, 'POST', '{}')).status === 429) authLimited++;
  if (!authLimited) fail('sign-in requests are rate limited per address');
  console.log('ok  sign-in requests are rate limited per address');

  // ---------- where passkeys are allowed ----------
  const pk = (port, origin, host, extra = {}) => raw(port, '/auth/passkey/login-options', Object.assign({ 'Content-Type': 'application/json', Origin: origin, Host: host }, extra), 'POST', '{}');
  const srvB = await start(PORT2 + 4, { DATA_DIR: DATA2 + '-b' });
  const P = PORT2 + 4;
  if ((await pk(P, `http://localhost:${P}`, `localhost:${P}`)).status !== 200) fail('localhost may use passkeys');
  if ((await pk(P, 'https://maze.example.com', 'maze.example.com')).status !== 200) fail('an HTTPS domain may use passkeys');
  const rpOf = async (o, h) => { const r = await pk(P, o, h); return r.status === 200 ? JSON.parse(r.body).rpId : r.status + ' ' + JSON.parse(r.body).error; };
  if (await rpOf('https://maze.example.com', 'maze.example.com') !== 'maze.example.com') fail('the RP ID is the page’s domain');
  for (const [o, h, why] of [['http://maze.example.com', 'maze.example.com', 'plain http'], ['https://192.168.1.10:8080', '192.168.1.10:8080', 'an IP address'], ['https://[::1]:8080', '[::1]:8080', 'an IPv6 address'],
    ['https://evil.example', 'maze.example.com', 'an Origin that isn’t this server'], ['https://maze.example.com', 'evil.example/x?', 'a junk Host header'], ['null', `localhost:${P}`, 'a null Origin']]) {
    const r = await pk(P, o, h); if (r.status !== 400 && r.status !== 403) fail('passkeys refused for ' + why + ' (' + r.status + ')');
  }
  srvB.kill();
  const srvC = await start(PORT2 + 5, { DATA_DIR: DATA2 + '-c', PUBLIC_URL: 'https://maze.example.com', RP_ID: 'example.com' });
  const C = PORT2 + 5;
  const pinned = await pk(C, 'https://other.example.com', 'other.example.com');
  if (pinned.status !== 400 || !/maze\.example\.com/.test(JSON.parse(pinned.body).error)) fail('PUBLIC_URL pins the address passkeys work at');
  const okPinned = await pk(C, 'https://maze.example.com', 'anything');
  if (okPinned.status !== 200 || JSON.parse(okPinned.body).rpId !== 'example.com') fail('PUBLIC_URL + RP_ID: ' + okPinned.body);
  // signed in on the LAN address (where passkeys can't work), a player can carry the account over to the HTTPS one
  const cBase = `http://127.0.0.1:${C}`, cOrigin = 'https://maze.example.com';
  const acct = await signUp(cBase, 'Lan', new SoftKey(cOrigin), { origin: cOrigin });
  if (acct.status !== 200 || !acct.setCookie.some(c => /mm_session=.*; Secure/.test(c))) fail('a sign-in from an https page gets a Secure cookie: ' + JSON.stringify(acct.setCookie));
  if ((await (await fetch(cBase + '/api/info')).json()).secureUrl !== cOrigin) fail('the game knows its HTTPS address');
  if ((await kpost(cBase, '/api/me/link', {}, {})).status !== 401) fail('moving needs a sign-in');
  const mv = await kpost(cBase, '/api/me/link', {}, { cookie: acct.cookie });
  const mvTok = /^https:\/\/maze\.example\.com\/#signin=([\w-]+)$/.exec(mv.json.url || '');
  if (mv.status !== 200 || !mvTok) fail('a signed-in player gets a link to the HTTPS address: ' + JSON.stringify(mv.json));
  const there = await kpost(cBase, '/auth/link', { token: mvTok[1] }, { origin: cOrigin });
  if (there.status !== 200 || there.json.user.name !== 'Lan' || !there.cookie) fail('the link signs in at the HTTPS address');
  srvC.kill();
  const srvD = await start(PORT2 + 6, { DATA_DIR: DATA2 + '-d', PUBLIC_URL: 'http://10.0.0.5:8080' });
  if (!/passkey accounts only work on an https/.test(srvD.out)) fail('a plain-http PUBLIC_URL gets a warning');
  srvD.kill();
  console.log('ok  passkeys: HTTPS domains and localhost only, never IPs or another site; PUBLIC_URL pins the address, RP_ID the domain');

  // ---------- upgrading from Discord login ----------
  // an old database (Discord accounts, a signed-in browser) and the old container settings
  fs.mkdirSync(DATA2, { recursive: true });
  const old = new DatabaseSync(path.join(DATA2, 'munch-maze.db')), t = Date.now(), oldTok = 'old-discord-session';
  old.exec(`CREATE TABLE accounts (uid INTEGER PRIMARY KEY AUTOINCREMENT, discord_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, created INTEGER NOT NULL, last_login INTEGER NOT NULL);
    CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, uid INTEGER NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE, expires INTEGER NOT NULL);`);
  old.prepare('INSERT INTO accounts (discord_id, name, name_key, created, last_login) VALUES (?, ?, ?, ?, ?)').run('100000000000000001', 'Owner', 'owner', t, t);
  old.prepare('INSERT INTO accounts (discord_id, name, name_key, created, last_login) VALUES (?, ?, ?, ?, ?)').run('100000000000000002', 'Pal', 'pal', t, t);
  old.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(crypto.createHash('sha256').update(oldTok).digest('hex'), 2, t + 864e5);
  old.close();
  const hookFile = path.join(DATA2, 'webhook'), HOOK = 'https://discord.com/api/webhooks/123456789/' + SECRET;
  fs.writeFileSync(hookFile, HOOK + '\n');
  const s2 = await start(PORT2, { DATA_DIR: DATA2, ADMIN_DISCORD_IDS: '100000000000000001', DISCORD_CLIENT_ID: '424242', DISCORD_CLIENT_SECRET: 'app-secret-0123456789abcdefXYZ',
    DISCORD_WEBHOOK_URL_FILE: hookFile, PUBLIC_URL: `http://localhost:${PORT2}` });
  if (!/upgraded for passkeys/.test(s2.out) || !/carried over from ADMIN_DISCORD_IDS: account #1/.test(s2.out)) fail('the upgrade is logged: ' + s2.out);
  if (!/DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, ADMIN_DISCORD_IDS are no longer used/.test(s2.out)) fail('old Discord settings get a warning');
  if (s2.out.includes('app-secret-0123456789abcdefXYZ') || s2.out.includes(SECRET)) fail('secrets are never logged');
  const backup = path.join(DATA2, 'munch-maze.db.before-passkeys');
  if (!fs.existsSync(backup) || (fs.statSync(backup).mode & 0o077)) fail('the old database is copied, readable by the server user only');
  const meOld = await (await fetch(`http://127.0.0.1:${PORT2}/api/me`, { headers: { Cookie: 'mm_session=' + oldTok } })).json();
  if (!meOld.user || meOld.user.name !== 'Pal' || meOld.user.passkeys !== 0) fail('a browser signed in with Discord stays signed in, to add a passkey: ' + JSON.stringify(meOld));
  if ((await raw(PORT2, '/auth/discord')).status !== 404) fail('no Discord login route');
  // the admin has no passkey yet: the log has a one-time link to get in
  const link = /\[admin\] Account #1 \(Owner\) is an admin with no passkey yet[\s\S]*?\n\[admin\]\s+(\S+)#signin=([\w-]+)/.exec(s2.out);
  if (!link || link[1] !== `http://localhost:${PORT2}/`) fail('a sign-in link for the admin is logged: ' + s2.out);
  const use = (tok, origin = `http://localhost:${PORT2}`) => raw(PORT2, '/auth/link', { 'Content-Type': 'application/json', Origin: origin, Host: `localhost:${PORT2}` }, 'POST', JSON.stringify({ token: tok }));
  if ((await use(link[2], 'https://evil.example')).status !== 403) fail('another site can’t spend a sign-in link');
  const signed = await use(link[2]);
  const cookie = String(signed.headers['set-cookie'] || '').match(/mm_session=[^;]+/);
  if (signed.status !== 200 || !cookie || !JSON.parse(signed.body).user.admin) fail('the logged link signs the admin in: ' + signed.status + ' ' + signed.body);
  if ((await use(link[2])).status !== 400) fail('the logged link works once');
  const adm = await raw(PORT2, '/api/admin/state', { Cookie: cookie[0] });
  if (adm.status !== 200 || adm.body.includes(SECRET) || !JSON.parse(adm.body).settings.webhookSet) fail('admin page works, webhook (read from a file) set but masked: ' + adm.status);
  for (const p of ['/api/me', '/api/info', '/', '/admin.html']) { const r = await raw(PORT2, p, { Cookie: cookie[0] }); if ((r.body || '').includes(SECRET)) fail('secret leaked in ' + p); }
  await new Promise(r => { s2.on('exit', r); s2.kill(); });
  // once the admin has a passkey, no more links in the log
  const withKey = DB.open(path.join(DATA2, 'munch-maze.db'));
  withKey.addCredential(1, { id: 'k1', jwk: { kty: 'EC' }, alg: -7, signCount: 0 }); withKey.close();
  const s3 = await start(PORT2 + 2, { DATA_DIR: DATA2 });
  if (/#signin=/.test(s3.out) || /upgraded/.test(s3.out)) fail('no sign-in link (or second upgrade) once the admin has a passkey');
  console.log('ok  upgrade from Discord: accounts and sessions kept, old DB copied, admins carried over with a one-time link in the log, old settings flagged, secrets never logged or served');

  done(0);
})().catch(e => fail(e.stack || e.message));
