import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual, createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import os from 'node:os';

import { config } from './config.js';
import { Roku, RokuError, KEYS } from './roku.js';
import { Service } from './supervisor.js';
import { ffmpegArgs } from './capture.js';
import { createSharedPortServer, fixTcpCandidates, registerIceSession } from './portshare.js';
import {
  addPublicCandidate, createPublicIpLookup, createTurnCredentials, iceServerLinks, isRemoteViewer, keepPublicCandidates,
  pickIceUrls, viewerAddress,
} from './turn.js';

const log = {
  info: (...a) => console.log(new Date().toISOString(), 'INFO ', ...a),
  warn: (...a) => console.warn(new Date().toISOString(), 'WARN ', ...a),
  error: (...a) => console.error(new Date().toISOString(), 'ERROR', ...a),
};

const roku = new Roku({ host: config.rokuHost, timeoutMs: config.rokuTimeoutMs, logger: log });

// ---------------------------------------------------------------------------
// Media pipeline: MediaMTX (WebRTC server) + ffmpeg (capture card -> MediaMTX)

const services = [];
if (config.manageMedia) {
  services.push(
    new Service({
      name: 'mediamtx',
      command: config.mediamtxBin,
      args: [config.mediamtxConfig],
      // Video uses the same port number as the web page: UDP directly, and TCP
      // (fallback) through the shared port, forwarded to MediaMTX on localhost.
      // Explicit MTX_* settings still win.
      env: {
        MTX_WEBRTCLOCALUDPADDRESS: process.env.MTX_WEBRTCLOCALUDPADDRESS || `:${config.port}`,
        MTX_WEBRTCLOCALTCPADDRESS: process.env.MTX_WEBRTCLOCALTCPADDRESS || `127.0.0.1:${config.iceTcpPort}`,
      },
      log,
    }),
    new Service({
      name: 'capture',
      command: config.capture.ffmpegBin,
      args: () => ffmpegArgs(config.capture),
      log,
      precondition: () =>
        existsSync(config.capture.videoDevice)
          ? null
          : `Waiting for capture card at ${config.capture.videoDevice} (is it plugged in?)`,
      // Harmless MJPEG/scaler/ALSA notices that otherwise flood the log.
      filterLog: (line) => !/EOI missing|deprecated pixel format|Last message repeated|Guessed Channel Layout/.test(line),
    }),
  );
}
const serviceStatus = () => Object.fromEntries(services.map((s) => [s.name, s.status()]));

// Log the capture devices this server has, so VIDEO_DEVICE / AUDIO_DEVICE can be
// filled in from the logs alone (e.g. on a deployment platform with no shell access).
if (config.manageMedia) {
  execFile('detect', ['--brief'], { timeout: 15_000 }, (err, stdout) => {
    if (err?.code === 'ENOENT') return; // not in the image (e.g. running outside Docker)
    if (stdout.trim()) log.info(`Capture devices on this server:\n${stdout.trimEnd()}`);
  });
}

// ---------------------------------------------------------------------------
// Static files (fixed allowlist, loaded once)

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
const staticCache = new Map();
const hash = (buf) => createHash('sha1').update(buf).digest('base64url').slice(0, 12);

async function loadStatic(pathname) {
  let file = staticCache.get(pathname);
  if (file) return file;
  let body = await readFile(path.join(publicDir, STATIC[pathname][0]));
  if (pathname === '/') {
    // Reference assets by content hash so browsers never mix a new page with an old stylesheet/script.
    let html = body.toString('utf8');
    for (const asset of ['/style.css', '/app.js', '/icon.svg']) {
      const { etag } = await loadStatic(asset);
      html = html.replaceAll(`"${asset}"`, `"${asset}?v=${etag.slice(1, -1)}"`);
    }
    body = Buffer.from(html);
  }
  file = { body, etag: `"${hash(body)}"` };
  if (process.env.NODE_ENV === 'production') staticCache.set(pathname, file);
  return file;
}

async function serveStatic(req, res, pathname) {
  const entry = STATIC[pathname];
  if (!entry) return false;
  const file = await loadStatic(pathname);
  if (req.headers['if-none-match'] === file.etag) {
    res.writeHead(304).end();
    return true;
  }
  res.writeHead(200, { 'content-type': entry[1], etag: file.etag, 'cache-control': 'no-cache' });
  res.end(req.method === 'HEAD' ? undefined : file.body);
  return true;
}

// ---------------------------------------------------------------------------
// Helpers

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readBody(req, limit = 256 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const body = await readBody(req);
  if (body.length === 0) return {};
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

function safeEqual(a, b) {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function isAuthorized(req) {
  if (!config.authPassword) return true;
  const header = req.headers.authorization ?? '';
  const [scheme, encoded] = header.split(' ');
  if (scheme !== 'Basic' || !encoded) return false;
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  if (idx < 0) return false;
  // Evaluate both comparisons to avoid leaking which one failed.
  const userOk = safeEqual(decoded.slice(0, idx), config.authUser);
  const passOk = safeEqual(decoded.slice(idx + 1), config.authPassword);
  return userOk && passOk;
}

/** Reject cross-site state-changing requests (browsers send cached basic-auth creds cross-site). */
function isSameOriginOrNonBrowser(req) {
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return !origin;
  let originHost;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  const hosts = [req.headers.host, req.headers['x-forwarded-host']].filter(Boolean).flatMap((h) => h.split(',').map((s) => s.trim()));
  return hosts.includes(originHost);
}

// ---------------------------------------------------------------------------
// WHEP signalling proxy -> MediaMTX (media flows over UDP on PORT, or TCP on PORT via portshare.js)

const WHEP_PREFIX = '/api/stream/whep';

// Optional relay (Cloudflare TURN) for viewers who can't reach this server directly.
const turnEnabled = Boolean(config.turn.keyId && config.turn.apiToken);
const turnIceServers = turnEnabled ? createTurnCredentials(config.turn) : null;
const publicIp = turnEnabled
  ? createPublicIpLookup({ server: config.turn.stunServer, onError: (err) => log.warn(`Relay: public IP lookup failed: ${err.message}`) })
  : null;

/** Only viewers outside this server's network are offered the relay; the rest connect directly. */
async function needsRelay(req) {
  if (!turnEnabled) return false;
  const localAddresses = Object.values(os.networkInterfaces()).flat().map((i) => i.address);
  return isRemoteViewer(viewerAddress(req.headers, req.socket.remoteAddress), { publicIp: await publicIp(), localAddresses });
}

/** `Link` header entries offering the relay to a WHEP client ('' if unavailable). */
let lastRelayError = null;
async function relayLinks() {
  if (!turnIceServers) return '';
  try {
    const links = iceServerLinks(pickIceUrls(await turnIceServers()));
    lastRelayError = null;
    return links;
  } catch (err) {
    if (err !== lastRelayError) log.warn(`Relay: ${err.message}`); // once per failure, not per viewer
    lastRelayError = err;
    return '';
  }
}

async function proxyWhep(req, res, sessionPart) {
  const upstreamPath = `/${config.streamPath}/whep${sessionPart}`;
  const upstreamUrl = config.mediamtxWebrtcUrl + upstreamPath;
  const headers = {};
  for (const h of ['content-type', 'if-match', 'accept']) if (req.headers[h]) headers[h] = req.headers[h];
  const body = ['POST', 'PATCH'].includes(req.method) ? await readBody(req, 1024 * 1024) : undefined;

  let upstream;
  try {
    upstream = await fetch(upstreamUrl, { method: req.method, headers, body, signal: AbortSignal.timeout(15000) });
  } catch (err) {
    throw new HttpError(502, `Media server unreachable: ${err.cause?.code ?? err.message}`);
  }

  const out = {};
  for (const h of ['content-type', 'etag', 'accept-patch', 'link', 'access-control-expose-headers']) {
    const v = upstream.headers.get(h);
    if (v) out[h] = v;
  }
  const location = upstream.headers.get('location');
  if (location) {
    // Rewrite MediaMTX's session URL (/<path>/whep/<id>) to our proxied URL.
    const resolved = new URL(location, upstreamUrl).pathname;
    const prefix = `/${config.streamPath}/whep/`;
    out.location = resolved.startsWith(prefix) ? `${WHEP_PREFIX}/${resolved.slice(prefix.length)}` : WHEP_PREFIX;
  }
  const relay = await needsRelay(req);
  if (relay && (req.method === 'OPTIONS' || req.method === 'POST') && upstream.status < 300) {
    const links = await relayLinks();
    if (links) out.link = [out.link, links].filter(Boolean).join(', ');
  }
  let answer = Buffer.from(await upstream.arrayBuffer());
  if (out['content-type']?.includes('application/sdp')) {
    // MediaMTX advertises its internal localhost ICE-TCP port; point browsers at the shared public port.
    let sdp = fixTcpCandidates(answer.toString('utf8'), config.iceTcpPort, config.port);
    // The relay only lets this server through if the browser knows its public IP,
    // and none of the server's private addresses are any use from outside.
    if (relay && upstream.status === 201) sdp = keepPublicCandidates(addPublicCandidate(sdp, await publicIp(), config.port));
    answer = Buffer.from(sdp);
    if (upstream.status === 201 && body) registerIceSession(body.toString('utf8'), sdp);
  }
  res.writeHead(upstream.status, out);
  res.end(answer);
}

async function streamStatus() {
  try {
    const r = await fetch(`${config.mediamtxApiUrl}/v3/paths/get/${encodeURIComponent(config.streamPath)}`, {
      signal: AbortSignal.timeout(2000),
    });
    if (r.status === 404) return { online: true, ready: false, tracks: [], readers: 0 };
    if (!r.ok) return { online: true, ready: false, error: `media server returned ${r.status}` };
    const p = await r.json();
    return {
      online: true,
      ready: Boolean(p.ready),
      tracks: p.tracks ?? [],
      readers: Array.isArray(p.readers) ? p.readers.length : 0,
      bytesReceived: p.bytesReceived ?? p.inboundBytes ?? null,
    };
  } catch (err) {
    return { online: false, ready: false, error: err.cause?.code ?? err.message };
  }
}

// ---------------------------------------------------------------------------
// Routes

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

route('GET', /^\/api\/status$/, async () => {
  const [device, stream] = await Promise.allSettled([roku.deviceInfo(), streamStatus()]);
  const info = device.status === 'fulfilled' ? device.value : null;
  return {
    roku: info
      ? {
          reachable: true,
          name: info['user-device-name'] || info['friendly-device-name'] || info['default-device-name'] || 'Roku',
          model: info['friendly-model-name'] || info['model-name'],
          powerMode: info['power-mode'],
          softwareVersion: info['software-version'],
          ecpSetting: info['ecp-setting-mode'] ?? null,
          // "limited" and "disabled" block keypresses and app queries.
          controllable: !['limited', 'disabled'].includes(info['ecp-setting-mode']),
        }
      : { reachable: false, error: device.reason?.message },
    stream: stream.value,
    services: serviceStatus(),
  };
});

route('GET', /^\/api\/keys$/, async () => ({ keys: KEYS, literal: 'Lit_<char>' }));
route('GET', /^\/api\/device$/, () => roku.deviceInfo());
route('GET', /^\/api\/apps$/, async () => ({ apps: await roku.apps() }));
route('GET', /^\/api\/active-app$/, async () => ({ app: await roku.activeApp() }));

route('GET', /^\/api\/apps\/([\w.-]+)\/icon$/, async (req, res, [id]) => {
  const upstream = await roku.icon(id);
  res.writeHead(200, {
    'content-type': /^image\/(png|jpeg|gif|webp)$/.exec(upstream.headers.get('content-type') ?? '')?.[0] ?? 'image/png',
    'cache-control': 'private, max-age=86400',
  });
  Readable.fromWeb(upstream.body).pipe(res);
});

function decodeKey(key) {
  try {
    return decodeURIComponent(key);
  } catch {
    throw new HttpError(400, 'Invalid key encoding');
  }
}

for (const action of ['keypress', 'keydown', 'keyup']) {
  route('POST', new RegExp(`^/api/${action}/([^/]+)$`), async (req, res, [key]) => ({
    ok: true,
    action,
    key: await roku[action](decodeKey(key)),
  }));
}

route('POST', /^\/api\/launch\/([\w.-]+)$/, async (req, res, [appId]) => {
  const params = await readJson(req);
  await roku.launch(appId, typeof params === 'object' && params ? params : {});
  return { ok: true, appId };
});

route('POST', /^\/api\/text$/, async (req) => {
  const { text } = await readJson(req);
  if (typeof text !== 'string' || text.length === 0) throw new HttpError(400, 'Body must be {"text": "..."}');
  if (text.length > 500) throw new HttpError(400, 'Text too long (max 500 characters)');
  return { ok: true, sent: await roku.typeText(text) };
});

route(['POST', 'OPTIONS'], new RegExp(`^${WHEP_PREFIX}$`), (req, res) => proxyWhep(req, res, ''));
route(['PATCH', 'DELETE'], new RegExp(`^${WHEP_PREFIX}/([\\w-]+)$`), (req, res, [session]) =>
  proxyWhep(req, res, `/${session}`),
);

// ---------------------------------------------------------------------------

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const { pathname } = url;

  if (pathname === '/healthz') return sendJson(res, 200, { ok: true });

  if (!isAuthorized(req)) {
    res.writeHead(401, { 'www-authenticate': 'Basic realm="rokuweb", charset="UTF-8"' });
    return res.end('Authentication required');
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && (await serveStatic(req, res, pathname))) return;

  const matches = routes.filter((r) => r.pattern.test(pathname));
  if (matches.length === 0) return sendJson(res, 404, { error: 'Not found' });
  const r = matches.find((m) => [].concat(m.method).includes(req.method));
  if (!r) return sendJson(res, 405, { error: 'Method not allowed' });

  if (req.method !== 'GET' && req.method !== 'HEAD' && !isSameOriginOrNonBrowser(req)) {
    return sendJson(res, 403, { error: 'Cross-origin request rejected' });
  }

  const params = r.pattern.exec(pathname).slice(1);
  const result = await r.handler(req, res, params);
  if (!res.headersSent && result !== undefined) sendJson(res, 200, result);
}

const server = http.createServer((req, res) => {
  const started = Date.now();
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  handle(req, res)
    .catch((err) => {
      const status = err instanceof HttpError || err instanceof RokuError ? err.status : 500;
      if (status >= 500) log.error(`${req.method} ${req.url}:`, err.message);
      if (!res.headersSent) sendJson(res, status, { error: err.message });
      else res.end();
    })
    .finally(() => {
      if (req.url.startsWith('/api/') && !req.url.startsWith('/api/status')) {
        log.info(`${req.method} ${req.url} ${res.statusCode} ${Date.now() - started}ms`);
      }
    });
});

// One TCP port for both HTTP and WebRTC-over-TCP.
const front = createSharedPortServer(server, config.manageMedia ? { host: '127.0.0.1', port: config.iceTcpPort } : null);

front.listen(config.port, config.host, () => {
  const c = config.capture;
  log.info(`rokuweb listening on http://${config.host}:${config.port}`);
  log.info(`Roku: ${config.rokuHost || 'auto-discover via SSDP'}`);
  log.info(`Auth: ${config.authPassword ? `basic auth (user "${config.authUser}")` : 'disabled'}`);
  if (turnEnabled) {
    log.info('Relay: Cloudflare TURN enabled');
    if (!config.authPassword) log.warn('Relay: AUTH_PASSWORD is not set. Anyone who can open the page can use your TURN key\'s data allowance, so make sure something else (such as an access proxy) protects it');
    // Check the key and the public IP lookup now, so problems show up in the startup log.
    relayLinks().then((links) => { if (links) log.info('Relay: credentials OK'); });
    publicIp().then((ip) => { if (ip) log.info(`Relay: public IP ${ip}`); });
  } else if (config.turn.keyId || config.turn.apiToken) {
    log.warn('Relay: set both TURN_KEY_ID and TURN_KEY_API_TOKEN to enable it');
  }
  if (config.manageMedia) {
    log.info(`Video: ${c.videoDevice} ${c.inputFormat} ${c.videoSize}@${c.framerate} -> ${c.encoder} ${c.outputSize || c.videoSize} ${c.bitrate}`);
    log.info(`Audio: ${c.audioDevice || 'disabled'}`);
    for (const s of services) s.start();
  } else {
    log.info(`Media pipeline not managed (MANAGE_MEDIA=false); expecting MediaMTX at ${config.mediamtxWebrtcUrl}`);
  }
});

let shuttingDown = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`${sig} received, shutting down`);
    setTimeout(() => process.exit(0), 5000).unref();
    front.close();
    server.close();
    // Stop capture before the server it publishes to.
    for (const s of [...services].reverse()) await s.stop();
    process.exit(0);
  });
}
