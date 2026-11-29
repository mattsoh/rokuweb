import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { Roku, normalizeKey, parseApps, parseFlatXml } from '../src/roku.js';

test('normalizeKey accepts known keys case-insensitively', () => {
  assert.equal(normalizeKey('home'), 'Home');
  assert.equal(normalizeKey('VOLUMEUP'), 'VolumeUp');
  assert.equal(normalizeKey('nope'), null);
  assert.equal(normalizeKey(''), null);
});

test('normalizeKey URL-encodes single literal characters', () => {
  assert.equal(normalizeKey('Lit_a'), 'Lit_a');
  assert.equal(normalizeKey('Lit_ '), 'Lit_%20');
  assert.equal(normalizeKey('Lit_é'), 'Lit_%C3%A9');
  assert.equal(normalizeKey('Lit_ab'), null);
});

test('parseApps handles attributes, entities and self-closing tags', () => {
  const xml = `<?xml version="1.0"?><apps>
    <app id="12" type="appl" version="5.1.0">Netflix</app>
    <app id="2213" subtype="rsga" type="appl" version="1.0">Roku Media Player &amp; Co</app>
    <app id="tvinput.hdmi1" type="tvin"/>
  </apps>`;
  assert.deepEqual(parseApps(xml), [
    { id: '12', type: 'appl', version: '5.1.0', name: 'Netflix' },
    { id: '2213', subtype: 'rsga', type: 'appl', version: '1.0', name: 'Roku Media Player & Co' },
    { id: 'tvinput.hdmi1', type: 'tvin', name: '' },
  ]);
});

test('parseFlatXml reads device-info style documents', () => {
  const info = parseFlatXml('<device-info><model-name>Roku Stick</model-name><power-mode>PowerOn</power-mode></device-info>');
  assert.equal(info['model-name'], 'Roku Stick');
  assert.equal(info['power-mode'], 'PowerOn');
});

// --- Against a fake ECP server --------------------------------------------

const received = [];
let mode = 'ok';
const fake = http.createServer((req, res) => {
  received.push(`${req.method} ${req.url}`);
  if (mode === 'forbidden') return res.writeHead(403).end();
  // Respond out of order to prove the client serialises commands.
  setTimeout(() => res.writeHead(200).end(), req.url.includes('Up') ? 30 : 0);
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const roku = new Roku({ host: `127.0.0.1:${fake.address().port}`, logger: { info() {}, warn() {} } });
after(() => fake.close());

test('key commands are sent in order', async () => {
  received.length = 0;
  await Promise.all([roku.keypress('Up'), roku.keypress('down'), roku.keydown('Fwd'), roku.keyup('Fwd')]);
  assert.deepEqual(received, ['POST /keypress/Up', 'POST /keypress/Down', 'POST /keydown/Fwd', 'POST /keyup/Fwd']);
});

test('typeText sends one Lit_ keypress per character', async () => {
  received.length = 0;
  assert.equal(await roku.typeText('a b'), 3);
  assert.deepEqual(received, ['POST /keypress/Lit_a', 'POST /keypress/Lit_%20', 'POST /keypress/Lit_b']);
});

test('launch passes deep-link params', async () => {
  received.length = 0;
  await roku.launch('12', { contentId: 'abc', mediaType: 'movie' });
  assert.deepEqual(received, ['POST /launch/12?contentId=abc&mediaType=movie']);
});

test('unknown keys are rejected without contacting the Roku', async () => {
  received.length = 0;
  await assert.rejects(roku.keypress('Explode'), { status: 400 });
  assert.equal(received.length, 0);
});

test('403 explains how to enable network control', async () => {
  mode = 'forbidden';
  try {
    await assert.rejects(roku.keypress('Home'), (err) => err.status === 403 && /Control by mobile apps/.test(err.message));
  } finally {
    mode = 'ok';
  }
});

test('SSDP replies must point back at the device that sent them', async () => {
  const { ssdpLocation } = await import('../src/roku.js');
  const reply = (loc) => `HTTP/1.1 200 OK\r\nST: roku:ecp\r\nLOCATION: ${loc}\r\n\r\n`;
  assert.equal(ssdpLocation(reply('http://192.0.2.5:8060/'), '192.0.2.5'), 'http://192.0.2.5:8060');
  assert.equal(ssdpLocation(reply('http://127.0.0.1:9997/'), '192.0.2.5'), null); // points elsewhere
  assert.equal(ssdpLocation(reply('https://192.0.2.5:8060/'), '192.0.2.5'), null);
  assert.equal(ssdpLocation(reply('http://192.0.2.5:8060/evil/path'), '192.0.2.5'), 'http://192.0.2.5:8060');
  assert.equal(ssdpLocation(reply('not a url'), '192.0.2.5'), null);
});
