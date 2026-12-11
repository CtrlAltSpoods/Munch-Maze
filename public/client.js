/* Munch Maze browser client. Talks to the server over a WebSocket at ./ws */
(function () {
'use strict';
const M = window.MazeCore;
const { DIRS } = M;
const $ = id => document.getElementById(id);
const A = window.MazeAudio || { unlock() {}, startMusic() {}, stopMusic() {}, setFright() {}, setMusicVolume() {}, setSfxVolume() {}, sfx() {} };
const GCOL = ['#ff4d5e', '#ff9ad5', '#41e0f0', '#ffb347', '#7ee081', '#b48cff'];
const INK = '#0a0c1c', INK2 = '#10133a';
/* Highest level reached, kept in a cookie for a little over a year (the most browsers allow). */
const cookie = {
  get(k) { try { const m = document.cookie.match(new RegExp('(?:^|; )' + k + '=([^;]*)')); return m ? decodeURIComponent(m[1]) : null; } catch (e) { return null; } },
  set(k, v) { try { document.cookie = k + '=' + encodeURIComponent(v) + '; Max-Age=34560000; Path=/; SameSite=Lax'; } catch (e) { /* ignore */ } }
};
const MAX_START_LEVEL = 50;
let bestLevel = Math.max(1, parseInt(cookie.get('mm_best_level'), 10) || 1);
function recordLevel(L) { if (L > bestLevel) { bestLevel = L; cookie.set('mm_best_level', String(L)); } }
// Highest level cleared, which unlocks characters and colours. Reaching level N means N-1 was cleared.
let clearedLevel = Math.max(parseInt(cookie.get('mm_cleared'), 10) || 0, bestLevel - 1);
function recordCleared(L) { if (L > clearedLevel) { clearedLevel = L; cookie.set('mm_cleared', String(L)); refreshPicker(); } }
const modelOpen = i => clearedLevel >= M.modelUnlock(i);
const colourOpen = k => clearedLevel >= M.colourUnlock(k);
const store = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }
};
let token = '';
try { token = sessionStorage.getItem('mm.tok') || ''; } catch (e) { /* ignore */ }
if (!token) { token = Math.random().toString(36).slice(2) + Date.now().toString(36); try { sessionStorage.setItem('mm.tok', token); } catch (e) { /* ignore */ } }

/* ---------- state ---------- */
const S = {
  name: '', seed: '', color: '#ffcc33', model: 0, ci: 0,
  ws: null, id: 0, inGame: false, wantGame: false, reconnectT: 0,
  key: '', vis: 'public', inviteKey: '', link: '', linkJoin: '', room: '', lname: '', title: '',   // inviteKey: from an invite link we arrived with
  L: 0, lvl: null, me: { tx: 0, ty: 0, d: -1, t: 0, want: -1, face: 2 },
  myBits: new Uint8Array(1), srvBits: new Uint8Array(1),
  sc: 0, li: 3, over: false, alive: true, deadT: 0, inv: 0, ge: [],
  ph: 0, fr: 0, fid: 0, roster: new Map(), players: [], gTarget: [], gv: [], ov: new Map(),
  streak: 0, streakT: 0, streakTier: 0, shownScore: 0, mazeGlow: null, bulbs: [],
  host: 0, eatQ: [], pend: new Map(), left: -1, reconnectTries: 0,
  crates: [], fx: [], grabbing: 0, nuked: false, prevFx: '',
  time: 0, lastT: performance.now(), bannerT: 0, camX: null, camY: null, mazeKey: '', mazeCv: null, mazeFlash: null
};
{ // remembered character and colour
  // saved by id; older saves were an index into the list from before the Shark moved to the front
  const OLD = ['chomper', 'shark', 'bear', 'piranha', 'croc', 'wolf', 'dino', 'whale', 'dragon', 'gem'];
  const savedId = store.get('mm.mdlId') || OLD[parseInt(store.get('mm.model'), 10)];
  const mdl = M.MODELS.findIndex(m => m.id === savedId), ci = parseInt(store.get('mm.ci'), 10);
  let look = M.pickModel(mdl >= 0 ? mdl : 0, Number.isFinite(ci) ? ci : 0);
  if (!modelOpen(look.mdl) || !colourOpen(look.ci)) look = M.pickModel(modelOpen(look.mdl) ? look.mdl : 0, colourOpen(look.ci) ? look.ci : 0);   // fall back if a saved pick is still locked
  S.model = look.mdl; S.ci = look.ci; S.color = look.col; S.paint = look.paint;
}

/** A roster row from the server: [id, name, colour, character, colour index, registered, uid, team, trail, death effect, player level, role]. */
function addRoster(r) {
  S.roster.set(r[0], { nm: String(r[1]), col: String(r[2]), mdl: r[3] | 0, paint: M.pickModel(r[3], r[4]).paint, reg: r[5] === 1, uid: r[6] | 0, team: r[7] | 0,
    trail: r[8] | 0, dfx: r[9] | 0, plv: r[10] | 0, role: r[11] | 0 });
}
function respawn() { const lv = S.lvl; S.me = { tx: lv.sx, ty: lv.sy, d: -1, t: 0, want: -1, face: 2 }; S.inv = 2; S.camX = null; }
function loadLevel(L, b64, ph = 0) {
  S.L = L; S.lvl = M.genLevel(S.seed, L);
  S.myBits = new Uint8Array(S.lvl.bytes);
  S.srvBits = b64 ? M.fromB64(b64, S.lvl.bytes) : new Uint8Array(S.lvl.bytes);
  S.ge = []; S.gv = []; S.gTarget = []; S.ph = ph; S.fr = 0; S.crates = []; S.fx = []; S.grabbing = 0; S.hfPrime = true; S.nuked = false; S.nukeIn = 0; S.nukeSnap = null; S.vote = null; $('voteOv').hidden = true; MazeNuke.clear(); A.nukeAlarm && A.nukeAlarm(false); S.pend.clear(); S.left = -1; S.bullets = []; S.fruit = null; S.fruitTried = 0; S.downs = new Map(); S.teamEat = [0, 0];
  S.alive = true; respawn(); S.mazeKey = '';
  const n = M.ghostCount(L);
  endStreak(true);
  S.shieldUsed = false; S.theme = M.themeFor(L); themeParts.length = 0;
  if (ph === 0) {
    const th = S.theme, fresh = L > 1 && (L - 1) % 10 === 0;
    if (fresh) MazeFX.bigText(th.name.toUpperCase(), 'Level ' + L + ' · ' + th.sub, '#' + hslHex(th.hue(L), th.sat, 62), 2.6);
    else MazeFX.bigText('LEVEL ' + L, S.lvl.W + ' × ' + S.lvl.H + ' maze · ' + n + (n > 1 ? ' ghosts' : ' ghost') + ' · speed ' + speedLabel(L), '#41e0f0', 1.9);
  }
}

/* ---------- networking ---------- */
function send(obj) { if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(obj)); }
function connect() {
  const url = new URL('ws', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  url.hash = ''; url.search = '';
  const ws = new WebSocket(url.href);
  S.ws = ws;
  ws.onopen = () => send({ t: 'join', nm: S.name, seed: S.seed, mdl: S.model, ci: S.ci, tok: token, vis: S.vis, key: S.key || S.inviteKey, room: S.room || undefined, link: S.linkJoin || undefined, lname: S.lname, setpw: S.setpw || undefined, pw: S.pw || undefined, mode: S.wantMode || 'coop', daily: S.dailyJoin ? true : undefined, trail: S.trail, dfx: S.dfx });
  ws.onmessage = ev => { S.lastMsg = performance.now(); let m; try { m = JSON.parse(ev.data); } catch (e) { return; } onMsg(m); };
  ws.onclose = () => {
    if (S.ws !== ws) return;
    S.ws = null;
    if (S.wantGame) lostConnection();
  };
}
/* Connection dropped (or went silent): try again quickly. The server keeps our place for 30 s. */
function lostConnection() {
  setNet('Connection lost. Reconnecting…');
  if (S.inGame && !S.reconnecting) { S.reconnecting = true; toast('Connection lost', 'Reconnecting… your place in the maze is kept for 30 seconds.'); }
  clearTimeout(S.reconnectT); S.reconnectT = setTimeout(connect, S.reconnectTries++ ? 2000 : 300);
}
function onMsg(m) {
  switch (m.t) {
    case 'welcome': {
      S.id = m.id; S.seed = m.seed;
      S.roster.clear(); for (const r of m.roster || []) addRoster(r);
      S.sc = m.sc | 0; S.li = m.li | 0; S.over = !!m.over;
      loadLevel(m.lv | 0, m.b, m.ph | 0);
      if (m.you) {   // back in after a dropped connection (or still down from before)
        S.me = { tx: Math.round(+m.you.x), ty: Math.round(+m.you.y), d: -1, t: 0, want: -1, face: m.you.f & 3 }; S.inv = 1.5; S.camX = null;
        S.alive = !!m.you.al; S.shieldUsed = !!m.you.sh; if (!S.alive) S.deadT = 0;
      }
      if (S.reconnecting) { S.reconnecting = false; toast('Back in', 'Reconnected. Carry on!'); }
      S.reconnectTries = 0; S.lastMsg = performance.now();
      S.inGame = true;
      $('startOv').hidden = true; $('overOv').hidden = !S.over; $('leaveBtn').hidden = false; $('app').classList.add('ingame');
      $('playBtn').disabled = false; $('playBtn').textContent = S.inviteKey ? 'Join maze' : 'Start maze';
      S.key = typeof m.key === 'string' ? m.key : ''; S.vis = m.vis === 'private' ? 'private' : 'public';
      S.title = typeof m.title === 'string' ? m.title : ''; S.locked = !!m.locked;
      S.link = typeof m.link === 'string' ? m.link : ''; S.linkJoin = '';
      S.room = typeof m.gid === 'string' ? m.gid : '';   // reconnects go back to this exact game (with S.key if private)
      S.setpw = '';   // only sent when opening the lobby
      $('joinPwField').hidden = true; S.pwRoom = '';
      S.lvStats = m.stats || null; S.mode = m.mode === 'versus' ? 'versus' : 'coop'; S.daily = String(m.daily || ''); S.dailyJoin = false;
      $('teamBar').hidden = S.mode !== 'versus';
      S.host = m.host | 0; S.ph = m.ph | 0; updateReady();
      S.testMode = !!m.testMode; S.mods = m.mods | 0; S.rolesOn = !!m.roles; setupSig = '';
      $('seedBtn').textContent = S.seed;
      $('seedBtn').title = S.vis === 'private' ? 'Copy invite link (only people with it can join)' : 'Copy link to this maze';
      const chip = $('visChip'); chip.hidden = false; chip.textContent = S.vis === 'private' ? 'Invite only' : 'Public'; chip.classList.toggle('private', S.vis === 'private');
      try { history.replaceState(null, '', '#' + inviteHash()); } catch (e) { /* ignore */ }
      setNet('');
      A.startMusic(S.L); A.sfx('start');
      if (isPeanut(S.name)) MazeFX.bigText('PEANUT MODE', 'quack quack', '#ffd83b', 1.8);
      if (isDisco(S.name)) MazeFX.bigText('DISCO MODE', 'the maze can’t stop dancing', '#ff2bd6', 1.8);
      else if (eggOf(S.name) === 'banana') MazeFX.bigText('BANANA MODE', 'a-peel-ing', '#ffe23a', 1.8);
      else if (eggOf(S.name) === 'robot') MazeFX.bigText('ROBOT MODE', 'beep boop', '#41e0f0', 1.8);
      if (M.isBossLevel(S.L)) MazeFX.bigText('BOSS LEVEL', 'Big pellets hurt it. 3 hits to win.', '#ff2a6d', 2.4);
      break;
    }
    case 'level':
      loadLevel(m.lv | 0, '', m.ph | 0); updateReady();
      A.startMusic(S.L); A.setFright(false);
      if (S.ph === 0) recordLevel(S.L);
      if (m.adv && !S.over) A.sfx('life');
      break;
    case 'join': if (Array.isArray(m.r)) addRoster(m.r); A.sfx('join'); updateLobby(); break;
    case 'setup': {
      const was = S.mods; S.mods = m.mods | 0; S.rolesOn = !!m.roles; setupSig = ''; updateLobby(); updateReady();
      if (S.mods !== was && S.host !== S.id) A.sfx('reel');
      break;
    }
    case 'role': { const r = S.roster.get(m.id | 0); if (r) r.role = m.r | 0; setupSig = ''; lobbySig = ''; updateLobby(); updateReady(); break; }
    case 'shield': {
      if ((m.id | 0) === S.id) break;
      const o = S.ov.get(m.id | 0), x = o ? o.x : +m.x, y = o ? o.y : +m.y;
      MazeFX.ring(x, y, '#41e0f0', 2, 0.5); MazeFX.burst(x, y, { colors: ['#41e0f0', '#ffffff'], n: 24, speed: 6, life: 0.5, size: 0.08, shape: 'sq' }); A.sfx('bomb');
      break;
    }
    case 'away': { const r = S.roster.get(m.id | 0); if (r) { r.away = true; toast('Connection trouble', r.nm + ' dropped out. Holding their place…'); } break; }
    case 'back': { const r = S.roster.get(m.id | 0); if (r) { r.away = false; toast('Back', r.nm + ' is back in.'); } break; }
    case 'plv': { const r = S.roster.get(m.id | 0); if (r) r.plv = m.lv | 0; break; }
    case 'died': {   // someone else was caught: play their exit effect where they fell
      const r = S.roster.get(m.id | 0); if (!r || !S.lvl) break;
      const o = S.ov.get(m.id | 0), x = o ? o.x : +m.x, y = o ? o.y : +m.y;
      deathFx(m.fx | 0, x, y, MazeModels.colorAt(r.paint || r.col, S.time), false);
      break;
    }
    case 'xp': if (ME.user) { ME.user.xp = m.xp | 0; showLevel(); } break;
    case 'lvlup': {
      const lv = m.lv | 0, un = [...M.TRAILS, ...M.DEATHFX].filter(c => c.at === lv).map(c => c.name);
      MazeFX.bigText('PLAYER LEVEL ' + lv, un.length ? 'Unlocked: ' + un.join(', ') : 'Keep going!', '#3dffa0', 2.2); A.sfx('levelup');
      toast('Level up!', 'You’re now player level ' + lv + (un.length ? '. New: ' + un.join(', ') : ''), 'ach');
      break;
    }
    case 'chal': toast(m.w ? 'Weekly challenge done' : 'Daily challenge done', String(m.text || '') + ' · +' + (m.xp | 0) + ' XP', 'ach'); A.sfx('jackpot'); break;
    case 'leave': S.roster.delete(m.id); S.ov.delete(m.id); updateLobby(); break;
    case 'pw': {   // a big pellet was eaten; we already played our own
      if ((m.id | 0) === S.id || !S.lvl) break;
      const x = (m.i | 0) % S.lvl.W, y = ((m.i | 0) / S.lvl.W) | 0;
      A.sfx('powerOther', soundAt(x, y));
      MazeFX.ring(x, y, '#ffcc33', 3.2, 0.5); MazeFX.sparks(x, y, '#ffcc33', 14, 7, 0.5);
      break;
    }
    case 'crate': {   // a loot crate appeared
      if (!S.lvl) break;
      A.sfx('crate'); MazeFX.ring(m.x, m.y, '#ffcc33', 2.5, 0.6); MazeFX.sparks(m.x, m.y, '#ffcc33', 12, 5, 0.6);
      if (!S.crates.some(c => c[0] === m.id)) S.crates.push([m.id, m.x, m.y]);
      break;
    }
    case 'vote': {   // someone walked into a crate: everyone votes before it spins
      S.crates = S.crates.filter(c => c[0] !== m.crate);
      MazeFX.ring(m.x, m.y, '#ffcc33', 2.5, 0.5); MazeFX.sparks(m.x, m.y, '#ffcc33', 14, 5, 0.6); A.sfx('crate');
      S.vote = { end: performance.now() + (+m.s || M.VOTE_TIME) * 1000, dur: M.VOTE_TIME, mine: null };
      $('voteWho').textContent = ((m.by | 0) === S.id ? 'You' : String(m.nm || 'Someone')) + ' found a loot crate. Everyone votes.';
      S.vote.rv = !!m.rv;
      $('voteRev').hidden = !m.rv; $('voteR').hidden = !m.rv; $('voteOv').classList.toggle('three', !!m.rv);
      $('voteNote').textContent = m.rv ? 'Most votes wins. Ties: revive, then open. No votes at all opens it.' : 'Most votes wins. A tie, or no votes at all, opens it.';
      for (const b of [$('voteYes'), $('voteNo'), $('voteRev')]) { b.classList.remove('chosen'); b.disabled = false; }
      showTally(0, 0, m.tot | 0, 0);
      $('voteOv').hidden = false;
      break;
    }
    case 'vt': showTally(m.y | 0, m.n | 0, m.tot | 0, m.r | 0); if (S.vote && typeof m.s === 'number') S.vote.end = performance.now() + m.s * 1000; break;
    case 'voted': {
      $('voteOv').hidden = true; S.vote = null;
      if (m.revive) { MazeFX.bigText('THE FALLEN RISE', 'Everyone who was down is back in', '#3dffa0', 2); MazeFX.flash('#3dffa0', 0.25); A.sfx('start'); }
      else if (!m.open) {
        MazeFX.bigText('CRATE BINNED', (m.y | 0) + ' yes · ' + (m.n | 0) + ' no', '#ff4d5e', 1.4);
        MazeFX.flash('#ff4d5e', 0.15); A.sfx('puLand', false);
      }
      break;
    }
    case 'pu': {   // someone opened a crate: everyone sees the slot
      const pu = M.POWERUPS[m.kind | 0]; if (!pu) break;
      S.crates = S.crates.filter(c => c[0] !== m.crate);
      MazeFX.coins(m.x, m.y, 10, 8); MazeFX.ring(m.x, m.y, '#ffcc33', 3, 0.5); MazeFX.flash('#ffcc33', 0.2);
      A.sfx('puOpen');
      const who = (m.by | 0) === S.id ? 'You' : String(m.nm || 'Someone');
      if (m.test) MazeFX.powerSlot({ items: [pu], final: 0, title: 'TEST MODE', subtitle: who + ' picked ' + pu.name, spin: M.PU_SPIN, hold: M.PU_HOLD, onLand: () => A.sfx('puLand', pu.good) });
      else MazeFX.powerSlot({ items: M.POWERUPS, final: m.kind | 0, by: who, spin: M.PU_SPIN, hold: M.PU_HOLD, onLand: () => A.sfx('puLand', pu.good) });
      break;
    }
    case 'puon': powerupStarted(m.kind | 0, m.by | 0); break;
    case 'nukewarn':
      S.nukeIn = +m.s || 0; if (A.nukeAlarm) A.nukeAlarm(true);
      MazeFX.flash('#ff2a3a', 0.35);
      break;
    case 'nuke': nukeStarted(); break;
    case 'nukecancel': {   // someone died during the countdown
      S.nukeIn = 0; if (A.nukeAlarm) A.nukeAlarm(false);
      const who = (m.by | 0) === S.id ? 'You' : String(m.nm || 'Someone');
      MazeFX.bigText('NUKE CANCELLED', who + ' didn’t survive', '#ff4d5e', 2.2);
      MazeFX.flash('#ff4d5e', 0.3); A.sfx('puLand', false);
      break;
    }
    case 'lvstats': S.lvStats = m; renderStats(); break;
    case 'wipe': MazeFX.bigText('EVERYONE’S DOWN', 'Back to the start of level ' + (m.lv | 0), '#ff3864', 2.2); A.sfx('over'); break;
    case 'kicked': leave(); $('joinErr').textContent = 'The server admin removed you from that maze.'; $('joinErr').hidden = false; break;
    case 'emo': {
      const id = m.id | 0, p = id === S.id ? null : S.players.find(q => q.id === id);
      const onMap = id === S.id ? S.alive && !S.over : p && p.al && !p.over;
      if (onMap) S.emotes.set(id, { e: m.e | 0, at: performance.now(), until: performance.now() + 2200 });
      else { S.cheers.push({ ch: EMOTES[m.e | 0] || '', nm: (S.roster.get(id) || {}).nm || '', x: 0.1 + Math.random() * 0.8, at: performance.now() }); if (S.cheers.length > 40) S.cheers.shift(); }   // spectators: float up the screen
      A.sfx('emote'); break;
    }
    case 'cheer': S.cheers.push({ ch: CHEERS[m.e | 0] || '', nm: String(m.nm || ''), x: 0.1 + Math.random() * 0.8, at: performance.now() }); if (S.cheers.length > 40) S.cheers.shift(); A.sfx('emote'); break;
    case 'fruit': { const f = M.FRUITS[m.k | 0]; MazeFX.ring(+m.x, +m.y, '#3dffa0', 2.2, 0.5); A.sfx('coin'); toast('Bonus fruit!', (f ? f.name : 'Fruit') + ' in the middle for ' + (f ? f.pts : 0) + ' points'); break; }
    case 'fruitgot': {
      const x = +m.x, y = +m.y; MazeFX.sparks(x, y, '#3dffa0', 26, 7, 0.6); MazeFX.text(x, y - 0.4, '+' + (m.v | 0), '#3dffa0'); S.fruit = null;
      A.sfx('coin'); if ((m.id | 0) === S.id) { MazeFX.coins(x, y, 8); A.sfx('megapellet'); }
      break;
    }
    case 'boss': {
      const x = +m.x, y = +m.y;
      if (m.down) { MazeFX.sparks(x, y, '#ff2a6d', 80, 14, 1); MazeFX.ring(x, y, '#fcee0a', 6, 0.8); MazeFX.flash('#ffffff', 0.5); MazeFX.shake(20); A.sfx('nukeBlast'); MazeFX.bigText('BOSS DEFEATED', '+2000 for everyone', '#fcee0a', 2.2); }
      else { MazeFX.sparks(x, y, '#ff2a6d', 40, 10, 0.7); MazeFX.shake(10); A.sfx('bomb'); MazeFX.bigText('BOSS HIT', (m.hp | 0) + (m.hp === 1 ? ' hit' : ' hits') + ' left · it split!', '#ff2a6d', 1.4); }
      break;
    }
    case 'down': if ((m.id | 0) !== S.id) S.downs.set(m.id | 0, { x: +m.x, y: +m.y, until: performance.now() + (+m.s || 8) * 1000, tried: 0 }); break;
    case 'revive': {
      S.downs.delete(m.id | 0); MazeFX.ring(+m.x, +m.y, '#3dffa0', 3, 0.6); MazeFX.sparks(+m.x, +m.y, '#3dffa0', 30, 8, 0.7); A.sfx('respawn');
      const who = S.roster.get(m.by | 0), whom = S.roster.get(m.id | 0);
      if ((m.by | 0) === S.id) toast('Lifesaver', 'You brought ' + (whom ? whom.nm : 'a teammate') + ' back!');
      else if ((m.id | 0) !== S.id && who && whom) toast('Revived', who.nm + ' brought ' + whom.nm + ' back');
      break;
    }
    case 'revived': {
      if (!S.alive || S.over) {
        S.over = false; $('overOv').hidden = true; S.alive = true; S.deadT = 0;
        S.me = { tx: Math.round(+m.x), ty: Math.round(+m.y), d: -1, t: 0, want: -1, face: S.me ? S.me.face : 2 }; S.inv = 2; S.hfPrime = true;
      }
      MazeFX.bigText('REVIVED', 'by ' + String(m.by || 'a teammate'), '#3dffa0', 1.6); A.sfx('start');
      break;
    }
    case 'bumped': { const n = S.streak | 0; send({ t: 'give', n }); endStreak(true); MazeFX.flash('#ff3864', 0.25); MazeFX.bigText('STREAK STOLEN', String(m.nm || 'An opponent') + ' took ×' + n, '#ff3864', 1.4); A.sfx('reverse'); break; }
    case 'gain': { const n = m.n | 0; if (n) { S.streak = (S.streak | 0) + n; S.streakT = 0; MazeFX.bigText('STOLE ×' + n, 'from ' + String(m.nm || 'an opponent'), '#fcee0a', 1.4); A.sfx('megapellet'); } break; }
    case 'swapto': {
      const [px0, py0] = M.entPos(S.me); MazeFX.ring(px0, py0, '#b44dff', 2, 0.4);
      S.me = { tx: +m.x | 0, ty: +m.y | 0, d: -1, t: 0, want: S.me.want, face: S.me.face }; S.inv = 1.5; S.camX = null;
      MazeFX.ring(+m.x, +m.y, '#b44dff', 2.5, 0.5); MazeFX.sparks(+m.x, +m.y, '#b44dff', 24, 7, 0.6);
      break;
    }
    case 'ach': { const a = M.ACHIEVEMENTS.find(x => x.id === m.id); if (a) { toast('Achievement unlocked', a.name + ' · ' + a.desc, 'ach'); A.sfx('puLand', true); } break; }
    case 'zap': { const x = +m.x || 0, y = +m.y || 0; A.sfx('ghost'); MazeFX.sparks(x, y, '#ff3d5e', 18, 6, 0.5); MazeFX.ring(x, y, '#ff6b8b', 1.6, 0.4); break; }
    case 'pts': MazeFX.text(+m.x || 0, (+m.y || 0) - 0.3, String(m.v | 0), '#41e0f0', 0.95); break;
    case 'error':
      S.wantGame = false;
      $('joinErr').textContent = String(m.msg || 'Could not join.'); $('joinErr').hidden = false;
      if (m.code === 'pw_needed' || m.code === 'pw_wrong') askPassword(S.room, m.name || '');
      if (m.code === 'name_reserved') { $('nameIn').focus(); $('nameIn').select(); }
      if (m.code === 'closed') { S.linkJoin = ''; clearInvite(); try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ } }
      $('playBtn').disabled = false; $('playBtn').textContent = S.inviteKey ? 'Join maze' : 'Start maze';
      if (S.ws) S.ws.close();
      break;
    case 's': {
      if ((m.lv | 0) !== S.L) return;
      let heard = -1;
      for (const i of m.e || []) if (i >= 0 && i < S.lvl.W * S.lvl.H) {
        if (m.ph !== 5 && !M.getBit(S.myBits, i) && !M.getBit(S.srvBits, i)) {   // eaten by someone else (not the nuke)
          MazeFX.sparks(i % S.lvl.W, (i / S.lvl.W) | 0, '#ffdcae', 4, 4, 0.3);
          if (S.lvl.p[i] === 1) heard = i;
        }
        M.setBit(S.srvBits, i);
      }
      if (heard >= 0) A.sfx('eatOther', soundAt(heard % S.lvl.W, (heard / S.lvl.W) | 0));
      reconcilePellets(m);
      const wasPh = S.ph;
      S.ph = m.ph | 0; S.fr = +m.fr || 0; S.ct = +m.ct || 0;
      if (S.ph === 1 && wasPh !== 1) levelClear();
      if (S.ph === 0) {   // the nuke countdown (also catches players who join mid-countdown)
        const nk = typeof m.nk === 'number' ? m.nk : 0;
        if (nk > 0) { if (Math.abs(nk - S.nukeIn) > 0.25) S.nukeIn = nk; if (A.nukeAlarm && !A.alarmOn) A.nukeAlarm(true); }
        else if (S.nukeIn > 0) { S.nukeIn = 0; if (A.nukeAlarm && !MazeNuke.active) A.nukeAlarm(false); }
      }
      if (S.ph === 0) recordLevel(S.L);
      const hostWas = S.host; S.host = m.h | 0;
      if (S.ph !== wasPh || S.host !== hostWas) updateReady();
      A.setFright(S.fr > 0 && S.ph === 0);
      if (m.fid !== S.fid) { S.fid = m.fid; }
      S.gTarget = (m.g || []).map((a, i) => ({ i, x: +a[0], y: +a[1], d: a[2] | 0, st: a[3] | 0, ep: a[4] | 0, phone: a[5] === 1, boss: a[6] === 1, hp: a[7] | 0 }));
      S.bullets = Array.isArray(m.bl) ? m.bl : [];
      S.fruit = Array.isArray(m.ft) ? { id: m.ft[0], x: m.ft[1], y: m.ft[2], k: m.ft[3], rem: m.ft[4] } : null;
      if (Array.isArray(m.tm)) S.teamEat = m.tm;
      S.crates = (m.c || []).filter(c => Array.isArray(c));
      S.fx = (m.fx || []).map(f => ({ id: (M.POWERUPS[f[0] | 0] || {}).id, rem: +f[1] || 0, by: f[2] | 0 })).filter(f => f.id);
      effectEdges();
      const pl = [];
      for (const a of m.p || []) {
        const id = a[0], r = S.roster.get(id) || { nm: 'Player', col: '#ffcc33' };
        const p = { id, x: +a[1], y: +a[2], f: a[3] & 3, al: a[4] === 1, sc: a[5] | 0, li: a[6] | 0, over: a[7] === 1, nm: r.nm, col: /^#[0-9a-f]{6}$/i.test(r.col) ? r.col : '#ffcc33', mdl: r.mdl | 0, paint: r.paint || r.col };
        if (id === S.id) {
          S.sc = p.sc; S.li = p.li;
          if (!p.al && S.alive && !S.over && S.ph === 0 && S.lvl) { S.alive = false; S.deadT = 0; endStreak(true); }   // the server says you're down
          if (p.over && !S.over) { S.over = true; A.sfx('over'); endStreak(true); updateSpectate.sig = ''; }
          if (!p.over && S.over) { S.over = false; updateSpectate.sig = ''; }
        } else pl.push(p);
      }
      S.players = pl;
      break;
    }
  }
}
setInterval(() => {
  // the server sends ~15 updates a second; 4 s of silence means the connection died without telling us
  if (S.inGame && S.ws && S.ws.readyState === 1 && performance.now() - (S.lastMsg || 0) > 4000) {
    const old = S.ws; S.ws = null; old.onclose = null; try { old.close(); } catch (e) { /* ignore */ } lostConnection();
  }
  if (!S.inGame || !S.lvl) return;
  const [x, y] = M.entPos(S.me), pos = { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100, f: S.me.face };
  // pellets eaten since the last update travel with the current position
  if (S.eatQ.length) send(Object.assign({ t: 'eat', i: S.eatQ.splice(0, 16), sk: S.streak }, pos));
  else send(Object.assign({ t: 'p' }, pos));
}, 50);

/* Stereo position and loudness for a sound happening at tile (x, y), relative to you. */
function soundAt(x, y) {
  const [px, py] = M.entPos(S.me), half = Math.max(8, S.lvl.W / 2);
  return { pan: (x - px) / half, near: 1 - Math.min(1, Math.hypot(x - px, y - py) / 30) };
}

/* ---------- local player ---------- */
const eaten = i => M.getBit(S.srvBits, i) || M.getBit(S.myBits, i);
const clearBit = (u, i) => { u[i >> 3] &= ~(1 << (i & 7)); };
/* Keep pellets in step with the server. Pellets you ate show as gone straight away;
   if the server hasn't confirmed one within 1.5 s it didn't count, so it comes back.
   Every ~2 s the server sends its full pellet map, which replaces ours. */
const PEND_MS = 1500;
// read-only, for tests: how many pellets this browser is showing
window.__munchVisible = () => S.lvl ? S.lvl.pList.filter(i => !eaten(i)).length : -1;
function reconcilePellets(m) {
  for (const i of m.e || []) S.pend.delete(i);
  if (typeof m.left === 'number') S.left = m.left;
  if (typeof m.b === 'string') S.srvBits = M.fromB64(m.b, S.lvl.bytes);
  const now = performance.now();
  for (const [i, t] of S.pend) {
    if (M.getBit(S.srvBits, i)) S.pend.delete(i);
    else if (now - t > PEND_MS) { clearBit(S.myBits, i); S.pend.delete(i); }
  }
  if (typeof m.b === 'string') {   // anything we think we ate that the server doesn't know about and isn't pending
    for (let k = 0; k < S.myBits.length; k++) if (S.myBits[k] & ~S.srvBits[k]) {
      for (let b = 0; b < 8; b++) { const i = k * 8 + b; if ((S.myBits[k] >> b & 1) && !M.getBit(S.srvBits, i) && !S.pend.has(i)) clearBit(S.myBits, i); }
    }
  }
}
function eatAt(x, y) {
  const lv = S.lvl, i = y * lv.W + x;
  if (!lv.p[i] || eaten(i)) return;
  M.setBit(S.myBits, i); S.eatQ.push(i); S.pend.set(i, performance.now());
  if (lv.p[i] === 2 && !(S.mods & 4)) {
    A.sfx('power');
    MazeFX.ring(x, y, '#ffcc33', 3.2, 0.5); MazeFX.ring(x, y, '#41e0f0', 5, 0.7);
    MazeFX.sparks(x, y, '#ffcc33', 26, 9, 0.6); MazeFX.flash('#2f45ff', 0.3); MazeFX.shake(4);
  } else {
    if (eggOf(S.name) === 'robot') A.sfx('beep', S.streak); else A.sfx('eat', S.streak);
    MazeFX.sparks(x, y, S.streakTier >= 3 ? '#ff7a1a' : '#ffdcae', 3 + Math.min(5, S.streakTier), 5, 0.3);
  }
  bumpStreak(x, y);
}
function movePlayer(e, dist) {
  const lv = S.lvl; let guard = 0;
  while (dist > 1e-6 && guard++ < 8) {
    if (e.d < 0) { if (e.want >= 0 && M.canGo(lv, e.tx, e.ty, e.want)) { e.d = e.want; e.face = e.d; } else return; }
    // just past a corner when the turn came in? hop back to the centre and take it
    if (e.want >= 0 && e.want !== e.d && e.want !== (e.d + 2) % 4 && e.t > 0 && e.t < 0.32 && M.canGo(lv, e.tx, e.ty, e.want)) { e.t = 0; e.d = e.want; e.face = e.d; }
    if (e.want >= 0 && e.want === (e.d + 2) % 4 && e.t > 0) { e.tx = M.wrapX(lv, e.tx + DIRS[e.d][0]); e.ty += DIRS[e.d][1]; e.t = 1 - e.t; e.d = e.want; e.face = e.d; }
    const rem = 1 - e.t;
    if (dist < rem) { e.t += dist; return; }
    dist -= rem; e.tx = M.wrapX(lv, e.tx + DIRS[e.d][0]); e.ty += DIRS[e.d][1]; e.t = 0;
    eatAt(e.tx, e.ty);
    if (e.want >= 0 && M.canGo(lv, e.tx, e.ty, e.want)) e.d = e.want;
    else if (!M.canGo(lv, e.tx, e.ty, e.d)) { e.d = -1; return; }
    e.face = e.d;
  }
}
function playerStep(dt) {
  if (S.over) return;
  if (!S.alive) { S.deadT -= dt; return; }   // down: spectate until the next level (or a revive)
  if (S.ph !== 0) return;
  for (const f of S.fx) f.rem -= dt;   // count down locally between server updates
  if (S.streak && !effectOn('autopilot')) { S.streakT += dt; if (S.streakT > STREAK_WINDOW) endStreak(false); }   // autopilot holds the streak
  if (effectOn('autopilot')) S.me.want = autoDir();
  if (effectOn('unplugged')) { checkGhosts(); return; }   // controller died: you stand still
  if (S.inv > 0) S.inv -= dt;
  // move in small steps and check for ghosts after each, so fast levels can't skip past one
  const dist = M.playerSpeed(S.L) * (myRole() === 'scout' ? M.SCOUT_SPEED : 1) * dt, steps = Math.max(1, Math.ceil(dist / 0.3));
  for (let k = 0; k < steps && S.alive; k++) { movePlayer(S.me, dist / steps); checkGhosts(); }
  if (effectOn('laser')) laserEat();
}
/* High five: run into or past another player and you both get a clap and the high-five clip.
   Triggers when you come within reach of someone, then waits until you've parted (and a
   short cooldown) before it can fire for that player again. */
const HF_REACH = 0.75, HF_COOLDOWN = 2500;
function checkHighFives() {
  if (!S.alive || S.ph !== 0) return;
  const [px, py] = M.entPos(S.me), now = performance.now();
  S.hfNear = S.hfNear || new Set(); S.hfAt = S.hfAt || new Map();
  const prime = S.hfPrime; S.hfPrime = false;   // just (re)spawned: whoever's already beside you doesn't count until you part
  for (const p of S.players) {
    const o = S.ov.get(p.id) || p;
    const near = p.al && !p.over && Math.hypot(o.x - px, o.y - py) < HF_REACH;
    if (S.mode === 'versus' && (S.roster.get(p.id) || {}).team !== (S.roster.get(S.id) || {}).team) {   // opponents bump instead
      if (near && now - (S.bumpAt || 0) > 1000) { S.bumpAt = now; send({ t: 'bump', id: p.id }); }
      continue;
    }
    if (prime && near) { S.hfNear.add(p.id); continue; }
    if (!near) { if (Math.hypot(o.x - px, o.y - py) > HF_REACH * 1.6) S.hfNear.delete(p.id); continue; }
    if (S.hfNear.has(p.id)) continue;
    S.hfNear.add(p.id);
    if (now - (S.hfAt.get(p.id) || 0) < HF_COOLDOWN) continue;
    S.hfAt.set(p.id, now);
    const mx = (o.x + px) / 2, my = (o.y + py) / 2;
    A.sfx('clap'); if (A.playSample) A.playSample('highfive', 0.9); send({ t: 'hf', id: p.id });
    MazeFX.sparks(mx, my, '#fcee0a', 18, 6, 0.6); MazeFX.ring(mx, my, '#ff2bd6', 1.8, 0.4);
    MazeFX.text(mx, my - 0.6, 'HIGH FIVE!', '#fcee0a');
  }
}
/** Caught by a ghost or a fireball. TANK: the first hit each level only breaks your shield. */
function caught(px, py) {
  if (myRole() === 'tank' && !S.shieldUsed) {
    S.shieldUsed = true; S.inv = 2; send({ t: 'shield' }); A.sfx('bomb');
    MazeFX.ring(px, py, '#41e0f0', 2.4, 0.5); MazeFX.burst(px, py, { colors: ['#41e0f0', '#ffffff'], n: 30, speed: 7, life: 0.5, size: 0.08, shape: 'sq' });
    MazeFX.flash('#41e0f0', 0.25); MazeFX.shake(6); MazeFX.text(px, py - 0.7, 'SHIELD!', '#41e0f0');
    return;
  }
  die(px, py);
}
function die(px, py) {
  S.alive = false; S.deadT = 1.4; send({ t: 'die' }); A.sfx('die');
  deathFx(S.dfx, px, py, MazeModels.colorAt(S.paint, S.time), true);
  MazeFX.flash('#ff4d5e', 0.35); MazeFX.shake(12); endStreak(true);
}
/** Exit effects, unlocked by player level. mine: louder for your own. */
function deathFx(kind, x, y, col, mine) {
  const id = (M.DEATHFX[kind | 0] || M.DEATHFX[0]).id, n = mine ? 1 : 0.6;
  switch (id) {
    case 'shatter': MazeFX.burst(x, y, { colors: [col, shade(col, 0.4), shade(col, -0.3)], n: 46 * n, speed: 7, life: 0.9, size: 0.09, shape: 'sq', g: 14, drag: 1 }); break;
    case 'confetti': MazeFX.burst(x, y, { colors: ['#ffcc33', '#ff4d5e', '#41e0f0', '#7ee081', '#ff9ad5', '#b48cff'], n: 60 * n, speed: 9, life: 1.2, size: 0.08, shape: 'sq', g: 10, drag: 2.2, up: 6 }); if (mine) A.sfx('clap'); break;
    case 'blackhole': MazeFX.swirl(x, y, [col, '#b44dff', '#ffffff'], 60 * n, 2.6, 1); MazeFX.ring(x, y, '#b44dff', 1.2, 0.9); break;
    case 'firework':
      MazeFX.burst(x, y, { colors: ['#ffffff'], n: 10 * n, speed: 3, life: 0.35, size: 0.06, dir: -Math.PI / 2, spread: 0.4 });
      setTimeout(() => { MazeFX.burst(x, y - 1.2, { colors: [col, '#ffcc33', '#ffffff'], n: 70 * n, speed: 8, life: 1.1, size: 0.07, shape: 'star', g: 3, drag: 2 }); MazeFX.ring(x, y - 1.2, col, 2.6, 0.5); if (mine) A.sfx('bomb'); }, 300);
      break;
    case 'glitch': MazeFX.burst(x, y, { colors: ['#00f0ff', '#ff2bd6', '#fcee0a'], n: 26 * n, speed: 10, life: 0.5, size: 0.1, shape: 'bar', drag: 6, spread: 0.3 });
      MazeFX.burst(x, y, { colors: ['#00f0ff', '#ff2bd6'], n: 26 * n, speed: 10, life: 0.5, size: 0.1, shape: 'bar', drag: 6, dir: Math.PI, spread: 0.3 }); if (mine) A.sfx('hacker'); break;
    case 'ghostly': MazeFX.burst(x, y, { colors: ['#e8ecff'], n: 1, speed: 0.2, life: 1.6, size: 0.2, shape: 'soul', g: -1.5, drag: 0.5, up: 0.5 }); MazeFX.sparks(x, y, '#e8ecff', 14 * n, 4, 0.6); break;
    default: MazeFX.sparks(x, y, col, 40 * n, 9, 0.9); MazeFX.ring(x, y, '#ff4d5e', 3, 0.6);
  }
}
function checkGhosts() {
  const [px, py] = M.entPos(S.me);
  for (const c of S.crates) if (c[0] !== S.grabbing && Math.hypot(c[1] - px, c[2] - py) < 0.75) { S.grabbing = c[0]; send({ t: 'grab', id: c[0], x: Math.round(px * 100) / 100, y: Math.round(py * 100) / 100, f: S.me.face }); }
  // bonus fruit
  if (S.fruit && S.fruitTried !== S.fruit.id && Math.hypot(S.fruit.x - px, S.fruit.y - py) < 0.75) { S.fruitTried = S.fruit.id; send({ t: 'fruit', id: S.fruit.id }); }
  // a fallen teammate's marker: touch it to bring them back
  for (const [id, d] of S.downs) {
    if (performance.now() > d.until) { S.downs.delete(id); continue; }
    if (d.tried > performance.now() - 800 || Math.hypot(d.x - px, d.y - py) > (myRole() === 'medic' ? M.MEDIC_REACH : 0.8)) continue;
    if (S.mode === 'versus' && (S.roster.get(id) || {}).team !== (S.roster.get(S.id) || {}).team) continue;
    d.tried = performance.now(); send({ t: 'revive', id });
  }
  // boss fireballs
  const tiny = effectOn('shrink');   // SHRINK: too small to catch: ghosts and fireballs pass right over you
  if (S.inv <= 0 && !tiny) for (const b of S.bullets) if (Math.hypot(b[0] - px, b[1] - py) < 0.5) { caught(px, py); return; }
  const small = effectOn('shrink') ? 0.5 : 1, frozenNow = effectOn('freeze');
  for (const g of S.gv) {
    if (g.st !== 1 && g.st !== 2) continue;
    if (g.st === 1 && (frozenNow || tiny)) continue;   // frozen ghosts can't hurt you, and nothing catches you while you're tiny
    const reach = (g.boss ? 1.25 : effectOn('megaghost') ? 1.05 : 0.62) * (g.st === 1 ? small : 1);   // mega ghosts and bosses reach further
    if (Math.hypot(g.x - px, g.y - py) > reach) continue;
    if (g.st === 2) {
      S.ge.push([g.i, g.ep]); if (S.ge.length > 8) S.ge.shift();
      g.st = 3; send({ t: 'ghost', i: g.i, ep: g.ep }); A.sfx('ghost');
      MazeFX.ring(g.x, g.y, '#41e0f0', 3, 0.45); MazeFX.sparks(g.x, g.y, GCOL[g.i % GCOL.length], 22, 10, 0.55); MazeFX.coins(g.x, g.y, 5); MazeFX.shake(7); A.sfx('coin');
    } else if (S.inv <= 0 && !effectOn('autopilot') && !effectOn('hacker')) {   // autopilot never gets caught; hacked ghosts are harmless
      caught(px, py); break;
    }
  }
}
function updateGhostView(dt) {
  const lv = S.lvl, k = 1 - Math.exp(-dt * 14), next = [];
  for (const s of S.gTarget) {
    let x = s.x, y = s.y;
    if (s.st === 0) { x = lv.mid - 2 + (s.i % 5); y = lv.cy + Math.sin(S.time * 4 + s.i) * 0.12; }
    let st = s.st; if (st === 2 && S.ge.some(a => a[0] === s.i && a[1] === s.ep)) st = 3;
    const prev = S.gv.find(g => g.i === s.i);
    let vx = x, vy = y;
    if (prev && Math.hypot(prev.x - x, prev.y - y) < 2.5) { vx = prev.x + (x - prev.x) * k; vy = prev.y + (y - prev.y) * k; }
    next.push({ i: s.i, x: vx, y: vy, d: s.d, st, ep: s.ep, phone: s.phone, boss: s.boss, hp: s.hp });
  }
  S.gv = next;
}

/* ---------- lobby ---------- */
async function getJSON(u) { const r = await fetch(u, { cache: 'no-store' }); if (!r.ok) throw new Error(r.status); return r.json(); }
let lobbyOn = true;
async function refreshLobby() {
  if (S.inGame) return;
  if (lobbyOn) try {
    const list = await getJSON('api/games');
    const sig = JSON.stringify(list);
    if (sig !== refreshLobby.sig) {   // only rebuild when something changed
      refreshLobby.sig = sig;
      setTxt('gameCount', list.length); $('gameCount').classList.toggle('hot', list.length > 0);
      if (!S.tabPicked) setTab(list.length ? 'join' : 'new');   // open on whichever is useful, until the player picks
      const box = $('games'); box.textContent = '';
      if (!list.length) {
        const d = document.createElement('div'); d.className = 'empty';
        const t = document.createElement('b'); t.textContent = 'No public mazes right now.';
        const h = document.createElement('span'); h.textContent = 'Start one under New maze. It appears here for everyone on this server.';
        d.append(t, h); box.appendChild(d);
      }
      for (const g of list) {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'lrow';
        const main = document.createElement('span'); main.className = 'lr-main';
        const nm = document.createElement('span'); nm.className = 'lr-name'; nm.textContent = g.name; main.appendChild(nm);
        if (g.locked) { const lk = document.createElement('span'); lk.className = 'chip private'; lk.textContent = 'Password'; main.appendChild(lk); }
        if (g.mode === 'versus') { const t = document.createElement('span'); t.className = 'chip versus'; t.textContent = 'Versus'; main.appendChild(t); }
        if (g.daily) { const t = document.createElement('span'); t.className = 'chip daily'; t.textContent = 'Daily'; main.appendChild(t); }
        const meta = document.createElement('span'); meta.className = 'lr-meta';
        const st = document.createElement('span'); st.className = 'lr-status ' + (g.lobby ? 'open' : 'playing');
        st.textContent = g.lobby ? 'In lobby' : 'Level ' + g.level;
        const pl = document.createElement('span'); pl.textContent = g.players + (g.players === 1 ? ' player' : ' players');
        meta.append(st, pl);
        const go = document.createElement('span'); go.className = 'lr-go'; go.textContent = 'Join';
        b.append(main, meta, go);
        b.title = g.locked ? 'Password protected' : 'Join ' + g.name;
        b.addEventListener('click', () => {
          clearInvite(); setVis('public');
          if (g.locked && ($('joinPwField').hidden || S.pwRoom !== g.id)) { $('joinErr').hidden = true; askPassword(g.id, g.name); return; }
          join(g.id);
        });
        box.appendChild(b);
      }
    }
  } catch (e) { /* server busy; try again later */ }
  loadScores();
}
/* ---------- new maze options: co-op / versus, and the daily maze ---------- */
S.wantMode = store.get('mm.mode') === 'versus' ? 'versus' : 'coop';
const MODE_HINT = { coop: 'Everyone works together to clear the maze.', versus: 'Two teams race to eat the most pellets. Run into an opponent to steal their streak.' };
function setMode(m) {
  S.wantMode = m; store.set('mm.mode', m);
  for (const b of document.querySelectorAll('.modes .seg-b')) { b.classList.toggle('on', b.dataset.mode === m); b.setAttribute('aria-checked', b.dataset.mode === m ? 'true' : 'false'); }
  $('modeHint').textContent = MODE_HINT[m];
}
for (const b of document.querySelectorAll('.modes .seg-b')) b.addEventListener('click', () => setMode(b.dataset.mode));
setMode(S.wantMode);
$('dailyBtn').addEventListener('click', () => { clearInvite(); S.dailyJoin = true; join(); });

/* ---------- leaderboards: all time, this week, today's daily maze ---------- */
S.board = '';
const BOARD_HINT = { '': 'Best run per player, ever.', week: 'Best runs since Monday. Resets every week.', day: 'Today’s daily maze: everyone plays the same layouts.' };
async function loadScores() {
  try {
    const sc = await getJSON('api/scores' + (S.board ? '?board=' + S.board : ''));
    const ol = $('scores'); ol.textContent = '';
    if (!sc.length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = S.board ? 'No scores here yet. Be the first!' : 'No scores yet.'; ol.appendChild(li); }
    for (const s of sc) {
      const li = document.createElement('li');
      const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = s.n + ' ';
      if (s.reg) { nm.appendChild(verifiedBadge()); nm.append(' '); nm.dataset.uid = s.uid; nm.classList.add('linky'); }
      const sm = document.createElement('small'); sm.textContent = 'level ' + s.lv; nm.appendChild(sm);
      if (s.mods) { const md = document.createElement('span'); md.className = 'modb'; md.textContent = '×' + M.modMult(s.mods).toFixed(2); md.title = 'Modifiers: ' + M.MODS.filter(m => s.mods & m.bit).map(m => m.name).join(', '); nm.append(' ', md); }
      const v = document.createElement('span'); v.className = 'sc'; v.textContent = (s.sc | 0).toLocaleString();
      li.append(nm, v); ol.appendChild(li);
    }
  } catch (e) { /* ignore */ }
  setTxt('boardHint', BOARD_HINT[S.board] || '');
}
for (const b of document.querySelectorAll('.boards .seg-b')) b.addEventListener('click', () => {
  S.board = b.dataset.board;
  for (const x of document.querySelectorAll('.boards .seg-b')) { x.classList.toggle('on', x === b); x.setAttribute('aria-checked', x === b ? 'true' : 'false'); }
  loadScores();
});

/* ---------- profile cards (click a verified name) ---------- */
document.addEventListener('click', e => {
  const el = e.target.closest('[data-uid]'); if (!el || !(+el.dataset.uid > 0)) return;
  e.preventDefault(); openProfile(+el.dataset.uid);
});
async function openProfile(uid) {
  let pr; try { pr = await getJSON('api/profile?uid=' + uid); } catch (e) { return; }
  $('pfName').textContent = pr.name; $('pfName').appendChild(verifiedBadge());
  $('pfSince').textContent = 'Playing since ' + new Date(pr.since).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const favIdx = Math.max(0, M.MODELS.findIndex(m => m.id === pr.fav));
  const g = $('pfAv').getContext('2d'); g.clearRect(0, 0, 160, 160);
  MazeModels.draw(g, looksOf(pr.name, favIdx), 80, 84, 52, M.MODELS[favIdx].colors[0], 0, 0.45, 0);
  const st = $('pfStats'); st.textContent = '';
  for (const [k, v] of [['Player level', M.playerLevel(pr.xp | 0) + ' · ' + (pr.xp | 0).toLocaleString() + ' XP'], ['Best score', (pr.best | 0).toLocaleString()], ['Highest level', pr.bestLevel || '–'], ['Levels cleared', pr.cleared || 0], ['Games', pr.games || 0],
    ['Favourite', pr.fav ? (M.MODELS[favIdx] || {}).name : '–']]) {
    const d = document.createElement('div'); const b = document.createElement('b'); b.textContent = v; const s = document.createElement('span'); s.className = 'k'; s.textContent = k; d.append(b, s); st.appendChild(d);
  }
  const got = new Map(pr.achievements.map(a => [a.id, a.at])), box = $('pfAch'); box.textContent = '';
  for (const a of M.ACHIEVEMENTS) {
    const d = document.createElement('div'); d.className = 'ach' + (got.has(a.id) ? ' got' : '');
    d.title = a.desc + (got.has(a.id) ? ' · earned ' + new Date(got.get(a.id)).toLocaleDateString() : ' · not yet');
    const n = document.createElement('b'); n.textContent = a.name; const s = document.createElement('span'); s.textContent = a.desc; d.append(n, s); box.appendChild(d);
  }
  setTxt('pfAchCount', got.size + ' / ' + M.ACHIEVEMENTS.length);
  $('profileOv').hidden = false; $('pfClose').focus();
}
$('pfClose').addEventListener('click', () => { $('profileOv').hidden = true; });
$('profileOv').addEventListener('click', e => { if (e.target === $('profileOv')) $('profileOv').hidden = true; });
addEventListener('keydown', e => { if (e.key === 'Escape' && !$('profileOv').hidden) $('profileOv').hidden = true; });

/* ---------- emotes (keys 1-4) and cheers from players who are out ---------- */
const EMOTES = ['👍', '😂', '😱', '❤️'], CHEERS = ['👏', '🔥', '🎉'];
S.emotes = new Map(); S.cheers = [];
function emote(e) { if (S.inGame && S.ws) send({ t: 'emo', e }); }
for (const b of document.querySelectorAll('.emo-b')) b.addEventListener('click', () => { emote(+b.dataset.e); b.blur(); });
for (const b of document.querySelectorAll('.cheer-b')) b.addEventListener('click', () => { send({ t: 'cheer', e: +b.dataset.e }); b.blur(); });
addEventListener('keydown', e => {
  if (!S.inGame || /INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
  const k = ['Digit1', 'Digit2', 'Digit3', 'Digit4'].indexOf(e.code);
  if (k >= 0) { if ((S.over || !S.alive) && k < 3) send({ t: 'cheer', e: k }); else emote(k); e.preventDefault(); }
});
function drawEmotes(T) {
  const now = performance.now();
  for (const [id, em] of S.emotes) {
    if (now > em.until) { S.emotes.delete(id); continue; }
    let x, y;
    if (id === S.id) { if (!S.alive) continue; [x, y] = M.entPos(S.me); }
    else { const p = S.players.find(q => q.id === id); if (!p || !p.al) continue; const o = S.ov.get(id) || p; x = o.x; y = o.y; }
    const k = Math.min(1, (em.until - now) / 300, (now - em.at) / 150), cx = (x + .5) * T, cy = (y + .5) * T - T * 1.25 - (1 - k) * T * 0.2, w = T * 1.05;
    ctx.save(); ctx.globalAlpha = Math.max(0, k);
    ctx.fillStyle = 'rgba(17,12,43,0.92)'; ctx.strokeStyle = '#00f0ff'; ctx.lineWidth = Math.max(1, T * 0.05);
    ctx.beginPath(); ctx.roundRect ? ctx.roundRect(cx - w / 2, cy - w / 2, w, w, T * 0.25) : ctx.rect(cx - w / 2, cy - w / 2, w, w); ctx.fill(); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx - T * 0.12, cy + w / 2); ctx.lineTo(cx, cy + w / 2 + T * 0.18); ctx.lineTo(cx + T * 0.12, cy + w / 2); ctx.fill();
    ctx.font = Math.round(T * 0.62) + 'px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(EMOTES[em.e] || '', cx, cy + T * 0.04);
    ctx.restore();
  }
}
function drawCheers() {
  const now = performance.now();
  S.cheers = S.cheers.filter(c => now - c.at < 2600);
  if (!S.cheers.length) return;
  ctx.save(); ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  for (const c of S.cheers) {
    const k = (now - c.at) / 2600, x = c.x * CW + Math.sin(k * 9 + c.x * 20) * 14, y = CH - 30 - k * CH * 0.55;
    ctx.globalAlpha = k < 0.8 ? 1 : (1 - k) / 0.2;
    ctx.font = Math.round(30 + 10 * Math.sin(k * 3.14)) + 'px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif'; ctx.fillText(c.ch || '', x, y);
    ctx.font = '600 11px "IBM Plex Mono", monospace'; ctx.fillStyle = '#c9cdfb'; ctx.fillText(c.nm, x, y + 26);
  }
  ctx.restore();
}

/* ---------- toasts (achievements and other little news) ---------- */
function toast(title, text, kind = '') {
  const t = document.createElement('div'); t.className = 'toast ' + kind;
  const b = document.createElement('b'); b.textContent = title; const s = document.createElement('span'); s.textContent = text;
  t.append(b, s); $('toasts').appendChild(t);
  setTimeout(() => t.classList.add('out'), 4200); setTimeout(() => t.remove(), 4800);
}

/* ---------- player level, trails and exit effects ----------
   XP is earned by accounts (passkey sign-in); the server checks unlocks when you join. */
const PROG = { on: false };
const myLevel = () => (ME.user ? M.playerLevel(ME.user.xp | 0) : 0);
S.trail = Math.max(0, parseInt(store.get('mm.trail'), 10) || 0); S.dfx = Math.max(0, parseInt(store.get('mm.dfx'), 10) || 0);
function showLevel() {
  $('progBox').hidden = !PROG.on;
  if (!PROG.on) return;
  const lv = myLevel(), xp = ME.user ? ME.user.xp | 0 : 0;
  setTxt('plvBadge', lv || '–'); $('plvBadge').classList.toggle('guest', !ME.user);
  if (!ME.user) { setTxt('plvName', 'Guest'); setTxt('xpTxt', ''); $('xpFill').style.width = '0%'; }
  else if (lv >= M.MAX_PLEVEL) { setTxt('plvName', 'Player level ' + lv); setTxt('xpTxt', xp.toLocaleString() + ' XP · max level'); $('xpFill').style.width = '100%'; }
  else {
    const a = M.xpFor(lv), b = M.xpFor(lv + 1), k = (xp - a) / (b - a);
    setTxt('plvName', 'Player level ' + lv); setTxt('xpTxt', (xp - a).toLocaleString() + ' / ' + (b - a).toLocaleString() + ' XP');
    $('xpFill').style.width = (k * 100).toFixed(1) + '%'; $('xpBar').setAttribute('aria-valuenow', String(Math.round(k * 100)));
  }
  const next = [...M.TRAILS, ...M.DEATHFX].filter(c => c.at > lv).sort((x, y) => x.at - y.at)[0];
  setTxt('progHint', !ME.user ? 'Create an account (or sign in) to earn XP from every game, level up and unlock trails and exit effects.'
    : next ? 'Next unlock at level ' + next.at + ': ' + next.name + '. Achievements and challenges give big XP boosts.' : 'Everything unlocked. Show it off.');
  if (buildCosmetics.lv !== lv) buildCosmetics();
}
function buildCosmetics() {
  const lv = myLevel(); buildCosmetics.lv = lv;
  for (const [box, list, key, store_] of [['trailPick', M.TRAILS, 'trail', 'mm.trail'], ['dfxPick', M.DEATHFX, 'dfx', 'mm.dfx']]) {
    if (!ME.user && S[key]) S[key] = 0;
    if (ME.user && list[S[key]] && list[S[key]].at > lv) S[key] = 0;
    const el = $(box); el.textContent = '';
    list.forEach((c, i) => {
      const open = c.at <= Math.max(1, lv), b = document.createElement('button'); b.type = 'button';
      b.className = 'cos' + (i === S[key] ? ' on' : '') + (open ? '' : ' locked'); b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(i === S[key]));
      b.textContent = c.name; b.title = open ? c.name : 'Reach player level ' + c.at + ' to unlock';
      if (!open) { const l = document.createElement('small'); l.textContent = 'Lv ' + c.at; b.appendChild(l); }
      b.addEventListener('click', () => {
        if (!open) { flashLock(b); return; }
        S[key] = i; store.set(store_, String(i)); buildCosmetics(); A.unlock(); A.sfx('eat');
      });
      el.appendChild(b);
    });
  }
}
/* ---------- daily and weekly challenges (title screen tab) ---------- */
function untilText(ms) { const h = Math.max(0, ms) / 36e5; return h >= 48 ? Math.floor(h / 24) + ' days' : h >= 1 ? Math.floor(h) + ' h ' + Math.floor((h % 1) * 60) + ' min' : Math.ceil(h * 60) + ' min'; }
async function loadChallenges() {
  let st; try { st = await getJSON('api/challenges'); } catch (e) { return; }
  for (const [list, el, ends, label, xp] of [[st.day, 'chalDay', 'chalDayEnds', 'New ones in ', st.xp.daily], [st.week, 'chalWeek', 'chalWeekEnds', 'Resets in ', st.xp.weekly]]) {
    setTxt(ends, label + untilText(list.ends - Date.now()));
    const ul = $(el); ul.textContent = '';
    for (const c of list.list) {
      const li = document.createElement('li'); li.className = 'chal' + (c.done ? ' done' : '');
      const top = document.createElement('div'); top.className = 'chal-top';
      const t = document.createElement('b'); t.textContent = c.text; const r = document.createElement('span'); r.className = 'chal-xp'; r.textContent = c.done ? 'Done ✓' : '+' + xp + ' XP';
      top.append(t, r);
      const bar = document.createElement('div'); bar.className = 'xpbar'; const fill = document.createElement('i'); fill.style.width = Math.min(100, c.value * 100 / c.goal).toFixed(1) + '%'; bar.appendChild(fill);
      const n = document.createElement('small'); n.className = 'hint'; n.textContent = st.loggedIn ? c.value.toLocaleString() + ' / ' + c.goal.toLocaleString() : '';
      li.append(top, bar, n); ul.appendChild(li);
    }
  }
  setTxt('chalHint', st.loggedIn ? 'Everyone on this server gets the same challenges. Finish one for bonus XP.' : 'Create an account (or sign in) to track your progress and earn XP. Everyone gets the same challenges.');
}
setInterval(() => { if (!S.inGame && !$('paneChal').hidden) loadChallenges(); }, 15000);

/** Blue verified tick for names claimed by an account. */
const BADGE_PATH = (() => {   // a 12-point scalloped rosette
  let d = ''; for (let i = 0; i < 24; i++) { const a = (i / 24) * Math.PI * 2 - Math.PI / 2, r = i % 2 ? 9.2 : 11.6; d += (i ? 'L' : 'M') + (12 + Math.cos(a) * r).toFixed(2) + ' ' + (12 + Math.sin(a) * r).toFixed(2); }
  return d + 'Z';
})();
function verifiedBadge() {
  const s = document.createElement('span'); s.className = 'verified'; s.title = 'Verified: this name belongs to a registered player'; s.setAttribute('role', 'img'); s.setAttribute('aria-label', 'verified');
  s.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + BADGE_PATH + '" fill="#1d9bf0" stroke="#1d9bf0" stroke-width="1.6" stroke-linejoin="round"/><path d="M7.4 12.4l3.1 3.1 6.1-6.6" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  return s;
}
/* ---------- accounts (passkeys) ----------
   Create account makes a passkey on this device and claims the name in the name box. Signed in,
   your name box edits your account name (saved when you leave the box or press Enter) and your
   scores follow you whatever you're called. */
const ME = { user: null, saved: '', busy: false, secureUrl: '' };   // secureUrl: the server's HTTPS address, if it has one
function acctMsg(text, bad) { const el = $('acctMsg'); el.hidden = !text; el.textContent = text || ''; el.classList.toggle('bad', !!bad); }
function showAccount(me) {
  ME.user = me && me.user ? me.user : null;
  const why = Passkey.blocked();
  $('acctOut').hidden = !!ME.user; $('acctIn').hidden = !ME.user;
  for (const b of ['createBtn', 'signinBtn', 'addPkBtn']) $(b).disabled = !!why || ME.busy;
  setTxt('acctHint', why ? why + (ME.secureUrl ? ' They work at ' + ME.secureUrl + '.' : '') : 'Claims your name and keeps your scores, XP and unlocks on any device. Your device makes a passkey, so there’s no password. Guests can still play.');
  $('acctHint').classList.toggle('bad', !!why);
  $('pkNudge').hidden = true; $('moveBtn').hidden = true;
  if (ME.user) {
    const n = ME.user.passkeys | 0;
    $('acctId').textContent = '#' + ME.user.uid;
    setTxt('pkCount', n ? n + (n === 1 ? ' passkey' : ' passkeys') : 'no passkey yet');
    $('adminLink').hidden = !ME.user.admin;
    $('addPkBtn').classList.toggle('urgent', !n && !why);
    if (!n) {
      $('pkNudge').hidden = false;
      setTxt('pkNudge', !why ? 'This account has no passkey yet. Add one now, or you won’t be able to sign back in once this session ends.'
        : ME.secureUrl ? 'This account has no passkey yet, and passkeys don’t work on this address. Continue on ' + ME.secureUrl + ' to add one: you’ll stay signed in.'
        : 'This account has no passkey yet. ' + why);
      $('moveBtn').hidden = !why || !ME.secureUrl;
    }
    $('nameIn').value = ME.saved = ME.user.name; store.set('mm.name', ME.user.name);
    $('nameIn').title = 'Your account name. Change it here; your scores stay with you.';
    // unlocks follow the account: take the best of this browser and the account, and save it back
    recordCleared(Math.max(clearedLevel, ME.user.cleared | 0)); recordLevel(Math.max(bestLevel, ME.user.best | 0));
    if (clearedLevel > (ME.user.cleared | 0) || bestLevel > (ME.user.best | 0))
      fetch('api/me/progress', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cleared: clearedLevel, best: bestLevel }) }).catch(() => {});
  } else $('nameIn').title = '';
  PROG.on = !!ME.user || !why; showLevel(); buildCosmetics();
}
async function saveAccountName() {
  if (!ME.user) return;
  const want = $('nameIn').value.trim();
  if (!want || want === ME.saved) { if (!want) $('nameIn').value = ME.saved; return; }
  try {
    const r = await fetch('api/me/name', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: want }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { acctMsg(j.error || 'Couldn’t change your name.', true); return; }
    ME.saved = ME.user.name = j.name; $('nameIn').value = j.name; store.set('mm.name', j.name);
    acctMsg('Name saved. Your scores now show as ' + j.name + '.');
    refreshLobby();
  } catch (e) { acctMsg('Couldn’t reach the server.', true); }
}
/** Runs one passkey step with the buttons locked, so a second click can't start another prompt. */
async function passkeyStep(prompt, run) {
  if (ME.busy) return;
  ME.busy = true; showAccount({ user: ME.user }); acctMsg(prompt);
  try { await run(); }
  catch (e) { acctMsg(Passkey.errorText(e), true); }
  finally { ME.busy = false; showAccount({ user: ME.user }); }
}
$('nameIn').addEventListener('change', saveAccountName);
$('nameIn').addEventListener('keydown', e => { if (e.key === 'Enter' && ME.user && $('nameIn').value.trim() !== ME.saved) { e.preventDefault(); saveAccountName(); } });
$('createBtn').addEventListener('click', () => {
  const name = $('nameIn').value.trim();
  if (!name) { $('nameIn').focus(); acctMsg('Type the name you want in the name box first: your account claims it.', true); return; }
  passkeyStep('Follow your browser’s passkey prompt to create the account…', async () => {
    const r = await Passkey.create(name);
    ME.user = r.user; acctMsg('Account created. “' + r.user.name + '” is yours now: nobody else can play as it.');
    refreshLobby();
  });
});
$('signinBtn').addEventListener('click', () => passkeyStep('Pick your passkey…', async () => {
  const r = await Passkey.signIn();
  ME.user = r.user; acctMsg('Signed in as ' + r.user.name + '.');
}));
$('addPkBtn').addEventListener('click', () => passkeyStep('Follow your browser’s prompt. To use another phone or a password manager, pick it there.', async () => {
  const r = await Passkey.create();
  ME.user = r.user; acctMsg('Passkey added. You can sign in with it from now on.');
}));
$('moveBtn').addEventListener('click', async () => {   // carry this sign-in over to the HTTPS address
  try {
    const r = await fetch('api/me/link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.url) throw new Error(j.error || 'Couldn’t make the link.');
    location.href = j.url;
  } catch (e) { acctMsg(e.message, true); }
});
$('logoutBtn').addEventListener('click', async () => {
  if (ME.user && !(ME.user.passkeys | 0) && !confirm('This account has no passkey yet, so you won’t be able to sign back in. Sign out anyway?')) return;
  try { await Passkey.signOut(); } catch (e) { /* ignore */ }
  showAccount({ user: null }); acctMsg('Signed out. You’re playing as a guest.');
});
{ // a one-time sign-in link from the server admin (#signin=…): use it, and take it out of the address bar
  const link = /^#signin=([\w-]{20,100})$/.exec(location.hash);
  if (link) {
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
    Passkey.useLink(link[1]).then(r => {
      showAccount(r);
      acctMsg('Signed in as ' + r.user.name + ' with a one-time link.' + (r.user.passkeys ? '' : ' Add a passkey below so you can sign in again later.'));
    }).catch(e => { getJSON('api/me').then(showAccount).catch(() => {}); acctMsg(e.message, true); });
  } else getJSON('api/me').then(showAccount).catch(() => showAccount(null));
}
getJSON('api/info').then(info => {
  lobbyOn = !!info.lobby;
  if (info.secureUrl && info.secureUrl !== location.origin) { ME.secureUrl = info.secureUrl; showAccount({ user: ME.user }); }
  if (!lobbyOn) { const g = $('games'); g.textContent = ''; const d = document.createElement('div'); d.className = 'empty'; const t = document.createElement('b'); t.textContent = 'This server keeps its mazes unlisted.'; const h = document.createElement('span'); h.textContent = 'Ask a friend for their invite link or seed, or start your own.'; d.append(t, h); g.appendChild(d); document.querySelector('#paneJoin .live').hidden = true; $('gameCount').hidden = true; if (!S.tabPicked) setTab('new'); }
  if (info.name && info.name !== 'Munch Maze') document.title = info.name + ' · Munch Maze';
  if (info.defaultSeed && !$('seedIn').value) $('seedIn').placeholder = 'Leave blank for ' + info.defaultSeed;
}).catch(() => {});
refreshLobby(); setInterval(refreshLobby, 3000);

/* Easter egg: play as "Peanut" and you're a waddling duck with your own song.
   Anyone named Peanut shows up as a duck for everyone; only Peanut hears the song. */
const isPeanut = nm => String(nm || '').trim().toLowerCase() === 'peanut';
// more secret names: each turns you into someone else, for everyone to see
const EGGS = { peanut: 'duck', banana: 'banana', robot: 'robot' };
const EGG_NAMES = { duck: 'Duck', banana: 'Banana', robot: 'Robot' };
const eggOf = nm => EGGS[String(nm || '').trim().toLowerCase()] || '';
const isDisco = nm => String(nm || '').trim().toLowerCase() === 'disco';
const looksOf = (nm, mdl) => eggOf(nm) || mdl;
/* Title screen tabs: Join a game / New maze / Top scores */
function setTab(name) {
  for (const [id, pane] of [['tabJoin', 'paneJoin'], ['tabNew', 'paneNew'], ['tabScores', 'paneScores'], ['tabChal', 'paneChal']]) {
    const on = id === 'tab' + name[0].toUpperCase() + name.slice(1);
    $(id).classList.toggle('on', on); $(id).setAttribute('aria-selected', on ? 'true' : 'false'); $(pane).hidden = !on;
  }
  if (name === 'chal') loadChallenges();
}
for (const [id, name] of [['tabJoin', 'join'], ['tabNew', 'new'], ['tabScores', 'scores'], ['tabChal', 'chal']]) $(id).addEventListener('click', () => { S.tabPicked = true; setTab(name); });
$('toNewBtn').addEventListener('click', () => { S.tabPicked = true; setTab('new'); });
$('paneNew').addEventListener('focusin', () => { S.tabPicked = true; });
/* Big animated portrait of the chosen character on the title screen. */
function drawHero() {
  if ($('startOv').hidden) return;
  const cv = $('heroCv'), g = cv.getContext('2d'), w = cv.width, t = S.time;
  g.clearRect(0, 0, w, w);
  const col = MazeModels.colorAt(S.paint, t);
  const halo = g.createRadialGradient(w / 2, w / 2, w * 0.12, w / 2, w / 2, w * 0.5);
  halo.addColorStop(0, col + '55'); halo.addColorStop(1, col + '00');
  g.fillStyle = halo; g.fillRect(0, 0, w, w);
  const chew = MazeFX.reduced() ? 0.45 : 0.5 + 0.5 * Math.sin(t * 7);
  setTxt('charName', EGG_NAMES[eggOf($('nameIn').value)] || (isDisco($('nameIn').value) ? M.MODELS[S.model].name + ' · Disco' : M.MODELS[S.model].name));
  MazeModels.draw(g, looksOf($('nameIn').value, S.model), w / 2, w / 2 + Math.sin(t * 2) * (MazeFX.reduced() ? 0 : 3), w * 0.3, S.paint, 0, chew, t);
}
function askPassword(room, name) {
  S.tabPicked = true; setTab('join');
  S.pwRoom = room || '';   // remembered so pressing Enter the maze retries the same lobby
  $('joinPwLabel').textContent = name ? 'Password for ' + name : 'Lobby password';
  $('joinPwField').hidden = false; $('joinPwIn').value = ''; updateVisHint(); $('joinPwIn').focus();
}
function join(roomId) {
  if (typeof roomId !== 'string' && !$('joinPwField').hidden && S.pwRoom) roomId = S.pwRoom;   // retrying a locked lobby
  S.room = typeof roomId === 'string' ? roomId : '';   // set when joining from the list
  S.pw = $('joinPwField').hidden ? '' : $('joinPwIn').value.slice(0, 64);
  S.setpw = $('visIn').value === 'public' && !S.inviteKey ? $('setpwIn').value.slice(0, 64) : '';
  S.lname = $('lnameIn').value.trim().slice(0, 32); store.set('mm.lname', S.lname);
  S.name = ($('nameIn').value.trim() || 'Player').slice(0, 16);
  store.set('mm.name', S.name); store.set('mm.mdlId', M.MODELS[S.model].id); store.set('mm.ci', String(S.ci));
  S.seed = M.slug($('seedIn').value);
  S.vis = S.inviteKey ? 'private' : ($('visIn').value === 'private' ? 'private' : 'public');
  S.key = '';
  store.set('mm.vis', $('visIn').value);
  A.unlock();
  if (A.setCustomTrack) A.setCustomTrack(isPeanut(S.name) ? 'custom/peanut.mp3' : null);   // Peanut's song, if the server has it
  $('joinErr').hidden = true;
  $('playBtn').disabled = true; $('playBtn').textContent = 'Connecting…';
  S.wantGame = true; clearTimeout(S.reconnectT);
  if (S.ws) { const old = S.ws; S.ws = null; old.close(); }
  connect();
}
function leave() {
  S.wantGame = false; S.inGame = false; clearTimeout(S.reconnectT);
  if (S.ws) { const old = S.ws; S.ws = null; try { old.send(JSON.stringify({ t: 'bye' })); } catch (e) { /* ignore */ } old.close(); }
  $('startOv').hidden = false; $('overOv').hidden = true; $('leaveBtn').hidden = true; $('app').classList.remove('ingame');
  $('seedIn').value = ''; setNet('Not in a maze yet.');   // a new maze gets a new random seed unless you type one
  A.stopMusic(); A.setFright(false); MazeFX.clear(); MazeNuke.clear(); if (A.nukeAlarm) A.nukeAlarm(false); S.nukeIn = 0; S.vote = null; $('voteOv').hidden = true; endStreak(true); S.eatQ = []; S.ph = 0; S.host = 0; updateReady();
  $('visChip').hidden = true; S.key = ''; clearInvite();
  try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
  refreshLobby();
}

/* ---------- rendering ---------- */
const cv = $('cv'), ctx = cv.getContext('2d'), stage = $('stage');
let CW = 1, CH = 1, DPR = 1;
function resize() { const r = stage.getBoundingClientRect(); DPR = Math.min(2, window.devicePixelRatio || 1); CW = Math.max(1, r.width); CH = Math.max(1, r.height); cv.width = Math.round(CW * DPR); cv.height = Math.round(CH * DPR); S.mazeKey = ''; makeStars(); }

/* Cached sprites: glowing dots for pellets, bulbs and player auras. */
const spriteCache = new Map();
function glowSprite(color, core, glow, coreColor) {
  const key = color + '|' + core + '|' + glow + '|' + (coreColor || '');
  let c = spriteCache.get(key); if (c) return c;
  const R = Math.ceil(core + glow), s = R * 2 + 2; c = document.createElement('canvas'); c.width = c.height = s;
  const g = c.getContext('2d'), m = s / 2;
  const rg = g.createRadialGradient(m, m, 0, m, m, R);
  rg.addColorStop(0, coreColor || '#ffffff'); rg.addColorStop(Math.min(0.95, core / R), color);
  rg.addColorStop(Math.min(0.98, core / R + 0.08), hexA(color, 0.35)); rg.addColorStop(1, hexA(color, 0));
  g.fillStyle = rg; g.fillRect(0, 0, s, s);
  if (spriteCache.size > 200) spriteCache.clear();
  spriteCache.set(key, c); return c;
}
function hexA(hex, a) { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},${a})`; }
function hsl(h, s, l) { return `hsl(${h} ${s}% ${l}%)`; }
function hslHex(h, s, l) {   // 'rrggbb'
  s /= 100; l /= 100; const k = n => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = n => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1))))).toString(16).padStart(2, '0');
  return f(0) + f(8) + f(4);
}
/* Theme scenery behind the maze: snow, embers, bubbles or drifting stars (screen space). */
const themeParts = [];
function drawThemeFx(dt, th) {
  if (!th || th.fx === 'none' || MazeFX.reduced()) return;
  const want = Math.round(Math.min(90, CW * CH / 14000));
  while (themeParts.length < want) themeParts.push({ x: Math.random() * CW, y: Math.random() * CH, s: Math.random(), w: Math.random() * 6.28 });
  ctx.save();
  for (const p of themeParts) {
    p.w += dt * (1 + p.s);
    if (th.fx === 'snow') { p.y += dt * (18 + p.s * 30); p.x += Math.sin(p.w) * dt * 12; }
    else if (th.fx === 'embers') { p.y -= dt * (20 + p.s * 40); p.x += Math.sin(p.w * 1.5) * dt * 16; }
    else if (th.fx === 'bubbles') { p.y -= dt * (14 + p.s * 26); p.x += Math.sin(p.w) * dt * 8; }
    else { p.x -= dt * (6 + p.s * 14); }
    if (p.y > CH + 10) { p.y = -10; p.x = Math.random() * CW; } if (p.y < -10) { p.y = CH + 10; p.x = Math.random() * CW; } if (p.x < -10) { p.x = CW + 10; p.y = Math.random() * CH; }
    const r = 1 + p.s * 2.4;
    if (th.fx === 'snow') { ctx.globalAlpha = 0.35 + p.s * 0.4; ctx.fillStyle = '#e8f8ff'; ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, 7); ctx.fill(); }
    else if (th.fx === 'embers') { ctx.globalAlpha = (0.4 + 0.5 * Math.abs(Math.sin(p.w * 3))) * (0.5 + p.s * 0.5); ctx.fillStyle = p.s > 0.5 ? '#ffb347' : '#ff5a2a'; ctx.fillRect(p.x, p.y, r * 0.9, r * 0.9); }
    else if (th.fx === 'bubbles') { ctx.globalAlpha = 0.25 + p.s * 0.3; ctx.strokeStyle = '#a5ffe3'; ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(p.x, p.y, r * 1.6, 0, 7); ctx.stroke(); }
    else { ctx.globalAlpha = 0.3 + 0.5 * Math.abs(Math.sin(p.w)); ctx.fillStyle = '#ffffff'; ctx.fillRect(p.x, p.y, r * 0.7, r * 0.7); }
  }
  ctx.restore();
}
function blit(sp, x, y, scale = 1) { const w = sp.width * scale; ctx.drawImage(sp, x - w / 2, y - w / 2, w, w); }

/* Background: flying through space (see space.js). Warp speed follows the game:
   a slow cruise in the lobby, faster as levels speed up, and a hyperspace burst between levels. */
function makeStars() { /* space.js sizes itself */ }
new ResizeObserver(resize).observe(stage); resize();
const STREAK_WARP = 1.1;   // star speed at a 100+ streak (level clear hyperspace is 0.55)
function warpTarget() {
  if (!S.inGame) return 0.07;
  if (S.ph === 3) return 0.06;                 // lobby: cruising
  if (S.ph === 1) return 0.55;                 // level clear: jump to hyperspace
  if (S.ph === 2) return 0.1;
  const base = 0.12 * Math.min(2.5, Math.pow(M.speedMult(S.L), 0.8));
  // the streak pushes towards full warp, reached at a 100 streak; the curve makes even short streaks visible
  const k = Math.sqrt(Math.min(S.streak, 100) / 100);
  return base + (STREAK_WARP - base) * k;
}
function drawBackground(dt, hue, beat) {
  const g = ctx.createRadialGradient(CW / 2, CH / 2, 0, CW / 2, CH / 2, Math.max(CW, CH) * 0.75);
  g.addColorStop(0, `hsl(${hue} 50% ${9 + beat * 2}%)`); g.addColorStop(0.55, '#090b1e'); g.addColorStop(1, '#04050d');
  ctx.fillStyle = g; ctx.fillRect(0, 0, CW, CH);
  if (window.MazeSpace) MazeSpace.draw(ctx, dt, CW, CH, { warp: warpTarget(), hue, reduced: MazeFX.reduced() });
}

/* Maze: neon tubes with a baked glow, plus a separate glow layer that pulses with the beat. */
function buildMaze(lv, T, col, hot) {
  const P = T;   // padding so the outer glow isn't clipped
  const c = document.createElement('canvas'); c.width = lv.W * T + 2 * P; c.height = lv.H * T + 2 * P; const g = c.getContext('2d'); g.translate(P, P);
  const isW = (x, y) => x >= 0 && y >= 0 && x < lv.W && y < lv.H && lv.t[y * lv.W + x] === 1;
  g.fillStyle = 'rgba(255,154,213,0.07)';
  for (let x = lv.mid - 2; x <= lv.mid + 2; x++) g.fillRect(x * T, lv.cy * T, T, T);
  const path = new Path2D();
  for (let y = 0; y < lv.H; y++) for (let x = 0; x < lv.W; x++) {
    if (!isW(x, y)) continue; const cx = (x + .5) * T, cy = (y + .5) * T;
    path.moveTo(cx, cy); path.lineTo(cx + .01, cy);
    if (isW(x + 1, y)) { path.moveTo(cx, cy); path.lineTo(cx + T, cy); }
    if (isW(x, y + 1)) { path.moveTo(cx, cy); path.lineTo(cx, cy + T); }
  }
  g.lineCap = 'round'; g.lineJoin = 'round';
  const w = T * 0.62, rim = Math.max(1.5, T * 0.1);
  g.shadowColor = col; g.shadowBlur = T * 0.7; g.strokeStyle = col; g.lineWidth = w; g.stroke(path);
  g.shadowBlur = 0; g.strokeStyle = '#0c0f30'; g.lineWidth = Math.max(1, w - 2 * rim); g.stroke(path);
  g.strokeStyle = hot; g.globalAlpha = 0.55; g.lineWidth = Math.max(1, rim * 0.45);
  g.save(); g.translate(-rim * 0.35, -rim * 0.35); g.stroke(path); g.restore(); g.globalAlpha = 1;
  g.fillStyle = '#ff9ad5'; g.shadowColor = '#ff9ad5'; g.shadowBlur = T * 0.4; g.fillRect(lv.mid * T, (lv.cy - 1) * T + T * .42, T, T * .16); g.shadowBlur = 0;
  // glow layer
  const gl = document.createElement('canvas'); gl.width = c.width; gl.height = c.height; const q = gl.getContext('2d'); q.translate(P, P);
  q.lineCap = 'round'; q.lineJoin = 'round'; q.filter = `blur(${Math.max(2, T * 0.35)}px)`; q.strokeStyle = col; q.lineWidth = w * 1.1; q.stroke(path);
  return { c, gl };
}
function ensureMaze(T) {
  const lv = S.lvl, key = S.seed + '|' + lv.L + '|' + T; if (S.mazeKey === key) return;
  S.mazeKey = key;
  const th = M.themeFor(lv.L), hue = th.hue(lv.L);
  const m = buildMaze(lv, T, hsl(hue, th.sat, 62), hsl(hue, 100, 88));
  S.mazeCv = m.c; S.mazeGlow = m.gl;
  // marquee bulbs sit on the outer wall
  S.bulbs = [];
  for (let x = 0; x < lv.W; x++) S.bulbs.push([x, 0]);
  for (let y = 1; y < lv.H; y++) S.bulbs.push([lv.W - 1, y]);
  for (let x = lv.W - 2; x >= 0; x--) S.bulbs.push([x, lv.H - 1]);
  for (let y = lv.H - 2; y > 0; y--) S.bulbs.push([0, y]);
  S.bulbs = S.bulbs.filter(([x, y]) => lv.t[y * lv.W + x] === 1);
}
function drawBulbs(T) {
  // Marquee bulbs on the outer wall: small, soft and slow so they frame the maze without glaring.
  const n = S.bulbs.length, hot = S.streakTier >= 3, between = S.ph === 1 || S.ph === 2;
  const speed = MazeFX.reduced() ? 0 : hot ? 14 : between ? 4 : 6, phase = Math.floor(S.time * speed);
  ctx.save();
  for (let i = 0; i < n; i++) {
    const [x, y] = S.bulbs[i], cx = (x + .5) * T, cy = (y + .5) * T;
    const on = (i + phase) % 5 === 0;
    if (on) {
      const col = hot ? hsl((i * 12 + S.time * 120) % 360, 80, 62) : (i % 2 ? '#e8b84a' : '#e58cc0');
      ctx.globalAlpha = hot ? 0.75 : 0.55;
      blit(glowSprite(col.startsWith('#') ? col : '#ff9a3c', T * 0.07, T * 0.18, col.startsWith('#') ? '#fff0d0' : '#ffffff'), cx, cy);
    } else {
      ctx.globalAlpha = 1; ctx.fillStyle = 'rgba(255,255,255,0.07)';
      ctx.beginPath(); ctx.arc(cx, cy, T * 0.06, 0, Math.PI * 2); ctx.fill();
    }
  }
  ctx.restore();
}

function drawPac(x, y, T, paint, face, mouth, glow = true, mdl = 0, dying = 0) {
  const cx = (x + .5) * T, cy = (y + .5) * T, r = T * .44 * (S.inGame && effectOn('shrink') ? 0.55 : 1), col = MazeModels.colorAt(paint, S.time);
  if (glow) { ctx.globalCompositeOperation = 'lighter'; ctx.globalAlpha *= 0.55; blit(glowSprite(col, T * 0.3, T * 0.55), cx, cy); ctx.globalAlpha /= 0.55; ctx.globalCompositeOperation = 'source-over'; }
  const chew = Math.max(0, Math.min(1, (mouth - 0.06) / 0.24));
  if (dying > 0) {   // shrink and spin away
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(dying * 9); ctx.scale(1 - dying, 1 - dying);
    MazeModels.draw(ctx, mdl, 0, 0, r, paint, face, 1, S.time); ctx.restore(); return;
  }
  MazeModels.draw(ctx, mdl, cx, cy, r, paint, face, chew, S.time);
}
function shade(hex, k) { const n = parseInt(hex.slice(1), 16); const f = v => Math.max(0, Math.min(255, Math.round(v + (k < 0 ? v * k : (255 - v) * k)))); return `rgb(${f(n >> 16 & 255)},${f(n >> 8 & 255)},${f(n & 255)})`; }
function drawGhost(x, y, T, col, st, d, flash, scale = 1) {
  const cx = (x + .5) * T, cy = (y + .5) * T, r = T * .44 * scale;
  if (st !== 3) {
    const body = st === 2 ? (flash ? '#e8ecff' : '#2f45ff') : col;
    ctx.globalCompositeOperation = 'lighter'; ctx.globalAlpha = 0.5; blit(glowSprite(st === 2 ? '#2f45ff' : col, T * 0.3, T * 0.5), cx, cy); ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    const g = ctx.createLinearGradient(cx, cy - r, cx, cy + r); g.addColorStop(0, shade(body.startsWith('#') ? body : '#2f45ff', 0.35)); g.addColorStop(1, body);
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(cx, cy - r * .1, r, Math.PI, 0);
    const base = cy + r * .85, n = 3, w = 2 * r / n, ph = Math.floor(S.time * 8) % 2;
    ctx.lineTo(cx + r, base);
    for (let k = 0; k < n; k++) { const x0 = cx + r - k * w; ctx.lineTo(x0 - w / 2, base - r * (ph ? .28 : .12)); ctx.lineTo(x0 - w, base); }
    ctx.closePath(); ctx.fill();
  }
  if (st === 2) {
    ctx.fillStyle = flash ? '#ff4d5e' : '#ffdcae';
    ctx.fillRect(cx - r * .42, cy - r * .32, r * .22, r * .22); ctx.fillRect(cx + r * .2, cy - r * .32, r * .22, r * .22);
    ctx.strokeStyle = ctx.fillStyle; ctx.lineWidth = Math.max(1, T * .06); ctx.beginPath();
    for (let k = 0; k <= 4; k++) { const px = cx - r * .5 + k * r * .25, py = cy + r * .3 + (k % 2 ? -1 : 1) * r * .1; k ? ctx.lineTo(px, py) : ctx.moveTo(px, py); } ctx.stroke();
    return;
  }
  const [dx, dy] = d >= 0 ? DIRS[d] : [0, 0];
  for (const s of [-1, 1]) {
    const ex = cx + s * r * .38, ey = cy - r * .2;
    ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.ellipse(ex + dx * r * .06, ey + dy * r * .06, r * .25, r * .31, 0, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#1a2bff'; ctx.beginPath(); ctx.arc(ex + dx * r * .16, ey + dy * r * .16, r * .13, 0, Math.PI * 2); ctx.fill();
  }
}

const trail = [], TRAIL_KEEP = 0.5;
/* Trails (unlocked by player level). pts: [{ x, y, t }] newest last, in tiles. */
function drawTrail(pts, kind, col, T, strength) {
  if (!pts.length) return;
  const id = (M.TRAILS[kind | 0] || M.TRAILS[0]).id, now = S.time, X = q => (q.x + .5) * T, Y = q => (q.y + .5) * T;
  const age = (q, life) => 1 - (now - q.t) / life;
  ctx.save(); ctx.globalCompositeOperation = 'lighter'; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  const line = (life, width, colorOf) => {   // segments that thin out and fade with age
    for (let i = 1; i < pts.length; i++) {
      const a = age(pts[i], life); if (a <= 0) continue;
      const p0 = pts[i - 1], p1 = pts[i]; if (Math.abs(p1.x - p0.x) + Math.abs(p1.y - p0.y) > 2) continue;   // wrapped through a tunnel
      ctx.globalAlpha = a * strength * 1.4; ctx.strokeStyle = colorOf(i, a); ctx.lineWidth = Math.max(1, T * width * a);
      ctx.beginPath(); ctx.moveTo(X(p0), Y(p0)); ctx.lineTo(X(p1), Y(p1)); ctx.stroke();
    }
  };
  switch (id) {
    case 'sparks':
      for (const q of pts) { const a = age(q, 0.35); if (a <= 0) continue; const j = (q.t * 997) % 1, k = (q.t * 557) % 1;
        ctx.globalAlpha = a * strength * 1.8; ctx.fillStyle = j < 0.5 ? '#fff3b0' : col; ctx.beginPath(); ctx.arc(X(q) + (j - 0.5) * T * 0.7 * (1 - a), Y(q) + (k - 0.5) * T * 0.7 * (1 - a), Math.max(1, T * 0.06), 0, 7); ctx.fill(); }
      break;
    case 'ribbon': line(0.4, 0.42, () => col); break;
    case 'rainbow': line(0.5, 0.36, (i) => hsl((i * 14 + now * 240) % 360, 95, 60)); break;
    case 'bubbles':
      ctx.globalCompositeOperation = 'source-over';
      for (let i = 0; i < pts.length; i += 3) { const q = pts[i], a = age(q, 0.5); if (a <= 0) continue;
        ctx.globalAlpha = a * strength * 1.6; ctx.strokeStyle = col; ctx.lineWidth = Math.max(1, T * 0.04);
        ctx.beginPath(); ctx.arc(X(q) + Math.sin(q.t * 40) * T * 0.15, Y(q) - (1 - a) * T * 0.5, T * (0.08 + 0.12 * ((q.t * 13) % 1)), 0, 7); ctx.stroke(); }
      break;
    case 'pixels':
      for (const q of pts) { const a = age(q, 0.45); if (a <= 0) continue; const g = T * 0.2, px = Math.round(X(q) / g) * g, py = Math.round(Y(q) / g) * g;
        ctx.globalAlpha = a * strength * 1.4; ctx.fillStyle = (q.t * 31 | 0) % 3 ? col : '#ffffff'; ctx.fillRect(px - g / 2, py - g / 2, g * 0.85, g * 0.85); }
      break;
    case 'comet':
      line(0.5, 0.75, () => col);
      { const h = pts[pts.length - 1]; ctx.globalAlpha = strength; blit(glowSprite(col, T * 0.25, T * 0.7), X(h), Y(h)); }
      break;
    case 'stardust':
      ctx.lineWidth = Math.max(1, T * 0.04);
      for (let i = 0; i < pts.length; i += 2) { const q = pts[i], a = age(q, 0.5); if (a <= 0) continue; const tw = 0.5 + 0.5 * Math.sin(now * 20 + q.t * 50), r = T * 0.16 * tw;
        const x = X(q) + Math.sin(q.t * 70) * T * 0.25, y = Y(q) + Math.cos(q.t * 53) * T * 0.25;
        ctx.globalAlpha = a * strength * 1.8; ctx.strokeStyle = i % 4 ? '#ffffff' : col;
        ctx.beginPath(); ctx.moveTo(x - r, y); ctx.lineTo(x + r, y); ctx.moveTo(x, y - r); ctx.lineTo(x, y + r); ctx.stroke(); }
      break;
    case 'lightning': {
      const seg = pts.filter(q => age(q, 0.3) > 0); if (seg.length < 2) break;
      for (const [w, c, al] of [[0.22, col, 0.5], [0.07, '#ffffff', 1]]) {
        ctx.globalAlpha = strength * 1.6 * al; ctx.strokeStyle = c; ctx.lineWidth = Math.max(1, T * w);
        ctx.beginPath(); let first = true, prev = null;
        for (let i = 0; i < seg.length; i += 2) { const q = seg[i]; if (prev && Math.abs(q.x - prev.x) + Math.abs(q.y - prev.y) > 2) first = true;
          const j = (Math.floor(now * 30) * 7 + i * 13) % 11 / 11 - 0.5, x = X(q) + j * T * 0.4, y = Y(q) - j * T * 0.4;
          first ? ctx.moveTo(x, y) : ctx.lineTo(x, y); first = false; prev = q; }
        ctx.stroke();
      }
      break;
    }
    default:   // the classic soft glow
      for (const q of pts) { const a = age(q, 0.22); if (a <= 0) continue; ctx.globalAlpha = a * strength; blit(glowSprite(col, T * 0.18, T * 0.3), X(q), Y(q), 0.6 + a * 0.5); }
  }
  ctx.restore();
}
function render(dt) {
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  const lv = S.lvl; if (!lv) return;
  const beat = A.beat ? A.beat() : 0, th = M.themeFor(lv.L);
  drawBackground(dt, th.hue(lv.L), beat);
  if (S.inGame) drawThemeFx(dt, th);
  const fit = Math.min((CW - 16) / lv.W, (CH - 16) / lv.H);
  const T = Math.max(14, Math.min(34, Math.floor(fit)));
  ensureMaze(T);
  const mw = lv.W * T, mh = lv.H * T;
  const [mx, my] = S.inGame ? M.entPos(S.me) : [lv.mid, lv.cy];
  const tx = mw <= CW ? (CW - mw) / 2 : Math.min(8, Math.max(CW - mw - 8, CW / 2 - (mx + .5) * T));
  const ty = mh <= CH ? (CH - mh) / 2 : Math.min(8, Math.max(CH - mh - 8, CH / 2 - (my + .5) * T));
  if (S.camX === null || Math.abs(S.camX - tx) > CW) { S.camX = tx; S.camY = ty; }
  const kk = 1 - Math.exp(-dt * 10); S.camX += (tx - S.camX) * kk; S.camY += (ty - S.camY) * kk;
  const ox = Math.round(S.camX + MazeFX.shakeX), oy = Math.round(S.camY + MazeFX.shakeY);
  ctx.save(); ctx.translate(ox, oy);
  // maze + beat pulse
  // a dark floor under the maze keeps the space scenery outside the play area
  const gone = S.inGame && S.nuked;   // the nuke blew the maze away
  if (!gone) {
  ctx.fillStyle = th.floor; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(T * 0.2, T * 0.2, mw - T * 0.4, mh - T * 0.4, T * 0.5) : ctx.rect(0, 0, mw, mh); ctx.fill();
  if (S.inGame && isDisco(S.name) && 'filter' in ctx) { ctx.filter = 'hue-rotate(' + Math.round(S.time * 120 % 360) + 'deg) saturate(1.4)'; ctx.drawImage(S.mazeCv, -T, -T); ctx.filter = 'none'; }
  else ctx.drawImage(S.mazeCv, -T, -T);
  const swell = S.inGame && S.ph === 1 ? 0.25 + 0.2 * Math.sin(S.time * 4) : 0;   // gentle glow on level clear, no flashing
  ctx.globalCompositeOperation = 'lighter';
  ctx.globalAlpha = 0.18 + beat * 0.18 + (S.streakTier >= 3 ? 0.12 : 0) + swell; ctx.drawImage(S.mazeGlow, -T, -T);
  ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
  drawBulbs(T);
  }
  // pellets
  const x0 = Math.max(0, Math.floor(-ox / T) - 1), x1 = Math.min(lv.W - 1, Math.ceil((CW - ox) / T) + 1);
  const y0 = Math.max(0, Math.floor(-oy / T) - 1), y1 = Math.min(lv.H - 1, Math.ceil((CH - oy) / T) + 1);
  const dot = glowSprite(th.pellet, Math.max(1.6, T * 0.1), T * 0.22, '#fffaf0'), noBig = S.inGame && (S.mods & 4);
  const power = glowSprite('#ffcc33', T * 0.22, T * 0.5, '#ffffff');
  const pulse = .8 + .2 * Math.sin(S.time * 7);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const i = y * lv.W + x, k = lv.p[i]; if (!k) continue;
    if (S.inGame && (gone || (S.nukeSnap ? !S.nukeSnap.has(i) : eaten(i)))) continue;
    const cx = (x + .5) * T, cy = (y + .5) * T;
    if (k === 1 || noBig) {
      const tw = ((x * 7 + y * 13 + Math.floor(S.time * 3)) % 23 === 0) ? 1.6 : 1;   // a few twinkle at a time
      blit(dot, cx, cy, tw);
    } else {
      blit(power, cx, cy, pulse);
      ctx.save(); ctx.translate(cx, cy); ctx.rotate(S.time * 2); ctx.globalCompositeOperation = 'lighter'; ctx.fillStyle = 'rgba(255,220,120,0.55)';
      for (let r = 0; r < 4; r++) { ctx.rotate(Math.PI / 2); ctx.beginPath(); ctx.moveTo(0, -T * 0.05); ctx.lineTo(T * 0.62 * pulse, 0); ctx.lineTo(0, T * 0.05); ctx.fill(); }
      ctx.restore();
    }
  }
  if (S.inGame) {
    const fl = S.fr > 0 && S.fr < 2 && Math.floor(S.time * 5) % 2 === 0;
    if (!gone) drawCrates(T);
    const mega = effectOn('megaghost') ? 2 : 1;
    const hacked = S.inGame && effectOn('hacker'), frozen = S.inGame && effectOn('freeze');
    if (!S.nuked) for (const g of S.gv) {
      if (mega > 1 && g.st !== 3) { ctx.globalAlpha = 0.35; blit(glowSprite('#7a0020', T * 0.6, T * 0.9), (g.x + .5) * T, (g.y + .5) * T); ctx.globalAlpha = 1; }
      if (g.st === 5) continue;   // a defeated boss
      drawGhost(g.x, g.y, T, hacked ? '#b44dff' : g.boss ? '#ff2a6d' : g.phone ? '#ffcc33' : GCOL[g.i % GCOL.length], g.st, g.d, fl, g.st === 3 ? 1 : g.boss ? 2.1 * mega : mega);
      if (g.boss && g.st !== 3) drawBossBits(g, T);
      if (frozen && g.st !== 3) drawIce(g, T, g.boss ? 2.1 : 1);
      if (hacked && g.st !== 3) drawHacked(g, T);
      if (g.phone && g.st !== 3) MazeFX.icon(ctx, 'phone', (g.x + .5) * T, (g.y + .5) * T - T * 0.75 * mega, T * 0.55, S.time);
    }
    drawLasers(T);
    if (S.inGame) { drawBullets(T); drawFruit(T); drawDowns(T); if (S.mode === 'versus') drawTeamRings(T); }
    ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
    const kx = 1 - Math.exp(-dt * 16);
    for (const p of S.players) {
      if (!p.al || p.over) continue;
      let o = S.ov.get(p.id); if (!o || Math.hypot(o.x - p.x, o.y - p.y) > 3) { o = { x: p.x, y: p.y }; S.ov.set(p.id, o); }
      o.x += (p.x - o.x) * kx; o.y += (p.y - o.y) * kx;
      // trail and ring, like your own, so other players stand out against the maze
      const pc = MazeModels.colorAt(p.paint, S.time), moved = !o.lx || Math.hypot(o.x - o.lx, o.y - o.ly) > 0.01;
      o.lx = o.x; o.ly = o.y; o.trail = o.trail || [];
      if (moved && S.ph === 0) o.trail.push({ x: o.x, y: o.y, t: S.time });
      while (o.trail.length && S.time - o.trail[0].t > TRAIL_KEEP) o.trail.shift();
      drawTrail(o.trail, (S.roster.get(p.id) || {}).trail | 0, pc, T, 0.4);
      const away = (S.roster.get(p.id) || {}).away;
      if (away) ctx.globalAlpha = 0.35 + 0.15 * Math.sin(S.time * 4);
      drawPac(o.x, o.y, T, p.paint, p.f, .06 + .22 * Math.abs(Math.sin(S.time * 12 + p.id)), true, looksOf(p.nm, p.mdl));
      ctx.globalAlpha = 1;
      ctx.strokeStyle = pc; ctx.globalAlpha = .3 + beat * .25; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc((o.x + .5) * T, (o.y + .5) * T, T * (.62 + beat * .08), 0, Math.PI * 2); ctx.stroke(); ctx.globalAlpha = 1;
      ctx.font = '600 ' + Math.max(10, Math.round(T * .42)) + 'px "IBM Plex Mono", ui-monospace, monospace';
      const label = away ? p.nm + ' · reconnecting…' : p.nm;
      ctx.lineWidth = 3; ctx.strokeStyle = '#0a0c1c'; ctx.strokeText(label, (o.x + .5) * T, (o.y + .5) * T - T * .5);
      ctx.fillStyle = away ? '#959cd0' : '#eef0ff'; ctx.fillText(label, (o.x + .5) * T, (o.y + .5) * T - T * .5);
    }
    const [px, py] = M.entPos(S.me);
    // motion trail
    if (S.alive && S.me.d >= 0 && S.ph === 0) trail.push({ x: px, y: py, t: S.time }); 
    while (trail.length && S.time - trail[0].t > TRAIL_KEEP) trail.shift();
    if (!S.over && S.alive) {
      const myCol = MazeModels.colorAt(S.paint, S.time), tcol = S.streakTier >= 3 && !S.trail ? '#ff7a1a' : myCol;
      drawTrail(trail, S.trail, tcol, T, S.streakTier >= 2 ? 0.7 : 0.45);
    }
    if (!S.over) {
      if (!S.alive) { const prog = 1 - Math.max(0, S.deadT) / 1.4; if (prog < .95) drawPac(px, py, T, S.paint, S.me.face, .3, true, looksOf(S.name, S.model), prog); }
      else {
        const blink = S.inv > 0 && Math.floor(S.time * 10) % 2 === 0;
        if (!blink) drawPac(px, py, T, S.paint, S.me.face, S.me.d >= 0 && S.ph === 0 ? .06 + .24 * Math.abs(Math.sin(S.time * 14)) : .18, true, looksOf(S.name, S.model));
        ctx.strokeStyle = MazeModels.colorAt(S.paint, S.time); ctx.globalAlpha = .35 + beat * .3; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc((px + .5) * T, (py + .5) * T, T * (.62 + beat * .08), 0, Math.PI * 2); ctx.stroke(); ctx.globalAlpha = 1;
      }
    }
  }
  if (S.inGame) drawEmotes(T);
  if (S.inGame && !gone && effectOn('quake')) drawQuake(T, mw, mh);
  drawEffectMarks(T);
  MazeFX.drawWorld(ctx, T);
  ctx.restore();
  // screen-space: fright tint, vignette, then banners and confetti
  if (S.inGame && S.fr > 0 && S.ph === 0) {
    const v = ctx.createRadialGradient(CW / 2, CH / 2, Math.min(CW, CH) * 0.3, CW / 2, CH / 2, Math.max(CW, CH) * 0.7);
    v.addColorStop(0, 'rgba(47,69,255,0)'); v.addColorStop(1, `rgba(47,69,255,${0.28 + 0.08 * Math.sin(S.time * 6)})`);
    ctx.fillStyle = v; ctx.fillRect(0, 0, CW, CH);
  }
  const vg = ctx.createRadialGradient(CW / 2, CH / 2, Math.min(CW, CH) * 0.45, CW / 2, CH / 2, Math.max(CW, CH) * 0.75);
  vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,0.45)'); ctx.fillStyle = vg; ctx.fillRect(0, 0, CW, CH);
  if (S.inGame && S.nukeIn > 0 && S.ph === 0) MazeNuke.drawWarning(ctx, CW, CH, S.nukeIn, S.time, false);
  if (MazeNuke.active) MazeNuke.draw(ctx, CW, CH, { ox, oy, T });
  if (S.inGame && S.ph === 0 && S.alive && !S.over && (effectOn('fog') || (S.mods & 8))) drawFog(ox, oy, T);
  if (S.inGame) drawCheers();
  MazeFX.drawScreen(ctx, CW, CH);
}

/* ---------- HUD ---------- */
const bannerEl = $('banner');
function showBanner(t, s, dur) { $('bannerT').textContent = t; $('bannerS').textContent = s; bannerEl.hidden = false; S.bannerT = dur; }
const setTxt = (id, v) => { const e = $(id); v = String(v); if (e.textContent !== v) e.textContent = v; };
function setNet(msg) {
  const net = $('netState'); net.textContent = '';
  if (msg) { net.textContent = msg; return; }
  const b = document.createElement('b'); b.textContent = 'Live';
  net.append(b, S.vis === 'private'
    ? ' · invite only. Only people with your link can join: click the seed to copy it.'
    : ' · public. This maze is listed for everyone; click the seed to copy a link.');
}
let lastLives = -1, boardAt = 0;
/* TEST_MODE: the host can fire any power-up from the side panel. */
function buildTestPanel() {
  const grid = $('testGrid'); grid.textContent = '';
  M.POWERUPS.forEach((pu, i) => {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'testb ' + (pu.good ? 'good' : 'bad');
    b.title = pu.desc; b.dataset.kind = String(i);
    const cv = document.createElement('canvas'); cv.width = cv.height = 48; cv.className = 'ti';
    const g = cv.getContext('2d'); try { MazeFX.icon(g, pu.id, 24, 24, 34, 0); } catch (e) { /* icon is decoration */ }
    const t = document.createElement('span'); t.textContent = pu.name;
    b.append(cv, t);
    b.addEventListener('click', () => { if (S.ph === 0) { send({ t: 'testpu', kind: i }); b.blur(); } });
    grid.appendChild(b);
  });
}
buildTestPanel();
function updateTestPanel() {
  const show = S.testMode && S.inGame && S.id === S.host, ready = show && S.ph === 0 && !MazeFX.slotActive;
  const sig = (show ? 1 : 0) + ':' + (ready ? 1 : 0) + ':' + (S.ph === 3 ? 1 : 0);
  if (sig === updateTestPanel.sig) return;
  updateTestPanel.sig = sig;
  $('testPanel').hidden = !show;
  for (const b of $('testGrid').children) b.disabled = !ready;
  $('testHint').textContent = ready ? 'Pick one: the game pauses, the slot lands on it, then it kicks in.'
    : S.ph === 3 ? 'Start the game to use these.' : 'Waiting for play to resume…';
}
function showTally(y, n, tot, rv = 0) {
  setTxt('voteY', y + ' yes'); setTxt('voteN', n + ' no'); setTxt('voteR', rv + ' revive');
  $('voteYes').title = $('voteNo').title = $('voteRev').title = (y + n + rv) + ' of ' + tot + ' voted';
}
/** choice: true (open), false (bin) or 'r' (revive the fallen) */
function castVote(choice) {
  if (!S.vote || (choice === 'r' && !S.vote.rv)) return;
  S.vote.mine = choice; send(choice === 'r' ? { t: 'vote', r: true } : { t: 'vote', y: choice });
  $('voteYes').classList.toggle('chosen', choice === true); $('voteNo').classList.toggle('chosen', choice === false); $('voteRev').classList.toggle('chosen', choice === 'r');
  A.sfx(choice === false ? 'reel' : 'coin');
}
$('voteRev').addEventListener('click', () => castVote('r'));
$('voteYes').addEventListener('click', () => castVote(true));
$('voteNo').addEventListener('click', () => castVote(false));
addEventListener('keydown', e => {
  if (!S.vote || /INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
  if (e.code === 'KeyY') { castVote(true); e.preventDefault(); } else if (e.code === 'KeyN') { castVote(false); e.preventDefault(); } else if (e.code === 'KeyR') { castVote('r'); e.preventDefault(); }
});
/* The spectate bar: down until the next level, or out of lives. */
function updateSpectate() {
  const down = S.inGame && !S.over && !S.alive && S.lvl && (S.ph === 0 || S.ph === 4 || S.ph === 6);
  const show = S.inGame && (S.over || down), sig = show ? (S.over ? 'over' : 'down') : '';
  if (sig === updateSpectate.sig) return; updateSpectate.sig = sig;
  $('overOv').hidden = !show;
  if (!show) return;
  $('specTitle').textContent = S.over ? 'Game over · spectating' : 'You’re down · spectating';
  $('overTxt').textContent = S.over ? 'You scored ' + S.sc.toLocaleString() + ' and reached level ' + S.L + '.' : 'Back next level, or sooner if a teammate revives you.';
  $('againBtn').hidden = !S.over;
}
function hud(dt, now) {
  updateSpectate();
  if (S.vote) {
    const left = Math.max(0, (S.vote.end - performance.now()) / 1000);
    $('voteBar').style.transform = 'scaleX(' + (left / S.vote.dur).toFixed(3) + ')';
    setTxt('voteLeft', Math.ceil(left) + 's');
  }
  updateTestPanel();
  const lv = S.lvl; if (!lv) return;
  setTxt('hLevel', S.L || 1); setTxt('hSize', lv.W + '×' + lv.H); setTxt('hSpeed', speedLabel(S.L || 1));
  // rolling score: counts up like a payout meter
  if (S.shownScore > S.sc) S.shownScore = S.sc;
  if (S.shownScore < S.sc) {
    const gap = S.sc - S.shownScore;
    S.shownScore = Math.min(S.sc, S.shownScore + Math.max(1, Math.ceil(gap * Math.min(1, dt * 7))));
    const el = $('hScore'); if (gap >= 150 && !el.classList.contains('bump')) { el.classList.add('bump'); setTimeout(() => el.classList.remove('bump'), 450); }
  }
  setTxt('hScore', S.shownScore.toLocaleString());
  drawStreakHud();
  if (lastLives !== S.li) { lastLives = S.li; const b = $('hLives'); b.textContent = ''; for (let i = 0; i < S.li; i++) { const s = document.createElement('span'); s.className = 'life'; b.appendChild(s); } }
  if (S.bannerT > 0) { S.bannerT -= dt; if (S.bannerT <= 0) bannerEl.hidden = true; }
  if (now - boardAt < 300) return; boardAt = now;
  if (!S.inGame) { setTxt('pCount', '0'); return; }
  let left = S.left;   // the server's count is the one that matters
  if (left < 0) { left = 0; for (const i of lv.pList) if (!eaten(i)) left++; }
  setTxt('pLeft', left); setTxt('gCount', M.isBossLevel(S.L) ? 'Boss' : M.ghostCount(S.L));
  $('modRow').hidden = !S.mods; if (S.mods) { setTxt('modTxt', '×' + M.modMult(S.mods).toFixed(2)); $('modTxt').title = M.MODS.filter(m => S.mods & m.bit).map(m => m.name).join(', '); }
  const role = myRole(); $('roleRow').hidden = role === 'none'; if (role !== 'none') setTxt('roleTxt', M.ROLES.find(r => r.id === role).name + (role === 'tank' ? (S.shieldUsed ? ' · shield used' : ' · shield up') : ''));
  if (S.mode === 'versus') {
    const [a, b] = S.teamEat || [0, 0]; setTxt('teamR', a); setTxt('teamB', b);
    $('teamFill').style.width = (a + b ? a / (a + b) * 100 : 50).toFixed(1) + '%';
  }
  const regOf = id => !!(S.roster.get(id) || {}).reg;
  const uidOf = id => (S.roster.get(id) || {}).uid | 0;
  const plvOf = id => (S.roster.get(id) || {}).plv | 0;
  const rows = [{ nm: (S.roster.get(S.id) || {}).nm || S.name, col: S.color, sc: S.sc, al: S.alive && !S.over, me: true, host: S.host === S.id, reg: regOf(S.id), uid: uidOf(S.id), plv: plvOf(S.id) }];
  for (const p of S.players) rows.push({ nm: p.nm, col: p.col, sc: p.sc, al: p.al && !p.over, me: false, host: p.id === S.host, reg: regOf(p.id), uid: uidOf(p.id), plv: plvOf(p.id) });
  rows.sort((a, b) => b.sc - a.sc);
  setTxt('pCount', rows.length);
  const ol = $('board'); ol.textContent = '';
  for (const r of rows.slice(0, 60)) {
    const li = document.createElement('li'); if (!r.al) li.className = 'dead';
    const sw = document.createElement('span'); sw.className = 'sw'; sw.style.background = r.col;
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = r.nm;
    if (r.reg) { nm.appendChild(verifiedBadge()); if (r.uid) { nm.dataset.uid = r.uid; nm.classList.add('linky'); } }
    if (r.plv) { const lv = document.createElement('span'); lv.className = 'plv'; lv.textContent = 'Lv ' + r.plv; lv.title = 'Player level ' + r.plv; nm.append(' ', lv); }
    if (r.me || r.host) { const sm = document.createElement('small'); sm.textContent = [r.host ? 'host' : '', r.me ? 'you' : ''].filter(Boolean).join(' · '); nm.appendChild(sm); }
    const sc = document.createElement('span'); sc.className = 'sc'; sc.textContent = r.sc.toLocaleString();
    li.append(sw, nm, sc); ol.appendChild(li);
  }
  if (rows.length > 60) { const li = document.createElement('li'); li.textContent = '+' + (rows.length - 60) + ' more'; ol.appendChild(li); }
}

/* ---------- input ---------- */
const KEYS = { ArrowRight: 0, KeyD: 0, ArrowDown: 1, KeyS: 1, ArrowLeft: 2, KeyA: 2, ArrowUp: 3, KeyW: 3 };
/* Held directions, newest last: hold a key before a corner and the turn is taken as soon as it's
   open; let go of it while still holding another, and that one takes over again. */
S.held = [];
addEventListener('keydown', e => {
  if (e.code === 'KeyM' && !/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) { toggleMute(); return; }
  if (!S.inGame || /INPUT|SELECT/.test(e.target.tagName)) return;
  if (e.code in KEYS) { const d = KEYS[e.code]; S.held = S.held.filter(x => x !== d); S.held.push(d); setWant(d); e.preventDefault(); }
});
addEventListener('keyup', e => {
  if (!(e.code in KEYS)) return;
  const d = KEYS[e.code]; S.held = S.held.filter(x => x !== d);
  if (S.inGame && S.held.length) setWant(S.held[S.held.length - 1]);
});
addEventListener('blur', () => { S.held = []; });
let touch = null;
cv.addEventListener('touchstart', e => { const t = e.changedTouches[0]; touch = [t.clientX, t.clientY]; }, { passive: true });
cv.addEventListener('touchmove', e => {
  if (!touch || !S.inGame) return; const t = e.changedTouches[0], dx = t.clientX - touch[0], dy = t.clientY - touch[1];
  if (Math.max(Math.abs(dx), Math.abs(dy)) > 18) { setWant(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 0 : 2) : (dy > 0 ? 1 : 3)); touch = [t.clientX, t.clientY]; }
  e.preventDefault();
}, { passive: false });
document.querySelectorAll('#dpad button').forEach(b => b.addEventListener('pointerdown', e => { e.preventDefault(); if (S.inGame) setWant(+b.dataset.d); }));
$('startForm').addEventListener('submit', e => { e.preventDefault(); join(); });
$('pwJoinBtn').addEventListener('click', () => join());
$('pwCancelBtn').addEventListener('click', () => { $('joinPwField').hidden = true; S.pwRoom = ''; if (S.linkJoin) clearInvite(); $('joinErr').hidden = true; updateVisHint(); });
$('seedIn').addEventListener('input', () => { if (!$('joinPwField').hidden && S.pwRoom) { $('joinPwField').hidden = true; S.pwRoom = ''; $('joinErr').hidden = true; updateVisHint(); } });
$('leaveBtn').addEventListener('click', leave);
$('againBtn').addEventListener('click', () => { send({ t: 'again' }); S.over = false; S.alive = true; respawn(); $('overOv').hidden = true; });
$('seedBtn').addEventListener('click', () => {
  const b = $('seedBtn'), s = S.seed; if (!s) return;
  const link = location.origin + location.pathname + '#' + inviteHash();
  const done = () => { b.textContent = 'Link copied'; setTimeout(() => { b.textContent = s; }, 1200); };
  if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(link).then(done, () => prompt('Invite link', link));
  else prompt('Invite link', link);
});

/* ---------- power-ups ---------- */
/** Seconds left on an effect for *you*. Reverse lasts 15 s for whoever opened it and 10 s for everyone else. */
function effectLeft(id) {
  let best = 0;
  for (const f of S.fx) if (f.id === id) best = Math.max(best, f.rem);
  return best;
}
const effectOn = id => S.ph === 0 && effectLeft(id) > 0;
/** My role id, if roles are on (co-op only). */
const myRole = () => (S.rolesOn && S.mode !== 'versus' ? (M.ROLES[(S.roster.get(S.id) || {}).role | 0] || M.ROLES[0]).id : 'none');
function setWant(d) { S.me.want = effectOn('reverse') ? (d + 2) % 4 : d; }
/** Sounds for effects ending (computed from what's active now vs before). */
function effectEdges() {
  const now = ['unplugged', 'autopilot', 'reverse'].filter(effectOn).join(',');
  if (now === S.prevFx) return;
  const had = S.prevFx.split(','); S.prevFx = now;
  if (had.includes('unplugged') && !now.includes('unplugged')) A.sfx('replugged');
  if (had.includes('autopilot') && !now.includes('autopilot')) A.sfx('autopilotOff');
}
function powerupStarted(kind, by) {
  const pu = M.POWERUPS[kind]; if (!pu) return;
  S.grabbing = 0;
  const lv = S.lvl, [px, py] = M.entPos(S.me);
  switch (pu.id) {
    case 'megaghost': A.sfx('megaghost'); MazeFX.flash('#7a0020', 0.3); MazeFX.shake(5); for (const g of S.gv) MazeFX.ring(g.x, g.y, '#ff4d5e', 3, 0.6); break;
    case 'reverse': A.sfx('reverse'); MazeFX.flash('#9b5fd6', 0.3); MazeFX.ring(px, py, '#c77dff', 3, 0.6); break;
    case 'laser': A.sfx('laser'); MazeFX.flash('#ff3d5e', 0.2); break;
    case 'megapellet': A.sfx('megapellet'); MazeFX.flash('#2f45ff', 0.35); for (const g of S.gv) MazeFX.ring(g.x, g.y, '#41e0f0', 2.5, 0.5); break;
    case 'bomb':
      A.sfx('bomb');
      setTimeout(() => { for (const g of S.gv) { MazeFX.sparks(g.x, g.y, '#ff9a3c', 26, 10, 0.7); MazeFX.ring(g.x, g.y, '#ffcc33', 3, 0.5); } MazeFX.shake(10); MazeFX.flash('#ff9a3c', 0.3); }, 350);
      break;
    case 'quake': A.sfx('quake'); MazeFX.flash('#8a5a2a', 0.25); break;
    case 'unplugged': A.sfx('unplugged'); MazeFX.flash('#000000', 0.45); break;
    case 'autopilot': A.sfx('autopilot'); MazeFX.ring(px, py, '#41e0f0', 3, 0.6); break;
    case 'phone': A.sfx('phone'); MazeFX.ring(lv.mid, lv.cy - 2, '#ffcc33', 3, 0.7); break;
    case 'magnet': A.sfx('magnet'); MazeFX.ring(px, py, '#ff4d5e', 3, 0.6); break;
    case 'swap': A.sfx('swap'); MazeFX.flash('#b44dff', 0.2); break;
    case 'freeze': A.sfx('freeze'); MazeFX.flash('#bfefff', 0.35); for (const g of S.gv) MazeFX.sparks(g.x, g.y, '#bfefff', 16, 5, 0.6); break;
    case 'shrink': A.sfx('shrink'); MazeFX.ring(px, py, '#3dffa0', 1.5, 0.5); break;
    case 'fog': A.sfx('fog'); MazeFX.flash('#202030', 0.4); break;
    case 'hacker':
      A.sfx('hacker'); MazeFX.flash('#3dffa0', 0.2);
      setTimeout(() => { if (A.say) A.say('System breached. The ghosts work for us now.'); }, 900);
      for (const g of S.gv) { MazeFX.ring(g.x, g.y, '#b44dff', 2.5, 0.5); MazeFX.sparks(g.x, g.y, '#3dffa0', 12, 4, 0.5); }
      break;
  }
}
function nukeStarted() {
  S.nukeIn = 0;
  S.nukeSnap = S.lvl ? new Set(S.lvl.pList.filter(i => !eaten(i))) : null;   // pellets stay until impact
  if (A.nukeAlarm) A.nukeAlarm(true);   // keeps wailing until the bomb lands
  A.sfx('jetFlyby');
  MazeNuke.start({
    lv: S.lvl, mazeCv: S.mazeCv,
    onRelease() { A.sfx('bombRelease'); A.sfx('bombWhistle'); },
    onDetonate() {
      if (A.nukeAlarm) A.nukeAlarm(false);
      A.sfx('nukeBlast'); MazeFX.shake(34);
      if (S.lvl) for (const i of S.lvl.pList) M.setBit(S.srvBits, i);   // everything is gone
      S.nuked = true; S.crates = []; S.nukeSnap = null;
    }
  });
}
/* Autopilot: head for the nearest pellet, never through tiles a ghost is on or next to. */
function autoDir() {
  const lv = S.lvl, W = lv.W, H = lv.H, e = S.me;
  let sx = e.tx, sy = e.ty;
  if (e.d >= 0 && e.t > 0.5) { sx = M.wrapX(lv, sx + DIRS[e.d][0]); sy += DIRS[e.d][1]; }
  const danger = new Uint8Array(W * H);
  for (const g of S.gv) if (g.st === 1) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (Math.abs(dx) + Math.abs(dy) > 1) continue;
    const x = M.wrapX(lv, Math.round(g.x) + dx), y = Math.round(g.y) + dy; if (y >= 0 && y < H) danger[y * W + x] = 1;
  }
  const prev = new Int16Array(W * H).fill(-1), first = new Int8Array(W * H).fill(-1), q = [sy * W + sx];
  prev[q[0]] = q[0];
  for (let h = 0; h < q.length; h++) {
    const i = q[h], x = i % W, y = (i / W) | 0;
    if (h > 0 && lv.p[i] && !eaten(i)) return first[i];
    for (let d = 0; d < 4; d++) {
      if (!M.canGo(lv, x, y, d)) continue;
      const nx = M.wrapX(lv, x + DIRS[d][0]), ny = y + DIRS[d][1], j = ny * W + nx;
      if (prev[j] !== -1 || danger[j]) continue;
      prev[j] = i; first[j] = h === 0 ? d : first[i]; q.push(j);
    }
  }
  // nothing reachable safely: move away from the nearest ghost
  let best = e.d, bd = -1;
  for (let d = 0; d < 4; d++) {
    if (!M.canGo(lv, sx, sy, d)) continue;
    const nx = sx + DIRS[d][0], ny = sy + DIRS[d][1];
    const dist = Math.min(99, ...S.gv.filter(g => g.st === 1).map(g => Math.abs(g.x - nx) + Math.abs(g.y - ny)));
    if (dist > bd) { bd = dist; best = d; }
  }
  return best;
}
/* Laser Beamz: your beam eats every pellet down the corridor you're facing. */
function beamEnd(x, y, face) {
  const lv = S.lvl; let cx = Math.round(x), cy = Math.round(y), n = 0;
  while (n++ < lv.W + lv.H) {
    const nx = cx + DIRS[face][0], ny = cy + DIRS[face][1];
    if (nx < 0 || ny < 0 || nx >= lv.W || ny >= lv.H || lv.t[ny * lv.W + nx] !== 0) break;
    cx = nx; cy = ny;
  }
  return [cx, cy];
}
function laserEat() {
  const lv = S.lvl, [px, py] = M.entPos(S.me), face = S.me.face & 3, [ex, ey] = beamEnd(px, py, face);
  let x = Math.round(px), y = Math.round(py), n = 0, got = 0;
  while (n++ < lv.W + lv.H) {
    const i = y * lv.W + x;
    if (lv.p[i] && !eaten(i)) { M.setBit(S.myBits, i); S.eatQ.push(i); S.pend.set(i, performance.now()); bumpStreak(x, y); MazeFX.sparks(x, y, '#ff6b8b', 4, 4, 0.3); got++; if (lv.p[i] === 2) A.sfx('power'); }
    if (x === ex && y === ey) break;
    x += DIRS[face][0]; y += DIRS[face][1];
  }
  if (got) A.sfx('eat', S.streak);
}
function drawLasers(T) {
  if (!effectOn('laser')) return;
  const beams = [];
  if (S.alive && !S.over) { const [px, py] = M.entPos(S.me); beams.push([px, py, S.me.face & 3]); }
  for (const p of S.players) if (p.al && !p.over) { const o = S.ov.get(p.id) || p; beams.push([o.x, o.y, p.f & 3]); }
  ctx.save(); ctx.globalCompositeOperation = 'lighter'; ctx.lineCap = 'round';
  const flick = 0.85 + 0.15 * Math.sin(S.time * 40);
  for (const [x, y, f] of beams) {
    const [ex, ey] = beamEnd(x, y, f), x0 = (x + .5 + DIRS[f][0] * 0.35) * T, y0 = (y + .5 + DIRS[f][1] * 0.35) * T, x1 = (ex + .5) * T, y1 = (ey + .5) * T;
    ctx.strokeStyle = `rgba(255,40,70,${0.35 * flick})`; ctx.lineWidth = T * 0.5; ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
    ctx.strokeStyle = `rgba(255,120,140,${0.7 * flick})`; ctx.lineWidth = T * 0.2; ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
    ctx.strokeStyle = '#fff0f3'; ctx.lineWidth = Math.max(1.5, T * 0.07); ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
    blit(glowSprite('#ff3d5e', T * 0.12, T * 0.4, '#ffffff'), x1, y1, 0.8 + 0.3 * Math.sin(S.time * 30));
  }
  ctx.restore();
}
/* The loot crate: same glowing icon whatever is inside. */
function drawCrates(T) {
  for (const [, x, y] of S.crates) {
    const cx = (x + .5) * T, cy = (y + .5) * T - T * 0.08 * Math.sin(S.time * 3 + x), s = T * 0.78;
    ctx.save(); ctx.globalCompositeOperation = 'lighter'; ctx.globalAlpha = 0.55 + 0.25 * Math.sin(S.time * 4);
    blit(glowSprite('#ffcc33', T * 0.35, T * 0.75), cx, cy); ctx.restore();
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(Math.sin(S.time * 2 + y) * 0.06);
    const g = ctx.createLinearGradient(0, -s / 2, 0, s / 2); g.addColorStop(0, '#8a5cff'); g.addColorStop(1, '#3a1f8a');
    ctx.fillStyle = g; ctx.fillRect(-s / 2, -s / 2 + s * 0.12, s, s * 0.88);                 // body
    ctx.fillStyle = '#a77bff'; ctx.fillRect(-s / 2 - s * 0.04, -s / 2, s * 1.08, s * 0.24);  // lid
    ctx.fillStyle = '#ffcc33';
    ctx.fillRect(-s / 2 - s * 0.04, -s / 2 + s * 0.2, s * 1.08, s * 0.07);                     // gold band
    ctx.fillRect(-s * 0.07, -s / 2, s * 0.14, s);                                               // gold strap
    ctx.fillRect(-s / 2, s / 2 - s * 0.08, s, s * 0.08);
    ctx.fillStyle = '#fff3b0'; ctx.beginPath(); ctx.arc(0, -s * 0.12, s * 0.11, 0, Math.PI * 2); ctx.fill();   // lock
    ctx.fillStyle = '#3a1f8a'; ctx.fillRect(-s * 0.025, -s * 0.13, s * 0.05, s * 0.08);
    ctx.restore();
    if (Math.floor(S.time * 5 + x) % 6 === 0) MazeFX.sparks(x + (Math.random() - 0.5) * 0.6, y - 0.3, '#fff3b0', 1, 1.5, 0.5);
  }
}
/* EARTHQUAKE: cracks open across the maze and dust falls; this shows even where the
   browser asks for reduced motion and the shake is toned down. */
function quakeCracks(lv) {
  const key = S.seed + '|' + lv.L; if (S.crackKey === key) return S.cracks;
  let seed = 0; for (const ch of key) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  const r = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const cracks = [];
  for (let c = 0; c < 5 + Math.round(lv.W * lv.H / 160); c++) {
    let x = r() * lv.W, y = r() * lv.H, a = r() * Math.PI * 2; const pts = [[x, y]];
    for (let k = 0; k < 6 + r() * 8; k++) { a += (r() - 0.5) * 1.3; const l = 0.6 + r() * 1.4; x += Math.cos(a) * l; y += Math.sin(a) * l; pts.push([x, y]); }
    cracks.push(pts);
  }
  S.crackKey = key; S.cracks = cracks; return cracks;
}
function drawQuake(T, mw, mh) {
  const left = effectLeft('quake'), dur = (M.POWERUPS.find(p => p.id === 'quake') || { dur: 7 }).dur, grow = Math.min(1, (dur - left) / 0.8), fade = Math.min(1, left / 0.6);
  ctx.save(); ctx.beginPath(); ctx.rect(T * 0.2, T * 0.2, mw - T * 0.4, mh - T * 0.4); ctx.clip(); ctx.lineJoin = 'round'; ctx.lineCap = 'round';
  ctx.fillStyle = `rgba(120,80,40,${(0.1 + 0.05 * Math.sin(S.time * 23)) * fade})`; ctx.fillRect(0, 0, mw, mh);   // dusty tint
  for (const pts of quakeCracks(S.lvl)) {
    const n = Math.max(2, Math.round(pts.length * grow));
    for (const [w, col] of [[0.22, 'rgba(10,6,4,0.85)'], [0.07, 'rgba(255,170,90,0.55)']]) {
      ctx.globalAlpha = fade; ctx.strokeStyle = col; ctx.lineWidth = Math.max(1, T * w);
      ctx.beginPath(); ctx.moveTo(pts[0][0] * T, pts[0][1] * T); for (let i = 1; i < n; i++) ctx.lineTo(pts[i][0] * T, pts[i][1] * T); ctx.stroke();
    }
  }
  ctx.restore();
  if (Math.random() < 0.5) MazeFX.sparks(Math.random() * S.lvl.W, Math.random() * S.lvl.H, '#b08a5a', 2, 1.2, 0.8);   // dust
}
/* Boss: horns, a scowl and its remaining hits. */
function drawBossBits(g, T) {
  const cx = (g.x + .5) * T, cy = (g.y + .5) * T, r = T * .44 * 2.1;
  ctx.save(); ctx.fillStyle = '#fcee0a'; ctx.strokeStyle = '#7a0020'; ctx.lineWidth = Math.max(1, T * 0.05);
  for (const s of [-1, 1]) { ctx.beginPath(); ctx.moveTo(cx + s * r * 0.35, cy - r * 0.75); ctx.lineTo(cx + s * r * 0.7, cy - r * 1.25); ctx.lineTo(cx + s * r * 0.62, cy - r * 0.62); ctx.closePath(); ctx.fill(); ctx.stroke(); }
  for (let k = 0; k < M.BOSS_HP; k++) {   // hit pips
    ctx.fillStyle = k < g.hp ? '#ff2a6d' : 'rgba(255,255,255,0.18)';
    ctx.beginPath(); ctx.arc(cx + (k - (M.BOSS_HP - 1) / 2) * T * 0.45, cy - r * 1.45, T * 0.14, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
}
function drawIce(g, T, scale) {
  const cx = (g.x + .5) * T, cy = (g.y + .5) * T, r = T * .5 * scale;
  ctx.save(); ctx.fillStyle = 'rgba(190,240,255,0.35)'; ctx.strokeStyle = 'rgba(230,250,255,0.85)'; ctx.lineWidth = Math.max(1, T * 0.05);
  ctx.beginPath(); for (let k = 0; k < 6; k++) { const a = Math.PI / 6 + k * Math.PI / 3; ctx.lineTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r); } ctx.closePath(); ctx.fill(); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(cx - r * 0.4, cy - r * 0.5); ctx.lineTo(cx - r * 0.1, cy - r * 0.1); ctx.stroke();
  ctx.restore();
}
function drawBullets(T) {
  if (!S.bullets.length) return;
  ctx.save(); ctx.globalCompositeOperation = 'lighter';
  for (const b of S.bullets) {
    const x = (b[0] + .5) * T, y = (b[1] + .5) * T, g = ctx.createRadialGradient(x, y, 0, x, y, T * 0.45);
    g.addColorStop(0, '#fff3c0'); g.addColorStop(0.35, '#ff6b2a'); g.addColorStop(1, 'rgba(255,42,109,0)');
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, T * 0.45, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
}
function drawFruit(T) {
  const f = S.fruit; if (!f || (f.rem < 2 && Math.floor(S.time * 8) % 2)) return;
  const x = (f.x + .5) * T, y = (f.y + .5) * T + Math.sin(S.time * 4) * T * 0.06;
  ctx.save(); ctx.globalCompositeOperation = 'lighter'; ctx.globalAlpha = 0.5; blit(glowSprite('#3dffa0', T * 0.3, T * 0.7), x, y); ctx.restore();
  MazeFX.fruit(ctx, M.FRUITS[f.k].id, x, y, T * 0.8);
}
function drawDowns(T) {
  const now = performance.now();
  for (const [id, d] of S.downs) {
    const left = (d.until - now) / 1000; if (left <= 0) continue;
    const r = S.roster.get(id) || {}, x = (d.x + .5) * T, y = (d.y + .5) * T, pulse = 0.5 + 0.5 * Math.sin(S.time * 6);
    ctx.save(); ctx.globalAlpha = 0.35 + 0.25 * pulse;
    MazeModels.draw(ctx, looksOf(r.nm, r.mdl | 0), x, y, T * 0.4, r.paint || '#ffffff', 0, 0.3, S.time);
    ctx.globalAlpha = 0.9; ctx.strokeStyle = '#3dffa0'; ctx.lineWidth = Math.max(1, T * 0.06);
    ctx.beginPath(); ctx.arc(x, y, T * (0.55 + 0.1 * pulse), -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.min(1, left / 8)); ctx.stroke();
    ctx.fillStyle = '#3dffa0'; ctx.font = '700 ' + Math.round(T * 0.4) + 'px "IBM Plex Mono", monospace'; ctx.textAlign = 'center'; ctx.fillText('+', x, y - T * 0.7);
    ctx.restore();
  }
}
/* VERSUS: a team-coloured ring under every player. */
const TEAM_COL = ['#ff3864', '#00a2ff'];
function drawTeamRings(T) {
  const ring = (x, y, team) => { ctx.strokeStyle = TEAM_COL[team | 0]; ctx.globalAlpha = 0.85; ctx.lineWidth = Math.max(1.5, T * 0.09); ctx.beginPath(); ctx.arc((x + .5) * T, (y + .5) * T, T * 0.62, 0, Math.PI * 2); ctx.stroke(); };
  ctx.save();
  for (const p of S.players) { if (!p.al || p.over) continue; const o = S.ov.get(p.id) || p; ring(o.x, o.y, (S.roster.get(p.id) || {}).team); }
  if (S.alive && !S.over) { const [px, py] = M.entPos(S.me); ring(px, py, (S.roster.get(S.id) || {}).team); }
  ctx.restore();
}
/* FOG OF WAR: darkness everywhere except a small circle around you. */
function drawFog(ox, oy, T) {
  const [px, py] = M.entPos(S.me), x = ox + (px + .5) * T, y = oy + (py + .5) * T, r = T * (myRole() === 'scout' ? 5.5 : 3.5);
  const g = ctx.createRadialGradient(x, y, r * 0.55, x, y, r);
  g.addColorStop(0, 'rgba(6,5,14,0)'); g.addColorStop(1, 'rgba(6,5,14,0.97)');
  ctx.save(); ctx.fillStyle = g; ctx.fillRect(0, 0, CW, CH); ctx.restore();
}
/* MAGNET: pellets within reach fly to you (a few a frame). */
function magnetPull() {
  if (!S.alive || S.ph !== 0 || !effectOn('magnet')) return;
  const [px, py] = M.entPos(S.me), lv = S.lvl; let n = 0;
  for (const i of lv.pList) {
    if (eaten(i)) continue;
    const x = i % lv.W, y = (i / lv.W) | 0;
    if (Math.hypot(x - px, y - py) > 2.6) continue;
    MazeFX.sparks(x, y, '#ff8fa6', 4, 3, 0.25);
    eatAt(x, y); if (++n >= 4) break;
  }
}
/* HACKER: hacked ghosts glitch (shifted colour slices) and leak little bits of code. */
function drawHacked(g, T) {
  const cx = (g.x + .5) * T, cy = (g.y + .5) * T, r = T * .5;
  ctx.save(); ctx.globalCompositeOperation = 'lighter';
  for (let k = 0; k < 3; k++) {
    if (Math.random() < 0.55) continue;
    const y = cy - r + Math.random() * r * 2, h = T * (0.06 + Math.random() * 0.12), off = (Math.random() - 0.5) * T * 0.5;
    ctx.fillStyle = Math.random() < 0.5 ? 'rgba(61,255,160,0.55)' : 'rgba(180,77,255,0.55)';
    ctx.fillRect(cx - r + off, y, r * 2, h);
  }
  ctx.globalCompositeOperation = 'source-over';
  ctx.font = '700 ' + Math.max(8, Math.round(T * 0.32)) + 'px "IBM Plex Mono", monospace'; ctx.textAlign = 'center'; ctx.fillStyle = '#3dffa0';
  ctx.globalAlpha = 0.85; ctx.fillText(Math.floor(S.time * 6 + g.i) % 2 ? '01' : '10', cx, cy - r * 1.15);
  ctx.restore();
}
/* Markers on players for active effects. */
function drawEffectMarks(T) {
  // header badges with time left
  const badges = M.POWERUPS.filter(p => p.dur > 0 && effectOn(p.id)).map(p => [p, effectLeft(p.id)]);
  const sig = badges.map(([p, r]) => p.id + Math.ceil(r)).join(',');
  if (sig !== drawEffectMarks.sig) {
    drawEffectMarks.sig = sig;
    const box = $('fxBadges'); box.textContent = ''; $('fxPanel').hidden = !badges.length;
    for (const [p, r] of badges) { const b = document.createElement('span'); b.className = 'fxb ' + (p.good ? 'good' : 'bad'); b.textContent = p.name + ' ' + Math.ceil(r) + 's'; box.appendChild(b); }
  }
  if (!S.inGame || S.ph !== 0) return;
  const [px, py] = M.entPos(S.me), cx = (px + .5) * T, cy = (py + .5) * T;
  ctx.save(); ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
  ctx.font = '600 ' + Math.max(9, Math.round(T * .34)) + 'px "IBM Plex Mono", ui-monospace, monospace';
  const tag = (txt, col) => { ctx.lineWidth = 3; ctx.strokeStyle = '#0a0c1c'; ctx.strokeText(txt, cx, cy - T * 0.62); ctx.fillStyle = col; ctx.fillText(txt, cx, cy - T * 0.62); };
  if (effectOn('autopilot')) {
    ctx.strokeStyle = '#41e0f0'; ctx.setLineDash([T * 0.15, T * 0.1]); ctx.lineDashOffset = -S.time * 20; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(cx, cy, T * 0.7, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]); tag('AUTO', '#41e0f0');
  }
  if (effectOn('unplugged')) {
    for (let k = 0; k < 14; k++) { ctx.fillStyle = `rgba(${200 + Math.random() * 55 | 0},${200 + Math.random() * 55 | 0},255,${Math.random() * 0.5})`; ctx.fillRect(cx - T * 0.5 + Math.random() * T, cy - T * 0.5 + Math.random() * T, T * 0.12, T * 0.04); }
    tag('NO SIGNAL', '#ff4d5e');
  }
  if (effectOn('reverse')) {
    ctx.strokeStyle = '#c77dff'; ctx.lineWidth = 2;
    for (let k = 0; k < 2; k++) { const a = -S.time * 4 + k * Math.PI; ctx.beginPath(); ctx.arc(cx, cy, T * 0.72, a, a + 1.6); ctx.stroke(); }
    if (!effectOn('autopilot') && !effectOn('unplugged')) tag('REVERSED', '#c77dff');
  }
  ctx.restore();

}

/* ---------- streaks & jackpots ----------
   Eat pellets back to back to build a streak. Stop for STREAK_WINDOW seconds and it ends.
   Visual and sound rewards only: scores always come from the server. */
const STREAK_WINDOW = 1.4;
const TIERS = [[10, 'NICE!', '#7ee081'], [25, 'SWEET!', '#41e0f0'], [50, 'ON FIRE!', '#ff7a1a'], [100, 'JACKPOT!', '#ffcc33'], [200, 'MEGA JACKPOT!', '#ff4d5e']];
function tierFor(n) { let t = 0; for (let i = 0; i < TIERS.length; i++) if (n >= TIERS[i][0]) t = i + 1; return t; }
function bumpStreak(x, y) {
  S.streak++; S.streakT = 0;
  const t = tierFor(S.streak);
  const mega = S.streak >= 300 && S.streak % 100 === 0;
  if (t > S.streakTier || mega) {
    S.streakTier = t;
    const [, name, col] = TIERS[t - 1];
    MazeFX.bigText(name, 'STREAK ×' + S.streak, col, t >= 4 ? 1.9 : 1.3);
    MazeFX.coins(x, y, 4 + t * 3, 7 + t);
    MazeFX.ring(x, y, col, 2 + t, 0.6);
    if (t >= 4) { MazeFX.confetti(t >= 5 || mega ? 220 : 140, CW); MazeFX.flash('#ffcc33', 0.25); MazeFX.shake(6); A.sfx('jackpot', S.streak); }
    else A.sfx('streak', S.streak);
  }
}
function endStreak(silent) {
  if (!silent && S.streak >= 10) { const [px, py] = M.entPos(S.me); MazeFX.text(px, py - 0.6, 'STREAK ' + S.streak, '#ffcc33', 0.55); }
  S.streak = 0; S.streakT = 0; S.streakTier = 0;
}
const streakEl = $('streak');
let lastStreakShown = -1;
function drawStreakHud() {
  const on = S.inGame && S.streak >= 3;
  streakEl.classList.toggle('idle', !on);
  if (!on) { if (lastStreakShown !== -1) { lastStreakShown = -1; $('streakN').textContent = '—'; streakEl.dataset.tier = '0'; $('streakBar').style.transform = 'scaleX(0)'; } return; }
  if (S.streak !== lastStreakShown) {
    lastStreakShown = S.streak;
    $('streakN').textContent = '×' + S.streak;
    streakEl.dataset.tier = String(S.streakTier);
    streakEl.classList.remove('tick'); void streakEl.offsetWidth; streakEl.classList.add('tick');
  }
  $('streakBar').style.transform = 'scaleX(' + Math.max(0, 1 - S.streakT / STREAK_WINDOW).toFixed(3) + ')';
}
function levelClear() {
  if (S.alive || !S.over) recordCleared(S.L);
  A.sfx('drop'); A.sfx('levelup'); A.fadeOutMusic(A.DROP_TIME); endStreak(false);
  const nx = M.genLevel(S.seed, S.L + 1);
  const syms = [String(nx.W), '×', String(nx.H)];
  MazeFX.confetti(160, CW); MazeFX.flash('#ffcc33', 0.2);
  const [px, py] = M.entPos(S.me); MazeFX.coins(px, py, 14, 10);
  MazeFX.reels(syms, { title: 'LEVEL ' + S.L + ' CLEAR', sub: 'NEXT MAZE  ·  ' + M.ghostCount(S.L + 1) + (M.ghostCount(S.L + 1) > 1 ? ' GHOSTS' : ' GHOST') + '  ·  SPEED +' + Math.round(M.speedStep(S.L) * 100) + '%', dur: 3.7,
    onStop: i => { A.sfx('reel'); if (i === syms.length - 1) { A.sfx('jackpot'); MazeFX.confetti(90, CW); } } });
}

/* ---------- between levels: the host starts the next one ---------- */
function speedLabel(L) { return '×' + M.speedMult(L).toFixed(2); }
function hostName() {
  if (S.host === S.id) return S.name;
  const r = S.roster.get(S.host); return r ? r.nm : 'the host';
}
/* End-of-level table: each player's share of the pellets and their longest streak. */
function renderStats() {
  const st = S.lvStats, box = $('readyStats');
  if (!st || st.lv !== S.L || !st.rows) { box.hidden = true; return; }
  const sig = JSON.stringify(st) + S.id; if (box.dataset.sig === sig) { box.hidden = false; return; }
  box.dataset.sig = sig; box.hidden = false;
  const body = $('statsBody'); body.textContent = '';
  const topEat = Math.max(...st.rows.map(r => r[2])), topSk = Math.max(...st.rows.map(r => r[4]));
  for (const [id, nm, n, pct, best] of st.rows) {
    const tr = document.createElement('tr'); if (id === S.id) tr.className = 'me';
    const who = document.createElement('td'); who.className = 'who'; who.textContent = String(nm);
    if ((S.roster.get(id) || {}).reg) { who.append(' '); who.appendChild(verifiedBadge()); }
    if (id === S.id) { const y = document.createElement('span'); y.className = 'you'; y.textContent = 'You'; who.append(' ', y); }
    const pc = document.createElement('td'); pc.className = 'pct';
    const bar = document.createElement('span'); bar.className = 'bar'; const fill = document.createElement('i'); fill.style.width = Math.min(100, pct) + '%'; bar.appendChild(fill);
    const num = document.createElement('b'); num.textContent = (+pct).toFixed(pct % 1 ? 1 : 0) + '%';
    const cnt = document.createElement('small'); cnt.textContent = n + ' of ' + st.total;
    pc.append(bar, num, cnt); if (n > 0 && n === topEat) pc.classList.add('top');
    const sk = document.createElement('td'); sk.className = 'sk'; sk.textContent = best > 0 ? '×' + best : '–'; if (best > 0 && best === topSk) sk.classList.add('top');
    tr.append(who, pc, sk); body.appendChild(tr);
  }
  const foot = $('statsFoot'), notes = [];
  if (st.teams) notes.unshift('Red ' + st.teams[0] + ' – ' + st.teams[1] + ' Blue · ' + (st.win === -1 ? 'a draw!' : (st.win === 0 ? 'Red' : 'Blue') + ' team wins!'));
  if (st.ghosts) notes.push('Hacked ghosts ate ' + Math.round(st.ghosts * 100 / st.total) + '% (' + st.ghosts + ' pellets).');
  if (st.nuked) notes.push('The nuke took the other ' + Math.round(st.nuked * 100 / st.total) + '% (' + st.nuked + ' pellets).');
  foot.hidden = !notes.length; foot.textContent = notes.join(' ');
}
function updateReady() {
  updateLobby();
  const show = S.inGame && S.ph === 2;
  const ov = $('readyOv'); ov.hidden = !show;
  if (!show) return;
  const next = S.L + 1, nx = M.genLevel(S.seed, next), g = M.ghostCount(next), isHost = S.host === S.id;
  $('readyTitle').textContent = 'Level ' + S.L + ' clear';
  $('readyNext').textContent = 'Next: ' + nx.W + ' × ' + nx.H + ' maze · ' + g + (g > 1 ? ' ghosts' : ' ghost') + ' · speed ' + speedLabel(next) + ' (+' + Math.round(M.speedStep(S.L) * 100) + '%)';
  renderStats();
  const roles = S.rolesOn && S.mode !== 'versus'; $('readyRoleField').hidden = !roles;
  if (roles) renderRolePick('readyRolePick');
  $('readyBtn').hidden = !isHost; $('readyHint').hidden = !isHost;
  $('readyBtn').textContent = 'Start level ' + next;
  $('readyWait').hidden = isHost;
  $('readyWait').textContent = 'Waiting for ' + hostName() + ' to start level ' + next + '…';
  if (isHost) setTimeout(() => { if (!$('readyOv').hidden) $('readyBtn').focus({ preventScroll: true }); }, 50);
}
/* Pre-game lobby: everyone gathers on the maze until the host presses Start. */
function inviteLink() { return location.origin + location.pathname + '#' + inviteHash(); }
function updateLobby() {
  const show = S.inGame && S.ph === 3;
  const ov = $('lobbyOv'), wasHidden = ov.hidden; ov.hidden = !show;
  if (!show) return;
  const isHost = S.host === S.id, lv = S.lvl, g = M.ghostCount(S.L);
  $('lobbyTitle').textContent = 'Lobby · ' + (S.vis === 'private' ? 'Private maze' : (S.title || S.seed));
  $('lobbyVis').textContent = S.vis === 'private' ? 'Invite only' : 'Public';
  $('lobbyVis').classList.toggle('private', S.vis === 'private');
  $('lobbyLock').hidden = !S.locked;
  const facts = [M.themeFor(S.L).name, 'Level ' + S.L, lv.W + ' × ' + lv.H, g + (g > 1 ? ' ghosts' : ' ghost'), 'Speed ' + speedLabel(S.L), S.vis === 'private' ? 'Link only' : 'Listed publicly'];
  const fsig = facts.join('|');
  if ($('lobbyMaze').dataset.sig !== fsig) {
    $('lobbyMaze').dataset.sig = fsig; $('lobbyMaze').textContent = '';
    for (const f of facts) { const c = document.createElement('span'); c.className = 'fact'; c.textContent = f; $('lobbyMaze').appendChild(c); }
  }
  if ($('lobbyLink').value !== inviteLink()) $('lobbyLink').value = inviteLink();
  $('lobbyStart').hidden = !isHost; $('lobbyHint').hidden = !isHost; $('lobbyWait').hidden = isHost;
  $('lobbyWait').textContent = 'Waiting for ' + hostName() + ' to start the game…';
  renderLobbyPlayers();
  renderLevelSelect(isHost);
  renderSetup(isHost);
  $('lobbyStart').textContent = S.L > 1 ? 'Start at level ' + S.L : 'Start game';
  if (isHost && wasHidden) setTimeout(() => { if (!$('lobbyOv').hidden) $('lobbyStart').focus({ preventScroll: true }); }, 50);
}
/* Starting level: the host can continue from any level their browser has reached. */
let levelSig = '';
function renderLevelSelect(isHost) {
  $('lobbyLevelField').hidden = !isHost;
  if (!isHost) return;
  const top = Math.min(MAX_START_LEVEL, Math.max(bestLevel, S.L)), sig = top + '|' + S.seed;
  const sel = $('lobbyLevel');
  if (sig !== levelSig) {
    levelSig = sig; sel.textContent = '';
    for (let L = top; L >= 1; L--) {   // highest unlocked level first
      const lv = M.genLevel(S.seed, L), o = document.createElement('option');
      o.value = String(L); o.textContent = 'Level ' + L + ' · ' + lv.W + '×' + lv.H + ' · ' + speedLabel(L) + (L === bestLevel && L > 1 ? ' · your best' : '');
      sel.appendChild(o);
    }
  }
  sel.value = String(S.L);
  $('lobbyLevelHint').textContent = bestLevel > 1
    ? 'You’ve reached level ' + bestLevel + ' on this browser, so you can start anywhere from 1 to ' + Math.min(bestLevel, MAX_START_LEVEL) + '.'
    : 'Reach higher levels to unlock them here.';
  sel.disabled = top <= 1;
}
$('lobbyLevel').addEventListener('change', e => { const L = parseInt(e.target.value, 10); if (L >= 1 && S.host === S.id && S.ph === 3) send({ t: 'startlv', lv: L }); });

/* Lobby: challenge modifiers (host picks; each adds to everyone's score) and co-op roles. */
let setupSig = '';
function renderSetup(isHost) {
  const roleId = (S.roster.get(S.id) || {}).role | 0;
  const sig = [isHost, S.mods, S.rolesOn, S.mode, S.daily, roleId].join('|');
  if (sig === setupSig) return; setupSig = sig;
  const daily = !!S.daily, list = $('modList'); list.textContent = '';
  setTxt('modMult', S.mods ? 'Score ×' + M.modMult(S.mods).toFixed(2) : '');
  for (const md of M.MODS) {
    const on = !!(S.mods & md.bit), b = document.createElement('button'); b.type = 'button';
    b.className = 'mod' + (on ? ' on' : ''); b.setAttribute('aria-pressed', String(on)); b.disabled = !isHost || daily;
    const n = document.createElement('b'); n.textContent = md.name; const sm = document.createElement('small'); sm.textContent = '+' + Math.round(md.bonus * 100) + '%';
    const d = document.createElement('span'); d.textContent = md.desc;
    b.append(n, sm, d); b.title = md.desc;
    b.addEventListener('click', () => { if (S.host === S.id && S.ph === 3) { send({ t: 'setup', mods: S.mods ^ md.bit }); A.unlock(); A.sfx('eat'); } });
    list.appendChild(b);
  }
  setTxt('modHint', daily ? 'The daily maze is the same for everyone: no modifiers.' : isHost ? 'Each one makes it harder and adds to everyone’s score.' : S.mods ? 'The host picked these. Good luck.' : 'The host can turn these on.');
  // roles: co-op only
  const coop = S.mode !== 'versus'; $('rolesField').hidden = !coop;
  if (!coop) return;
  const t = $('rolesToggle'); t.setAttribute('aria-checked', String(!!S.rolesOn)); t.classList.toggle('on', !!S.rolesOn); t.disabled = !isHost;
  $('rolePick').hidden = !S.rolesOn;
  if (S.rolesOn) renderRolePick('rolePick');
  setTxt('roleHint', S.rolesOn ? 'Pick a role. Mix them up: a Scout, a Tank and a Medic work well together.' : isHost ? 'Turn on to let everyone pick Scout, Tank or Medic.' : 'The host can turn roles on.');
}
function renderRolePick(id) {
  const box = $(id), mine = (S.roster.get(S.id) || {}).role | 0; box.textContent = '';
  M.ROLES.forEach((r, i) => {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'role' + (i === mine ? ' on' : '') + ' r-' + r.id;
    b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(i === mine));
    const n = document.createElement('b'); n.textContent = r.name; const d = document.createElement('span'); d.textContent = r.desc;
    b.append(n, d);
    b.addEventListener('click', () => { send({ t: 'role', r: i }); A.unlock(); A.sfx('eat'); });
    box.appendChild(b);
  });
}
$('rolesToggle').addEventListener('click', () => { if (S.host === S.id) send({ t: 'setup', roles: !S.rolesOn }); });
let lobbySig = '';
function renderLobbyPlayers() {
  const ids = [...S.roster.keys()];
  const sig = ids.join(',') + '|' + S.host + '|' + S.rolesOn + '|' + ids.map(i => (S.roster.get(i) || {}).role | 0).join(',');
  if (sig === lobbySig) return; lobbySig = sig;
  $('lobbyCount').textContent = String(ids.length);
  const ul = $('lobbyPlayers'); ul.textContent = '';
  for (const id of ids) {
    const r = S.roster.get(id), li = document.createElement('li');
    const cv = document.createElement('canvas'); cv.width = 64; cv.height = 64; cv.className = 'av';
    const paint = id === S.id ? S.paint : (r.paint || r.col);
    MazeModels.draw(cv.getContext('2d'), looksOf(r.nm, id === S.id ? S.model : r.mdl | 0), 32, 34, 22, paint, 0, 0.45, 0);
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = r.nm;
    if (r.reg) { nm.appendChild(verifiedBadge()); if (r.uid) { nm.dataset.uid = r.uid; nm.classList.add('linky'); } }
    const role = S.rolesOn && S.mode !== 'versus' && r.role ? M.ROLES[r.role].name : '';
    const tags = [role, r.plv ? 'Lv ' + r.plv : '', id === S.host ? 'Host' : '', id === S.id ? 'You' : ''].filter(Boolean);
    li.append(cv, nm);
    for (const t of tags) { const c = document.createElement('span'); c.className = 'tag' + (t === 'Host' ? ' host' : ''); c.textContent = t; li.appendChild(c); }
    ul.appendChild(li);
  }
}

$('lobbyStart').addEventListener('click', () => sendReady());
$('lobbyCopy').addEventListener('click', () => {
  const link = inviteLink(), b = $('lobbyCopy');
  const done = () => { b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy'; }, 1200); };
  const select = () => { const i = $('lobbyLink'); i.focus(); i.select(); b.textContent = 'Press Ctrl+C'; setTimeout(() => { b.textContent = 'Copy'; }, 1800); };
  if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(link).then(done, select); else select();
});
function sendReady() { if ((S.ph === 2 || S.ph === 3) && S.host === S.id) { send({ t: 'ready' }); $('readyBtn').disabled = true; $('lobbyStart').disabled = true; setTimeout(() => { $('readyBtn').disabled = false; $('lobbyStart').disabled = false; }, 1500); A.sfx('start'); } }
$('readyBtn').addEventListener('click', sendReady);
addEventListener('keydown', e => { if ((e.code === 'Enter' || e.code === 'Space') && (S.ph === 2 || S.ph === 3) && S.host === S.id && e.target.tagName !== 'BUTTON' && !/INPUT|SELECT/.test(e.target.tagName)) { e.preventDefault(); sendReady(); } });

/* ---------- character picker ---------- */
const pickerCanvases = [];
function lockText(level) { return 'Clear level ' + level; }
function buildPicker() {
  const grid = $('modelGrid'); grid.textContent = '';
  M.MODELS.forEach((m, i) => {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'model';
    b.setAttribute('role', 'radio'); b.dataset.i = String(i);
    const cv = document.createElement('canvas'); cv.width = 112; cv.height = 112;
    const lb = document.createElement('span'); lb.className = 'mname';
    const lock = document.createElement('span'); lock.className = 'lock'; lock.textContent = 'Lvl ' + M.modelUnlock(i);
    b.append(cv, lb, lock); grid.appendChild(b); pickerCanvases[i] = cv;
    b.addEventListener('click', () => {
      if (!modelOpen(i)) { flashLock(b); return; }
      S.model = i; refreshPicker(); A.unlock(); A.sfx('eat');
    });
  });
  grid.addEventListener('keydown', e => {   // arrow keys move through the unlocked characters
    const d = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 5, ArrowUp: -5 }[e.key]; if (d === undefined) return;
    e.preventDefault();
    let i = S.model; for (let n = 0; n < M.MODELS.length; n++) { i = (i + d + M.MODELS.length) % M.MODELS.length; if (modelOpen(i)) break; }
    S.model = i; refreshPicker(); grid.children[S.model].focus();
  });
  refreshPicker();
}
function flashLock(el) { el.classList.remove('nope'); void el.offsetWidth; el.classList.add('nope'); A.unlock(); A.sfx('reel'); }
function refreshPicker() {
  if (!$('modelGrid').children.length) return;
  if (!modelOpen(S.model)) S.model = 0;
  if (!colourOpen(S.ci)) S.ci = 0;
  const m = M.MODELS[S.model], look = M.pickModel(S.model, S.ci);
  S.color = look.col; S.paint = look.paint;
  const prem = S.ci >= 5 ? M.PREMIUM[S.ci - 5].name : '';
  $('charName').textContent = m.name + (prem ? ' · ' + prem : '');
  [...$('modelGrid').children].forEach((b, i) => {
    const on = i === S.model, open = modelOpen(i);
    b.classList.toggle('on', on); b.classList.toggle('locked', !open);
    b.querySelector('.mname').textContent = open ? M.MODELS[i].name : '???';
    b.setAttribute('aria-checked', String(on)); b.setAttribute('aria-disabled', String(!open));
    b.setAttribute('aria-label', open ? M.MODELS[i].name : 'Locked: ' + lockText(M.modelUnlock(i)));
    b.title = open ? M.MODELS[i].name : lockText(M.modelUnlock(i)) + ' to unlock';
    b.tabIndex = on ? 0 : -1;
  });
  const sw = $('swatches'); sw.textContent = '';
  const addSwatch = (k, paint, label) => {
    const open = colourOpen(k), b = document.createElement('button'); b.type = 'button';
    b.className = 'swatch' + (k === S.ci ? ' on' : '') + (open ? '' : ' locked') + (k >= 5 ? ' premium p-' + M.PREMIUM[k - 5].id : '');
    b.style.setProperty('--c', open ? MazeModels.swatchCss(paint) : 'transparent');
    b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(k === S.ci));
    b.setAttribute('aria-label', open ? label : label + ', locked: ' + lockText(M.colourUnlock(k)));
    b.title = open ? label : lockText(M.colourUnlock(k)) + ' to unlock ' + label;
    if (!open) { const l = document.createElement('span'); l.textContent = String(M.colourUnlock(k)); b.appendChild(l); }
    b.addEventListener('click', () => { if (!colourOpen(k)) { flashLock(b); return; } S.ci = k; refreshPicker(); });
    sw.appendChild(b);
  };
  m.colors.forEach((col, k) => addSwatch(k, col, 'Colour ' + (k + 1)));
  const sep = document.createElement('span'); sep.className = 'swsep'; sep.textContent = 'Premium'; sw.appendChild(sep);
  M.PREMIUM.forEach((p, j) => addSwatch(5 + j, 'p:' + p.id, p.name));
  $('unlockHint').textContent = clearedLevel >= 50 ? 'Everything unlocked. Nice.'
    : 'Levels cleared: ' + clearedLevel + '. Clear more to unlock characters, colours and premium finishes (every 10 levels).';
  store.set('mm.mdlId', M.MODELS[S.model].id); store.set('mm.ci', String(S.ci));
}
function animatePicker(t) {
  if ($('startOv').hidden) return;
  pickerCanvases.forEach((cv, i) => {
    const g = cv.getContext('2d'); g.clearRect(0, 0, cv.width, cv.height);
    const on = i === S.model, open = modelOpen(i);
    const paint = on ? S.paint : M.MODELS[i].colors[0];
    const chew = on ? 0.5 + 0.5 * Math.sin(t * 10) : 0.35;
    if (!open) { g.globalAlpha = 0.9; g.filter = 'brightness(0)'; }
    MazeModels.draw(g, i, 56, 60, on ? 34 : 30, paint, 0, chew, on ? t : 0);
    g.filter = 'none'; g.globalAlpha = 1;
  });
}
buildPicker();

/* ---------- visibility ---------- */
function inviteHash() { const name = S.link || S.seed; return S.vis === 'private' && S.key ? name + '~' + S.key : name; }
function clearInvite() {
  S.inviteKey = ''; S.linkJoin = '';
  $('inviteNote').hidden = true; $('visField').hidden = false; $('seedIn').readOnly = false; updateVisHint();
  $('createTitle').textContent = 'Start a new maze'; $('playBtn').textContent = 'Start maze';
}
function updateVisHint() {
  $('lnameField').hidden = !!S.inviteKey || !!S.linkJoin || !!S.pwRoom;   // no create options while joining someone else's maze
  $('setpwField').hidden = $('visIn').value === 'private';   // invite-only mazes are already private
  $('visHint').textContent = $('visIn').value === 'private'
    ? 'Your maze stays off the list. You’ll get a link to share; only people with it can join.'
    : 'Anyone on this server can see your maze and join it.';
}
function setVis(v) {
  $('visIn').value = v === 'private' ? 'private' : 'public';
  for (const b of document.querySelectorAll('.seg-b[data-vis]')) { const on = b.dataset.vis === $('visIn').value; b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); }
  updateVisHint();
}
for (const b of document.querySelectorAll('.seg-b[data-vis]')) b.addEventListener('click', () => { setVis(b.dataset.vis); store.set('mm.vis', b.dataset.vis); });
$('visIn').addEventListener('change', updateVisHint);
$('ownBtn').addEventListener('click', () => {
  clearInvite(); $('seedIn').value = '';
  try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
  $('seedIn').focus();
});

/* ---------- sound ---------- */
const VOL = { music: 10, sfx: 40 };
{ const m = parseInt(store.get('mm.music'), 10), f = parseInt(store.get('mm.sfx'), 10);
  if (m >= 0 && m <= 100) VOL.music = m; if (f >= 0 && f <= 100) VOL.sfx = f; }
let muted = null; // remembered levels while muted with M
function applyVol(kind, v, save = true) {
  VOL[kind] = v;
  $(kind === 'music' ? 'musicVol' : 'sfxVol').value = v;
  $(kind === 'music' ? 'musicOut' : 'sfxOut').textContent = v + '%';
  if (kind === 'music') A.setMusicVolume(v / 100); else A.setSfxVolume(v / 100);
  if (save) store.set(kind === 'music' ? 'mm.music' : 'mm.sfx', String(v));
}
$('musicVol').addEventListener('input', e => { A.unlock(); muted = null; applyVol('music', +e.target.value); });
$('sfxVol').addEventListener('input', e => { A.unlock(); muted = null; applyVol('sfx', +e.target.value); });
$('sfxVol').addEventListener('change', () => A.sfx('eat'));   // preview the level
function toggleMute() {
  A.unlock();
  if (muted) { applyVol('music', muted.music); applyVol('sfx', muted.sfx); muted = null; }
  else { muted = { music: VOL.music, sfx: VOL.sfx }; applyVol('music', 0, false); applyVol('sfx', 0, false); }
}
applyVol('music', VOL.music, false); applyVol('sfx', VOL.sfx, false);
// Browsers only allow audio after the first click or key press.
addEventListener('pointerdown', () => A.unlock(), { once: true });
addEventListener('keydown', () => A.unlock(), { once: true });

/* ---------- game controllers (Gamepad API) ----------
   D-pad or left stick: move (and move between buttons on menus). A / Start: confirm, vote yes,
   start the level. B: vote no. X: vote revive, or cheer while you're out. Y / LB / RB: emotes.
   Back / Select: mute. */
const PAD = { prev: [], dir: -1, navAt: 0, on: false };
addEventListener('gamepadconnected', e => { PAD.on = true; toast('Controller connected', 'D-pad or stick to move · A to confirm · B / X to vote · Y, LB, RB for emotes'); });
addEventListener('gamepaddisconnected', () => { PAD.on = [...(navigator.getGamepads ? navigator.getGamepads() : [])].some(p => p && p.connected); });
/** Buttons and fields a controller can move between on whatever menu is showing. */
function padTargets() {
  const scope = [$('profileOv'), $('voteOv'), $('lobbyOv'), $('readyOv'), $('overOv'), $('startOv')].find(el => el && !el.hidden);
  if (!scope) return [];
  return [...scope.querySelectorAll('button, input, select, a[href]')].filter(el => !el.disabled && el.offsetParent !== null && !el.closest('[hidden]'));
}
function padNav(step) {
  const list = padTargets(); if (!list.length) return;
  const i = list.indexOf(document.activeElement);
  list[i < 0 ? (step > 0 ? 0 : list.length - 1) : (i + step + list.length) % list.length].focus();
}
function padConfirm() {
  A.unlock();
  if (S.vote) { castVote(true); return; }
  const el = document.activeElement, menu = padTargets();
  if (el && menu.includes(el) && (el.tagName === 'BUTTON' || el.tagName === 'A')) { el.click(); return; }
  if (!S.inGame) { if (!$('startOv').hidden && !$('playBtn').disabled) join(); return; }
  if ((S.ph === 2 || S.ph === 3) && S.host === S.id) sendReady();
  else if (S.over) $('againBtn').click();
}
function pollPad() {
  if (!PAD.on || !navigator.getGamepads) return;
  let gp = null; for (const p of navigator.getGamepads()) if (p && p.connected) { gp = p; break; }
  if (!gp) return;
  const down = i => !!(gp.buttons[i] && gp.buttons[i].pressed), press = i => down(i) && !PAD.prev[i];
  const ax = gp.axes[0] || 0, ay = gp.axes[1] || 0;
  let d = down(12) ? 3 : down(13) ? 1 : down(14) ? 2 : down(15) ? 0 : -1;
  if (d < 0 && Math.max(Math.abs(ax), Math.abs(ay)) > 0.5) d = Math.abs(ax) > Math.abs(ay) ? (ax > 0 ? 0 : 2) : (ay > 0 ? 1 : 3);
  const playing = S.inGame && S.ph === 0 && S.alive && !S.over && !S.vote;
  if (playing) { if (d >= 0 && d !== PAD.dir) setWant(d); }
  else if (d >= 0 && (d !== PAD.dir || performance.now() - PAD.navAt > 260)) {   // menus: move between buttons (repeats while held)
    PAD.navAt = performance.now() + (d !== PAD.dir ? 200 : 0); padNav(d === 0 || d === 1 ? 1 : -1);
  }
  PAD.dir = d;
  if (press(0) || press(9)) padConfirm();
  if (press(1)) { if (S.vote) castVote(false); else if (!$('profileOv').hidden) $('profileOv').hidden = true; }
  if (press(2)) { if (S.vote) castVote('r'); else if (S.inGame && (S.over || !S.alive)) send({ t: 'cheer', e: 0 }); }
  if (S.inGame) { if (press(3)) emote(0); if (press(4)) emote(1); if (press(5)) emote(3); }
  if (press(8)) toggleMute();
  PAD.prev = gp.buttons.map(b => b.pressed);
}

/* ---------- install as an app ----------
   Browsers offer this on HTTPS (or localhost) only: behind a reverse proxy with a certificate. */
let installEvt = null;
if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; $('installBtn').hidden = false; });
$('installBtn').addEventListener('click', async () => {
  if (!installEvt) return;
  installEvt.prompt(); try { await installEvt.userChoice; } catch (e) { /* ignore */ }
  installEvt = null; $('installBtn').hidden = true;
});
addEventListener('appinstalled', () => { $('installBtn').hidden = true; toast('Installed', 'Munch Maze is on your device. Open it like any other app.'); });
{
  const standalone = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone;
  if (!standalone && window.isSecureContext && /iPhone|iPad|iPod/.test(navigator.userAgent)) { $('installHint').hidden = false; $('installHint').textContent = 'Play it like an app: tap Share, then Add to Home Screen.'; }
}

/* ---------- loop ---------- */
function frame() {
  const now = performance.now(), dt = Math.min(.05, (now - S.lastT) / 1000); S.lastT = now; S.time += dt;
  pollPad();
  if (S.inGame && S.lvl) { playerStep(dt); updateGhostView(dt); checkHighFives(); magnetPull(); }
  const quake = S.inGame && S.ph === 0 && effectOn('quake');
  MazeFX.setRumble(quake ? 11 : S.inGame && S.streak >= 100 ? 1.6 : 0, quake);   // earthquake (felt even with reduced motion), or a small steady shake from a 100 streak
  MazeFX.update(dt); MazeNuke.update(dt); drawHero();
  if (S.nukeIn > 0 && S.ph === 0) S.nukeIn = Math.max(0, S.nukeIn - dt);
  animatePicker(S.time);
  render(dt); hud(dt, now);
  requestAnimationFrame(frame);
}

/* ---------- boot ---------- */
$('nameIn').value = (store.get('mm.name') || '').slice(0, 16);
$('lnameIn').value = (store.get('mm.lname') || '').slice(0, 32);
let rawHash = ''; try { rawHash = decodeURIComponent(location.hash.slice(1)); } catch (e) { /* ignore */ }
const [hashSeedPart, hashKey = ''] = rawHash.split('~');
const hashSeed = M.slug(hashSeedPart);
if (hashSeed) { $('seedIn').value = hashSeed; S.linkJoin = rawHash.slice(0, 80); }
S.seed = hashSeed || M.randomSeed();
{ const v = store.get('mm.vis'); if (v === 'private' || v === 'public') setVis(v); }
if (hashSeed && /^[a-z0-9]{12}$/.test(hashKey)) {
  // Arrived from an invite link: join that private maze.
  S.inviteKey = hashKey;
  $('inviteNote').hidden = false; $('visField').hidden = true; $('lnameField').hidden = true; $('seedIn').readOnly = true;
  $('createTitle').textContent = 'Join private maze'; $('playBtn').textContent = 'Join maze';
  S.tabPicked = true; setTab('new');
}
updateVisHint();
S.lvl = M.genLevel(S.seed, 1); S.L = 1;
requestAnimationFrame(frame);
if (S.linkJoin) join();   // a shared link drops you straight into that maze's lobby
})();
