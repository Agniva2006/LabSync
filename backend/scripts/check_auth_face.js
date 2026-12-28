// Offline integration check. Run with node scripts/check_auth_face.js.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
process.env.DEVICE_SECRETS = JSON.stringify({ tester: 'offline-device-key' });
const express = require('express');
const sharp = require('sharp');
const { google } = require('googleapis');
process.env.JWT_SECRET = 'local-test-only-'.repeat(4);
process.env.GOOGLE_WEB_CLIENT_ID = 'test-client';
const sheets = require('../services/sheetsService');
const accounts = [
  { _rowNumber: 2, userid: 'adm', uin: '100000001', username: 'Admin', email: 'admin@gmail.com', role: 'admin' },
  { _rowNumber: 3, userid: 'usr', uin: '100000002', username: 'User', email: 'user@gmail.com', role: 'user' },
];
sheets.getSheetData = async () => accounts;
sheets.updatePartialRow = async (tab, row, updates) => {
  assert.equal(tab, 'USERS');
  Object.assign(accounts.find(a => a._rowNumber === row), updates);
  return { success: true };
};
sheets.allocateUserId = async () => 'new';
sheets.appendRow = async (_, row) => {
  assert.match(row[3], /^\d+$/);
  assert.equal(row[2], 'new@gmail.com');
  assert.equal(row[4], 'user');
  return { success: true };
};
require('../services/notificationService').createNotification = async () => {};
google.auth.OAuth2.prototype.verifyIdToken = async ({ idToken, audience }) => {
  assert.equal(audience, 'test-client');
  if (idToken === 'invalid') throw new Error();
  return { getPayload: () => ({ sub: '123', email: idToken, email_verified: idToken !== 'unverified@gmail.com' }) };
};

async function main() {
  const { planUsers, columns, userRow } = require('../services/userSchema');
  const header = [...columns, 'Mobile Number', 'Notes'];
  header[3] = 'password';
  const data = [header,
    ['USR-001', 'Pat', 'pat@gmail.com', 'old', 'admin', 'CS', 'ROOM-001', '15', '[descriptor]', 'ENROLLED', '123', 'keep'],
    [], ['USR-003', 'Alex', 'alex@gmail.com', 'old', 'user']];
  const { changes, map } = planUsers(data);
  for (const { row, column, value } of changes) data[row][column] = value;
  assert.equal(data[0][3], 'UIN');
  assert.equal(data[1][10], '');
  assert.equal(data[1][11], 'keep');
  assert.equal(data[1][8], '[descriptor]');
  assert.notEqual(data[1][3], data[3][3]);
  assert.equal(planUsers(data).changes.length, 0);
  assert.equal(userRow(data[1], map)[3], data[1][3]);
  assert.throws(() => planUsers([...data, data[1]]));
  const reordered = [['Mobile', ...columns], ['987', 'USR-005', 'Test', 'test@gmail.com', '987654']];
  const migration = planUsers(reordered);
  assert.equal(migration.map[3], 4);
  assert.deepEqual(migration.changes.map(c => c.column), [0, 0]);
  assert.equal(userRow(data[1], migration.map)[4], data[1][3]);
  const app = express();
  app.use(express.json(), require('../routes/authRoutes'));
  const { verifyToken, verifyAdmin } = require('../middleware/authMiddleware');
  app.use('/admin', verifyToken, verifyAdmin, require('../routes/adminRoutes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const post = (route, body) => fetch('http://127.0.0.1:' + server.address().port + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    for (const route of ['/send-otp', '/verify-otp', '/login']) assert.equal((await post(route, {})).status, 404);
    for (const idToken of ['invalid', 'someone@example.org', 'unverified@gmail.com']) {
      assert.equal((await post('/google', { idToken })).status, 401);
    }
    const login = await post('/google', { idToken: 'admin@gmail.com', role: 'user' });
    const admin = await login.json();
    assert.equal(admin.user.role, 'admin');
    const me = token => fetch('http://127.0.0.1:' + server.address().port + '/me', {
      headers: { authorization: 'Bearer ' + token },
    });
    assert.equal((await (await me(admin.token)).json()).user.uin, '100000001');
    const member = await (await post('/google', { idToken: 'user@gmail.com', role: 'admin' })).json();
    assert.equal(member.user.role, 'user');
    const promote = token => fetch('http://127.0.0.1:' + server.address().port + '/admin/users/usr/role', {
      method: 'PUT', headers: { authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'admin' }),
    });
    assert.equal((await promote(member.token)).status, 403);
    assert.equal((await promote(admin.token)).status, 200);
    const promoted = await (await post('/google', { idToken: 'user@gmail.com' })).json();
    assert.equal(promoted.user.role, 'admin');
    assert.equal(promoted.user.uin, member.user.uin);
    const legacy = require('jsonwebtoken').sign({ userId: 'adm', role: 'admin' }, process.env.JWT_SECRET);
    assert.equal((await me(legacy)).status, 401);
    const form = { name: 'Tester', email: 'new@gmail.com', department: 'Lab', role: 'admin' };
    assert.equal((await post('/register', form)).status, 400);
    assert.equal((await post('/register', { ...form, idToken: 'admin@gmail.com' })).status, 409);
    const registration = await post('/register', { ...form, email: 'admin@gmail.com', idToken: form.email });
    assert.equal((await registration.json()).user.role, 'user');
  } finally {
    server.close();
  }

  const service = require('../services/faceService');
  service.loadFacesFromSheet = async () => {};
  const frame = await sharp(require.resolve('../face.jpg')).resize(320, 240, { fit: 'contain' }).jpeg().toBuffer();
  const box = '115,119,85,101,96,1';
  for (const bad of [undefined, '115,119,85,101,96,2', '115,119,300,101,96,1', '115,119,85,101,12,1']) {
    assert.equal((await service.describeFace(frame, bad)).success, false);
  }
  const template = await service.describeFace(frame, box);
  assert.equal(template.descriptor.length, 128);
  service.saveFaceToSheet = async () => true;
  sheets.logAccessEvent = async () => {};
  require('../services/gcsPhotoService').archiveFaceImage = async () => {};
  const hardware = express();
  hardware.use('/api/face', require('../routes/faceRoutes'));
  const { pendingFaceAuth } = require('../services/sharedState');
  const listener = hardware.listen(0, '127.0.0.1');
  await new Promise(resolve => listener.once('listening', resolve));
  async function upload(route, fields) {
    const path = '/api/face/' + route;
    const room = route === 'verify' ? 'test-room' : '';
    const authId = route === 'verify' ? 'offline-face-session' : '';
    const form = new FormData();
    form.append('faceBox', fields);
    form.append('userId', 'test');
    if (room) form.append('roomId', room);
    if (authId) form.append('authId', authId);
    form.append('faceImage', new Blob([frame], { type: 'image/jpeg' }), 'face.jpg');
    const ts = String(Date.now()), nonce = crypto.randomUUID();
    const digest = crypto.createHash('sha256').update(frame).digest('hex');
    const body = route === 'verify'
      ? ['test', room, authId, box, digest].join('\n')
      : ['test', room, box, digest].join('\n');
    const sig = require('../middleware/deviceAuth').computeSignature('offline-device-key', 'POST', path, ts, nonce, body);
    return fetch('http://127.0.0.1:' + listener.address().port + path, {
      method: 'POST', body: form, headers: { 'X-Device-Id': 'tester', 'X-Device-Ts': ts,
        'X-Device-Nonce': nonce, 'X-Device-Sig': sig },
    });
  }
  try {
    assert.equal((await upload('enroll-hardware', box + '0')).status, 401);
    assert.equal((await (await upload('enroll-hardware', box)).json()).finalized, true);
    pendingFaceAuth.set('test-room', {
      authId: 'offline-face-session', userId: 'test', deviceId: 'tester',
      timestamp: Date.now(), status: 'PENDING_FACE',
    });
    assert.equal((await (await upload('verify', box)).json()).success, true);
  } finally {
    listener.close();
  }
  const times = [];
  for (let i = 0; i < 5; i++) {
    const start = Date.now();
    const result = await service.verifyFace('test', frame, box);
    assert.equal(result.success, true, result.message);
    times.push(Date.now() - start);
  }
  service.faceDatabase.set('test', { descriptor: Array(128).fill(1) });
  assert.equal((await service.verifyFace('test', frame, box)).success, false);
  console.log('Checks passed. Warm verification times (ms)', times);
}
main().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1); });
