// SideStore compatibility proxy for anisette-server-rs. No dependencies (Node >= 22).
//
// SideStore 0.7 (SideSign) sends the anisette identifier as 32 lowercase hex
// characters instead of Base64. Dadoum/anisette-v3-server accepted that because it
// Base64-decodes the string and keeps the first 16 bytes; anisette-server-rs only
// accepts Base64 that decodes to exactly 16 bytes and answers "InvalidIdentifier".
// This proxy applies Dadoum's rule to the identifier in the provisioning WebSocket
// and in /v3/get_headers.
//
// SideStore clears a stale adi.pb and provisions again only when the error contains
// "-45061" (what Dadoum reports for state it cannot use). anisette-server-rs answers
// "state restoration or OTP generation failed" instead, so a phone holding adi.pb from
// another server (it survives reinstalls in the Keychain) can never recover. The proxy
// adds the code to that error. Everything else is forwarded unchanged.
import http from 'node:http';
import crypto from 'node:crypto';

const BACKEND = (process.env.BACKEND || 'http://anisette:6969').replace(/\/$/, '');
const PORT = Number(process.env.PORT || 6969);

// Dadoum: Base64.decode(identifier)[0..16]. Already-valid identifiers are unchanged.
export function normalizeIdentifier(value) {
  if (typeof value !== 'string') return value;
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length < 16) return value; // let the backend reject it
  return bytes.subarray(0, 16).toString('base64');
}

function fixIdentifier(text) {
  try {
    const msg = JSON.parse(text);
    if (msg && typeof msg === 'object' && 'identifier' in msg) {
      msg.identifier = normalizeIdentifier(msg.identifier);
      return JSON.stringify(msg);
    }
  } catch {}
  return text;
}

const RESTORE_ERROR = 'state restoration or OTP generation failed';

function isRestoreError(buf) {
  try {
    const msg = JSON.parse(buf.toString('utf8'));
    return msg.result === 'GetHeadersError' && msg.message === RESTORE_ERROR;
  } catch { return false; }
}

// ---- plain HTTP: forward, rewriting the get_headers body ----
async function forward(req, res) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  let body = chunks.length ? Buffer.concat(chunks) : undefined;
  const path = req.url.split('?')[0];
  const getHeaders = body && req.method === 'POST' && path.endsWith('/v3/get_headers');
  if (getHeaders) {
    body = Buffer.from(fixIdentifier(body.toString('utf8')));
  }
  const headers = { ...req.headers };
  delete headers.host; delete headers['content-length']; delete headers.connection;
  try {
    const send = () => fetch(BACKEND + req.url, { method: req.method, headers, body });
    let r = await send();
    let out = Buffer.from(await r.arrayBuffer());
    if (getHeaders && isRestoreError(out)) {
      // The backend uses the same text when it times out, so retry once before telling
      // the client to throw its state away.
      r = await send();
      out = Buffer.from(await r.arrayBuffer());
      if (isRestoreError(out)) {
        out = Buffer.from(JSON.stringify({
          result: 'GetHeadersError',
          message: `not provisioned for this server (-45061); reprovision required: ${RESTORE_ERROR}`,
        }));
      }
    }
    const h = {};
    r.headers.forEach((v, k) => { if (!['content-encoding', 'transfer-encoding', 'connection', 'content-length'].includes(k)) h[k] = v; });
    res.writeHead(r.status, h).end(out);
  } catch (e) {
    res.writeHead(502, { 'content-type': 'text/plain' }).end('backend unreachable: ' + e.message);
  }
}

// ---- minimal WebSocket server side (RFC 6455, text frames) ----
function frame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}

function upgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) return socket.destroy();
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);

  const backend = new WebSocket(BACKEND.replace(/^http/, 'ws') + req.url);
  const pending = [];
  let closed = false;
  const close = () => {
    if (closed) return; closed = true;
    try { socket.end(frame(0x8, Buffer.alloc(0))); } catch {}
    try { backend.close(); } catch {}
  };
  backend.onopen = () => { for (const m of pending.splice(0)) backend.send(m); };
  backend.onmessage = (ev) => { if (!closed) socket.write(frame(0x1, Buffer.from(String(ev.data)))); };
  backend.onclose = close;
  backend.onerror = close;
  const toBackend = (text) => {
    const t = fixIdentifier(text);
    if (backend.readyState === WebSocket.OPEN) backend.send(t); else pending.push(t);
  };

  let buf = Buffer.alloc(0);
  let fragments = [];
  socket.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f, masked = buf[1] & 0x80;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (len > 4 * 1024 * 1024) return close();
      const maskOff = off; if (masked) off += 4;
      if (buf.length < off + len) return;
      const payload = Buffer.from(buf.subarray(off, off + len));
      if (masked) for (let i = 0; i < len; i++) payload[i] ^= buf[maskOff + (i & 3)];
      buf = buf.subarray(off + len);
      if (op === 0x8) return close();
      if (op === 0x9) { socket.write(frame(0xA, payload)); continue; }
      if (op === 0xA) continue;
      if (op === 0x1 || op === 0x2 || op === 0x0) {
        fragments.push(payload);
        if (fin) { toBackend(Buffer.concat(fragments).toString('utf8')); fragments = []; }
      }
    }
  });
  socket.on('close', close);
  socket.on('error', close);
}

const server = http.createServer(forward);
server.on('upgrade', upgrade);
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  server.listen(PORT, () => console.log(`SideStore compat proxy on :${PORT} -> ${BACKEND}`));
}
export default server;
