// Roku Web Remote: WHEP (WebRTC) player + ECP remote control.

const $ = (sel) => document.querySelector(sel);
const video = $('#video');
const overlay = $('#overlay');
const overlayText = $('#overlay-text');
const toastEl = $('#toast');

// ---------------------------------------------------------------------------
// UI helpers

let toastTimer;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 4000);
}

function setOverlay(text, { spinner = true } = {}) {
  if (!text) {
    overlay.hidden = true;
    return;
  }
  overlay.hidden = false;
  overlayText.textContent = text;
  overlay.toggleAttribute('data-static', !spinner);
}

function setChip(id, state, title) {
  const el = $(id);
  el.dataset.state = state;
  if (title) el.title = title;
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (!res.ok) throw new Error(data?.error || `${res.status} ${res.statusText}`);
  return data;
}

// ---------------------------------------------------------------------------
// Remote control. Commands are sent one at a time so they stay in order.

let chain = Promise.resolve();
const latencyEl = $('#latency');

function send(action, key) {
  chain = chain.then(async () => {
    const t0 = performance.now();
    try {
      await api('POST', `/api/${action}/${encodeURIComponent(key)}`);
      latencyEl.textContent = `remote ${Math.round(performance.now() - t0)} ms`;
    } catch (err) {
      toast(err.message);
    }
  });
  return chain;
}
const press = (key) => send('keypress', key);

function sendText(text) {
  chain = chain.then(() => api('POST', '/api/text', { text }).catch((err) => toast(err.message)));
}

// Buttons. Arrow buttons repeat while held.
for (const btn of document.querySelectorAll('[data-key]')) {
  const key = btn.dataset.key;
  if (btn.hasAttribute('data-repeat')) {
    let delay, interval;
    const stop = () => {
      clearTimeout(delay);
      clearInterval(interval);
      btn.classList.remove('pressed');
    };
    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      btn.classList.add('pressed');
      press(key);
      delay = setTimeout(() => { interval = setInterval(() => press(key), 150); }, 400);
    });
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) btn.addEventListener(ev, stop);
    // Keyboard activation (Enter/Space on a focused button) has detail === 0.
    btn.addEventListener('click', (e) => { if (e.detail === 0) press(key); });
  } else {
    btn.addEventListener('click', () => press(key));
  }
}

// Keyboard shortcuts (anywhere except text fields).
const KEYMAP = {
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  Enter: 'Select', Backspace: 'Back', Escape: 'Back',
  h: 'Home', H: 'Home', ' ': 'Play', i: 'InstantReplay', I: 'InstantReplay',
  '*': 'Info', s: 'Search', S: 'Search', ',': 'Rev', '<': 'Rev', '.': 'Fwd', '>': 'Fwd',
};
document.addEventListener('keydown', (e) => {
  const t = e.target;
  if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t.isContentEditable) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (t instanceof HTMLButtonElement && (e.key === 'Enter' || e.key === ' ')) return;
  if (e.key === 'f' || e.key === 'F') return toggleFullscreen();
  if (e.key === 'm' || e.key === 'M') return toggleMute();
  if (e.key === 'r' || e.key === 'R') return toggleRemote();
  if (e.key === 'Escape' && document.fullscreenElement) return; // let the browser exit fullscreen
  const key = KEYMAP[e.key];
  if (!key) return;
  e.preventDefault();
  press(key);
});

// Live typing box: characters go to the Roku as you type.
const typer = $('#typer');
let composing = false;
typer.addEventListener('compositionstart', () => { composing = true; });
typer.addEventListener('compositionend', () => { composing = false; flushTyper(); });
typer.addEventListener('input', () => { if (!composing) flushTyper(); });
typer.addEventListener('keydown', (e) => {
  if (composing) return;
  if (e.key === 'Backspace' && typer.value === '') { e.preventDefault(); press('Backspace'); }
  else if (e.key === 'Enter') { e.preventDefault(); press('Enter'); }
  else if (e.key === 'Escape') { typer.blur(); }
});
function flushTyper() {
  const text = typer.value;
  typer.value = '';
  if (text) sendText(text);
}

// ---------------------------------------------------------------------------
// Apps

async function loadApps() {
  const grid = $('#app-grid');
  try {
    const { apps } = await api('GET', '/api/apps');
    grid.replaceChildren();
    for (const app of apps.filter((a) => a.type === 'appl')) {
      const b = document.createElement('button');
      b.title = app.name;
      const img = document.createElement('img');
      img.src = `/api/apps/${encodeURIComponent(app.id)}/icon`;
      img.alt = app.name;
      img.loading = 'lazy';
      img.onerror = () => { b.textContent = app.name; };
      b.append(img);
      b.addEventListener('click', () => api('POST', `/api/launch/${encodeURIComponent(app.id)}`).catch((e) => toast(e.message)));
      grid.append(b);
    }
    if (!grid.children.length) grid.innerHTML = '<p class="muted">No apps installed.</p>';
    return true;
  } catch (err) {
    grid.innerHTML = '';
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = `Couldn't load apps: ${err.message}`;
    grid.append(p);
    return false;
  }
}

// ---------------------------------------------------------------------------
// WebRTC player (WHEP via the app's signalling proxy)

const WHEP_URL = '/api/stream/whep';
let pc = null;
let sessionUrl = null;
let retryTimer = null;
let connecting = false;
let streamReady = null;

function parseIceServers(res) {
  const link = res.headers.get('link');
  if (!link) return [];
  return link.split(', ').flatMap((part) => {
    const m = /^<(.+?)>; rel="ice-server"(?:; username="(.*?)"; credential="(.*?)"; credential-type="password")?/i.exec(part);
    if (!m) return [];
    const server = { urls: [m[1]] };
    if (m[2]) Object.assign(server, { username: JSON.parse(`"${m[2]}"`), credential: JSON.parse(`"${m[3]}"`) });
    return [server];
  });
}

// The offer is sent in one piece, so wait for candidates first: until gathering
// completes, or (when a relay is offered) shortly after the first relay
// candidate, since the remaining relay URLs can take seconds to time out.
function waitForIce(peer, { hasRelay = false, timeoutMs = hasRelay ? 4000 : 2000 } = {}) {
  if (peer.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, timeoutMs);
    peer.addEventListener('icegatheringstatechange', () => {
      if (peer.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
    });
    if (hasRelay) {
      let seen = false;
      peer.addEventListener('icecandidate', (e) => {
        if (seen || !e.candidate || !/ typ relay/.test(e.candidate.candidate)) return;
        seen = true;
        setTimeout(() => { clearTimeout(t); resolve(); }, 150);
      });
    }
  });
}

function teardown() {
  if (sessionUrl) fetch(sessionUrl, { method: 'DELETE' }).catch(() => {});
  sessionUrl = null;
  if (pc) { pc.ontrack = null; pc.onconnectionstatechange = null; pc.close(); }
  pc = null;
}

function scheduleReconnect(ms = 3000) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connect, ms);
}

async function connect() {
  if (connecting) return;
  connecting = true;
  clearTimeout(retryTimer);
  teardown();
  setOverlay('Connecting…');
  setChip('#chip-stream', 'warn', 'Connecting to video…');

  try {
    let iceServers = [];
    try {
      iceServers = parseIceServers(await fetch(WHEP_URL, { method: 'OPTIONS' }));
    } catch { /* optional */ }

    const peer = new RTCPeerConnection({ iceServers });
    pc = peer;
    peer.addTransceiver('video', { direction: 'recvonly' });
    peer.addTransceiver('audio', { direction: 'recvonly' });

    const stream = new MediaStream();
    peer.ontrack = (e) => {
      stream.addTrack(e.track);
      // Ask the browser for the smallest playout buffer it will allow.
      if ('jitterBufferTarget' in e.receiver) e.receiver.jitterBufferTarget = 0;
      else if ('playoutDelayHint' in e.receiver) e.receiver.playoutDelayHint = 0;
      if (video.srcObject !== stream) video.srcObject = stream;
    };

    let disconnectTimer;
    peer.onconnectionstatechange = () => {
      if (pc !== peer) return;
      const s = peer.connectionState;
      clearTimeout(disconnectTimer);
      if (s === 'connected') {
        setChip('#chip-stream', 'ok', 'Video connected');
      } else if (s === 'failed') {
        setChip('#chip-stream', 'bad', 'Video connection failed');
        setOverlay("Couldn't reach the media server over WebRTC. Retrying…");
        scheduleReconnect();
      } else if (s === 'disconnected') {
        disconnectTimer = setTimeout(() => { if (pc === peer) scheduleReconnect(0); }, 3000);
      }
    };

    await peer.setLocalDescription(await peer.createOffer());
    await waitForIce(peer, { hasRelay: iceServers.some((s) => s.username) });

    const res = await fetch(WHEP_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/sdp' },
      body: peer.localDescription.sdp,
    });
    if (res.status === 404 || res.status === 400) {
      // MediaMTX answers 404 when nothing is publishing yet.
      teardown();
      setChip('#chip-stream', 'bad', 'No video from the capture card');
      setOverlay(captureProblem || 'No video signal. Waiting for the capture card…', { spinner: false });
      scheduleReconnect(2000);
      return;
    }
    if (res.status !== 201) throw new Error(`WHEP ${res.status}: ${await res.text()}`);
    sessionUrl = res.headers.get('location');
    await peer.setRemoteDescription({ type: 'answer', sdp: await res.text() });
  } catch (err) {
    console.error(err);
    teardown();
    setChip('#chip-stream', 'bad', err.message);
    setOverlay('Video unavailable. Retrying…', { spinner: false });
    scheduleReconnect(5000);
  } finally {
    connecting = false;
  }
}

video.addEventListener('playing', () => setOverlay(null));
video.addEventListener('waiting', () => setOverlay('Buffering…'));

// The video is display-only: no context menu, dragging or selection.
const stage = $('#stage');
for (const ev of ['contextmenu', 'dragstart', 'selectstart', 'dblclick']) {
  stage.addEventListener(ev, (e) => e.preventDefault());
}

// ---------------------------------------------------------------------------
// Player controls

const unmuteBtn = $('#btn-unmute');
function toggleMute() {
  video.muted = !video.muted;
  unmuteBtn.innerHTML = video.muted ? '🔇 <span>Unmute</span>' : '🔊 <span>Mute</span>';
  if (!video.muted) video.play().catch(() => {});
}
unmuteBtn.addEventListener('click', toggleMute);

// Fullscreen the whole page (not just the video) so the remote stays available.
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => {});
  else video.webkitEnterFullscreen?.(); // iOS Safari
}
$('#btn-fullscreen').addEventListener('click', toggleFullscreen);
$('#btn-reconnect').addEventListener('click', () => connect());

// ---------------------------------------------------------------------------
// Remote panel (hidden by default; choice remembered per browser)

const app = $('#app');
const remoteBtn = $('#btn-remote');
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
};

function setRemote(open) {
  app.dataset.remote = open ? 'open' : 'closed';
  remoteBtn.setAttribute('aria-expanded', String(open));
  store.set('rokuweb.remote', open ? 'open' : 'closed');
  if (!open && app.querySelector('.remote').contains(document.activeElement)) document.activeElement.blur();
}
function toggleRemote() {
  setRemote(app.dataset.remote !== 'open');
}
remoteBtn.addEventListener('click', () => setRemote(true));
$('#btn-remote-close').addEventListener('click', () => setRemote(false));

const shortcutsBtn = $('#btn-shortcuts');
const shortcuts = $('#shortcuts');
shortcutsBtn.addEventListener('click', () => {
  shortcuts.hidden = !shortcuts.hidden;
  shortcutsBtn.setAttribute('aria-expanded', String(!shortcuts.hidden));
});
document.addEventListener('pointerdown', (e) => {
  if (!shortcuts.hidden && !shortcuts.contains(e.target) && e.target !== shortcutsBtn) {
    shortcuts.hidden = true;
    shortcutsBtn.setAttribute('aria-expanded', 'false');
  }
});
setRemote(store.get('rokuweb.remote') === 'open');

// ---------------------------------------------------------------------------
// Auto-hide the top bar and cursor when the mouse is idle over the video

const hud = $('#hud');
let idleTimer;
function wake() {
  delete app.dataset.idle;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    // Stay visible while hovering the bar or while there's a status message.
    if (hud.matches(':hover') || !overlay.hidden) return wake();
    app.dataset.idle = '';
  }, 3000);
}
for (const ev of ['pointermove', 'pointerdown']) document.addEventListener(ev, wake, { passive: true });
wake();

// ---------------------------------------------------------------------------
// Status polling

let appsLoaded = false;
let captureProblem = null;
async function pollStatus() {
  try {
    const s = await api('GET', '/api/status');
    $('#ecp-notice').hidden = !s.roku.reachable || s.roku.controllable !== false;
    if (s.roku.reachable) {
      const desc = `${s.roku.name} (${s.roku.model ?? 'Roku'}) — ${s.roku.powerMode ?? ''}`;
      if (s.roku.controllable === false) setChip('#chip-roku', 'warn', `${desc}: network control is "${s.roku.ecpSetting}"`);
      else setChip('#chip-roku', 'ok', desc);
      $('#device-name').textContent = s.roku.name;
      document.title = `${s.roku.name} · Roku Web Remote`;
      if (!appsLoaded) appsLoaded = await loadApps();
    } else {
      setChip('#chip-roku', 'bad', s.roku.error);
    }

    const ready = Boolean(s.stream?.ready);
    const cap = s.services?.capture;
    captureProblem = cap && cap.state !== 'running' && cap.message ? `Capture: ${cap.message}` : null;
    if (!ready && captureProblem && (!pc || pc.connectionState !== 'connected')) {
      setOverlay(captureProblem, { spinner: false });
    }
    if (!s.stream?.online) {
      setChip('#chip-stream', 'bad', `Media server offline: ${s.stream?.error ?? ''}`);
    }
    // Stream just came up and we're not connected: connect now rather than waiting for the retry timer.
    if (ready && streamReady === false && (!pc || pc.connectionState !== 'connected')) connect();
    streamReady = ready;
  } catch (err) {
    setChip('#chip-roku', 'bad', err.message);
  }
}

pollStatus();
setInterval(pollStatus, 5000);
connect();
