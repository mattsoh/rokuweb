# rokuweb: one container with the web app, MediaMTX (WebRTC) and ffmpeg (capture).
# The Node app supervises MediaMTX and ffmpeg as child processes.

FROM bluenviron/mediamtx:1.21.4 AS mediamtx

FROM node:24-alpine

# ffmpeg (x264, opus, v4l2, alsa), device tools, VAAPI drivers for optional
# Intel/AMD hardware encoding, and tini as PID 1.
RUN apk add --no-cache ffmpeg v4l-utils alsa-utils mesa-va-gallium tini \
 && if [ "$(apk --print-arch)" = "x86_64" ]; then apk add --no-cache intel-media-driver; fi

COPY --from=mediamtx /mediamtx /usr/local/bin/mediamtx
COPY bin/detect /usr/local/bin/detect

ENV NODE_ENV=production \
    PORT=8070
WORKDIR /app

# No npm dependencies; copy the source only.
COPY package.json mediamtx.yml ./
COPY src ./src
COPY public ./public

# Runs as root so it can open the capture card's video and sound devices,
# whose group IDs differ between host distributions.
EXPOSE 8070/tcp 8070/udp

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" >/dev/null || exit 1

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "src/server.js"]
