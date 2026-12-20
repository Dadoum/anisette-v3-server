// Simulates SideStore's anisette-v3 flow against a server, then sends ONE
// GrandSlam o=init for a made-up account to see whether Apple accepts the anisette.
//   node anitest.mjs <server> [clientInfoOverride]
// Expected: -80045 / -22410 / -29003 / HTTP 503 = anisette rejected; -20970
// ("Your account information was entered incorrectly") = anisette accepted.
import crypto from 'node:crypto';

const server = process.argv[2].replace(/\/$/, '');
const override = process.argv[3];

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function pl(v) {
  if (v === true) return '<true/>';
  if (v === false) return '<false/>';
  if (Buffer.isBuffer(v)) return `<data>${v.toString('base64')}</data>`;
  if (Array.isArray(v)) return `<array>${v.map(pl).join('')}</array>`;
  if (typeof v === 'number') return `<integer>${v}</integer>`;
  if (typeof v === 'object') return `<dict>${Object.entries(v).map(([k, x]) => `<key>${esc(k)}</key>${pl(x)}`).join('')}</dict>`;
  return `<string>${esc(v)}</string>`;
}
const plist = (v) => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">${pl(v)}</plist>`;
const grab = (xml, key) => { const m = xml.match(new RegExp(`<key>${key}</key>\\s*<(string|integer|data)>([^<]*)<`)); return m && m[2].trim(); };

const ci = await (await fetch(`${server}/v3/client_info`)).json();
const clientInfo = override || ci.client_info;
const userAgent = process.env.UA || ci.user_agent;
console.log('server client_info :', ci.client_info);
console.log('using client_info  :', clientInfo);

const deviceId = crypto.randomUUID().toUpperCase();
const lu = crypto.createHash('sha256').update(crypto.randomUUID()).digest('hex').toUpperCase();
const jar = new Map();
const hdrs = () => {
  const h = {
    'User-Agent': userAgent, 'Content-Type': 'text/x-xml-plist',
    'X-Mme-Client-Info': clientInfo, 'X-Mme-Device-Id': deviceId, 'X-Apple-I-MD-LU': lu,
    'X-Apple-I-Client-Time': new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    'X-Apple-I-TimeZone': 'UTC', 'X-Apple-Locale': 'en_US', 'X-Apple-Client-App-Name': 'Setup',
    'X-Apple-I-SRL-NO': '0',
  };
  if (jar.size) h.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  return h;
};
const keep = (r) => { for (const c of r.headers.getSetCookie?.() || []) { const p = c.split(';')[0]; const i = p.indexOf('='); if (i > 0) jar.set(p.slice(0, i), p.slice(i + 1)); } };

const lookup = await fetch('https://gsa.apple.com/grandslam/GsService2/lookup', { headers: hdrs() }); keep(lookup);
const bag = await lookup.text();
const startUrl = grab(bag, 'midStartProvisioning'), finishUrl = grab(bag, 'midFinishProvisioning');

// HEXID=1 mimics SideStore 0.7 / SideSign, which sends the 16 bytes as 32 hex chars.
const identifier = process.env.HEXID ? crypto.randomBytes(16).toString('hex') : crypto.randomBytes(16).toString('base64');
const adi_pb = await new Promise((resolve, reject) => {
  const ws = new WebSocket(server.replace(/^http/, 'ws') + '/v3/provisioning_session');
  const t = setTimeout(() => reject(new Error('ws timeout')), 30000);
  ws.onerror = (e) => reject(new Error('ws error ' + (e.message || '')));
  ws.onmessage = async (ev) => {
    try {
      const m = JSON.parse(ev.data);
      if (m.result === 'GiveIdentifier') ws.send(JSON.stringify({ identifier }));
      else if (m.result === 'GiveStartProvisioningData') {
        const r = await fetch(startUrl, { method: 'POST', headers: hdrs(), body: plist({ Header: {}, Request: {} }) }); keep(r);
        const x = await r.text(); const spim = grab(x, 'spim');
        if (!spim) throw new Error('start provisioning failed: ' + x.slice(0, 300));
        ws.send(JSON.stringify({ spim }));
      } else if (m.result === 'GiveEndProvisioningData') {
        const r = await fetch(finishUrl, { method: 'POST', headers: hdrs(), body: plist({ Header: {}, Request: { cpim: m.cpim } }) }); keep(r);
        const x = await r.text(); const ptm = grab(x, 'ptm'), tk = grab(x, 'tk');
        if (!ptm) throw new Error('finish provisioning failed: ' + x.slice(0, 400));
        ws.send(JSON.stringify({ ptm, tk }));
      } else if (m.result === 'ProvisioningSuccess') { clearTimeout(t); ws.close(); resolve(m.adi_pb); }
      else { clearTimeout(t); ws.close(); reject(new Error('provisioning: ' + JSON.stringify(m))); }
    } catch (e) { clearTimeout(t); ws.close(); reject(e); }
  };
});
console.log('provisioned        : adi_pb', Buffer.from(adi_pb, 'base64').length, 'bytes');

const gh = await (await fetch(`${server}/v3/get_headers`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identifier, adi_pb }) })).json();
if (gh.result !== 'Headers') { console.log('get_headers        :', JSON.stringify(gh)); process.exit(1); }
console.log('get_headers        : OK, RINFO', gh['X-Apple-I-MD-RINFO']);

// SRP-2048 (RFC 5054) client public value A, just to make a well-formed init.
const N = BigInt('0x' + 'AC6BDB41324A9A9BF166DE5E1389582FAF72B6651987EE07FC3192943DB56050A37329CBB4A099ED8193E0757767A13DD52312AB4B03310DCD7F48A9DA04FD50E8083969EDB767B0CF6095179A163AB3661A05FBD5FAAAE82918A9962F0B93B855F97993EC975EEAA80D740ADBF4FF747359D041D5C33EA71D281E446B14773BCA97B43A23FB801676BD207A436C6481F1D2B9078717461A5B9D32E688F87748544523B524B0D57D5EA77A2775D2ECFA032CFBDBF52FB3786160279004E57AE6AF874E7303CE53299CCC041C7BC308D82A5698F3A8D0C38271AE35F8E9DBFBB694B5C803D89F7AE435DE236D525F54759B65E372FCD68EF20FA7111F9E4AFF73');
const modpow = (b, e, m) => { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = r * b % m; b = b * b % m; e >>= 1n; } return r; };
const A = modpow(2n, BigInt('0x' + crypto.randomBytes(32).toString('hex')), N);
const Abuf = Buffer.from(A.toString(16).padStart(512, '0'), 'hex');

const user = process.env.U || `zq${crypto.randomBytes(5).toString("hex")}@icloud.com`;
const cpd = {
  'X-Apple-I-Client-Time': new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  'X-Apple-I-MD': gh['X-Apple-I-MD'], 'X-Apple-I-MD-M': gh['X-Apple-I-MD-M'],
  'X-Apple-I-MD-RINFO': String(gh['X-Apple-I-MD-RINFO']), 'X-Apple-I-MD-LU': lu,
  'X-Mme-Device-Id': deviceId, 'X-Apple-I-SRL-NO': '0', 'X-Apple-I-TimeZone': 'UTC',
  'X-Apple-Locale': 'en_US', loc: 'en_US', bootstrap: true, icscrec: true, pbe: false, prkgen: true, svct: 'iCloud',
};
const body = plist({ Header: { Version: '1.0.1' }, Request: { A2k: Abuf, cpd, o: 'init', ps: ['s2k', 's2k_fo'], u: user } });
const r = await fetch('https://gsa.apple.com/grandslam/GsService2', {
  method: 'POST', body,
  headers: { 'Content-Type': 'text/x-xml-plist', Accept: '*/*', 'User-Agent': userAgent, 'X-Mme-Client-Info': clientInfo },
});
const x = await r.text();
console.log('GSA init (fake acct): HTTP', r.status, '| ec =', grab(x, 'ec'), '| em =', grab(x, 'em') || x.replace(/\s+/g, ' ').slice(0, 120));
