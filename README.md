# rokuweb

Watch and control a Roku from your browser. The Roku stick plugs into a server
through a USB HDMI capture card; the server streams the screen to the browser
and sends remote presses to the Roku over your network.

```
Roku stick ──HDMI──▶ capture card ──USB──▶ server ──▶ browser (port 8070)
     └──────── Wi-Fi (remote commands) ────────┘
```

## Requirements

- A Linux server with Docker (a Raspberry Pi 4 works well). rokuweb has to run
  on this machine, the one the capture card is plugged into
- A USB HDMI capture card
- The Roku on the same network as the server, with
  *Settings → System → Advanced system settings → Control by mobile apps → Network access* set to **Default**

## Setup

```sh
git clone <repo> rokuweb && cd rokuweb
make setup     # creates .env
make devices   # shows your capture card's device path, formats and audio device
nano .env      # fill in what make devices showed
make up
```

Open `http://<server-ip>:8070`. It restarts automatically on boot.

### Without make

With Docker Compose:

```sh
cp .env.example .env
docker compose run --rm --build rokuweb detect   # list capture devices
nano .env
docker compose up -d --build
docker compose logs -f                           # optional: watch the logs
```

With plain Docker:

```sh
cp .env.example .env
docker build -t rokuweb .
docker run --rm -v /dev:/dev --device-cgroup-rule='c 81:* rmw' --device-cgroup-rule='c 116:* rmw' \
  rokuweb detect                                 # list capture devices
nano .env
docker run -d --name rokuweb --restart unless-stopped --network host \
  -v /dev:/dev --device-cgroup-rule='c 81:* rmw' --device-cgroup-rule='c 116:* rmw' \
  --env-file .env rokuweb
```

`--network host` lets it find the Roku and serve video. `/dev` and the cgroup
rules give it the capture card's video (81) and audio (116) devices.

## Configuration

All settings are environment variables (`.env`, or your platform's environment
settings). The capture devices the server has are listed in the logs at startup.

| Setting | Example | |
|---|---|---|
| `VIDEO_DEVICE` | `/dev/v4l/by-id/usb-<card>-video-index0` | Capture card |
| `VIDEO_SIZE` / `FRAMERATE` | `1920x1080` / `30` | Must be a mode `make devices` lists; `1280x720` is lighter |
| `VIDEO_BITRATE` | `6M` | Use about `4M` for 720p |
| `AUDIO_DEVICE` | `hw:CARD=<card>,DEV=0` | Empty = no audio |
| `VIDEO_ENCODER` | `h264_v4l2m2m` | Pi 4 hardware; `libx264` elsewhere |
| `AUTH_PASSWORD` | | Set this before exposing it outside your network |
| `ROKU_HOST` | `192.168.1.50` | Optional; found automatically |
| `PORT` | `8070` | Web page port |

Restart after changing them (`docker compose up -d`). See `.env.example` for the rest.

## API

```sh
curl -X POST http://server:8070/api/keypress/Home
curl -X POST http://server:8070/api/text -H 'content-type: application/json' -d '{"text":"hello"}'
curl -X POST http://server:8070/api/launch/12      # app id from /api/apps
curl http://server:8070/api/status
```

## Network

rokuweb runs on the server's own network (`network_mode: host`) and serves
everything on port **8070** of that machine: the web page and API over TCP, and
the video over UDP (falling back to TCP on the same port if UDP is blocked).
On your home network that is all you need.

It does not set up domains, HTTPS or access from outside your network. Those are
yours to add, and two things shape how:

- **It can't join a platform's proxy network.** Host networking and Docker
  networks are mutually exclusive, so a platform's "add a domain" feature
  (Dokploy, Coolify, ...) fails with `mutually exclusive network_mode and
  networks`. Deploy it with `docker-compose.yml` as it is, and point your own
  reverse proxy at `http://<server-ip>:8070` if you want a domain or HTTPS.
- **A proxy only carries the page and the remote buttons.** The video goes
  straight from the browser to port 8070 on the server (WebRTC), not through the
  proxy. Viewers outside your network need to reach that port, over a VPN into
  your network or a forwarded port (TCP and UDP). With a forwarded port, set
  `MTX_WEBRTCADDITIONALHOSTS` to the public IP or hostname, and set
  `AUTH_PASSWORD`.

## Troubleshooting

- **Buttons return 403**: the Roku's Network access setting isn't Default (see Requirements).
- **No video**: check `make logs`; the video size or frame rate is usually one the card doesn't support.
- **"Waiting for capture card" although it is plugged in**: the container can't see the server's devices.
  It was started without the `/dev` mount and device rules from `docker-compose.yml`, for example by a
  platform that built only the `Dockerfile`.
- **Page loads but the video never connects**: the browser can't reach port 8070 on the server (see Network).
- **Black screen in some apps**: those apps require HDCP, which capture cards don't support.
