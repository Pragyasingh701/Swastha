// What the server last learned about an account, so the per-request session check
// (middleware/liveSession.js) does not read the database on every call. Entries are short-lived,
// and are dropped at once when the account is deleted or its password changes, so a revoked
// session stops working immediately on this server rather than after the entry expires.
// In memory, like the other per-process stores: with more than one backend instance an entry on
// another instance can still be served for up to CACHE_MS after a change.
const CACHE_MS = 15_000;
const CACHE_MAX = 5000;

const entries = new Map(); // user id -> { fingerprint, at }

export function getCachedAccount(userId) {
  const hit = entries.get(String(userId));
  if (!hit) return null;
  if (Date.now() - hit.at >= CACHE_MS) {
    entries.delete(String(userId));
    return null;
  }
  return hit;
}

export function cacheAccount(userId, fingerprint) {
  if (entries.size >= CACHE_MAX) entries.delete(entries.keys().next().value);
  entries.set(String(userId), { fingerprint, at: Date.now() });
}

export function forgetAccountSession(userId) {
  entries.delete(String(userId));
}
