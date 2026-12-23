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

  function prOwnerOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(rc && rc.ownerScope === true);
  }


  // Pull requests triage, discussion, reviews & inline merge panel (#320, #333)
  const prsState = {
    loading: false,
    prs: [],
    fleet: null,
    fleetBusy: false,
    expandedNumber: null,
    details: {},
    discussions: {},
    discussionOpen: {},
    dismissTarget: null,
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
    if (dec && typeof dec.unresolvedReviewThreads === 'number' && dec.unresolvedReviewThreads > 0) {
      summaryBadges.appendChild(
        makeBadge(
          dec.unresolvedReviewThreads +
            ' unresolved thread' +
            (dec.unresolvedReviewThreads === 1 ? '' : 's'),
          'warn',
        ),
      );
    }
    if (summaryBadges.childElementCount > 0) {
      box.appendChild(summaryBadges);
    }

    if (dec && Array.isArray(dec.labels) && dec.labels.length > 0) {
      const labelsRow = document.createElement('div');
      labelsRow.className = 'pr-badges pr-labels-row';
      for (const lbl of dec.labels) {
        if (!lbl || typeof lbl.name !== 'string' || !lbl.name) continue;
        labelsRow.appendChild(makeBadge(lbl.name, 'pr-label-badge'));
      }
      if (labelsRow.childElementCount > 0) {
        box.appendChild(labelsRow);
      }
    }

    if (dec && Array.isArray(dec.approvedBy) && dec.approvedBy.length > 0) {
      const apprLine = document.createElement('div');
      apprLine.className = 'pr-meta';
      const total =
        typeof dec.approvedByTotal === 'number' &&
        dec.approvedByTotal > dec.approvedBy.length
          ? ' (+' + (dec.approvedByTotal - dec.approvedBy.length) + ' more)'
          : '';
      apprLine.textContent =
        'Approved by: ' +
        dec.approvedBy.map((u) => '@' + u).join(', ') +
        total;
      box.appendChild(apprLine);
    }

    if (dec && typeof dec.bodyExcerpt === 'string' && dec.bodyExcerpt.trim()) {
      const excerpt = document.createElement('div');
      excerpt.className = 'pr-body-excerpt';
      excerpt.textContent = dec.bodyExcerpt;
      box.appendChild(excerpt);
    }

    const reports =
      detail.decision && Array.isArray(detail.decision.automationReports)
        ? detail.decision.automationReports
        : [];
    if (reports.length > 0) {
      const repBox = document.createElement('div');
      repBox.className = 'pr-reports';
      const repTitle = document.createElement('div');
      repTitle.className = 'pr-section-label';
      repTitle.textContent = 'Automation reports';
      repBox.appendChild(repTitle);
      for (const rep of reports) {
        if (!rep || typeof rep.name !== 'string') continue;
        const row = document.createElement('div');
        row.className = 'pr-report-row';
        const cls =
          rep.status === 'passed'
            ? 'ok'
            : rep.status === 'blocked'
              ? 'bad'
              : 'warn';
        row.appendChild(makeBadge(rep.name + ': ' + (rep.status || 'unknown'), cls));
        if (rep.summary) {
          const sum = document.createElement('span');
          sum.className = 'pr-meta';
          sum.textContent = ' ' + rep.summary;
          row.appendChild(sum);
        }
        repBox.appendChild(row);
      }
      box.appendChild(repBox);
    }

    const blocking =
      dec && Array.isArray(dec.blockingReviews) ? dec.blockingReviews : [];
    if (blocking.length > 0) {
      const blkBox = document.createElement('div');
      blkBox.className = 'pr-blocking-reviews';
      const blkTitle = document.createElement('div');
      blkTitle.className = 'pr-section-label';
      blkTitle.textContent = 'Blocking reviews (' + blocking.length + ')';
      blkBox.appendChild(blkTitle);
      const isOwner = prOwnerOn();
      for (const rev of blocking) {
        if (!rev || !rev.id) continue;
        const revRow = document.createElement('div');
        revRow.className = 'pr-blocking-row';
        const info = document.createElement('div');
        info.className = 'pr-meta';
        info.textContent =
          '@' +
          (rev.author || 'unknown') +
          (rev.bodyExcerpt ? ' - ' + rev.bodyExcerpt : ' requested changes');
        revRow.appendChild(info);
        if (isOwner) {
          const key = pr.number + ':' + rev.id;
          if (prsState.dismissTarget === key) {
            const form = document.createElement('form');
            form.className = 'pr-inline-form';
            const msgInput = document.createElement('input');
            msgInput.type = 'text';
            msgInput.maxLength = 1000;
            msgInput.placeholder = 'Dismissal reason (required)';
            msgInput.required = true;
            const confirmBtn = document.createElement('button');
            confirmBtn.type = 'submit';
            confirmBtn.textContent = 'Confirm dismiss';
            confirmBtn.disabled = busy;
            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.textContent = 'Cancel';
            cancelBtn.addEventListener('click', () => {
              prsState.dismissTarget = null;
              renderPrsPanel();
            });
            form.addEventListener('submit', (e) => {
              e.preventDefault();
              const message = msgInput.value.trim();
              if (!message) return;
              prsState.dismissTarget = null;
              void runPrAction(
                pr.number,
                'reviews/' + encodeURIComponent(String(rev.id)) + '/dismiss',
                { message },
                'Review dismissed.',
              );
            });
            form.appendChild(msgInput);
            form.appendChild(confirmBtn);
            form.appendChild(cancelBtn);
            revRow.appendChild(form);
          } else {
            const dismissBtn = document.createElement('button');
            dismissBtn.type = 'button';
            dismissBtn.className = 'pr-dismiss-btn';
            dismissBtn.textContent = 'Dismiss';
            dismissBtn.disabled = busy;
            dismissBtn.addEventListener('click', () => {
              prsState.dismissTarget = key;
              renderPrsPanel();
            });
            revRow.appendChild(dismissBtn);
          }
        }
        blkBox.appendChild(revRow);
      }
      box.appendChild(blkBox);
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

    const prStateVal = (dec && dec.state) || (mi && mi.state) || pr.state;
    const prIsDraft = Boolean(
      dec ? dec.isDraft : mi ? mi.isDraft : pr.isDraft,
    );
    if (prOwnerOn() && prStateVal !== 'merged') {
      const stateActions = document.createElement('div');
      stateActions.className = 'pr-actions pr-state-actions';
      if (prStateVal === 'open' || prStateVal === 'draft') {
        const draftBtn = document.createElement('button');
        draftBtn.type = 'button';
        draftBtn.textContent = prIsDraft
          ? 'Mark ready for review'
          : 'Convert to draft';
        draftBtn.disabled = busy;
        draftBtn.addEventListener('click', () => {
          void runPrAction(
            pr.number,
            'state',
            { action: prIsDraft ? 'ready' : 'draft' },
            prIsDraft ? 'PR marked ready for review.' : 'PR converted to draft.',
          );
        });
        stateActions.appendChild(draftBtn);

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.textContent = 'Close PR';
        closeBtn.disabled = busy;
        closeBtn.addEventListener('click', () => {
          void runPrAction(
            pr.number,
            'state',
            { action: 'close' },
            'PR #' + pr.number + ' closed.',
            true,
          );
        });
        stateActions.appendChild(closeBtn);
      } else if (prStateVal === 'closed') {
        const reopenBtn = document.createElement('button');
        reopenBtn.type = 'button';
        reopenBtn.textContent = 'Reopen PR';
        reopenBtn.disabled = busy;
        reopenBtn.addEventListener('click', () => {
          void runPrAction(
            pr.number,
            'state',
            { action: 'reopen' },
            'PR #' + pr.number + ' reopened.',
            true,
          );
        });
        stateActions.appendChild(reopenBtn);
      }
      if (stateActions.childElementCount > 0) {
        box.appendChild(stateActions);
      }
    }

    box.appendChild(renderPrDiscussionSection(pr, headSha, busy));

    return box;
  }

  function renderPrDiscussionSection(pr, fallbackHeadSha, busy) {
    const wrap = document.createElement('div');
    wrap.className = 'pr-discussion-wrap';
    const isOpen = !!prsState.discussionOpen[pr.number];

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'pr-discussion-toggle';
    toggle.setAttribute('aria-expanded', String(isOpen));
    toggle.textContent = isOpen
      ? 'Hide Discussion & Reviews'
      : 'Discussion & Reviews';
    toggle.addEventListener('click', () => {
      prsState.discussionOpen[pr.number] = !isOpen;
      renderPrsPanel();
      if (!isOpen && !prsState.discussions[pr.number]) {
        void loadPrDiscussion(pr.number, { refresh: false });
      }
    });
    wrap.appendChild(toggle);

    if (!isOpen) return wrap;

    const bodyBox = document.createElement('div');
    bodyBox.className = 'pr-discussion-body';
    const discState = prsState.discussions[pr.number];

    if (!discState || (discState.loading && !discState.data)) {
      const loading = document.createElement('div');
      loading.className = 'pr-meta';
      loading.textContent = 'Loading discussion and review threads...';
      bodyBox.appendChild(loading);
      wrap.appendChild(bodyBox);
      return wrap;
    }

    if (discState.error && !discState.data) {
      const err = document.createElement('div');
      err.className = 'pr-meta';
      err.textContent = discState.error;
      bodyBox.appendChild(err);
      wrap.appendChild(bodyBox);
      return wrap;
    }

    const disc = discState.data;
    const activeHeadSha = (disc && disc.headSha) || fallbackHeadSha;

    if (disc && disc.commentsHasMore && disc.commentsBeforeCursor) {
      const olderBtn = document.createElement('button');
      olderBtn.type = 'button';
      olderBtn.className = 'pr-older-comments-btn';
      olderBtn.textContent = discState.loading
        ? 'Loading older comments...'
        : 'Load older comments';
      olderBtn.disabled = !!discState.loading;
      olderBtn.addEventListener('click', () => {
        void loadPrDiscussion(pr.number, {
          before: disc.commentsBeforeCursor,
        });
      });
      bodyBox.appendChild(olderBtn);
    }

    const comments = disc && Array.isArray(disc.comments) ? disc.comments : [];
    const commentsHeading = document.createElement('div');
    commentsHeading.className = 'pr-section-label';
    commentsHeading.textContent = 'Comments (' + comments.length + ')';
    bodyBox.appendChild(commentsHeading);

    if (comments.length === 0) {
      const none = document.createElement('div');
      none.className = 'pr-meta';
      none.textContent = 'No comments yet.';
      bodyBox.appendChild(none);
    } else {
      for (const c of comments) {
        if (!c) continue;
        const item = document.createElement('div');
        item.className = 'pr-comment-item';
        const hdr = document.createElement('div');
        hdr.className = 'pr-comment-head';
        hdr.textContent =
          '@' +
          (c.author || 'unknown') +
          (c.state ? ' [' + c.state + ']' : '') +
          (c.createdAt ? ' - ' + String(c.createdAt).slice(0, 16).replace('T', ' ') : '');
        item.appendChild(hdr);
        const txt = document.createElement('div');
        txt.className = 'pr-comment-body';
        txt.textContent = c.body || '';
        item.appendChild(txt);
        bodyBox.appendChild(item);
      }
    }

    const threads =
      disc && Array.isArray(disc.reviewThreads) ? disc.reviewThreads : [];
    if (threads.length > 0) {
      const threadsHeading = document.createElement('div');
      threadsHeading.className = 'pr-section-label';
      threadsHeading.textContent = 'Review threads (' + threads.length + ')';
      bodyBox.appendChild(threadsHeading);
      for (const th of threads) {
        if (!th) continue;
        const thBox = document.createElement('div');
        thBox.className = 'pr-thread-item';
        const thHead = document.createElement('div');
        thHead.className = 'pr-badges';
        const loc =
          (th.path || 'file') +
          (typeof th.line === 'number' ? ':' + th.line : '');
        thHead.appendChild(makeBadge(loc, ''));
        thHead.appendChild(
          makeBadge(th.isResolved ? 'Resolved' : 'Unresolved', th.isResolved ? 'ok' : 'warn'),
        );
        if (th.isOutdated) {
          thHead.appendChild(makeBadge('Outdated', ''));
        }
        thBox.appendChild(thHead);
        const thComments = Array.isArray(th.comments) ? th.comments : [];
        for (const tc of thComments) {
          if (!tc) continue;
          const cRow = document.createElement('div');
          cRow.className = 'pr-thread-comment';
          const who = document.createElement('div');
          who.className = 'pr-comment-head';
          who.textContent = '@' + (tc.author || 'unknown');
          cRow.appendChild(who);
          const bodyEl = document.createElement('div');
          bodyEl.className = 'pr-comment-body';
          bodyEl.textContent = tc.body || '';
          cRow.appendChild(bodyEl);
          thBox.appendChild(cRow);
        }
        bodyBox.appendChild(thBox);
      }
    }

    if (prOwnerOn()) {
      const commentForm = document.createElement('form');
      commentForm.className = 'pr-composer-form';
      const cLabel = document.createElement('div');
      cLabel.className = 'pr-section-label';
      cLabel.textContent = 'Post comment';
      commentForm.appendChild(cLabel);
      const cInput = document.createElement('textarea');
      cInput.rows = 2;
      cInput.maxLength = 65536;
      cInput.placeholder = 'Write a PR comment...';
      cInput.required = true;
      commentForm.appendChild(cInput);
      const cBtn = document.createElement('button');
      cBtn.type = 'submit';
      cBtn.textContent = 'Post comment';
      cBtn.disabled = busy;
      commentForm.appendChild(cBtn);
      commentForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const text = cInput.value.trim();
        if (!text) return;
        void postPrComment(pr.number, text, cInput);
      });
      bodyBox.appendChild(commentForm);

      const reviewForm = document.createElement('form');
      reviewForm.className = 'pr-composer-form';
      const rLabel = document.createElement('div');
      rLabel.className = 'pr-section-label';
      rLabel.textContent = 'Submit review';
      reviewForm.appendChild(rLabel);
      const rSelect = document.createElement('select');
      rSelect.setAttribute('aria-label', 'Review decision for PR #' + pr.number);
      for (const optDef of [
        ['COMMENT', 'Comment'],
        ['APPROVE', 'Approve'],
        ['REQUEST_CHANGES', 'Request changes'],
      ]) {
        const opt = document.createElement('option');
        opt.value = optDef[0];
        opt.textContent = optDef[1];
        rSelect.appendChild(opt);
      }
      reviewForm.appendChild(rSelect);
      const rInput = document.createElement('textarea');
      rInput.rows = 2;
      rInput.maxLength = 8000;
      rInput.placeholder = 'Review summary (optional for Approve)';
      reviewForm.appendChild(rInput);
      const rBtn = document.createElement('button');
      rBtn.type = 'submit';
      rBtn.textContent = 'Submit review';
      rBtn.disabled = busy || !activeHeadSha;
      reviewForm.appendChild(rBtn);
      reviewForm.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!activeHeadSha) {
          setPrsNote('Cannot submit review without a known PR head SHA.');
          return;
        }
        const ev = rSelect.value;
        const reviewBody = rInput.value.trim();
        void submitPrReview(pr.number, ev, activeHeadSha, reviewBody, rInput);
      });
      bodyBox.appendChild(reviewForm);
    }

    wrap.appendChild(bodyBox);
    return wrap;
  }

  async function loadPrDiscussion(prNumber, opts) {
    if (!token() || !prTriageOn()) return;
    const prev = prsState.discussions[prNumber];
    prsState.discussions[prNumber] = {
      loading: true,
      data: prev ? prev.data : null,
      error: null,
    };
    renderPrsPanel();
    const cwd = activePanelWorkspaceCwd();
    const params = new URLSearchParams();
    if (opts && opts.refresh) params.set('refresh', '1');
    if (opts && opts.before) params.set('before', opts.before);
    if (cwd) params.set('workspace', cwd);
    const qs = params.toString() ? '?' + params.toString() : '';
    try {
      const res = await fetch('/rc/prs/' + prNumber + '/discussion' + qs, {
        headers: panelAuthHeaders(false),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body || !body.discussion) {
        prsState.discussions[prNumber] = {
          loading: false,
          data: prev ? prev.data : null,
          error: describeFailure(res, body, 'loading PR discussion'),
        };
      } else {
        const incoming = body.discussion;
        let merged = incoming;
        if (opts && opts.before && prev && prev.data) {
          const seenIds = new Set();
          const combined = [];
          for (const c of (incoming.comments || []).concat(
            prev.data.comments || [],
          )) {
            if (c && c.id && !seenIds.has(c.id)) {
              seenIds.add(c.id);
              combined.push(c);
            }
          }
          merged = Object.assign({}, prev.data, {
            comments: combined,
            commentsHasMore: incoming.commentsHasMore,
            commentsBeforeCursor: incoming.commentsBeforeCursor,
          });
        }
        prsState.discussions[prNumber] = {
          loading: false,
          data: merged,
          error: null,
        };
      }
      renderPrsPanel();
    } catch (e) {
      prsState.discussions[prNumber] = {
        loading: false,
        data: prev ? prev.data : null,
        error: failureOf(e, 'loading PR discussion'),
      };
      renderPrsPanel();
    }
  }

  async function postPrComment(prNumber, text, inputEl) {
    prsState.actionBusyNumber = prNumber;
    renderPrsPanel();
    const cwd = activePanelWorkspaceCwd();
    const payload = { body: text };
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch('/rc/prs/' + prNumber + '/comments', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setPrsNote(describeFailure(res, body, 'posting PR comment'));
      } else {
        if (inputEl) inputEl.value = '';
        setPrsNote('Comment posted.');
        await loadPrDiscussion(prNumber, { refresh: true });
      }
    } catch (e) {
      setPrsNote(failureOf(e, 'posting PR comment'));
    } finally {
      prsState.actionBusyNumber = null;
      renderPrsPanel();
    }
  }

  async function submitPrReview(prNumber, event, expectedHeadSha, text, inputEl) {
    prsState.actionBusyNumber = prNumber;
    renderPrsPanel();
    const cwd = activePanelWorkspaceCwd();
    const payload = { event, expectedHeadSha };
    if (text) payload.body = text;
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch('/rc/prs/' + prNumber + '/review', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setPrsNote(describeFailure(res, body, 'submitting PR review'));
      } else {
        if (inputEl) inputEl.value = '';
        setPrsNote('Review submitted (' + event + ').');
        await Promise.all([
          loadPrDetail(prNumber, true),
          loadPrDiscussion(prNumber, { refresh: true }),
        ]);
      }
    } catch (e) {
      setPrsNote(failureOf(e, 'submitting PR review'));
    } finally {
      prsState.actionBusyNumber = null;
      renderPrsPanel();
    }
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
    prOwnerOn,
    prsState,
    setPrsNote,
    renderPrDetailNode,
    renderPrDiscussionSection,
    renderPrsPanel,
    loadPrsPanel,
    loadPrDiscussion,
  };
  });
})();
