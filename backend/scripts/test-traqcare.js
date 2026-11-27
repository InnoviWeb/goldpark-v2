// Testet die Traqcare API direkt.
// Aufruf (im Ordner backend):
//   TRAQCARE_BASE_URL=https://... TRAQCARE_API_KEY=... TRAQCARE_CLIENT_ID=... node scripts/test-traqcare.js 869469081561422
require('dotenv').config();
const t = require('../services/traqcare');

(async () => {
  const cfg = t.getConfig();
  if (!cfg.configured) {
    console.error('Fehlt: TRAQCARE_BASE_URL und/oder TRAQCARE_API_KEY');
    process.exit(1);
  }
  const imei = process.argv[2] || '869469081561422';
  console.log('Base URL :', cfg.base);
  console.log('Client ID:', cfg.clientId || '(leer)');
  console.log('IMEI     :', imei);
  try {
    const pos = await t.getLive(imei);
    console.log('\nPosition:', JSON.stringify(pos, null, 2));
    const all = await t.listDevices();
    console.log(`\nGeraete im Konto: ${all.length}`);
    all.forEach((d) => console.log(` - ${d.objectName || '?'} | deviceId ${d.deviceId} | ${d.status} | ${d.lat},${d.lng}`));
  } catch (e) {
    console.error('\nFEHLER:', e.message);
    if (e.body) console.error('Antwort:', e.body);
    process.exit(1);
  }
})();
