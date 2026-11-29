// Client for the Roku External Control Protocol (ECP), port 8060.
// https://developer.roku.com/docs/developer-program/dev-tools/external-control-api.md

import dgram from 'node:dgram';

export const KEYS = [
  'Home', 'Rev', 'Fwd', 'Play', 'Select', 'Left', 'Right', 'Down', 'Up', 'Back',
  'InstantReplay', 'Info', 'Backspace', 'Search', 'Enter', 'FindRemote',
  'VolumeDown', 'VolumeMute', 'VolumeUp', 'PowerOff', 'PowerOn', 'Power',
  'ChannelUp', 'ChannelDown', 'InputTuner', 'InputHDMI1', 'InputHDMI2',
  'InputHDMI3', 'InputHDMI4', 'InputAV1',
];
const KEY_LOOKUP = new Map(KEYS.map((k) => [k.toLowerCase(), k]));

export class RokuError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

/** Normalise a key name; accepts any case, plus `Lit_<char>` for literal characters. */
export function normalizeKey(key) {
  if (typeof key !== 'string' || key.length === 0) return null;
  if (key.startsWith('Lit_')) {
    const ch = key.slice(4);
    return [...ch].length === 1 ? `Lit_${encodeURIComponent(ch)}` : null;
  }
  return KEY_LOOKUP.get(key.toLowerCase()) ?? null;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeXml(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return String.fromCodePoint(code);
    }
    return ENTITIES[e] ?? m;
  });
}

function parseAttrs(s) {
  const attrs = {};
  for (const m of s.matchAll(/([\w-]+)="([^"]*)"/g)) attrs[m[1]] = decodeXml(m[2]);
  return attrs;
}

/** Parse `<app id=".." type=".." version="..">Name</app>` elements. */
export function parseApps(xml) {
  return [...xml.matchAll(/<app\b([^>]*?)(?:\/>|>([^<]*)<\/app>)/g)].map((m) => ({
    ...parseAttrs(m[1]),
    name: decodeXml((m[2] ?? '').trim()),
  }));
}

/** Parse a flat XML document like device-info into { 'kebab-key': value }. */
export function parseFlatXml(xml) {
  const out = {};
  for (const m of xml.matchAll(/<([\w-]+)>([^<]*)<\/\1>/g)) out[m[1]] = decodeXml(m[2]);
  return out;
}

/**
 * The base URL from an SSDP reply, or null. Any device on the LAN can answer, so
 * only accept plain http URLs that point back at the address the reply came from.
 */
export function ssdpLocation(reply, senderAddress) {
  const loc = /^location:\s*(\S+)/im.exec(reply);
  if (!loc) return null;
  let url;
  try { url = new URL(loc[1]); } catch { return null; }
  if (url.protocol !== 'http:' || url.hostname !== senderAddress) return null;
  return url.origin;
}

/** Find Rokus on the LAN via SSDP. Resolves to a list of base URLs. */
export function discover({ timeoutMs = 3000 } = {}) {
  return new Promise((resolve) => {
    const found = new Set();
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const msg = Buffer.from(
      'M-SEARCH * HTTP/1.1\r\n' +
        'HOST: 239.255.255.250:1900\r\n' +
        'MAN: "ssdp:discover"\r\n' +
        'ST: roku:ecp\r\n' +
        'MX: 2\r\n\r\n',
    );
    const done = () => {
      try { socket.close(); } catch { /* already closed */ }
      resolve([...found]);
    };
    socket.on('message', (buf, rinfo) => {
      const base = ssdpLocation(buf.toString(), rinfo.address);
      if (base) found.add(base);
    });
    socket.on('error', done);
    socket.bind(() => {
      socket.send(msg, 1900, '239.255.255.250');
      setTimeout(() => socket.send(msg, 1900, '239.255.255.250'), 500);
    });
    setTimeout(done, timeoutMs);
  });
}

export class Roku {
  constructor({ host = '', timeoutMs = 3000, logger = console } = {}) {
    this.configuredBase = host ? this.#toBase(host) : null;
    this.discoveredBase = null;
    this.timeoutMs = timeoutMs;
    this.logger = logger;
    this.queue = Promise.resolve();
    this.discovering = null;
  }

  #toBase(host) {
    const withScheme = /^https?:\/\//.test(host) ? host : `http://${host}`;
    const url = new URL(withScheme);
    if (!url.port) url.port = '8060';
    return url.origin;
  }

  async baseUrl() {
    if (this.configuredBase) return this.configuredBase;
    if (this.discoveredBase) return this.discoveredBase;
    this.discovering ??= discover({ timeoutMs: 2500 }).finally(() => { this.discovering = null; });
    const found = await this.discovering;
    if (found.length === 0) {
      throw new RokuError('No Roku found on the network. Set ROKU_HOST in .env.', 503);
    }
    if (found.length > 1) {
      this.logger.warn(`Found ${found.length} Rokus (${found.join(', ')}); using ${found[0]}. Set ROKU_HOST to choose.`);
    }
    this.discoveredBase = found[0];
    this.logger.info(`Discovered Roku at ${this.discoveredBase}`);
    return this.discoveredBase;
  }

  async request(method, path, { raw = false } = {}) {
    const base = await this.baseUrl();
    let res;
    try {
      res = await fetch(base + path, { method, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) {
      this.discoveredBase = null; // the Roku may have moved; rediscover next time
      throw new RokuError(`Roku at ${base} is unreachable: ${err.cause?.code ?? err.message}`, 504);
    }
    if (res.status === 403) {
      throw new RokuError(
        'Roku refused the command (403). On the Roku, set Settings > System > Advanced system settings > ' +
          'Control by mobile apps > Network access to "Default" or "Permissive".',
        403,
      );
    }
    if (!res.ok) throw new RokuError(`Roku returned ${res.status} for ${method} ${path}`, 502);
    return raw ? res : res.text();
  }

  /** Run commands one at a time so key sequences arrive in order. */
  #enqueue(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  async #key(action, key) {
    const k = normalizeKey(key);
    if (!k) throw new RokuError(`Unknown key "${key}"`, 400);
    await this.#enqueue(() => this.request('POST', `/${action}/${k}`));
    return k;
  }

  keypress(key) { return this.#key('keypress', key); }
  keydown(key) { return this.#key('keydown', key); }
  keyup(key) { return this.#key('keyup', key); }

  /** Type a string using Lit_ keypresses. */
  async typeText(text) {
    const chars = [...text];
    if (chars.length === 0) return 0;
    return this.#enqueue(async () => {
      for (const ch of chars) await this.request('POST', `/keypress/Lit_${encodeURIComponent(ch)}`);
      return chars.length;
    });
  }

  async launch(appId, params = {}) {
    if (!/^[\w.-]+$/.test(String(appId))) throw new RokuError('Invalid app id', 400);
    const qs = new URLSearchParams(params).toString();
    return this.#enqueue(() => this.request('POST', `/launch/${appId}${qs ? `?${qs}` : ''}`));
  }

  async apps() {
    return parseApps(await this.request('GET', '/query/apps'));
  }

  async activeApp() {
    const xml = await this.request('GET', '/query/active-app');
    const [app] = parseApps(xml);
    return app ?? null;
  }

  async deviceInfo() {
    return parseFlatXml(await this.request('GET', '/query/device-info'));
  }

  async icon(appId) {
    if (!/^[\w.-]+$/.test(String(appId))) throw new RokuError('Invalid app id', 400);
    return this.request('GET', `/query/icon/${appId}`, { raw: true });
  }
}
