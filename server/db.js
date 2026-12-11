'use strict';
/* Storage in one SQLite file (data/munch-maze.db), using node:sqlite, built into Node 22.
   Tables:
     accounts     one row per account: our own uid (the "#12" players see) and the name they
                  have chosen (unique, ignoring case and repeated spaces).
     credentials  passkeys: the public key of each one, never anything secret.
     sessions     signed-in browsers. Only a SHA-256 hash of each session token is kept.
     signin_links one-time sign-in links made on the admin page (hashed, short-lived).
     scores       the high-score table, best run per player: registered players by uid
                  (so renaming keeps their scores), guests by name.
   No passwords are stored anywhere: accounts are created and signed into with passkeys. */

// node:sqlite prints an "experimental" warning when first loaded; it's stable enough for this.
const emit = process.emitWarning;
process.emitWarning = function (w, ...rest) { if (/sqlite/i.test(String((w && w.message) || w))) return; return emit.call(process, w, ...rest); };
const { DatabaseSync } = require('node:sqlite');
process.emitWarning = emit;
const crypto = require('crypto');
const Scores = require('./scores.js');

const SESSION_DAYS = 30;
const LINK_HOURS = 24;
const nameKey = Scores.nameKey;
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');

const ACCOUNTS_TABLE = name => `CREATE TABLE IF NOT EXISTS ${name} (
      uid        INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      name_key   TEXT NOT NULL UNIQUE,
      handle     TEXT UNIQUE,                -- the passkey "user handle": random, so it says nothing about the player
      created    INTEGER NOT NULL,
      last_login INTEGER NOT NULL,
      games      INTEGER NOT NULL DEFAULT 0,
      best_score INTEGER NOT NULL DEFAULT 0,
      best_level INTEGER NOT NULL DEFAULT 0,
      cleared    INTEGER NOT NULL DEFAULT 0,
      models     TEXT NOT NULL DEFAULT '{}',
      xp         INTEGER NOT NULL DEFAULT 0
    )`;

/** Open (or create) the database. `legacyAdmins`: Discord ids that were admins before passkeys,
    carried over as account numbers when an older database is upgraded. */
function open(file, { legacyAdmins = [] } = {}) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    ${ACCOUNTS_TABLE('accounts')};
    CREATE TABLE IF NOT EXISTS credentials (
      id         TEXT PRIMARY KEY,           -- credential id (base64url)
      uid        INTEGER NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
      jwk        TEXT NOT NULL,              -- public key
      alg        INTEGER NOT NULL,
      sign_count INTEGER NOT NULL DEFAULT 0,
      transports TEXT,
      created    INTEGER NOT NULL,
      last_used  INTEGER
    );
    CREATE INDEX IF NOT EXISTS credentials_uid ON credentials(uid);
    CREATE TABLE IF NOT EXISTS signin_links (
      token_hash TEXT PRIMARY KEY,
      uid        INTEGER NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
      expires    INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      uid        INTEGER NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
      expires    INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS scores (
      pkey  TEXT PRIMARY KEY,          -- 'u:<uid>' for accounts, 'g:<name key>' for guests
      uid   INTEGER REFERENCES accounts(uid) ON DELETE SET NULL,
      name  TEXT NOT NULL,             -- the name used for that run (accounts show their current name)
      score INTEGER NOT NULL,
      level INTEGER NOT NULL,
      seed  TEXT NOT NULL DEFAULT '',
      at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS scores_by_score ON scores(score DESC);
    -- time-limited leaderboards: board = 'week:2026-W45' or 'day:2026-11-08' (the daily maze)
    CREATE TABLE IF NOT EXISTS boards (
      board TEXT NOT NULL, pkey TEXT NOT NULL, uid INTEGER, name TEXT NOT NULL,
      score INTEGER NOT NULL, level INTEGER NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (board, pkey)
    );
    CREATE TABLE IF NOT EXISTS achievements (
      uid INTEGER NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
      aid TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (uid, aid)
    );
    -- names nobody may use (set from the admin page)
    CREATE TABLE IF NOT EXISTS reserved (name_key TEXT PRIMARY KEY, name TEXT NOT NULL, at INTEGER NOT NULL);
    -- settings changed from the admin page (override the container's environment)
    CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    -- daily / weekly challenge progress: period = 'day:2026-11-08' or 'week:2026-W45'
    CREATE TABLE IF NOT EXISTS progress (
      uid INTEGER NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
      period TEXT NOT NULL, cid TEXT NOT NULL, value INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (uid, period, cid)
    );
  `);
  // profile columns, added to databases made by earlier versions
  const cols = new Set(db.prepare('PRAGMA table_info(accounts)').all().map(c => c.name));
  for (const [c, def] of [['games', 'INTEGER NOT NULL DEFAULT 0'], ['best_score', 'INTEGER NOT NULL DEFAULT 0'], ['best_level', 'INTEGER NOT NULL DEFAULT 0'],
    ['cleared', 'INTEGER NOT NULL DEFAULT 0'], ['models', "TEXT NOT NULL DEFAULT '{}'"], ['xp', 'INTEGER NOT NULL DEFAULT 0']]) if (!cols.has(c)) db.exec(`ALTER TABLE accounts ADD COLUMN ${c} ${def}`);
  const upgraded = cols.has('discord_id') ? dropDiscord(db, file, legacyAdmins) : null;

  // which challenge modifiers a run used (a badge on the scoreboards)
  for (const t of ['scores', 'boards']) if (!db.prepare(`PRAGMA table_info(${t})`).all().some(c => c.name === 'mods')) db.exec(`ALTER TABLE ${t} ADD COLUMN mods INTEGER NOT NULL DEFAULT 0`);

  const q = {
    best: db.prepare('SELECT score FROM scores WHERE pkey = ?'),
    upsert: db.prepare(`INSERT INTO scores (pkey, uid, name, score, level, seed, at, mods) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pkey) DO UPDATE SET name = excluded.name, score = excluded.score, level = excluded.level, seed = excluded.seed, at = excluded.at, mods = excluded.mods
      WHERE excluded.score > scores.score`),
    top: db.prepare(`SELECT COALESCE(a.name, s.name) AS n, s.score AS sc, s.level AS lv, s.uid IS NOT NULL AS reg
      FROM scores s LEFT JOIN accounts a ON a.uid = s.uid ORDER BY s.score DESC, s.at ASC LIMIT ?`),
    count: db.prepare('SELECT COUNT(*) AS n FROM scores'),
    byUid: db.prepare('SELECT uid, name FROM accounts WHERE uid = ?'),
    byKey: db.prepare('SELECT uid FROM accounts WHERE name_key = ?'),
    create: db.prepare('INSERT INTO accounts (name, name_key, handle, created, last_login) VALUES (?, ?, ?, ?, ?)'),
    touch: db.prepare('UPDATE accounts SET last_login = ? WHERE uid = ?'),
    rename: db.prepare('UPDATE accounts SET name = ?, name_key = ? WHERE uid = ?'),
    handle: db.prepare('SELECT handle FROM accounts WHERE uid = ?'),
    setHandle: db.prepare('UPDATE accounts SET handle = ? WHERE uid = ? AND handle IS NULL'),
    creds: db.prepare('SELECT id, transports FROM credentials WHERE uid = ? ORDER BY created'),
    credCount: db.prepare('SELECT COUNT(*) AS n FROM credentials WHERE uid = ?'),
    cred: db.prepare('SELECT * FROM credentials WHERE id = ?'),
    addCred: db.prepare('INSERT INTO credentials (id, uid, jwk, alg, sign_count, transports, created) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    useCred: db.prepare('UPDATE credentials SET sign_count = ?, last_used = ? WHERE id = ?'),
    newLink: db.prepare('INSERT INTO signin_links (token_hash, uid, expires) VALUES (?, ?, ?)'),
    dropLinks: db.prepare('DELETE FROM signin_links WHERE uid = ?'),
    link: db.prepare('SELECT uid FROM signin_links WHERE token_hash = ? AND expires > ?'),
    useLink: db.prepare('DELETE FROM signin_links WHERE token_hash = ?'),
    purgeLinks: db.prepare('DELETE FROM signin_links WHERE expires <= ?'),
    newSession: db.prepare('INSERT INTO sessions (token_hash, uid, expires) VALUES (?, ?, ?)'),
    session: db.prepare('SELECT a.uid, a.name FROM sessions s JOIN accounts a ON a.uid = s.uid WHERE s.token_hash = ? AND s.expires > ?'),
    endSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    purge: db.prepare('DELETE FROM sessions WHERE expires <= ?'),
    boardBest: db.prepare('SELECT score FROM boards WHERE board = ? AND pkey = ?'),
    boardUpsert: db.prepare(`INSERT INTO boards (board, pkey, uid, name, score, level, at, mods) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(board, pkey) DO UPDATE SET name = excluded.name, score = excluded.score, level = excluded.level, at = excluded.at, mods = excluded.mods WHERE excluded.score > boards.score`),
    boardTop: db.prepare(`SELECT COALESCE(a.name, b.name) AS n, b.score AS sc, b.level AS lv, b.uid AS uid, b.mods AS mods
      FROM boards b LEFT JOIN accounts a ON a.uid = b.uid WHERE b.board = ? ORDER BY b.score DESC, b.at ASC LIMIT ?`),
    topAll: db.prepare(`SELECT COALESCE(a.name, s.name) AS n, s.score AS sc, s.level AS lv, s.uid AS uid, s.mods AS mods
      FROM scores s LEFT JOIN accounts a ON a.uid = s.uid ORDER BY s.score DESC, s.at ASC LIMIT ?`),
    topUid: db.prepare(`SELECT s.uid AS uid FROM scores s ORDER BY s.score DESC, s.at ASC LIMIT ?`),
    profile: db.prepare('SELECT uid, name, created, games, best_score, best_level, cleared, models FROM accounts WHERE uid = ?'),
    gamePlayed: db.prepare('UPDATE accounts SET games = games + 1, best_score = MAX(best_score, ?), best_level = MAX(best_level, ?), models = ? WHERE uid = ?'),
    setProgress: db.prepare('UPDATE accounts SET cleared = MAX(cleared, ?), best_level = MAX(best_level, ?) WHERE uid = ?'),
    award: db.prepare('INSERT OR IGNORE INTO achievements (uid, aid, at) VALUES (?, ?, ?)'),
    achs: db.prepare('SELECT aid, at FROM achievements WHERE uid = ? ORDER BY at'),
    resIns: db.prepare('INSERT OR REPLACE INTO reserved (name_key, name, at) VALUES (?, ?, ?)'),
    resDel: db.prepare('DELETE FROM reserved WHERE name_key = ?'),
    resGet: db.prepare('SELECT name FROM reserved WHERE name_key = ?'),
    resAll: db.prepare('SELECT name FROM reserved ORDER BY name'),
    setGet: db.prepare('SELECT v FROM settings WHERE k = ?'),
    setPut: db.prepare('INSERT OR REPLACE INTO settings (k, v) VALUES (?, ?)'),
    setDel: db.prepare('DELETE FROM settings WHERE k = ?'),
    accounts: db.prepare(`SELECT uid, name, games, best_score AS best, last_login AS lastLogin, created, xp,
      (SELECT COUNT(*) FROM credentials c WHERE c.uid = accounts.uid) AS passkeys FROM accounts ORDER BY last_login DESC LIMIT ?`),
    xpGet: db.prepare('SELECT xp FROM accounts WHERE uid = ?'),
    xpAdd: db.prepare('UPDATE accounts SET xp = MIN(xp + ?, 2000000000) WHERE uid = ?'),
    progGet: db.prepare('SELECT value, done FROM progress WHERE uid = ? AND period = ? AND cid = ?'),
    progPut: db.prepare('INSERT OR REPLACE INTO progress (uid, period, cid, value, done) VALUES (?, ?, ?, ?, ?)'),
    progAll: db.prepare('SELECT cid, value, done FROM progress WHERE uid = ? AND period = ?'),
    progPurge: db.prepare('DELETE FROM progress WHERE period NOT IN (?, ?)')
  };

  /** Record a finished run; keeps only each player's best. Returns true if it was a new best. */
  function addScore({ uid = null, n, sc, lv, seed = '', boards = [], mods = 0 }) {
    mods = Math.max(0, Math.min(255, mods | 0));
    sc = Math.max(0, sc | 0); lv = Math.max(0, lv | 0);
    const name = String(n || 'Player').slice(0, 16), key = uid ? 'u:' + uid : 'g:' + nameKey(name);
    if (sc <= 0 || key === 'g:') return false;
    const now = Date.now();
    for (const b of boards) { const cur = q.boardBest.get(b, key); if (!cur || cur.score < sc) q.boardUpsert.run(b, key, uid || null, name, sc, lv, now, mods); }
    const cur = q.best.get(key);
    if (cur && cur.score >= sc) return false;
    q.upsert.run(key, uid || null, name, sc, lv, String(seed).slice(0, 40), now, mods);
    return true;
  }
  /** All-time table, or a time-limited board ('week:…' / 'day:…'). */
  function topScores(limit = 10, board = '') {
    const row = r => ({ n: r.n, sc: r.sc, lv: r.lv, reg: !!r.uid, uid: r.uid || 0, mods: r.mods | 0 });
    if (board) return q.boardTop.all(board, limit).map(row);
    return q.topAll.all(limit).map(row);
  }
  /** Highest all-time score right now (0 if none). */
  const topScore = () => { const r = q.top.get(1); return r ? r.sc : 0; };

  /* ---------- profiles, achievements, progress ---------- */
  function recordGame(uid, { sc, lv, model }) {
    const a = q.profile.get(uid); if (!a) return;
    let m = {}; try { m = JSON.parse(a.models) || {}; } catch (e) { /* ignore */ }
    if (model) m[model] = (m[model] | 0) + 1;
    q.gamePlayed.run(sc | 0, lv | 0, JSON.stringify(m), uid);
  }
  const setProgress = (uid, cleared, best) => q.setProgress.run(Math.min(999, cleared | 0), Math.min(999, best | 0), uid);
  /** Returns true the first time this account earns that achievement. */
  const award = (uid, aid) => !!uid && q.award.run(uid, String(aid), Date.now()).changes > 0;
  function profile(uid) {
    const a = q.profile.get(uid); if (!a) return null;
    let m = {}; try { m = JSON.parse(a.models) || {}; } catch (e) { /* ignore */ }
    const fav = Object.entries(m).sort((x, y) => y[1] - x[1])[0];
    return { uid: a.uid, name: a.name, since: a.created, games: a.games, best: a.best_score, bestLevel: a.best_level, cleared: a.cleared,
      xp: getXp(uid), fav: fav ? fav[0] : '', achievements: q.achs.all(uid).map(r => ({ id: r.aid, at: r.at })) };
  }
  /* ---------- XP and challenges ---------- */
  const getXp = uid => { const r = q.xpGet.get(uid); return r ? r.xp : 0; };
  /** Adds XP; returns { before, after } totals. */
  function addXp(uid, n) {
    const before = getXp(uid); n = Math.max(0, Math.round(n) || 0);
    if (n) q.xpAdd.run(n, uid);
    return { before, after: getXp(uid) };
  }
  /** Moves a challenge on: kind 'sum' adds n, 'max' keeps the best. Returns true the moment it's completed. */
  function bumpChallenge(uid, period, cid, kind, n, goal) {
    const cur = q.progGet.get(uid, period, cid) || { value: 0, done: 0 };
    if (cur.done) return false;
    const value = Math.min(1e9, kind === 'max' ? Math.max(cur.value, n | 0) : cur.value + (n | 0));
    if (value === cur.value) return false;
    const done = value >= goal ? 1 : 0;
    q.progPut.run(uid, period, cid, value, done);
    return !!done;
  }
  const challengeProgress = (uid, period) => q.progAll.all(uid, period);
  /** Old periods' progress isn't needed once the day and week have moved on. */
  const purgeProgress = (day, week) => q.progPurge.run(day, week);

  /* ---------- admin helpers ---------- */
  const reserveName = name => q.resIns.run(nameKey(name), String(name).slice(0, 16), Date.now());
  const unreserveName = name => q.resDel.run(nameKey(name));
  const isReserved = name => !!q.resGet.get(nameKey(name));
  const reservedNames = () => q.resAll.all().map(r => r.name);
  const getSetting = k => { const r = q.setGet.get(k); return r ? r.v : null; };
  const putSetting = (k, v) => (v === null || v === undefined ? q.setDel.run(k) : q.setPut.run(k, String(v)));
  const listAccounts = (limit = 200) => q.accounts.all(limit);
  function resetScores(which) {
    if (which === 'all') { db.exec('DELETE FROM scores; DELETE FROM boards;'); return; }
    if (which === 'week' || which === 'day') db.prepare('DELETE FROM boards WHERE board LIKE ?').run(which + ':%');
  }

  /** One-off import of the old scores.json (all guests). */
  function importLegacy(list) {
    if (q.count.get().n > 0) return 0;
    let n = 0;
    for (const e of Scores.dedupe(list)) if (addScore({ n: e.n, sc: e.sc, lv: e.lv, seed: e.seed })) n++;
    return n;
  }

  /** The uid that owns a name (ignoring case/spacing), or 0. Reserved names are owned by uid -1. */
  const nameOwner = name => { const r = q.byKey.get(nameKey(name)); return r ? r.uid : (q.resGet.get(nameKey(name)) ? -1 : 0); };

  /* ---------- accounts and passkeys ---------- */
  const newHandle = () => crypto.randomBytes(16).toString('base64url');
  /** The passkey user handle for an account (accounts from before passkeys get one now). */
  function handleOf(uid) {
    const r = q.handle.get(uid); if (!r) return null;
    if (!r.handle) q.setHandle.run(newHandle(), uid);
    return q.handle.get(uid).handle;
  }
  const storeCred = (uid, c) => q.addCred.run(c.id, uid, JSON.stringify(c.jwk), c.alg, c.signCount | 0, c.transports ? JSON.stringify(c.transports) : null, Date.now());
  /** A new account with its first passkey, in one go. Fails if the name is owned or reserved. */
  function createAccount(name, handle, cred) {
    name = String(name || '').slice(0, 16);
    if (!nameKey(name)) return { ok: false, error: 'name' };
    if (nameOwner(name)) return { ok: false, error: 'taken' };
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      const uid = Number(q.create.run(name, nameKey(name), handle || newHandle(), now, now).lastInsertRowid);
      if (cred) storeCred(uid, cred);
      db.exec('COMMIT');
      return { ok: true, uid, name };
    } catch (e) {
      db.exec('ROLLBACK');
      if (/UNIQUE/.test(e.message)) return { ok: false, error: 'taken' };
      throw e;
    }
  }
  const addCredential = (uid, cred) => storeCred(uid, cred);
  const credential = id => (typeof id === 'string' && id.length <= 1400 ? q.cred.get(id) || null : null);
  /** The account's passkeys, for excludeCredentials (ids and transports only). */
  const credentials = uid => q.creds.all(uid).map(c => { let t = null; try { t = JSON.parse(c.transports); } catch (e) { /* ignore */ } return { id: c.id, transports: Array.isArray(t) ? t : undefined }; });
  const passkeyCount = uid => q.credCount.get(uid).n;
  /** After a passkey sign-in: remember the new signature counter and when the account was last seen. */
  function usedCredential(id, signCount, uid) { const now = Date.now(); q.useCred.run(signCount | 0, now, id); q.touch.run(now, uid); }

  /** One-time sign-in links (the admin page, or the server log for an admin with no passkey yet).
      Making a new link for an account cancels its older ones. */
  function newSigninLink(uid, hours = LINK_HOURS) {
    const token = crypto.randomBytes(32).toString('base64url');
    q.dropLinks.run(uid);
    q.newLink.run(sha('link:' + token), uid, Date.now() + hours * 36e5);
    return token;
  }
  /** Spends a link: returns its account's uid, or 0 if it's unknown, used or expired. */
  function useSigninLink(token) {
    if (typeof token !== 'string' || token.length > 100) return 0;
    const h = sha('link:' + token), r = q.link.get(h, Date.now());
    q.useLink.run(h);
    if (r) q.touch.run(Date.now(), r.uid);
    return r ? r.uid : 0;
  }

  /** Change an account's name. Fails if another account has it. */
  function rename(uid, name) {
    const owner = nameOwner(name);
    if (owner && owner !== uid) return { ok: false, error: 'taken' };
    q.rename.run(name, nameKey(name), uid);
    return { ok: true, name };
  }
  const account = uid => q.byUid.get(uid) || null;

  /** Sessions: the browser keeps the token; we keep its hash. */
  function newSession(uid) {
    const token = crypto.randomBytes(32).toString('base64url');
    q.newSession.run(sha(token), uid, Date.now() + SESSION_DAYS * 864e5);
    return token;
  }
  const sessionUser = token => (token && typeof token === 'string' && token.length < 100 ? q.session.get(sha(token), Date.now()) || null : null);
  const endSession = token => { if (token) q.endSession.run(sha(token)); };
  const purgeSessions = () => { q.purge.run(Date.now()); q.purgeLinks.run(Date.now()); };

  return { getXp, addXp, bumpChallenge, challengeProgress, purgeProgress, addScore, topScores, topScore, recordGame, setProgress, award, profile, reserveName, unreserveName, isReserved, reservedNames, getSetting, putSetting, listAccounts, resetScores, importLegacy, nameOwner,
    handleOf, createAccount, addCredential, credential, credentials, passkeyCount, usedCredential, newSigninLink, useSigninLink,
    rename, account, newSession, sessionUser, endSession, purgeSessions, upgraded, SESSION_DAYS, LINK_HOURS, close: () => db.close() };
}

/* Databases from before passkeys keyed accounts by Discord user id. Discord login is gone, so that
   column goes too: accounts, scores, XP and achievements all stay, and so do sessions, so anyone
   still signed in can add a passkey to their account. A copy of the old file is kept first.
   Admins listed by Discord id are carried over as account numbers. */
function dropDiscord(db, file, legacyAdmins) {
  let backup = '';
  if (file && file !== ':memory:') {
    backup = file + '.before-passkeys';
    if (!require('fs').existsSync(backup)) db.prepare('VACUUM INTO ?').run(backup);
  }
  const ids = legacyAdmins.map(String).filter(s => /^\d{5,25}$/.test(s));
  const admins = ids.length ? db.prepare(`SELECT uid FROM accounts WHERE discord_id IN (${ids.map(() => '?').join(',')}) ORDER BY uid`).all(...ids).map(r => r.uid) : [];
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN');
    db.exec(ACCOUNTS_TABLE('accounts_new'));
    db.exec(`INSERT INTO accounts_new (uid, name, name_key, created, last_login, games, best_score, best_level, cleared, models, xp)
      SELECT uid, name, name_key, created, last_login, games, best_score, best_level, cleared, models, xp FROM accounts`);
    db.exec('DROP TABLE accounts');
    db.exec('ALTER TABLE accounts_new RENAME TO accounts');
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('foreign keys broken by the upgrade');
    if (admins.length) {
      const had = (db.prepare("SELECT v FROM settings WHERE k = 'adminAccounts'").get() || { v: '' }).v.split(',').filter(Boolean).map(Number);
      db.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES ('adminAccounts', ?)").run([...new Set([...had, ...admins])].join(','));
    }
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ } throw e; }
  finally { db.exec('PRAGMA foreign_keys = ON'); }
  return { backup, admins, accounts: db.prepare('SELECT COUNT(*) AS n FROM accounts').get().n };
}

module.exports = { open, nameKey };
