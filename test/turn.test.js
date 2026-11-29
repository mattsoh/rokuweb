import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';

import { encodeXorMappedAddress, parseStun } from '../src/stun.js';
import {
  addPublicCandidate, createPublicIpLookup, createTurnCredentials, iceServerLinks, isPublicAddress, isRemoteViewer,
  keepPublicCandidates, normalizeIceServers, pickIceUrls, queryPublicIp, viewerAddress,
} from '../src/turn.js';

// Shape of Cloudflare's generate-ice-servers response (values made up).
const CLOUDFLARE_RESPONSE = {
  iceServers: [
    { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'] },
    {
      urls: [
        'turn:turn.cloudflare.com:3478?transport=udp',
        'turn:turn.cloudflare.com:53?transport=udp',
        'turns:turn.cloudflare.com:443?transport=tcp',
      ],
      username: 'user123',
      credential: 'secret456',
    },
  ],
};

function fakeFetch(calls, { status = 201, body = CLOUDFLARE_RESPONSE } = {}) {
  return async (url, init) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
}

test('requests credentials from Cloudflare with the key and TTL, and drops port-53 URLs', async () => {
  const calls = [];
  const iceServers = createTurnCredentials({ keyId: 'key1', apiToken: 'tok', ttlSeconds: 600, fetchImpl: fakeFetch(calls) });
  const servers = await iceServers();
  assert.equal(calls[0].url, 'https://rtc.live.cloudflare.com/v1/turn/keys/key1/credentials/generate-ice-servers');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.authorization, 'Bearer tok');
  assert.deepEqual(JSON.parse(calls[0].init.body), { ttl: 600 });
  assert.deepEqual(servers, [
    { urls: ['stun:stun.cloudflare.com:3478'] },
    { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'user123', credential: 'secret456' },
  ]);
});

test('reuses credentials until the reuse window passes, and shares one in-flight request', async () => {
  const calls = [];
  let time = 0;
  const iceServers = createTurnCredentials({ keyId: 'k', apiToken: 't', reuseMs: 1000, fetchImpl: fakeFetch(calls), now: () => time });
  await Promise.all([iceServers(), iceServers()]);
  assert.equal(calls.length, 1);
  time = 999;
  await iceServers();
  assert.equal(calls.length, 1);
  time = 1000;
  await iceServers();
  assert.equal(calls.length, 2);
});

test('a rejected key is an error that names the settings, and is retried only after a pause', async () => {
  const calls = [];
  let time = 0;
  const iceServers = createTurnCredentials({ keyId: 'k', apiToken: 'bad', retryMs: 1000, fetchImpl: fakeFetch(calls, { status: 401 }), now: () => time });
  await assert.rejects(iceServers(), /401.*TURN_KEY_ID/);
  await assert.rejects(iceServers(), /401/);
  assert.equal(calls.length, 1);
  time = 1000;
  await assert.rejects(iceServers(), /401/);
  assert.equal(calls.length, 2);
});

test('Link header entries are what the player parses back', () => {
  const servers = normalizeIceServers(CLOUDFLARE_RESPONSE.iceServers);
  const header = iceServerLinks(servers);
  // Same parsing as parseIceServers() in public/app.js.
  const parsed = header.split(', ').map((part) => {
    const m = /^<(.+?)>; rel="ice-server"(?:; username="(.*?)"; credential="(.*?)"; credential-type="password")?/i.exec(part);
    return m[2] ? { url: m[1], username: JSON.parse(`"${m[2]}"`), credential: JSON.parse(`"${m[3]}"`) } : { url: m[1] };
  });
  assert.deepEqual(parsed, [
    { url: 'stun:stun.cloudflare.com:3478' },
    { url: 'turn:turn.cloudflare.com:3478?transport=udp', username: 'user123', credential: 'secret456' },
    { url: 'turns:turn.cloudflare.com:443?transport=tcp', username: 'user123', credential: 'secret456' },
  ]);
});

const ANSWER = [
  'v=0',
  'm=video 9 UDP/TLS/RTP/SAVPF 96',
  'a=candidate:11 1 udp 2130706431 192.0.2.10 8070 typ host',
  'a=candidate:991 1 tcp 1671430143 192.0.2.10 8070 typ host tcptype passive',
  'a=end-of-candidates',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=mid:1',
  '',
].join('\r\n');

test('adds the public IP as a lower-priority candidate after the existing ones', () => {
  const lines = addPublicCandidate(ANSWER, '203.0.113.7', 8070).split('\r\n');
  assert.deepEqual(lines.slice(2, 6), [
    'a=candidate:11 1 udp 2130706431 192.0.2.10 8070 typ host',
    'a=candidate:991 1 tcp 1671430143 192.0.2.10 8070 typ host tcptype passive',
    'a=candidate:pub1 1 udp 1694498815 203.0.113.7 8070 typ host',
    'a=end-of-candidates',
  ]);
  assert.equal(lines.length, ANSWER.split('\r\n').length + 1); // nothing added to the section without candidates
});

test('leaves the answer alone when the IP is unknown or already listed', () => {
  assert.equal(addPublicCandidate(ANSWER, null, 8070), ANSWER);
  assert.equal(addPublicCandidate(ANSWER, '192.0.2.10', 8070), ANSWER);
});

test('learns the public IP from a STUN server', async () => {
  const server = dgram.createSocket('udp4');
  server.on('message', (buf, rinfo) => {
    const tid = buf.subarray(8, 20);
    const attr = encodeXorMappedAddress('203.0.113.7', 40000, tid);
    const header = Buffer.alloc(20);
    header.writeUInt16BE(0x0101, 0);
    header.writeUInt16BE(attr.length, 2);
    header.writeUInt32BE(0x2112a442, 4);
    tid.copy(header, 8);
    const reply = Buffer.concat([header, attr]);
    assert.ok(parseStun(reply));
    server.send(reply, rinfo.port, rinfo.address);
  });
  await new Promise((r) => server.bind(0, '127.0.0.1', r));
  try {
    assert.equal(await queryPublicIp(`127.0.0.1:${server.address().port}`), '203.0.113.7');
  } finally {
    server.close();
  }
});

test('public IP lookup caches, and falls back to the last known IP on failure', async () => {
  let time = 0;
  let calls = 0;
  let fail = false;
  const errors = [];
  const publicIp = createPublicIpLookup({
    cacheMs: 1000,
    now: () => time,
    onError: (e) => errors.push(e.message),
    query: async () => { calls++; if (fail) throw new Error('no reply'); return '203.0.113.7'; },
  });
  assert.equal(await publicIp(), '203.0.113.7');
  assert.equal(await publicIp(), '203.0.113.7');
  assert.equal(calls, 1);
  time = 2000;
  fail = true;
  assert.equal(await publicIp(), '203.0.113.7');
  assert.deepEqual(errors, ['no reply']);
});

test('hands browsers one URL per kind: STUN, TURN over UDP, TURN over TLS 443', () => {
  const servers = [
    { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:443'] },
    {
      urls: [
        'turn:turn.cloudflare.com:3478?transport=udp', 'turn:turn.cloudflare.com:3478?transport=tcp',
        'turns:turn.cloudflare.com:5349?transport=tcp', 'turn:turn.cloudflare.com:443?transport=udp',
        'turn:turn.cloudflare.com:80?transport=tcp', 'turns:turn.cloudflare.com:443?transport=tcp',
      ],
      username: 'u',
      credential: 'c',
    },
  ];
  assert.deepEqual(pickIceUrls(servers), [
    { urls: ['stun:stun.cloudflare.com:3478'] },
    { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'c' },
  ]);
  // Unrecognised lists are passed through rather than emptied.
  assert.deepEqual(pickIceUrls([{ urls: ['turn:relay.example:3478'] }]), [{ urls: ['turn:relay.example:3478'] }]);
});

test('tells public addresses from private ones', () => {
  for (const ip of ['203.0.113.7', '8.8.8.8', '172.32.0.1', '100.128.0.1', '2001:db8::1', '::ffff:8.8.8.8']) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.130', '172.17.0.1', '172.31.255.1', '100.101.5.5', '169.254.1.1',
    '::1', 'fe80::1', 'fd7a:115c:a1e0::1', '::ffff:192.168.1.5', '', 'not-an-ip', undefined]) {
    assert.equal(isPublicAddress(ip), false, String(ip));
  }
});

test('only viewers outside the network count as remote', () => {
  const home = { publicIp: '203.0.113.7', localAddresses: ['192.168.1.130', '2001:db8:1:2:aaaa::1', 'fe80::1'] };
  assert.equal(isRemoteViewer('192.168.1.20', home), false); // same LAN
  assert.equal(isRemoteViewer('::ffff:192.168.1.20', home), false);
  assert.equal(isRemoteViewer('127.0.0.1', home), false);
  assert.equal(isRemoteViewer('203.0.113.7', home), false); // at home, through a tunnel
  assert.equal(isRemoteViewer('2001:db8:1:2:bbbb::9', home), false); // at home over IPv6 (same /64)
  assert.equal(isRemoteViewer('198.51.100.4', home), true);
  assert.equal(isRemoteViewer('2001:db8:9:9::1', home), true);
  assert.equal(isRemoteViewer('198.51.100.4', {}), true); // public IP unknown: still remote
});

test('reads the viewer address from proxy headers, else the socket', () => {
  assert.equal(viewerAddress({ 'cf-connecting-ip': '198.51.100.4', 'x-forwarded-for': '10.0.0.1' }, '127.0.0.1'), '198.51.100.4');
  assert.equal(viewerAddress({ 'x-forwarded-for': '198.51.100.4, 10.0.0.1' }, '127.0.0.1'), '198.51.100.4');
  assert.equal(viewerAddress({}, '192.168.1.20'), '192.168.1.20');
});

test('remote viewers only get candidates they could reach', () => {
  const sdp = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'a=candidate:1 1 udp 2130706431 127.0.0.1 8070 typ host',
    'a=candidate:2 1 udp 2130706431 192.168.1.130 8070 typ host',
    'a=candidate:3 1 udp 2130706431 172.17.0.1 8070 typ host',
    'a=candidate:4 1 udp 2130706431 2001:db8::5 8070 typ host',
    'a=candidate:5 1 udp 2130706431 fd7a:115c:a1e0::1 8070 typ host',
    'a=candidate:6 1 tcp 1671430143 192.168.1.130 8070 typ host tcptype passive',
    'a=candidate:7 1 udp 2130706431 roku.example.com 8070 typ host',
    'a=end-of-candidates',
    '',
  ].join('\r\n');
  const withPublic = keepPublicCandidates(addPublicCandidate(sdp, '203.0.113.7', 8070));
  assert.deepEqual(withPublic.split('\r\n').filter((l) => l.startsWith('a=candidate')), [
    'a=candidate:4 1 udp 2130706431 2001:db8::5 8070 typ host',
    'a=candidate:7 1 udp 2130706431 roku.example.com 8070 typ host',
    'a=candidate:pub1 1 udp 1694498815 203.0.113.7 8070 typ host',
  ]);
  // If nothing public is known, the answer is left as it was.
  const privateOnly = sdp.split('\r\n').filter((l) => !/2001:db8|example\.com/.test(l)).join('\r\n');
  assert.equal(keepPublicCandidates(privateOnly), privateOnly);
});
