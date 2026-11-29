import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import zlib from 'node:zlib';

import {
  FrameReader, bindingRequestUsername, decodeXorMappedAddress, frame, parseStun, rewriteMappedAddress,
} from '../src/stun.js';

// RFC 5769 section 2.2: sample IPv4 binding response, password "VOkJxbRl1RmTxUk/WvJxBt",
// mapped address 192.0.2.1:32853.
const PASSWORD = 'VOkJxbRl1RmTxUk/WvJxBt';
const RFC5769_IPV4_RESPONSE = Buffer.from(
  '0101003c2112a442b7e7a701bc34d686fa87dfae' +
  '8022000b7465737420766563746f7220' +
  '00200008' + '0001a147e112a643' +
  '00080014' + '2b91f599fd9e90c38c7489f92af9ba53f06be7d7' +
  '80280004' + 'c07d4c96',
  'hex',
);

function mappedAddress(buf) {
  const msg = parseStun(buf);
  return decodeXorMappedAddress(msg.attrs.find((a) => a.type === 0x0020).value, msg.tid);
}

/** Independently verify MESSAGE-INTEGRITY and FINGERPRINT. */
function verify(buf, password) {
  const msg = parseStun(buf);
  const miIndex = msg.attrs.findIndex((a) => a.type === 0x0008);
  const before = Buffer.concat(msg.attrs.slice(0, miIndex).map((a) => a.raw));
  const header = Buffer.from(buf.subarray(0, 20));
  header.writeUInt16BE(before.length + 24, 2);
  const mac = createHmac('sha1', password).update(header).update(before).digest();
  assert.deepEqual(msg.attrs[miIndex].value, mac, 'MESSAGE-INTEGRITY');
  const fp = msg.attrs.at(-1);
  assert.equal(fp.type, 0x8028);
  const crc = (zlib.crc32(buf.subarray(0, buf.length - 8)) ^ 0x5354554e) >>> 0;
  assert.equal(fp.value.readUInt32BE(0), crc, 'FINGERPRINT');
}

test('decodes the RFC 5769 mapped address', () => {
  assert.deepEqual(mappedAddress(RFC5769_IPV4_RESPONSE), { ip: '192.0.2.1', port: 32853 });
});

test('re-signing with the same address reproduces the RFC 5769 vector byte for byte', () => {
  assert.deepEqual(rewriteMappedAddress(RFC5769_IPV4_RESPONSE, '192.0.2.1', 32853, PASSWORD), RFC5769_IPV4_RESPONSE);
});

test('rewrites the mapped address and re-signs (IPv4, IPv4-mapped and IPv6)', () => {
  for (const [ip, expected] of [['198.51.100.7', '198.51.100.7'], ['::ffff:10.0.0.7', '10.0.0.7'], ['2001:db8::1', '2001:db8::1']]) {
    const out = rewriteMappedAddress(RFC5769_IPV4_RESPONSE, ip, 57295, PASSWORD);
    assert.deepEqual(mappedAddress(out), { ip: expected, port: 57295 });
    verify(out, PASSWORD);
  }
});

test('leaves non-responses, non-STUN data and unsigned-without-password messages alone', () => {
  const request = Buffer.from(RFC5769_IPV4_RESPONSE);
  request.writeUInt16BE(0x0001, 0);
  assert.equal(rewriteMappedAddress(request, '10.0.0.1', 1, PASSWORD), request);
  const dtls = Buffer.from('16fefd0000000000000000', 'hex');
  assert.equal(rewriteMappedAddress(dtls, '10.0.0.1', 1, PASSWORD), dtls);
  assert.equal(rewriteMappedAddress(RFC5769_IPV4_RESPONSE, '10.0.0.1', 1, undefined), RFC5769_IPV4_RESPONSE);
});

test('reads the USERNAME of a binding request', () => {
  const user = Buffer.from('srvufrag:cliufrag');
  const attr = Buffer.alloc(4 + 20);
  attr.writeUInt16BE(0x0006, 0);
  attr.writeUInt16BE(user.length, 2);
  user.copy(attr, 4);
  const header = Buffer.alloc(20);
  header.writeUInt16BE(0x0001, 0);
  header.writeUInt16BE(attr.length, 2);
  header.writeUInt32BE(0x2112a442, 4);
  assert.equal(bindingRequestUsername(Buffer.concat([header, attr])), 'srvufrag:cliufrag');
  assert.equal(bindingRequestUsername(RFC5769_IPV4_RESPONSE), null);
});

test('FrameReader reassembles RFC 4571 frames split across chunks', () => {
  const packets = [];
  const reader = new FrameReader((p) => packets.push(p.toString()));
  const stream = Buffer.concat([frame(Buffer.from('hello')), frame(Buffer.from('')), frame(Buffer.from('world!'))]);
  for (let i = 0; i < stream.length; i += 3) reader.push(stream.subarray(i, i + 3));
  assert.deepEqual(packets, ['hello', '', 'world!']);
});
