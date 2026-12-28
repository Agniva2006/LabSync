const express = require('express');
const crypto = require('node:crypto');
const router = express.Router();
const { getSheetData, appendRow, findRowIndex, updateRow, logAccessEvent } = require('../services/sheetsService');
const { createNotification } = require('../services/notificationService');
const { trackFailedAttempt, clearFailedAttempts } = require('../services/securityService');
const faceService = require('../services/faceService');

const { pendingCommands, deviceStatus, enrollmentStatus, pendingFaceAuth, cameraRegistry, heartbeatCounters, stateSize, PENDING_FACE_AUTH_TTL_MS } = require('../services/sharedState');

function userCanAccessRoom(user, roomId) {
  if (String(user?.role || '').toLowerCase() === 'admin') return true;
  const rooms = Array.isArray(user?.authorizedRooms)
    ? user.authorizedRooms
    : String(user?.authorizedRooms || '').split(',');
  const target = String(roomId).trim().toLowerCase();
  return rooms.some(room => {
    const value = String(room).trim().toLowerCase();
    return value === '*' || value === 'all' || value === target;
  });
}

// ==================== DUAL AUTH — STEP 1: FINGERPRINT VERIFIED ====================
// Called by ESP32 DevKit after fingerSearch() succeeds
router.post('/fingerprint-verified', async (req, res) => {
  try {
    const { roomId, userId, fingerId } = req.body;

    if (!roomId || !userId || fingerId === undefined || !req.device) {
      return res.status(400).json({ success: false, message: 'roomId, userId, fingerId required' });
    }
    if (req.device.rooms?.length && !req.device.rooms.includes(String(roomId))) {
      return res.status(403).json({ success: false, message: 'Device is not authorized for this room.' });
    }

    await faceService.initialize();
    const normalizedUserId = String(userId).trim().toLowerCase();
    const users = await getSheetData('USERS', { required: true });
    const user = users.find(row => String(row.userid || row.userId || '').trim().toLowerCase() === normalizedUserId);
    if (!user || String(user.fingerprintId || '').trim() !== String(fingerId).trim()) {
      return res.status(403).json({ success: false, message: 'Fingerprint slot is not linked to this user.' });
    }
    if (String(user.faceStatus || '').trim().toUpperCase() !== 'ENROLLED' || !faceService.isUserEnrolled(userId)) {
      return res.status(409).json({ success: false, message: 'No enrolled face is available for this user.' });
    }
    if (!userCanAccessRoom({
      role: user.role,
      authorizedRooms: user.authorized_rooms || user.authorizedRooms || '',
    }, roomId)) {
      return res.status(403).json({ success: false, message: 'User is not authorized for this room.' });
    }

    console.log(`\n============================================================`);
    console.log(`🖐️ [BIOMETRIC-STEP 1] FINGERPRINT SCAN MATCHED`);
    console.log(`   Room ID: ${roomId} | User ID: ${userId} | DSP Slot: ${fingerId}`);

    // Clear failed attempts since fingerprint passed
    clearFailedAttempts(roomId);

    // Store the one-use face step for the controller's 67 second verification window.
    const authId = crypto.randomUUID();
    pendingFaceAuth.set(roomId, {
      authId,
      userId,
      fingerId,
      deviceId: req.device.id,
      timestamp: Date.now(),
      status: 'PENDING_FACE',
    });

    console.log(`⏳ [BIOMETRIC-STEP 1] Pending face window opened (90s TTL) for ${userId} in Room ${roomId}`);

    // Log to ROOM_ACCESS table
    logAccessEvent({
      action: 'ENTRY',
      authMethod: 'FINGERPRINT',
      status: 'PENDING_FACE',
      userId: userId,
      roomId: roomId,
      details: `Fingerprint ID ${fingerId} verified — awaiting facial verification`
    }).catch(err => console.warn('Non-blocking fingerprint audit warning:', err.message));

    res.json({ success: true, authId, message: 'Fingerprint verified — face verification pending' });
  } catch (error) {
    console.error('❌ [BIOMETRIC-STEP 1-ERROR]:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== POLL: PENDING FACE AUTH (Flutter + Python poll this) ====================
router.get('/pending-face-auth/:roomId', (req, res) => {
  const { roomId } = req.params;
  const pending = pendingFaceAuth.get(roomId);

  // Match the controller's 67 second verification window with room for network retries.
  if (pending && Date.now() - pending.timestamp > PENDING_FACE_AUTH_TTL_MS) {
    console.log(`⏰ Face auth timeout for room ${roomId}`);
    pendingFaceAuth.delete(roomId);

    appendRow('ROOM_ACCESS', [
      `LOG-${Date.now()}`,
      pending.userId,
      roomId,
      'FACE_AUTH',
      new Date().toISOString(),
      'TIMEOUT',
      'true',
      'false',
      'Face verification timed out (90s session window)',
    ]).catch(() => {});

    return res.json({ pending: false, timeout: true });
  }

  if (pending && pending.status === 'PENDING_FACE') {
    return res.json({
      pending: true,
      userId: pending.userId,
      fingerId: pending.fingerId,
    });
  }

  res.json({ pending: false });
});

// ==================== CLEAR PENDING ====================
router.post('/clear-pending/:roomId', (req, res) => {
  const { roomId } = req.params;
  const pending = pendingFaceAuth.get(roomId);
  if (req.device?.rooms?.length && !req.device.rooms.includes(String(roomId))) {
    return res.status(403).json({ success: false, message: 'Device is not authorized for this room.' });
  }
  if (pending && pending.deviceId && pending.deviceId !== req.device?.id) {
    return res.status(403).json({ success: false, message: 'Pending access belongs to another device.' });
  }
  if (pending && req.body?.authId && pending.authId !== req.body.authId) {
    return res.status(409).json({ success: false, message: 'Pending access session has changed.' });
  }
  if (pending) pendingFaceAuth.delete(roomId);
  res.json({ success: true, message: 'Pending state cleared' });
});

// ==================== SEND COMMAND (from backend/admin/face-verify result) ====================
router.post('/send-command', async (req, res) => {
  try {
    let { roomId, command, userName, adminId, userId, email, department, role, authorizedRooms } = req.body;

    if (!roomId || !command) {
      return res.status(400).json({ success: false, message: 'roomId and command required' });
    }

    // Resilience: Normalize simple 'enroll' command string to 'ENROLL:userId:userName:role'
    if (typeof command === 'string' && command.toLowerCase() === 'enroll' && userId) {
      command = `ENROLL:${userId}:${userName || 'User'}:${role || 'user'}`;
    }

    console.log(`\n📡 COMMAND QUEUED: ${command} → Room ${roomId}`);

    // If command is an ENROLL command, ensure user exists in USERS sheet
    if (typeof command === 'string' && command.startsWith('ENROLL:')) {
      const parts = command.split(':');
      let targetUserId = parts[1] || userId;
      const targetUserName = parts[2] || userName || 'New User';
      const targetRole = (parts[3] || role || 'user').trim().toLowerCase();

      try {
        const users = await getSheetData('USERS');
        let userIndex = users.findIndex(u => (u.userid || u.userId) === targetUserId || (email && u.email && u.email.toLowerCase() === email.toLowerCase()));

        if (userIndex === -1) {
          return res.status(404).json({ success: false, message: 'Register the user in the app before starting hardware enrollment.' });
        } else {
          targetUserId = users[userIndex].userid || users[userIndex].userId;
          command = `ENROLL:${targetUserId}:${targetUserName}:${users[userIndex].role || 'user'}`;
          // Update existing user details if role/email/department/authorizedRooms changed
          // getSheetData omits blank rows, so its array index is not the row
          // number in Google Sheets. Resolve the physical row from a fresh
          // read before writing, otherwise an enrollment can overwrite a
          // different user's record when the sheet contains gaps.
          let rowIndex = await findRowIndex('USERS', 'userid', targetUserId, { fresh: true });
          if (rowIndex === -1 && email) {
            rowIndex = await findRowIndex('USERS', 'email', email, { fresh: true });
          }
          if (rowIndex === -1) {
            throw new Error(`Could not locate the existing USERS row for ${targetUserId}`);
          }
          const freshUsers = await getSheetData('USERS');
          const existingUser = freshUsers.find(u =>
            String(u.userid || u.userId || '').trim() === String(targetUserId).trim() ||
            (email && String(u.email || '').trim().toLowerCase() === email.toLowerCase())
          );
          if (!existingUser) {
            throw new Error(`Existing USERS row disappeared during enrollment for ${targetUserId}`);
          }
          const updateResult = await updateRow('USERS', rowIndex, [
            existingUser.userid || existingUser.userId || targetUserId,
            targetUserName,
            existingUser.email || '',
            existingUser.uin,
            existingUser.role || 'user',
            department || existingUser.department || '',
            authorizedRooms || existingUser.authorized_rooms || roomId,
            existingUser.fingerprintid || existingUser.fingerprintId || '',
            existingUser.facedescriptor || existingUser.faceDescriptor || '',
            existingUser.facestatus || existingUser.faceStatus || 'NOT_ENROLLED'
          ]);
          if (!updateResult?.success) {
            return res.status(503).json({ success: false, message: 'Could not update the user record before hardware enrollment.' });
          }
          console.log(`🔄 Updated user details for ${targetUserName} (${targetUserId}) in USERS sheet [Role: ${targetRole || existingUser.role}]`);
        }
      } catch (dbErr) {
        console.error('❌ Error syncing user to USERS sheet during enroll:', dbErr.message);
        return res.status(500).json({ success: false, message: 'Could not prepare the user record for hardware enrollment.' });
      }
    }

    pendingCommands.set(roomId, {
      command,
      userName: userName || 'System',
      adminId: adminId || userId || 'SYSTEM',
      timestamp: new Date().toISOString(),
    });

    // Update pending face auth status
    const pending = pendingFaceAuth.get(roomId);
    if (pending) {
      pending.status = command === 'face_unlock' ? 'COMPLETED' : 'DENIED';
    }

    // Log command
    try {
      await logAccessEvent({
        action: 'COMMAND',
        authMethod: 'SYSTEM',
        status: command === 'face_unlock' ? 'SUCCESS' : 'DENIED',
        userId: adminId || userId || 'SYSTEM',
        roomId: roomId,
        details: `Command: ${command} by ${userName || 'system'}`
      });
    } catch (logErr) {
      console.warn('⚠️ Log failed:', logErr.message);
    }

    res.json({ success: true, message: `Command '${command}' queued for ${roomId}` });
  } catch (error) {
    console.error('❌ send-command error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== DOOR CLOSED EVENT ====================
router.post('/door-closed', async (req, res) => {
  try {
    const { roomId, timestamp } = req.body;

    console.log(`🚪 Door closed in room: ${roomId} at ${timestamp}`);
    
    await logAccessEvent({
      action: 'DOOR_CLOSED',
      authMethod: 'SYSTEM',
      status: 'LOGGED',
      userId: 'SYSTEM',
      roomId: roomId || 'UNKNOWN',
      details: 'Physical door magnetic switch closed'
    });

    res.json({ success: true, message: 'Door close logged' });
  } catch (error) {
    console.error('❌ POST /door-closed error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== GET COMMANDS (ESP32 polls this) ====================
// ESP32 DevKit polls every 3 seconds — in-memory (NO Sheets reads = no quota burn)
//
// Delivery is ACK-based. The command is NOT removed on first read: it stays
// queued until the device explicitly acknowledges it, or until it expires.
// Previously it was deleted on the first poll, so a dropped response meant the
// unlock was lost permanently and the user had to retry.
router.get('/get-commands/:roomId', (req, res) => {
  const { roomId } = req.params;
  const now = Date.now();
  const COMMAND_TTL_MS = parseInt(process.env.COMMAND_TTL_MS || '120000', 10);
  const command = pendingCommands.get(roomId);

  if (command) {
    if (now - new Date(command.timestamp).getTime() > COMMAND_TTL_MS) {
      pendingCommands.delete(roomId);
      console.log(`⌛ [COMMAND] Expired unacknowledged command for ${roomId}: ${command.command}`);
      return res.json({ success: true, hasCommand: false, expired: true });
    }
    if (!command.commandId) command.commandId = `CMD-${now}-${Math.random().toString(36).slice(2, 8)}`;

    console.log(`📤 Delivering command to ESP32: ${command.command} → ${roomId} (awaiting ack)`);
    return res.json({
      success: true,
      hasCommand: true,
      commandId: command.commandId,
      command: command.command,
      userName: command.userName,
      adminId: command.adminId,
    });
  }

  res.json({ success: true, hasCommand: false });
});

// Device confirms it executed a command — only then is it removed from the queue.
router.post('/command-ack', (req, res) => {
  const { roomId, commandId, ok = true, detail } = req.body || {};
  if (!roomId) return res.status(400).json({ success: false, message: 'roomId required' });

  const command = pendingCommands.get(roomId);
  if (!command) {
    return res.json({ success: true, message: 'Nothing to acknowledge (already processed or expired)' });
  }
  if (commandId && command.commandId && commandId !== command.commandId) {
    console.warn(`⚠️ [COMMAND-ACK] Stale ack for ${roomId} (${commandId} != ${command.commandId}) — ignoring`);
    return res.status(409).json({ success: false, message: 'Stale command id' });
  }

  pendingCommands.delete(roomId);
  console.log(`✅ [COMMAND-ACK] ${command.command} → ${roomId} acknowledged (ok=${ok})`);

  logAccessEvent({
    action: 'COMMAND_ACK',
    authMethod: 'SYSTEM',
    status: ok ? 'SUCCESS' : 'FAILED',
    userId: command.adminId || 'SYSTEM',
    roomId,
    details: `${command.command} ${ok ? 'executed' : 'failed'}${detail ? ': ' + detail : ''}`,
  }).catch(() => {});

  res.json({ success: true, message: 'Acknowledged' });
});

// ==================== GET NEXT AVAILABLE USER FOR HARDWARE ENROLLMENT ====================
// ESP32 calls this when an admin initiates enrollment on the hardware terminal
router.get('/next-available-user', async (req, res) => {
  try {
    const users = await getSheetData('USERS');
    const requestedRole = (req.query.role || req.body?.role || 'user').trim().toLowerCase();
    const isAdmin = requestedRole === 'admin';

    // 1. Check for any user needing fingerprint enrollment (empty fingerprint or status PENDING)
    const pendingUser = users.find(u => {
      const status = (u.facestatus || u.faceStatus || '').toUpperCase();
      const fp = (u.fingerprintid || u.fingerprintId || '').toString().trim();
      const userRole = (u.role || 'user').toLowerCase();
      const roleMatches = !req.query.role || userRole === requestedRole;
      return roleMatches && (fp === '' || status === 'PENDING');
    });

    if (pendingUser) {
      const userId = pendingUser.userid || pendingUser.userId;
      const userName = pendingUser.username || pendingUser.name || (isAdmin ? 'Pending Admin' : 'Pending User');
      const role = pendingUser.role || requestedRole;
      console.log(`📋 Found pending user in Sheets: ${userName} (${userId}) [Role: ${role}]`);
      return res.json({
        found: true,
        isNew: false,
        userId,
        userName,
        role,
        message: 'Pending user found in Sheets'
      });
    }

    res.json({ found: false, message: 'Register with Google before hardware enrollment.' });
  } catch (error) {
    console.error('❌ next-available-user error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== GET USER BY FINGERPRINT ID (UNIVERSAL) ====================
// ESP32 calls this after fingerSearch() to get the matching userId
// A user may have several slots bound in one cell (e.g. "22,33") — all must resolve.
function fingerprintSlotsMatch(cellValue, targetFp) {
  return String(cellValue || '')
    .split(/[,;\s]+/)
    .map(v => parseInt(v, 10))
    .some(v => !isNaN(v) && v === targetFp);
}

router.get('/user-by-finger/:fingerId', async (req, res) => {
  try {
    const { fingerId } = req.params;
    const targetFp = parseInt(fingerId, 10);
    if (isNaN(targetFp)) {
      return res.status(400).json({ found: false, message: 'Invalid fingerprint ID' });
    }

    // GUARD: two different accounts claiming the same physical fingerprint slot
    // is the historical "Welcome <wrong name>" bug. Prefer the most recently
    // updated row and log loudly when a conflict exists.
    const users = await getSheetData('USERS');
    const matches = (users || []).filter(u => fingerprintSlotsMatch(u.fingerprintid ?? u.fingerprintId, targetFp));
    let user = null;

    if (matches.length > 1) {
      console.warn(`⚠️ [FP-CONFLICT] Slot ${targetFp} is claimed by ${matches.length} users: ${matches.map(m => `${m.userid}:${m.username}`).join(', ')}`);
      return res.status(409).json({ found: false, message: 'Fingerprint slot conflict. Ask an admin to re-enroll.' });
    } else if (matches.length === 1) {
      user = matches[0];
    }

    // 2. Fallback: in-memory faceService database (freshly enrolled users whose
    //    Sheets row is still being flushed).
    if (!user) {
      const memoryUser = faceService.getUserByFingerprintId(targetFp);
      if (memoryUser) {
        user = memoryUser;
      }
    }

    if (!user) {
      console.log(`❌ No user found for fingerprint ID: ${fingerId}`);
      return res.json({ found: false, message: `No user registered with fingerprint ID ${fingerId}` });
    }

    const userId = user.userid || user.userId;
    const userName = user.username || user.name || 'User';
    const role = user.role || 'user';
    const faceStatus = (user.facestatus || user.faceStatus || '').toUpperCase();
    const faceDesc = (user.facedescriptor || user.faceDescriptor || '').trim();
    const isFaceEnrolled = (faceStatus === 'ENROLLED' && faceDesc.length > 20) || faceService.isUserEnrolled(userId);

    console.log(`✅ Universal Fingerprint ${fingerId} → User: ${userName} (${userId}) [Role: ${role}] [FaceEnrolled: ${isFaceEnrolled}]`);
    res.json({
      found: true,
      userId,
      userName,
      role,
      faceEnrolled: isFaceEnrolled
    });
  } catch (error) {
    console.error('❌ user-by-finger error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== ENROLLMENT COMPLETE (ESP32 calls after fingerprint stored) ====================
router.post('/enrollment-complete', async (req, res) => {
  try {
    const { fingerId, userId, userName, roomId, role } = req.body;

    console.log(`\n📝 ENROLLMENT COMPLETE (FINGERPRINT)`);
    console.log(`   Finger ID: ${fingerId} | User: ${userName} (${userId}) | Role: ${role || 'N/A'}`);

    // Update USERS sheet fingerprintId column — PRESERVE face data.
    // Reads must be FRESH: a biometric write must never target a stale
    // physical row number (that wrote one user's data onto another's row).
    let rowIndex = await findRowIndex('USERS', 'userid', userId, { fresh: true });
    if (rowIndex === -1) rowIndex = await findRowIndex('USERS', 'userId', userId, { fresh: true });

    // findRowIndex(fresh) refreshes the sheet cache; read the corresponding
    // record only after that so the fields preserved below are from the same
    // snapshot as the physical row number.
    const users = await getSheetData('USERS');

    const normId = String(userId).toLowerCase();
    const user = (users || []).find(u => String(u.userid || u.userId || '').toLowerCase() === normId) || {};

    // Track in-memory for polling — accurately preserve face status from memory or database
    const existingStatus = enrollmentStatus.get(userId);
    const isFaceEnrolled = existingStatus?.faceEnrolled ||
                           faceService.isUserEnrolled(userId) ||
                           ((user.facestatus || user.faceStatus) === 'ENROLLED' && (user.facedescriptor || user.faceDescriptor)?.length > 50);

    enrollmentStatus.set(userId, {
      completed: true,
      fingerprintId: fingerId,
      enrolledAt: new Date().toISOString(),
      userName,
      role: user.role || 'user',
      faceEnrolled: isFaceEnrolled,
      faceEnrollmentFailed: false,
      faceEnrolledAt: isFaceEnrolled ? (existingStatus?.faceEnrolledAt || new Date().toISOString()) : null,
    });

    let faceDescriptorStr = '';
    let faceStatus = 'NOT_ENROLLED';

    const memoryFace = faceService.getDescriptorForUser(userId);
    if (memoryFace && memoryFace.descriptor) {
      faceDescriptorStr = JSON.stringify(memoryFace.descriptor);
      faceStatus = memoryFace.status || 'ENROLLED';
      console.log(`   🧠 Preserved face descriptor from memory (${faceDescriptorStr.length} chars)`);
    } else {
      faceDescriptorStr = user.facedescriptor || user.faceDescriptor || '';
      faceStatus = user.facestatus || user.faceStatus || 'NOT_ENROLLED';
      if (faceDescriptorStr) {
        console.log(`   📊 Preserved face descriptor from Sheets (${faceDescriptorStr.length} chars)`);
      }
    }

    if (rowIndex !== -1) {
      await updateRow('USERS', rowIndex, [
        user.userid || user.userId || userId,
        userName || user.username || user.name || 'User',
        user.email || '',
        user.uin,
        user.role || 'user',
        user.department || 'Laboratory',
        user.authorized_rooms || 'ROOM-001',
        fingerId.toString(),       // fingerprintId — this is the new data
        faceDescriptorStr,          // PRESERVED face descriptor (not empty!)
        faceStatus,                 // PRESERVED face status (not reset!)
      ]);
      console.log(`✅ Updated fingerprintId to ${fingerId} for user ${userId} [Role: ${role || user.role}] [Face: ${faceStatus}]`);

      // Instantly refresh the in-memory fingerprint → user map so the TFT
      // welcome shows the RIGHT name on the very first scan after enrollment.
      await faceService.loadFacesFromSheet().catch(() => {});
    }

    // Send notification to user
    await createNotification(
      userId,
      '🖐️ Fingerprint Enrolled',
      isFaceEnrolled
        ? `Your fingerprint (ID: ${fingerId}) is linked and face verification is enrolled. You can access authorized rooms.`
        : `Your fingerprint (ID: ${fingerId}) is linked. Complete face enrollment at the ESP32 terminal before door access.`,
      'success'
    );

    res.json({ success: true, message: 'Enrollment recorded' });
  } catch (error) {
    console.error('❌ enrollment-complete error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== ENROLLMENT FAILED (ESP32 calls after failed enroll) ====================
router.post('/enrollment-failed', async (req, res) => {
  try {
    const { userId, userName, error, details } = req.body;

    console.log(`\n❌ ENROLLMENT FAILED`);
    console.log(`   User: ${userName} (${userId}) | Error: ${error} | Details: ${details}`);

    enrollmentStatus.set(userId, {
      completed: false,
      failed: true,
      error: error || 'Enrollment failed',
      details: details || '',
      timestamp: new Date().toISOString(),
    });

    res.json({ success: true, message: 'Failure recorded' });
  } catch (err) {
    console.error('❌ enrollment-failed error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/face-enrollment-failed', (req, res) => {
  const { userId, fingerId, message } = req.body || {};
  if (!userId || fingerId === undefined) {
    return res.status(400).json({ success: false, message: 'userId and fingerId required' });
  }
  const current = enrollmentStatus.get(userId) || {};
  enrollmentStatus.set(userId, {
    ...current,
    completed: true,
    fingerprintId: fingerId,
    faceEnrolled: faceService.isUserEnrolled(userId),
    faceEnrollmentFailed: true,
    faceEnrollmentError: message || 'Face enrollment did not complete',
    faceEnrollmentFailedAt: new Date().toISOString(),
  });
  res.json({ success: true });
});

router.post('/face-enrollment-started', (req, res) => {
  const { userId, fingerId } = req.body || {};
  if (!userId || fingerId === undefined) {
    return res.status(400).json({ success: false, message: 'userId and fingerId required' });
  }
  const current = enrollmentStatus.get(userId) || {};
  enrollmentStatus.set(userId, {
    ...current,
    completed: true,
    fingerprintId: fingerId,
    faceEnrolled: faceService.isUserEnrolled(userId),
    faceEnrollmentFailed: false,
    faceEnrollmentError: '',
  });
  res.json({ success: true });
});

// ==================== HEARTBEAT (ESP32 posts every 30s) ====================
// Keep track of how many times a device has posted to limit Sheets quota usage
router.post('/heartbeat', async (req, res) => {
  const { roomId, deviceId, rssi, freeHeap, uptime } = req.body;
  if (deviceId) {
    deviceStatus.set(deviceId, {
      roomId, rssi, freeHeap, uptime,
      lastSeen: new Date().toISOString(),
    });
    console.log(`💓 [HARDWARE-HEARTBEAT] ESP32 '${deviceId}' active in ${roomId} | RSSI: ${rssi} dBm | FreeHeap: ${freeHeap} B | Uptime: ${uptime}s`);

    // Telemetry Logging (Log every 10th heartbeat = roughly every 5 mins)
    let count = heartbeatCounters.get(deviceId) || 0;
    count++;
    if (count >= 10) {
      count = 0;
      // Fire-and-forget must still have a catch: an unhandled rejection here
      // fires every 5 minutes per device under Sheets quota pressure.
      appendRow('SYSTEM_TELEMETRY', [
        `TEL-${Date.now()}`,
        new Date().toISOString(),
        deviceId,
        roomId,
        rssi,
        freeHeap,
        uptime
      ]).catch(err => console.warn(`⚠️ Telemetry write failed for ${deviceId}: ${err.message}`));
      console.log(`📊 Telemetry logged for ${deviceId}`);
    }
    heartbeatCounters.set(deviceId, count);
  }
  res.json({ success: true });
});

// ==================== STATUS (admin/Flutter polls) ====================
router.get(['/status', '/status/:roomId'], (req, res) => {
  const devices = Object.fromEntries(deviceStatus);
  const cameras = Object.fromEntries(cameraRegistry);
  const commands = Object.fromEntries(pendingCommands);
  const faceAuths = Object.fromEntries(pendingFaceAuth);
  res.json({
    success: true,
    serverTime: new Date().toISOString(),
    devices,
    cameras,
    pendingCommands: commands,
    pendingCommandsCount: pendingCommands.size,
    pendingFaceAuth: faceAuths,
    pendingFaceAuthCount: pendingFaceAuth.size,
    enrollmentStatusCount: enrollmentStatus.size,
    faceRecognition: {
      modelsLoaded: faceService.modelsLoaded,
      enrolledFaces: faceService.getEnrolledCount(),
      enrolledUsers: faceService.getEnrolledUsers(),
    },
    memory: stateSize(),
  });
});

// ==================== ENROLLMENT STATUS POLL ====================
// Now includes face enrollment status alongside fingerprint
router.get('/enrollment-status/:userId', async (req, res) => {
  const { userId } = req.params;
  const status = enrollmentStatus.get(userId);
  const normalizedUserId = String(userId).trim().toLowerCase();
  const users = await getSheetData('USERS');
  const user = users.find(row => String(row.userid || row.userId || '').trim().toLowerCase() === normalizedUserId);
  const sheetFingerprintId = String(user?.fingerprintid || user?.fingerprintId || '').trim();

  // Also check live face enrollment status from faceService
  const faceEnrolled = faceService.isUserEnrolled(userId) ||
    (String(user?.facestatus || user?.faceStatus || '').trim().toUpperCase() === 'ENROLLED' &&
      String(user?.facedescriptor || user?.faceDescriptor || '').trim().length > 20);

  if (status) {
    if (status.failed && !sheetFingerprintId) {
      return res.json({
        success: true,
        enrolled: false,
        failed: true,
        error: status.error,
        details: status.details,
        faceEnrolled: faceEnrolled,
      });
    }
    if (status.completed || sheetFingerprintId) {
      return res.json({
        success: true,
        enrolled: true,
        failed: false,
        fingerprintId: status.fingerprintId || sheetFingerprintId,
        enrolledAt: status.enrolledAt,
        faceEnrolled: faceEnrolled || status.faceEnrolled || false,
        faceEnrollmentFailed: status.faceEnrollmentFailed || false,
        faceEnrollmentError: status.faceEnrollmentError || '',
        faceEnrolledAt: status.faceEnrolledAt || null,
      });
    }
  }
  res.json({
    success: true,
    enrolled: Boolean(sheetFingerprintId),
    failed: false,
    fingerprintId: sheetFingerprintId,
    faceEnrolled,
    faceEnrollmentFailed: false,
  });
});

// ==================== DYNAMIC CAMERA IP REGISTRY ====================
// ESP32-CAM reports its dynamically assigned DHCP IP upon connecting to WiFi
router.post('/register-camera', (req, res) => {
  const { roomId, ip } = req.body;
  let clientIp = ip || req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  if (typeof clientIp === 'string' && clientIp.includes('::ffff:')) {
    clientIp = clientIp.replace('::ffff:', '');
  }
  const targetRoom = roomId || 'ROOM-001';

  cameraRegistry.set(targetRoom, {
    ip: clientIp,
    lastSeen: new Date().toISOString(),
  });

  console.log(`📷 [ESP32-CAM ONLINE] Dynamic Camera IP registered for ${targetRoom}: http://${clientIp} (reported by ESP32-CAM)`);
  res.json({ success: true, message: `Camera dynamic IP registered for ${targetRoom}`, ip: clientIp });
});

// Master ESP32 queries this to dynamically connect to the camera without hardcoding IPs
router.get('/camera-ip/:roomId', (req, res) => {
  const { roomId } = req.params;
  const reg = cameraRegistry.get(roomId || 'ROOM-001');

  if (reg && reg.ip) {
    return res.json({ success: true, ip: reg.ip, lastSeen: reg.lastSeen });
  }

  res.status(404).json({ success: false, message: 'No camera registered for this room yet' });
});
// ==================== DEBUG (dev only, requires explicit opt-in) ====================
// These dump every pending command, auth window and enrolment record. They must
// never be reachable on a deployed instance.
const DEBUG_ENABLED = process.env.ENABLE_DEBUG_ENDPOINTS === 'true';

if (DEBUG_ENABLED) {
  router.get('/debug/pending', (req, res) => {
    for (const [uid, status] of enrollmentStatus.entries()) {
      if (!status.faceEnrolled && faceService.isUserEnrolled(uid)) {
        status.faceEnrolled = true;
        status.faceEnrolledAt = status.faceEnrolledAt || status.enrolledAt;
      }
    }
    res.json({
      pendingCommands: Object.fromEntries(pendingCommands),
      pendingFaceAuth: Object.fromEntries(pendingFaceAuth),
      deviceStatus: Object.fromEntries(deviceStatus),
      enrollmentStatus: Object.fromEntries(enrollmentStatus),
    });
  });

  router.post('/debug/clear-all', (req, res) => {
    pendingCommands.clear();
    pendingFaceAuth.clear();
    console.log('🗑️ All pending states cleared');
    res.json({ success: true, message: 'Cleared' });
  });
}

// ==================== UNIVERSAL REMOTE FINGERPRINT BINDING ====================
router.post('/bind-fingerprint', async (req, res) => {
  try {
    const { fingerId, userId } = req.body;
    const targetFp = parseInt(fingerId, 10);

    if (isNaN(targetFp) || !userId) {
      return res.status(400).json({ success: false, message: 'Valid fingerId and userId are required' });
    }

    console.log(`🔗 [BIND-FINGERPRINT] Remotely binding Slot ${targetFp} to User: ${userId}`);

    let rowIndex = await findRowIndex('USERS', 'userid', userId, { fresh: true });
    if (rowIndex === -1) rowIndex = await findRowIndex('USERS', 'userId', userId, { fresh: true });

    const users = await getSheetData('USERS');
    const normId = String(userId).toLowerCase();
    const user = (users || []).find(u => String(u.userid || u.userId || '').toLowerCase() === normId);

    if (rowIndex !== -1 && user) {
      await updateRow('USERS', rowIndex, [
        user.userid || user.userId || userId,
        user.username || user.name || 'User',
        user.email || '',
        user.uin,
        user.role || 'user',
        user.department || 'Laboratory',
        user.authorized_rooms || 'ROOM-001',
        String(targetFp),
        user.facedescriptor || user.faceDescriptor || '',
        user.facestatus || user.faceStatus || 'NOT_ENROLLED'
      ]);
    }

    // Trigger universal sync so memory is instantly updated
    await faceService.loadFacesFromSheet().catch(() => {});

    res.json({
      success: true,
      message: `Fingerprint slot ${targetFp} successfully bound to ${userId}`,
      userId,
      fingerId: targetFp
    });
  } catch (err) {
    console.error('❌ bind-fingerprint error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ==================== UNIVERSAL BIOMETRICS SYNC & RESTORE ====================
router.all(['/sync-biometrics', '/restore-arun'], async (req, res) => {
  try {
    const result = await faceService.syncAndHealAllBiometrics();
    res.json({
      success: true,
      message: 'Universal biometric synchronization and healing complete for all users',
      result
    });
  } catch (error) {
    console.error('❌ sync-biometrics error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;
