# AGENTS.md — Guidance for Coding Agents

This file supplements the project documentation for coding agents working in the ProofPipe repository.

## Search Tooling

Prefer **ripgrep (`rg`)** when installed on the host system, or scoped `grep -rnE` excluding `node_modules` and `data`.

- Respect `.gitignore` by default and skip generated/runtime directories (`data/`, `node_modules/`).

## Repository Map & Workflow

| Area | Document / Entry |
|---|---|
| Overview, setup, configuration | `README.md` |
| HTTP & SSE wire contract (enforced by `test/api-docs.test.js`) | `API.md` |
| Release history (enforced by `test/pc-ui.test.js`) | `CHANGELOG.md` |
| Chrome drag-payload verification utility | `dev/ext-tray-probe.mjs` |

- **Backend**: `server.js` plus modules in `server/` (`sqlite.js`, `store.js`, `sse.js`, `captures.js`, `files.js`, `text.js`, `settings.js`, `lockfile.js`, `browser.js`, `backup.js`, `cleanup.js`, `mediadir.js`, `ratelimit.js`, `bytes.js`, `util.js`).
- **Web Frontends**: `public/index.html` + `public/shared.js` + `public/releases.js` + `public/app.js` + `public/style.css` (Desktop workbench at `/`) and `public/phone.html` + `public/shared.js` + `public/phone-viewer.js` + `public/phone-files.js` + `public/phone.js` + `public/phone.css` + `public/queue.js` + `public/sw.js` (Mobile capture PWA at `/phone`).
- **Extension**: `extension/` (Chromium Manifest V3 auto-paste, drag-tray, `discovery.js`, `browser-target.js`, `tray-ui.js`, `paste-logic.js`, `files.js`, `toPng.js`, and two-way Quick Send popup).
- **Daemon & Tray Launcher**: `scripts/daemon.js` (cross-platform background CLI), `scripts/tray.cs` (native Windows tray host), `scripts/tray.ps1` (PowerShell fallback), `ProofPipe.vbs`, `ProofPipe.bat`.
- **Tests**: `npm test` (`node --test "test/*.test.js"`), allocating isolated per-suite ports via `pickPort()` in `test/port-ranges.js` and temp `PP_DATA` dirs.
- **Lint**: `npm run lint` (`eslint .`).
- **Runtime**: Node.js 22+. Bump `package.json` version and add `public/releases.js` + `CHANGELOG.md` entries when shipping new features or behavior changes.

## Architectural Invariants

1. **Threadpool Sizing Before Native Imports**: `server.js` sets `process.env.UV_THREADPOOL_SIZE ||= '16'` before dynamically importing `sqlite` and `sharp` (and `npm start` preloads `scripts/threadpool.cjs`). Never move native imports above the `UV_THREADPOOL_SIZE` assignment.
2. **Prepared Statements Only**: All SQLite queries are pre-compiled at startup in `server.js` (`stmts`). Route handlers and sweeps reuse `stmts.*` without runtime `db.prepare()` compilation.
3. **Scoped Body Limits**: Keep the default Fastify `bodyLimit` at 1 MB for JSON routes; declare larger `bodyLimit` values explicitly on upload routes (`/upload`, `/share`, `/api/files`, `/api/files/raw`, `/api/files/chunked/:id/:index`).
4. **Classic Browser & Extension Scripts**: Files in `public/` and `extension/` run directly without a bundler. Cross-file globals (`PPShared`, `PP_RELEASES`, `PPPhoneViewer`, `PPPhoneFiles`, `PPQueue`, `PPDiscovery`, `PPPasteLogic`, `PPBrowserTarget`, `PPFiles`, `PPTrayUI`, `toPng`) are declared in `eslint.config.js`.
5. **Cache-Busted Shell Assets**: `server.js` stamps `__PP_VERSION__`, `__ASSET_APP__`, `__ASSET_STYLE__`, `__ASSET_SHARED__`, `__ASSET_RELEASES__`, and versioned `/phone` `?v=` hashes at request time.
