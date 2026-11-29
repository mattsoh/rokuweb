import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ffmpegArgs } from '../src/capture.js';

const base = {
  videoDevice: '/dev/video0',
  inputFormat: 'mjpeg',
  videoSize: '1280x720',
  framerate: 30,
  outputSize: '',
  encoder: 'libx264',
  bitrate: '4M',
  x264Preset: 'ultrafast',
  vaapiDevice: '/dev/dri/renderD128',
  audioDevice: '',
  audioBitrate: '128k',
  extraArgs: [],
  rtspUrl: 'rtsp://127.0.0.1:8554/roku',
};

const after = (args, flag) => args[args.indexOf(flag) + 1];

test('video only: libx264, no audio input, publishes over RTSP/TCP', () => {
  const args = ffmpegArgs(base);
  assert.equal(after(args, '-c:v'), 'libx264');
  assert.equal(after(args, '-g'), '60');
  assert.equal(after(args, '-bf'), '0');
  assert.ok(!args.includes('alsa'));
  assert.ok(!args.includes('-c:a'));
  assert.deepEqual(args.slice(-5), ['-f', 'rtsp', '-rtsp_transport', 'tcp', 'rtsp://127.0.0.1:8554/roku']);
});

test('audio device adds an ALSA input and Opus encoding', () => {
  const args = ffmpegArgs({ ...base, audioDevice: 'hw:CARD=MS2109,DEV=0' });
  assert.equal(after(args, 'alsa') === '-thread_queue_size', true);
  assert.ok(args.includes('hw:CARD=MS2109,DEV=0'));
  assert.equal(after(args, '-c:a'), 'libopus');
  assert.deepEqual(args.filter((a, i) => args[i - 1] === '-map'), ['0:v:0', '1:a:0']);
});

test('output size scales before encoding', () => {
  assert.equal(after(ffmpegArgs({ ...base, outputSize: '960x540' }), '-vf'), 'scale=960:540,format=yuv420p');
  const vaapi = ffmpegArgs({ ...base, encoder: 'h264_vaapi', outputSize: '960x540' });
  assert.equal(after(vaapi, '-vf'), 'format=nv12,hwupload,scale_vaapi=w=960:h=540');
});

test('Pi hardware encoder', () => {
  assert.equal(after(ffmpegArgs({ ...base, encoder: 'h264_v4l2m2m' }), '-c:v'), 'h264_v4l2m2m');
});

test('extra args go right before the output', () => {
  const args = ffmpegArgs({ ...base, extraArgs: ['-threads', '2'] });
  assert.deepEqual(args.slice(-7, -5), ['-threads', '2']);
});

test('unknown encoder is a config error', () => {
  assert.throws(() => ffmpegArgs({ ...base, encoder: 'nvenc' }), /Unsupported VIDEO_ENCODER/);
});

test('video and audio inputs share the wall clock (avoids ffmpeg holding video back)', () => {
  const args = ffmpegArgs({ ...base, audioDevice: 'hw:CARD=X,DEV=0' });
  const inputs = args.reduce((acc, a, i) => (a === '-i' ? [...acc, i] : acc), []);
  assert.equal(inputs.length, 2);
  let from = 0;
  for (const i of inputs) {
    const opts = args.slice(from, i);
    assert.ok(opts.includes('-use_wallclock_as_timestamps'), `input ${args[i + 1]} should use wallclock timestamps`);
    from = i + 2;
  }
});
