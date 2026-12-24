require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
const rateLimit = require('express-rate-limit');

// ==================== IMPORT ROUTES ====================
const authRoutes = require('./routes/authRoutes');
const inventoryRoutes = require('./routes/inventoryRoutes');
const qrRoutes = require('./routes/qrRoutes');
const adminRoutes = require('./routes/adminRoutes');
const roomAccessRoutes = require('./routes/roomAccessRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const doorControlRoutes = require('./routes/doorControlRoutes');
const requestRoutes = require('./routes/requestRoutes');
const faceRoutes = require('./routes/faceRoutes');
const dualAuthRoutes = require('./routes/dualAuthRoutes');
const esp32Routes = require('./routes/esp32Routes');
const dashboardRoutes = require('./routes/dashboardRoutes');

// ==================== IMPORT MIDDLEWARE ====================
const { verifyToken, verifyAdmin } = require('./middleware/authMiddleware');
const deviceAuth = require('./middleware/deviceAuth');

// ==================== IMPORT SERVICES ====================
const faceService = require('./services/faceService');
const { getStorageMode, getAccountSchema } = require('./services/sheetsService');

// ==================== INITIALIZE EXPRESS ====================
const app = express();
const PORT = process.env.PORT || 5000;

// ==================== PRODUCTION SECURITY ====================
// Trust proxy if running behind Nginx/Railway/Heroku
app.set('trust proxy', 1);

// Global Rate Limiter: Max 500 requests per 15 minutes per IP
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, 
  max: 500, 
  message: {
    success: false,
    message: 'Too many requests from this IP, please try again after 15 minutes'
  },
  standardHeaders: true,
  legacyHeaders: false,
  // Hardware face samples use a dedicated device-keyed limiter below. Keep
  // the IP-wide API limit for every other endpoint.
  skip: (req) => Boolean(req.device) &&
    (req.path === '/api/face/enroll-hardware' || req.path === '/api/face/verify'),
});

const hardwareFaceEnrollLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  keyGenerator: (req) => `device:${req.device.id}`,
  message: {
    success: false,
    error: 'face_enrollment_rate_limited',
    message: 'Too many face enrollment samples from this device. Wait before trying again.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Auth-specific stricter rate limiter for Brute Force protection
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, 
  max: 25, // Limit each IP to 25 login/register requests per window
  message: {
    success: false,
    message: 'Too many login attempts. Please try again later.'
  }
});

// ==================== MIDDLEWARE ====================

// CORS Configuration - Allow all origins for testing
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
  credentials: false
}));

// Handle preflight requests
app.options('*', cors());

// Body Parsers.
// The device HMAC covers a hash of the request body, so the raw bytes are
// captured through body-parser's `verify` hook. Multipart requests are left
// alone — those routes authenticate via requireDeviceAuth instead.
app.use(express.json({
  limit: '2mb',
  verify: (req, res, buf) => { req.rawBody = deviceAuth.captureRawBody(buf); },
}));
app.use(express.urlencoded({
  extended: true,
  limit: '2mb',
  verify: (req, res, buf) => { req.rawBody = deviceAuth.captureRawBody(buf); },
}));

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

// Static Files
app.use('/models', express.static(path.join(__dirname, 'models')));

// Request Logging Middleware
app.use((req, res, next) => {
  const timestamp = new Date().toISOString();
  const method = req.method;
  const path = req.path;
  const ip = req.ip || req.connection.remoteAddress;
  
  console.log(`\n[${timestamp}] ${method} ${path} - IP: ${ip}`);
  
  
  next();
});

// Response Time Tracking
app.use((req, res, next) => {
  const start = Date.now();
  
  res.on('finish', () => {
    const duration = Date.now() - start;
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.path} - ${res.statusCode} (${duration}ms)`);
  });
  
  next();
});

// ==================== ROUTES ====================

// Health Check - Doesn't depend on face service
app.get('/', (req, res) => {
  res.json({ 
    message: '🚀 LabSync API is running',
    status: 'healthy',
    timestamp: new Date().toISOString(),
    version: '2.0.0',
    environment: process.env.NODE_ENV || 'development',
    features: {
      authentication: true,
      equipmentManagement: true,
      qrScanning: true,
      requestSystem: true,
      faceRecognition: true,
      dualAuthentication: true,
      notifications: true,
      doorControl: true
    }
  });
});

// API Status
app.get('/api/status', (req, res) => {
  res.json({
    success: true,
    message: '✅ All systems operational',
    revision: process.env.K_REVISION || 'local',
    accountSchema: getAccountSchema(),
    uptime: process.uptime(),
    uptimeFormatted: formatUptime(process.uptime()),
    timestamp: new Date().toISOString(),
    memory: {
      used: Math.round(process.memoryUsage().heapUsed / 1024 / 1024) + ' MB',
      total: Math.round(process.memoryUsage().heapTotal / 1024 / 1024) + ' MB'
    },
    faceRecognition: {
      modelsLoaded: faceService.modelsLoaded,
      enrolledFaces: faceService.getEnrolledCount()
    },
    storage: getStorageMode()
  });
});

// Diagnostic: confirm biometric descriptors will survive a restart, and list
// exactly who is enrolled. Reachable from a phone/browser so no SSH is needed.
app.get('/api/face/storage-health', async (req, res) => {
  const mode = getStorageMode();
  res.json({
    success: true,
    durable: mode.durable,
    backend: mode.backend,
    spreadsheetId: mode.spreadsheetId,
    enrolledFaces: faceService.getEnrolledCount(),
    enrolledUsers: faceService.getEnrolledUsers(),
  });
});

// ==================== ROUTES ====================

// Public routes (no auth required)
app.get('/api/wake', (req, res) => res.json({ success: true, message: 'Server awake', timestamp: new Date().toISOString() }));
app.use('/api/auth', authLimiter, authRoutes);

// Hardware routes. Every endpoint requires a valid device HMAC signature.
// This was previously mounted with no authentication at all, which meant any
// host that could reach the server could queue an unlock command, enrol a face
// for an arbitrary userId, or wipe the biometric database.
app.use('/api/esp32', deviceAuth.verifyDeviceSignature, esp32Routes);

// Authenticate the camera before applying its per-device upload quota. This
// route then passes through globalLimiter, which skips only authenticated
// hardware enrollment uploads.
app.post(['/api/face/enroll-hardware', '/api/face/verify'],
  deviceAuth.requireDeviceAuth,
  hardwareFaceEnrollLimiter);

// Apply global rate limiter to all other non-auth API routes
app.use('/api/', globalLimiter);

// User-authenticated routes
app.use('/api/inventory', verifyToken, inventoryRoutes);
app.use('/api/qr', verifyToken, qrRoutes);
app.use('/api/notifications', verifyToken, notificationRoutes);
app.use('/api/requests', verifyToken, requestRoutes);
app.use('/api/dual-auth', verifyToken, dualAuthRoutes);
// Face routes split by risk:
//  - verify / enroll-hardware / status  -> reachable by a signed device OR a
//    logged-in user (the ESP32 posts frames here)
//  - enroll / delete                    -> app/admin only
app.use('/api/face', faceRoutes);
// Admin-only routes
app.use('/api/admin', verifyToken, verifyAdmin, adminRoutes);
app.use('/api/room-access', verifyToken, roomAccessRoutes);
app.use('/api/dashboard', verifyToken, verifyAdmin, dashboardRoutes);
app.use('/api/door-control', doorControlRoutes); // Admin check done inside route

// ==================== ERROR HANDLERS ====================

// 404 Handler
app.use((req, res, next) => {
  console.log(`⚠️ 404 - Route not found: ${req.originalUrl}`);
  res.status(404).json({
    success: false,
    message: `Route ${req.originalUrl} not found`,
    availableRoutes: [
      '/api/auth',
      '/api/inventory',
      '/api/qr',
      '/api/admin',
      '/api/room-access',
      '/api/notifications',
      '/api/door-control',
      '/api/requests',
      '/api/face',
      '/api/dual-auth',
      '/api/esp32'
    ]
  });
});

// Global Error Handler
app.use((err, req, res, next) => {
  console.error('\n❌ ========================================');
  console.error('❌ ERROR:', err.message);
  console.error('❌ Route:', req.method, req.path);
  console.error('❌ Stack:', err.stack);
  console.error('❌ ========================================\n');
  
  if (err.name === 'UnauthorizedError') {
    return res.status(401).json({
      success: false,
      message: 'Invalid or expired token'
    });
  }
  
  if (err.name === 'ValidationError') {
    return res.status(400).json({
      success: false,
      message: 'Validation error',
      errors: err.details
    });
  }
  
  if (err.type === 'entity.too.large') {
    return res.status(413).json({
      success: false,
      message: 'Request payload too large'
    });
  }
  
  res.status(err.status || 500).json({
    success: false,
    message: err.message || 'Internal server error',
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
  });
});

// ==================== START SERVER ====================

async function startServer() {
  try {
    // Create necessary directories ('data' removed — Google Sheets is the DB)
    const dirs = ['models', 'logs'];
    dirs.forEach(dir => {
      const dirPath = path.join(__dirname, dir);
      if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
        console.log(`📁 Created directory: ${dir}`);
      }
    });

    // Approved USERS migration, scoped to this one production rollout.
    if (process.env.K_SERVICE === 'labsync' &&
        /^labsync-00035-[a-z0-9]+$/.test(process.env.K_REVISION || '')) {
      const target = '1swE1x8y7xNFaPFZovR9BJ6usq7baM3gGkXqNI8cgWmI';
      if (getStorageMode().spreadsheetId !== target) throw new Error('Unexpected migration target');
      const { migrateUsers } = require('./services/sheetsService');
      const preview = await migrateUsers(false);
      if (preview.pending) {
        await migrateUsers(true);
        const verified = await migrateUsers(false);
        if (verified.pending || verified.accounts !== preview.accounts) {
          throw new Error('USERS migration verification failed');
        }
      }
    }

    // Start server FIRST (don't wait for face service)
    app.listen(PORT, '0.0.0.0', () => {
      console.log('\n🚀 ========================================');
      console.log(`🚀 Server running on port ${PORT} (0.0.0.0 - all network interfaces)`);
      console.log(`🌍 Environment: ${process.env.NODE_ENV || 'development'}`);
      console.log(`⏰ Started at: ${new Date().toISOString()}`);
      console.log('🚀 ========================================\n');

      // Discover and log all dynamic LAN IPs so ESP32 & Flutter know where to connect
      const networkInterfaces = os.networkInterfaces();
      const localIps = [];
      for (const name of Object.keys(networkInterfaces)) {
        for (const net of networkInterfaces[name]) {
          if (net.family === 'IPv4' && !net.internal) {
            localIps.push({ iface: name, ip: net.address });
          }
        }
      }

      console.log('🌐 DYNAMIC NETWORK INTERFACES (LAN):');
      if (localIps.length > 0) {
        localIps.forEach(net => {
          console.log(`   ${net.iface.padEnd(16)}: http://${net.ip}:${PORT}/api`);
        });
      } else {
        console.log(`   Loopback only   : http://127.0.0.1:${PORT}/api`);
      }
      console.log('');
      
      console.log('📡 ENDPOINTS:');
      console.log(`   Health Check:     http://localhost:${PORT}/`);
      console.log(`   API Status:       http://localhost:${PORT}/api/status`);
      console.log(`   Authentication:   http://localhost:${PORT}/api/auth`);
      console.log(`   Inventory:        http://localhost:${PORT}/api/inventory`);
      console.log(`   QR Scanner:       http://localhost:${PORT}/api/qr`);
      console.log(`   Admin:            http://localhost:${PORT}/api/admin`);
      console.log(`   Room Access:      http://localhost:${PORT}/api/room-access`);
      console.log(`   Notifications:    http://localhost:${PORT}/api/notifications`);
      console.log(`   Door Control:     http://localhost:${PORT}/api/door-control`);
      console.log(`   Requests:         http://localhost:${PORT}/api/requests`);
      console.log(`   Face Recognition: http://localhost:${PORT}/api/face`);
      console.log(`   Dual Auth:        http://localhost:${PORT}/api/dual-auth`);
      console.log(`   ESP32:            http://localhost:${PORT}/api/esp32`);
      console.log('');
    });

    // Initialize Face Recognition Service AFTER server starts (non-blocking);
    // initialize() is single-flight, so concurrent callers share one model load.
    console.log('📦 Initializing face recognition service in background...');
    warmupFacePipeline().then(() => {
      console.log('✅ Face recognition service initialized successfully');
      console.log(`👥 Loaded ${faceService.getEnrolledCount()} enrolled faces`);
      reportStorageDurability();
    }).catch(error => {
      console.error('⚠️  Face recognition initialization failed:', error.message);
      console.log('💡 Face features will be unavailable until models are downloaded');
      console.log('💡 The server will continue running without face recognition');
    });

  } catch (error) {
    console.error('❌ Failed to start server:', error);
    process.exit(1);
  }
}

// ==================== HELPER FUNCTIONS ====================

/**
 * Make biometric-data durability impossible to miss at boot. Losing face
 * descriptors looks identical to "enrollment never worked", so it must never
 * fail silently again.
 */
function reportStorageDurability() {
  const mode = getStorageMode();
  if (mode.durable) {
    console.log('💾 [STORAGE] Durable backend: Google Sheets ✅');
    return;
  }
  console.warn('\n╔══════════════════════════════════════════════════════════════╗');
  console.warn('║  ⚠️  NON-DURABLE BIOMETRIC STORAGE DETECTED                 ║');
  console.warn('╚══════════════════════════════════════════════════════════════╝');
  console.warn('   • Google Sheets is NOT configured — enrolled biometrics are memory-only.');
  console.warn('   • Set GOOGLE_CREDENTIALS (or mount config/service-account.json) to persist to your Sheet.');
  console.warn('   Faces loaded at boot: ' + faceService.getEnrolledCount());
  console.warn('');
}

function formatUptime(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${secs}s`);
  
  return parts.join(' ');
}

// ==================== COLD-START WARMUP ====================
// Cloud Run scales to zero; the first door access after an idle period would
// otherwise pay the full neural-model cold start. Warm the face pipeline the
// moment the HTTP listener is up so the first user gets sub-second inference.
async function warmupFacePipeline() {
  const t = Date.now();
  try {
    await faceService.initialize();
    console.log(`🔥 [WARMUP] Face pipeline hot in ${Date.now() - t}ms — first access will be fast.`);
  } catch (e) {
    console.warn(`⚠️ [WARMUP] Face pipeline warmup failed: ${e.message}`);
  }
}

// ==================== GRACEFUL SHUTDOWN ====================

process.on('SIGTERM', () => {
  console.log('\n🛑 SIGTERM received, shutting down gracefully...');
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('\n🛑 SIGINT received, shutting down gracefully...');
  process.exit(0);
});

process.on('uncaughtException', (err) => {
  console.error('\n❌ ========================================');
  console.error('❌ UNCAUGHT EXCEPTION:', err.message);
  console.error('❌ Stack:', err.stack);
  console.error('❌ ========================================\n');
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('\n❌ ========================================');
  console.error('❌ UNHANDLED REJECTION at:', promise);
  console.error('❌ Reason:', reason);
  console.error('❌ ========================================\n');
});

// ==================== START THE SERVER ====================
startServer();
