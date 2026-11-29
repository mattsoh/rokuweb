// Optional video relay through Cloudflare Realtime TURN, for viewers who can't
// reach the server directly (no port forwarding, strict firewalls).
//
// How it fits together:
// - The browser gets short-lived TURN credentials from us (as WHEP `Link`
//   headers) and allocates a relay address at Cloudflare.
// - MediaMTX on the server sends its ICE checks *out* to that relay address, so
//   nothing has to be opened on the router.
// - A TURN relay only accepts packets from IPs the browser has asked it to
//   allow, and the browser only asks for IPs it finds in our SDP answer. Behind
//   a home router those are private addresses, so we look up the server's
//   public IP with STUN and add it to the answer as an extra candidate.
//
// Only viewers outside the server's network get any of this. For them the answer
// is also cut down to addresses that can work from outside: with every private
// address listed, browsers spend so long trying dead ends through the relay that
// the connection times out. Viewers at home connect directly, as without a relay.
//
// The TURN key's API token never leaves the server; browsers only ever see the
// short-lived credentials.

import dgram from 'node:dgram';
import { randomBytes } from 'node:crypto';
import net from 'node:net';

import { decodeXorMappedAddress, parseStun } from './stun.js';

const API = 'https://rtc.live.cloudflare.com/v1/turn/keys';
const ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const BINDING_SUCCESS = 0x0101;

/**
 * @param {object} opts
 * @param {string} opts.keyId        Cloudflare TURN key ID
 * @param {string} opts.apiToken     Cloudflare TURN key API token
 * @param {number} [opts.ttlSeconds] lifetime of the credentials handed to browsers (max 48 h)
 * @param {number} [opts.reuseMs]    how long one set of credentials is handed out before a new one is made
 */
export function createTurnCredentials({ keyId, apiToken, ttlSeconds = 86400, reuseMs = 3600_000, retryMs = 60_000, fetchImpl = fetch, now = Date.now }) {
  let cached = null; // { servers, at }
  let failed = null; // { error, at }
  let pending = null;

  async function generate() {
    const res = await fetchImpl(`${API}/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ttl: ttlSeconds }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`Cloudflare TURN returned ${res.status} (check TURN_KEY_ID and TURN_KEY_API_TOKEN)`);
    const servers = normalizeIceServers((await res.json()).iceServers);
    if (!servers.some((s) => s.username)) throw new Error('Cloudflare TURN returned no TURN servers');
    return servers;
  }

  /** ICE servers to give a browser. Reuses one set of credentials for `reuseMs`. */
  return async function iceServers() {
    if (cached && now() - cached.at < reuseMs) return cached.servers;
    // After a failure, don't make every viewer wait on Cloudflare again for a while.
    if (failed && now() - failed.at < retryMs) throw failed.error;
    pending ??= generate()
      .then((servers) => { cached = { servers, at: now() }; failed = null; return servers; })
      .catch((error) => { failed = { error, at: now() }; throw error; })
      .finally(() => { pending = null; });
    return pending;
  };
}

/** Tidy an RTCIceServer list: arrays of URLs, and no port-53 URLs (browsers block them and stall). */
export function normalizeIceServers(list) {
  return (Array.isArray(list) ? list : [list])
    .filter(Boolean)
    .map((s) => ({ ...s, urls: [].concat(s.urls ?? []).filter((u) => !/:53(\?|$)/.test(u)) }))
    .filter((s) => s.urls.length > 0);
}

/**
 * Cut an RTCIceServer list down to one URL per kind: STUN, TURN over UDP, and
 * TURN over TLS on 443 (for networks that block UDP). Every extra TURN URL is
 * another relay allocation the browser has to set up and test.
 */
export function pickIceUrls(servers) {
  const first = (urls, re) => urls.find((u) => re.test(u));
  return servers
    .map((s) => {
      const picked = [
        first(s.urls, /^stun:/i),
        first(s.urls, /^turn:.*transport=udp/i),
        first(s.urls, /^turns:.*:443\b.*transport=tcp/i) ?? first(s.urls, /^turns:/i),
      ].filter(Boolean);
      return { ...s, urls: picked.length > 0 ? picked : s.urls };
    });
}

/** RTCIceServer list -> WHEP `Link` header value (one entry per URL). */
export function iceServerLinks(servers) {
  const quote = (v) => JSON.stringify(String(v));
  return servers
    .flatMap((s) => s.urls.map((url) => {
      const cred = s.username ? `; username=${quote(s.username)}; credential=${quote(s.credential)}; credential-type="password"` : '';
      return `<${url}>; rel="ice-server"${cred}`;
    }))
    .join(', ');
}

/** Ask a STUN server which public IPv4 address this machine's traffic comes from. */
export function queryPublicIp(server = 'stun.cloudflare.com:3478', timeoutMs = 3000) {
  const idx = server.lastIndexOf(':');
  const [host, port] = idx > 0 ? [server.slice(0, idx), Number(server.slice(idx + 1))] : [server, 3478];
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const tid = randomBytes(12);
    const request = Buffer.alloc(20);
    request.writeUInt16BE(0x0001, 0); // binding request, no attributes
    request.writeUInt32BE(0x2112a442, 4);
    tid.copy(request, 8);

    let retry;
    const finish = (err, ip) => {
      clearTimeout(timer);
      clearInterval(retry);
      try { socket.close(); } catch { /* already closed */ }
      if (err) reject(err); else resolve(ip);
    };
    const timer = setTimeout(() => finish(new Error(`No STUN reply from ${server}`)), timeoutMs);
    socket.on('error', (err) => finish(err));
    socket.on('message', (buf) => {
      const msg = parseStun(buf);
      if (!msg || msg.type !== BINDING_SUCCESS || !msg.tid.equals(tid)) return;
      const attr = msg.attrs.find((a) => a.type === ATTR_XOR_MAPPED_ADDRESS);
      if (!attr) return;
      const { ip } = decodeXorMappedAddress(attr.value, msg.tid);
      if (net.isIPv4(ip)) finish(null, ip);
    });
    const send = () => socket.send(request, port, host, (err) => { if (err) finish(err); });
    send();
    retry = setInterval(send, 500); // UDP: resend until answered
  });
}

/** `queryPublicIp` with a cache; resolves to null (and keeps the last known IP) on failure. */
export function createPublicIpLookup({ server, cacheMs = 300_000, query = queryPublicIp, now = Date.now, onError = () => {} } = {}) {
  let cached = null; // { ip, at }
  let pending = null;
  return async function publicIp() {
    if (cached && now() - cached.at < cacheMs) return cached.ip;
    pending ??= query(server)
      .then((ip) => { cached = { ip, at: now() }; return ip; })
      .catch((err) => { onError(err); return cached?.ip ?? null; })
      .finally(() => { pending = null; });
    return pending;
  };
}

const CANDIDATE = /^a=candidate:\S+ (\d+) udp \d+ (\S+) \d+ typ host/i;

/**
 * Add `ip:port` as an extra UDP candidate to every media section of an SDP
 * answer that has candidates (unless that address is already listed).
 */
export function addPublicCandidate(sdp, ip, port) {
  if (!ip) return sdp;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const out = [];
  let section = [];
  const flush = () => {
    const components = new Set();
    let last = -1;
    let listed = false;
    section.forEach((line, i) => {
      if (!line.startsWith('a=candidate:')) return;
      last = i;
      const m = CANDIDATE.exec(line);
      if (!m) return;
      components.add(m[1]);
      if (m[2] === ip) listed = true;
    });
    if (last >= 0 && !listed) {
      // Lower priority than real host candidates, so direct LAN paths still win.
      const extra = [...components].map((c) => `a=candidate:pub${c} ${c} udp 1694498815 ${ip} ${port} typ host`);
      section.splice(last + 1, 0, ...extra);
    }
    out.push(...section);
    section = [];
  };
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith('m=')) flush();
    section.push(line);
  }
  flush();
  return out.join(eol);
}

/** True for addresses reachable from the internet (not private, loopback, link-local or CGNAT). */
export function isPublicAddress(address) {
  let ip = String(address ?? '').replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) ip = mapped[1];
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224);
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    return !(lower === '::' || lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || /^ff/.test(lower));
  }
  return false;
}

const v6Prefix = (ip) => {
  // First 64 bits, expanded, e.g. "2001:db8:0:1".
  const [head, tail = ''] = ip.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':');
};

/**
 * Is this viewer outside the server's network? `viewerIp` is the browser's
 * address as the server (or the proxy in front of it) saw it. Viewers who come
 * from the server's own public address are at home, even through a tunnel.
 */
export function isRemoteViewer(viewerIp, { publicIp = null, localAddresses = [] } = {}) {
  const ip = String(viewerIp ?? '').replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, '$1');
  if (!isPublicAddress(ip)) return false;
  if (publicIp && ip === publicIp) return false;
  if (net.isIPv6(ip)) {
    const prefix = v6Prefix(ip);
    if (localAddresses.some((a) => net.isIPv6(a) && isPublicAddress(a) && v6Prefix(a) === prefix)) return false;
  }
  return true;
}

/** The browser's address for a request: from proxy headers if present, else the socket. */
export function viewerAddress(headers, socketAddress) {
  const forwarded = headers['cf-connecting-ip'] ?? String(headers['x-forwarded-for'] ?? '').split(',')[0];
  return (forwarded || '').trim() || socketAddress || '';
}

const ANY_CANDIDATE = /^a=candidate:\S+ \d+ \S+ \d+ (\S+) \d+ typ /i;

/**
 * Drop candidates a viewer outside the network can never reach (private,
 * loopback, VPN-internal). Leaves the SDP alone if that would remove them all.
 */
export function keepPublicCandidates(sdp) {
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);
  const isCandidate = (l) => l.startsWith('a=candidate:');
  const kept = lines.filter((l) => {
    if (!isCandidate(l)) return true;
    const m = ANY_CANDIDATE.exec(l);
    if (!m) return true;
    // Hostnames (from MTX_WEBRTCADDITIONALHOSTS) are kept: they were set on purpose.
    return net.isIP(m[1]) === 0 || isPublicAddress(m[1]);
  });
  return kept.some(isCandidate) ? kept.join(eol) : sdp;
}
