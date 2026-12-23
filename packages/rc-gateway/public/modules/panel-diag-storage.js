/* Diagnostics Storage & cleanup card (#319, owner-only). */
(function () {
  'use strict';
  function register(name, factory) {
    if (typeof window === 'undefined') return;
    if (typeof window.__rcRegisterModule === 'function') {
      window.__rcRegisterModule(name, factory);
    } else {
      window.__rcModules = window.__rcModules || Object.create(null);
      window.__rcModules[name] = factory;
    }
  }

  register("diag-storage", function (ctx) {
  const {
    $,
    rcCall,
    rcDetail,
    setStatus,
    token,
  } = ctx;

  // #319: Diagnostics Storage & cleanup card (owner-only).
  function canUseDaemonStorageCleanup() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(
      rc &&
      rc.daemonStorageCleanup === true &&
      rc.ownerScope === true
    );
  }

  function syncDaemonStorageCard() {
    const sec = $('daemon-storage');
    if (!sec) return;
    sec.hidden = !canUseDaemonStorageCleanup();
  }

  function formatStorageBytes(bytes) {
    const n = typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    if (n < 1024) return Math.round(n) + ' B';
    const kib = n / 1024;
    if (kib < 1024) return kib.toFixed(kib >= 100 ? 0 : 1) + ' KiB';
    const mib = kib / 1024;
    if (mib < 1024) return mib.toFixed(mib >= 100 ? 0 : 1) + ' MiB';
    const gib = mib / 1024;
    return gib.toFixed(gib >= 100 ? 0 : 2) + ' GiB';
  }

  function formatStorageTimestamp(iso) {
    if (typeof iso !== 'string' || !iso) return '(never)';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString();
  }

  function getSelectedCleanupCategories() {
    const nodes = document.querySelectorAll('.storage-cat-cb');
    const out = [];
    for (const el of nodes) {
      if (el && el.checked && typeof el.value === 'string' && el.value) {
        out.push(el.value);
      }
    }
    return out;
  }

  function setStorageCleanupBusy(busy) {
    const refreshBtn = $('daemon-storage-refresh');
    const dryBtn = $('daemon-cleanup-dryrun');
    const runBtn = $('daemon-cleanup-run');
    if (refreshBtn) refreshBtn.disabled = busy;
    if (dryBtn) dryBtn.disabled = busy;
    if (runBtn) runBtn.disabled = busy;
  }

  function renderDaemonStorageData(inventory, cleanupStatusResp) {
    const summaryEl = $('daemon-storage-summary');
    const dirsEl = $('daemon-storage-dirs');
    const metaEl = $('daemon-storage-meta');
    if (!summaryEl || !dirsEl || !metaEl) return;
    dirsEl.textContent = '';
    metaEl.textContent = '';

    if (inventory && typeof inventory === 'object') {
      const sum = inventory.reclaimableSummary || {};
      const topBytes = Number(sum.topLevelDirsBytes || 0);
      const wtReclaim = Number(sum.reclaimableWorktreeBytes || 0);
      const largeCount = Array.isArray(inventory.largeTranscripts)
        ? inventory.largeTranscripts.length
        : 0;
      summaryEl.textContent =
        '~/.qwen total: ' +
        formatStorageBytes(topBytes) +
        ' | reclaimable worktrees: ' +
        formatStorageBytes(wtReclaim) +
        ' | large transcripts: ' +
        largeCount +
        (inventory.truncated ? ' (scan truncated)' : '');

      const dirs = Array.isArray(inventory.topLevelDirs)
        ? inventory.topLevelDirs
        : [];
      const existingDirs = dirs
        .filter((d) => d && d.exists)
        .sort((a, b) => Number(b.bytes || 0) - Number(a.bytes || 0));
      for (const d of existingDirs) {
        const row = document.createElement('div');
        row.className = 'storage-dir-row';
        const left = document.createElement('span');
        left.textContent = String(d.name || '');
        const right = document.createElement('span');
        right.textContent =
          formatStorageBytes(d.bytes) +
          ' (' +
          Number(d.files || 0) +
          ' files)';
        row.appendChild(left);
        row.appendChild(right);
        dirsEl.appendChild(row);
      }

      const wtLine = document.createElement('div');
      wtLine.textContent =
        'Worktrees: ' +
        Number(sum.worktreeCount || 0) +
        ' total (' +
        Number(sum.inUseWorktreeCount || 0) +
        ' in use), ' +
        formatStorageBytes(sum.totalWorktreeBytes) +
        ' total, ' +
        formatStorageBytes(sum.reclaimableWorktreeBytes) +
        ' reclaimable';
      metaEl.appendChild(wtLine);

      const trLine = document.createElement('div');
      trLine.textContent =
        'Large transcripts: ' +
        largeCount +
        ' (' +
        formatStorageBytes(sum.largeTranscriptsBytes) +
        ') | Backups: ' +
        formatStorageBytes(sum.backupBytes);
      metaEl.appendChild(trLine);
    }

    if (cleanupStatusResp && cleanupStatusResp.cleanupStatus) {
      const cs = cleanupStatusResp.cleanupStatus;
      const last = cs.lastRun;
      const lastLine = document.createElement('div');
      if (last) {
        lastLine.textContent =
          'Last cleanup (' +
          String(last.reason || 'manual') +
          '): ' +
          formatStorageTimestamp(last.finishedAt || last.startedAt) +
          ' - ' +
          Number(last.totalRemoved || 0) +
          ' removed, ' +
          formatStorageBytes(last.totalReclaimedBytes) +
          ' reclaimed' +
          (cs.running ? ' [running now]' : '');
      } else {
        lastLine.textContent =
          'Last cleanup: none recorded' +
          (cs.running ? ' [running now]' : '');
      }
      metaEl.appendChild(lastLine);
    }
  }

  function renderDaemonCleanupResult(result) {
    const el = $('daemon-cleanup-result');
    if (!el) return;
    el.textContent = '';
    if (!result || !result.cleanup) return;
    const c = result.cleanup;
    const box = document.createElement('div');
    box.className = 'storage-result-box';
    const head = document.createElement('div');
    head.style.fontWeight = '600';
    head.textContent =
      (c.dryRun ? 'Dry-run preview: ' : 'Cleanup complete: ') +
      Number(c.totalRemoved || 0) +
      ' item' +
      (Number(c.totalRemoved || 0) === 1 ? '' : 's') +
      (c.dryRun ? ' would be removed, ' : ' removed, ') +
      formatStorageBytes(c.totalReclaimedBytes) +
      (c.dryRun ? ' reclaimable' : ' reclaimed') +
      (Number(c.totalErrors || 0) > 0
        ? ' (' + Number(c.totalErrors) + ' errors)'
        : '');
    box.appendChild(head);
    const cats = Array.isArray(c.categories) ? c.categories : [];
    for (const cat of cats) {
      const line = document.createElement('div');
      let text =
        String(cat.category || '') +
        ': ' +
        Number(cat.removed || 0) +
        ' items, ' +
        formatStorageBytes(cat.reclaimedBytes);
      if (cat.skipped) {
        text += ' (skipped' + (cat.skipReason ? ': ' + cat.skipReason : '') + ')';
      } else if (Number(cat.errors || 0) > 0) {
        text += ' (' + Number(cat.errors) + ' errors)';
      }
      line.textContent = text;
      box.appendChild(line);
    }
    el.appendChild(box);
  }

  async function loadDaemonStorage() {
    if (!token() || !canUseDaemonStorageCleanup()) return;
    const summaryEl = $('daemon-storage-summary');
    const dirsEl = $('daemon-storage-dirs');
    const metaEl = $('daemon-storage-meta');
    if (summaryEl) summaryEl.textContent = 'loading\u2026';
    setStorageCleanupBusy(true);
    try {
      const [invRes, statusRes] = await Promise.all([
        rcCall('/rc/daemon/storage/inventory'),
        rcCall('/rc/daemon/cleanup'),
      ]);
      if (!invRes.ok && !statusRes.ok) {
        if (dirsEl) dirsEl.textContent = '';
        if (metaEl) metaEl.textContent = '';
        if (summaryEl) {
          summaryEl.textContent =
            'storage read failed: ' + rcDetail(invRes);
        }
        return;
      }
      renderDaemonStorageData(
        invRes.ok ? invRes.body : null,
        statusRes.ok ? statusRes.body : null,
      );
      if (!invRes.ok && summaryEl) {
        summaryEl.textContent =
          'storage inventory unavailable: ' + rcDetail(invRes);
      }
    } finally {
      setStorageCleanupBusy(false);
    }
  }

  async function runDaemonCleanupAction(dryRun) {
    if (!token()) return setStatus('pair first');
    const resultEl = $('daemon-cleanup-result');
    const categories = getSelectedCleanupCategories();
    if (categories.length === 0) {
      if (resultEl) {
        resultEl.textContent = 'Select at least one cleanup category.';
      }
      return;
    }
    if (!dryRun) {
      const ok = window.confirm(
        'Run daemon cleanup for: ' +
          categories.join(', ') +
          '? This deletes old cached files and reclaimable artifacts.',
      );
      if (!ok) return;
    }
    if (resultEl) {
      resultEl.textContent = dryRun
        ? 'Running dry-run preview\u2026'
        : 'Running cleanup\u2026';
    }
    setStorageCleanupBusy(true);
    try {
      const r = await rcCall('/rc/daemon/cleanup', {
        method: 'POST',
        body: JSON.stringify({ dryRun: !!dryRun, categories }),
      });
      if (!r.ok) {
        if (r.status === 409) {
          if (resultEl) {
            resultEl.textContent =
              'Cleanup is already running on the daemon. Try again shortly.';
          }
        } else if (resultEl) {
          resultEl.textContent = 'Cleanup failed: ' + rcDetail(r);
        }
        return;
      }
      renderDaemonCleanupResult(r.body);
      if (!dryRun) {
        await loadDaemonStorage();
      }
    } finally {
      setStorageCleanupBusy(false);
    }
  }

  if ($('daemon-storage-refresh')) {
    $('daemon-storage-refresh').onclick = () => void loadDaemonStorage();
  }
  if ($('daemon-cleanup-dryrun')) {
    $('daemon-cleanup-dryrun').onclick = () =>
      void runDaemonCleanupAction(true);
  }
  if ($('daemon-cleanup-run')) {
    $('daemon-cleanup-run').onclick = () =>
      void runDaemonCleanupAction(false);
  }

  return {
    canUseDaemonStorageCleanup,
    syncDaemonStorageCard,
    formatStorageBytes,
    formatStorageTimestamp,
    getSelectedCleanupCategories,
    setStorageCleanupBusy,
    renderDaemonStorageData,
    renderDaemonCleanupResult,
    loadDaemonStorage,
    runDaemonCleanupAction,
  };
  });
})();
