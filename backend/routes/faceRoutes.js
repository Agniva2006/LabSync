const crypto = require('node:crypto');
const express = require('express');
const router = express.Router();
const multer = require('multer');
const faceService = require('../services/faceService');
const { getSheetData, findRowIndex, updateRow, appendRow, logAccessEvent } = require('../services/sheetsService');
const { verifyToken, verifyAdmin } = require('../middleware/authMiddleware');
const deviceAuth = require('../middleware/deviceAuth');
const { trackFailedAttempt, clearFailedAttempts } = require('../services/securityService');
const { enrollmentStatus, pendingFaceAuth, PENDING_FACE_AUTH_TTL_MS } = require('../services/sharedState');
const gcsPhotoService = require('../services/gcsPhotoService');

// Sign the parsed fields and JPEG digest independently of multipart boundaries.
function authenticateFrame(req, res, next) {
  if (req.file) {
    const { userId, roomId = '', authId = '', faceBox } = req.body;
    const fields = req.path === '/verify'
      ? [userId, roomId, authId, faceBox]
      : [userId, roomId, faceBox];
    if (fields.some(field => typeof field !== 'string' || /[\r\n]/.test(field))) {
      return res.status(400).json({ success: false, message: 'Missing or invalid hardware frame fields.' });
    }
    const digest = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
    req.rawBody = [...fields, digest].join('\n');
  }
  return deviceAuth.verifyDeviceSignature(req, res, next, true);
}

// ==================== AUTHORIZATION HELPERS ====================

/**
 * Accept EITHER a signed hardware device OR a valid user JWT.
 *
 * Face frames are posted by the ESP32, which cannot hold a JWT, so verify and
 * hardware-enrol stay reachable from the device. Previously these routes were
 * reachable by anyone at all.
 */
function deviceOrUser(req, res, next) {
  if (req.device) return next();
  return verifyToken(req, res, next);
}

/** A user may only enrol or delete their own face; admins may do either. */
function selfOrAdmin(getUserId) {
  return (req, res, next) => {
    if (req.user && String(req.user.role).toLowerCase() === 'admin') return next();
    const target = getUserId(req);
    const caller = req.user && (req.user.userId || req.user.userid || req.user.id);
    if (caller && target && String(caller).toLowerCase() === String(target).toLowerCase()) return next();
    return res.status(403).json({
      success: false,
      error: 'forbidden',
      message: 'You may only manage your own biometric enrolment.',
    });
  };
}

// ==================== MULTER CONFIGURATION ====================

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { 
    fileSize: 10 * 1024 * 1024, // 10MB max
    files: 1,
  },
  fileFilter: (req, file, cb) => {
    console.log(`📁 [UPLOAD] Received file: ${file.originalname}, Type: ${file.mimetype}`);
    
    // Accept standard image types
    const allowedMimes = ['image/jpeg', 'image/jpg', 'image/png', 'application/octet-stream'];
    if (allowedMimes.includes(file.mimetype) || file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error(`Only JPEG and PNG images are allowed (received: ${file.mimetype})`), false);
    }
  },
});

// ==================== HELPER FUNCTIONS ====================

const handleMulterError = (err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({
        success: false,
        message: 'File too large. Maximum size is 10MB.',
      });
    }
    return res.status(400).json({
      success: false,
      message: `Upload error: ${err.message}`,
    });
  }
  if (err) {
    return res.status(400).json({
      success: false,
      message: err.message,
    });
  }
  next();
};

// Helper to extract buffer from either multipart (req.file) or json base64 (req.body.faceImage)
function extractImageBuffer(req) {
  if (req.file && req.file.buffer && req.file.buffer.length > 0) {
    return { buffer: req.file.buffer, source: 'MULTIPART_FILE' };
  }

  const base64Candidate = req.body?.faceImage || req.body?.image || req.body?.photo;
  if (base64Candidate && typeof base64Candidate === 'string') {
    const cleanBase64 = base64Candidate.replace(/^data:image\/\w+;base64,/, '').trim();
    const buffer = Buffer.from(cleanBase64, 'base64');
    return { buffer, source: 'BASE64_BODY' };
  }

  return { buffer: null, source: 'NONE' };
}

// ==================== UNIVERSAL REMOTE / APP / WEB FACE ENROLLMENT ====================
router.post('/enroll', verifyToken, upload.single('faceImage'), handleMulterError, authenticateFrame, selfOrAdmin(req => req.body.userId), async (req, res) => {
  try {
    const { userId } = req.body;
    const { buffer: imageBuffer, source } = extractImageBuffer(req);

    console.log(`\n============================================================`);
    console.log(`🌐 [REMOTE-FACE-ENROLL] Enrollment request for User ID: ${userId || 'N/A'}`);
    console.log(`   Source: ${source} | Buffer: ${imageBuffer?.length || 0} bytes`);

    if (!userId) {
      return res.status(400).json({ success: false, message: 'userId is required' });
    }

    if (!imageBuffer || imageBuffer.length === 0) {
      return res.status(400).json({ success: false, message: 'No face image provided (must provide multipart file or base64 faceImage).' });
    }

    await faceService.initialize();
    const result = await faceService.enrollFace(userId, imageBuffer, req.body.faceBox);

    if (result.success) {
      const existingStatus = enrollmentStatus.get(userId);
      if (existingStatus) {
        existingStatus.faceEnrolled = true;
        existingStatus.faceEnrolledAt = new Date().toISOString();
      } else {
        enrollmentStatus.set(userId, {
          completed: true,
          faceEnrolled: true,
          faceEnrolledAt: new Date().toISOString(),
        });
      }

      console.log(`🎉 [REMOTE-FACE-ENROLL] Successfully enrolled face for ${userId}`);
      console.log(`============================================================\n`);

      return res.json({
        success: true,
        message: 'Face enrolled successfully',
        userId,
        confidence: result.confidence,
        box: result.box || null,
      });
    } else {
      console.warn(`❌ [REMOTE-FACE-ENROLL-FAILED] ${result.message}`);
      console.log(`============================================================\n`);
      return res.status(400).json({
        success: false,
        message: result.message || 'Face enrollment failed',
      });
    }
  } catch (error) {
    console.error(`❌ [REMOTE-FACE-ENROLL-ERROR]:`, error);
    res.status(500).json({
      success: false,
      message: 'Server error during remote face enrollment',
      error: error.message,
    });
  }
});

// ==================== HARDWARE FACE ENROLLMENT (ESP32-CAM MULTI-SAMPLE) ====================

router.post('/enroll-hardware', upload.single('faceImage'), handleMulterError, authenticateFrame, async (req, res) => {
  try {
    const { userId } = req.body;
    const { buffer: imageBuffer, source } = extractImageBuffer(req);

    console.log(`\n============================================================`);
    console.log(`🤖 [HARDWARE-FACE-ENROLL] Request from User ID: ${userId || 'N/A'}`);
    console.log(`   Source: ${source} | Buffer: ${imageBuffer?.length || 0} bytes`);

    if (!userId) {
      return res.status(400).json({ success: false, message: 'userId is required' });
    }

    if (!imageBuffer || imageBuffer.length === 0) {
      return res.status(400).json({ success: false, message: 'No image file or base64 faceImage provided.' });
    }

    // Process hardware face sample
    const result = await faceService.enrollFaceFromHardware(userId, imageBuffer, req.body.faceBox);

    // Archive the enrollment photo to Google Cloud Storage (best-effort,
    // never blocks or fails the enrollment) so the exact image that produced
    // the descriptor can be re-analysed later. Filename embeds userId,
    // fingerprintId and a descriptor hash.
    if (imageBuffer.length > 0) {
      gcsPhotoService
        .archiveFaceImage({
          buffer: imageBuffer,
          userId,
          kind: 'enroll',
          descriptor: result.descriptor || null,
          meta: { samplesAccepted: result.samplesAccepted || 0, finalized: !!result.finalized },
        })
        .catch(() => {});
    }

    if (result.finalized) {
      console.log(`🎉 [HARDWARE-FACE-ENROLL] Enrollment successfully FINALIZED for ${userId}`);

      // Update shared state so UI / ESP32 polls detect completion
      const existingStatus = enrollmentStatus.get(userId);
      if (existingStatus) {
        existingStatus.faceEnrolled = true;
        existingStatus.faceEnrolledAt = new Date().toISOString();
        existingStatus.faceSamplesUsed = result.samplesAccepted;
      } else {
        enrollmentStatus.set(userId, {
          completed: true,
          faceEnrolled: true,
          faceEnrolledAt: new Date().toISOString(),
          faceSamplesUsed: result.samplesAccepted,
        });
      }
    } else {
      console.log(`⏳ [HARDWARE-FACE-ENROLL] Progress for ${userId}: ${result.message}`);
    }

    console.log(`============================================================\n`);

    res.json({
      success: result.finalized || false,
      message: result.message || 'Processing sample...',
      box: result.box || null,
      confidence: result.confidence || 0,
      samplesAccepted: result.samplesAccepted || 0,
      samplesNeeded: result.samplesNeeded || 1,
      finalized: result.finalized || false,
      quality: typeof result.quality === 'number' ? result.quality : undefined,
      consistency: typeof result.consistency === 'number' ? result.consistency : undefined,
    });

  } catch (error) {
    console.error(`❌ [HARDWARE-FACE-ENROLL-ERROR]:`, error);
    res.status(500).json({
      success: false,
      message: 'Server error during hardware face enrollment',
      error: error.message,
    });
  }
});

// ==================== FACE VERIFICATION ====================

router.post('/verify', upload.single('faceImage'), handleMulterError, authenticateFrame, async (req, res) => {
  const reqStart = Date.now();
  try {
    const { userId, roomId, authId } = req.body;
    const { buffer: imageBuffer, source } = extractImageBuffer(req);

    console.log(`\n============================================================`);
    console.log(`🔍 [FACE-VERIFY-ROUTE] Received verification request`);
    console.log(`   User ID: ${userId || 'MISSING'} | Room ID: ${roomId || 'N/A'}`);
    console.log(`   Payload Source: ${source} | Payload Size: ${imageBuffer?.length || 0} bytes`);

    if (!userId) {
      return res.status(400).json({ success: false, message: 'userId is required' });
    }
    if (!imageBuffer || imageBuffer.length === 0) {
      return res.status(400).json({ success: false, message: 'No face image provided (must provide multipart file or base64 faceImage).' });
    }

    const pending = roomId && pendingFaceAuth.get(roomId);
    if (!req.device || !authId || !pending || pending.status !== 'PENDING_FACE' || pending.authId !== authId ||
        String(pending.userId).toLowerCase() !== String(userId).toLowerCase() ||
        pending.deviceId !== req.device.id || Date.now() - pending.timestamp > PENDING_FACE_AUTH_TTL_MS) {
      if (pending && Date.now() - pending.timestamp > PENDING_FACE_AUTH_TTL_MS) pendingFaceAuth.delete(roomId);
      return res.status(403).json({ success: false, message: 'Fingerprint session is missing, expired, or does not match this face request.' });
    }
    if (req.device.rooms?.length && !req.device.rooms.includes(String(roomId))) {
      return res.status(403).json({ success: false, message: 'Device is not authorized for this room.' });
    }
    pending.status = 'VERIFYING';

    await faceService.initialize();

    // Call face verification engine
    const result = await faceService.verifyFace(userId, imageBuffer, req.body.faceBox);

    if (result.success && pendingFaceAuth.get(roomId) !== pending) {
      return res.status(409).json({ success: false, message: 'Fingerprint session changed during face verification.' });
    }
    if (!result.success && pendingFaceAuth.get(roomId) === pending) pending.status = 'PENDING_FACE';

    // Archive the verification photo to GCS (best-effort, fire-and-forget) so
    // access events are re-checkable later against the stored descriptor.
    if (imageBuffer.length > 0) {
      gcsPhotoService
        .archiveFaceImage({
          buffer: imageBuffer,
          userId,
          kind: 'verify',
          matched: result.success === true ? true : (result.success === false ? false : null),
          descriptor: result.descriptor || null,
          meta: { roomId: roomId || '', distance: result.distance ?? '', similarityPercent: result.similarityPercent ?? '' },
        })
        .catch(() => {});
    }

    // [INTRUSION DETECTION SYSTEM TRACKING]
    if (!result.success && roomId) {
      await trackFailedAttempt(roomId, 'FACE');
    } else if (result.success && roomId) {
      clearFailedAttempts(roomId);
    }

    // Audit log to ROOM_ACCESS table asynchronously (non-blocking for sub-second door response)
    logAccessEvent({
      action: 'ENTRY',
      authMethod: 'FACE',
      status: result.success ? 'GRANTED' : 'DENIED',
      userId: userId,
      roomId: roomId || 'ROOM-001',
      details: `Distance: ${result.distance?.toFixed(4) || 'N/A'} | Similarity: ${result.similarityPercent || 0}% | Time: ${Date.now() - reqStart}ms`
    }).catch(err => console.warn('Non-blocking access log warning:', err.message));

    if (!result.success) {
      console.log(`❌ [FACE-VERIFY-ROUTE] Verification FAILED for ${userId}: ${result.message} (${Date.now() - reqStart}ms)\n`);
      return res.status(401).json(result);
    }

    console.log(`✅ [FACE-VERIFY-ROUTE] Verification SUCCEEDED for ${userId} in ${Date.now() - reqStart}ms\n`);

    // Look up user name directly from in-memory cache without blocking on Google Sheets API
    let userName = userId;
    const cachedEntry = faceService.faceDatabase.get(userId) || faceService.faceDatabase.get(String(userId).toLowerCase());
    if (cachedEntry?.userName) {
      userName = cachedEntry.userName;
    }

    // The controller opens the relay after this successful response.
    pendingFaceAuth.delete(roomId);

    res.json({
      success: true,
      message: result.message || 'Face verified successfully',
      confidence: result.confidence,
      similarityPercent: result.similarityPercent,
      distance: result.distance,
      userId,
      userName,
      box: result.box || null, // {x, y, w, h} for TFT bounding box overlay
      timeMs: Date.now() - reqStart,
    });

  } catch (error) {
    const pending = req.body?.roomId && pendingFaceAuth.get(req.body.roomId);
    if (pending && pending.authId === req.body?.authId && pending.status === 'VERIFYING') {
      pending.status = 'PENDING_FACE';
    }
    console.error(`❌ [FACE-VERIFY-ROUTE-ERROR]:`, error.message);
    res.status(500).json({ success: false, message: 'Failed to verify face: ' + error.message });
  }
});

// ==================== FACE STATUS ====================

router.get('/status/:userId', deviceAuth.requireDeviceAuth, verifyToken, selfOrAdmin(req => req.params.userId), async (req, res) => {
  try {
    const { userId } = req.params;
    if (!userId) {
      return res.status(400).json({ success: false, message: 'userId is required' });
    }

    const isEnrolled = faceService.isUserEnrolled(userId);
    console.log(`🔍 [FACE-STATUS] Check for ${userId} → ${isEnrolled ? 'ENROLLED' : 'NOT ENROLLED'}`);

    res.json({
      success: true,
      enrolled: isEnrolled,
      userId: userId,
    });
  } catch (error) {
    console.error('❌ [FACE-STATUS-ERROR]:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== DELETE FACE ====================

router.delete('/:userId', verifyToken, selfOrAdmin(req => req.params.userId), async (req, res) => {
  try {
    const { userId } = req.params;
    if (!userId) {
      return res.status(400).json({ success: false, message: 'userId is required' });
    }

    console.log(`🗑️ [FACE-DELETE-ROUTE] Deleting face for user: ${userId}`);
    const result = await faceService.deleteFace(userId);
    res.json(result);
  } catch (error) {
    console.error('❌ [FACE-DELETE-ROUTE-ERROR]:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== FACE STATS ====================

router.get('/stats', verifyAdmin, async (req, res) => {
  try {
    const enrolledCount = faceService.getEnrolledCount();
    const modelsLoaded = faceService.modelsLoaded;

    console.log(`📊 [FACE-STATS] Models loaded: ${modelsLoaded} | Enrolled count: ${enrolledCount}`);

    res.json({
      success: true,
      enrolledFaces: enrolledCount,
      modelsLoaded: modelsLoaded,
    });
  } catch (error) {
    console.error('❌ [FACE-STATS-ERROR]:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== LIST ENROLLED USERS ====================

router.get('/enrolled-users', verifyAdmin, async (req, res) => {
  try {
    const enrolledUsers = faceService.getEnrolledUsers();
    console.log(`📋 [FACE-ENROLLED-USERS] Total: ${enrolledUsers.length}`);

    res.json({
      success: true,
      count: enrolledUsers.length,
      users: enrolledUsers,
    });
  } catch (error) {
    console.error('❌ [FACE-ENROLLED-USERS-ERROR]:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;
