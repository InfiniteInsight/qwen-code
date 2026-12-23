/* One-tap live /compact, offline JSONL transcript compaction, and Git panel (#324). */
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

  register("git", function (ctx) {
  const {
    $,
    activePanelWorkspaceCwd,
    panelAuthHeaders,
    describeFailure,
    failureOf,
    renderFooter,
    renderList,
    fetchContextUsage,
    setStatus,
    token,
    compactContextState,
  } = ctx;

  function canCompactContext() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    if (!ctx.watchedSessionId) return false;
    if (rc && rc.writeScope === false) return false;
    if (
      compactContextState.sessionId === ctx.watchedSessionId &&
      compactContextState.supported === false
    ) {
      return false;
    }
    return true;
  }

  function sessionTranscriptCompactOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(
      rc &&
      rc.sessionTranscriptCompact === true &&
      rc.writeScope !== false
    );
  }

  function workspaceGitOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(
      rc &&
      rc.workspaceGit === true &&
      rc.writeScope !== false
    );
  }

  function gitOwnerOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(rc && rc.ownerScope === true);
  }

  async function runLiveContextCompact() {
    const id = ctx.watchedSessionId;
    if (!id || !token() || compactContextState.busy) return;
    compactContextState.busy = true;
    compactContextState.sessionId = id;
    compactContextState.note = 'Compacting conversation context...';
    compactContextState.isError = false;
    if (ctx.ctxInfo) renderFooter();
    try {
      const res = await fetch(
        '/session/' +
          encodeURIComponent(id) +
          '/supported-commands/compact',
        {
          method: 'POST',
          headers: panelAuthHeaders(true),
          body: '{}',
        },
      );
      const body = await res.json().catch(() => null);
      if (id !== ctx.watchedSessionId) return;
      if (!res.ok) {
        if (res.status === 404 && body && body.code === 'command_not_available') {
          compactContextState.supported = false;
          compactContextState.note =
            'Live /compact is not available on this session.';
        } else {
          compactContextState.note = describeFailure(
            res,
            body,
            'compacting context',
          );
        }
        compactContextState.isError = true;
        setStatus(compactContextState.note);
      } else {
        compactContextState.supported = true;
        compactContextState.note = 'Context compacted.';
        compactContextState.isError = false;
        setStatus('Context compacted');
        void fetchContextUsage(id);
      }
    } catch (e) {
      if (id !== ctx.watchedSessionId) return;
      compactContextState.note = failureOf(e, 'compacting context');
      compactContextState.isError = true;
      setStatus(compactContextState.note);
    } finally {
      compactContextState.busy = false;
      if (ctx.ctxInfo) renderFooter();
    }
  }

  const offlineCompactState = {
    sessionId: null,
    busy: false,
    canRun: false,
  };

  function formatCompactBytes(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
      return '0 B';
    }
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KiB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MiB';
  }

  async function runOfflineTranscriptCompact(dryRun) {
    const id = offlineCompactState.sessionId;
    if (!id || !token() || offlineCompactState.busy) return;
    const summaryEl = $('compact-transcript-summary');
    const noteEl = $('compact-transcript-note');
    const runBtn = $('compact-transcript-run');
    offlineCompactState.busy = true;
    runBtn.disabled = true;
    noteEl.hidden = true;
    summaryEl.textContent = dryRun
      ? 'Checking saved transcript file...'
      : 'Compacting saved transcript file...';
    const cwd = activePanelWorkspaceCwd();
    const payload = { dryRun: !!dryRun };
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch(
        '/session/' + encodeURIComponent(id) + '/compact',
        {
          method: 'POST',
          headers: panelAuthHeaders(true),
          body: JSON.stringify(payload),
        },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        offlineCompactState.canRun = false;
        if (res.status === 409 && body && body.code === 'session_busy') {
          summaryEl.textContent =
            'This session is currently live. End or close the session before compacting its transcript file on disk.';
        } else if (
          res.status === 422 &&
          body &&
          body.code === 'transcript_compact_unsafe'
        ) {
          summaryEl.textContent =
            'This transcript file cannot be compacted losslessly.';
        } else {
          summaryEl.textContent = describeFailure(
            res,
            body,
            'compacting transcript file',
          );
        }
        return;
      }
      const beforeStr = formatCompactBytes(body.beforeBytes);
      const afterStr = formatCompactBytes(body.afterBytes);
      const savedStr = formatCompactBytes(body.savedBytes);
      if (body.status === 'already_compact') {
        offlineCompactState.canRun = false;
        summaryEl.textContent =
          'Transcript file is already compact (' + beforeStr + ').';
      } else if (dryRun) {
        offlineCompactState.canRun = (body.savedBytes || 0) > 0;
        summaryEl.textContent =
          'Preview: ' +
          beforeStr +
          ' -> ' +
          afterStr +
          ' (saves ' +
          savedStr +
          ').';
        if (!offlineCompactState.canRun) {
          noteEl.textContent = 'No reclaimable bytes found.';
          noteEl.hidden = false;
        }
      } else {
        offlineCompactState.canRun = false;
        summaryEl.textContent =
          'Compacted: ' +
          beforeStr +
          ' -> ' +
          afterStr +
          ' (saved ' +
          savedStr +
          ').';
        setStatus('Transcript file compacted (saved ' + savedStr + ')');
      }
    } catch (e) {
      offlineCompactState.canRun = false;
      summaryEl.textContent = failureOf(e, 'compacting transcript file');
    } finally {
      offlineCompactState.busy = false;
      runBtn.disabled = !offlineCompactState.canRun;
    }
  }

  function openCompactTranscriptDialog() {
    const id = ctx.watchedSessionId;
    if (!id || !sessionTranscriptCompactOn()) return;
    offlineCompactState.sessionId = id;
    offlineCompactState.canRun = false;
    const dlg = $('compact-transcript-dialog');
    $('compact-transcript-run').disabled = true;
    $('compact-transcript-note').hidden = true;
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.setAttribute('open', '');
    void runOfflineTranscriptCompact(true);
  }

  $('h1-menu-compact-transcript').addEventListener('click', () => {
    openCompactTranscriptDialog();
  });
  $('compact-transcript-close').addEventListener('click', () => {
    const dlg = $('compact-transcript-dialog');
    if (typeof dlg.close === 'function') dlg.close();
    else dlg.removeAttribute('open');
  });
  $('compact-transcript-run').addEventListener('click', () => {
    void runOfflineTranscriptCompact(false);
  });

  const gitState = {
    workspace: '',
    subtab: 'diff',
    status: null,
    diff: null,
    expandedFileKey: null,
    fileHunks: {},
    branches: null,
    logEntries: [],
    logHasMore: false,
    logSkip: 0,
    logSearch: '',
    logAll: false,
    expandedSha: null,
    commitDetails: {},
    worktrees: null,
    worktreeStatuses: {},
    confirmRemovePath: null,
    forceRemovePath: null,
    remotes: null,
    confirmRemoveRemote: null,
    busy: false,
    note: '',
    conflict: null,
    readSeq: 0,
  };

  function gitWorkspaceCwd() {
    return gitState.workspace || activePanelWorkspaceCwd() || '';
  }

  function setGitNote(text) {
    gitState.note = text || '';
    const el = $('git-note');
    el.textContent = gitState.note;
    el.hidden = !gitState.note;
  }

  function setGitConflict(conflict) {
    gitState.conflict = conflict || null;
    const bar = $('git-conflict-bar');
    bar.textContent = '';
    if (!gitState.conflict) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    const msg = document.createElement('span');
    msg.textContent = gitState.conflict.message;
    bar.appendChild(msg);
    if (gitState.conflict.actionLabel && gitState.conflict.onAction) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = gitState.conflict.actionLabel;
      btn.disabled = gitState.busy;
      btn.addEventListener('click', () => {
        const fn = gitState.conflict && gitState.conflict.onAction;
        if (fn) void fn();
      });
      bar.appendChild(btn);
    }
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.textContent = 'Dismiss';
    dismiss.addEventListener('click', () => setGitConflict(null));
    bar.appendChild(dismiss);
  }

  function syncGitWorkspaceOptions() {
    const sel = $('git-workspace');
    if (!sel) return;
    const seen = [];
    const add = (cwd) => {
      if (typeof cwd === 'string') {
        const c = cwd.trim().replace(/\/+$/, '');
        if (c && !seen.includes(c)) seen.push(c);
      }
    };
    add(activePanelWorkspaceCwd());
    if (Array.isArray(ctx.wsKnownWorkspaces)) {
      for (const w of ctx.wsKnownWorkspaces) add(w);
    }
    if (ctx.caps && ctx.caps.workspaceCwd) add(ctx.caps.workspaceCwd);
    if (
      ctx.caps &&
      ctx.caps.remoteControl &&
      ctx.caps.remoteControl.daemon &&
      Array.isArray(ctx.caps.remoteControl.daemon.workspaces)
    ) {
      for (const w of ctx.caps.remoteControl.daemon.workspaces) {
        if (w && w.cwd) add(w.cwd);
      }
    }
    const current = gitState.workspace || seen[0] || '';
    sel.textContent = '';
    if (seen.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Default workspace';
      sel.appendChild(opt);
      gitState.workspace = '';
      return;
    }
    for (const cwd of seen) {
      const opt = document.createElement('option');
      opt.value = cwd;
      opt.textContent = cwd;
      if (cwd === current) opt.selected = true;
      sel.appendChild(opt);
    }
    gitState.workspace = sel.value;
  }

  function formatRelativeGitDate(epochSec) {
    if (typeof epochSec !== 'number' || !Number.isFinite(epochSec)) return '';
    const diffSec = Math.max(0, Math.floor(Date.now() / 1000) - epochSec);
    if (diffSec < 60) return 'just now';
    if (diffSec < 3600) return Math.floor(diffSec / 60) + 'm ago';
    if (diffSec < 86400) return Math.floor(diffSec / 3600) + 'h ago';
    if (diffSec < 2592000) return Math.floor(diffSec / 86400) + 'd ago';
    try {
      return new Date(epochSec * 1000).toLocaleDateString();
    } catch {
      return '';
    }
  }

  function gitQueryString(extra) {
    const params = new URLSearchParams();
    const cwd = gitWorkspaceCwd();
    if (cwd) params.set('workspace', cwd);
    if (extra) {
      for (const k of Object.keys(extra)) {
        if (extra[k] !== undefined && extra[k] !== null && extra[k] !== '') {
          params.set(k, String(extra[k]));
        }
      }
    }
    const qs = params.toString();
    return qs ? '?' + qs : '';
  }

  function renderGitStatusBar() {
    const bar = $('git-status-bar');
    const valEl = $('more-git-val');
    bar.textContent = '';
    const st = gitState.status;
    if (!st) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    if (!st.branch) {
      const b = document.createElement('span');
      b.className = 'git-badge warn';
      b.textContent = 'Not a Git repository';
      bar.appendChild(b);
      if (valEl) valEl.textContent = '';
      return;
    }
    const branchBadge = document.createElement('span');
    branchBadge.className = 'git-badge branch';
    branchBadge.textContent =
      (st.detached ? 'detached ' : '') + st.branch;
    bar.appendChild(branchBadge);
    if (valEl) valEl.textContent = st.branch;

    if (st.operation) {
      const op = document.createElement('span');
      op.className = 'git-badge danger';
      op.textContent = st.operation;
      bar.appendChild(op);
    }
    if (typeof st.ahead === 'number' && st.ahead > 0) {
      const a = document.createElement('span');
      a.className = 'git-badge ok';
      a.textContent = '+' + st.ahead + ' ahead';
      bar.appendChild(a);
    }
    if (typeof st.behind === 'number' && st.behind > 0) {
      const b = document.createElement('span');
      b.className = 'git-badge warn';
      b.textContent = '-' + st.behind + ' behind';
      bar.appendChild(b);
    }
    const counts = [];
    if (st.staged > 0) counts.push(st.staged + ' staged');
    if (st.unstaged > 0) counts.push(st.unstaged + ' unstaged');
    if (st.untracked > 0) counts.push(st.untracked + ' untracked');
    if (st.conflicted > 0) counts.push(st.conflicted + ' conflicted');
    const summary = document.createElement('span');
    summary.className =
      'git-badge ' + (counts.length === 0 ? 'ok' : st.conflicted > 0 ? 'danger' : 'warn');
    summary.textContent = counts.length === 0 ? 'clean' : counts.join(', ');
    bar.appendChild(summary);
  }

  function renderGitFileHunks(container, data) {
    container.textContent = '';
    if (!data) return;
    if (data.loading) {
      const p = document.createElement('div');
      p.className = 'git-diff-line';
      p.textContent = 'Loading diff...';
      container.appendChild(p);
      return;
    }
    if (data.error) {
      const p = document.createElement('div');
      p.className = 'git-diff-line git-diff-del';
      p.textContent = data.error;
      container.appendChild(p);
      return;
    }
    if (!data.available || !Array.isArray(data.hunks) || data.hunks.length === 0) {
      const p = document.createElement('div');
      p.className = 'git-diff-line';
      p.textContent = 'No textual diff hunks available (binary or empty).';
      container.appendChild(p);
      return;
    }
    for (const h of data.hunks) {
      const hdr = document.createElement('div');
      hdr.className = 'git-hunk-hdr';
      hdr.textContent =
        '@@ -' +
        h.oldStart +
        ',' +
        h.oldLines +
        ' +' +
        h.newStart +
        ',' +
        h.newLines +
        ' @@';
      container.appendChild(hdr);
      const lines = Array.isArray(h.lines) ? h.lines : [];
      for (const line of lines) {
        const div = document.createElement('div');
        const prefix = typeof line === 'string' ? line.charAt(0) : '';
        div.className =
          'git-diff-line' +
          (prefix === '+'
            ? ' git-diff-add'
            : prefix === '-'
              ? ' git-diff-del'
              : '');
        div.textContent = String(line);
        container.appendChild(div);
      }
    }
    if (data.truncated) {
      const trunc = document.createElement('div');
      trunc.className = 'git-hunk-hdr';
      trunc.textContent = '(diff output truncated by daemon size cap)';
      container.appendChild(trunc);
    }
  }

  function renderGitDiffFiles() {
    const list = $('git-diff-files');
    const empty = $('git-diff-empty');
    const summary = $('git-diff-summary');
    const quickOps = $('git-quick-ops');
    list.textContent = '';
    quickOps.hidden = !gitOwnerOn();
    $('git-commit-btn').disabled = gitState.busy;
    $('git-pull-btn').disabled = gitState.busy;
    $('git-pull-rebase-btn').disabled = gitState.busy;
    $('git-push-btn').disabled = gitState.busy;

    const d = gitState.diff;
    if (!d) {
      summary.textContent = 'Loading changes...';
      empty.hidden = true;
      return;
    }
    if (!d.available) {
      summary.textContent = 'Git diff is unavailable for this workspace.';
      empty.hidden = true;
      return;
    }
    const files = Array.isArray(d.files) ? d.files : [];
    summary.textContent =
      d.filesCount +
      ' file' +
      (d.filesCount === 1 ? '' : 's') +
      ' changed (+' +
      (d.linesAdded || 0) +
      ' / -' +
      (d.linesRemoved || 0) +
      ')' +
      (d.hiddenCount > 0 ? ' (' + d.hiddenCount + ' more omitted)' : '');
    empty.hidden = files.length > 0;

    for (const f of files) {
      const key = (f.oldPath ? f.oldPath + '\0' : '') + f.path;
      const row = document.createElement('div');
      row.className = 'git-file-row';

      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'git-file-head';
      head.setAttribute(
        'aria-expanded',
        String(gitState.expandedFileKey === key),
      );

      const pathEl = document.createElement('span');
      pathEl.className = 'git-file-path';
      pathEl.textContent = f.oldPath ? f.oldPath + ' -> ' + f.path : f.path;
      head.appendChild(pathEl);

      if (f.isUntracked) {
        const b = document.createElement('span');
        b.className = 'git-badge ok';
        b.textContent = 'new';
        head.appendChild(b);
      }
      if (f.isDeleted) {
        const b = document.createElement('span');
        b.className = 'git-badge danger';
        b.textContent = 'del';
        head.appendChild(b);
      }
      if (f.isBinary) {
        const b = document.createElement('span');
        b.className = 'git-badge';
        b.textContent = 'bin';
        head.appendChild(b);
      } else {
        const add = document.createElement('span');
        add.className = 'git-stat-add';
        add.textContent = '+' + (f.added || 0);
        const del = document.createElement('span');
        del.className = 'git-stat-del';
        del.textContent = '-' + (f.removed || 0);
        head.appendChild(add);
        head.appendChild(del);
      }
      if (f.truncated) {
        const b = document.createElement('span');
        b.className = 'git-badge warn';
        b.textContent = 'trunc';
        head.appendChild(b);
      }

      head.addEventListener('click', () => {
        if (gitState.expandedFileKey === key) {
          gitState.expandedFileKey = null;
          renderGitDiffFiles();
        } else {
          gitState.expandedFileKey = key;
          renderGitDiffFiles();
          void loadGitFileHunks(f.path, f.oldPath, key);
        }
      });
      row.appendChild(head);

      if (gitState.expandedFileKey === key) {
        const view = document.createElement('div');
        view.className = 'git-diff-view';
        renderGitFileHunks(view, gitState.fileHunks[key]);
        row.appendChild(view);
      }
      list.appendChild(row);
    }
  }

  function renderGitBranches() {
    const localEl = $('git-branches-local');
    const localEmpty = $('git-branches-local-empty');
    const remoteEl = $('git-branches-remote');
    const remoteEmpty = $('git-branches-remote-empty');
    const createCard = $('git-branch-create-card');
    localEl.textContent = '';
    remoteEl.textContent = '';
    const isOwner = gitOwnerOn();
    createCard.hidden = !isOwner;
    $('git-new-branch-submit').disabled = gitState.busy;

    const data = gitState.branches;
    if (!data || !data.available) {
      localEmpty.hidden = false;
      remoteEmpty.hidden = false;
      return;
    }
    const locals = Array.isArray(data.local) ? data.local : [];
    const remotes = Array.isArray(data.remote) ? data.remote : [];
    localEmpty.hidden = locals.length > 0;
    remoteEmpty.hidden = remotes.length > 0;

    const renderList = (container, items, isRemote) => {
      for (const br of items) {
        const item = document.createElement('div');
        item.className = 'git-item';

        const head = document.createElement('div');
        head.className = 'git-item-head';

        const title = document.createElement('span');
        title.className = 'git-item-title git-file-path';
        title.textContent = br.name;
        head.appendChild(title);

        if (br.isHead) {
          const b = document.createElement('span');
          b.className = 'git-badge ok';
          b.textContent = data.detached ? 'HEAD (detached)' : 'HEAD';
          head.appendChild(b);
        } else if (isOwner) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.textContent = 'Checkout';
          btn.disabled = gitState.busy;
          btn.addEventListener('click', () => {
            void runGitCheckout(br.name, false);
          });
          head.appendChild(btn);
        }
        item.appendChild(head);

        const metaParts = [];
        if (br.upstream) {
          metaParts.push(
            br.upstream + (br.upstreamGone ? ' [gone]' : ''),
          );
        }
        if (br.ahead > 0) metaParts.push('+' + br.ahead + ' ahead');
        if (br.behind > 0) metaParts.push('-' + br.behind + ' behind');
        if (br.commitDate) {
          metaParts.push(formatRelativeGitDate(br.commitDate));
        }
        if (br.commitSubject) metaParts.push(br.commitSubject);
        if (!isRemote && metaParts.length > 0) {
          const meta = document.createElement('div');
          meta.className = 'git-item-meta';
          meta.textContent = metaParts.join(' - ');
          item.appendChild(meta);
        } else if (isRemote && br.commitSubject) {
          const meta = document.createElement('div');
          meta.className = 'git-item-meta';
          meta.textContent =
            (br.commitDate ? formatRelativeGitDate(br.commitDate) + ' - ' : '') +
            br.commitSubject;
          item.appendChild(meta);
        }
        container.appendChild(item);
      }
    };

    renderList(localEl, locals, false);
    renderList(remoteEl, remotes, true);
  }

  function renderGitLog() {
    const list = $('git-log-list');
    const empty = $('git-log-empty');
    const moreBtn = $('git-log-more');
    list.textContent = '';
    const entries = gitState.logEntries;
    empty.hidden = entries.length > 0;
    moreBtn.hidden = !gitState.logHasMore;
    moreBtn.disabled = gitState.busy;

    for (const c of entries) {
      const item = document.createElement('div');
      item.className = 'git-item';

      const head = document.createElement('div');
      head.className = 'git-item-head';

      const shaBtn = document.createElement('button');
      shaBtn.type = 'button';
      shaBtn.className = 'git-file-head git-log-head';
      shaBtn.setAttribute(
        'aria-expanded',
        String(gitState.expandedSha === c.sha),
      );

      const sha = document.createElement('span');
      sha.className = 'git-badge branch';
      sha.textContent = c.shortSha || c.sha.slice(0, 7);

      const subj = document.createElement('span');
      subj.className = 'git-item-title';
      subj.style.flex = '1 1 auto';
      subj.textContent = c.subject || '(no subject)';

      shaBtn.appendChild(sha);
      shaBtn.appendChild(subj);
      shaBtn.addEventListener('click', () => {
        if (gitState.expandedSha === c.sha) {
          gitState.expandedSha = null;
          renderGitLog();
        } else {
          gitState.expandedSha = c.sha;
          renderGitLog();
          void loadGitCommitDetail(c.sha);
        }
      });
      head.appendChild(shaBtn);
      item.appendChild(head);

      if (c.refs) {
        const refsWrap = document.createElement('div');
        refsWrap.className = 'git-actions';
        refsWrap.style.marginTop = '4px';
        for (const part of String(c.refs).split(',')) {
          const trimmed = part.trim();
          if (!trimmed) continue;
          const badge = document.createElement('span');
          badge.className = 'git-badge ok';
          badge.textContent = trimmed;
          refsWrap.appendChild(badge);
        }
        item.appendChild(refsWrap);
      }

      const meta = document.createElement('div');
      meta.className = 'git-item-meta';
      meta.textContent =
        (c.authorName || 'unknown') +
        (c.authorDate ? ' - ' + formatRelativeGitDate(c.authorDate) : '');
      item.appendChild(meta);

      if (gitState.expandedSha === c.sha) {
        const detailBox = document.createElement('div');
        detailBox.className = 'git-commit-detail';
        const detail = gitState.commitDetails[c.sha];
        if (!detail || detail.loading) {
          detailBox.textContent = 'Loading commit details...';
        } else if (detail.error) {
          detailBox.textContent = detail.error;
        } else {
          const fullSha = document.createElement('div');
          fullSha.className = 'git-item-meta';
          fullSha.textContent = 'SHA: ' + (detail.sha || c.sha);
          detailBox.appendChild(fullSha);
          if (detail.body) {
            const bodyPre = document.createElement('div');
            bodyPre.className = 'git-commit-body';
            bodyPre.textContent = detail.body;
            detailBox.appendChild(bodyPre);
          }
          const files = Array.isArray(detail.files) ? detail.files : [];
          for (const f of files) {
            const fRow = document.createElement('div');
            fRow.className = 'git-item-head';
            const p = document.createElement('span');
            p.className = 'git-file-path';
            p.textContent = f.path;
            const s = document.createElement('span');
            s.textContent = f.isBinary
              ? 'binary'
              : '+' + (f.added || 0) + ' / -' + (f.removed || 0);
            fRow.appendChild(p);
            fRow.appendChild(s);
            detailBox.appendChild(fRow);
          }
        }
        item.appendChild(detailBox);
      }

      list.appendChild(item);
    }
  }

  function renderGitWorktrees() {
    const list = $('git-worktrees-list');
    const empty = $('git-worktrees-empty');
    list.textContent = '';
    const data = gitState.worktrees;
    const items = data && Array.isArray(data.worktrees) ? data.worktrees : [];
    empty.hidden = items.length > 0;
    const isOwner = gitOwnerOn();

    for (const wt of items) {
      const card = document.createElement('div');
      card.className = 'git-item';

      const head = document.createElement('div');
      head.className = 'git-item-head';

      const title = document.createElement('span');
      title.className = 'git-item-title git-file-path';
      title.textContent =
        wt.branch || (wt.detached ? 'detached ' + String(wt.head || '').slice(0, 7) : wt.path);
      head.appendChild(title);

      const badges = document.createElement('div');
      badges.style.display = 'flex';
      badges.style.gap = '4px';
      badges.style.flexWrap = 'wrap';
      if (wt.isMain) {
        const b = document.createElement('span');
        b.className = 'git-badge ok';
        b.textContent = 'main';
        badges.appendChild(b);
      }
      if (wt.isWorkspace) {
        const b = document.createElement('span');
        b.className = 'git-badge';
        b.textContent = 'workspace';
        badges.appendChild(b);
      }
      if (wt.locked) {
        const b = document.createElement('span');
        b.className = 'git-badge warn';
        b.textContent = 'locked';
        badges.appendChild(b);
      }
      if (wt.prunable) {
        const b = document.createElement('span');
        b.className = 'git-badge warn';
        b.textContent = 'prunable';
        badges.appendChild(b);
      }
      const st = gitState.worktreeStatuses[wt.path];
      if (st && st.available) {
        const dirty =
          (st.staged || 0) +
          (st.unstaged || 0) +
          (st.untracked || 0) +
          (st.conflicted || 0);
        const sb = document.createElement('span');
        sb.className = 'git-badge ' + (dirty > 0 ? 'warn' : 'ok');
        sb.textContent = dirty > 0 ? dirty + ' dirty' : 'clean';
        badges.appendChild(sb);
      }
      head.appendChild(badges);
      card.appendChild(head);

      const pathMeta = document.createElement('div');
      pathMeta.className = 'git-item-meta git-file-path';
      pathMeta.textContent = wt.path;
      card.appendChild(pathMeta);

      if (wt.sessionSummary) {
        const sm = wt.sessionSummary;
        const liveCount = sm.liveSessions || sm.liveCount || 0;
        const totalCount = sm.totalSessions || sm.totalCount || liveCount;
        if (totalCount > 0 || liveCount > 0) {
          const sMeta = document.createElement('div');
          sMeta.className = 'git-item-meta';
          sMeta.textContent =
            'Sessions: ' + liveCount + ' active / ' + totalCount + ' total';
          card.appendChild(sMeta);
        }
      }

      if (isOwner && !wt.isMain && !wt.isWorkspace) {
        const actions = document.createElement('div');
        actions.className = 'git-actions';
        if (gitState.forceRemovePath === wt.path) {
          const forceBtn = document.createElement('button');
          forceBtn.type = 'button';
          forceBtn.textContent = 'Force remove';
          forceBtn.disabled = gitState.busy;
          forceBtn.addEventListener('click', () => {
            void runGitRemoveWorktree(wt.path, true);
          });
          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.textContent = 'Cancel';
          cancelBtn.addEventListener('click', () => {
            gitState.forceRemovePath = null;
            gitState.confirmRemovePath = null;
            renderGitWorktrees();
          });
          actions.appendChild(forceBtn);
          actions.appendChild(cancelBtn);
        } else if (gitState.confirmRemovePath === wt.path) {
          const confirmBtn = document.createElement('button');
          confirmBtn.type = 'button';
          confirmBtn.textContent = 'Confirm remove';
          confirmBtn.disabled = gitState.busy;
          confirmBtn.addEventListener('click', () => {
            void runGitRemoveWorktree(wt.path, false);
          });
          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.textContent = 'Cancel';
          cancelBtn.addEventListener('click', () => {
            gitState.confirmRemovePath = null;
            renderGitWorktrees();
          });
          actions.appendChild(confirmBtn);
          actions.appendChild(cancelBtn);
        } else {
          const remBtn = document.createElement('button');
          remBtn.type = 'button';
          remBtn.textContent = 'Remove';
          remBtn.disabled = gitState.busy;
          remBtn.addEventListener('click', () => {
            gitState.confirmRemovePath = wt.path;
            gitState.forceRemovePath = null;
            renderGitWorktrees();
          });
          actions.appendChild(remBtn);
        }
        card.appendChild(actions);
      }
      list.appendChild(card);
    }
  }

  function renderGitRemotes() {
    const addCard = $('git-remote-add-card');
    const isOwner = gitOwnerOn();
    if (addCard) addCard.hidden = !isOwner;
    const submitBtn = $('git-remote-add-submit');
    if (submitBtn) submitBtn.disabled = gitState.busy;

    const list = $('git-remotes-list');
    const empty = $('git-remotes-empty');
    if (!list || !empty) return;
    list.textContent = '';

    const data = gitState.remotes;
    const items = data && Array.isArray(data.remotes) ? data.remotes : [];
    empty.hidden = items.length > 0;
    if (items.length === 0) return;

    for (const rem of items) {
      if (!rem || typeof rem.name !== 'string') continue;
      const card = document.createElement('div');
      card.className = 'git-branch-row git-remote-row';

      const info = document.createElement('div');
      info.className = 'git-remote-info';

      const head = document.createElement('div');
      head.className = 'git-remote-head';
      const nameEl = document.createElement('strong');
      nameEl.textContent = rem.name;
      head.appendChild(nameEl);

      if (rem.promisor) {
        const b = document.createElement('span');
        b.className = 'git-badge warn';
        b.textContent = rem.partialCloneFilter
          ? 'promisor (' + rem.partialCloneFilter + ')'
          : 'promisor';
        head.appendChild(b);
      }
      if (rem.customRefspec) {
        const b = document.createElement('span');
        b.className = 'git-badge';
        b.textContent = 'custom refspec';
        head.appendChild(b);
      }
      if (typeof rem.extraFetchUrls === 'number' && rem.extraFetchUrls > 0) {
        const b = document.createElement('span');
        b.className = 'git-badge';
        b.textContent = '+' + rem.extraFetchUrls + ' fetch URL';
        head.appendChild(b);
      }
      if (typeof rem.extraPushUrls === 'number' && rem.extraPushUrls > 0) {
        const b = document.createElement('span');
        b.className = 'git-badge';
        b.textContent = '+' + rem.extraPushUrls + ' push URL';
        head.appendChild(b);
      }
      info.appendChild(head);

      const fetchLine = document.createElement('div');
      fetchLine.className = 'git-item-meta git-remote-url';
      fetchLine.textContent = 'fetch: ' + (rem.fetchUrl || '');
      info.appendChild(fetchLine);

      if (rem.pushUrl && rem.pushUrl !== rem.fetchUrl) {
        const pushLine = document.createElement('div');
        pushLine.className = 'git-item-meta git-remote-url';
        pushLine.textContent = 'push: ' + rem.pushUrl;
        info.appendChild(pushLine);
      }

      card.appendChild(info);

      if (isOwner) {
        const actions = document.createElement('div');
        actions.className = 'git-actions';
        if (gitState.confirmRemoveRemote === rem.name) {
          const confirmBtn = document.createElement('button');
          confirmBtn.type = 'button';
          confirmBtn.textContent = 'Confirm remove';
          confirmBtn.disabled = gitState.busy;
          confirmBtn.addEventListener('click', () => {
            void runGitRemoveRemote(rem.name);
          });
          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.textContent = 'Cancel';
          cancelBtn.addEventListener('click', () => {
            gitState.confirmRemoveRemote = null;
            renderGitRemotes();
          });
          actions.appendChild(confirmBtn);
          actions.appendChild(cancelBtn);
        } else {
          const remBtn = document.createElement('button');
          remBtn.type = 'button';
          remBtn.textContent = 'Remove';
          remBtn.disabled = gitState.busy;
          remBtn.addEventListener('click', () => {
            gitState.confirmRemoveRemote = rem.name;
            renderGitRemotes();
          });
          actions.appendChild(remBtn);
        }
        card.appendChild(actions);
      }

      list.appendChild(card);
    }
  }

  function selectGitSubtab(tab) {
    gitState.subtab = tab;
    for (const t of ['diff', 'branches', 'log', 'worktrees', 'remotes']) {
      const btn = $('git-tab-' + t);
      const pane = $('git-pane-' + t);
      if (btn) btn.setAttribute('aria-selected', String(t === tab));
      if (pane) pane.hidden = t !== tab;
    }
    if (tab === 'diff') void loadGitDiff();
    if (tab === 'branches') void loadGitBranches();
    if (tab === 'log') void loadGitLog(true);
    if (tab === 'worktrees') void loadGitWorktrees();
    if (tab === 'remotes') void loadGitRemotes();
  }

  function renderGitPanel() {
    renderGitStatusBar();
    renderGitDiffFiles();
    renderGitBranches();
    renderGitLog();
    renderGitWorktrees();
    renderGitRemotes();
  }

  async function loadGitStatus() {
    if (!token() || !workspaceGitOn()) return;
    try {
      const res = await fetch('/rc/workspace/git' + gitQueryString(), {
        headers: panelAuthHeaders(false),
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body) {
        gitState.status = body;
        renderGitStatusBar();
      } else {
        setGitNote(describeFailure(res, body, 'loading git status'));
      }
    } catch (e) {
      setGitNote(failureOf(e, 'loading git status'));
    }
  }

  async function loadGitDiff() {
    if (!token() || !workspaceGitOn()) return;
    try {
      const res = await fetch('/rc/workspace/git/diff' + gitQueryString(), {
        headers: panelAuthHeaders(false),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setGitNote(describeFailure(res, body, 'loading git diff'));
        return;
      }
      gitState.diff = body;
      gitState.fileHunks = {};
      renderGitDiffFiles();
    } catch (e) {
      setGitNote(failureOf(e, 'loading git diff'));
    }
  }

  async function loadGitFileHunks(filePath, oldPath, key) {
    if (!token() || !workspaceGitOn()) return;
    gitState.fileHunks[key] = { loading: true };
    renderGitDiffFiles();
    try {
      const res = await fetch(
        '/rc/workspace/git/diff/file' +
          gitQueryString({ path: filePath, oldPath: oldPath }),
        { headers: panelAuthHeaders(false) },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        gitState.fileHunks[key] = {
          error: describeFailure(res, body, 'loading file diff'),
        };
      } else {
        gitState.fileHunks[key] = body;
      }
      renderGitDiffFiles();
    } catch (e) {
      gitState.fileHunks[key] = {
        error: failureOf(e, 'loading file diff'),
      };
      renderGitDiffFiles();
    }
  }

  async function loadGitBranches() {
    if (!token() || !workspaceGitOn()) return;
    try {
      const res = await fetch(
        '/rc/workspace/git/branches' + gitQueryString(),
        { headers: panelAuthHeaders(false) },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setGitNote(describeFailure(res, body, 'loading branches'));
        return;
      }
      gitState.branches = body;
      renderGitBranches();
    } catch (e) {
      setGitNote(failureOf(e, 'loading branches'));
    }
  }

  async function loadGitLog(reset) {
    if (!token() || !workspaceGitOn()) return;
    if (reset) {
      gitState.logSkip = 0;
      gitState.logEntries = [];
    }
    const limit = 25;
    try {
      const res = await fetch(
        '/rc/workspace/git/log' +
          gitQueryString({
            limit: limit,
            skip: gitState.logSkip,
            search: gitState.logSearch,
            all: gitState.logAll ? '1' : '',
          }),
        { headers: panelAuthHeaders(false) },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setGitNote(describeFailure(res, body, 'loading git log'));
        return;
      }
      const next = Array.isArray(body.entries) ? body.entries : [];
      gitState.logEntries = reset
        ? next
        : gitState.logEntries.concat(next);
      gitState.logSkip = gitState.logEntries.length;
      gitState.logHasMore = body.hasMore === true;
      renderGitLog();
    } catch (e) {
      setGitNote(failureOf(e, 'loading git log'));
    }
  }

  async function loadGitCommitDetail(sha) {
    if (!token() || !workspaceGitOn()) return;
    gitState.commitDetails[sha] = { loading: true };
    renderGitLog();
    try {
      const res = await fetch(
        '/rc/workspace/git/log/commit' + gitQueryString({ sha: sha }),
        { headers: panelAuthHeaders(false) },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        gitState.commitDetails[sha] = {
          error: describeFailure(res, body, 'loading commit details'),
        };
      } else {
        gitState.commitDetails[sha] = body;
      }
      renderGitLog();
    } catch (e) {
      gitState.commitDetails[sha] = {
        error: failureOf(e, 'loading commit details'),
      };
      renderGitLog();
    }
  }

  async function loadGitWorktrees() {
    if (!token() || !workspaceGitOn()) return;
    try {
      const res = await fetch(
        '/rc/workspace/git/worktrees' + gitQueryString(),
        { headers: panelAuthHeaders(false) },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setGitNote(describeFailure(res, body, 'loading worktrees'));
        return;
      }
      gitState.worktrees = body;
      gitState.worktreeStatuses = {};
      renderGitWorktrees();
      const paths = Array.isArray(body.worktrees)
        ? body.worktrees.map((w) => w.path).filter(Boolean)
        : [];
      if (paths.length > 0) {
        const payload = { paths: paths };
        const cwd = gitWorkspaceCwd();
        if (cwd) payload.workspace = cwd;
        const stRes = await fetch('/rc/workspace/git/worktrees/statuses', {
          method: 'POST',
          headers: panelAuthHeaders(true),
          body: JSON.stringify(payload),
        });
        const stBody = await stRes.json().catch(() => null);
        if (stRes.ok && stBody && Array.isArray(stBody.items)) {
          const map = {};
          for (const it of stBody.items) {
            if (it && it.path) map[it.path] = it;
          }
          gitState.worktreeStatuses = map;
          renderGitWorktrees();
        }
      }
    } catch (e) {
      setGitNote(failureOf(e, 'loading worktrees'));
    }
  }

  async function loadGitRemotes() {
    if (!token() || !workspaceGitOn()) return;
    try {
      const res = await fetch(
        '/rc/workspace/git/remotes' + gitQueryString(),
        { headers: panelAuthHeaders(false) },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setGitNote(describeFailure(res, body, 'loading git remotes'));
        return;
      }
      gitState.remotes = body;
      gitState.confirmRemoveRemote = null;
      renderGitRemotes();
    } catch (e) {
      setGitNote(failureOf(e, 'loading git remotes'));
    }
  }

  async function loadGitPanel() {
    setGitNote('');
    setGitConflict(null);
    await loadGitStatus();
    if (gitState.subtab === 'diff') await loadGitDiff();
    else if (gitState.subtab === 'branches') await loadGitBranches();
    else if (gitState.subtab === 'log') await loadGitLog(true);
    else if (gitState.subtab === 'worktrees') await loadGitWorktrees();
    else if (gitState.subtab === 'remotes') await loadGitRemotes();
  }

  async function runGitCheckout(ref, stash) {
    if (!token() || gitState.busy) return;
    gitState.busy = true;
    setGitConflict(null);
    renderGitPanel();
    const payload = { ref: ref };
    if (stash) payload.stash = true;
    const cwd = gitWorkspaceCwd();
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch('/rc/workspace/git/checkout', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        if (
          res.status === 409 &&
          body &&
          body.code === 'dirty_working_tree' &&
          !stash
        ) {
          setGitConflict({
            message:
              'Working tree has uncommitted changes. Auto-stash and checkout ' +
              ref +
              '?',
            actionLabel: 'Stash & checkout',
            onAction: () => runGitCheckout(ref, true),
          });
        } else {
          setGitNote(describeFailure(res, body, 'checking out ' + ref));
        }
      } else {
        setGitNote(
          'Switched to ' +
            (body.branch || ref) +
            (body.stashSha ? ' (stashed as ' + body.stashSha.slice(0, 7) + ')' : '') +
            '.',
        );
        await loadGitPanel();
      }
    } catch (e) {
      setGitNote(failureOf(e, 'checking out ' + ref));
    } finally {
      gitState.busy = false;
      renderGitPanel();
    }
  }

  async function runGitCreateBranch(name, startPoint) {
    if (!token() || gitState.busy) return;
    gitState.busy = true;
    setGitConflict(null);
    renderGitPanel();
    const payload = { name: name };
    if (startPoint) payload.startPoint = startPoint;
    const cwd = gitWorkspaceCwd();
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch('/rc/workspace/git/branch', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setGitNote(describeFailure(res, body, 'creating branch'));
      } else {
        $('git-new-branch-name').value = '';
        $('git-new-branch-start').value = '';
        setGitNote('Created and switched to branch ' + name + '.');
        await loadGitPanel();
      }
    } catch (e) {
      setGitNote(failureOf(e, 'creating branch'));
    } finally {
      gitState.busy = false;
      renderGitPanel();
    }
  }

  async function runGitCommit(message, all) {
    if (!token() || gitState.busy) return;
    gitState.busy = true;
    setGitConflict(null);
    renderGitPanel();
    const payload = { message: message, all: !!all };
    const cwd = gitWorkspaceCwd();
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch('/rc/workspace/git/commit', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setGitNote(describeFailure(res, body, 'committing changes'));
      } else {
        $('git-commit-msg').value = '';
        setGitNote(
          'Committed ' +
            (body.sha ? body.sha.slice(0, 7) + ' ' : '') +
            (body.subject || ''),
        );
        await loadGitPanel();
      }
    } catch (e) {
      setGitNote(failureOf(e, 'committing changes'));
    } finally {
      gitState.busy = false;
      renderGitPanel();
    }
  }

  async function runGitPull(opts) {
    if (!token() || gitState.busy) return;
    gitState.busy = true;
    setGitConflict(null);
    renderGitPanel();
    const payload = Object.assign({}, opts || {});
    const cwd = gitWorkspaceCwd();
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch('/rc/workspace/git/pull', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        if (
          res.status === 409 &&
          body &&
          body.code === 'dirty_working_tree' &&
          !payload.stash
        ) {
          setGitConflict({
            message:
              'Working tree is dirty. Auto-stash and retry pull?',
            actionLabel: 'Stash & pull',
            onAction: () =>
              runGitPull(Object.assign({}, opts || {}, { stash: true })),
          });
        } else {
          setGitNote(describeFailure(res, body, 'pulling changes'));
        }
      } else {
        setGitNote(
          body && body.stashRestoreConflict
            ? 'Pulled, but restoring auto-stash had conflicts (stash kept).'
            : 'Pull completed.',
        );
        await loadGitPanel();
      }
    } catch (e) {
      setGitNote(failureOf(e, 'pulling changes'));
    } finally {
      gitState.busy = false;
      renderGitPanel();
    }
  }

  async function runGitPush(opts) {
    if (!token() || gitState.busy) return;
    gitState.busy = true;
    setGitConflict(null);
    renderGitPanel();
    const payload = Object.assign({}, opts || {});
    const cwd = gitWorkspaceCwd();
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch('/rc/workspace/git/push', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setGitNote(describeFailure(res, body, 'pushing commits'));
      } else {
        setGitNote('Push completed.');
        await loadGitPanel();
      }
    } catch (e) {
      setGitNote(failureOf(e, 'pushing commits'));
    } finally {
      gitState.busy = false;
      renderGitPanel();
    }
  }

  async function runGitRemoveWorktree(wtPath, force) {
    if (!token() || gitState.busy) return;
    gitState.busy = true;
    setGitConflict(null);
    renderGitPanel();
    const payload = { path: wtPath, force: !!force };
    const cwd = gitWorkspaceCwd();
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch('/rc/workspace/git/worktrees/remove', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        const code = body && body.code;
        if (
          res.status === 409 &&
          !force &&
          (code === 'worktree_dirty' || code === 'worktree_unmerged_commits')
        ) {
          gitState.forceRemovePath = wtPath;
          gitState.confirmRemovePath = null;
          setGitNote(
            (body && body.error) ||
              'Worktree has dirty or unmerged changes. Use Force remove to proceed.',
          );
        } else {
          gitState.confirmRemovePath = null;
          gitState.forceRemovePath = null;
          setGitNote(describeFailure(res, body, 'removing worktree'));
        }
      } else {
        gitState.confirmRemovePath = null;
        gitState.forceRemovePath = null;
        setGitNote(
          body && body.directoryRemains
            ? 'Worktree pruned (directory still on disk).'
            : 'Worktree removed.',
        );
        await loadGitWorktrees();
      }
    } catch (e) {
      setGitNote(failureOf(e, 'removing worktree'));
    } finally {
      gitState.busy = false;
      renderGitPanel();
    }
  }

  async function runGitAddRemote(name, url) {
    if (!token() || gitState.busy) return;
    gitState.busy = true;
    setGitNote('');
    renderGitPanel();
    const payload = { name: name, url: url };
    const cwd = gitWorkspaceCwd();
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch('/rc/workspace/git/remote', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setGitNote(describeFailure(res, body, 'adding remote ' + name));
      } else {
        if ($('git-remote-name')) $('git-remote-name').value = '';
        if ($('git-remote-url')) $('git-remote-url').value = '';
        gitState.remotes = body;
        setGitNote('Remote "' + name + '" added.');
      }
    } catch (e) {
      setGitNote(failureOf(e, 'adding remote ' + name));
    } finally {
      gitState.busy = false;
      renderGitPanel();
    }
  }

  async function runGitRemoveRemote(name) {
    if (!token() || gitState.busy) return;
    gitState.busy = true;
    setGitNote('');
    renderGitPanel();
    const payload = { name: name };
    const cwd = gitWorkspaceCwd();
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch('/rc/workspace/git/remote/remove', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setGitNote(describeFailure(res, body, 'removing remote ' + name));
      } else {
        gitState.confirmRemoveRemote = null;
        gitState.remotes = body;
        setGitNote('Remote "' + name + '" removed.');
      }
    } catch (e) {
      setGitNote(failureOf(e, 'removing remote ' + name));
    } finally {
      gitState.busy = false;
      renderGitPanel();
    }
  }

  $('git-workspace').addEventListener('change', () => {
    gitState.workspace = $('git-workspace').value;
    gitState.expandedFileKey = null;
    gitState.expandedSha = null;
    gitState.confirmRemovePath = null;
    gitState.forceRemovePath = null;
    gitState.confirmRemoveRemote = null;
    void loadGitPanel();
  });
  $('git-refresh').addEventListener('click', () => {
    void loadGitPanel();
  });
  for (const tabName of ['diff', 'branches', 'log', 'worktrees', 'remotes']) {
    const tabBtn = $('git-tab-' + tabName);
    if (tabBtn) {
      tabBtn.addEventListener('click', () => selectGitSubtab(tabName));
    }
  }
  const remoteAddForm = $('git-remote-add-form');
  if (remoteAddForm) {
    remoteAddForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = $('git-remote-name').value.trim();
      const url = $('git-remote-url').value.trim();
      if (!name || !url) return;
      void runGitAddRemote(name, url);
    });
  }
  $('git-commit-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const msg = $('git-commit-msg').value.trim();
    if (!msg) return;
    void runGitCommit(msg, $('git-commit-all').checked);
  });
  $('git-pull-btn').addEventListener('click', () => {
    void runGitPull({});
  });
  $('git-pull-rebase-btn').addEventListener('click', () => {
    void runGitPull({ rebase: true });
  });
  $('git-push-btn').addEventListener('click', () => {
    void runGitPush({});
  });
  $('git-branch-create-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('git-new-branch-name').value.trim();
    const start = $('git-new-branch-start').value.trim();
    if (!name) return;
    void runGitCreateBranch(name, start || undefined);
  });
  $('git-log-form').addEventListener('submit', (e) => {
    e.preventDefault();
    gitState.logSearch = $('git-log-search').value.trim();
    gitState.logAll = $('git-log-all').checked;
    gitState.expandedSha = null;
    void loadGitLog(true);
  });
  $('git-log-more').addEventListener('click', () => {
    void loadGitLog(false);
  });

  return {
    canCompactContext,
    sessionTranscriptCompactOn,
    workspaceGitOn,
    gitOwnerOn,
    formatRelativeGitDate,
    formatCompactBytes,
    runLiveContextCompact,
    runOfflineTranscriptCompact,
    renderGitStatusBar,
    renderGitFileHunks,
    renderGitDiffFiles,
    renderGitBranches,
    renderGitLog,
    renderGitWorktrees,
    renderGitRemotes,
    syncGitWorkspaceOptions,
    renderGitPanel,
    loadGitPanel,
    loadGitRemotes,
    offlineCompactState,
    gitState,
  };
  });
})();
