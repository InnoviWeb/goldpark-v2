const express = require('express');
const db = require('../db');
const { requireAuth, requireAdmin, enforceCompanyAccess } = require('../middleware/auth');
const traqcare = require('../services/traqcare');

const router = express.Router();

// GET /api/tracking/status -> ist die API hinterlegt?
router.get('/status', requireAuth, (req, res) => {
  res.json({ configured: traqcare.isConfigured() });
});

// GET /api/tracking?company_id=
// Kunde: nur eigene Firma. Admin: Firma aus Query oder alle.
async function ensureTrackerColumn() {
  await db.query('ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS tracker_imei TEXT');
}

async function queryTracked(sql, params) {
  try {
    return await db.query(sql, params);
  } catch (err) {
    // Spalte fehlt (Migration beim Start fehlgeschlagen) -> anlegen und einmal wiederholen
    if (err.code === '42703') {
      await ensureTrackerColumn();
      return db.query(sql, params);
    }
    throw err;
  }
}

router.get('/', requireAuth, enforceCompanyAccess, async (req, res) => {
  try {
    const { company_id } = req.query;
    let result;
    if (company_id) {
      result = await queryTracked(
        `SELECT id, company_id, make, model, plate, tracker_imei FROM vehicles
         WHERE company_id = $1 AND tracker_imei IS NOT NULL AND tracker_imei <> ''
         ORDER BY plate`,
        [company_id]
      );
    } else if (req.user.role === 'admin') {
      result = await queryTracked(
        `SELECT id, company_id, make, model, plate, tracker_imei FROM vehicles
         WHERE tracker_imei IS NOT NULL AND tracker_imei <> '' ORDER BY plate`
      );
    } else {
      return res.json({ configured: traqcare.isConfigured(), updatedAt: new Date().toISOString(), vehicles: [] });
    }

    const rows = result.rows;
    const configured = traqcare.isConfigured();
    let live = {};
    if (configured && rows.length) {
      live = await traqcare.getLiveMany(rows.map((r) => r.tracker_imei));
    }

    res.json({
      configured,
      updatedAt: new Date().toISOString(),
      vehicles: rows.map((r) => {
        const l = live[r.tracker_imei] || {};
        return {
          vehicleId: r.id,
          cid: r.company_id,
          plate: r.plate,
          make: r.make,
          model: r.model,
          imei: r.tracker_imei,
          ok: configured ? Boolean(l.ok) : false,
          error: configured ? (l.error || null) : null,
          position: l.position || null,
        };
      }),
    });
  } catch (err) {
    console.error('Tracking Fehler:', err.code || '', err.message);
    res.status(500).json({
      error: 'Tracking-Daten konnten nicht geladen werden',
      detail: req.user.role === 'admin' ? `${err.code ? err.code + ' ' : ''}${err.message}` : undefined,
    });
  }
});

// GET /api/tracking/devices -> alle Geraete im Traqcare-Konto (nur Admin)
router.get('/devices', requireAuth, requireAdmin, async (req, res) => {
  try {
    const devices = await traqcare.listDevices();
    res.json({ count: devices.length, devices });
  } catch (err) {
    if (err.code === 'NOT_CONFIGURED') return res.status(503).json({ error: err.message, code: err.code });
    console.error('Traqcare devices Fehler:', err.message);
    res.status(502).json({ error: err.message });
  }
});

module.exports = router;
