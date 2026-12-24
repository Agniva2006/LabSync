const express = require('express');
const router = express.Router();
const { makeUin } = require('../services/userSchema');
const { getSheetData, appendRow, appendRows, findRowIndex, updateRow, updatePartialRow, deleteRow, allocateUserId } = require('../services/sheetsService');
const { createNotification } = require('../services/notificationService');
const { validateRequest, schemas } = require('../middleware/validationMiddleware');
const faceService = require('../services/faceService');

// ==================== GET /api/admin/stats ====================
router.get('/stats', async (req, res) => {
  try {
    const [objects, users, borrows, requests] = await Promise.all([
      getSheetData('OBJECTS'),
      getSheetData('USERS'),
      getSheetData('ACTIVE_BORROWS'),
      getSheetData('EQUIPMENT_REQUESTS'),
    ]);

    const pendingRequests = requests.filter(r => (r.status || '').toLowerCase() === 'pending').length;
    const enrolledFaces = users.filter(u => (u.facestatus || u.faceStatus || '') === 'ENROLLED').length;
    const enrolledFingerprints = users.filter(u => (u.fingerprintid || u.fingerprintId || '') !== '').length;

    res.json({
      success: true,
      data: {
        totalEquipment: objects.length,
        availableEquipment: objects.filter(o => (o.status || '').toLowerCase() === 'available').length,
        borrowedEquipment: objects.filter(o => (o.status || '').toLowerCase() === 'borrowed').length,
        totalUsers: users.filter(u => (u.role || '') !== 'admin').length,
        totalAdmins: users.filter(u => (u.role || '') === 'admin').length,
        activeBorrows: borrows.filter(b => (b.status || '').toLowerCase() === 'active').length,
        pendingRequests,
        enrolledFaces,
        enrolledFingerprints,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== GET /api/admin/equipment ====================
router.get('/equipment', async (req, res) => {
  try {
    const data = await getSheetData('OBJECTS');
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== GET /api/admin/users ====================
router.get('/users', async (req, res) => {
  try {
    const users = await getSheetData('USERS');

    const safeUsers = users.map(u => ({
      userId: u.userid || u.userId,
      uin: u.uin,
      name: u.username || u.name,
      email: u.email,
      role: u.role,
      department: u.department,
      authorizedRooms: u.authorized_rooms || '',
      fingerprintId: u.fingerprintid || u.fingerprintId || '',
      faceStatus: u.facestatus || u.faceStatus || 'NOT_ENROLLED',
    }));
    res.json({ success: true, data: safeUsers });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== GET /api/admin/logs ====================
router.get('/logs', async (req, res) => {
  try {
    const logs = await getSheetData('ROOM_ACCESS');
    logs.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    res.json({ success: true, data: logs });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== PUT /api/admin/users/:userId/authorize-room ====================
router.put('/users/:userId/authorize-room', validateRequest(schemas.authorizeRoom), async (req, res) => {
  try {
    const { userId } = req.params;
    const { roomId, action } = req.body;

    const users = await getSheetData('USERS');
    const user = users.find(u => (u.userid || u.userId) === userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    let rooms = (user.authorized_rooms || '').split(',').map(r => r.trim()).filter(Boolean);

    if (action === 'add' && !rooms.includes(roomId)) {
      rooms.push(roomId);
    } else if (action === 'remove') {
      rooms = rooms.filter(r => r !== roomId);
    }

    let rowIndex = await findRowIndex('USERS', 'userid', userId);
    if (rowIndex === -1) rowIndex = await findRowIndex('USERS', 'userId', userId);

    if (rowIndex !== -1) {
      await updateRow('USERS', rowIndex, [
        user.userid || user.userId,
        user.username || user.name,
        user.email,
        user.uin,
        user.role,
        user.department,
        rooms.join(','),
        user.fingerprintid || user.fingerprintId || '',
        user.facedescriptor || user.faceDescriptor || '',
        user.facestatus || user.faceStatus || 'NOT_ENROLLED',
      ]);
    }

    await createNotification(
      userId,
      action === 'add' ? '🔓 Room Access Granted' : '🔒 Room Access Revoked',
      `Your access to room ${roomId} has been ${action === 'add' ? 'granted' : 'revoked'} by admin.`,
      action === 'add' ? 'success' : 'warning'
    );

    res.json({ success: true, message: `Room access ${action}ed`, authorizedRooms: rooms.join(',') });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== PUT /api/admin/users/:userId/role ====================
router.put('/users/:userId/role', validateRequest(schemas.roleUpdate), async (req, res) => {
  try {
    const { userId } = req.params;
    const { role } = req.body;

    if (userId === req.user.userId) return res.status(403).json({ success: false, message: 'Cannot change your own role.' });
    const users = await getSheetData('USERS', { fresh: true, required: true });
    const user = users.find(u => (u.userid || u.userId) === userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    const result = await updatePartialRow('USERS', user._rowNumber, { role });
    if (!result.success) return res.status(503).json({ success: false, message: 'Role update failed' });

    res.json({ success: true, message: `User role updated to ${role}` });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== POST /api/admin/users/bulk-import ====================
router.post('/users/bulk-import', async (req, res) => {
  try {
    const { users } = req.body;
    if (!Array.isArray(users) || users.length === 0) {
      return res.status(400).json({ success: false, message: 'Invalid data: users array required' });
    }

    const existing = await getSheetData('USERS', { fresh: true, required: true });
    const emails = new Set(existing.map(u => u.email?.toLowerCase()));
    const rowsToInsert = [];
    for (const user of users) {
      const email = String(user.email || '').trim().toLowerCase();
      if (!user.name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || emails.has(email)) {
        return res.status(400).json({ success: false, message: 'Missing name, invalid email or duplicate account.' });
      }
      emails.add(email);
      const userId = await allocateUserId();

      rowsToInsert.push([
        userId,
        user.name,
        email,
        makeUin(userId),
        user.role === 'admin' ? 'admin' : 'user',
        user.department || '',
        user.authorized_rooms || '',
        '',   // fingerprintId
        '',   // faceDescriptor
        'NOT_ENROLLED',
      ]);
    }

    if (rowsToInsert.length === 0) {
      return res.status(400).json({ success: false, message: 'No valid user rows to import' });
    }

    // Append sequentially so each Sheets write can report its own success.
    const result = await appendRows('USERS', rowsToInsert);
    if (!result.success) {
      return res.status(503).json({ success: false, message: 'Some users could not be saved to Google Sheets.', importedCount: result.count, failedCount: result.failedCount });
    }

    res.json({
      success: true,
      message: `Imported ${result.count} users successfully`,
      importedCount: result.count,
    });
  } catch (error) {
    console.error('❌ Bulk import error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== GET /api/admin/users/export ====================
router.get('/users/export', async (req, res) => {
  try {
    const users = await getSheetData('USERS');
    let csv = 'userId,UIN,name,email,role,department,authorized_rooms,fingerprintId,faceStatus\n';
    users.forEach(u => {
      csv += `${u.userid || u.userId},${u.uin},"${u.username || u.name}",${u.email},${u.role},${u.department},"${u.authorized_rooms || ''}",${u.fingerprintid || u.fingerprintId || ''},${u.facestatus || u.faceStatus || 'NOT_ENROLLED'}\n`;
    });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename=users.csv');
    res.send(csv);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== POST /api/admin/users/delete ====================
router.post('/users/delete', async (req, res) => {
  try {
    const { userIds } = req.body;
    if (!Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({ success: false, message: 'userIds array is required' });
    }

    let deletedCount = 0;
    const { enrollmentStatus, faceEnrollmentSessions, pendingCommands } = require('../services/sharedState');
    for (const userId of userIds) {
      let rowIndex = await findRowIndex('USERS', 'userid', userId);
      if (rowIndex === -1) rowIndex = await findRowIndex('USERS', 'userId', userId);

      // Capture the fingerprint slot BEFORE deleting the row, so we can tell
      // the hardware to free the DSP slot too (otherwise the finger keeps
      // matching after the account is gone).
      const users = await getSheetData('USERS');
      const normId = String(userId).trim().toLowerCase();
      const user = (users || []).find(u => String(u.userid || u.userId || '').trim().toLowerCase() === normId);
      const fpId = user ? (user.fingerprintid || user.fingerprintId || '').toString().trim() : '';

      if (rowIndex !== -1) {
        await deleteRow('USERS', rowIndex);
        deletedCount++;
        console.log(`🗑️ Deleted user: ${userId} (row ${rowIndex})`);
      } else {
        console.warn(`⚠️ User not found in Sheets for deletion: ${userId}`);
      }

      // Clean up from in-memory face database (Google Sheets row deleted above)
      try {
        await faceService.deleteFace(userId);
      } catch (e) {}

      // Invalidate every enrollment-status cache entry for this user —
      // otherwise /enrollment-status keeps reporting them as enrolled.
      try {
        enrollmentStatus.delete(userId);
        enrollmentStatus.delete(normId);
        faceEnrollmentSessions.delete(userId);
      } catch (e) {}

      // Ask the ESP32 to delete the fingerprint template from sensor flash.
      // The device frees slot fpId and ACKs; harmless if already free.
      if (fpId) {
        try {
          for (const room of String(user?.authorized_rooms || 'ROOM-001').split(',')) {
            const roomId = room.trim();
            if (!roomId) continue;
            pendingCommands.set(roomId, {
              command: `DELETE_FP:${fpId}`,
              userName: 'System',
              adminId: 'SYSTEM',
              timestamp: new Date().toISOString(),
            });
            console.log(`🗑️ [FP-DELETE] Queued DELETE_FP:${fpId} for sensor in ${roomId}`);
          }
        } catch (e) {
          console.warn('⚠️ Could not queue fingerprint deletion:', e.message);
        }
      }
    }

    // Force the face service to reload from Sheets so deleted users can never
    // be resolved from a stale in-memory template again.
    try { await faceService.loadFacesFromSheet(); } catch (e) {}

    res.json({ success: true, message: `Deleted ${deletedCount} of ${userIds.length} users` });
  } catch (error) {
    console.error('❌ Delete users error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== POST/GET /api/admin/sync-biometrics (UNIVERSAL) ====================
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
