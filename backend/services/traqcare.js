// Traqcare Live Tracking API
// Doku: GET https://{BASE_URL}/live?key=...&clientid=...&imei=...&includeSubClients=false
// Antwort: { data: [ { lat, lng, speed, vehicleStatus, address, serverTime, ... } ], count }
//
// Env-Variablen (Railway):
//   TRAQCARE_BASE_URL   z.B. https://xyz.traqcare.com  (ohne /live)
//   TRAQCARE_API_KEY    API Key vom Hersteller
//   TRAQCARE_CLIENT_ID  Client ID vom Hersteller (optional laut Doku)

const https = require('https');
const http = require('http');

const CACHE_TTL_MS = 30 * 1000;
const TIMEOUT_MS = 8000;
const OFFLINE_AFTER_MIN = 120; // Traqcare Web zeigt nach 2h "Offline"

const cache = new Map(); // key -> { ts, value }

function getConfig() {
  let base = (process.env.TRAQCARE_BASE_URL || '').trim();
  const key = (process.env.TRAQCARE_API_KEY || '').trim();
  const clientId = (process.env.TRAQCARE_CLIENT_ID || '').trim();
  if (base && !/^https?:\/\//i.test(base)) base = 'https://' + base;
  base = base.replace(/\/+$/, '').replace(/\/live$/i, '');
  return { base, key, clientId, configured: Boolean(base && key) };
}

function isConfigured() {
  return getConfig().configured;
}

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function last10(s) {
  return String(s || '').replace(/\D/g, '').slice(-10);
}

function mapStatus(raw, speed, lat, ageMin) {
  if (ageMin !== null && ageMin > OFFLINE_AFTER_MIN) return 'offline';
  const s = String(raw || '').trim().toLowerCase();
  if (['r', 'run', 'running', 'm', 'moving', 'driving'].includes(s)) return 'driving';
  if (['i', 'idle', 'idling'].includes(s)) return 'idle';
  if (['s', 'stop', 'stopped', 'p', 'park', 'parked', 'parking'].includes(s)) return 'stopped';
  if (['o', 'n', 'off', 'offline', 'nodata', 'no data', 'inactive', 'u', 'unreachable'].includes(s)) return 'offline';
  if (speed !== null && speed > 3) return 'driving';
  return lat !== null ? 'stopped' : 'offline';
}

function normalize(item) {
  const lat = num(item.lat ?? item.latitude);
  const lng = num(item.lng ?? item.lon ?? item.longitude);
  const speed = num(item.speed);
  const serverTime = item.serverTime || item.deviceTime || item.gpsTime || null;
  const t = serverTime ? new Date(serverTime).getTime() : NaN;
  const ageMin = Number.isFinite(t) ? (Date.now() - t) / 60000 : null;
  const acc = item.acc ?? item.ignition;
  return {
    lat,
    lng,
    speed: speed ?? 0,
    orientation: num(item.orientation ?? item.course ?? item.heading),
    status: mapStatus(item.vehicleStatus, speed, lat, ageMin),
    rawStatus: item.vehicleStatus ?? null,
    statusSince: item.vehicleStatusStart || null,
    address: item.address || null,
    serverTime,
    objectName: item.objectName || null,
    deviceId: item.deviceId != null ? String(item.deviceId) : null,
    imei: item.imei != null ? String(item.imei) : null,
    ignition: acc === null || acc === undefined ? null : Number(acc) === 1 || acc === true || acc === 'on',
    power: item.power ?? null,
    voltage: num(item.voltage_level ?? item.voltage),
    odometerKm: num(item.cumulativeDistance),
  };
}

function httpGetJson(urlStr) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const lib = url.protocol === 'http:' ? http : https;
    const req = lib.get(url, { headers: { Accept: 'application/json' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const err = new Error(`Traqcare antwortet mit HTTP ${res.statusCode}`);
          err.status = res.statusCode;
          err.body = body.slice(0, 300);
          return reject(err);
        }
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          const err = new Error('Traqcare-Antwort ist kein gültiges JSON');
          err.body = body.slice(0, 300);
          reject(err);
        }
      });
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('Traqcare Timeout')));
    req.on('error', reject);
  });
}

function buildUrl(cfg, imei) {
  const p = new URLSearchParams();
  p.set('key', cfg.key);
  if (cfg.clientId) p.set('clientid', cfg.clientId);
  if (imei) p.set('imei', imei);
  p.set('includeSubClients', 'false');
  return `${cfg.base}/live?${p.toString()}`;
}

function extractItems(json) {
  if (Array.isArray(json)) return json;
  if (json && Array.isArray(json.data)) return json.data;
  if (json && json.data && typeof json.data === 'object') return [json.data];
  if (json && (json.message || json.error)) {
    throw new Error('Traqcare: ' + (json.message || json.error));
  }
  return [];
}

async function cached(key, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < CACHE_TTL_MS) return hit.value;
  const value = await fn();
  cache.set(key, { ts: Date.now(), value });
  return value;
}

// Live-Position fuer ein Geraet (IMEI)
async function getLive(imei) {
  const cfg = getConfig();
  if (!cfg.configured) {
    const e = new Error('Tracking nicht konfiguriert');
    e.code = 'NOT_CONFIGURED';
    throw e;
  }
  return cached('imei:' + imei, async () => {
    const items = extractItems(await httpGetJson(buildUrl(cfg, imei)));
    if (!items.length) return null;
    const want = last10(imei);
    const match = items.find((it) =>
      String(it.imei || '') === String(imei) ||
      String(it.deviceId || '') === String(imei) ||
      (want && (last10(it.imei) === want || last10(it.deviceId) === want))
    );
    return normalize(match || items[0]);
  });
}

// Mehrere Geraete parallel (max. 5 gleichzeitig)
async function getLiveMany(imeis) {
  const out = {};
  const queue = [...new Set(imeis.filter(Boolean))];
  async function worker() {
    while (queue.length) {
      const imei = queue.shift();
      try {
        out[imei] = { ok: true, position: await getLive(imei) };
      } catch (e) {
        out[imei] = { ok: false, error: e.message, code: e.code || null };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, queue.length) }, worker));
  return out;
}

// Alle Geraete im Traqcare-Konto (zum Zuordnen im Admin)
async function listDevices() {
  const cfg = getConfig();
  if (!cfg.configured) {
    const e = new Error('Tracking nicht konfiguriert');
    e.code = 'NOT_CONFIGURED';
    throw e;
  }
  return cached('all', async () => extractItems(await httpGetJson(buildUrl(cfg, null))).map(normalize));
}

module.exports = { getConfig, isConfigured, getLive, getLiveMany, listDevices, normalize, buildUrl };
