# ProofPipe API Contract

HTTP and Server-Sent Events (SSE) contract between ProofPipe clients (Phone PWA, Chrome extension, and web page) and the local Fastify server. Guarded by `test/api-docs.test.js`.

- **Base URL**: `SCHEME://<lan-ip>:<port>` (default `http://<lan-ip>:8787`, see `GET /api/lan`).
- **Content**: JSON unless noted. Uploads use `multipart/form-data`.
- **CSRF & Rate Limiting**: Mutating requests require a same-origin request or the authorized `chrome-extension://` origin. Mutations are rate-limited per IP by token bucket (`429` indicates the caller should pause ~1.5s).

---

## HTML Shells

### `GET /`
Serves `public/index.html` (the ProofPipe desktop workbench, including the built-in System Settings modal sheet) with `__PP_VERSION__`, `__ASSET_STYLE__`, `__ASSET_SHARED__`, `__ASSET_RELEASES__`, and `__ASSET_APP__` stamped at request time.

### `GET /phone`
Serves `public/phone.html` (the mobile capture PWA shell) with versioned `?v=<hash>` query stamps on `/phone.css`, `/shared.js`, `/phone-viewer.js`, `/phone-files.js`, and `/phone.js`, plus `Cache-Control: no-store`.

---

## Uploads (Photos & Shares)

### `POST /upload`
Store one photo capture (`multipart/form-data`, 21 MB body limit, 20 MB per-file cap, 64 MP pixel limit).
- `source`: `'phone'` | `'pc'` (sent before `photo`)
- `photo`: image file part
- `auto`: optional `'1'`/`'true'` auto-paste flag
- `key`: optional idempotency key (`^[A-Za-z0-9_-]{8,32}$`)

Returns `{ "id": 12, "file": "1717000000000-abc123.jpg", "duplicate": true }`.

### `POST /share`
Web Share Target endpoint (`multipart/form-data`, body limit `maxFileBytes + 8 MB`). Stores shared image parts (excluding SVG) as phone captures, stores all other shared file parts as phone-to-PC Shared Files, and stores shared text/title/url fields as phone-to-PC text entries, then responds with `303` redirect to `/phone?shared=1`.

---

## Captures

### `GET /api/captures?limit=100&before=<id>`
Newest-first keyset-paginated list of stored captures (`limit` clamped to `1..200`, default `100`).

### `GET /api/captures/version`
Lightweight change-detection fingerprint: `{ "n": 87, "latest": 12, "textId": 4, "rev": 1 }`.

### `POST /api/captures/:id/rotate`
Losslessly re-encodes a stored capture rotated clockwise by `{ "deg": 90 | 180 | 270 }` (default `90`), writes a new stored filename and fresh thumbnail, updates SQLite and any `/media/` text links, and broadcasts `capture-updated`. Returns `{ "ok": true, "capture": { ... } }`.

### `DELETE /api/captures`
Delete all captures from SQLite and disk (when called with no body) or a specific set of IDs (`{ "ids": [12, 13] }`). Returns `{ "ok": true, "deleted": 87 }`.

### `DELETE /api/captures/:id`
Delete a single capture by ID. Returns `{ "ok": true }` or `404`.

---

## Files (Arbitrary File Transfer)

### `POST /api/files`
Upload a file (`multipart/form-data`, up to `MAX_FILE_BYTES`). Place `dir` (`'phone'` | `'pc'`) before the file part. Returns the stored file record.

### `POST /api/files/raw`
Zero-overhead raw binary upload (`Content-Type: application/octet-stream`, up to `MAX_FILE_BYTES`). Supply metadata via `X-File-Name` (URI-encoded), optional `X-File-Mime`, and `X-File-Dir` (`'phone'` | `'pc'`). Returns the stored file record.

### `POST /api/files/chunked/init`
Initializes a parallel resumable chunked upload session (`{ "name": string, "size": number, "mime"?: string, "dir"?: "phone"|"pc", "chunkSize"?: number }`). Pre-allocates the staging file on disk and returns `{ "id": "<24-hex>", "uploadId": "<24-hex>", "chunkSize": 8388608, "totalChunks": n, "received": [] }`.

### `PUT /api/files/chunked/:id/:index`
Streams a single binary chunk (`Content-Type: application/octet-stream`) directly to its exact byte offset (`index * chunkSize`) in the staging file. Safe to send in parallel or out of order, and idempotent for retries. Returns `{ "ok": true, "index": n, "receivedCount": count, "totalChunks": total }`.

### `POST /api/files/chunked/:id/complete`
Verifies every chunk has landed, atomically promotes the staging file into `files/`, inserts the SQLite row, hard-links (or clones) phone uploads to the inbox when enabled, and broadcasts `file` over SSE. Returns the stored file record.

### `DELETE /api/files/chunked/:id`
Cancels an in-flight chunked upload session and removes its staging file immediately. Returns `{ "ok": true }`.

### `GET /api/files?limit=20&before=<id>`
Newest-first keyset-paginated list of transferred files (`limit` clamped to `1..200`).

### `GET /api/files/version`
Returns `{ "n": 3, "latest": 3 }`.

### `GET /file/:id`
Streams the stored file uncompressed (`compress: false`, 1 MB read buffer) with HTTP `Range` support (`206 Partial Content`), exact `Content-Length`, `X-Content-Type-Options: nosniff`, and `Content-Disposition`.

### `DELETE /api/files/:id`
Delete a single transferred file by ID (waits for active stream reads to finish). Returns `{ "ok": true }` or `404`.

### `DELETE /api/files`
Delete all transferred files (when called with no body) or a specific set of IDs (`{ "ids": [3, 4] }`). Broadcasts a single coalesced `file-deleted` SSE event.

---

## Texts (Bi-Directional Text & Media Links)

### `POST /api/text`
Store a text message (`{ "body": string, "source": "phone"|"pc", "kind"?: "text"|"media" }`). Trimmed and capped at 10,000 characters. Explicit `kind: "media"` or URLs matching `/media/` are stored with `kind: 'media'` (retained up to 200 rows); plain texts are stored with `kind: 'text'` (retained up to 20 rows).

### `GET /api/text?source=phone|pc&limit=10`
List recent text rows (`limit` clamped to `1..20`, default `10`).

### `DELETE /api/text?source=phone|pc`
Clear text rows (optionally filtered by `source`). Returns `{ "ok": true, "removed": n }`.

### `DELETE /api/text/:id`
Delete a single text row by ID. Returns `{ "ok": true, "removed": 1 }`.

---

## Status, Discovery & Settings

### `GET /api/lan?device=phone&outbox=<n>`
Returns LAN IPv4 addresses, port, and scheme (`{ "ips": [...], "port": 8787, "scheme": "http" }`). When called with `device=phone`, records a phone presence heartbeat and outbox count.

### `GET /api/stats`
Returns server version, capture count and byte usage, capture storage cap, file count/bytes/`cap`/`maxFileBytes`, active media directory, and phone presence status (pass `?include=recent` to also return the 3 most recent arrivals).

### `GET /api/version`
Returns `{ "version": "v1.30.0" }`.

### `POST /api/open-latest`
Broadcasts an `open-latest` event and opens the newest capture on the host PC.

### `POST /api/open`
Loopback-only helper that opens the ProofPipe desktop workbench in the configured browser (`settings.browser`) on the host PC.

### `POST /api/shutdown`
Loopback-only helper used by the background daemon CLI and Windows tray to trigger graceful Fastify/SQLite/lockfile shutdown (`{ "pid"?: number }`).

### `GET /api/settings`
Returns the aggregated server settings bundle (`version`, `autoPaste`, `autoCleanup`, `filesInbox`, `quality`, `storageCap`, `filesCap`, `maxFileBytes`, `retention`, `inboxDir`, `mediaDir`, `browser`).

### `GET /api/autopaste`
Returns `{ "auto": false }`.

### `POST /api/autopaste`
Updates the default auto-paste setting (`{ "auto": boolean }`).

### `GET /api/quality`
Returns `{ "on": false, "level": 80, "maxPixels": 64000000 }`.

### `POST /api/quality`
Updates client compression preferences (`{ "on": boolean, "level": 1..100 }`).

### `GET /api/files-inbox`
Returns `{ "on": true }`.

### `POST /api/files-inbox`
Controls whether phone-uploaded files are automatically copied to the PC inbox directory (`{ "on": boolean }`).

### `GET /api/autocleanup`
Returns `{ "on": false, "cap": 524288000, "used": 178400000 }`.

### `POST /api/autocleanup`
Enables or disables automatic storage cleanup at 80% of the cap (`{ "on": boolean }`).

### `GET /api/storage-cap`
Returns `{ "capMb": 500, "custom": false }`.

### `POST /api/storage-cap`
Sets the capture storage cap in MB (`50..1048576` or `null` for default).

### `GET /api/files-cap`
Returns `{ "capMb": 2000, "custom": false }`.

### `POST /api/files-cap`
Sets the Shared Files storage cap in MB (`100..1048576` or `null` for default) and triggers cleanup if auto-cleanup is enabled.

### `GET /api/retention`
Returns `{ "days": 0 }`.

### `POST /api/retention`
Sets the capture retention window in days (`0..3650`, where `0` disables age-based eviction).

### `GET /api/inbox-dir`
Returns `{ "path": null, "def": ".../data/inbox" }`.

### `POST /api/inbox-dir`
Sets or resets (`null`) the PC file inbox directory path.

### `GET /api/media-dir`
Returns `{ "path": "...", "def": "..." }`.

### `POST /api/media-dir`
Relocates the captures, files, and inbox directories atomically to a new writable absolute path, rolling back on error.

### `GET /api/browsers`
Lists detected browsers on Windows and the active target browser ID.

### `POST /api/browsers`
Selects the target browser ID (`"default"` or a detected browser ID) for auto-paste filtering.

### `POST /api/pick-folder`
Loopback-only Windows helper that opens a native folder picker dialog and returns `{ "path": "..." }` or `{ "cancelled": true }`.

### `POST /api/backup`
Loopback-only Windows helper that checkpoints the SQLite WAL, copies the database under an immediate write transaction, and creates a timestamped backup archive in the specified `{ "dir": "..." }`.

### `GET /qr.png?ip=<lan-ip>`
Generates a PNG QR code encoding `SCHEME://<ip>:<port>/phone` (`Cache-Control: no-store`).

---

## Media Serving & Event Stream

### `GET /media/<stored-name>` and `GET /media/t-<stored-name>`
Streams a stored capture or its WebP/PNG thumbnail with immutable cache headers and HTTP `Range` support (`206`).

### `GET /events`
Server-Sent Events stream (`text/event-stream`). Emits `capture`, `capture-ready`, `capture-updated`, `file`, `file-deleted`, `text`, `deleted`, `settings`, `open-latest`, and `phone` events.