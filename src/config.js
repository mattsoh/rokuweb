import path from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function int(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

function bool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(String(value).toLowerCase());
}

export const config = {
  root,
  port: int(env.PORT, 8070),
  host: env.HOST || '0.0.0.0',

  // Roku address, e.g. "192.168.1.50" or "192.168.1.50:8060".
  // Leave empty to auto-discover via SSDP (requires host networking).
  rokuHost: (env.ROKU_HOST || '').trim(),
  rokuTimeoutMs: int(env.ROKU_TIMEOUT_MS, 3000),

  // HTTP basic auth. Leave AUTH_PASSWORD empty to disable (LAN-only use).
  authUser: env.AUTH_USER || 'roku',
  authPassword: env.AUTH_PASSWORD || '',

  // Optional video relay through Cloudflare Realtime TURN (see src/turn.js).
  // Enabled when both the key ID and its API token are set.
  turn: {
    keyId: (env.TURN_KEY_ID || '').trim(),
    apiToken: (env.TURN_KEY_API_TOKEN || '').trim(),
    // Lifetime of the credentials browsers get; Cloudflare's maximum is 48 hours.
    ttlSeconds: Math.min(int(env.TURN_CREDENTIAL_TTL, 86400), 172800),
    // STUN server used to learn this server's public IP.
    stunServer: env.TURN_STUN_SERVER || 'stun.cloudflare.com:3478',
  },

  // Run MediaMTX and ffmpeg as child processes. Disable to run only the web app
  // (e.g. during development, or with an external media server).
  manageMedia: bool(env.MANAGE_MEDIA, true),
  mediamtxBin: env.MEDIAMTX_BIN || 'mediamtx',
  mediamtxConfig: env.MEDIAMTX_CONFIG || path.join(root, 'mediamtx.yml'),
  mediamtxWebrtcUrl: (env.MEDIAMTX_WEBRTC_URL || 'http://127.0.0.1:8889').replace(/\/$/, ''),
  mediamtxApiUrl: (env.MEDIAMTX_API_URL || 'http://127.0.0.1:9997').replace(/\/$/, ''),
  streamPath: env.STREAM_PATH || 'roku',
  // Internal (localhost) port MediaMTX listens on for WebRTC-over-TCP; reached via PORT.
  iceTcpPort: int(env.ICE_TCP_INTERNAL_PORT, 8188),

  capture: {
    ffmpegBin: env.FFMPEG_BIN || 'ffmpeg',
    videoDevice: env.VIDEO_DEVICE || '/dev/video0',
    inputFormat: env.VIDEO_INPUT_FORMAT || 'mjpeg',
    videoSize: env.VIDEO_SIZE || '1920x1080',
    framerate: int(env.FRAMERATE, 30),
    outputSize: env.OUTPUT_SIZE || '',
    encoder: env.VIDEO_ENCODER || 'libx264',
    bitrate: env.VIDEO_BITRATE || '6M',
    x264Preset: env.X264_PRESET || 'ultrafast',
    vaapiDevice: env.VAAPI_DEVICE || '/dev/dri/renderD128',
    audioDevice: env.AUDIO_DEVICE || '',
    audioBitrate: env.AUDIO_BITRATE || '128k',
    extraArgs: (env.EXTRA_FFMPEG_ARGS || '').split(/\s+/).filter(Boolean),
    rtspUrl: env.RTSP_URL || `rtsp://127.0.0.1:8554/${env.STREAM_PATH || 'roku'}`,
  },
};
