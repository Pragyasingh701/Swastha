// Refuses a session token whose account no longer exists or whose password has changed since the
// token was issued. Without this a token stayed valid until it expired: after the user deleted the
// account, or reset a password because the token was stolen, the old token kept working for up to
// 7 days (and could keep writing rows for a deleted user).
//
// Runs on every /api and /rag request that carries a Bearer token and leaves everything else to the
// routes: no token, or a token that is not a login session token (a clinic check-in token is signed
// with another key and fails verification here), is passed through unchanged.
//
// Logging out is NOT covered: it only clears the browser's copy. Ending one particular token
// early would need a stored version or deny-list.
import { verifyAuthToken, passwordFingerprint } from '../config/jwt.js';
import { findUserById } from '../db/users.js';
import { getCachedAccount, cacheAccount } from '../utils/accountSessionCache.js';

async function currentFingerprint(userId) {
  const cached = getCachedAccount(userId);
  if (cached) return cached.fingerprint;

  const user = await findUserById(userId);
  // "No such account" is not cached: a new account is moved between tables during role selection
  // (delete the pending row, insert the patient row), and a lookup landing in between must not
  // log the person out for the next 15 seconds.
  if (!user) return null;

  const fingerprint = passwordFingerprint(user.password_hash);
  cacheAccount(userId, fingerprint);
  return fingerprint;
}

export async function requireLiveSession(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return next();

  let claims;
  try {
    claims = verifyAuthToken(token);
  } catch {
    return next(); // invalid or expired: the route answers with its own 401
  }
  if (!claims?.userId) return next();

  let fingerprint;
  try {
    fingerprint = await currentFingerprint(String(claims.userId));
  } catch (err) {
    console.error('Session check failed:', err?.message || err);
    return res.status(503).json({
      message: 'We could not check your session. Please try again.',
      error: 'We could not check your session. Please try again.',
    });
  }

  // `pwv` is missing on tokens issued before this check existed; those only need the account to exist.
  const revoked = fingerprint === null || (claims.pwv !== undefined && claims.pwv !== fingerprint);
  if (!revoked) return next();

  const message = 'Your session has ended. Please sign in again.';
  return res.status(401).json({ message, error: message, code: 'SESSION_REVOKED' });
}
