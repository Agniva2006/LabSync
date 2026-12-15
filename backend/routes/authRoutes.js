const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('../middleware/authMiddleware');
const { validateRequest, schemas } = require('../middleware/validationMiddleware');
const { getSheetData, appendRow, findRowIndex, updateRow, allocateUserId } = require('../services/sheetsService');
const { createNotification } = require('../services/notificationService');
const otpService = require('../services/otpService');
const { sendOtpEmail } = require('../services/emailService');
const rateLimit = require('express-rate-limit');

// ==================== RATE LIMITER ====================
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 50, // Limit each IP to 50 auth requests per window
  message: { success: false, message: 'Too many authentication attempts from this IP, please try again after 15 minutes' },
  standardHeaders: true,
  legacyHeaders: false,
});

// ==================== POST /api/auth/register ====================
router.post('/register', authLimiter, validateRequest(schemas.register), async (req, res) => {
  try {
    const { name, email, password, department, role } = req.body;
    const normalizedEmail = email.trim().toLowerCase();
    if (!(await otpService.hasVerifiedRegistration(normalizedEmail))) {
      return res.status(403).json({ success: false, message: 'Verify your email with a code before creating an account.' });
    }
    
    // Check duplicate email
    const users = await getSheetData('USERS');
    const existing = users.find(u => (u.email || '').toLowerCase() === email.toLowerCase());
    if (existing) {
      return res.status(400).json({ success: false, message: 'Email already registered' });
    }

    // NOTE: We no longer pre-reserve a fingerprint slot at registration.
    // Reserving "maxFpId + 1" here was the root cause of "wrong user matched":
    // the slot number was never actually loaded on the physical sensor, and
    // later the sensor matching that slot resolved to this unrelated account.
    // The real slot is assigned by the hardware during enrollment
    // (enrollment-complete) and written to Sheets there.
    const nextFpId = ''; // assigned by hardware during ESP32 enrollment

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);
    const userId = await allocateUserId();
    // Public self-registration ALWAYS creates a normal user. Elevating to admin
    // from an unauthenticated form let anyone grant themselves full access.
    // Admin accounts are provisioned by an existing admin (POST /api/admin/users).
    const assignedRole = 'user';

    // Save to USERS sheet
    // Columns: userId | username | email | password | role | department | authorized_rooms | fingerprintId | faceDescriptor | faceStatus
    const savedUser = await appendRow('USERS', [
      userId,
      name,
      email,
      hashedPassword,
      assignedRole,
      department,
      'ROOM-001',   // default authorized_rooms
      '',           // fingerprintId — assigned by hardware during ESP32 enrollment
      '',           // faceDescriptor
      'NOT_ENROLLED', // faceStatus
    ]);
    if (!savedUser?.success) {
      return res.status(503).json({ success: false, message: 'Could not save the new user to Google Sheets. Please retry.' });
    }
    const verificationConsumed = await otpService.consumeRegistrationVerification(normalizedEmail);
    if (!verificationConsumed.success) {
      console.error(`[OTP] Account ${userId} was saved but its verification record could not be consumed.`);
    }

    // Issue JWT with assignedRole
    const token = jwt.sign(
      { userId, role: assignedRole, email, name },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    // Welcome notification
    await createNotification(userId, '👋 Welcome to LabSync!', `Your account has been created as ${assignedRole.toUpperCase()}. Enroll your fingerprint & face on the lab terminal to enable door access.`, 'info');

    console.log(`✅ User registered: ${name} (${userId}) [role: ${assignedRole}]`);

    res.status(201).json({
      success: true,
      message: 'Registration successful',
      token,
      user: {
        userId,
        name,
        email,
        role: assignedRole,
        department,
        fingerprintId: '', // assigned by hardware during enrollment
        faceStatus: 'NOT_ENROLLED',
      },
    });
  } catch (error) {
    console.error('❌ Registration error:', error);
    res.status(500).json({ success: false, message: error.message || 'Registration failed' });
  }
});

// ==================== POST /api/auth/login ====================
router.post('/login', authLimiter, validateRequest(schemas.login), async (req, res) => {
  try {
    const { email, password } = req.body;

    const users = await getSheetData('USERS');
    const user = users.find(u => (u.email || '').toLowerCase() === email.toLowerCase());

    if (!user) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    // Support both bcrypt hashed and legacy plaintext (migration period)
    let isMatch = false;
    const storedPassword = user.password || '';
    
    if (storedPassword.startsWith('$2')) {
      // Bcrypt hash
      isMatch = await bcrypt.compare(password, storedPassword);
    } else {
      // Legacy plaintext — compare directly, then migrate to hash
      isMatch = storedPassword === password;
      if (isMatch) {
        // Migrate to bcrypt
        const hashed = await bcrypt.hash(password, 10);
        const rowIndex = await findRowIndex('USERS', 'email', email);
        if (rowIndex !== -1) {
          await updateRow('USERS', rowIndex, [
            user.userid || user.userId,
            user.username || user.name,
            user.email,
            hashed,
            user.role,
            user.department,
            user.authorized_rooms || '',
            user.fingerprintid || user.fingerprintId || '',
            user.facedescriptor || user.faceDescriptor || '',
            user.facestatus || user.faceStatus || 'NOT_ENROLLED',
          ]);
          console.log(`🔄 Migrated password to bcrypt for: ${email}`);
        }
      }
    }

    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    const userId = user.userid || user.userId;
    const userName = user.username || user.name;
    const role = user.role || 'user';

    // Issue JWT
    const token = jwt.sign(
      { userId, role, email: user.email, name: userName },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    console.log(`✅ User logged in: ${userName} (${userId}) [role: ${role}]`);

    res.status(200).json({
      success: true,
      message: 'Login successful',
      token,
      user: {
        userId,
        name: userName,
        email: user.email,
        role,
        department: user.department || '',
        faceStatus: user.facestatus || user.faceStatus || 'NOT_ENROLLED',
        fingerprintId: user.fingerprintid || user.fingerprintId || '',
      },
    });
  } catch (error) {
    console.error('❌ Login error:', error);
    res.status(500).json({ success: false, message: error.message || 'Login failed' });
  }
});

// ==================== PUT /api/auth/change-password ====================
router.put('/change-password', async (req, res) => {
  try {
    const { userId, oldPassword, newPassword } = req.body;

    if (!userId || !oldPassword || !newPassword) {
      return res.status(400).json({ success: false, message: 'All fields are required' });
    }
    if (newPassword.length < 8) {
      return res.status(400).json({ success: false, message: 'New password must be at least 8 characters' });
    }

    const users = await getSheetData('USERS');
    const user = users.find(u => (u.userid || u.userId) === userId);

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    // Verify old password
    let isMatch = false;
    if ((user.password || '').startsWith('$2')) {
      isMatch = await bcrypt.compare(oldPassword, user.password);
    } else {
      isMatch = user.password === oldPassword;
    }

    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Current password is incorrect' });
    }

    const hashedNew = await bcrypt.hash(newPassword, 10);
    const rowIndex = await findRowIndex('USERS', 'userid', userId);

    if (rowIndex !== -1) {
      await updateRow('USERS', rowIndex, [
        user.userid || user.userId,
        user.username || user.name,
        user.email,
        hashedNew,
        user.role,
        user.department,
        user.authorized_rooms || '',
        user.fingerprintid || user.fingerprintId || '',
        user.facedescriptor || user.faceDescriptor || '',
        user.facestatus || user.faceStatus || 'NOT_ENROLLED',
      ]);
    }

    await createNotification(userId, '🔐 Password Changed', 'Your password was updated successfully.', 'info');

    console.log(`✅ Password changed for user: ${userId}`);
    res.status(200).json({ success: true, message: 'Password changed successfully' });
  } catch (error) {
    console.error('❌ Password change error:', error);
    res.status(500).json({ success: false, message: error.message || 'Failed to change password' });
  }
});

// ==================== GET /api/auth/me ====================
// Verify token and return current user info
router.get('/me', async (req, res) => {
  try {
    const header = req.headers['authorization'];
    if (!header || !header.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, message: 'No token' });
    }
    const token = header.split(' ')[1];
    const decoded = jwt.verify(token, JWT_SECRET);

    const users = await getSheetData('USERS');
    const user = users.find(u => (u.userid || u.userId) === decoded.userId);

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    res.json({
      success: true,
      user: {
        userId: user.userid || user.userId,
        name: user.username || user.name,
        email: user.email,
        role: user.role,
        department: user.department,
        faceStatus: user.facestatus || user.faceStatus || 'NOT_ENROLLED',
        fingerprintId: user.fingerprintid || user.fingerprintId || '',
        authorizedRooms: user.authorized_rooms || '',
      },
    });
  } catch (error) {
    res.status(401).json({ success: false, message: 'Invalid token' });
  }
});

// ==================== POST /api/auth/send-otp ====================
router.post('/send-otp', authLimiter, async (req, res) => {
  try {
    const { email, purpose = 'login' } = req.body;
    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return res.status(400).json({ success: false, message: 'Enter a valid email address.' });
    }
    if (!['login', 'register'].includes(purpose)) {
      return res.status(400).json({ success: false, message: 'Invalid OTP purpose' });
    }

    const users = await getSheetData('USERS');
    const user = users.find(u => (u.email || '').trim().toLowerCase() === normalizedEmail);
    if (purpose === 'login' && !user) {
      return res.status(404).json({ success: false, message: 'No registered account found with this email' });
    }
    if (purpose === 'register' && user) {
      return res.status(409).json({ success: false, message: 'Email already registered. Please sign in instead.' });
    }

    const issued = await otpService.issueCode(normalizedEmail, purpose);
    try {
      await sendOtpEmail(normalizedEmail, issued.code, purpose);
    } catch (deliveryError) {
      await otpService.failDelivery(normalizedEmail, purpose).catch(error => {
        console.error(`[OTP] Could not mark undelivered code: ${error.message}`);
      });
      console.error(`[OTP] Delivery failed for ${normalizedEmail}: ${deliveryError.message}`);
      return res.status(503).json({
        success: false,
        message: deliveryError.message,
      });
    }

    res.json({
      success: true,
      message: purpose === 'register' ? 'Verification code sent to your email.' : 'Sign-in code sent to your email.',
      expiresInSeconds: 300,
    });
  } catch (error) {
    console.error('❌ Error issuing OTP:', error);
    res.status(503).json({ success: false, message: 'OTP service is temporarily unavailable.' });
  }
});

// ==================== POST /api/auth/verify-otp ====================
router.post('/verify-otp', authLimiter, async (req, res) => {
  try {
    const { email, otp, purpose = 'login' } = req.body;
    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || !/^\d{6}$/.test(String(otp || '').trim())) {
      return res.status(400).json({ success: false, message: 'Email and OTP are required' });
    }
    if (!['login', 'register'].includes(purpose)) {
      return res.status(400).json({ success: false, message: 'Invalid OTP purpose' });
    }

    const verification = await otpService.verifyCode(normalizedEmail, purpose, otp);
    if (!verification.success) {
      return res.status(400).json({ success: false, message: verification.message });
    }

    if (purpose === 'register') {
      return res.status(200).json({ success: true, message: 'Email verified. Complete registration.' });
    }

    // Fetch user details
    const users = await getSheetData('USERS');
    const user = users.find(u => (u.email || '').toLowerCase() === normalizedEmail);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const userId = user.userid || user.userId;
    const userName = user.username || user.name;
    const role = user.role || 'user';

    // Issue JWT Token
    const token = jwt.sign(
      { userId, role, email: user.email, name: userName },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    console.log(`✅ Email OTP login successful for: ${userName} (${userId})`);

    res.status(200).json({
      success: true,
      message: 'OTP verified successfully',
      token,
      user: {
        userId,
        name: userName,
        email: user.email,
        role,
        department: user.department || '',
        faceStatus: user.facestatus || user.faceStatus || 'NOT_ENROLLED',
        fingerprintId: user.fingerprintid || user.fingerprintId || '',
      },
    });
  } catch (error) {
    console.error('❌ Error verifying OTP:', error);
    res.status(500).json({ success: false, message: 'Failed to verify OTP' });
  }
});

module.exports = router;
