// A session token must stop working when its account is deleted or its password changes, instead
// of staying valid until it expires (24 hours, or 7 days with "Remember me"). The check runs in
// middleware/liveSession.js for every /api and /rag request, so these tests go through the real
// app against an in-memory database (see helpers/).
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createFakeSupabase } from './helpers/fakeSupabase.js';
import { startTestApp } from './helpers/testApp.js';

const PASSWORD = 'Old!Passw0rd#1';
const NEW_PASSWORD = 'New!Passw0rd#2';
const db = createFakeSupabase();
const app = await startTestApp(db);
after(() => app.close());

const { signAuthToken, passwordFingerprint } = await import('../config/jwt.js');
const { updateUserPassword } = await import('../db/users.js');
const { forgetAccountSession } = await import('../utils/accountSessionCache.js');
const hash = await bcrypt.hash(PASSWORD, 4);

const patient = { id: 'usr_patient1', email: 'asha@example.test', name: 'Asha Rao', password_hash: hash };
const doctor = { id: 'usr_doctor1', email: 'dr@example.test', name: 'Dr Anil Mehta', password_hash: hash };

const tokenFor = (user, role, extra = {}) =>
  signAuthToken({ userId: user.id, email: user.email, role, ...extra });
const me = (token) => app.api('GET', '/api/auth/me', { token });

beforeEach(() => {
  db.clear();
  db.insert('patients', patient);
  db.insert('doctors', doctor);
  forgetAccountSession(patient.id);
  forgetAccountSession(doctor.id);
  for (const list of [app.mail.otps, app.mail.resets]) list.length = 0;
  global.__otpStoreRaw.clear();
  global.__otpMeta.clear();
  global.__passwordChangeTokenStore.clear();
});

test('a token for an account that exists is accepted, for patients and doctors', async () => {
  assert.equal((await me(tokenFor(patient, 'patient', { passwordHash: hash }))).status, 200);
  assert.equal((await me(tokenFor(doctor, 'doctor', { passwordHash: hash }))).status, 200);
});

test('a token issued before this check existed (no password binding) still works while the account exists', async () => {
  assert.equal((await me(tokenFor(patient, 'patient'))).status, 200);
});

test('a token for an account that does not exist is refused on every route, not only the profile', async () => {
  const ghost = tokenFor({ id: 'usr_gone', email: 'gone@example.test' }, 'patient', { passwordHash: hash });
  for (const path of ['/api/auth/me', '/api/reports', '/api/family/members', '/rag/api/search/history']) {
    const { status, body } = await app.api('GET', path, { token: ghost });
    assert.equal(status, 401, path);
    assert.equal(body.code, 'SESSION_REVOKED', path);
  }
});

test('deleting the account ends its session at once', async () => {
  const token = tokenFor(patient, 'patient', { passwordHash: hash });
  assert.equal((await me(token)).status, 200);
  assert.equal((await app.api('DELETE', '/api/auth/user', { token })).status, 200);
  const after = await me(token);
  assert.equal(after.status, 401);
  assert.equal(after.body.code, 'SESSION_REVOKED');
});

test('changing the password ends every older session, and only those', async () => {
  const oldToken = tokenFor(patient, 'patient', { passwordHash: hash });
  assert.equal((await me(oldToken)).status, 200);

  await updateUserPassword(patient.email, NEW_PASSWORD);
  const newHash = db.rows('patients')[0].password_hash;
  assert.notEqual(newHash, hash);

  const refused = await me(oldToken);
  assert.equal(refused.status, 401);
  assert.equal(refused.body.code, 'SESSION_REVOKED');
  assert.equal((await me(tokenFor(patient, 'patient', { passwordHash: newHash }))).status, 200);
});

test('a token does not reveal the password hash it is tied to', () => {
  const token = tokenFor(patient, 'patient', { passwordHash: hash });
  const claims = jwt.decode(token);
  assert.equal(claims.pwv, passwordFingerprint(hash));
  assert.equal(JSON.stringify(claims).includes(hash), false);
  assert.equal(claims.pwv.length, 16);
});

test('a session token signed in through the real login is tied to the password and ends when it changes', async () => {
  assert.equal((await app.api('POST', '/api/auth/login', { body: { email: patient.email, password: PASSWORD } })).status, 200);
  const verified = await app.api('POST', '/api/auth/verify-otp', { body: { email: patient.email, otpCode: app.mail.otps.at(-1).code } });
  assert.equal(verified.status, 200);
  const token = verified.body.token;
  assert.equal(jwt.decode(token).pwv, passwordFingerprint(hash));
  assert.equal((await me(token)).status, 200);

  await updateUserPassword(patient.email, NEW_PASSWORD);
  assert.equal((await me(token)).status, 401);
});

test('changing the password while signed in hands back a fresh token that keeps that session going', async () => {
  const oldToken = tokenFor(patient, 'patient', { passwordHash: hash });
  assert.equal((await app.api('POST', '/api/auth/change-password/send-otp', { token: oldToken })).status, 200);
  const verified = await app.api('POST', '/api/auth/change-password/verify-otp', {
    token: oldToken, body: { otpCode: app.mail.otps.at(-1).code },
  });
  const changed = await app.api('POST', '/api/auth/change-password/confirm', {
    token: oldToken, body: { changeToken: verified.body.changeToken, newPassword: NEW_PASSWORD },
  });
  assert.equal(changed.status, 200);
  assert.ok(changed.body.token, 'a replacement token comes back');

  assert.equal((await me(oldToken)).status, 401, 'the old token is dead');
  assert.equal((await me(changed.body.token)).status, 200, 'the new one works');
  // It keeps the time the session had left instead of starting a longer one.
  assert.ok(jwt.decode(changed.body.token).exp <= jwt.decode(oldToken).exp + 1);
});

test('requests with no token, or a token that is not a login token, are left to the routes', async () => {
  assert.equal((await app.api('GET', '/api/auth/me')).status, 401);
  assert.equal((await me('garbage')).status, 401);
  assert.equal((await app.api('GET', '/health')).status, 200);
});

test('when the account lookup fails the request is not let through', async () => {
  const token = tokenFor(patient, 'patient', { passwordHash: hash });
  db.failNext('patients', 'select', { code: 'XX000', message: 'boom' });
  const { status } = await me(token);
  assert.equal(status, 503);
  assert.equal((await me(token)).status, 200, 'the next request works once the database is back');
});
