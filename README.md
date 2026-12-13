# ProofPipe

Local-network photo, file, and text bridge between phone and PC — zero cloud dependencies, zero external database builds, and sub-second LAN delivery.

## Architecture

| Component | Location | Role |
|---|---|---|
| **Server** | [`server.js`](server.js), [`server/`](server/) | Fastify HTTP/HTTPS server, built-in `node:sqlite` (WAL mode) persistence, `sharp` thumbnailing, SSE `/events` hub, and streaming/chunked file transfers (`<= 1 GB`). |
| **Desktop Workbench** | [`public/index.html`](public/index.html), [`public/app.js`](public/app.js), [`public/style.css`](public/style.css) | Served at `/`: capture gallery with lightbox & rotation, Shared Files queue, bi-directional Messages & Clipboard dock, System Settings, What's New, and LAN QR pairing. |
| **Phone Capture PWA** | [`public/phone.html`](public/phone.html), [`public/phone.js`](public/phone.js), [`public/phone-viewer.js`](public/phone-viewer.js), [`public/phone-files.js`](public/phone-files.js) | Served at `/phone`: camera shutter, gallery & file uploads, fullscreen zoom/rotate viewer, Web Share Target (`/share`), and IndexedDB offline outbox (`sw.js`). |
| **Chromium Extension** | [`extension/`](extension/) | Manifest V3 auto-paste relay, floating Liquid Glass drag tray, context-menu text send, and Quick Send popup (links, visible tab screenshots, and files). |
| **Daemon & Tray** | [`scripts/daemon.js`](scripts/daemon.js), [`scripts/tray.cs`](scripts/tray.cs), [`scripts/tray.ps1`](scripts/tray.ps1), [`ProofPipe.vbs`](ProofPipe.vbs), [`ProofPipe.bat`](ProofPipe.bat) | Detached background service CLI, OS autostart integration, and native Windows system tray host. |

## Quick Start

Requires **Node.js 22+** (uses built-in `node:sqlite`).

```bash
npm ci
npm start
```

1. Open `http://localhost:8787` to launch the desktop workbench.
2. Scan the pairing QR code with your phone to open `http://<lan-ip>:8787/phone`.
3. *(Optional)* Load `extension/` as an unpacked extension in `chrome://extensions` (Developer Mode) to enable automatic paste into browser chats and the floating drag tray.

### Windows Tray & Background Daemon

* **Silent tray + workbench**: Double-click `ProofPipe.vbs` (or `ProofPipe.bat`). Pass `--autostart` or `--tray-only` to start in the tray without opening a browser tab.
* **Foreground terminal**: Run `ProofPipe.bat --console`.
* **Cross-platform CLI**:

```bash
npm run daemon -- start     # Start detached background server
npm run daemon -- status    # Show PID, URLs, and phone/capture stats
npm run daemon -- stop      # Graceful shutdown via /api/shutdown
npm run daemon -- logs      # Tail recent server logs
npm run daemon -- autostart enable
```

### Optional HTTPS Mode

To enable secure-context browser features on LAN phones (such as clipboard image writes and PWA install prompts):

```bash
npm run gen-cert
```

This generates `data/key.pem` and `data/cert.pem` using `openssl`; restarting ProofPipe switches both `/` and `/phone` to `https://` automatically.

## Scripts

| Command | Purpose |
|---|---|
| `npm start` | Start the server (preloads `scripts/threadpool.cjs` to set `UV_THREADPOOL_SIZE=16`). |
| `npm run daemon -- <cmd>` | Manage background daemon, logs, tray, and login autostart. |
| `npm test` | Run all automated test suites (`node --test "test/*.test.js"`). |
| `npm run lint` | Run ESLint across server, web UIs, extension, dev tools, and tests. |
| `npm run icons` | Regenerate PNG app and extension icons from `public/icons/scan-line.svg`. |
| `npm run gen-cert` | Generate self-signed LAN TLS certificates in `data/`. |
| `node dev/ext-tray-probe.mjs` | End-to-end CDP drag-and-drop and auto-paste verification in Chrome. |

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8787` | Listen port for HTTP (or HTTPS when `data/key.pem` and `data/cert.pem` exist). |
| `PP_DATA` | `./data` | Root directory for `proofpipe.db`, `settings.json`, media, files, and logs. |
| `PP_MAX_STORE_MB` | `500` | Default capture auto-cleanup threshold in MB before Settings override. |
| `PP_MAX_FILES_MB` | `2000` | Default Shared Files storage cap in MB for eviction sweeps. |
| `PP_MAX_FILE_MB` | `1024` | Maximum single file upload size in MB for `/api/files`. |
| `PP_RATE_CAPACITY` | `120` | Token-bucket burst capacity for photo uploads. |
| `PP_RATE_REFILL_PER_MIN` | `240` | Token-bucket refill rate per minute for photo uploads. |
| `PP_FILE_RATE_CAPACITY` | `60` | Token-bucket burst capacity for file transfers. |
| `PP_FILE_RATE_REFILL_PER_MIN` | `60` | Token-bucket refill rate per minute for file transfers. |
| `PP_OPEN_BROWSER` | `0` | Set to `1` to open the desktop workbench automatically once listening. |
| `PP_EXTENSION_ID` | *(from `extension/manifest.json`)* | Optional 32-char extension ID override for CSRF origin pinning. |
| `PP_LOG` | *(unset)* | Set to `1`, `debug`, or `trace` for verbose request logging. |
| `UV_THREADPOOL_SIZE` | `16` | Libuv threadpool size used by `sharp` and file I/O. |

## Documentation

* [API.md](API.md) — HTTP & SSE wire contract (verified by `test/api-docs.test.js`)
* [CONVENTIONS.md](CONVENTIONS.md) — Repository layout, architectural rules, and versioning
* [PITFALLS.md](PITFALLS.md) — Platform, SQLite, and Chromium MV3 gotchas
* [CHANGELOG.md](CHANGELOG.md) — Release history
* [LICENSE](LICENSE) — MIT License
