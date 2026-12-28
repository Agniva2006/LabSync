const express = require('express');
const router = express.Router();
const { makeUin } = require('../services/userSchema');
const jwt = require('jsonwebtoken');
const { JWT_SECRET, verifyToken } = require('../middleware/authMiddleware');
const { validateRequest, schemas } = require('../middleware/validationMiddleware');
const { getSheetData, appendRow, allocateUserId } = require('../services/sheetsService');
const { createNotification } = require('../services/notificationService');
const { google } = require('googleapis');
const googleClient = new google.auth.OAuth2();
const rateLimit = require('express-rate-limit');

// ==================== RATE LIMITER ====================
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 50, // Limit each IP to 50 auth requests per window
  message: { success: false, message: 'Too many authentication attempts from this IP, please try again after 15 minutes' },
  standardHeaders: true,
  legacyHeaders: false,
});

async function verifyGoogle(req, res, next) {
  const audience = process.env.GOOGLE_WEB_CLIENT_ID?.trim() ||
    '460952407297-j1dn0dhe4lhag20es2s806kkf9l7brqe.apps.googleusercontent.com';
  try {
    const idToken = req.body?.idToken;
    if (typeof idToken !== 'string' || !idToken || idToken.length > 8192) throw new Error();
    const ticket = await googleClient.verifyIdToken({ idToken, audience });
    const claims = ticket.getPayload();
    const email = claims.email?.trim().toLowerCase();
    if (!claims.sub || claims.email_verified !== true || !email ||
        (!email.endsWith('@gmail.com') && !claims.hd)) throw new Error();
    req.googleEmail = email;
    req.googleSubject = claims.sub;
  } catch (error) {
    // Never log the submitted ID token; a short error code helps diagnose an
    // audience/package configuration mismatch from Cloud Run logs.
    console.warn(`[AUTH][GOOGLE] ID token rejected (${error?.code || error?.name || 'verification_error'}).`);
    return res.status(401).json({ success: false, message: 'Use a verified Gmail or Google Workspace account.' });
  }
  next();
}

function profile(user) {
  return {
    userId: user.userid || user.userId, uin: user.uin || user.UIN,
    name: user.username || user.name, email: user.email, role: user.role || 'user',
    department: user.department || '', authorizedRooms: user.authorized_rooms || '',
    faceStatus: user.facestatus || user.faceStatus || 'NOT_ENROLLED',
    fingerprintId: user.fingerprintid || user.fingerprintId || '',
  };
}

function issueSession(req, res, record, status = 200) {
  const user = profile(record);
  const { userId, role, email, name } = user;
  const token = jwt.sign({ userId, role, email, name, googleSub: req.googleSubject },
    JWT_SECRET, { expiresIn: '7d' });
  res.status(status).json({ success: true, user, token });
}

async function identify(req, res, next) {
  try {
    const users = await getSheetData('USERS', { fresh: true, required: true });
    const matches = users.filter(u => u.email?.trim().toLowerCase() === req.googleEmail);
    if (matches.length > 1) return res.status(409).json({ success: false, message: 'Duplicate email. Contact your administrator.' });
    req.account = matches[0];
    next();
  } catch {
    res.status(503).json({ success: false, message: 'Account database unavailable.' });
  }
}

router.post('/google', authLimiter, verifyGoogle, identify, (req, res) => {
  if (!req.account) return res.status(404).json({ success: false, message: 'Create a LabSync account first.' });
  return issueSession(req, res, req.account);
});

router.post('/register', authLimiter, validateRequest(schemas.register), verifyGoogle, identify, async (req, res) => {
  try {
    if (req.account) return res.status(409).json({ success: false, message: 'Already registered. Sign in with Google.' });
    const { name, department } = req.body;
    const email = req.googleEmail;
    const userId = await allocateUserId();
    const uin = makeUin(userId);
    const saved = await appendRow('USERS', [
      userId, name, email, uin, 'user', department, 'ROOM-001', '', '', 'NOT_ENROLLED',
    ]);
    if (!saved?.success) throw new Error('Account write failed');
    createNotification(userId, 'Welcome to LabSync!', 'Enroll your fingerprint and face at the terminal.', 'info')
      .catch(() => console.warn('Welcome notification unavailable'));
    issueSession(req, res, { userId, uin, name, email, department, role: 'user', authorized_rooms: 'ROOM-001' }, 201);
  } catch {
    res.status(503).json({ success: false, message: 'Registration unavailable. Please retry.' });
  }
});

router.get('/me', verifyToken, (req, res) => {
  res.json({ success: true, user: profile(req.account) });
});

module.exports = router;
