# Hosting the introducer

`bumblebee introduce` serves the page and helps two devices find each other. With it on a public address, two phones can send
files to each other with nothing installed and no computer running.

**It never sees files.** They go directly from device to device over the local network, encrypted. The server passes on a few
small messages while two devices connect: device names, room names and connection details. It keeps them in memory
only and stores nothing.

The browser also sends it a cookie, which says only whether that device had a PIN for direct transfers and whether it was connected
with other devices, never which. The server doesn't use it or write it down.

It also delivers the page, and a changed page could do anything with the files. So people have to trust whoever runs it.

At home, `bumblebee serve` introduces devices too, and they find each other by themselves. `bumblebee introduce` works there as well, for when
nothing should be saved on the computer; the devices then connect with the code that shows after
choosing files.

## GitHub Pages: only the page

There is also a version of the page that needs no introducer: people connect two devices with two QR codes, see
[docs/protocol.md](protocol.md#introductions-by-hand). Any web server can deliver it, because it is only files. `npm run build:pages` puts them in
`web/dist-pages`, made for the path `/bumblebee/`.

[pages.yml](../.github/workflows/pages.yml) publishes it on GitHub Pages after every push to `main`. Switch that on once: **Settings → Pages →
Source: GitHub Actions**, then run the workflow by hand or push. Until then the workflow only says that it is off. In a fork with another name,
change `base` in `web/vite.config.ts`.

- A reload or a lost connection means connecting again with two codes.
- **Settings** says which commit the page was made from, because the workflow gives it to the build in `PAGE_VERSION`. When the page is opened or
  shown again, it loads its own address once more to see whether a newer version is there.
- Everything on `<name>.github.io` is one site to browsers. Other pages that you publish there can read what this one stores, such as
  the pieces of unfinished transfers. When a phone's camera app opens a code in a new tab that belongs to another one, that code is stored too. It is deleted
  as soon as the other tab takes it, when the new tab is closed, or after 2 minutes. If the browser ends that tab before, it stays until the page
  is opened again, but is not accepted any more.
- GitHub Pages can't send the header that keeps a page out of frames, so inside another site this page doesn't start and only offers a link to
  itself.

## You need https

Without it, browsers warn about the page and switch off some features, such as saving into a folder you choose. So: a container
host that gives you https, or your own machine with Caddy in front.

It needs very little: one small instance, no disk, no database. **Run exactly one instance.** Devices connected to different
instances don't see each other.

## On a container host

Any host that builds a `Dockerfile` and allows WebSockets will do.

- Source: this repository, with its `Dockerfile`. It listens on port **8080**.
- Extra argument (often called "command" or "args"): `--trust-proxy`, because these hosts put a proxy in front.
- Instances: 1, not scaling. If the host puts idle apps to sleep, the first visit takes a moment.
- Health check: `GET /api/info`.
- WebSocket or idle timeout: as long as the host allows.

## On your own machine, with Caddy

Point a domain at the machine and open ports 80 and 443.

```bash
git clone https://github.com/ArnabChatterjee20k/bumblebee
cd bumblebee
docker build -t bumblebee .
docker run -d --name bumblebee --restart unless-stopped -p 127.0.0.1:8080:8080 bumblebee --trust-proxy
```

`/etc/caddy/Caddyfile`:

```
send.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

`sudo systemctl reload caddy`, and open `https://send.example.com`. Caddy gets the certificate and handles WebSockets by itself.

Without Docker, run `bumblebee introduce --port 8080 --bind 127.0.0.1 --trust-proxy` from a systemd service.

## `--trust-proxy`

Devices with the same public address are shown to each other as nearby. Behind a proxy, all connections seem to come from the
proxy. `--trust-proxy` takes the address from the `X-Forwarded-For` header instead.

- **Behind a proxy: use it.** Otherwise everybody in the world looks like they are on the same network, and strangers show
  up as nearby.
- **Without a proxy: never.** Anyone could write that header and appear to be on your network.

When the header is missing or makes no sense, the device is not shown as nearby to anyone. Connecting with a code or link still
works.

## Other proxies

A proxy must:

- pass on the original `Host` header. Otherwise devices never see each other: introductions are refused when `Host` differs from
  the address in the browser;
- set `X-Forwarded-For` to the visitor's address, with or without the port;
- pass WebSockets on, and keep them open. Something is sent every 10 seconds, so a time limit of a minute without traffic is fine.

Caddy does all of this by itself. nginx needs to be told:

```nginx
location / {
	proxy_pass http://127.0.0.1:8080;
	proxy_http_version 1.1;
	proxy_set_header Host $http_host;
	proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
	proxy_set_header Upgrade $http_upgrade;
	proxy_set_header Connection "upgrade";
}
```

## Good to know

- Some mobile providers and offices put many people behind one public address. They may see each other's device names under
  nearby. Nothing is received without the other person accepting it.
- Both devices have to be able to reach each other: usually the same Wi-Fi, or one on the hotspot of the
  other, and not a guest network that separates its users.
- When a first try fails, the page asks for the camera. It records nothing: browsers only tell a page the address of the device when it may
  use the camera, and on a hotspot that can be the only way.
- Chrome may ask whether the site may reach devices on your local network. That is needed: allow it.
- Android 17 and newer can keep a browser from nearby devices without a question. Then both devices only say that they could not reach each
  other. Allow it at Settings > Apps > Chrome (or the browser you use) > Permissions > **Nearby devices**, and reload the page.
- macOS 15 and newer can do the same. Turn on the browser at System Settings > Privacy & Security > **Local Network**, then quit and
  reopen it. Safari doesn't need this.

## Check that it works

```bash
curl https://send.example.com/api/info
```

should answer with `"mode":"introducer"`. Then open the page on two phones on the same Wi-Fi: they should see each other within a few
seconds.
