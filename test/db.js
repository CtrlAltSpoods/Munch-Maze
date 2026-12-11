'use strict';
/* Database rules: best score per player, passkey accounts, unique names, sessions, sign-in links,
   and upgrading a database from the Discord-login days. */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs'), os = require('os'), path = require('path');
const DB = require('../server/db.js');   // first: it loads node:sqlite without the "experimental" warning
const { DatabaseSync } = require('node:sqlite');
const db = DB.open(':memory:');

// scores: one entry per player, best kept; guests by name, accounts by uid
assert.ok(db.addScore({ n: 'Jake', sc: 500, lv: 3 }));
assert.ok(!db.addScore({ n: 'jake ', sc: 200, lv: 1 }), 'guest names match ignoring case and spaces');
assert.ok(db.addScore({ n: 'JAKE', sc: 900, lv: 5 }), 'a guest personal best replaces the old one');
assert.ok(!db.addScore({ n: 'Nobody', sc: 0, lv: 1 }), 'zero scores are not recorded');
assert.deepStrictEqual(db.topScores().map(s => [s.n, s.sc, s.reg]), [['JAKE', 900, false]]);
console.log('ok  scores: best run per guest name');

// accounts are made with a passkey and claim their name
const key = (id = crypto.randomBytes(8).toString('base64url')) => ({ id, jwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }, alg: -7, signCount: 0, transports: ['internal'] });
const a = db.createAccount('Sam', 'handle-a', key('cred-a'));
assert.ok(a.ok && a.uid > 0 && a.name === 'Sam');
assert.deepStrictEqual(db.createAccount('sAm', 'handle-x', key()), { ok: false, error: 'taken' }, 'names are unique ignoring case');
assert.deepStrictEqual(db.createAccount('  ', 'handle-y', key()), { ok: false, error: 'name' });
assert.strictEqual(db.credential('cred-a').uid, a.uid);
assert.strictEqual(db.passkeyCount(a.uid), 1);
const b = db.createAccount('Bea', 'handle-b', key());
assert.ok(b.ok && b.uid !== a.uid);
assert.throws(() => db.addCredential(b.uid, key('cred-a')), /UNIQUE/, 'a passkey belongs to one account');
db.addCredential(a.uid, key('cred-a2'));
assert.deepStrictEqual(db.credentials(a.uid).map(c => c.id), ['cred-a', 'cred-a2']);
assert.strictEqual(db.handleOf(a.uid), 'handle-a', 'the passkey user handle stays the same');
db.usedCredential('cred-a', 7, a.uid); assert.strictEqual(db.credential('cred-a').sign_count, 7);
assert.strictEqual(db.nameOwner('SAM'), a.uid, 'names are owned ignoring case');
assert.strictEqual(db.nameOwner('nobody'), 0);
db.reserveName('Staff'); assert.deepStrictEqual(db.createAccount('staff', 'h-s', key()), { ok: false, error: 'taken' }, 'reserved names can’t be claimed');
assert.strictEqual(db.passkeyCount(db.nameOwner('staff')), 0);
console.log('ok  accounts: made with a passkey, names unique, more passkeys can be added');

// renaming keeps scores linked to the account
assert.ok(db.addScore({ uid: a.uid, n: 'Sam', sc: 300, lv: 2 }));
assert.ok(!db.addScore({ uid: a.uid, n: 'Sam', sc: 100, lv: 1 }));
assert.deepStrictEqual(db.rename(b.uid, 'SAM'), { ok: false, error: 'taken' }, 'cannot take another account’s name');
assert.ok(db.rename(a.uid, 'Samwise').ok);
assert.strictEqual(db.nameOwner('sam'), 0, 'the old name is free again');
assert.strictEqual(db.nameOwner('samwise'), a.uid);
assert.ok(db.rename(a.uid, 'samwise').ok, 'changing just the capitals of your own name is fine');
const top = db.topScores();
assert.deepStrictEqual(top.map(s => [s.n, s.sc, s.reg]), [['JAKE', 900, false], ['samwise', 300, true]], 'account scores show the current name');
assert.ok(db.addScore({ uid: a.uid, n: 'samwise', sc: 950, lv: 6 }));
assert.strictEqual(db.topScores().filter(s => s.reg).length, 1, 'still one entry per account after renaming');
console.log('ok  renaming keeps scores on the account and frees the old name');

// sessions: token in the browser, only its hash here
const tok = db.newSession(a.uid);
assert.ok(/^[A-Za-z0-9_-]{43}$/.test(tok));
assert.strictEqual(db.sessionUser(tok).uid, a.uid);
assert.strictEqual(db.sessionUser(tok + 'x'), null);
assert.strictEqual(db.sessionUser(''), null);
db.endSession(tok);
assert.strictEqual(db.sessionUser(tok), null, 'signed out');
console.log('ok  sessions: create, look up, end');

// one-time sign-in links
const l1 = db.newSigninLink(b.uid), l2 = db.newSigninLink(b.uid);
assert.strictEqual(db.useSigninLink(l1), 0, 'a new link cancels the older one');
assert.strictEqual(db.useSigninLink(l2), b.uid);
assert.strictEqual(db.useSigninLink(l2), 0, 'links work once');
const l3 = db.newSigninLink(b.uid, -1);
assert.strictEqual(db.useSigninLink(l3), 0, 'expired links don’t work');
assert.strictEqual(db.useSigninLink({}), 0); assert.strictEqual(db.useSigninLink('x'.repeat(500)), 0);
console.log('ok  sign-in links: one use, newest only, expire');

// importing an old scores.json (only into an empty table)
const fresh = DB.open(':memory:');
assert.strictEqual(fresh.importLegacy([{ n: 'Old', sc: 40, lv: 1 }, { n: 'old', sc: 70, lv: 2 }, null]), 1);
assert.deepStrictEqual(fresh.topScores().map(s => [s.n, s.sc]), [['old', 70]]);
assert.strictEqual(fresh.importLegacy([{ n: 'Again', sc: 5 }]), 0, 'only imports once');
console.log('ok  old scores.json is imported once');

// time-limited boards, profiles, achievements, progress
const p = DB.open(':memory:');
const u = p.createAccount('Pro', 'h-pro', key());
assert.ok(p.addScore({ uid: u.uid, n: 'Pro', sc: 700, lv: 4, boards: ['week:2026-W45', 'day:2026-11-08'] }));
p.addScore({ n: 'Guest', sc: 800, lv: 5, boards: ['week:2026-W45'] });
assert.ok(!p.addScore({ uid: u.uid, n: 'Pro', sc: 600, lv: 3, boards: ['week:2026-W46'] }), 'not an all-time best...');
assert.deepStrictEqual(p.topScores(10, 'week:2026-W46').map(s => [s.n, s.sc]), [['Pro', 600]], '...but it still counts for a new week');
assert.deepStrictEqual(p.topScores(10, 'week:2026-W45').map(s => [s.n, s.sc, s.reg]), [['Guest', 800, false], ['Pro', 700, true]]);
assert.deepStrictEqual(p.topScores(10, 'day:2026-11-08').map(s => s.n), ['Pro']);
assert.strictEqual(p.topScore(), 800);
p.recordGame(u.uid, { sc: 700, lv: 4, model: 'shark' }); p.recordGame(u.uid, { sc: 100, lv: 1, model: 'shark' }); p.recordGame(u.uid, { sc: 50, lv: 1, model: 'bear' });
assert.ok(p.award(u.uid, 'first')); assert.ok(!p.award(u.uid, 'first'), 'an achievement is earned once'); assert.ok(!p.award(0, 'first'), 'guests earn nothing');
p.setProgress(u.uid, 6, 7); p.setProgress(u.uid, 3, 4);
const pr = p.profile(u.uid);
assert.deepStrictEqual([pr.games, pr.best, pr.bestLevel, pr.cleared, pr.fav, pr.achievements.map(a => a.id)], [3, 700, 7, 6, 'shark', ['first']]);
p.reserveName('Admin'); assert.strictEqual(p.nameOwner('admin'), -1, 'reserved names are owned by nobody'); p.unreserveName('ADMIN'); assert.strictEqual(p.nameOwner('admin'), 0);
p.resetScores('week'); assert.strictEqual(p.topScores(10, 'week:2026-W45').length, 0); assert.strictEqual(p.topScores(10, 'day:2026-11-08').length, 1);
console.log('ok  weekly/daily boards, profiles, achievements, progress, reserved names');

// upgrading a database from the Discord days: accounts, scores, XP, achievements and sessions stay
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-upgrade-')), file = path.join(dir, 'munch-maze.db');
  const old = new DatabaseSync(file), now = Date.now();
  old.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE accounts (uid INTEGER PRIMARY KEY AUTOINCREMENT, discord_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
      created INTEGER NOT NULL, last_login INTEGER NOT NULL, games INTEGER NOT NULL DEFAULT 0, best_score INTEGER NOT NULL DEFAULT 0,
      best_level INTEGER NOT NULL DEFAULT 0, cleared INTEGER NOT NULL DEFAULT 0, models TEXT NOT NULL DEFAULT '{}', xp INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, uid INTEGER NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE, expires INTEGER NOT NULL);
    CREATE TABLE scores (pkey TEXT PRIMARY KEY, uid INTEGER REFERENCES accounts(uid) ON DELETE SET NULL, name TEXT NOT NULL, score INTEGER NOT NULL, level INTEGER NOT NULL, seed TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL);
    CREATE TABLE achievements (uid INTEGER NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE, aid TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, aid));
    CREATE TABLE settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);`);
  old.prepare('INSERT INTO accounts (discord_id, name, name_key, created, last_login, xp, cleared) VALUES (?, ?, ?, ?, ?, ?, ?)').run('100000000000000001', 'Owner', 'owner', now, now, 4321, 12);
  old.prepare('INSERT INTO accounts (discord_id, name, name_key, created, last_login) VALUES (?, ?, ?, ?, ?)').run('100000000000000002', 'Pal', 'pal', now, now);
  old.prepare('INSERT INTO scores (pkey, uid, name, score, level, at) VALUES (?, ?, ?, ?, ?, ?)').run('u:1', 1, 'Owner', 9000, 9, now);
  old.prepare('INSERT INTO achievements VALUES (?, ?, ?)').run(1, 'first', now);
  const tokOld = 'old-session-token';
  old.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(crypto.createHash('sha256').update(tokOld).digest('hex'), 1, now + 864e5);
  old.close();

  const up = DB.open(file, { legacyAdmins: ['100000000000000001', 'junk'] });
  assert.deepStrictEqual(up.upgraded, { backup: file + '.before-passkeys', admins: [1], accounts: 2 });
  assert.ok(fs.existsSync(file + '.before-passkeys'), 'the old database is copied first');
  const cols = new DatabaseSync(file).prepare('PRAGMA table_info(accounts)').all().map(c => c.name);
  assert.ok(!cols.includes('discord_id') && cols.includes('handle'), 'the Discord id column is gone');
  assert.strictEqual(up.sessionUser(tokOld).name, 'Owner', 'people still signed in stay signed in (so they can add a passkey)');
  const pr2 = up.profile(1);
  assert.deepStrictEqual([pr2.name, pr2.xp, pr2.cleared, pr2.achievements.map(x => x.id)], ['Owner', 4321, 12, ['first']]);
  assert.deepStrictEqual(up.topScores().map(s => [s.n, s.sc, s.uid]), [['Owner', 9000, 1]]);
  assert.strictEqual(up.getSetting('adminAccounts'), '1', 'Discord admins carried over as account numbers');
  assert.strictEqual(up.passkeyCount(1), 0);
  assert.ok(up.handleOf(1), 'old accounts get a passkey handle when they add their first passkey');
  const c = up.createAccount('Newbie', 'h-new', key());
  assert.strictEqual(c.uid, 3, 'new account numbers carry on from the old ones');
  assert.deepStrictEqual(up.createAccount('owner', 'h-o', key()), { ok: false, error: 'taken' }, 'old accounts keep their names');
  up.close();
  const again2 = DB.open(file, { legacyAdmins: ['100000000000000002'] });
  assert.strictEqual(again2.upgraded, null, 'the upgrade runs once');
  assert.strictEqual(again2.getSetting('adminAccounts'), '1');
  // foreign keys still work: deleting an account takes its passkeys and sessions with it
  again2.close();
  const raw = new DatabaseSync(file); raw.exec('PRAGMA foreign_keys = ON'); raw.prepare('DELETE FROM accounts WHERE uid = 3').run();
  assert.strictEqual(raw.prepare('SELECT COUNT(*) AS n FROM credentials WHERE uid = 3').get().n, 0);
  assert.deepStrictEqual(raw.prepare('PRAGMA foreign_key_check').all(), []);
  raw.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('ok  upgrading a Discord-era database keeps everything, copies the old file, carries admins over');

console.log('\nAll database tests passed.');
