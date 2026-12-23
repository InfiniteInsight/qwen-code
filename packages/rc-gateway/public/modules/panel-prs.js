/* Pull request triage, inline merge, and autofix fleet panel (#320). */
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

  register("prs", function (ctx) {
  const {
    $,
    activePanelWorkspaceCwd,
    panelAuthHeaders,
    describeFailure,
    failureOf,
    token,
  } = ctx;

  function prTriageOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(rc && rc.prTriage === true && rc.ownerScope === true);
  }


  // Pull requests triage & inline merge panel (#320)
  const prsState = {
    loading: false,
    prs: [],
    fleet: null,
    fleetBusy: false,
    expandedNumber: null,
    details: {},
    selectedMethod: {},
    confirmMergeNumber: null,
    actionBusyNumber: null,
    note: '',
    readSeq: 0,
  };

  function setPrsNote(text) {
    prsState.note = text || '';
    const el = $('prs-note');
    el.textContent = prsState.note;
    el.hidden = !prsState.note;
  }

  function makeBadge(text, cls) {
    const span = document.createElement('span');
    span.className = 'pr-badge' + (cls ? ' ' + cls : '');
    span.textContent = text;
    return span;
  }

  function renderPrFleetBanner() {
    const banner = $('prs-fleet-banner');
    const fleet = prsState.fleet;
    if (!fleet) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    const running = Array.isArray(fleet.running) ? fleet.running.length : 0;
    const queued = Array.isArray(fleet.queued) ? fleet.queued.length : 0;
    const maxRounds =
      typeof fleet.maxConcurrentRounds === 'number'
        ? fleet.maxConcurrentRounds
        : 2;
    $('prs-fleet-title').textContent = fleet.paused
      ? 'Autofix PR fleet (paused)'
      : 'Autofix PR fleet (active)';
    $('prs-fleet-meta').textContent =
      'Running: ' +
      running +
      '/' +
      maxRounds +
      ' | Queued: ' +
      queued;
    const btn = $('prs-fleet-toggle');
    btn.textContent = fleet.paused ? 'Resume fleet' : 'Pause fleet';
    btn.disabled = prsState.fleetBusy;
  }

  function renderPrsPanel() {
    renderPrFleetBanner();
    const list = $('prs-list');
    const empty = $('prs-empty');
    list.textContent = '';

    const valEl = $('more-prs-val');
    if (valEl) {
      valEl.textContent =
        prsState.prs.length > 0 ? String(prsState.prs.length) : '';
    }

    if (prsState.loading && prsState.prs.length === 0) {
      const p = document.createElement('div');
      p.className = 'pr-meta';
      p.textContent = 'Loading pull requests...';
      list.appendChild(p);
      empty.hidden = true;
      return;
    }
    empty.hidden = prsState.prs.length > 0;

    for (const pr of prsState.prs) {
      const card = document.createElement('div');
      card.className = 'pr-card';
      const isExpanded = prsState.expandedNumber === pr.number;

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'pr-card-btn';
      toggleBtn.setAttribute('aria-expanded', String(isExpanded));

      const head = document.createElement('div');
      head.className = 'pr-head';
      const title = document.createElement('div');
      title.className = 'pr-title';
      title.textContent = '#' + pr.number + ' ' + (pr.title || '');
      head.appendChild(title);
      toggleBtn.appendChild(head);

      const meta = document.createElement('div');
      meta.className = 'pr-meta';
      const author = pr.author ? '@' + pr.author : 'unknown';
      const branch =
        pr.headRefName && pr.baseRefName
          ? pr.headRefName + ' -> ' + pr.baseRefName
          : pr.headRefName || '';
      meta.textContent = branch ? author + ' | ' + branch : author;
      toggleBtn.appendChild(meta);

      const badges = document.createElement('div');
      badges.className = 'pr-badges';
      if (pr.isDraft) badges.appendChild(makeBadge('Draft', 'warn'));
      if (pr.state && pr.state !== 'open') {
        badges.appendChild(
          makeBadge(pr.state, pr.state === 'merged' ? 'ok' : ''),
        );
      }
      if (pr.reviewDecision === 'APPROVED') {
        badges.appendChild(makeBadge('Approved', 'ok'));
      } else if (pr.reviewDecision === 'CHANGES_REQUESTED') {
        badges.appendChild(makeBadge('Changes requested', 'bad'));
      }
      if (pr.checks && typeof pr.checks === 'object') {
        const c = pr.checks;
        if (c.failing > 0) {
          badges.appendChild(makeBadge(c.failing + ' failing', 'bad'));
        } else if (c.pending > 0) {
          badges.appendChild(makeBadge(c.pending + ' pending', 'warn'));
        } else if (c.passing > 0) {
          badges.appendChild(makeBadge(c.passing + ' passing', 'ok'));
        }
      }
      if (badges.childElementCount > 0) toggleBtn.appendChild(badges);

      toggleBtn.addEventListener('click', () => {
        if (prsState.expandedNumber === pr.number) {
          prsState.expandedNumber = null;
          prsState.confirmMergeNumber = null;
          renderPrsPanel();
        } else {
          prsState.expandedNumber = pr.number;
          prsState.confirmMergeNumber = null;
          renderPrsPanel();
          void loadPrDetail(pr.number, false);
        }
      });
      card.appendChild(toggleBtn);

      if (isExpanded) {
        card.appendChild(renderPrDetailNode(pr));
      }
      list.appendChild(card);
    }
  }

  function renderPrDetailNode(pr) {
    const box = document.createElement('div');
    box.className = 'pr-detail';
    const detail = prsState.details[pr.number];
    if (!detail || detail.loading) {
      const loading = document.createElement('div');
      loading.className = 'pr-meta';
      loading.textContent = 'Loading PR decision and merge info...';
      box.appendChild(loading);
      return box;
    }
    if (detail.error) {
      const errEl = document.createElement('div');
      errEl.className = 'pr-meta';
      errEl.textContent = detail.error;
      box.appendChild(errEl);
      return box;
    }

    const dec = detail.decision && detail.decision.decision;
    const mi = detail.mergeInfo;
    const headSha =
      (mi && mi.headSha) || (dec && dec.headSha) || undefined;
    const busy = prsState.actionBusyNumber === pr.number;

    const summaryBadges = document.createElement('div');
    summaryBadges.className = 'pr-badges';
    const mergeable = (mi && mi.mergeable) || (dec && dec.mergeable);
    const mergeState =
      (mi && mi.mergeStateStatus) || (dec && dec.mergeStateStatus);
    if (mergeable) {
      summaryBadges.appendChild(
        makeBadge(
          'Mergeable: ' + mergeable,
          mergeable === 'mergeable'
            ? 'ok'
            : mergeable === 'conflicting'
              ? 'bad'
              : 'warn',
        ),
      );
    }
    if (mergeState) {
      summaryBadges.appendChild(
        makeBadge(
          'State: ' + mergeState,
          mergeState === 'clean'
            ? 'ok'
            : mergeState === 'dirty' || mergeState === 'blocked'
              ? 'bad'
              : 'warn',
        ),
      );
    }
    if (dec && dec.checks) {
      const c = dec.checks;
      const checkCls =
        c.overall === 'passing'
          ? 'ok'
          : c.overall === 'failing'
            ? 'bad'
            : c.overall === 'pending'
              ? 'warn'
              : '';
      summaryBadges.appendChild(
        makeBadge(
          'Checks: ' +
            c.passingCount +
            ' pass / ' +
            c.failingCount +
            ' fail / ' +
            c.pendingCount +
            ' pending',
          checkCls,
        ),
      );
    }
    if (dec && dec.verification) {
      const v = dec.verification;
      const vCls =
        v.status === 'passed'
          ? 'ok'
          : v.status === 'failed'
            ? 'bad'
            : 'warn';
      summaryBadges.appendChild(makeBadge('Verify: ' + v.status, vCls));
    }
    if (summaryBadges.childElementCount > 0) {
      box.appendChild(summaryBadges);
    }

    if (dec && dec.checks && Array.isArray(dec.checks.items)) {
      const failedNames = dec.checks.items
        .filter((item) => item && item.status === 'failing')
        .map((item) => item.name)
        .slice(0, 5);
      if (failedNames.length > 0) {
        const failLine = document.createElement('div');
        failLine.className = 'pr-meta';
        failLine.textContent = 'Failing: ' + failedNames.join(', ');
        box.appendChild(failLine);
      }
    }

    const actions = document.createElement('div');
    actions.className = 'pr-actions';

    const rerunBtn = document.createElement('button');
    rerunBtn.type = 'button';
    rerunBtn.textContent = 'Rerun failed checks';
    rerunBtn.disabled = busy;
    rerunBtn.addEventListener('click', () => {
      void runPrAction(
        pr.number,
        'rerun-failed-checks',
        headSha ? { expectedHeadSha: headSha } : {},
        'Requested rerun of failed checks.',
      );
    });
    actions.appendChild(rerunBtn);

    const updateBtn = document.createElement('button');
    updateBtn.type = 'button';
    updateBtn.textContent = 'Update branch';
    updateBtn.disabled = busy;
    updateBtn.addEventListener('click', () => {
      void runPrAction(
        pr.number,
        'update-branch',
        headSha ? { expectedHeadSha: headSha } : {},
        'Branch update requested.',
      );
    });
    actions.appendChild(updateBtn);

    const autoMergeAllowed = !!(
      (mi && mi.autoMergeAllowed) ||
      (dec && dec.autoMergeAllowed)
    );
    const autoMergeActive = !!(
      (mi && mi.autoMergeRequest) ||
      (dec && dec.autoMergeRequest)
    );

    const allowedMethods =
      (mi &&
        Array.isArray(mi.allowedMergeMethods) &&
        mi.allowedMergeMethods.length > 0 &&
        mi.allowedMergeMethods) ||
      (dec &&
        Array.isArray(dec.allowedMergeMethods) &&
        dec.allowedMergeMethods.length > 0 &&
        dec.allowedMergeMethods) || ['squash', 'merge', 'rebase'];

    const chosenMethod =
      prsState.selectedMethod[pr.number] &&
      allowedMethods.includes(prsState.selectedMethod[pr.number])
        ? prsState.selectedMethod[pr.number]
        : allowedMethods[0];
    prsState.selectedMethod[pr.number] = chosenMethod;

    if (autoMergeAllowed || autoMergeActive) {
      const amBtn = document.createElement('button');
      amBtn.type = 'button';
      amBtn.textContent = autoMergeActive
        ? 'Disable auto-merge'
        : 'Enable auto-merge';
      amBtn.disabled = busy;
      amBtn.addEventListener('click', () => {
        if (autoMergeActive) {
          void runPrAction(
            pr.number,
            'auto-merge/disable',
            {},
            'Auto-merge disabled.',
          );
        } else {
          void runPrAction(
            pr.number,
            'auto-merge',
            {
              method: prsState.selectedMethod[pr.number] || chosenMethod,
              ...(headSha ? { expectedHeadSha: headSha } : {}),
            },
            'Auto-merge enabled.',
          );
        }
      });
      actions.appendChild(amBtn);
    }

    box.appendChild(actions);

    const prOpen =
      (mi ? mi.state === 'open' : pr.state === 'open') &&
      !(mi ? mi.isDraft : pr.isDraft);
    if (prOpen) {
      const mergeRow = document.createElement('div');
      mergeRow.className = 'pr-merge-row';

      const select = document.createElement('select');
      select.setAttribute('aria-label', 'Merge method for PR #' + pr.number);
      for (const m of allowedMethods) {
        const opt = document.createElement('option');
        opt.value = m;
        opt.textContent =
          m === 'squash'
            ? 'Squash and merge'
            : m === 'rebase'
              ? 'Rebase and merge'
              : 'Create merge commit';
        if (m === chosenMethod) opt.selected = true;
        select.appendChild(opt);
      }
      select.addEventListener('change', () => {
        prsState.selectedMethod[pr.number] = select.value;
      });
      mergeRow.appendChild(select);

      const mergeBtn = document.createElement('button');
      mergeBtn.type = 'button';
      mergeBtn.textContent = 'Merge';
      mergeBtn.disabled = busy;
      mergeBtn.addEventListener('click', () => {
        prsState.confirmMergeNumber = pr.number;
        renderPrsPanel();
      });
      mergeRow.appendChild(mergeBtn);
      box.appendChild(mergeRow);

      if (prsState.confirmMergeNumber === pr.number) {
        const confirmBar = document.createElement('div');
        confirmBar.className = 'pr-confirm-bar';
        const msg = document.createElement('span');
        msg.textContent =
          'Merge PR #' +
          pr.number +
          ' using ' +
          (prsState.selectedMethod[pr.number] || chosenMethod) +
          '?';
        confirmBar.appendChild(msg);

        const confirmYes = document.createElement('button');
        confirmYes.type = 'button';
        confirmYes.textContent = 'Confirm merge';
        confirmYes.disabled = busy;
        confirmYes.addEventListener('click', () => {
          prsState.confirmMergeNumber = null;
          void runPrAction(
            pr.number,
            'merge',
            {
              method: prsState.selectedMethod[pr.number] || chosenMethod,
              ...(headSha ? { expectedHeadSha: headSha } : {}),
            },
            'PR #' + pr.number + ' merged.',
            true,
          );
        });
        const confirmNo = document.createElement('button');
        confirmNo.type = 'button';
        confirmNo.textContent = 'Cancel';
        confirmNo.addEventListener('click', () => {
          prsState.confirmMergeNumber = null;
          renderPrsPanel();
        });
        confirmBar.appendChild(confirmYes);
        confirmBar.appendChild(confirmNo);
        box.appendChild(confirmBar);
      }
    }

    return box;
  }

  async function loadPrFleet() {
    if (!token() || !prTriageOn()) return;
    const cwd = activePanelWorkspaceCwd();
    const qs = cwd ? '?workspace=' + encodeURIComponent(cwd) : '';
    try {
      const res = await fetch('/rc/prs/fleet' + qs, {
        headers: panelAuthHeaders(false),
      });
      if (!res.ok) {
        prsState.fleet = null;
        renderPrFleetBanner();
        return;
      }
      const body = await res.json().catch(() => null);
      prsState.fleet = body && typeof body === 'object' ? body : null;
      renderPrFleetBanner();
    } catch {
      prsState.fleet = null;
      renderPrFleetBanner();
    }
  }

  async function loadPrsPanel(refresh) {
    if (!token() || !prTriageOn()) return;
    const seq = ++prsState.readSeq;
    prsState.loading = true;
    renderPrsPanel();
    void loadPrFleet();
    const cwd = activePanelWorkspaceCwd();
    const params = new URLSearchParams();
    const st = $('prs-state').value || 'open';
    params.set('state', st);
    if (refresh) params.set('refresh', '1');
    if (cwd) params.set('workspace', cwd);
    try {
      const res = await fetch('/rc/prs?' + params.toString(), {
        headers: panelAuthHeaders(false),
      });
      const body = await res.json().catch(() => null);
      if (seq !== prsState.readSeq) return;
      prsState.loading = false;
      if (!res.ok || !body || !Array.isArray(body.pullRequests)) {
        setPrsNote(describeFailure(res, body, 'loading pull requests'));
        renderPrsPanel();
        return;
      }
      prsState.prs = body.pullRequests;
      setPrsNote('');
      renderPrsPanel();
    } catch (e) {
      if (seq !== prsState.readSeq) return;
      prsState.loading = false;
      setPrsNote(failureOf(e, 'loading pull requests'));
      renderPrsPanel();
    }
  }

  async function loadPrDetail(prNumber, refresh) {
    if (!token() || !prTriageOn()) return;
    prsState.details[prNumber] = { loading: true };
    renderPrsPanel();
    const cwd = activePanelWorkspaceCwd();
    const decParams = new URLSearchParams();
    const miParams = new URLSearchParams();
    if (refresh) decParams.set('refresh', '1');
    if (cwd) {
      decParams.set('workspace', cwd);
      miParams.set('workspace', cwd);
    }
    const decQs = decParams.toString() ? '?' + decParams.toString() : '';
    const miQs = miParams.toString() ? '?' + miParams.toString() : '';
    try {
      const [decRes, miRes] = await Promise.all([
        fetch('/rc/prs/' + prNumber + '/decision' + decQs, {
          headers: panelAuthHeaders(false),
        }),
        fetch('/rc/prs/' + prNumber + '/merge-info' + miQs, {
          headers: panelAuthHeaders(false),
        }),
      ]);
      const decBody = await decRes.json().catch(() => null);
      const miBody = await miRes.json().catch(() => null);
      if (!decRes.ok && !miRes.ok) {
        prsState.details[prNumber] = {
          loading: false,
          error: describeFailure(decRes, decBody, 'loading PR details'),
        };
      } else {
        prsState.details[prNumber] = {
          loading: false,
          decision: decRes.ok ? decBody : null,
          mergeInfo: miRes.ok ? miBody : null,
        };
      }
      renderPrsPanel();
    } catch (e) {
      prsState.details[prNumber] = {
        loading: false,
        error: failureOf(e, 'loading PR details'),
      };
      renderPrsPanel();
    }
  }

  async function runPrAction(
    prNumber,
    actionPath,
    payload,
    successMsg,
    reloadList,
  ) {
    prsState.actionBusyNumber = prNumber;
    renderPrsPanel();
    const cwd = activePanelWorkspaceCwd();
    const bodyObj = Object.assign({}, payload || {});
    if (cwd) bodyObj.workspace = cwd;
    try {
      const res = await fetch(
        '/rc/prs/' + prNumber + '/' + actionPath,
        {
          method: 'POST',
          headers: panelAuthHeaders(true),
          body: JSON.stringify(bodyObj),
        },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setPrsNote(describeFailure(res, body, 'PR action ' + actionPath));
      } else {
        setPrsNote(successMsg);
        if (reloadList) {
          prsState.expandedNumber = null;
          await loadPrsPanel(true);
        } else {
          await loadPrDetail(prNumber, true);
        }
      }
    } catch (e) {
      setPrsNote(failureOf(e, 'PR action ' + actionPath));
    } finally {
      prsState.actionBusyNumber = null;
      renderPrsPanel();
    }
  }

  $('prs-refresh').addEventListener('click', () => {
    void loadPrsPanel(true);
  });

  $('prs-state').addEventListener('change', () => {
    prsState.expandedNumber = null;
    void loadPrsPanel(false);
  });

  $('prs-fleet-toggle').addEventListener('click', async () => {
    if (!prsState.fleet || prsState.fleetBusy) return;
    const action = prsState.fleet.paused ? 'resume' : 'pause';
    prsState.fleetBusy = true;
    renderPrFleetBanner();
    const cwd = activePanelWorkspaceCwd();
    try {
      const res = await fetch('/rc/prs/fleet/' + action, {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(cwd ? { workspace: cwd } : {}),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setPrsNote(describeFailure(res, body, 'toggling PR fleet'));
      } else {
        setPrsNote(
          action === 'pause'
            ? 'Autofix PR fleet paused.'
            : 'Autofix PR fleet resumed.',
        );
        await loadPrFleet();
      }
    } catch (e) {
      setPrsNote(failureOf(e, 'toggling PR fleet'));
    } finally {
      prsState.fleetBusy = false;
      renderPrFleetBanner();
    }
  });

  return {
    prTriageOn,
    prsState,
    setPrsNote,
    renderPrsPanel,
    loadPrsPanel,
  };
  });
})();
