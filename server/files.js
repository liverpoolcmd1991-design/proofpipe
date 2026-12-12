// server/files.js — generic file transfer (phone ⇄ PC, any file type),
// extracted from server.js: multipart upload (POST /api/files), raw binary
// streaming upload (POST /api/files/raw), parallel resumable chunked uploads
// (/api/files/chunked/*), phone→PC inbox auto-save (hard-link first),
// listing/version/serving routes, and DELETE routes.
//
// Any file type (PDF, ZIP, docs, video, APK…): only size is validated, names
// are sanitized, serving is forced safe (stored-XSS hole closed by rules, not
// trust). Streamed end-to-end with 1 MB highWaterMark so memory stays flat for
// multi-hundred-MB and 1 GB files. Own table/dir/cap/rate bucket — a big
// transfer can never evict photo history or trip the photo rate limiter.
//
// Pure helpers stay in server/util.js: sanitizeDisplayName(), storedExtFor(),
// FILE_INLINE_MIME, fileServeHeaders().
// State governance matches cleanup/mediadir/backup/store: nothing is cached —
// paths() is read fresh (media-dir relocation reassigns the bindings), and the
// file-row deleter + cap sweeper come from the cleanup module.
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { sanitizeDisplayName, storedExtFor, fileServeHeaders, randomToken } from './util.js';
import { rmWithRetry, awaitFileIdle } from './cleanup.js';

// generic file transfers: 1 GB per file at the ROUTE level (captures keep
// their 20 MB global cap). PP_MAX_FILE_MB overrides for tests/sandbox runs.
const MAX_FILE_BYTES = (Number(process.env.PP_MAX_FILE_MB) || 1024) * 1024 * 1024;
const STREAM_HWM = 1024 * 1024; // 1 MB buffers reduce syscalls on heavy LAN transfers

const CHUNK_MIN_BYTES = 256 * 1024;
const CHUNK_MAX_BYTES = 16 * 1024 * 1024;
const CHUNK_DEFAULT_BYTES = 8 * 1024 * 1024;
const CHUNK_SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_SESSIONS_PER_IP = 16;
const MAX_TOTAL_SESSIONS = 64;
const SESSION_ID_RE = /^[a-f0-9]{24}$/;

function decodeHeaderFilename(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'file';
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function registerFiles(app, ctx) {
  const { settings, stmts, db, bytes, notify, csrfSafe, fileBucket, paths, cleanup, streamFile } = ctx;

  function inboxTargetDir() { return settings.inboxDir || paths().inbox; }

  async function saveToInbox(row) {
    const { files: FILES } = paths();
    const inboxDir = inboxTargetDir();
    try { await fsp.mkdir(inboxDir, { recursive: true }); }
    catch (e) { console.error('inbox mkdir:', e?.message || e); return; }
    const src = path.join(FILES, row.file);
    const base = sanitizeDisplayName(row.name).replace(/"/g, '');
    const pickTarget = (suffix) => {
      if (!suffix) return path.join(inboxDir, base);
      const dot = base.lastIndexOf('.');
      return dot > 0
        ? path.join(inboxDir, `${base.slice(0, dot)}-${suffix}${base.slice(dot)}`)
        : path.join(inboxDir, `${base}-${suffix}`);
    };
    let target = pickTarget('');
    for (let n = 2; n < 1000; n++) {
      try { await fsp.access(target); } catch { break; }
      target = pickTarget(String(n));
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // Hard-link first: instant (<1 ms) and zero extra disk usage on same FS.
        await fsp.link(src, target);
        return;
      } catch (e) {
        if (e?.code === 'EEXIST') {
          if (attempt === 2) { console.error('inbox save:', e?.message || e); return; }
          target = pickTarget(`${Date.now() % 1000}-${attempt + 1}`);
          continue;
        }
        // Cross-volume or filesystem without hardlink support: fall back to copy-on-write / copy.
        try {
          await fsp.copyFile(src, target, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
          return;
        } catch (ce) {
          if (ce?.code === 'EEXIST') {
            if (attempt === 2) { console.error('inbox save:', ce?.message || ce); return; }
            target = pickTarget(`${Date.now() % 1000}-${attempt + 1}`);
            continue;
          }
          if (ce?.code === 'ENOTSUP' || ce?.code === 'EINVAL' || ce?.code === 'EOPNOTSUPP') {
            try {
              await fsp.copyFile(src, target, fs.constants.COPYFILE_EXCL);
              return;
            } catch (ce2) {
              if (ce2?.code === 'EEXIST' && attempt < 2) {
                target = pickTarget(`${Date.now() % 1000}-${attempt + 1}`);
                continue;
              }
              console.error('inbox save:', ce2?.message || ce2);
              return;
            }
          }
          console.error('inbox save:', ce?.message || ce);
          return;
        }
      }
    }
  }

  async function finalizeStoredFile({ tmp, name, mime, size, dir }) {
    const { files: FILES } = paths();
    const safeName = sanitizeDisplayName(name);
    const stored = `${Date.now()}-${randomToken()}${storedExtFor(safeName)}`;
    const finalPath = path.join(FILES, stored);
    try {
      await fsp.rename(tmp, finalPath);
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      const err = new Error('failed to store file');
      err.status = 500;
      err.cause = e;
      throw err;
    }
    const safeMime = String(mime || 'application/octet-stream').slice(0, 128);
    const safeDir = dir === 'phone' ? 'phone' : 'pc';
    let info;
    try {
      info = stmts.insertFile.run(safeName, stored, safeMime, size, safeDir);
    } catch (e) {
      await fsp.rm(finalPath, { force: true }).catch(() => {});
      const err = new Error('failed to record file');
      err.status = 500;
      err.cause = e;
      throw err;
    }
    bytes.addFiles(size);
    const row = stmts.getFile.get(info.lastInsertRowid);
    cleanup.runFileCleanup().catch(() => {});
    if (safeDir === 'phone' && settings.filesToInbox) saveToInbox(row).catch(() => {});
    notify('file', { row });
    return row;
  }

  async function storeMultipartFilePart(part, dir = 'pc') {
    const { files: FILES } = paths();
    const name = sanitizeDisplayName(part.filename);
    const tmp = path.join(FILES, `f-tmp-${Date.now()}-${randomToken()}`);
    try {
      await pipeline(part.file, fs.createWriteStream(tmp, { highWaterMark: STREAM_HWM }));
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      const err = new Error('failed to store file');
      err.status = 500;
      err.cause = e;
      throw err;
    }
    if (part.file.truncated) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      const err = new Error('file too large');
      err.status = 413;
      throw err;
    }
    let size = 0;
    try { size = (await fsp.stat(tmp)).size; } catch {}
    if (size > MAX_FILE_BYTES) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      const err = new Error('file too large');
      err.status = 413;
      throw err;
    }
    return finalizeStoredFile({ tmp, name, mime: part.mimetype, size, dir });
  }

  // ---------- Multipart file upload (legacy / curl / simple clients) ----------
  app.post('/api/files', { bodyLimit: MAX_FILE_BYTES + 8 * 1024 * 1024 }, async (req, reply) => {
    if (!csrfSafe(req)) return reply.code(403).send({ error: 'cross-site request blocked' });
    if (!fileBucket.allow(req.ip)) return reply.code(429).send({ error: 'too many files, slow down' });
    let part;
    try {
      part = await req.file({ limits: { fileSize: MAX_FILE_BYTES } });
    } catch (e) {
      try { req.raw.resume(); } catch {}
      if (e && /too large|limit|truncat/i.test(String((e && e.message) || e.code || e)))
        return reply.code(413).send({ error: 'file too large' });
      return reply.code(400).send({ error: 'no file' });
    }
    if (!part) return reply.code(400).send({ error: 'no file' });
    const rawDir = part.fields?.dir;
    const dirVal = typeof rawDir === 'string' ? rawDir : rawDir?.value;
    const rawSource = part.fields?.source;
    const sourceVal = typeof rawSource === 'string' ? rawSource : rawSource?.value;
    const dir = (dirVal === 'phone' || sourceVal === 'phone') ? 'phone' : 'pc';
    try {
      const row = await storeMultipartFilePart(part, dir);
      return reply.send(row);
    } catch (e) {
      try { req.raw.resume(); } catch {}
      if (e?.status !== 413) req.log.error(e?.cause || e);
      return reply.code(e?.status || 500).send({ error: e?.message || 'failed to store file' });
    }
  });

  // ---------- Raw binary single-stream upload (zero multipart framing overhead) ----------
  app.post('/api/files/raw', { bodyLimit: MAX_FILE_BYTES + 64 * 1024 }, async (req, reply) => {
    if (!csrfSafe(req)) return reply.code(403).send({ error: 'cross-site request blocked' });
    if (!fileBucket.allow(req.ip)) return reply.code(429).send({ error: 'too many files, slow down' });
    const stream = req.body;
    if (!stream || typeof stream.pipe !== 'function') {
      return reply.code(400).send({ error: 'expected application/octet-stream body' });
    }
    const declaredLen = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_FILE_BYTES) {
      try { stream.resume(); } catch {}
      return reply.code(413).send({ error: 'file too large' });
    }
    const { files: FILES } = paths();
    const name = sanitizeDisplayName(decodeHeaderFilename(req.headers['x-file-name']));
    const dir = req.headers['x-file-dir'] === 'phone' ? 'phone' : 'pc';
    const mime = String(req.headers['x-file-mime'] || 'application/octet-stream').slice(0, 128);
    const tmp = path.join(FILES, `f-tmp-${Date.now()}-${randomToken()}`);

    let written = 0;
    const limiter = new Transform({
      transform(chunk, _enc, cb) {
        written += chunk.length;
        if (written > MAX_FILE_BYTES) {
          const err = new Error('file too large');
          err.code = 'LIMIT_FILE_SIZE';
          cb(err);
          return;
        }
        cb(null, chunk);
      },
    });
    try {
      await pipeline(stream, limiter, fs.createWriteStream(tmp, { highWaterMark: STREAM_HWM }));
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      try { req.raw.resume(); } catch {}
      if (e?.code === 'LIMIT_FILE_SIZE') return reply.code(413).send({ error: 'file too large' });
      if (req.raw.aborted) return reply.code(499).send({ error: 'upload aborted' });
      req.log.error(e);
      return reply.code(500).send({ error: 'failed to store file' });
    }
    if (req.raw.aborted) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      return reply.code(499).send({ error: 'upload aborted' });
    }
    try {
      const row = await finalizeStoredFile({ tmp, name, mime, size: written, dir });
      return reply.send(row);
    } catch (e) {
      req.log.error(e?.cause || e);
      return reply.code(e?.status || 500).send({ error: e?.message || 'failed to store file' });
    }
  });

  // ---------- Parallel resumable chunked uploads for heavy files ----------
  const chunkSessions = new Map();

  function cleanupSessionFile(session) {
    if (!session) return Promise.resolve();
    return fsp.rm(session.tmpPath, { force: true }).catch(() => {});
  }

  const sessionReaper = setInterval(() => {
    const now = Date.now();
    for (const [id, session] of chunkSessions) {
      if (session.inFlight > 0 || session.completing) continue;
      if (now - session.updatedAt > CHUNK_SESSION_TTL_MS) {
        chunkSessions.delete(id);
        cleanupSessionFile(session);
      }
    }
  }, 5 * 60 * 1000);
  sessionReaper.unref();

  function cleanupPendingChunks() {
    clearInterval(sessionReaper);
    for (const [id, session] of chunkSessions) {
      chunkSessions.delete(id);
      try { fs.rmSync(session.tmpPath, { force: true }); } catch {}
    }
  }

  app.post('/api/files/chunked/init', async (req, reply) => {
    if (!csrfSafe(req)) return reply.code(403).send({ error: 'cross-site request blocked' });
    if (!fileBucket.allow(req.ip)) return reply.code(429).send({ error: 'too many files, slow down' });
    const b = req.body || {};
    const size = Number(b.size);
    if (!Number.isInteger(size) || size < 0) {
      return reply.code(400).send({ error: 'size must be a non-negative integer' });
    }
    if (size > MAX_FILE_BYTES) {
      return reply.code(413).send({ error: 'file too large' });
    }
    let ipSessions = 0;
    for (const s of chunkSessions.values()) {
      if (s.ip === req.ip) ipSessions++;
    }
    if (ipSessions >= MAX_SESSIONS_PER_IP || chunkSessions.size >= MAX_TOTAL_SESSIONS) {
      return reply.code(429).send({ error: 'too many active chunked uploads' });
    }
    const requestedChunk = Number(b.chunkSize);
    const chunkSize = Number.isInteger(requestedChunk)
      ? Math.min(CHUNK_MAX_BYTES, Math.max(CHUNK_MIN_BYTES, requestedChunk))
      : CHUNK_DEFAULT_BYTES;
    const totalChunks = size === 0 ? 0 : Math.ceil(size / chunkSize);
    const id = randomBytes(12).toString('hex');
    const { files: FILES } = paths();
    const tmpPath = path.join(FILES, `f-chunk-${id}`);
    try {
      await fsp.mkdir(FILES, { recursive: true });
      await fsp.writeFile(tmpPath, Buffer.alloc(0));
    } catch (e) {
      req.log.error(e);
      return reply.code(500).send({ error: 'failed to initialize upload' });
    }
    const now = Date.now();
    const session = {
      id,
      ip: req.ip,
      tmpPath,
      name: sanitizeDisplayName(b.name),
      mime: String(b.mime || 'application/octet-stream').slice(0, 128),
      dir: b.dir === 'phone' ? 'phone' : 'pc',
      size,
      chunkSize,
      totalChunks,
      received: new Set(),
      inFlight: 0,
      completing: false,
      createdAt: now,
      updatedAt: now,
    };
    chunkSessions.set(id, session);
    return reply.send({ id, uploadId: id, chunkSize, totalChunks, received: [] });
  });

  app.put('/api/files/chunked/:id/:index', { bodyLimit: CHUNK_MAX_BYTES + 64 * 1024 }, async (req, reply) => {
    if (!csrfSafe(req)) return reply.code(403).send({ error: 'cross-site request blocked' });
    const id = String(req.params.id || '');
    if (!SESSION_ID_RE.test(id)) return reply.code(400).send({ error: 'invalid upload id' });
    const session = chunkSessions.get(id);
    if (!session || session.completing) return reply.code(404).send({ error: 'upload session not found' });
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || index < 0 || index >= session.totalChunks) {
      return reply.code(400).send({ error: 'invalid chunk index' });
    }
    const stream = req.body;
    if (!stream || typeof stream.pipe !== 'function') {
      return reply.code(400).send({ error: 'expected application/octet-stream chunk' });
    }
    const offset = index * session.chunkSize;
    const expectedLen = index === session.totalChunks - 1
      ? session.size - offset
      : session.chunkSize;
    const declaredLen = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLen) && declaredLen > expectedLen) {
      try { stream.resume(); } catch {}
      return reply.code(400).send({ error: 'chunk larger than expected' });
    }

    session.inFlight++;
    session.updatedAt = Date.now();
    let fh = null;
    try {
      fh = await fsp.open(session.tmpPath, 'r+');
      let written = 0;
      for await (const chunk of stream) {
        if (!chunkSessions.has(id)) {
          return reply.code(410).send({ error: 'upload cancelled' });
        }
        if (written + chunk.length > expectedLen) {
          try { stream.resume(); } catch {}
          return reply.code(400).send({ error: 'chunk larger than expected' });
        }
        let pos = 0;
        while (pos < chunk.length) {
          const res = await fh.write(chunk, pos, chunk.length - pos, offset + written + pos);
          pos += res.bytesWritten;
        }
        written += chunk.length;
      }
      if (req.raw.aborted || !chunkSessions.has(id)) {
        return reply.code(499).send({ error: 'chunk aborted' });
      }
      if (written !== expectedLen) {
        return reply.code(400).send({ error: 'chunk size mismatch' });
      }
      session.received.add(index);
      session.updatedAt = Date.now();
      return reply.send({
        ok: true,
        index,
        receivedCount: session.received.size,
        totalChunks: session.totalChunks,
      });
    } catch (e) {
      if (!chunkSessions.has(id) || req.raw.aborted) {
        return reply.code(499).send({ error: 'chunk aborted' });
      }
      req.log.error(e);
      return reply.code(500).send({ error: 'failed to write chunk' });
    } finally {
      if (fh) await fh.close().catch(() => {});
      session.inFlight = Math.max(0, session.inFlight - 1);
      if (!chunkSessions.has(id) && session.inFlight === 0 && !session.completing) {
        cleanupSessionFile(session);
      }
    }
  });

  app.post('/api/files/chunked/:id/complete', async (req, reply) => {
    if (!csrfSafe(req)) return reply.code(403).send({ error: 'cross-site request blocked' });
    const id = String(req.params.id || '');
    if (!SESSION_ID_RE.test(id)) return reply.code(400).send({ error: 'invalid upload id' });
    const session = chunkSessions.get(id);
    if (!session || session.completing) return reply.code(404).send({ error: 'upload session not found' });
    if (session.inFlight > 0) return reply.code(409).send({ error: 'chunks still uploading' });
    if (session.received.size < session.totalChunks) {
      const missing = [];
      for (let i = 0; i < session.totalChunks; i++) {
        if (!session.received.has(i)) missing.push(i);
      }
      return reply.code(400).send({
        error: 'missing chunks',
        missing,
        received: [...session.received].sort((a, b) => a - b),
        totalChunks: session.totalChunks,
      });
    }
    session.completing = true;
    chunkSessions.delete(id);
    let actualSize = -1;
    try { actualSize = (await fsp.stat(session.tmpPath)).size; } catch {}
    if (actualSize !== session.size) {
      await cleanupSessionFile(session);
      return reply.code(400).send({ error: 'assembled file size mismatch' });
    }
    try {
      const row = await finalizeStoredFile({
        tmp: session.tmpPath,
        name: session.name,
        mime: session.mime,
        size: session.size,
        dir: session.dir,
      });
      return reply.send(row);
    } catch (e) {
      req.log.error(e?.cause || e);
      return reply.code(e?.status || 500).send({ error: e?.message || 'failed to store file' });
    }
  });

  app.delete('/api/files/chunked/:id', async (req, reply) => {
    if (!csrfSafe(req)) return reply.code(403).send({ error: 'cross-site request blocked' });
    const id = String(req.params.id || '');
    if (!SESSION_ID_RE.test(id)) return reply.code(400).send({ error: 'invalid upload id' });
    const session = chunkSessions.get(id);
    if (session) {
      chunkSessions.delete(id);
      if (session.inFlight === 0) await cleanupSessionFile(session);
    }
    return { ok: true };
  });

  // ---------- Listing, version, serving & deletion ----------
  app.get('/api/files', (req) => {
    const before = Number(req.query.before);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 100));
    if (Number.isInteger(before) && before > 0) return stmts.listFilesBefore.all(before, limit);
    return stmts.listFiles.all(limit);
  });

  app.get('/api/files/version', () => ({
    n: stmts.countFiles.get().c,
    latest: stmts.latestFileId.get()?.id ?? 0,
  }));

  // Disable response compression on binary file streams so @fastify/compress never
  // gzip/brotli-encodes application/octet-stream downloads or strips Content-Length.
  app.get('/file/:id', { compress: false }, async (req, reply) => {
    const row = stmts.getFile.get(req.params.id);
    if (!row) return reply.code(404).send();
    const filePath = path.join(paths().files, row.file);
    const { contentType, disposition } = fileServeHeaders(row.file, row.name);
    return streamFile(req, reply, filePath, { contentType, disposition, trackRead: true });
  });

  app.delete('/api/files/:id', async (req, reply) => {
    if (!csrfSafe(req)) return reply.code(403).send({ error: 'cross-site request blocked' });
    const row = stmts.getFile.get(req.params.id);
    if (!row) return reply.code(404).send();
    const ok = await cleanup.removeFileRow(row);
    if (!ok) return reply.code(500).send({ error: 'deleted from database but file removal failed' });
    return { ok: true };
  });

  // Delete all transferred files (body-less) or specific file IDs ({ ids: [...] }).
  app.delete('/api/files', async (req, reply) => {
    if (!csrfSafe(req)) return reply.code(403).send({ error: 'cross-site request blocked' });
    const rawIds = req.body && req.body.ids;
    let ids = null;
    if (Array.isArray(rawIds)) {
      ids = [...new Set(rawIds.map(Number).filter(n => Number.isInteger(n) && n > 0))];
    } else if (rawIds != null) {
      return reply.code(400).send({ error: 'ids must be an array' });
    }
    if (ids) {
      const { files: FILES } = paths();
      const rows = db.transaction(() => {
        const r = ids.map(id => stmts.getFile.get(id)).filter(Boolean);
        for (const row of r) stmts.deleteFile.run(String(row.id));
        return r;
      })();
      if (!rows.length) return { ok: true, deleted: 0, failed: 0 };
      let failed = 0;
      let removedBytes = 0;
      const CHUNK = 32;
      for (let i = 0; i < rows.length; i += CHUNK) {
        await Promise.all(rows.slice(i, i + CHUNK).map(async row => {
          removedBytes += row.bytes || 0;
          const abs = path.join(FILES, row.file);
          await awaitFileIdle(abs);
          const err = await rmWithRetry(abs);
          if (err) {
            failed++;
            try { bytes.addFiles((await fsp.stat(abs)).size); } catch {}
          }
        }));
      }
      if (removedBytes) bytes.subFiles(removedBytes);
      notify('file-deleted', { ids: rows.map(r => Number(r.id)) });
      return { ok: failed === 0, deleted: rows.length, failed };
    }
    const rows = db.transaction(() => {
      const r = stmts.listAllFileRowsForDelete.all();
      stmts.deleteAllFiles.run();
      return r;
    })();
    const RM_CHUNK = 32;
    let failed = 0;
    for (let i = 0; i < rows.length; i += RM_CHUNK) {
      await Promise.all(rows.slice(i, i + RM_CHUNK).map(async row => {
        const abs = path.join(paths().files, row.file);
        await awaitFileIdle(abs);
        if (await rmWithRetry(abs)) failed++;
      }));
    }
    bytes.setFiles(stmts.sumFileBytes.get().b);
    notify('file-deleted');
    if (failed) return reply.code(500).send({ ok: false, deleted: rows.length, failed, error: 'some files could not be removed' });
    return { ok: true, deleted: rows.length, failed: 0 };
  });

  return { MAX_FILE_BYTES, storeMultipartFilePart, cleanupPendingChunks };
}
