// Minimal STUN (RFC 5389) helpers for making the ICE-TCP forwarder transparent.
//
// When we forward a WebRTC-over-TCP connection to MediaMTX, MediaMTX sees every
// browser as 127.0.0.1 and reports that address back in its STUN responses
// (XOR-MAPPED-ADDRESS), and the browser reports the public port back to
// MediaMTX. Those mismatches make ICE fail. We rewrite the mapped address in
// binding responses to what each side would have seen on a direct connection,
// then re-sign the message (MESSAGE-INTEGRITY, FINGERPRINT) with the ICE
// password, which we learn from the SDP offer/answer.

import { createHmac } from 'node:crypto';
import net from 'node:net';
import zlib from 'node:zlib';

const MAGIC = 0x2112a442;
const ATTR_USERNAME = 0x0006;
const ATTR_MESSAGE_INTEGRITY = 0x0008;
const ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const ATTR_FINGERPRINT = 0x8028;
const BINDING_REQUEST = 0x0001;
const BINDING_SUCCESS = 0x0101;
const FINGERPRINT_XOR = 0x5354554e;

export function isStun(buf) {
  return buf.length >= 20 && (buf[0] & 0xc0) === 0 && buf.readUInt32BE(4) === MAGIC && buf.readUInt16BE(2) + 20 === buf.length;
}

/** Split a STUN message into header fields and raw attributes (raw includes padding). */
export function parseStun(buf) {
  if (!isStun(buf)) return null;
  const attrs = [];
  let off = 20;
  while (off + 4 <= buf.length) {
    const type = buf.readUInt16BE(off);
    const len = buf.readUInt16BE(off + 2);
    const padded = (len + 3) & ~3;
    if (off + 4 + padded > buf.length) return null;
    attrs.push({ type, value: buf.subarray(off + 4, off + 4 + len), raw: buf.subarray(off, off + 4 + padded) });
    off += 4 + padded;
  }
  return { type: buf.readUInt16BE(0), tid: buf.subarray(8, 20), attrs };
}

/** The USERNAME attribute of a binding request ("<receiver ufrag>:<sender ufrag>"), if any. */
export function bindingRequestUsername(buf) {
  const msg = parseStun(buf);
  if (!msg || msg.type !== BINDING_REQUEST) return null;
  return msg.attrs.find((a) => a.type === ATTR_USERNAME)?.value.toString('utf8') ?? null;
}

export function decodeXorMappedAddress(value, tid) {
  const family = value[1];
  const port = value.readUInt16BE(2) ^ (MAGIC >>> 16);
  const key = Buffer.concat([Buffer.alloc(4), tid]);
  key.writeUInt32BE(MAGIC, 0);
  const len = family === 1 ? 4 : 16;
  const addr = Buffer.alloc(len);
  for (let i = 0; i < len; i++) addr[i] = value[4 + i] ^ key[i];
  const ip = family === 1 ? [...addr].join('.') : addr.toString('hex').match(/.{4}/g).join(':');
  return { ip: net.isIP(ip) === 6 ? new URL(`http://[${ip}]`).hostname.slice(1, -1) : ip, port };
}

export function encodeXorMappedAddress(ip, port, tid) {
  ip = ip.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, '$1'); // IPv4-mapped IPv6 -> IPv4
  const v4 = net.isIPv4(ip);
  let addr;
  if (v4) {
    addr = Buffer.from(ip.split('.').map(Number));
  } else {
    // Expand IPv6 (handles "::").
    const [head, tail = ''] = ip.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    const groups = ip.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
    addr = Buffer.alloc(16);
    groups.forEach((g, i) => addr.writeUInt16BE(parseInt(g, 16), i * 2));
  }
  const key = Buffer.concat([Buffer.alloc(4), tid]);
  key.writeUInt32BE(MAGIC, 0);
  const value = Buffer.alloc(4 + addr.length);
  value[1] = v4 ? 1 : 2;
  value.writeUInt16BE(port ^ (MAGIC >>> 16), 2);
  for (let i = 0; i < addr.length; i++) value[4 + i] = addr[i] ^ key[i];
  const header = Buffer.alloc(4);
  header.writeUInt16BE(ATTR_XOR_MAPPED_ADDRESS, 0);
  header.writeUInt16BE(value.length, 2);
  return Buffer.concat([header, value]);
}

/**
 * If `buf` is a binding success response, replace its XOR-MAPPED-ADDRESS with
 * ip:port and re-sign it with `password`. Anything else is returned unchanged.
 */
export function rewriteMappedAddress(buf, ip, port, password) {
  const msg = parseStun(buf);
  if (!msg || msg.type !== BINDING_SUCCESS) return buf;
  const xma = msg.attrs.find((a) => a.type === ATTR_XOR_MAPPED_ADDRESS);
  if (!xma) return buf;
  const hasIntegrity = msg.attrs.some((a) => a.type === ATTR_MESSAGE_INTEGRITY);
  if (hasIntegrity && password == null) return buf; // can't re-sign; leave it alone
  const hasFingerprint = msg.attrs.some((a) => a.type === ATTR_FINGERPRINT);

  // Attributes before MESSAGE-INTEGRITY / FINGERPRINT, with the address swapped.
  const body = [];
  for (const a of msg.attrs) {
    if (a.type === ATTR_MESSAGE_INTEGRITY || a.type === ATTR_FINGERPRINT) break;
    body.push(a.type === ATTR_XOR_MAPPED_ADDRESS ? encodeXorMappedAddress(ip, port, msg.tid) : a.raw);
  }
  let out = Buffer.concat(body);
  const header = Buffer.from(buf.subarray(0, 20));

  if (hasIntegrity) {
    header.writeUInt16BE(out.length + 24, 2);
    const mac = createHmac('sha1', password).update(header).update(out).digest();
    const attr = Buffer.alloc(24);
    attr.writeUInt16BE(ATTR_MESSAGE_INTEGRITY, 0);
    attr.writeUInt16BE(20, 2);
    mac.copy(attr, 4);
    out = Buffer.concat([out, attr]);
  }
  if (hasFingerprint) {
    header.writeUInt16BE(out.length + 8, 2);
    const crc = (zlib.crc32(Buffer.concat([header, out])) ^ FINGERPRINT_XOR) >>> 0;
    const attr = Buffer.alloc(8);
    attr.writeUInt16BE(ATTR_FINGERPRINT, 0);
    attr.writeUInt16BE(4, 2);
    attr.writeUInt32BE(crc, 4);
    out = Buffer.concat([out, attr]);
  }
  header.writeUInt16BE(out.length, 2);
  return Buffer.concat([header, out]);
}

/** Splits an RFC 4571 stream (2-byte length prefix per packet) into packets. */
export class FrameReader {
  constructor(onPacket) {
    this.onPacket = onPacket;
    this.buf = Buffer.alloc(0);
  }

  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 2) {
      const len = this.buf.readUInt16BE(0);
      if (this.buf.length < 2 + len) break;
      this.onPacket(this.buf.subarray(2, 2 + len));
      this.buf = this.buf.subarray(2 + len);
    }
  }
}

export function frame(packet) {
  const len = Buffer.alloc(2);
  len.writeUInt16BE(packet.length, 0);
  return Buffer.concat([len, packet]);
}
