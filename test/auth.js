'use strict';
/* Passkey accounts end to end, with software passkeys: creating an account claims the name,
   session cookie, signing in again, adding a passkey, forged and replayed answers, the HTTPS rule,
   reserved names for guests, renaming, the admin page (ADMIN_ACCOUNTS), one-time sign-in links,
   signing out, and the one-off import of an old scores.json into the database. */
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { SoftKey, post: kpost, signUp, signIn, addPasskey, as } = require('./softkey.js');

const PORT = 18000 + Math.floor(Math.random() * 900), FAKE = PORT + 1000;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-auth-'));
const base = `http://localhost:${PORT}`;
let srv, fake, out = '';
const fail = msg => { console.error('FAIL:', msg); cleanup(1); };
function cleanup(code) { try { srv.kill(); } catch (e) { /* ignore */ } try { fake.close(); } catch (e) { /* ignore */ } fs.rmSync(DATA, { recursive: true, force: true }); process.exit(code); }
setTimeout(() => fail('timed out'), 30000);

// a stand-in for a Discord channel webhook (announcements still go to Discord)
const hooks = [];
fake = http.createServer((req, res) => {
  let body = ''; req.on('data', c => body += c); req.on('end', () => {
    if (req.url.startsWith('/api/webhooks/')) { hooks.push(JSON.parse(body)); res.writeHead(204); res.end(); return; }
    res.writeHead(404); res.end();
  });
}).listen(FAKE);

const get = (p, cookie) => fetch(base + p, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
const post = (p, cookie, body, origin = base) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie || '', Origin: origin }, body: JSON.stringify(body || {}) });
function wsJoin(nm, cookie) {
  return new Promise(res => {
    const ws = new WebSocket(`ws://localhost:${PORT}/ws`, cookie ? { headers: { Cookie: cookie } } : undefined);
    ws.onopen = () => ws.send(JSON.stringify({ t: 'join', nm, tok: nm + Math.random() }));
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.t === 'welcome' || m.t === 'error') { res(m); ws.close(); } };
  });
}

(async () => {
  fs.writeFileSync(path.join(DATA, 'scores.json'), JSON.stringify([{ n: 'Oldtimer', sc: 1234, lv: 4 }, { n: 'oldtimer', sc: 50, lv: 1 }]));
  srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ADMIN_ACCOUNTS: '1', TEST_HOOKS: '1', TRUST_PROXY: 'true' }, stdio: ['ignore', 'pipe', 'inherit'] });
  srv.stdout.on('data', d => { out += d; });
  await new Promise(r => { const t = setInterval(() => { if (/listening/.test(out)) { clearInterval(t); r(); } }, 30); });

  // old scores.json moved into the database
  const sc = await (await get('/api/scores')).json();
  if (sc.length !== 1 || sc[0].n !== 'Oldtimer' || sc[0].sc !== 1234 || sc[0].reg) fail('scores.json should be imported into the database once: ' + JSON.stringify(sc));
  if (!fs.existsSync(path.join(DATA, 'munch-maze.db')) || fs.existsSync(path.join(DATA, 'scores.json'))) fail('scores now live in munch-maze.db; the old file is set aside');
  console.log('ok  scores live in munch-maze.db (old scores.json imported)');

  if (JSON.stringify(await (await get('/api/me')).json()) !== '{"user":null}') fail('/api/me signed out');
  if ((await get('/auth/discord')).status !== 404) fail('the Discord login route is gone');

  // passkeys need HTTPS with a domain name, or localhost
  as('10.0.0.1');
  const ipBase = `http://127.0.0.1:${PORT}`;
  const onIp = await kpost(ipBase, '/auth/passkey/register-options', { name: 'Alice' });
  if (onIp.status !== 400 || !/HTTPS/.test(onIp.json.error)) fail('plain http on an IP address can’t make passkeys: ' + JSON.stringify(onIp));
  const noOrigin = await fetch(base + '/auth/passkey/login-options', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  if (noOrigin.status !== 400) fail('passkey requests need an Origin');
  if ((await kpost(base, '/auth/passkey/login-options', {}, { origin: 'https://evil.example' })).status !== 403) fail('another site can’t ask for a passkey challenge');
  console.log('ok  passkeys only on HTTPS/localhost, same-site, with an Origin');

  // create an account: the passkey claims the name and signs this browser in
  as('10.0.0.2');
  if ((await kpost(base, '/auth/passkey/register-options', { name: '   ' })).status !== 400) fail('an account needs a name');
  const al = await signUp(base, 'Alice');
  if (al.status !== 200 || !al.json.created || !al.cookie || al.json.user.name !== 'Alice' || al.json.user.uid !== 1 || al.json.user.passkeys !== 1 || !al.json.user.admin) fail('create account: ' + JSON.stringify(al.json));
  if (!al.setCookie.some(c => /mm_session=.*HttpOnly.*SameSite=Lax/.test(c))) fail('session cookie must be HttpOnly + SameSite');
  const me = await (await get('/api/me', al.cookie)).json();
  if (!me.user || me.user.name !== 'Alice') fail('signed in as Alice: ' + JSON.stringify(me));
  if ((await signUp(base, 'ALICE')).status !== 409) fail('a second account can’t claim the same name');
  console.log('ok  Create account makes a passkey, claims “Alice” and signs in');

  // the register challenge works once
  as('10.0.0.3');
  const o1 = await kpost(base, '/auth/passkey/register-options', { name: 'Replay' }), k1 = new SoftKey(base), ans = k1.create(o1.json);
  if ((await kpost(base, '/auth/passkey/register', ans)).status !== 200) fail('register Replay');
  if ((await kpost(base, '/auth/passkey/register', ans)).status !== 400) fail('a register answer can’t be replayed');
  // a passkey made for another site (wrong origin in its answer) is refused
  const o2 = await kpost(base, '/auth/passkey/register-options', { name: 'Phish' });
  if ((await kpost(base, '/auth/passkey/register', new SoftKey('https://evil.example').create(o2.json))).status !== 400) fail('wrong origin inside the passkey answer');
  console.log('ok  register answers can’t be replayed or come from another site');

  // sign in again on a "second device", add a passkey, forged and replayed sign-ins
  as('10.0.0.4');
  const again = await signIn(base, al.key);
  if (again.status !== 200 || !again.cookie || again.cookie === al.cookie || again.json.user.uid !== 1) fail('sign in with the passkey: ' + JSON.stringify(again.json));
  if ((await signIn(base, al.key, { forge: true })).status !== 401) fail('a forged signature must be refused');
  if ((await signIn(base, new SoftKey(base))).status !== 404) fail('an unknown passkey can’t sign in');
  const lo = await kpost(base, '/auth/passkey/login-options'), signed = al.key.get(lo.json);
  if ((await kpost(base, '/auth/passkey/login', signed)).status !== 200) fail('sign in');
  if ((await kpost(base, '/auth/passkey/login', signed)).status !== 400) fail('a sign-in answer can’t be replayed');
  al.key.count -= 2;   // a copy of the key that’s behind: its counter goes backwards
  if ((await kpost(base, '/auth/passkey/login', al.key.get((await kpost(base, '/auth/passkey/login-options')).json))).status !== 401) fail('a passkey whose counter went backwards (a clone) is refused');
  al.key.count += 5;
  const ed = new SoftKey(base, 'ed25519'), add = await addPasskey(base, again.cookie, ed);
  if (add.status !== 200 || !add.json.added || add.json.user.passkeys !== 2) fail('add an Ed25519 passkey: ' + JSON.stringify(add.json));
  if (!add.options.excludeCredentials.some(c => c.id === al.key.id.toString('base64url'))) fail('adding a passkey lists the ones the account already has');
  if ((await signIn(base, ed)).json.user.name !== 'Alice') fail('the added passkey signs into the same account');
  console.log('ok  sign in again, add a second passkey (Ed25519); forged, unknown, replayed and cloned answers refused');

  // names: guests can't take a registered name; signed-in players play as their account name
  const guest = await wsJoin('alice');
  if (guest.t !== 'error' || guest.code !== 'name_reserved' || /Discord/.test(guest.msg)) fail('a guest must not use a registered name: ' + JSON.stringify(guest));
  const asAlice = await wsJoin('SomethingElse', al.cookie);
  if (asAlice.t !== 'welcome' || !asAlice.roster.some(r => r[1] === 'Alice')) fail('signed in, you play as your account name');
  console.log('ok  guests can’t use “Alice”; Alice plays as Alice whatever the name box says');

  // renaming
  as('10.0.0.5');
  const rn = await post('/api/me/name', al.cookie, { name: 'Alicia' });
  if (rn.status !== 200 || (await rn.json()).name !== 'Alicia') fail('rename');
  const bob = await signUp(base, 'Bob');
  if (bob.status !== 200) fail('Bob signs up');
  if ((await post('/api/me/name', bob.cookie, { name: 'ALICIA' })).status !== 409) fail('another account can’t take that name');
  if ((await post('/api/me/name', '', { name: 'Hacker' })).status !== 401) fail('renaming needs a sign-in');
  if ((await wsJoin('Alice')).t !== 'welcome') fail('the old name is free once Alice renames');
  if ((await wsJoin('alicia')).code !== 'name_reserved') fail('the new name is reserved');
  if ((await post('/api/me/name', bob.cookie, { name: 'Pwned' }, 'https://evil.example')).status !== 403) fail('cross-site rename must be refused');
  console.log('ok  rename to Alicia; Bob can’t take it; old name freed; cross-site requests refused');

  // admin page: only ADMIN_ACCOUNTS
  if ((await get('/api/admin/state', bob.cookie)).status !== 403) fail('non-admins get no admin state');
  const gate = await (await get('/api/admin/state', bob.cookie)).json();
  if (!gate.user || gate.user.uid !== bob.json.user.uid) fail('the admin gate says who you are signed in as');
  if ((await post('/api/admin/reset', bob.cookie, { which: 'all' })).status !== 403) fail('non-admins can’t reset scores');
  if ((await post('/api/admin/link', bob.cookie, { uid: 1 })).status !== 403) fail('non-admins can’t make sign-in links');
  const st = await (await get('/api/admin/state', al.cookie)).json();
  if (!st.settings || !Array.isArray(st.accounts) || st.accounts.length !== 3 || st.accounts.find(a => a.uid === 1).passkeys !== 2 || !st.accounts.find(a => a.uid === 1).admin) fail('admin state: ' + JSON.stringify(st).slice(0, 300));
  let r2 = await post('/api/admin/settings', al.cookie, { serverName: 'Jake’s Arcade', showLobby: false, webhookUrl: 'https://evil.example/hook' });
  if (r2.status !== 400) fail('only Discord webhook URLs are accepted');
  r2 = await post('/api/admin/settings', al.cookie, { serverName: 'Jake’s Arcade', showLobby: false, webhookUrl: `http://127.0.0.1:${FAKE}/api/webhooks/1/abc`, adminAccounts: String(bob.json.user.uid) });
  if (r2.status !== 200 || (await (await get('/api/info')).json()).name !== 'Jake’s Arcade') fail('settings apply live');
  if ((await get('/api/admin/state', bob.cookie)).status !== 403) fail('the settings form can’t make new admins');
  if ((await (await get('/api/games')).json()).length !== 0) fail('lobby list off when showLobby is off');
  await post('/api/admin/settings', al.cookie, { showLobby: true, testWebhook: true });
  await new Promise(r => setTimeout(r, 300));
  if (!hooks.length || !/connected/.test(hooks[0].content) || hooks[0].allowed_mentions.parse.length) fail('test webhook post (no pings allowed): ' + JSON.stringify(hooks));
  if ((await post('/api/admin/reserve', al.cookie, { name: 'Alicia' })).status !== 409) fail('can’t reserve a name a player owns');
  await post('/api/admin/reserve', al.cookie, { name: 'Moderator' });
  if ((await wsJoin('moderator')).code !== 'name_reserved') fail('reserved names are blocked for guests');
  if ((await post('/api/me/name', bob.cookie, { name: 'MODERATOR' })).status !== 409) fail('reserved names are blocked for accounts');
  if ((await signUp(base, 'moderator')).status !== 409) fail('reserved names can’t be claimed by a new account');
  const rn2 = await post('/api/admin/rename', al.cookie, { uid: bob.json.user.uid, name: 'Bobby' });
  if (rn2.status !== 200 || (await (await get('/api/me', bob.cookie)).json()).user.name !== 'Bobby') fail('admin can rename an account');
  if ((await post('/api/admin/reset', al.cookie, { which: 'all' })).status !== 200 || (await (await get('/api/scores')).json()).length) fail('reset all scores');
  // kick
  const kws = new WebSocket(`ws://localhost:${PORT}/ws`), kmsgs = [];
  await new Promise(res => { kws.onopen = () => kws.send(JSON.stringify({ t: 'join', nm: 'Pest', tok: 'pest-token' })); kws.onmessage = e => { const m = JSON.parse(e.data); kmsgs.push(m); if (m.t === 'welcome') res(); }; });
  const gid = kmsgs.find(m => m.t === 'welcome').gid;
  const kst = await (await get('/api/admin/state', al.cookie)).json(), kg = kst.games.find(g => g.id === gid);
  await post('/api/admin/kick', al.cookie, { game: gid, player: kg.players[0].id });
  await new Promise(r => setTimeout(r, 200));
  if (!kmsgs.some(m => m.t === 'kicked')) fail('kicked player is told');
  const back = await new Promise(res => { const w = new WebSocket(`ws://localhost:${PORT}/ws`); w.onopen = () => w.send(JSON.stringify({ t: 'join', nm: 'Pest', tok: 'pest-token', room: gid })); w.onmessage = e => { res(JSON.parse(e.data)); w.close(); }; });
  if (back.t !== 'error' || back.code !== 'kicked') fail('a kicked player can’t walk straight back in');
  console.log('ok  admin: ADMIN_ACCOUNTS only; live settings; webhook (Discord URLs only, no pings); reserve; rename; reset; kick');

  // one-time sign-in links (lost passkey): made by an admin, work once, then add a passkey
  as('10.0.0.6');
  const mk = await (await post('/api/admin/link', al.cookie, { uid: bob.json.user.uid })).json();
  const token = /^#signin=([\w-]+)$/.exec(mk.path || '');
  if (!token || mk.hours !== 24 || mk.name !== 'Bobby') fail('admin makes a sign-in link: ' + JSON.stringify(mk));
  if (out.includes(token[1])) fail('links made on the admin page are not logged');
  const used = await kpost(base, '/auth/link', { token: token[1] });
  if (used.status !== 200 || !used.cookie || used.json.user.name !== 'Bobby') fail('the link signs in: ' + JSON.stringify(used.json));
  if ((await kpost(base, '/auth/link', { token: token[1] })).status !== 400) fail('a sign-in link works once');
  if ((await kpost(base, '/auth/link', { token: 'x'.repeat(43) })).status !== 400) fail('made-up links do nothing');
  if ((await post('/api/me/link', used.cookie)).status !== 404) fail('no HTTPS address set, so nowhere to move to');
  const mk2 = await (await post('/api/admin/link', al.cookie, { uid: bob.json.user.uid })).json(), mk3 = await (await post('/api/admin/link', al.cookie, { uid: bob.json.user.uid })).json();
  if ((await kpost(base, '/auth/link', { token: mk2.path.slice(8) })).status !== 400 || (await kpost(base, '/auth/link', { token: mk3.path.slice(8) })).status !== 200) fail('a new link cancels the older one');
  if ((await addPasskey(base, used.cookie)).json.user.passkeys !== 2) fail('signed in by link, Bobby adds a passkey');
  console.log('ok  admin sign-in links: one use, newest only, not logged; then add a passkey');

  // sign out
  if ((await post('/auth/logout', al.cookie)).status !== 200) fail('logout');
  if ((await (await get('/api/me', al.cookie)).json()).user) fail('session should be gone after signing out');
  const after = await kpost(base, '/auth/passkey/register-options', {}, { cookie: al.cookie });
  if (after.status !== 400) fail('signed out, “add a passkey” can’t reach the old account');
  console.log('ok  signing out ends the session');

  // a few accounts per address per hour
  as('10.0.0.9');
  let made = 0, limited = 0;
  for (let i = 0; i < 12; i++) { const r = await signUp(base, 'Spam' + i); if (r.status === 429) limited++; else if (r.status === 200) made++; }
  if (made !== 10 || limited !== 2) fail(`account creation is limited per address (${made} made, ${limited} refused)`);
  as('10.0.0.10');
  if ((await signUp(base, 'Neighbour')).status !== 200) fail('the limit is per address');
  console.log('ok  account creation is limited per address');

  console.log('\nAll account tests passed.');
  cleanup(0);
})().catch(e => fail(e.stack || e.message));
