import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';

import { createSharedPortServer, isHttpStart, fixTcpCandidates } from '../src/portshare.js';
import { FrameReader, frame } from '../src/stun.js';

test('isHttpStart recognises HTTP methods and rejects ICE-TCP framing', () => {
  for (const m of ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD', 'PUT']) assert.ok(isHttpStart(m.charCodeAt(0)));
  assert.ok(!isHttpStart(0x00)); // 2-byte length prefix of a STUN message
  assert.ok(!isHttpStart(0x16)); // TLS
});

test('fixTcpCandidates adds a TCP candidate on the public port for every advertised address', () => {
  const sdp = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'a=candidate:11 1 udp 2130706431 192.0.2.10 8070 typ host ufrag abc generation 0',
    'a=candidate:12 1 udp 2130706431 10.0.0.5 8070 typ host ufrag abc generation 0',
    'a=candidate:99 1 tcp 1671430143 127.0.0.1 8188 typ host tcptype passive ufrag abc generation 0',
    'a=end-of-candidates',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=candidate:11 1 udp 2130706431 192.0.2.10 8070 typ host ufrag abc generation 0',
    'a=candidate:99 1 tcp 1671430143 127.0.0.1 8188 typ host tcptype passive ufrag abc generation 0',
    '',
  ].join('\r\n');
  assert.equal(fixTcpCandidates(sdp, 8188, 8070), [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'a=candidate:11 1 udp 2130706431 192.0.2.10 8070 typ host ufrag abc generation 0',
    'a=candidate:12 1 udp 2130706431 10.0.0.5 8070 typ host ufrag abc generation 0',
    'a=candidate:990 1 tcp 1671430143 127.0.0.1 8070 typ host tcptype passive ufrag abc generation 0',
    'a=candidate:991 1 tcp 1671430143 192.0.2.10 8070 typ host tcptype passive ufrag abc generation 0',
    'a=candidate:992 1 tcp 1671430143 10.0.0.5 8070 typ host tcptype passive ufrag abc generation 0',
    'a=end-of-candidates',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=candidate:11 1 udp 2130706431 192.0.2.10 8070 typ host ufrag abc generation 0',
    'a=candidate:990 1 tcp 1671430143 127.0.0.1 8070 typ host tcptype passive ufrag abc generation 0',
    'a=candidate:991 1 tcp 1671430143 192.0.2.10 8070 typ host tcptype passive ufrag abc generation 0',
    '',
  ].join('\r\n'));
});

test('fixTcpCandidates leaves SDPs without internal TCP candidates alone', () => {
  const sdp = 'v=0\r\nm=video 9 X 96\r\na=candidate:1 1 udp 1 1.2.3.4 8070 typ host\r\n';
  assert.equal(fixTcpCandidates(sdp, 8188, 8070), sdp);
});

// Shared port in front of a real HTTP server and a fake ICE-TCP echo server.
const httpServer = http.createServer((req, res) => res.end(`hello ${req.method} ${req.url}`));
// Fake ICE-TCP server: echoes each RFC 4571 frame back with an "echo:" prefix.
const ice = net.createServer((s) => {
  const reader = new FrameReader((p) => s.write(frame(Buffer.concat([Buffer.from('echo:'), p]))));
  s.on('data', (d) => reader.push(d));
});
await new Promise((r) => ice.listen(0, '127.0.0.1', r));
const front = createSharedPortServer(httpServer, { host: '127.0.0.1', port: ice.address().port });
await new Promise((r) => front.listen(0, '127.0.0.1', r));
const port = front.address().port;
after(() => { front.close(); ice.close(); });

test('HTTP requests on the shared port reach the HTTP server', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/api/x?y=1`, { method: 'POST', body: 'data' });
  assert.equal(await res.text(), 'hello POST /api/x?y=1');
  // Keep-alive: a second request over the same agent still works.
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/again`)).text(), 'hello GET /again');
});

test('binary (ICE-TCP) connections on the shared port are forwarded frame by frame', async () => {
  const replies = await new Promise((resolve, reject) => {
    const got = [];
    const s = net.connect(port, '127.0.0.1', () => {
      // Two frames, the second split across writes.
      s.write(Buffer.concat([frame(Buffer.from([1, 2, 3])), frame(Buffer.from('ab')).subarray(0, 3)]));
      setTimeout(() => s.write(Buffer.from('b')), 20);
    });
    const reader = new FrameReader((p) => { got.push(p.toString('latin1')); if (got.length === 2) { s.destroy(); resolve(got); } });
    s.on('data', (d) => reader.push(d));
    s.on('error', reject);
    setTimeout(() => reject(new Error('timeout')), 2000);
  });
  assert.deepEqual(replies, ['echo:\x01\x02\x03', 'echo:ab']);
});
