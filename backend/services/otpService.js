const crypto = require('crypto');
const {
  appendRow,
  ensureSheet,
  getSheetData,
  updateRow,
} = require('./sheetsService');

const SHEET = 'OTP_CODES';
const CODE_TTL_MS = 5 * 60 * 1000;
const REGISTRATION_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const OTP_PEPPER = process.env.OTP_HASH_SECRET || process.env.JWT_SECRET;

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function hashCode(email, purpose, code) {
  return crypto.createHmac('sha256', OTP_PEPPER)
    .update(`${normalizeEmail(email)}\n${purpose}\n${String(code).trim()}`)
    .digest('hex');
}

function safeEqualHex(expected, actual) {
  const left = Buffer.from(String(expected || ''), 'hex');
  const right = Buffer.from(String(actual || ''), 'hex');
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

async function prepareSheet() {
  const result = await ensureSheet(SHEET);
  if (!result.success) throw new Error(result.error || 'OTP storage is unavailable');
}

function rowData(record) {
  return [
    record.otpid || record.otpId || '',
    record.email || '',
    record.purpose || '',
    record.otphash || record.otpHash || '',
    record.expiresat || record.expiresAt || '',
    record.attempts || '0',
    record.createdat || record.createdAt || '',
    record.status || '',
    record.verifieduntil || record.verifiedUntil || '',
  ];
}

async function updateRecord(record, changes) {
  const updated = { ...record, ...changes };
  const result = await updateRow(SHEET, record._rowNumber, rowData(updated));
  if (!result.success) throw new Error(result.error || 'Could not update OTP record');
  return updated;
}

async function latestRecord(email, purpose) {
  await prepareSheet();
  const normalized = normalizeEmail(email);
  const records = await getSheetData(SHEET, { fresh: true });
  return records
    .filter(row => normalizeEmail(row.email) === normalized && row.purpose === purpose)
    .sort((a, b) => b._rowNumber - a._rowNumber)[0] || null;
}

async function issueCode(email, purpose) {
  await prepareSheet();
  const normalized = normalizeEmail(email);
  const records = await getSheetData(SHEET, { fresh: true });
  for (const record of records) {
    if (normalizeEmail(record.email) === normalized && record.purpose === purpose && record.status === 'PENDING') {
      await updateRecord(record, { status: 'SUPERSEDED' });
    }
  }

  const code = String(crypto.randomInt(100000, 1000000));
  const now = Date.now();
  const result = await appendRow(SHEET, [
    crypto.randomUUID(),
    normalized,
    purpose,
    hashCode(normalized, purpose, code),
    new Date(now + CODE_TTL_MS).toISOString(),
    '0',
    new Date(now).toISOString(),
    'PENDING',
    '',
  ]);
  if (!result.success) throw new Error(result.error || 'Could not save OTP');
  return { code, expiresAt: now + CODE_TTL_MS };
}

async function failDelivery(email, purpose) {
  const record = await latestRecord(email, purpose);
  if (record && record.status === 'PENDING') {
    await updateRecord(record, { status: 'DELIVERY_FAILED' });
  }
}

async function verifyCode(email, purpose, code) {
  const record = await latestRecord(email, purpose);
  if (!record || record.status !== 'PENDING') {
    return { success: false, message: 'No active code found. Request a new code.' };
  }

  if (Date.now() > Date.parse(record.expiresAt)) {
    await updateRecord(record, { status: 'EXPIRED' });
    return { success: false, message: 'Code expired. Request a new one.' };
  }

  const attempts = Number(record.attempts || 0);
  if (attempts >= MAX_ATTEMPTS) {
    await updateRecord(record, { status: 'LOCKED' });
    return { success: false, message: 'Too many incorrect attempts. Request a new code.' };
  }

  const candidate = hashCode(email, purpose, code);
  if (!safeEqualHex(record.otpHash, candidate)) {
    const nextAttempts = attempts + 1;
    await updateRecord(record, {
      attempts: String(nextAttempts),
      status: nextAttempts >= MAX_ATTEMPTS ? 'LOCKED' : 'PENDING',
    });
    return {
      success: false,
      message: nextAttempts >= MAX_ATTEMPTS
        ? 'Too many incorrect attempts. Request a new code.'
        : `Invalid code. ${MAX_ATTEMPTS - nextAttempts} attempt(s) left.`,
    };
  }

  if (purpose === 'register') {
    const verifiedUntil = new Date(Date.now() + REGISTRATION_TTL_MS).toISOString();
    await updateRecord(record, { status: 'VERIFIED', verifiedUntil });
    return { success: true, recordId: record.otpId };
  }

  await updateRecord(record, { status: 'USED' });
  return { success: true };
}

async function hasVerifiedRegistration(email) {
  const record = await latestRecord(email, 'register');
  return Boolean(record && record.status === 'VERIFIED' && Date.now() < Date.parse(record.verifiedUntil));
}

async function consumeRegistrationVerification(email) {
  const record = await latestRecord(email, 'register');
  if (!record || record.status !== 'VERIFIED' || Date.now() >= Date.parse(record.verifiedUntil)) {
    return { success: false, error: 'Registration email verification expired' };
  }
  return updateRow(SHEET, record._rowNumber, rowData({ ...record, status: 'USED' }));
}

module.exports = {
  issueCode,
  failDelivery,
  verifyCode,
  hasVerifiedRegistration,
  consumeRegistrationVerification,
};
