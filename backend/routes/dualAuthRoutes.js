const express = require('express');
const router = express.Router();
const { getSheetData } = require('../services/sheetsService');
// Hardware dual authentication is completed by the signed ESP32 fingerprint
// session and /api/face/verify transaction. A client-supplied boolean is not
// proof of fingerprint presence and must never enqueue a door unlock.
router.post('/verify', (_req, res) => {
  res.status(410).json({
    success: false,
    message: 'Complete fingerprint and face verification at the ESP32 terminal.',
  });
});
router.get('/room/:roomId', async (req, res) => {
  try {
    const { roomId } = req.params;
    const rooms = await getSheetData('ROOMS');
    const normRoom = String(roomId).toLowerCase();
    const room = rooms.find(r => String(r.roomid || r.roomId || '').toLowerCase() === normRoom);

    if (!room) {
      return res.status(404).json({
        success: false,
        message: 'Room not found',
      });
    }

    res.json({
      success: true,
      room: {
        roomId,
        roomName: room.roomname || room.roomName,
        securityLevel: (room.securitylevel || room.securityLevel || 'LOW').toUpperCase(),
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

module.exports = router;
