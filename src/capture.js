// Builds the ffmpeg command that reads the capture card and publishes to MediaMTX.

const ENCODERS = ['libx264', 'h264_v4l2m2m', 'h264_vaapi'];

/** @param {import('./config.js').config['capture']} c */
export function ffmpegArgs(c) {
  if (!ENCODERS.includes(c.encoder)) {
    throw new Error(`Unsupported VIDEO_ENCODER "${c.encoder}" (use ${ENCODERS.join(', ')})`);
  }
  const gop = String(c.framerate * 2);
  const audio = Boolean(c.audioDevice);
  const scale = c.outputSize ? `scale=${c.outputSize.replace('x', ':')}` : '';

  const args = [
    '-hide_banner', '-loglevel', 'warning', '-nostdin',
    '-fflags', 'nobuffer', '-flags', 'low_delay',
    // Both inputs are stamped with the same (wall) clock. Otherwise the capture
    // card's video and audio clocks drift apart and ffmpeg holds video back by
    // the difference (often around a second) to keep them interleaved.
    '-use_wallclock_as_timestamps', '1',
    '-f', 'v4l2', '-thread_queue_size', '512',
    '-input_format', c.inputFormat, '-video_size', c.videoSize, '-framerate', String(c.framerate),
    '-i', c.videoDevice,
  ];
  if (audio) {
    args.push('-use_wallclock_as_timestamps', '1', '-f', 'alsa', '-thread_queue_size', '1024', '-ac', '2', '-ar', '48000', '-i', c.audioDevice);
  }
  args.push('-map', '0:v:0');
  if (audio) args.push('-map', '1:a:0');

  switch (c.encoder) {
    case 'libx264':
      args.push(
        '-vf', [scale, 'format=yuv420p'].filter(Boolean).join(','),
        '-c:v', 'libx264', '-preset', c.x264Preset, '-tune', 'zerolatency', '-profile:v', 'baseline',
        '-b:v', c.bitrate, '-maxrate', c.bitrate, '-bufsize', c.bitrate,
        '-g', gop, '-keyint_min', gop, '-bf', '0',
      );
      break;
    case 'h264_v4l2m2m': // Raspberry Pi 4 and other SoCs with a V4L2 mem2mem encoder
      args.push(
        '-vf', [scale, 'format=yuv420p'].filter(Boolean).join(','),
        '-c:v', 'h264_v4l2m2m', '-b:v', c.bitrate, '-g', gop, '-bf', '0',
      );
      break;
    case 'h264_vaapi': { // Intel / AMD GPUs
      const [w, h] = c.outputSize ? c.outputSize.split('x') : [];
      args.push(
        '-vaapi_device', c.vaapiDevice,
        '-vf', ['format=nv12', 'hwupload', w && `scale_vaapi=w=${w}:h=${h}`].filter(Boolean).join(','),
        '-c:v', 'h264_vaapi', '-profile:v', 'constrained_baseline',
        '-b:v', c.bitrate, '-maxrate', c.bitrate, '-g', gop, '-bf', '0',
      );
      break;
    }
  }

  if (audio) {
    // aresample=async smooths ALSA timestamp jitter so audio stays in sync with video.
    args.push('-af', 'aresample=async=1', '-c:a', 'libopus', '-b:a', c.audioBitrate, '-ar', '48000', '-ac', '2',
      '-application', 'lowdelay');
  }

  args.push(...c.extraArgs, '-f', 'rtsp', '-rtsp_transport', 'tcp', c.rtspUrl);
  return args;
}
