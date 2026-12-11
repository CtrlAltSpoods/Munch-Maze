/* Munch Maze passkeys in the browser, shared by the game and the admin page.
   The server checks everything; this only turns its options into the browser's passkey prompt
   and sends the answer back. Same approach as Sit Show. */
(function () {
'use strict';
const b64u = {
  enc: buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  dec: s => { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); s += '='.repeat((4 - (s.length % 4)) % 4); return Uint8Array.from(atob(s), c => c.charCodeAt(0)); }
};
async function post(path, body) {
  const r = await fetch(path, { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || 'Something went wrong. Try again.'), { status: r.status });
  return j;
}
/** Why passkeys can't work on this page, or '' if they can. */
function blocked() {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(location.hostname) || location.hostname.startsWith('[')) return 'Accounts use passkeys, which need a domain name, not an IP address. Ask whoever runs this server for its HTTPS address.';
  if (!window.isSecureContext) return 'Accounts use passkeys, which need an HTTPS address. Ask whoever runs this server to put it behind HTTPS with a domain name.';
  if (!window.PublicKeyCredential || !navigator.credentials) return 'This browser doesn’t support passkeys, so it can’t make or use an account.';
  return '';
}
function errorText(e) {
  if (e && e.name === 'NotAllowedError') return 'Passkey request cancelled.';
  if (e && e.name === 'InvalidStateError') return 'This device already has a passkey for this account.';
  if (e && e.name === 'SecurityError') return 'Passkeys aren’t allowed on this address (it needs HTTPS and a domain name).';
  return (e && e.message) || 'The passkey didn’t work. Try again.';
}
/** Signed out: makes a new account called `name` with a passkey. Signed in: adds a passkey to your account. */
async function create(name) {
  const o = await post('auth/passkey/register-options', { name });
  const cred = await navigator.credentials.create({ publicKey: Object.assign({}, o, {
    challenge: b64u.dec(o.challenge), user: Object.assign({}, o.user, { id: b64u.dec(o.user.id) }),
    excludeCredentials: (o.excludeCredentials || []).map(c => Object.assign({}, c, { id: b64u.dec(c.id) }))
  }) });
  return post('auth/passkey/register', {
    id: cred.id, rawId: b64u.enc(cred.rawId), type: cred.type,
    transports: cred.response.getTransports ? cred.response.getTransports() : undefined,
    response: { clientDataJSON: b64u.enc(cred.response.clientDataJSON), attestationObject: b64u.enc(cred.response.attestationObject) }
  });
}
/** Sign in with any passkey this device (or password manager) has for this server. */
async function signIn() {
  const o = await post('auth/passkey/login-options');
  const cred = await navigator.credentials.get({ publicKey: { challenge: b64u.dec(o.challenge), rpId: o.rpId, timeout: o.timeout, userVerification: o.userVerification } });
  return post('auth/passkey/login', {
    id: cred.id, rawId: b64u.enc(cred.rawId), type: cred.type,
    response: {
      clientDataJSON: b64u.enc(cred.response.clientDataJSON), authenticatorData: b64u.enc(cred.response.authenticatorData),
      signature: b64u.enc(cred.response.signature), userHandle: cred.response.userHandle ? b64u.enc(cred.response.userHandle) : null
    }
  });
}
const signOut = () => post('auth/logout');
/** A one-time sign-in link from the server admin (#signin=…). */
const useLink = token => post('auth/link', { token });
window.Passkey = { blocked, errorText, create, signIn, signOut, useLink };
})();
