'use strict';
/* A software passkey for the tests (no browser needed) and helpers to create an account, sign in
   and add a passkey against a running server. Same approach as Sit Show's accounts test.
   Passkeys need HTTPS or localhost, so tests talk to http://localhost:PORT. */
const crypto = require('crypto');
const b64u = b => Buffer.from(b).toString('base64url');
const sha = b => crypto.createHash('sha256').update(b).digest();

// minimal CBOR encoder for building authenticator responses
function cbor(v) {
  const head = (mt, n) => n < 24 ? Buffer.from([(mt << 5) | n]) : n < 256 ? Buffer.from([(mt << 5) | 24, n]) : n < 65536 ? Buffer.from([(mt << 5) | 25, n >> 8, n & 255]) : (() => { const b = Buffer.alloc(5); b[0] = (mt << 5) | 26; b.writeUInt32BE(n, 1); return b; })();
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([head(3, b.length), b]); }
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error('cbor type');
}

/** A software authenticator. `origin` is the page it thinks it's on (what a browser would report). */
class SoftKey {
  constructor(origin, kind = 'ec') {
    this.origin = origin; this.kind = kind; this.count = 0;
    this.pair = kind === 'ec' ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : crypto.generateKeyPairSync('ed25519');
    this.id = crypto.randomBytes(16);
  }
  cose() {
    const j = this.pair.publicKey.export({ format: 'jwk' });
    return this.kind === 'ec'
      ? new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(j.x, 'base64url')], [-3, Buffer.from(j.y, 'base64url')]])
      : new Map([[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(j.x, 'base64url')]]);
  }
  authData(rpId, attested) {
    const flags = 0x01 | 0x04 | (attested ? 0x40 : 0);
    const cnt = Buffer.alloc(4); cnt.writeUInt32BE(++this.count);
    const parts = [sha(rpId), Buffer.from([flags]), cnt];
    if (attested) { const L = Buffer.alloc(2); L.writeUInt16BE(this.id.length); parts.push(Buffer.alloc(16), L, this.id, cbor(this.cose())); }
    return Buffer.concat(parts);
  }
  /** Answer register-options (navigator.credentials.create). */
  create(opts) {
    this.userHandle = opts.user && opts.user.id;
    const cdj = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: opts.challenge, origin: this.origin }));
    const att = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', this.authData(opts.rp.id, true)]]));
    return { id: b64u(this.id), rawId: b64u(this.id), type: 'public-key', transports: ['internal'], response: { clientDataJSON: b64u(cdj), attestationObject: b64u(att) } };
  }
  /** Answer login-options (navigator.credentials.get). `forge` flips a bit in the signature. */
  get(opts, { forge } = {}) {
    const cdj = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: opts.challenge, origin: this.origin }));
    const ad = this.authData(opts.rpId, false);
    const data = Buffer.concat([ad, sha(cdj)]);
    let sig = this.kind === 'ec' ? crypto.sign('sha256', data, this.pair.privateKey) : crypto.sign(null, data, this.pair.privateKey);
    if (forge) sig = Buffer.from(sig.map((x, i) => (i === 10 ? x ^ 1 : x)));
    return { id: b64u(this.id), rawId: b64u(this.id), type: 'public-key', response: { clientDataJSON: b64u(cdj), authenticatorData: b64u(ad), signature: b64u(sig), userHandle: this.userHandle || null } };
  }
}

/* With TRUST_PROXY on, tests can act as different addresses (the per-address limits). */
let asIp = '';
const as = ip => { asIp = ip; };
const cookieFrom = (res, name = 'mm_session') => { for (const c of res.headers.getSetCookie()) if (c.startsWith(name + '=')) return c.split(';')[0]; return ''; };
/** POST JSON the way the game page does. Returns { status, json, cookie (a new mm_session, if set), setCookie }. */
async function post(base, p, body, { cookie = '', origin = base, host } = {}) {
  const headers = { 'Content-Type': 'application/json', Origin: origin };
  if (cookie) headers.Cookie = cookie;
  if (host) headers.Host = host;
  if (asIp) headers['X-Forwarded-For'] = asIp;
  const res = await fetch(base + p, { method: 'POST', headers, body: JSON.stringify(body || {}) });
  return { status: res.status, json: await res.json().catch(() => ({})), cookie: cookieFrom(res), setCookie: res.headers.getSetCookie() };
}
/** Create an account called `name` with `key`. The result's .cookie is its session. */
async function signUp(base, name, key = new SoftKey(base), opts = {}) {
  const o = await post(base, '/auth/passkey/register-options', { name }, opts);
  if (o.status !== 200) return o;
  return Object.assign(await post(base, '/auth/passkey/register', key.create(o.json), opts), { key });
}
/** Signed in (cookie): add `key` as another passkey. */
async function addPasskey(base, cookie, key = new SoftKey(base)) {
  const o = await post(base, '/auth/passkey/register-options', {}, { cookie });
  if (o.status !== 200) return o;
  return Object.assign(await post(base, '/auth/passkey/register', key.create(o.json), { cookie }), { key, options: o.json });
}
/** Sign in with `key`. */
async function signIn(base, key, { forge } = {}) {
  const o = await post(base, '/auth/passkey/login-options');
  if (o.status !== 200) return o;
  return post(base, '/auth/passkey/login', key.get(o.json, { forge }));
}

module.exports = { SoftKey, post, signUp, signIn, addPasskey, cookieFrom, as };
