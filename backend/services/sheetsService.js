const { google } = require('googleapis');
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

// ==================== DEFAULT DATABASE SCHEMA ====================

const { columns, makeUin, planUsers, userRow } = require('./userSchema');
const SHEET_HEADERS = {
  USERS: columns,
  ROOMS: ['roomId', 'roomName', 'securityLevel', 'status'],
  ROOM_ACCESS: ['logId', 'timestamp', 'userId', 'userName', 'department', 'roomId', 'roomName', 'action', 'authMethod', 'status', 'details', 'durationMinutes'],
  NOTIFICATIONS: ['notificationId', 'userId', 'title', 'message', 'type', 'isRead', 'timestamp'],
  REQUESTS: ['requestId', 'userId', 'userName', 'type', 'itemOrRoomId', 'itemOrRoomName', 'purpose', 'status', 'requestDate', 'decisionDate', 'adminComment'],
  INVENTORY: ['itemId', 'name', 'category', 'status', 'location', 'assignedTo', 'lastUpdated'],
  SYSTEM_TELEMETRY: ['telemetryId', 'timestamp', 'deviceId', 'roomId', 'rssi', 'freeHeap', 'uptime'],
};

// CLOUD-ONLY MODE: Google Sheets is the single source of truth.
// There is no local_db.json file. Data lives in Google Sheets, with a short
// TTL in-memory read cache (sheetDataCache) and permanent in-memory caches in
// sharedState.js / faceService.js holding operational state.

// ==================== GOOGLE SHEETS API INITIALIZATION ====================

let sheets = null;
let spreadsheetId = process.env.SPREADSHEET_ID || '1swE1x8y7xNFaPFZovR9BJ6usq7baM3gGkXqNI8cgWmI';
let isSheetsConfigured = false;

try {
  let credentials = null;

  if (process.env.GOOGLE_CREDENTIALS) {
    try {
      credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS);
      console.log('🔑 [DATABASE-INIT] Using Google credentials from GOOGLE_CREDENTIALS environment variable');
    } catch (e) {
      console.warn('⚠️ [DATABASE-INIT] Failed to parse GOOGLE_CREDENTIALS json:', e.message);
    }
  }

  if (!credentials) {
    const filePath = path.join(__dirname, '../config/service-account.json');
    if (fs.existsSync(filePath)) {
      try {
        credentials = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        console.log(`🔑 [DATABASE-INIT] Using Google credentials from local file (${filePath})`);
      } catch (e) {
        console.warn(`⚠️ [DATABASE-INIT] Failed to parse ${filePath}:`, e.message);
      }
    }
  }

  if (credentials) {
    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ['https://www.googleapis.com/auth/spreadsheets']
    });
    sheets = google.sheets({ version: 'v4', auth });
    isSheetsConfigured = true;
    console.log(`🌐 [DATABASE-INIT] Google Sheets API initialized for Spreadsheet ID: ${spreadsheetId}`);
  } else {
    console.error('❌ [DATABASE-INIT] No Google credentials found! Cloud persistence requires either the GOOGLE_CREDENTIALS env variable or backend/config/service-account.json.');
  }
} catch (initError) {
  console.error(`❌ [DATABASE-INIT] Google Sheets init error: ${initError.message}`);
}

// Cache for sheetName -> sheetId mapping
const sheetIdCache = new Map();
const ensuredSheets = new Set();
// Memory cache for sheet data (5 seconds TTL) to prevent API rate limit on sequential calls
const sheetDataCache = new Map();
const USER_ID_SEQUENCE_SHEET = 'USER_ID_SEQUENCE';

/**
 * Get Sheet ID for a given Sheet Name (required for batchUpdate structural changes)
 */
async function getSheetId(sheetName) {
  if (!sheets) return 0;
  if (sheetIdCache.has(sheetName)) {
    return sheetIdCache.get(sheetName);
  }

  const response = await sheets.spreadsheets.get({ spreadsheetId });
  const sheet = response.data.sheets.find(s => s.properties.title === sheetName);

  if (sheet) {
    sheetIdCache.set(sheetName, sheet.properties.sheetId);
    return sheet.properties.sheetId;
  }
  throw new Error(`Sheet ${sheetName} not found in spreadsheet`);
}

/** Create a spreadsheet tab and its header row on first use. */
async function ensureSheet(sheetName, headers = SHEET_HEADERS[sheetName.toUpperCase()]) {
  if (!sheets) return { success: false, error: 'Google Sheets not configured' };
  if (sheetName === 'USERS') { await prepareUsers(); return { success: true }; }
  if (ensuredSheets.has(sheetName)) return { success: true };
  if (!Array.isArray(headers) || headers.length === 0) {
    return { success: false, error: `No column schema configured for ${sheetName}` };
  }

  try {
    let response = await withRetry(() => sheets.spreadsheets.get({ spreadsheetId }));
    let sheet = (response.data.sheets || []).find(item => item.properties.title === sheetName);
    if (!sheet) {
      try {
        await withRetry(() => sheets.spreadsheets.batchUpdate({
          spreadsheetId,
          resource: { requests: [{ addSheet: { properties: { title: sheetName } } }] },
        }));
      } catch (createError) {
        response = await withRetry(() => sheets.spreadsheets.get({ spreadsheetId }));
        sheet = (response.data.sheets || []).find(item => item.properties.title === sheetName);
        if (!sheet) throw createError;
      }
    }

    await withRetry(() => sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${sheetName}!A1:${String.fromCharCode(64 + headers.length)}1`,
      valueInputOption: 'RAW',
      resource: { values: [headers] },
    }));
    sheetDataCache.delete(sheetName.toUpperCase());
    ensuredSheets.add(sheetName);
    return { success: true };
  } catch (error) {
    console.error(`[DATABASE-INIT] Could not ensure sheet ${sheetName}: ${error.message}`);
    return { success: false, error: error.message };
  }
}

/**
 * Retry wrapper for Google Sheets API calls to handle quota errors
 */
async function withRetry(operation, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (error.code === 429 && attempt < maxRetries) {
        const delay = attempt * 1000 + Math.random() * 500;
        console.warn(`⚠️ [SHEETS-RATE-LIMIT] Quota exceeded. Retrying attempt ${attempt}/${maxRetries} after ${Math.round(delay)}ms...`);
        await new Promise(res => setTimeout(res, delay));
      } else {
        throw error;
      }
    }
  }
}

// ==================== CRUD OPERATIONS ====================

// A normal request never clears existing data. Before migration keep legacy
// columns untouched and derive UIN from user ID when reading a record.
let usersReady;
let accountSchema = 'checking';
async function prepareUsers() {
  if (!usersReady) {
    usersReady = migrateUsers(false).then(({ layout, pending }) => {
      accountSchema = pending ? 'migration-pending' : 'uin-verified';
      return layout;
    }).catch(error => {
      accountSchema = 'validation-failed';
      usersReady = null;
      throw error;
    });
  }
  return usersReady;
}

async function migrateUsers(apply = false) {
  if (!sheets) throw new Error('Google Sheets credentials required');
  const result = await withRetry(() => sheets.spreadsheets.values.get({
    spreadsheetId, range: 'USERS!A1:Z',
  }));
  const rows = result.data.values || [];
  const { map, changes, legacy } = planUsers(rows);
  const pending = changes.length;
  if (apply && pending) {
    const sheetId = await getSheetId('USERS');
    const requests = changes.map(({ row, column, value }) => ({
      updateCells: {
        start: { sheetId, rowIndex: row, columnIndex: column },
        rows: [{ values: [value ? { userEnteredValue: { stringValue: value } } : {}] }],
        fields: 'userEnteredValue',
      },
    }));
    await sheets.spreadsheets.batchUpdate({ spreadsheetId, resource: { requests } });
    sheetDataCache.delete('USERS');
    usersReady = null;
  }
  return { layout: { map, legacy, virtual: changes.some(c => c.row === 0 && c.value === 'UIN') },
    pending, accounts: rows.slice(1).filter(row => row[map[0]]).length };
}

function formatUserWrite(row, layout) {
  const values = userRow(row, layout.map);
  if (layout.virtual) values[layout.map[3]] = null;
  return values;
}

async function getSheetData(sheetName, options = {}) {
  const startTime = Date.now();
  const cacheKey = sheetName.toUpperCase();

  // 1. Check in-memory cache
  const cached = sheetDataCache.get(cacheKey);
  if (!options.fresh && cached && (Date.now() - cached.timestamp < 5000)) {
    return cached.data;
  }

  if (!sheets && options.required) throw new Error('Sheets unavailable');
  // 2. Google Sheets is the only persistence backend
  if (!sheets) {
    console.error(`❌ [DATABASE-READ] Google Sheets not configured — cannot read "${sheetName}".`);
    return [];
  }

  try {
    const layout = cacheKey === 'USERS' ? await prepareUsers() : null;
    const response = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${sheetName}!A1:Z`
    }));

    const rows = response.data.values;
    if (!rows || rows.length < 2) {
      console.log(`📭 [DATABASE-READ] Sheets "${sheetName}" is empty or has only headers (${Date.now() - startTime}ms)`);
      sheetDataCache.set(cacheKey, { timestamp: Date.now(), data: [] });
      return [];
    }

    // Clean headers to lowercase
    const headers = rows[0].map(h => (h || '').trim());
    const data = [];

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row || row.every(cell => !cell || cell.trim() === '')) continue;
      const obj = {
        _rowNumber: i + 1 // Exact physical Google Sheet Row Number (1-indexed, header is row 1)
      };
      headers.forEach((header, index) => {
        if (layout?.legacy.includes(index)) return;
        const key = header.toLowerCase();
        obj[key] = (row[index] || '').toString().trim();
        // Also keep original key
        obj[header] = obj[key];
      });
      if (layout) {
        columns.forEach((c, j) => {
          obj[c] = obj[c.toLowerCase()] = String(row[layout.map[j]] ?? '').trim();
        });
        if (!obj.userId) continue;
        if (layout.virtual || !obj.uin) obj.UIN = obj.uin = makeUin(obj.userId);
      }
      data.push(obj);
    }

    sheetDataCache.set(cacheKey, { timestamp: Date.now(), data });
    console.log(`📊 [DATABASE-READ] (Google Sheets) Loaded ${data.length} row(s) from "${sheetName}" (${Date.now() - startTime}ms)`);
    return data;
  } catch (sheetErr) {
    console.error(`❌ [DATABASE-READ] Sheets read error for "${sheetName}": ${sheetErr.message}`);
    if (options.required) throw sheetErr;
    return [];
  }
}

/**
 * Append a new row to a sheet
 * @param {string} sheetName - Name of the sheet tab
 * @param {Array} rowData - Array of values for the new row
 * @returns {Promise<Object>} Success status
 */
async function appendRow(sheetName, rowData) {
  const startTime = Date.now();
  const cacheKey = sheetName.toUpperCase();
  sheetDataCache.delete(cacheKey);

  if (!sheets) {
    console.error(`❌ [DATABASE-WRITE] Google Sheets not configured — row NOT saved to "${sheetName}".`);
    return { success: false, error: 'Google Sheets not configured' };
  }

  // Insert a physical row at the append point instead of allowing the Sheets
  // API to overwrite cells when it mistakes a blank/formatted region for the
  // end of the table. This protects existing users even when the sheet has
  // gaps or a stale table boundary. Invalidate row-number caches both before
  // and after the structural change.
  try {
    if (cacheKey === 'USERS') rowData = formatUserWrite(rowData, await prepareUsers());
    const response = await withRetry(() => sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${sheetName}!A1`,
      insertDataOption: 'INSERT_ROWS',
      valueInputOption: cacheKey === 'USERS' ? 'RAW' : 'USER_ENTERED',
      resource: { values: [rowData] }
    }));
    sheetDataCache.delete(cacheKey);
    console.log(`✅ [DATABASE-WRITE] (Google Sheets) Row appended to "${sheetName}" at ${response.data.updates?.updatedRange || 'unknown range'} (${Date.now() - startTime}ms)`);
    return { success: true, updates: response.data.updates };
  } catch (sheetErr) {
    console.error(`❌ [DATABASE-WRITE] Sheets append failed for "${sheetName}" (${sheetErr.message}).`);
    return { success: false, error: sheetErr.message };
  }
}

/**
 * Allocate a globally shared, sequential ID for a new user.
 * Google Sheets is the durable source of truth; every allocation appends one
 * token to a dedicated ledger tab and derives the number from Sheets' actual
 * updatedRange. This works across Cloud Run instances without local state.
 */
async function allocateUserId() {
  if (!sheets) throw new Error('Google Sheets is not configured; cannot allocate user ID');

  // Create the append-only ledger tab on demand. If another instance creates
  // it at the same time, re-read the spreadsheet and continue if it exists.
  let spreadsheet = await withRetry(() => sheets.spreadsheets.get({ spreadsheetId }));
  let sequenceSheet = (spreadsheet.data.sheets || []).find(
    sheet => sheet.properties.title === USER_ID_SEQUENCE_SHEET
  );
  if (!sequenceSheet) {
    try {
      await withRetry(() => sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        resource: { requests: [{ addSheet: { properties: { title: USER_ID_SEQUENCE_SHEET } } }] }
      }));
    } catch (createError) {
      spreadsheet = await withRetry(() => sheets.spreadsheets.get({ spreadsheetId }));
      sequenceSheet = (spreadsheet.data.sheets || []).find(
        sheet => sheet.properties.title === USER_ID_SEQUENCE_SHEET
      );
      if (!sequenceSheet) throw createError;
    }
  }

  // Burn a sequence number if it collides with an existing historical ID.
  // Existing account IDs are never rewritten or renumbered.
  for (let attempt = 0; attempt < 100; attempt++) {
    const token = `${Date.now()}-${require('crypto').randomUUID()}`;
    const response = await withRetry(() => sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${USER_ID_SEQUENCE_SHEET}!A:A`,
      insertDataOption: 'INSERT_ROWS',
      valueInputOption: 'RAW',
      resource: { values: [[token]] }
    }));
    const updatedRange = response.data.updates?.updatedRange || '';
    const match = updatedRange.match(/![A-Z]+(\d+)(?::|$)/i);
    if (!match) throw new Error(`Could not determine allocated sequence row from ${updatedRange || 'empty updatedRange'}`);

    const sequence = Number(match[1]);
    if (!Number.isSafeInteger(sequence) || sequence < 1) {
      throw new Error(`Invalid user ID sequence row: ${match[1]}`);
    }
    const userId = `USR-${String(sequence).padStart(3, '0')}`;
    sheetDataCache.delete('USERS');
    const currentUsers = await getSheetData('USERS', { required: true });
    if (!currentUsers.some(user => String(user.userid || user.userId || '').trim().toUpperCase() === userId || user.uin === makeUin(userId))) {
      return userId;
    }
    console.warn(`[USER-ID] ${userId} already exists; reserved sequence row ${sequence} and retrying`);
  }

  throw new Error('Could not allocate a unique user ID after 100 attempts');
}

/**
 * Append multiple rows to a sheet
 */
async function appendRows(sheetName, rowsArray) {
  if (!Array.isArray(rowsArray) || rowsArray.length === 0) {
    return { success: true, count: 0 };
  }
  let count = 0;
  for (const row of rowsArray) {
    const result = await appendRow(sheetName, row);
    if (!result?.success) return { success: false, count, failedCount: rowsArray.length - count };
    count++;
  }
  return { success: true, count, failedCount: 0 };
}

/**
 * Update an existing row in a sheet
 * @param {string} sheetName - Name of the sheet tab
 * @param {number} rowIndex - Row number (1-indexed, including header: row 2 = 1st data row)
 * @param {Array} rowData - Array of values to update
 */
async function updateRow(sheetName, rowIndex, rowData) {
  const startTime = Date.now();
  const cacheKey = sheetName.toUpperCase();
  sheetDataCache.delete(cacheKey);

  if (!sheets) {
    console.error(`❌ [DATABASE-WRITE] Google Sheets not configured — row ${rowIndex} NOT updated in "${sheetName}".`);
    return { success: false, error: 'Google Sheets not configured' };
  }

  try {
    if (cacheKey === 'USERS') {
      rowData[3] = null; // Existing UIN is immutable. Sheets skips null values.
      rowData = formatUserWrite(rowData, await prepareUsers());
    }
    const response = await withRetry(() => sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${sheetName}!A${rowIndex}`,
      valueInputOption: cacheKey === 'USERS' ? 'RAW' : 'USER_ENTERED',
      resource: { values: [rowData] }
    }));
    console.log(`✅ [DATABASE-WRITE] (Google Sheets) Row ${rowIndex} updated in "${sheetName}" (${Date.now() - startTime}ms)`);
    return { success: true, updates: response.data.updatedCells };
  } catch (sheetErr) {
    console.error(`❌ [DATABASE-WRITE] Sheets update failed for row ${rowIndex} in "${sheetName}" (${sheetErr.message}).`);
    return { success: false, error: sheetErr.message };
  }
}

/**
 * Find row index by column name and value (1-indexed row number for Sheets)
 *
 * @param {boolean} [opts.fresh] - bypass the 5s read cache. Use for any write
 *   that targets a biometric row, so the physical row number is never stale.
 */
async function findRowIndex(sheetName, columnName, value, opts = {}) {
  try {
    if (opts.fresh) sheetDataCache.delete(sheetName.toUpperCase());
    const data = await getSheetData(sheetName);
    if (!data || data.length === 0) return -1;

    const normSearch = String(value || '').trim().toLowerCase();
    const colLower = String(columnName).trim().toLowerCase();

    const matchedRow = data.find(row => {
      const cellVal = String(row[colLower] || row[columnName] || '').trim().toLowerCase();
      return cellVal === normSearch;
    });

    if (!matchedRow) return -1;
    // Always use true Google Sheets row number attached during read
    return matchedRow._rowNumber || (data.indexOf(matchedRow) + 2);
  } catch (err) {
    console.error(`❌ [DATABASE-FIND] Error finding row in "${sheetName}":`, err.message);
    return -1;
  }
}

/**
 * Delete a row from a sheet
 */
async function deleteRow(sheetName, rowIndex) {
  const cacheKey = sheetName.toUpperCase();
  sheetDataCache.delete(cacheKey);

  if (!sheets) {
    console.error(`❌ [DATABASE-DELETE] Google Sheets not configured — row ${rowIndex} NOT deleted in "${sheetName}".`);
    return { success: false, error: 'Google Sheets not configured' };
  }

  try {
    const sheetId = await getSheetId(sheetName);
    await withRetry(() => sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      resource: {
        requests: [
          {
            deleteDimension: {
              range: {
                sheetId: sheetId,
                dimension: 'ROWS',
                startIndex: rowIndex - 1,
                endIndex: rowIndex
              }
            }
          }
        ]
      }
    }));
    console.log(`✅ [DATABASE-DELETE] (Google Sheets) Row ${rowIndex} deleted in "${sheetName}"`);
    return { success: true };
  } catch (sheetErr) {
    console.error(`❌ [DATABASE-DELETE] Sheets delete failed (${sheetErr.message}).`);
    return { success: false, error: sheetErr.message };
  }
}

/**
 * Update specific columns in a row
 */
async function updatePartialRow(sheetName, rowIndex, updates) {
  try {
    const data = await getSheetData(sheetName);
    const existing = data.find(row => row._rowNumber === rowIndex);
    if (!existing) throw new Error('Missing row');

    const cacheKey = sheetName.toUpperCase();
    const headers = SHEET_HEADERS[cacheKey] || Object.keys(existing);

    const merged = { ...existing };
    for (const [k, v] of Object.entries(updates)) {
      merged[k.toLowerCase()] = v;
      merged[k] = v;
    }

    const rowData = headers.map(h => {
      const val = merged[h.toLowerCase()] !== undefined ? merged[h.toLowerCase()] : (merged[h] || '');
      return String(val);
    });

    return await updateRow(sheetName, rowIndex, rowData);
  } catch (err) {
    console.error(`❌ [DATABASE-UPDATE-PARTIAL] Error in "${sheetName}":`, err.message);
    throw err;
  }
}

// ==================== ASYNC WRITE-BEHIND ACCESS LOG QUEUE ====================
let accessLogQueue = [];
let logFlushTimer = null;

async function flushAccessLogs() {
  if (accessLogQueue.length === 0) return;
  const batch = accessLogQueue.splice(0, accessLogQueue.length);

  if (!sheets) {
    console.error(`❌ [AUDIT-BATCH] Google Sheets not configured — ${batch.length} access log(s) DROPPED.`);
    return;
  }

  try {
    await withRetry(() => sheets.spreadsheets.values.append({
      spreadsheetId,
      range: 'ROOM_ACCESS!A1',
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      resource: { values: batch }
    }));
    console.log(`✅ [AUDIT-BATCH] Successfully flushed ${batch.length} access log(s) to Google Sheets`);
  } catch (err) {
    console.error(`❌ [AUDIT-BATCH] Failed to flush logs to Google Sheets (${err.message}). ${batch.length} access log(s) lost.`);
  }
}

function queueAccessLog(rowData) {
  accessLogQueue.push(rowData);
  if (accessLogQueue.length >= 5) {
    if (logFlushTimer) {
      clearTimeout(logFlushTimer);
      logFlushTimer = null;
    }
    flushAccessLogs();
  } else if (!logFlushTimer) {
    logFlushTimer = setTimeout(() => {
      logFlushTimer = null;
      flushAccessLogs();
    }, 4000); // Flush every 4 seconds
  }
}

/**
 * Robustly log an access event to ROOM_ACCESS (Batched Sheets append)
 */
async function logAccessEvent({ action, authMethod, status, userId, roomId, details, durationMinutes }) {
  try {
    let userName = 'Unknown';
    let department = 'N/A';
    let roomName = roomId || 'Unknown Room';

    // Fetch User Info
    if (userId && userId !== 'SYSTEM') {
      try {
        const users = await getSheetData('USERS');
        const normUser = String(userId).toLowerCase();
        const user = users.find(u => String(u.userid || u.userId || '').toLowerCase() === normUser);
        if (user) {
          userName = user.username || user.name || userName;
          department = user.department || department;
        }
      } catch (e) { /* non-critical */ }
    } else if (userId === 'SYSTEM') {
      userName = 'System Process';
      department = 'System';
    }

    // Fetch Room Info
    if (roomId && roomId !== 'UNKNOWN') {
      try {
        const rooms = await getSheetData('ROOMS');
        const normRoom = String(roomId).toLowerCase();
        const room = rooms.find(r => String(r.roomid || r.roomId || '').toLowerCase() === normRoom);
        if (room) {
          roomName = room.roomname || room.roomName || roomName;
        }
      } catch (e) { /* non-critical */ }
    }

    const accessId = `LOG-${Date.now()}`;
    const timestamp = new Date().toISOString();

    const rowData = [
      accessId,
      timestamp,
      userId || 'N/A',
      userName,
      department,
      roomId || 'N/A',
      roomName,
      action || 'UNKNOWN',
      authMethod || 'UNKNOWN',
      status || 'UNKNOWN',
      details || '',
      durationMinutes ? String(durationMinutes) : ''
    ];

    // Queue for batched Google Sheets append (avoids 429 quota limits)
    queueAccessLog(rowData);

    console.log(`📝 [AUDIT-LOG] [${action}] User: ${userName} (${userId}) | Room: ${roomName} (${roomId}) | Method: ${authMethod} | Status: ${status}`);
    return { success: true, accessId };
  } catch (error) {
    console.error('❌ [AUDIT-LOG] Log error:', error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Report where writes are actually landing. Cloud-only mode: always Google Sheets.
 */
function getStorageMode() {
  return {
    durable: isSheetsConfigured,
    backend: 'google-sheets',
    spreadsheetId: isSheetsConfigured ? spreadsheetId : null,
    warning: isSheetsConfigured
      ? null
      : 'Google Sheets is not configured (no GOOGLE_CREDENTIALS env var and no backend/config/service-account.json). NOTHING will persist. Add credentials to restore persistence.',
  };
}

module.exports = {
  getAccountSchema: () => accountSchema,
  migrateUsers,
  getSheetData,
  ensureSheet,
  sheetDataCache,
  allocateUserId,
  appendRow,
  appendRows,
  updateRow,
  findRowIndex,
  deleteRow,
  updatePartialRow,
  logAccessEvent,
  getStorageMode,
  isSheetsConfigured: () => isSheetsConfigured
};
