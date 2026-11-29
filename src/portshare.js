// Share one TCP port between the HTTP server and WebRTC-over-TCP (ICE-TCP).
//
// HTTP requests start with an ASCII method name (GET, POST, ...). ICE-TCP
// connections (RFC 6544) start with a 2-byte length prefix followed by a STUN
// message, so their first byte is a small binary value. We peek at the first
// byte of each connection and either hand it to the HTTP server or pipe it to
// MediaMTX's ICE-TCP listener on localhost.

import net from 'node:net';

import { FrameReader, bindingRequestUsername, frame, rewriteMappedAddress } from './stun.js';

/** True if the first byte of a connection looks like the start of an HTTP method. */
export function isHttpStart(byte) {
  return byte >= 0x41 && byte <= 0x5a; // 'A'..'Z'
}

/**
 * @param {import('node:http').Server} httpServer  not listening; connections are handed to it
 * @param {{ host: string, port: number } | null} iceTcpTarget  where to forward ICE-TCP, or null to disable
 */
export function createSharedPortServer(httpServer, iceTcpTarget) {
  return net.createServer((socket) => {
    socket.setNoDelay(true);
    socket.on('error', () => socket.destroy());
    // Drop connections that never send anything.
    socket.setTimeout(10_000, () => socket.destroy());

    socket.once('data', (chunk) => {
      socket.pause();
      socket.setTimeout(0);

      if (!iceTcpTarget || isHttpStart(chunk[0])) {
        socket.unshift(chunk);
        httpServer.emit('connection', socket);
        process.nextTick(() => socket.resume());
        return;
      }

      forwardIceTcp(socket, chunk, iceTcpTarget);
    });
  });
}

// ICE credentials per session, learned from the WHEP offer/answer, keyed by MediaMTX's ufrag.
const sessions = new Map();
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_SESSIONS = 500;

// Forwarded connections aren't behind HTTP auth, so bound what they can hold open.
const MAX_ICE_TCP_CONNECTIONS = 64;
const ICE_TCP_IDLE_MS = 60_000; // live sessions send ICE keepalives every few seconds
let iceTcpConnections = 0;

/** Remember a session's ICE passwords so forwarded STUN responses can be re-signed. */
export function registerIceSession(offerSdp, answerSdp) {
  const attr = (sdp, name) => new RegExp(`^a=${name}:(\\S+)`, 'm').exec(sdp)?.[1];
  const serverUfrag = attr(answerSdp, 'ice-ufrag');
  const serverPwd = attr(answerSdp, 'ice-pwd');
  if (!serverUfrag || !serverPwd) return;
  const now = Date.now();
  for (const [k, v] of sessions) if (v.expires < now) sessions.delete(k);
  while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value); // oldest first
  sessions.set(serverUfrag, { serverPwd, clientPwd: attr(offerSdp, 'ice-pwd'), expires: now + SESSION_TTL_MS });
}

/**
 * Pipe an ICE-TCP connection to MediaMTX, rewriting the mapped address in STUN
 * binding responses so neither side notices the forwarding: the browser is told
 * its real address, and MediaMTX is told its own listener address.
 */
function forwardIceTcp(socket, firstChunk, target) {
  if (iceTcpConnections >= MAX_ICE_TCP_CONNECTIONS) return socket.destroy();
  iceTcpConnections++;
  const upstream = net.connect(target.port, target.host);
  upstream.setNoDelay(true);
  upstream.on('error', () => socket.destroy());
  upstream.on('close', () => socket.destroy());
  socket.on('close', () => {
    iceTcpConnections--;
    upstream.destroy();
  });
  socket.setTimeout(ICE_TCP_IDLE_MS, () => socket.destroy());

  let creds = null;
  const fromClient = new FrameReader((pkt) => {
    if (!creds) {
      const username = bindingRequestUsername(pkt);
      if (username) creds = sessions.get(username.split(':')[0]) ?? null;
    }
    const out = creds ? rewriteMappedAddress(pkt, target.host, target.port, creds.clientPwd) : pkt;
    upstream.write(frame(out));
  });
  const fromServer = new FrameReader((pkt) => {
    const out = creds ? rewriteMappedAddress(pkt, socket.remoteAddress, socket.remotePort, creds.serverPwd) : pkt;
    socket.write(frame(out));
  });

  fromClient.push(firstChunk);
  socket.on('data', (d) => fromClient.push(d));
  upstream.on('data', (d) => fromServer.push(d));
  socket.resume();
}

/**
 * Fix MediaMTX's WebRTC-over-TCP candidates so browsers can use the shared port.
 *
 * MediaMTX listens for ICE-TCP on localhost only, so it advertises one passive
 * TCP candidate: 127.0.0.1 on the internal port. We replace it with one TCP
 * candidate per address MediaMTX advertises for UDP, all on the public port.
 * Connections to any of them arrive at our shared port and are forwarded to
 * MediaMTX, which matches them to the session by ICE username.
 */
export function fixTcpCandidates(sdp, internalPort, publicPort) {
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const out = [];
  let section = [];
  const flush = () => {
    out.push(...fixSection(section, internalPort, publicPort));
    section = [];
  };
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith('m=')) flush();
    section.push(line);
  }
  flush();
  return out.join(eol);
}

const CANDIDATE = /^a=candidate:(\S+) (\d+) (udp|tcp) (\d+) (\S+) (\d+) typ host(.*)$/i;

function fixSection(lines, internalPort, publicPort) {
  const templates = new Map(); // component -> internal TCP passive candidate
  const udpIps = new Map(); // component -> Set of addresses
  const kept = [];
  let insertAt = -1;

  for (const line of lines) {
    const m = CANDIDATE.exec(line);
    const isInternalTcp = m && m[3].toLowerCase() === 'tcp' && Number(m[6]) === internalPort && /tcptype passive/i.test(m[7]);
    if (isInternalTcp) {
      if (!templates.has(m[2])) templates.set(m[2], m);
      continue;
    }
    if (m && m[3].toLowerCase() === 'udp') {
      if (!udpIps.has(m[2])) udpIps.set(m[2], new Set());
      udpIps.get(m[2]).add(m[5]);
    }
    kept.push(line);
    if (line.startsWith('a=candidate:')) insertAt = kept.length;
  }
  if (templates.size === 0) return lines;

  const added = [];
  for (const [component, t] of templates) {
    const ips = new Set([t[5], ...(udpIps.get(component) ?? [])]);
    let i = 0;
    for (const ip of ips) {
      const foundation = `${t[1]}${i++}`.slice(0, 32);
      added.push(`a=candidate:${foundation} ${component} tcp ${t[4]} ${ip} ${publicPort} typ host${t[7]}`);
    }
  }
  if (insertAt < 0) insertAt = kept.at(-1) === '' ? kept.length - 1 : kept.length;
  kept.splice(insertAt, 0, ...added);
  return kept;
}
