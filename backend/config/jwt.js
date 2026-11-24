// One place for the JWT signing secret and the session token format.
//
// The secret is read when first used (so dotenv has already run) and there is
// deliberately NO fallback value: each route file used to carry its own
// `process.env.JWT_SECRET || 'swastha_dev_secret_key_2026'`, a secret committed
// to the repo that would have silently signed and accepted tokens if the
// variable were ever missing. Failing loudly is the safe behaviour.
import crypto from 'crypto';
import jwt from 'jsonwebtoken';

// How long a login lasts. A token is only refused early when its account is deleted or its
// password changes (see passwordFingerprint and middleware/liveSession.js); logging out only
// forgets the token in the browser that held it. So a shorter life is still the main limit on a
// stolen or forgotten session. A normal login lasts a day; one where the user ticked "Remember
// me" on the login screen lasts a week.
// Both can be changed with environment variables; there is no inactivity logout.
export function sessionTokenTtl() {
  return process.env.SESSION_TOKEN_TTL || '24h';
}

export function rememberMeTokenTtl() {
  return process.env.REMEMBER_ME_TOKEN_TTL || '7d';
}

export function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET is not set.');
  }
  return secret;
}

export function verifyAuthToken(token) {
  return jwt.verify(token, getJwtSecret());
}

// The logged-in user from a request's `Authorization: Bearer ...` header, or null when there
// is no token or it is invalid or expired. Routes that need a 401 call this and check the result.
export function getAuthUser(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!token) {
    return null;
  }

  try {
    return verifyAuthToken(token);
  } catch {
    return null;
  }
}

// A short fingerprint of the account's current password hash, kept in the session token as `pwv`.
// Changing or resetting the password changes it, so every token issued before that stops working
// (liveSession.js compares it on each request). It is a keyed hash, so the token reveals nothing
// about the stored password hash.
export function passwordFingerprint(passwordHash) {
  return crypto.createHmac('sha256', getJwtSecret()).update(`pwv:${passwordHash || ''}`).digest('hex').slice(0, 16);
}

// `expiresIn` is whatever jsonwebtoken accepts ('24h', '7d', or seconds as a number).
// Pass `passwordHash` (the account's current one, or null when it has none) to bind the token to
// it. A caller that re-issues a token for a session already running passes the old token's `pwv`
// instead. With neither, the token carries no fingerprint and only the account's existence is checked.
export function signAuthToken({ userId, email, role, vaultId = null, expiresIn, passwordHash, pwv }) {
  const claims = { userId, email, role, vaultId };
  if (passwordHash !== undefined) claims.pwv = passwordFingerprint(passwordHash);
  else if (pwv !== undefined) claims.pwv = pwv;
  return jwt.sign(claims, getJwtSecret(), { expiresIn: expiresIn || sessionTokenTtl() });
}

// Short-lived, single-purpose tokens (for example proof that a clinic code was
// entered). Signed with a key derived from the secret AND the purpose, so one
// of these can never be accepted as a login session token, or as a token for a
// different purpose.
function purposeSecret(purpose) {
  return crypto.createHmac('sha256', getJwtSecret()).update(`purpose:${purpose}`).digest('hex');
}

export function signPurposeToken(purpose, payload, expiresIn) {
  return jwt.sign({ ...payload, purpose }, purposeSecret(purpose), { expiresIn });
}

export function verifyPurposeToken(purpose, token) {
  const decoded = jwt.verify(token, purposeSecret(purpose));
  if (decoded?.purpose !== purpose) {
    throw new Error('Wrong token purpose.');
  }
  return decoded;
}
