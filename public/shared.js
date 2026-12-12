// Shared browser utilities loaded across desktop workbench (/) and mobile PWA (/phone).
// Classic non-module script so it works cleanly in plain script tags & service-workerless pages.
const PPShared = (() => {
  function fmtBytes(n, { nullable = false, compactKb = false } = {}) {
    if (nullable && n == null) return '';
    const b = Number(n);
    if (!Number.isFinite(b) || b <= 0) return '0 B';
    if (compactKb) {
      if (b > 1048576) return `${(b / 1048576).toFixed(1)} MB`;
      if (b >= 1024) return `${Math.round(b / 1024)} KB`;
      return `${Math.round(b)} B`;
    }
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log2(b) / 10));
    const v = b / 2 ** (10 * i);
    return `${i === 0 ? Math.round(v) : (v >= 100 ? Math.round(v) : v.toFixed(1))} ${units[i]}`;
  }

  function fmtSpeed(bps) {
    const b = Number(bps);
    if (!Number.isFinite(b) || b <= 0) return '';
    return `${fmtBytes(b)}/s`;
  }

  function fmtEta(sec) {
    const s = Math.round(Number(sec));
    if (!Number.isFinite(s) || s <= 0) return '';
    if (s < 60) return `~${s}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    if (m < 60) return rem ? `~${m}m ${rem}s` : `~${m}m`;
    const h = Math.floor(m / 60);
    const rm = m % 60;
    return rm ? `~${h}h ${rm}m` : `~${h}h`;
  }

  function fileCategory(name, mime) {
    const ext = (String(name || '').match(/\.([A-Za-z0-9]{1,8})$/)?.[1] || '').toLowerCase();
    const m = String(mime || '').toLowerCase();
    if (ext === 'pdf' || m === 'application/pdf') return { kind: 'pdf', badge: 'PDF', inline: true };
    if (/^(mp4|webm|mov|m4v|mkv|avi)$/.test(ext) || m.startsWith('video/')) {
      return { kind: 'video', badge: ext ? ext.toUpperCase() : 'VID', inline: /^(mp4|webm|mov|m4v)$/.test(ext) };
    }
    if (/^(mp3|wav|ogg|m4a|flac|aac|opus)$/.test(ext) || m.startsWith('audio/')) {
      return { kind: 'audio', badge: ext ? ext.toUpperCase() : 'AUD', inline: /^(mp3|wav|ogg|m4a)$/.test(ext) };
    }
    if (/^(png|jpe?g|webp|gif|avif|heic|bmp)$/.test(ext) || (m.startsWith('image/') && !m.includes('svg'))) {
      return { kind: 'image', badge: ext ? ext.toUpperCase() : 'IMG', inline: /^(png|jpe?g|webp|gif)$/.test(ext) };
    }
    if (/^(zip|7z|rar|tar|gz|tgz|bz2|xz|zst|iso|dmg)$/.test(ext)) {
      return { kind: 'archive', badge: ext.toUpperCase(), inline: false };
    }
    if (/^(apk|ipa|exe|msi|deb|rpm|appimage|pkg)$/.test(ext)) {
      return { kind: 'app', badge: ext.toUpperCase(), inline: false };
    }
    if (/^(js|ts|tsx|jsx|py|go|rs|java|c|cpp|h|cs|rb|php|sh|ps1|json|yaml|yml|toml|xml|html|css|sql|md)$/.test(ext)) {
      return { kind: 'code', badge: ext.toUpperCase(), inline: false };
    }
    if (/^(docx?|xlsx?|pptx?|csv|txt|rtf|odt|ods|epub)$/.test(ext)) {
      return { kind: 'doc', badge: ext.toUpperCase(), inline: false };
    }
    return { kind: 'file', badge: ext ? ext.slice(0, 4).toUpperCase() : 'FILE', inline: false };
  }

  function parseUtcMs(ts) {
    if (!ts) return 0;
    if (typeof ts === 'number') return Number.isFinite(ts) ? ts : 0;
    const raw = String(ts);
    const d = new Date(raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z');
    const ms = d.getTime();
    return Number.isNaN(ms) ? 0 : ms;
  }

  function fmtClock(ts) {
    const ms = parseUtcMs(ts);
    if (!ms) return '';
    return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }

  function fmtShortDateTime(ts) {
    const ms = parseUtcMs(ts);
    if (!ms) return '';
    return new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  // Upload over XMLHttpRequest so callers receive real byte-level progress
  // events via `onProgress(pct)` (`pct = -1` when unknown) and optional
  // `onProgressBytes(loaded, total)`, plus AbortSignal and stall timeouts.
  function xhrPost(url, body, {
    method = 'POST',
    headers = null,
    timeoutMs = 0,
    stallTimeoutMs = 0,
    signal = null,
    onProgress = null,
    onProgressBytes = null,
  } = {}) {
    if (signal && signal.aborted) return Promise.reject(new Error('aborted'));
    if (typeof XMLHttpRequest !== 'function') {
      return fetch(url, { method, headers: headers || undefined, body, signal: signal || undefined }).then(async r => {
        const data = await r.json().catch(() => null);
        return {
          ok: r.ok,
          status: r.status,
          data,
          reason: data && data.error ? String(data.error) : '',
          json: async () => data || {},
        };
      });
    }

    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let stallTimer = null;
      let stalled = false;
      const clearStall = () => { if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; } };
      const bumpStall = () => {
        if (stallTimeoutMs <= 0) return;
        clearStall();
        stallTimer = setTimeout(() => {
          stalled = true;
          try { xhr.abort(); } catch {}
        }, stallTimeoutMs);
      };
      const onAbortSignal = () => {
        clearStall();
        try { xhr.abort(); } catch {}
      };
      if (signal) signal.addEventListener('abort', onAbortSignal, { once: true });
      const cleanup = () => {
        clearStall();
        if (signal) signal.removeEventListener('abort', onAbortSignal);
      };

      xhr.open(method, url);
      xhr.responseType = 'json';
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          if (v != null) xhr.setRequestHeader(k, String(v));
        }
      }
      if (timeoutMs > 0) xhr.timeout = timeoutMs;
      bumpStall();
      if (xhr.upload) {
        xhr.upload.onprogress = e => {
          bumpStall();
          if (typeof onProgress === 'function') {
            if (e.lengthComputable && e.total > 0) {
              onProgress(Math.min(100, Math.round((e.loaded / e.total) * 100)));
            } else {
              onProgress(-1);
            }
          }
          if (typeof onProgressBytes === 'function') {
            onProgressBytes(e.loaded || 0, e.total || 0);
          }
        };
        xhr.upload.onload = () => bumpStall();
      }
      xhr.onload = () => {
        cleanup();
        let data = xhr.response;
        if (!data && xhr.responseText) {
          try { data = JSON.parse(xhr.responseText); } catch { data = null; }
        }
        resolve({
          ok: xhr.status >= 200 && xhr.status < 300,
          status: xhr.status,
          data,
          reason: data && data.error ? String(data.error) : '',
          json: async () => data || {},
        });
      };
      xhr.onerror = () => { cleanup(); reject(new Error('network')); };
      xhr.ontimeout = () => { cleanup(); reject(new Error('timeout')); };
      xhr.onabort = () => {
        cleanup();
        reject(new Error(stalled ? 'timeout' : 'aborted'));
      };
      xhr.send(body);
    });
  }

  // Adaptive high-speed file uploader:
  // - Pre-checks maxFileBytes before transmitting 1 byte.
  // - Uses raw binary streaming (POST /api/files/raw) for files <= 16 MB.
  // - Uses parallel resumable 8 MB chunks (3 concurrent PUTs) for files > 16 MB.
  // - Computes smoothed throughput (EMA) and ETA, and supports clean AbortSignal cancel.
  async function uploadFileSmart(baseUrl, file, {
    dir = 'pc',
    name = '',
    maxFileBytes = 0,
    signal = null,
    resumeState = null,
    onState = null,
    onProgress = null,
    chunkThreshold = 16 * 1024 * 1024,
    chunkSize = 8 * 1024 * 1024,
    chunkConcurrency = 3,
    stallTimeoutMs = 35000,
  } = {}) {
    const base = String(baseUrl || '').replace(/\/$/, '');
    const fileName = name || file?.name || 'file';
    const total = Number(file?.size || 0);
    if (signal && signal.aborted) throw new Error('aborted');
    if (maxFileBytes > 0 && total > maxFileBytes) {
      return {
        ok: false,
        status: 413,
        data: null,
        reason: `File exceeds ${fmtBytes(maxFileBytes)} limit`,
      };
    }

    let lastSampleAt = performance.now();
    let lastSampleBytes = 0;
    let emaBps = 0;
    const emitProgress = (loaded, phase = 'uploading') => {
      const clamped = Math.min(total, Math.max(0, loaded));
      const now = performance.now();
      const dt = (now - lastSampleAt) / 1000;
      if (dt >= 0.25) {
        const inst = Math.max(0, clamped - lastSampleBytes) / dt;
        emaBps = emaBps > 0 ? (emaBps * 0.7 + inst * 0.3) : inst;
        lastSampleAt = now;
        lastSampleBytes = clamped;
      }
      const pct = total > 0 ? Math.min(100, Math.round((clamped / total) * 100)) : 100;
      const etaSec = emaBps > 0 && total > clamped ? (total - clamped) / emaBps : 0;
      if (typeof onProgress === 'function') {
        onProgress({ pct, loaded: clamped, total, speedBps: emaBps, etaSec, phase });
      }
    };

    // Fast raw binary single-stream path for <= 16 MB files
    if (total <= chunkThreshold) {
      emitProgress(0, 'uploading');
      const r = await xhrPost(`${base}/api/files/raw`, file, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-File-Name': encodeURIComponent(fileName),
          'X-File-Dir': dir === 'phone' ? 'phone' : 'pc',
          'X-File-Mime': file.type || 'application/octet-stream',
        },
        stallTimeoutMs,
        signal,
        onProgressBytes: loaded => emitProgress(loaded, 'uploading'),
      });
      if (r.ok) emitProgress(total, 'done');
      return r;
    }

    // Parallel resumable chunked path for > 16 MB heavy files
    let state = (resumeState && resumeState.uploadId && resumeState.size === total && resumeState.chunkSize > 0)
      ? {
          uploadId: resumeState.uploadId,
          size: total,
          chunkSize: resumeState.chunkSize,
          totalChunks: resumeState.totalChunks,
          received: new Set(resumeState.received || []),
        }
      : null;

    const initSession = async () => {
      const initRes = await fetch(`${base}/api/files/chunked/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: fileName,
          size: total,
          mime: file.type || 'application/octet-stream',
          dir: dir === 'phone' ? 'phone' : 'pc',
          chunkSize,
        }),
        signal: signal || undefined,
      });
      const data = await initRes.json().catch(() => null);
      if (!initRes.ok || !data?.uploadId) {
        return {
          ok: false,
          status: initRes.status,
          data,
          reason: data?.error || `HTTP ${initRes.status}`,
        };
      }
      state = {
        uploadId: data.uploadId,
        size: total,
        chunkSize: data.chunkSize,
        totalChunks: data.totalChunks,
        received: new Set(data.received || []),
      };
      if (typeof onState === 'function') {
        onState({ ...state, received: [...state.received] });
      }
      return { ok: true };
    };

    if (!state) {
      const initOut = await initSession();
      if (!initOut.ok) return initOut;
    }

    const chunkLen = (idx) => (idx === state.totalChunks - 1
      ? total - idx * state.chunkSize
      : state.chunkSize);

    let completedBytes = 0;
    for (const idx of state.received) completedBytes += chunkLen(idx);
    lastSampleBytes = completedBytes;
    const inFlightLoaded = new Map();
    const reportAll = (phase = 'uploading') => {
      let inflight = 0;
      for (const v of inFlightLoaded.values()) inflight += v;
      emitProgress(completedBytes + inflight, phase);
    };
    reportAll('uploading');

    const pending = [];
    for (let i = 0; i < state.totalChunks; i++) {
      if (!state.received.has(i)) pending.push(i);
    }

    let fatalError = null;
    const uploadOneChunk = async (idx) => {
      const start = idx * state.chunkSize;
      const end = Math.min(total, start + state.chunkSize);
      const slice = file.slice(start, end);
      for (let attempt = 0; attempt < 3; attempt++) {
        if (signal && signal.aborted) throw new Error('aborted');
        inFlightLoaded.set(idx, 0);
        try {
          const r = await xhrPost(`${base}/api/files/chunked/${state.uploadId}/${idx}`, slice, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/octet-stream' },
            stallTimeoutMs,
            signal,
            onProgressBytes: loaded => {
              inFlightLoaded.set(idx, Math.min(slice.size, loaded));
              reportAll('uploading');
            },
          });
          if (r.ok) {
            inFlightLoaded.delete(idx);
            state.received.add(idx);
            completedBytes += slice.size;
            if (typeof onState === 'function') {
              onState({ ...state, received: [...state.received] });
            }
            reportAll('uploading');
            return;
          }
          if (r.status === 404 || r.status === 410) {
            // Session expired on server; clear resume token so retry re-inits cleanly
            if (typeof onState === 'function') onState(null);
            throw Object.assign(new Error(r.reason || 'session expired'), { status: r.status });
          }
          if (r.status >= 400 && r.status < 500) {
            throw Object.assign(new Error(r.reason || `HTTP ${r.status}`), { status: r.status });
          }
          if (attempt === 2) throw Object.assign(new Error(r.reason || `HTTP ${r.status}`), { status: r.status });
        } catch (e) {
          inFlightLoaded.delete(idx);
          if (e?.message === 'aborted' || (signal && signal.aborted)) throw new Error('aborted');
          if (e?.status && e.status >= 400 && e.status < 500) throw e;
          if (attempt === 2) throw e;
        }
        await new Promise(r => setTimeout(r, 600 * (attempt + 1)));
      }
    };

    const workers = Array.from({ length: Math.min(chunkConcurrency, Math.max(1, pending.length)) }, async () => {
      while (pending.length && !fatalError) {
        if (signal && signal.aborted) { fatalError = new Error('aborted'); return; }
        const idx = pending.shift();
        try {
          await uploadOneChunk(idx);
        } catch (e) {
          fatalError = e;
          return;
        }
      }
    });
    await Promise.all(workers);

    if (fatalError) {
      if (fatalError.message === 'aborted' || (signal && signal.aborted)) {
        // Explicit user cancellation: free server temp file immediately.
        fetch(`${base}/api/files/chunked/${state.uploadId}`, { method: 'DELETE' }).catch(() => {});
        if (typeof onState === 'function') onState(null);
        throw new Error('aborted');
      }
      if (fatalError.status && fatalError.status >= 400 && fatalError.status < 500) {
        return { ok: false, status: fatalError.status, data: null, reason: fatalError.message };
      }
      throw fatalError;
    }

    reportAll('finalizing');
    const doneRes = await fetch(`${base}/api/files/chunked/${state.uploadId}/complete`, {
      method: 'POST',
      signal: signal || undefined,
    });
    const doneData = await doneRes.json().catch(() => null);
    if (doneRes.ok) {
      if (typeof onState === 'function') onState(null);
      emitProgress(total, 'done');
    }
    return {
      ok: doneRes.ok,
      status: doneRes.status,
      data: doneData,
      reason: doneData?.error || '',
    };
  }

  return {
    fmtBytes,
    fmtSpeed,
    fmtEta,
    fileCategory,
    parseUtcMs,
    fmtClock,
    fmtShortDateTime,
    xhrPost,
    uploadFileSmart,
  };
})();
if (typeof self !== 'undefined') self.PPShared = PPShared;
