// Bi-directional file transfers and durable IndexedDB file outbox for ProofPipe Phone PWA.
const PPPhoneFiles = (() => {
  const IDB_MAX_FILE_BYTES = 50 * 1024 * 1024;
  const HEAVY_FILE_BYTES = 25 * 1024 * 1024;

  function create({
    $, SERVER, PPQueue, PPShared, flash, trapPhone, untrapPhone, syncOverlayHistory, confirmOpen,
    transferBegin, transferProgress, transferEnd, setTransferBatchRemaining, transferBatchSize,
    transferA11yName, getSortMode, applySort, stampSort, chipA11y, attachChipSwipe, markChipNew,
    dismissChipHint, getChipSwiping, setFilesDirty, getUndoLane, chipHHMM, chipTimestamp,
    getMaxFileBytes, acquireWakeLock, releaseWakeLock, phoneConfirm,
  }) {
    let fileDb = null;
    let fileFlushing = false;
    let filesVersion = -1;
    let filesBefore = null;
    let filesMoreAvailable = false;
    let filesLoadBusy = false;
    let sheetFile = null;
    let sheetReturnFocus = null;
    let xferSeq = 0;
    const xferFiles = []; // { id, name, bytes, mime, dir, created_at }
    const liveTransfers = new Map(); // id -> { id, file, name, size, loaded, pct, bps, etaSec, state, error, controller, resumeState }

    const fmtFb = b => PPShared.fmtBytes(b, { nullable: true, compactKb: true });
    const undoIsFile = () => getUndoLane() === '#files';

    function openFileQueue() {
      return new Promise((resolve, reject) => {
        const req = indexedDB.open('proofpipe-files', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('fqueue', { autoIncrement: true });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }

    async function initDb() {
      fileDb = await openFileQueue().catch(() => null);
      return fileDb;
    }

    const fqueueCount = async () => {
      if (!fileDb) return 0;
      const tx = fileDb.transaction('fqueue').objectStore('fqueue').count();
      return new Promise(r => { tx.onsuccess = () => r(tx.result); tx.onerror = () => r(0); });
    };

    async function fqueueAdd(rec) {
      if (!fileDb) return null;
      return new Promise(resolve => {
        const tx = fileDb.transaction('fqueue', 'readwrite');
        const req = tx.objectStore('fqueue').add(rec);
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = () => resolve(null);
      });
    }

    async function fqueueDelete(key) {
      if (!fileDb) return;
      await new Promise(resolve => {
        const tx = fileDb.transaction('fqueue', 'readwrite');
        tx.objectStore('fqueue').delete(key);
        tx.oncomplete = resolve; tx.onerror = resolve;
      });
    }

    async function fqueueAll() {
      if (!fileDb) return [];
      return new Promise(resolve => {
        const out = [];
        const req = fileDb.transaction('fqueue').objectStore('fqueue').openCursor();
        req.onsuccess = () => {
          const c = req.result;
          if (c) { out.push({ key: c.key, value: c.value }); c.continue(); }
          else resolve(out);
        };
        req.onerror = () => resolve([]);
      });
    }

    async function unpoisonAll() {
      if (!fileDb || !(await fqueueCount())) return 0;
      let revived = 0;
      for (const job of await fqueueAll()) {
        const fix = PPQueue.unpoison(job.value);
        if (!fix) continue;
        await new Promise(resolve => {
          const tx = fileDb.transaction('fqueue', 'readwrite');
          tx.objectStore('fqueue').put({ ...job.value, ...fix, poisonReason: undefined }, job.key);
          tx.oncomplete = resolve; tx.onerror = resolve;
        });
        revived++;
      }
      return revived;
    }

    function renderLiveTransfers() {
      const box = $('#phone-file-transfers');
      if (!box) return;
      const items = [...liveTransfers.values()];
      box.classList.toggle('hidden', !items.length);
      if (!items.length) {
        box.replaceChildren();
        return;
      }
      const frag = document.createDocumentFragment();
      for (const t of items) {
        const row = document.createElement('div');
        row.className = 'pxfer-row' + (t.state === 'error' ? ' is-error' : '');

        const head = document.createElement('div');
        head.className = 'pxfer-head';
        const nm = document.createElement('span');
        nm.className = 'pxfer-name';
        nm.textContent = t.name;

        const actions = document.createElement('div');
        actions.className = 'pxfer-actions';
        if (t.state === 'uploading') {
          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'pxfer-btn';
          cancelBtn.textContent = 'Cancel';
          cancelBtn.onclick = () => {
            t.cancelled = true;
            try { t.controller && t.controller.abort(); } catch {}
          };
          actions.appendChild(cancelBtn);
        } else if (t.state === 'error') {
          const retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'pxfer-btn primary';
          retryBtn.textContent = t.resumeState && t.resumeState.received && t.resumeState.received.length ? 'Resume' : 'Retry';
          retryBtn.onclick = () => runTrackedUpload(t.file, t.name, { existingEntry: t });
          const dismissBtn = document.createElement('button');
          dismissBtn.type = 'button';
          dismissBtn.className = 'pxfer-btn';
          dismissBtn.textContent = 'Dismiss';
          dismissBtn.onclick = () => {
            const uid = t.resumeState && (t.resumeState.uploadId || t.resumeState.sessionId);
            if (uid) {
              fetch(`${SERVER}/api/files/chunked/${encodeURIComponent(uid)}`, { method: 'DELETE' }).catch(() => {});
            }
            liveTransfers.delete(t.id);
            renderLiveTransfers();
          };
          actions.append(retryBtn, dismissBtn);
        }
        head.append(nm, actions);

        const meta = document.createElement('div');
        meta.className = 'pxfer-meta tnum';
        if (t.state === 'error') {
          meta.textContent = t.error || 'Transfer paused — tap Resume to continue';
        } else {
          const parts = [];
          parts.push(`${fmtFb(t.loaded)} / ${fmtFb(t.size)}`);
          if (t.bps > 0) parts.push(PPShared.fmtSpeed(t.bps));
          if (t.etaSec != null && t.pct < 100) parts.push('~' + PPShared.fmtEta(t.etaSec));
          else if (t.pct >= 100) parts.push('finalizing…');
          meta.textContent = parts.join(' · ');
        }

        const track = document.createElement('div');
        track.className = 'pxfer-track';
        const fill = document.createElement('div');
        fill.className = 'pxfer-fill';
        fill.style.width = `${Math.max(0, Math.min(100, t.pct || 0))}%`;
        track.appendChild(fill);

        row.append(head, meta, track);
        frag.appendChild(row);
      }
      box.replaceChildren(frag);
    }

    async function runTrackedUpload(blob, name, { existingEntry = null, showCard = true, queueOnFail = false } = {}) {
      const label = name || (blob && blob.name) || 'file';
      const size = blob ? blob.size : 0;
      const entry = existingEntry || {
        id: ++xferSeq,
        file: blob,
        name: label,
        size,
        loaded: 0,
        pct: 0,
        bps: 0,
        etaSec: null,
        state: 'uploading',
        error: '',
        cancelled: false,
        controller: null,
        resumeState: null,
      };
      entry.state = 'uploading';
      entry.error = '';
      entry.cancelled = false;
      entry.controller = new AbortController();

      const shouldShow = showCard && (size > 2 * 1024 * 1024 || !!existingEntry);
      if (shouldShow) {
        liveTransfers.set(entry.id, entry);
        renderLiveTransfers();
      }

      const tid = transferBegin(label, transferBatchSize());
      const releaseLock = acquireWakeLock ? await acquireWakeLock() : null;
      let lastRender = 0;
      try {
        const res = await PPShared.uploadFileSmart(SERVER, blob, {
          dir: 'phone',
          name: label,
          maxFileBytes: getMaxFileBytes ? getMaxFileBytes() : 0,
          signal: entry.controller.signal,
          resumeState: entry.resumeState,
          onState: st => { entry.resumeState = st; },
          onProgress: p => {
            entry.loaded = p.loaded;
            entry.pct = p.pct;
            entry.bps = p.speedBps || 0;
            entry.etaSec = p.etaSec > 0 ? p.etaSec : null;
            transferProgress(tid, p.pct);
            transferA11yName(label, p.pct);
            if (shouldShow) {
              const now = Date.now();
              if (now - lastRender >= 120 || p.pct >= 100) {
                lastRender = now;
                renderLiveTransfers();
              }
            }
          },
        });
        if (!res || !res.ok) {
          throw Object.assign(
            new Error(res?.reason || `HTTP ${res?.status || 'error'}`),
            { status: res?.status || 0 }
          );
        }
        liveTransfers.delete(entry.id);
        renderLiveTransfers();
        if (existingEntry) flash(`Sent ${label} ✓`);
        return res.data;
      } catch (e) {
        if (entry.cancelled || (e && (e.aborted || e.message === 'aborted'))) {
          if (e && typeof e === 'object') e.aborted = true;
          liveTransfers.delete(entry.id);
          renderLiveTransfers();
          flash(`Cancelled ${label}`);
          throw e;
        }
        if (e && e.status === 413) {
          liveTransfers.delete(entry.id);
          renderLiveTransfers();
          throw e;
        }
        if (queueOnFail && size <= IDB_MAX_FILE_BYTES) {
          liveTransfers.delete(entry.id);
          renderLiveTransfers();
          throw e;
        }
        if (shouldShow || size > IDB_MAX_FILE_BYTES) {
          entry.state = 'error';
          entry.error = (e && e.message) ? e.message : 'Connection interrupted — tap Resume';
          liveTransfers.set(entry.id, entry);
          renderLiveTransfers();
        }
        throw e;
      } finally {
        transferEnd(tid);
        if (releaseLock) releaseLock();
        else if (releaseWakeLock) releaseWakeLock();
      }
    }

    async function flushFileQueue() {
      if (fileFlushing || !fileDb) return;
      fileFlushing = true;
      try {
        if (!(await fqueueCount())) return;
        const items = await fqueueAll();
        setTransferBatchRemaining(items.length);
        for (const job of items) {
          const v = job.value;
          if (PPQueue.decide(v) !== 'send') continue;
          try {
            await runTrackedUpload(v.blob, v.name, { showCard: v.blob && v.blob.size > 2 * 1024 * 1024, queueOnFail: true });
            await fqueueDelete(job.key);
          } catch (e) {
            if (e && e.aborted) break;
            const book = PPQueue.onFailure(v, e.status);
            const extra = book.poisoned ? { poisonReason: 'too-large' } : {};
            await new Promise(resolve => {
              const tx = fileDb.transaction('fqueue', 'readwrite');
              tx.objectStore('fqueue').put({ ...v, tries: book.tries, lastAttempt: book.lastAttempt, ...extra }, job.key);
              tx.oncomplete = resolve; tx.onerror = resolve;
            });
            if (book.poisoned) { flash(`“${v.name}” is over the size cap`); }
            else break;
          }
        }
      } finally {
        fileFlushing = false;
        setTransferBatchRemaining(0);
        await syncFileQueueBanner();
      }
    }

    async function syncFileQueueBanner() {
      const n = await fqueueCount();
      const el = $('#file-queued');
      if (!el) return;
      el.classList.toggle('hidden', !n);
      if (n) {
        el.replaceChildren(
          Object.assign(document.createElement('i'), { className: 'ic ic-file' }),
          document.createTextNode(` ${n} file(s) queued — will send automatically`)
        );
      } else {
        el.replaceChildren();
      }
    }

    async function sendFiles(files) {
      const jobs = [...files].filter(f => f && f.size > 0);
      if (!jobs.length) return;
      const smallJobs = jobs.filter(f => f.size <= HEAVY_FILE_BYTES);
      const heavyJobs = jobs.filter(f => f.size > HEAVY_FILE_BYTES);
      let queuedAny = false;
      setTransferBatchRemaining(jobs.length);

      const handleOne = async f => {
        try {
          await runTrackedUpload(f, f.name, {
            showCard: f.size > 2 * 1024 * 1024,
            queueOnFail: f.size <= IDB_MAX_FILE_BYTES,
          });
          flash(`Sent ${f.name} ✓`);
        } catch (e) {
          if (e && e.aborted) return;
          if (e && e.status === 413) {
            flash(e.message || `${f.name} is over the size cap`);
            return;
          }
          if (f.size <= IDB_MAX_FILE_BYTES) {
            const key = await fqueueAdd({ blob: f, name: f.name, tries: 0, lastAttempt: 0 });
            if (key == null) flash(`Could not queue ${f.name} — try again when online`);
            else {
              queuedAny = true;
              flash(`Offline — ${f.name} queued`);
            }
          } else {
            flash(`${f.name} paused — tap Resume when back online`);
          }
        }
      };

      if (smallJobs.length) {
        let qi = 0;
        const worker = async () => {
          while (qi < smallJobs.length) await handleOne(smallJobs[qi++]);
        };
        await Promise.all(Array.from({ length: Math.min(3, smallJobs.length) }, worker));
      }
      // Heavy files run one at a time, accelerated internally by parallel 8 MB chunks.
      for (const f of heavyJobs) {
        await handleOne(f);
      }
      setTransferBatchRemaining(0);
      if (queuedAny) await syncFileQueueBanner();
    }

    $('#file-input').onchange = e => {
      const fs = [...e.target.files];
      e.target.value = '';
      if (fs.length) sendFiles(fs);
    };

    async function deleteServerFile(f) {
      if (!f || f.id == null) return;
      dismissChipHint();
      try {
        const r = await fetch(`${SERVER}/api/files/${encodeURIComponent(f.id)}`,
          { method: 'DELETE', signal: AbortSignal.timeout(8000) });
        if (!r.ok) throw 0;
        const i = xferFiles.findIndex(x => x.id === f.id);
        if (i >= 0) xferFiles.splice(i, 1);
        renderFiles(xferFiles);
        flash('File removed');
      } catch {
        flash('Delete failed — offline?');
        loadFiles(true);
      }
    }

    function fileChip(f) {
      const chip = document.createElement('div');
      chip.className = 'file-chip';
      chip.dataset.id = String(f.id);
      const fromPc = f.dir !== 'phone';
      const cat = PPShared.fileCategory ? PPShared.fileCategory(f.name, f.mime) : { kind: 'file', badge: 'FILE' };
      const thumb = document.createElement('span');
      thumb.className = 'f-thumb ' + (fromPc ? 'pc' : 'phone');
      thumb.dataset.kind = cat.kind;
      thumb.setAttribute('aria-hidden', 'true');
      const extSpan = document.createElement('span');
      extSpan.className = 'f-ext';
      extSpan.textContent = cat.badge;
      thumb.appendChild(extSpan);
      const meta = document.createElement('div');
      meta.className = 'f-meta';
      const nm = document.createElement('div');
      nm.className = 'f-name';
      nm.textContent = f.name;
      const sub = document.createElement('div');
      sub.className = 'f-sub';
      const when = chipHHMM(f.created_at);
      sub.textContent = when ? `${fmtFb(f.bytes)} · ${when}` : fmtFb(f.bytes);
      meta.append(nm, sub);
      const badge = document.createElement('span');
      badge.className = 'chip-badge ' + (fromPc ? 'pc' : 'phone');
      badge.title = fromPc ? 'Sent from your PC' : 'Sent from this phone';
      const badgeIc = document.createElement('i');
      badgeIc.className = `ic ${fromPc ? 'ic-pc' : 'ic-phone'}`;
      badgeIc.setAttribute('aria-hidden', 'true');
      badge.append(badgeIc, document.createTextNode(fromPc ? 'PC' : 'Phone'));
      chip.append(thumb, meta, badge);
      chip.onclick = () => openFileSheet(f);
      chipA11y(chip, `${fromPc ? 'File from your PC' : 'File sent to your PC'}: ${f.name} — open actions`);
      attachChipSwipe(chip, {
        msg: `Removed “${f.name}”`,
        perform: () => deleteServerFile(f),
        lane: '#files',
        chipSel: '.file-chip',
      });
      stampSort(chip, { ts: chipTimestamp(f.created_at), name: f.name });
      markChipNew(chip);
      return chip;
    }

    function updateFilesLoadMore() {
      const more = $('#files-load-more');
      if (!more) return;
      more.classList.toggle('hidden', !filesMoreAvailable);
      more.disabled = filesLoadBusy;
      more.textContent = filesLoadBusy ? 'Loading older transfers…' : 'Load older transfers';
    }

    function renderFiles(list) {
      const box = $('#files');
      const incoming = new Map(list.map(f => [String(f.id), f]));
      const existing = new Map();
      for (const child of [...box.children]) {
        if (!child.classList.contains('file-chip')) continue;
        if (!incoming.has(child.dataset.id)) child.remove();
        else existing.set(child.dataset.id, child);
      }
      let cursor = box.firstElementChild;
      for (const f of list) {
        const id = String(f.id);
        const chip = existing.get(id) || fileChip(f);
        if (chip !== cursor) box.insertBefore(chip, cursor);
        cursor = chip.nextElementSibling;
      }
      box.classList.toggle('hidden', !list.length);
      if (getSortMode() !== 'new') applySort(box);
      xferFiles.length = 0;
      xferFiles.push(...list);
    }

    async function loadFiles(force = false, older = false) {
      if (getChipSwiping() || undoIsFile()) { setFilesDirty(true); return; }
      if (filesLoadBusy || (older && filesBefore === null)) return;
      filesLoadBusy = true;
      updateFilesLoadMore();
      try {
        if (!older) {
          const v = await fetch(`${SERVER}/api/files/version`, { signal: AbortSignal.timeout(3000) }).then(r => r.ok ? r.json() : null);
          if (!force && v && v.latest === filesVersion) return;
          if (v) filesVersion = v.latest;
        }
        const q = older && filesBefore !== null
          ? `?before=${encodeURIComponent(filesBefore)}&limit=20`
          : '?limit=20';
        const list = await fetch(`${SERVER}/api/files${q}`, { signal: AbortSignal.timeout(4000) }).then(r => {
          if (!r.ok) throw 0;
          return r.json();
        });
        if (older) {
          const have = new Set(xferFiles.map(f => f.id));
          renderFiles(xferFiles.concat(list.filter(f => !have.has(f.id))));
        } else {
          filesBefore = null;
          renderFiles(list);
        }
        filesBefore = list.length ? list[list.length - 1].id : filesBefore;
        filesMoreAvailable = list.length === 20;
      } catch {}
      finally {
        filesLoadBusy = false;
        updateFilesLoadMore();
      }
    }

    $('#files-load-more').onclick = () => loadFiles(false, true);

    function openFileSheet(f) {
      sheetFile = f;
      $('#file-sheet-name').textContent = f.name;
      const formatted = PPShared.fmtShortDateTime(f.created_at);
      const whenTxt = formatted ? ' · ' + formatted : '';
      $('#file-sheet-sub').textContent = fmtFb(f.bytes)
        + (f.dir === 'phone' ? ' · sent from this phone' : ' · from your PC') + whenTxt;
      const shareBtn = $('#file-sheet-share');
      if (shareBtn) shareBtn.classList.toggle('hidden', typeof navigator === 'undefined' || !navigator.share);
      $('#file-sheet').classList.remove('hidden');
      sheetReturnFocus = document.activeElement;
      trapPhone($('#file-sheet'), $('#file-sheet-close'));
      syncOverlayHistory();
    }

    function closeFileSheet() {
      $('#file-sheet').classList.add('hidden');
      sheetFile = null;
      const back = sheetReturnFocus;
      sheetReturnFocus = null;
      untrapPhone($('#file-sheet'), back);
      syncOverlayHistory();
    }

    $('#file-sheet-close').onclick = closeFileSheet;
    $('#file-sheet').onclick = e => { if (e.target.id === 'file-sheet') closeFileSheet(); };
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || confirmOpen()) return;
      if (!$('#file-sheet').classList.contains('hidden')) closeFileSheet();
    });
    $('#file-sheet-save').onclick = () => {
      if (!sheetFile) return;
      const a = document.createElement('a');
      a.href = `${SERVER}/file/${sheetFile.id}`;
      a.download = sheetFile.name || '';
      document.body.appendChild(a);
      a.click();
      a.remove();
      closeFileSheet();
      flash('Saving…');
    };
    $('#file-sheet-open').onclick = () => {
      if (!sheetFile) return;
      window.open(`${SERVER}/file/${sheetFile.id}`, '_blank', 'noopener');
      closeFileSheet();
    };
    const shareBtn = $('#file-sheet-share');
    if (shareBtn) {
      shareBtn.onclick = async () => {
        if (!sheetFile || !navigator.share) return;
        const f = sheetFile;
        closeFileSheet();
        try {
          await navigator.share({
            title: f.name,
            text: f.name,
            url: `${SERVER}/file/${f.id}`,
          });
        } catch {}
      };
    }
    const delBtn = $('#file-sheet-delete');
    if (delBtn) {
      delBtn.onclick = async () => {
        if (!sheetFile) return;
        const f = sheetFile;
        if (phoneConfirm) {
          const ok = await phoneConfirm(`Delete “${f.name}”?`, 'Removes this file from ProofPipe.', 'Delete');
          if (!ok) return;
        }
        closeFileSheet();
        await deleteServerFile(f);
      };
    }

    return {
      initDb,
      fqueueCount,
      unpoisonAll,
      flushFileQueue,
      loadFiles,
      renderFiles,
      xferFiles,
      bumpVersion: v => { if (v > filesVersion) filesVersion = v; },
      undoIsFile,
      closeFileSheet,
    };
  }

  return { create };
})();
if (typeof self !== 'undefined') self.PPPhoneFiles = PPPhoneFiles;
