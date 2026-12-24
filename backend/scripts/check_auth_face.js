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
sheets.getSheetData = async () => [{ userid: 'adm', username: 'Admin', email: 'admin@gmail.com', role: 'admin' }];
sheets.allocateUserId = async () => 'new';
sheets.appendRow = async (_, row) => {
  assert.equal(row[4], 'user');
  return { success: true };
};
require('../services/notificationService').createNotification = async () => {};
google.auth.OAuth2.prototype.verifyIdToken = async ({ idToken, audience }) => {
  assert.equal(audience, 'test-client');
  if (idToken === 'invalid') throw new Error();
  return { getPayload: () => ({ sub: '123', email: idToken, email_verified: true }) };
};

async function main() {
  const app = express();
  app.use(express.json(), require('../routes/authRoutes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const post = (route, body) => fetch('http://127.0.0.1:' + server.address().port + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    for (const route of ['/send-otp', '/verify-otp']) assert.equal((await post(route, {})).status, 404);
    for (const idToken of ['invalid', 'someone@example.org']) {
      assert.equal((await post('/google', { idToken })).status, 401);
    }
    const login = await post('/google', { idToken: 'admin@gmail.com', role: 'user' });
    assert.equal((await login.json()).user.role, 'admin');
    const form = { name: 'Tester', email: 'new@gmail.com', password: 'Strong123!', department: 'Lab', role: 'admin' };
    assert.equal((await post('/register', form)).status, 400);
    assert.equal((await post('/register', { ...form, idToken: 'admin@gmail.com' })).status, 403);
    const registration = await post('/register', { ...form, idToken: form.email });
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
  const listener = hardware.listen(0, '127.0.0.1');
  await new Promise(resolve => listener.once('listening', resolve));
  async function upload(route, fields) {
    const path = '/api/face/' + route;
    const room = route === 'verify' ? 'test-room' : '';
    const form = new FormData();
    form.append('faceBox', fields);
    form.append('userId', 'test');
    if (room) form.append('roomId', room);
    form.append('faceImage', new Blob([frame], { type: 'image/jpeg' }), 'face.jpg');
    const ts = String(Date.now()), nonce = crypto.randomUUID();
    const digest = crypto.createHash('sha256').update(frame).digest('hex');
    const body = ['test', room, box, digest].join('\n');
    const sig = require('../middleware/deviceAuth').computeSignature('offline-device-key', 'POST', path, ts, nonce, body);
    return fetch('http://127.0.0.1:' + listener.address().port + path, {
      method: 'POST', body: form, headers: { 'X-Device-Id': 'tester', 'X-Device-Ts': ts,
        'X-Device-Nonce': nonce, 'X-Device-Sig': sig },
    });
  }
  try {
    assert.equal((await upload('enroll-hardware', box + '0')).status, 401);
    assert.equal((await (await upload('enroll-hardware', box)).json()).finalized, true);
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
