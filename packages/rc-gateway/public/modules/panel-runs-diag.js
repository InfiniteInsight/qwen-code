/* Workflow runs, task output tail, session queue/stats/resources, diagnostics, gateway surfaces, and voice. */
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

  register('runs-diag', function (ctx) {
  const {
    $,
    catalogState,
    failureOf,
    folderRows,
    isPlainObject,
    moreFacts,
    persistWatch,
    rcCall,
    rcDetail,
    readRoster,
    renderList,
    renderLiveStrip,
    renderRows,
    rowElapsed,
    saveDraft,
    setStatus,
    showSessionTitle,
    token,
    uiRead,
    uiWrite,
    verbSessionId,
    warmSessions,
    wsTargetQuery,
    wsfAsk,
    wsfFileButton,
    wsmDrawEdits,
    wsmGate,
  } = ctx;

  // ---- #110. Workflow runs in the Runs list --------------------------
  // The daemon lists a workflow run in GET /session/:id/tasks only for a
  // trusted folder with workflows on, and the gateway asks for them only
  // when the token holds write or owner. A run carries its name, status,
  // start, the phase it is in, how many agents it has dispatched and
  // finished, and what is waiting on approval; its prompts, logs and output
  // path are on the row and are not drawn.
  function workflowRunsOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!rc && rc.workflowRuns === true && rc.writeScope !== false;
  }
  function taskOutputOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!rc && rc.sessionTaskOutput === true;
  }
  function wfWhen(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const d = new Date(ms);
    const today = new Date();
    const sameDay = d.toDateString() === today.toDateString();
    return (
      'started ' +
      (sameDay
        ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : d.toLocaleString([], {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          }))
    );
  }
  function wfFacts(t) {
    const bits = [t.status];
    const when = wfWhen(t.startTime);
    if (when) bits.push(when);
    if (t.currentPhase) bits.push('phase ' + t.currentPhase);
    if (Number.isFinite(t.agentsDispatched) && t.agentsDispatched > 0) {
      bits.push(
        (t.agentsCompleted || 0) + ' of ' + t.agentsDispatched + ' agents done',
      );
    }
    if (t.pendingApprovalCount > 0) {
      bits.push(t.pendingApprovalCount + ' waiting for approval');
    }
    if (t.error) bits.push('error: ' + String(t.error).slice(0, 200));
    return bits.join('  ');
  }
  // What the daemon's 'disabled' means, in words. The cancel route sends it
  // for a workflow on a folder that is not trusted; the daemon gives no
  // other reasons today, and any other it sends is printed as it came.
  function wfRefusalWords(reason) {
    if (reason === 'disabled') {
      return 'the daemon did not stop it: workflow controls are off for this folder (it is not trusted, or workflows are not enabled)';
    }
    return reason
      ? 'the daemon did not stop it (reason: ' + reason + ')'
      : 'the daemon did not stop it';
  }
  const WF_CHANGED_NOTHING =
    'The daemon changed nothing, and it gives no reason. The folder may not be trusted, workflows may be off, or the run may already have moved on.';
  function drawWorkflowRun(t, sessionId) {
    const row = document.createElement('div');
    row.className = 'wf-run';
    row.dataset.id = t.id;
    row.dataset.status = t.status;
    const name = t.workflowName || t.label || t.id;
    let head;
    if (t.workflowName) {
      head = document.createElement('button');
      head.type = 'button';
      head.title = 'Read the saved workflow';
      head.addEventListener('click', () =>
        openWfSheet(sessionId, t.workflowName, head),
      );
    } else {
      head = document.createElement('span');
    }
    head.className = 'wf-name';
    head.textContent = name;
    row.appendChild(head);
    const facts = document.createElement('div');
    facts.className = 'wf-facts';
    facts.textContent = wfFacts(t);
    row.appendChild(facts);
    const acts = document.createElement('div');
    acts.className = 'wf-acts';
    row.appendChild(acts);
    const note = document.createElement('div');
    note.className = 'wf-note';
    note.setAttribute('role', 'status');
    row.appendChild(note);
    const say = (text, bad) => {
      note.textContent = text;
      if (bad) note.dataset.tone = 'err';
      else delete note.dataset.tone;
    };
    const act = (key, labelText, run) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'wf-act';
      b.dataset.act = key;
      b.textContent = labelText;
      b.addEventListener('click', async () => {
        b.disabled = true;
        try {
          await run();
        } finally {
          b.disabled = false;
        }
      });
      acts.appendChild(b);
    };
    const live = t.status === 'running' || t.status === 'paused' || t.status === 'pausing';
    const url = (tail) =>
      '/session/' +
      encodeURIComponent(sessionId) +
      '/tasks/' +
      encodeURIComponent(t.id) +
      '/' +
      tail;
    // The controls the daemon's own state allows, and no others: Pause and
    // Resume only apply to a live run that is not already in that state,
    // Retry to a run that ended badly and kept the arguments to start it
    // again (a historical one needs a daemon feature this page cannot see).
    const control = async (action, did, ask) => {
      if (ask && !window.confirm(ask)) return;
      say('working…');
      const c = await rcCall(url('workflow-action'), {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      if (!c.ok) {
        say(did + ' failed: ' + rcDetail(c), true);
      } else if (c.body && c.body.changed === true) {
        say(did + ': done' + (c.body.status ? ' (now ' + c.body.status + ')' : ''));
      } else {
        // changed:false is not a success, and not a failure the daemon
        // explains: it is a no.
        say(WF_CHANGED_NOTHING, true);
      }
    };
    if (live) {
      act('stop', 'Stop', async () => {
        if (!window.confirm('Stop the workflow run "' + name + '"? It will not continue.')) return;
        say('stopping…');
        const c = await rcCall(url('cancel'), {
          method: 'POST',
          body: JSON.stringify({ kind: 'workflow' }),
        });
        // c.ok is not the verdict: the daemon answers 200 for a refusal.
        if (!c.ok) {
          say('stop failed: ' + rcDetail(c), true);
        } else if (c.body && c.body.cancelled === true) {
          say('stopped');
          facts.textContent = 'stopped  ' + facts.textContent.replace(/^\S+/, '').trim();
        } else {
          say(wfRefusalWords(c.body && c.body.reason), true);
        }
      });
    }
    if (t.status === 'running') act('pause', 'Pause', () => control('pause', 'pause'));
    if (t.status === 'paused') act('resume', 'Resume', () => control('resume', 'resume'));
    if (
      (t.status === 'failed' || t.status === 'cancelled') &&
      !t.argsUnavailable &&
      !t.isHistorical
    ) {
      act('retry', 'Retry', () =>
        control('retry', 'retry', 'Run "' + name + '" again from the start?'),
      );
    }
    if (taskOutputOn()) {
      act('output', 'Output', (e) =>
        openTaskOutputSheet(sessionId, t, e && e.currentTarget),
      );
    }
    return row;
  }

  // The saved workflow, read. It is a read the gateway serves at read
  // scope, but the only way here is the name on a workflow run, which
  // owner and write tokens alone see.
  const wfSheet = { open: false, opener: null, gen: 0 };
  function wfSheetBody(parts) {
    const body = $('wf-body');
    body.textContent = '';
    for (const p of parts) body.appendChild(p);
  }
  function wfEl(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function renderWfSheet(name, r) {
    $('wf-title').textContent = name;
    if (!r) {
      wfSheetBody([wfEl('p', 'cv-note', 'reading…')]);
      return;
    }
    if (!r.ok) {
      const n = wfEl('p', 'cv-note', 'The workflow could not be read: ' + rcDetail(r));
      n.dataset.tone = 'err';
      wfSheetBody([n]);
      return;
    }
    const w = r.body && r.body.workflow;
    if (!w) {
      wfSheetBody([
        wfEl(
          'p',
          'cv-note',
          'No saved workflow named "' + name + '" is available here. It may have been removed, or the folder is not trusted.',
        ),
      ]);
      return;
    }
    const parts = [];
    const meta = w.meta;
    if (meta && meta.description) parts.push(wfEl('p', 'wf-meta', meta.description));
    if (meta && meta.whenToUse) parts.push(wfEl('p', 'wf-meta', 'Use it when: ' + meta.whenToUse));
    parts.push(wfEl('p', 'wf-meta', 'From the ' + w.source + ' definitions.'));
    const phases = meta && Array.isArray(meta.phases) ? meta.phases : [];
    if (phases.length > 0) {
      parts.push(wfEl('div', 'cv-grp', 'Steps (' + phases.length + ')'));
      const ol = wfEl('ol', 'wf-steps');
      for (const ph of phases) {
        const li = wfEl('li');
        li.appendChild(wfEl('div', 'wf-st-t', ph.title));
        if (ph.detail) li.appendChild(wfEl('div', 'wf-st-d', ph.detail));
        if (ph.model) li.appendChild(wfEl('div', 'wf-st-d', 'model ' + ph.model));
        ol.appendChild(li);
      }
      parts.push(ol);
    } else {
      // A definition that declares no phases has no steps to list, so its
      // script is the only text there is to show. The file's path is not.
      parts.push(
        wfEl(
          'p',
          'cv-note',
          w.metaError
            ? 'This workflow declares no steps its reader can parse (' + w.metaError + '). Its script:'
            : 'This workflow declares no steps. Its script:',
        ),
      );
      parts.push(wfEl('pre', 'wf-script', String(w.script || '')));
    }
    wfSheetBody(parts);
  }
  function openWfSheet(sessionId, name, opener) {
    wfSheet.gen += 1;
    const gen = wfSheet.gen;
    if (!wfSheet.open) {
      wfSheet.opener = opener || document.activeElement;
      wfSheet.open = true;
      $('wf-sheet').hidden = false;
    }
    renderWfSheet(name, null);
    $('wf-close').focus({ preventScroll: true });
    void (async () => {
      const r = await rcCall(
        '/session/' +
          encodeURIComponent(sessionId) +
          '/saved-workflows/' +
          encodeURIComponent(name),
      );
      if (gen !== wfSheet.gen || !wfSheet.open) return;
      renderWfSheet(name, r);
    })();
  }
  function closeWfSheet(refocus) {
    if (!wfSheet.open) return;
    wfSheet.open = false;
    wfSheet.gen += 1;
    $('wf-sheet').hidden = true;
    const back = wfSheet.opener;
    wfSheet.opener = null;
    if (refocus && back && back.isConnected) back.focus({ preventScroll: true });
  }
  $('wf-close').addEventListener('click', () => closeWfSheet(true));
  $('wf-sheet').addEventListener('click', (e) => {
    if (e.target === $('wf-sheet')) closeWfSheet(true);
  });
  $('wf-sheet').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    closeWfSheet(true);
  });

  // #110. Bounded task output tail sheet, shared by shell, agent and
  // workflow rows in `#runs-body`. Kept in its own sheet rather than inline
  // inside `#runs-body` so the 1s roster redraw does not wipe or scroll-jump
  // the output while the reader is inspecting it.
  const taskOutSheet = {
    open: false,
    opener: null,
    gen: 0,
    sessionId: null,
    task: null,
  };
  function taskOutputReasonWords(reason) {
    if (reason === 'no_output_file') {
      return 'This run has no output file on the host.';
    }
    if (reason === 'missing_output_file') {
      return 'The output file for this run is no longer on disk.';
    }
    if (reason === 'unreadable_output_file') {
      return 'The output file for this run could not be read safely.';
    }
    return 'No output is available for this run.';
  }
  function renderTaskOutputSheet(task, r) {
    const title = (task && (task.label || task.command || task.id)) || 'Task output';
    $('task-output-title').textContent = title;
    const body = $('task-output-body');
    body.textContent = '';
    if (!r) {
      body.appendChild(wfEl('p', 'cv-note', 'reading...'));
      return;
    }
    if (!r.ok) {
      const n = wfEl(
        'p',
        'cv-note',
        'Output could not be read: ' + rcDetail(r),
      );
      n.dataset.tone = 'err';
      body.appendChild(n);
      return;
    }
    const b = r.body || {};
    const metaBits = [b.kind || (task && task.kind) || 'task', b.status || (task && task.status) || ''];
    if (typeof b.totalBytes === 'number' && b.totalBytes > 0) {
      metaBits.push(
        b.truncated
          ? 'showing last ' +
              Math.max(1, Math.round((b.byteLength || 0) / 1024)) +
              ' KB of ' +
              Math.max(1, Math.round(b.totalBytes / 1024)) +
              ' KB'
          : b.totalBytes + ' B',
      );
    }
    body.appendChild(
      wfEl('p', 'wf-meta', metaBits.filter(Boolean).join('  ')),
    );
    if (b.available === false) {
      body.appendChild(
        wfEl('p', 'cv-note', taskOutputReasonWords(b.reason)),
      );
      return;
    }
    const text = typeof b.content === 'string' ? b.content : '';
    if (text === '') {
      body.appendChild(wfEl('p', 'cv-note', '(no output yet)'));
      return;
    }
    const pre = wfEl('pre', 'wf-script', text);
    body.appendChild(pre);
    pre.scrollTop = pre.scrollHeight;
  }
  function fetchTaskOutputSheet() {
    if (!taskOutSheet.open || !taskOutSheet.sessionId || !taskOutSheet.task) return;
    taskOutSheet.gen += 1;
    const gen = taskOutSheet.gen;
    const sid = taskOutSheet.sessionId;
    const task = taskOutSheet.task;
    renderTaskOutputSheet(task, null);
    const q = new URLSearchParams();
    if (task.kind) q.set('kind', task.kind);
    q.set('maxBytes', '65536');
    void (async () => {
      const r = await rcCall(
        '/session/' +
          encodeURIComponent(sid) +
          '/tasks/' +
          encodeURIComponent(task.id) +
          '/output?' +
          q.toString(),
      );
      if (gen !== taskOutSheet.gen || !taskOutSheet.open) return;
      renderTaskOutputSheet(task, r);
    })();
  }
  function openTaskOutputSheet(sessionId, task, opener) {
    taskOutSheet.sessionId = sessionId;
    taskOutSheet.task = task;
    if (!taskOutSheet.open) {
      taskOutSheet.opener = opener || document.activeElement;
      taskOutSheet.open = true;
      $('task-output-sheet').hidden = false;
    }
    fetchTaskOutputSheet();
    $('task-output-close').focus({ preventScroll: true });
  }
  function closeTaskOutputSheet(refocus) {
    if (!taskOutSheet.open) return;
    taskOutSheet.open = false;
    taskOutSheet.gen += 1;
    taskOutSheet.sessionId = null;
    taskOutSheet.task = null;
    $('task-output-sheet').hidden = true;
    const back = taskOutSheet.opener;
    taskOutSheet.opener = null;
    if (refocus && back && back.isConnected) back.focus({ preventScroll: true });
  }
  $('task-output-refresh').addEventListener('click', () => fetchTaskOutputSheet());
  $('task-output-close').addEventListener('click', () => closeTaskOutputSheet(true));
  $('task-output-sheet').addEventListener('click', (e) => {
    if (e.target === $('task-output-sheet')) closeTaskOutputSheet(true);
  });
  $('task-output-sheet').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    closeTaskOutputSheet(true);
  });

  // #224. The rows came from a click alone, so a run that outlived its turn
  // stayed invisible until someone thought to ask. The panel is drawn from
  // the roster read now, with the click kept as a manual re-read. Both
  // halves share this renderer so the two cannot drift apart. `why` is a
  // failed read's reason, printed over the rows it could not refresh rather
  // than replacing them.
  // #224. A stop verdict the reader already got, keyed by session:task. The
  // roster redraws every second now that the poll is live, and a verdict
  // held only in the clicked row's text was wiped by the next tick: the
  // reader watched their own result disappear. Kept here so the redraw
  // prints it again, and cleared when that task settles out of the roster.
  const stopVerdicts = new Map();
  function drawRunsRows(out, id, tasks, why) {
    out.textContent = '';
    if (why) {
      const note = document.createElement('div');
      note.textContent = 'list failed: ' + why + '  (showing the last read)';
      out.appendChild(note);
    }
    for (const t of tasks) {
      if (t.kind === 'workflow') {
        // #110. Owner and write tokens alone are sent these (the gateway
        // asks the daemon only for them), and the page holds the same line
        // a second time: no gateway flag, or a token that cannot write,
        // draws none, whatever arrived.
        if (workflowRunsOn()) out.appendChild(drawWorkflowRun(t, id));
        continue;
      }
      const row = document.createElement('div');
      const label = document.createElement('span');
      // Every field here is read off the daemon's own task shape
      // (sdk-typescript types.ts:3304-3364): agent, shell and monitor all
      // carry kind/id/label/status/runtimeMs, and each adds its own
      // identifying field. Nothing is invented, and no path is shown:
      // outputFile and cwd exist on these records but are not drawn, so
      // this read discloses less than the sibling context read already
      // does for the same scope.
      const bits = [t.status, t.kind, t.label || t.id];
      const held = stopVerdicts.get(id + ':' + t.id);
      if (t.kind === 'agent') {
        if (t.subagentType) bits.push(t.subagentType);
        if (t.stats && t.stats.totalTokens) bits.push(t.stats.totalTokens + ' tok');
        if (t.isBackgrounded) bits.push('backgrounded');
      } else if (t.kind === 'shell') {
        bits.push(t.command);
        if (t.exitCode !== undefined) bits.push('exit ' + t.exitCode);
      } else if (t.kind === 'monitor') {
        bits.push(t.command);
        bits.push(t.eventCount + ' events');
        if (typeof t.droppedLines === 'number' && t.droppedLines > 0) {
          bits.push(t.droppedLines + ' dropped');
        }
      }
      // A live row's seconds grow locally now that no re-read carries a
      // bigger number; a settled one prints what the daemon measured.
      const secs = rowElapsed(id, t);
      if (secs) bits.push(Math.round(secs / 1000) + 's');
      label.textContent =
        held !== undefined && t.status === 'running'
          ? held
          : bits.join('  ');
      row.appendChild(label);
      if (taskOutputOn() && (t.kind === 'shell' || t.kind === 'agent')) {
        const outBtn = document.createElement('button');
        outBtn.type = 'button';
        outBtn.className = 'run-act';
        outBtn.dataset.act = 'output';
        outBtn.textContent = 'output';
        outBtn.onclick = () => openTaskOutputSheet(id, t, outBtn);
        row.appendChild(outBtn);
      }
      // Only a running row gets the control. The other three statuses are
      // settled, and a button that can only ever 404 is not a control, it
      // is a way to generate a failure.
      if (t.status === 'running') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'run-act';
        btn.textContent = 'stop';
        btn.onclick = async () => {
          btn.disabled = true;
          // t.id, not the label the row prints: the daemon matches this
          // against the task's own id (routes/session.ts:7439 straight
          // through to bridge.cancelSessionTask).
          const c = await rcCall(
            '/session/' +
              encodeURIComponent(id) +
              '/tasks/' +
              encodeURIComponent(t.id) +
              '/cancel',
            { method: 'POST', body: JSON.stringify({ kind: t.kind }) },
          );
          // c.ok is NOT the verdict. The daemon answers 200 both for a
          // policy refusal and for a run it did not stop, so a handler
          // that reads only ok would print "stopped" over a run that is
          // still running. That is the flattened failure this route was
          // built to avoid, re-introduced by the page that calls it.
          const stopped =
            c.ok && !!c.body && c.body.cancelled === true;
          // Each verdict is recorded as well as drawn, because the poll
          // redraws this row a second later from the roster and would
          // otherwise print a bare running row over the answer the reader
          // just got.
          const say = (text) => {
            stopVerdicts.set(id + ':' + t.id, text);
            label.textContent = text;
          };
          if (stopped) {
            say('stopped  ' + (t.label || t.id));
          } else if (!c.ok) {
            say(bits.join('  ') + '  [stop failed: ' + rcDetail(c) + ']');
          } else {
            // #110: no branch for reason 'disabled' here. The daemon sends
            // it only for a workflow cancel, and workflow rows are drawn
            // by drawWorkflowRun, which words it. This line is the honest
            // answer for every refusal of the three kinds drawn here.
            say(bits.join('  ') + '  [the daemon did not stop it]');
          }
        };
        row.appendChild(btn);
      }
      out.appendChild(row);
    }
  }
  // #224. Draws whatever the roster read holds for the watched session. The
  // panel opens at `(not listed)`, and that is what it keeps until a read
  // actually lands: an empty list printed before asking the session would
  // claim there are no runs on the strength of nothing.
  function renderRunsBody() {
    const out = $('runs-body');
    if (!out) return;
    const sid = ctx.roster.sessionId;
    if (!sid || ctx.runsSubject !== sid) return; // a typed id holds the panel
    if (!ctx.roster.listed) {
      if (ctx.roster.failed) {
        out.textContent = 'list failed: ' + ctx.roster.why;
      } else {
        out.textContent = token() ? 'loading…' : '(not listed)';
      }
      return;
    }
    const tasks = ctx.roster.tasks.filter(
      (t) => t.kind !== 'workflow' || workflowRunsOn(),
    );
    if (tasks.length === 0 && !ctx.roster.failed) {
      out.textContent = '(no runs)';
      return;
    }
    drawRunsRows(out, sid, tasks, ctx.roster.failed ? ctx.roster.why : '');
  }
  $('runs-list').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('runs-body');
    const id = verbSessionId('runs-id');
    if (!id) {
      out.textContent = 'watch a session, or enter an id';
      return;
    }
    out.textContent = 'loading…';
    ctx.runsSubject = id;
    if (id === ctx.roster.sessionId) {
      // The watched session goes through the roster so the re-read keeps
      // running after the click returns; a one-off fetch here would show a
      // snapshot that then silently stale-ates.
      await readRoster(id);
      return;
    }
    const r = await rcCall('/session/' + encodeURIComponent(id) + '/tasks');
    if (!r.ok) {
      out.textContent = 'list failed: ' + rcDetail(r);
      return;
    }
    const tasks = (r.body.tasks || []).filter(
      (t) => t.kind !== 'workflow' || workflowRunsOn(),
    );
    if (tasks.length === 0) {
      out.textContent = '(no runs)';
      return;
    }
    drawRunsRows(out, id, tasks, '');
  };

  // #110. Names one session. The reply is judged on the name the daemon
  // sends BACK, not on the status code: the daemon's route answers
  // { sessionId, ...effective }, so the body carries the title it says it
  // now holds. A handler that read only r.ok would print the typed name
  // over a daemon that stored something else.
  // #180: the request and the reading of its answer, shared by this panel
  // and the list's row menu so the two cannot drift. Answers the line to
  // print.
  function applyRenamedTitle(id, stored) {
    if (!id || typeof stored !== 'string' || stored === '') return;
    const w = warmSessions.get(id);
    if (w) w.title = stored;
    for (const c of ctx.pastConvos) {
      if (c && c.sessionId === id) {
        c.title = stored;
        c.titleSource = 'manual';
        if (c.liveState && typeof c.liveState === 'object') {
          c.liveState.displayName = stored;
        }
      }
    }
    if (typeof folderRows === 'object' && folderRows) {
      for (const got of folderRows.values()) {
        if (!got) continue;
        if (Array.isArray(got.raw)) {
          for (const r of got.raw) {
            if (r && r.sessionId === id) {
              r.title = stored;
              r.titleSource = 'manual';
            }
          }
        }
        if (got.live && got.live.has && got.live.has(id)) {
          const l = got.live.get(id);
          if (l) {
            l.displayName = stored;
            l.title = stored;
          }
          // #307: bump liveSeq so an in-flight pre-rename live-state poll
          // cannot overwrite the freshly applied displayName.
          if (typeof ctx.liveSeqNext === 'number') {
            got.liveSeq = ++ctx.liveSeqNext;
          }
        }
      }
    }
    if (
      typeof catalogState === 'object' &&
      catalogState &&
      catalogState.rows &&
      catalogState.rows.has(id)
    ) {
      const cr = catalogState.rows.get(id);
      if (cr) {
        catalogState.rows.set(id, {
          ...cr,
          displayName: stored,
          titleSource: 'manual',
        });
      }
    }
    if (id === ctx.watchedSessionId) {
      ctx.watchedSessionTitle = stored;
      persistWatch();
      showSessionTitle(stored);
    } else {
      renderList();
    }
    renderLiveStrip();
  }

  async function renameSession(id, title, cwd) {
    let r = await rcCall(
      '/session/' + encodeURIComponent(id) + '/metadata',
      { method: 'PATCH', body: JSON.stringify({ displayName: title }) },
    );
    if (!r.ok && r.status === 404 && cwd) {
      const resumed = await rcCall(
        '/session/' + encodeURIComponent(id) + '/resume',
        // Renaming a conversation the daemon does not hold loads it, as
        // a tap does, ended on purpose or not (#294: explicit).
        { method: 'POST', body: JSON.stringify({ cwd, explicit: true }) },
      );
      if (resumed.ok) {
        r = await rcCall(
          '/session/' + encodeURIComponent(id) + '/metadata',
          { method: 'PATCH', body: JSON.stringify({ displayName: title }) },
        );
      }
    }
    if (!r.ok) {
      // display_name_too_long and invalid_metadata are both about the name
      // and both come back as 400, so the code is what tells the reader
      // which one they hit.
      return 'rename failed: ' + rcDetail(r);
    }
    const stored = r.body && r.body.displayName;
    if (typeof stored === 'string' && stored !== '') {
      applyRenamedTitle(id, stored);
    }
    return typeof stored === 'string' && stored !== ''
      ? 'title set: ' + stored
      : 'the daemon accepted the rename but returned no name';
  }
  $('rename-set').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('rename-result');
    const id = verbSessionId('rename-id');
    const title = ($('rename-title').value || '').trim();
    if (!id) {
      out.textContent = 'watch a session, or enter an id';
      return;
    }
    if (title === '') {
      out.textContent = 'type a title first';
      return;
    }
    out.textContent = 'saving\u2026';
    out.textContent = await renameSession(id, title);
  };

  // The daemon's own queue for one session. This is not the outbox strip
  // above the composer: that is text this browser never sent, and this is
  // text the daemon took and has not run.
  $('prompt-queue-list').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('prompt-queue-body');
    const id = verbSessionId('prompt-queue-id');
    if (!id) {
      out.textContent = 'watch a session, or enter an id';
      return;
    }
    out.textContent = 'loading\u2026';
    const r = await rcCall(
      '/session/' + encodeURIComponent(id) + '/pending-prompts',
    );
    if (!r.ok) {
      // An old daemon is already named by the gateway, which turns a 404
      // with no errorKind into queue_unsupported
      // (src/routes/sessionQueue.ts:73), so there is nothing for this page
      // to pre-flight. The code is the reason and it is printed as-is.
      out.textContent = 'list failed: ' + rcDetail(r);
      return;
    }
    const prompts = r.body.pendingPrompts || [];
    if (prompts.length === 0) {
      // An empty queue is the ordinary state of a session, so it reads as
      // a result, not as a failure.
      out.textContent = '(nothing queued)';
      return;
    }
    out.textContent = '';
    for (const p of prompts) {
      const row = document.createElement('div');
      const label = document.createElement('span');
      // state first, because which state a row is in decides what dropping
      // it does. queuedAt is not drawn: it is the daemon's clock and this
      // page may be a different machine, so an age computed here would be
      // wrong by whatever the skew between those two clocks happens to be.
      const bits = [p.state, p.text];
      // Not clamped, unlike the command list. A truncated prompt can make
      // two rows look alike, and these rows differ by what they cost to
      // drop.
      label.textContent = bits.join('  ');
      row.appendChild(label);
      // Every row the daemon listed gets the control, the running one
      // included. The SDK gives both states a defined effect (a queued
      // prompt is taken out of the FIFO, the running one is cancelled), so
      // hiding it on the running row would hide the only control that
      // reaches a turn already in flight.
      const btn = document.createElement('button');
      btn.textContent = 'drop';
      btn.style.marginLeft = '6px';
      btn.onclick = async () => {
        if (
          !window.confirm(
            p.state === 'queued'
              ? 'Drop this queued message? It will not run.'
              : 'Cancel the turn that is running?',
          )
        )
          return;
        btn.disabled = true;
        const c = await rcCall(
          '/session/' +
            encodeURIComponent(id) +
            '/pending-prompts/' +
            encodeURIComponent(p.promptId),
          { method: 'DELETE' },
        );
        // c.ok is NOT the verdict. The daemon answers 200 whatever it
        // removed (packages/cli/src/serve/routes/session.ts:10151 replies
        // res.status(200).json(result) unconditionally) and its contract
        // says a promptId it does not know comes back {removed:false}. A
        // handler reading only ok would print "dropped" over a prompt that
        // is still sitting in the queue waiting to run.
        const gone = c.ok && !!c.body && c.body.removed === true;
        if (gone) {
          label.textContent = 'dropped  ' + p.text;
        } else if (!c.ok) {
          label.textContent =
            bits.join('  ') + '  [drop failed: ' + rcDetail(c) + ']';
        } else {
          label.textContent =
            bits.join('  ') + '  [the daemon did not drop it]';
        }
      };
      row.appendChild(btn);
      out.appendChild(row);
    }
  };

  // What the daemon holds to inject into the turn already running. Not the
  // prompt queue above it: those are prompts waiting to start a turn, these
  // are messages waiting to join one in flight.
  $('mid-turn-list').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('mid-turn-body');
    const id = verbSessionId('mid-turn-id');
    if (!id) {
      out.textContent = 'watch a session, or enter an id';
      return;
    }
    out.textContent = 'loading\u2026';
    const r = await rcCall(
      '/session/' + encodeURIComponent(id) + '/mid-turn-messages',
    );
    if (!r.ok) {
      // A daemon too old for these routes is already named by the gateway,
      // which maps a bare 404 to queue_unsupported
      // (src/routes/sessionQueue.ts:73), so the code is the reason and it
      // is printed as it arrived.
      out.textContent = 'list failed: ' + rcDetail(r);
      return;
    }
    const held = r.body.messages || [];
    if (held.length === 0) {
      // Nothing held is the ordinary state of a session between turns.
      out.textContent = '(nothing held)';
      return;
    }
    out.textContent = '';
    for (const m of held) {
      const row = document.createElement('div');
      const label = document.createElement('span');
      // The text alone. This summary carries no state field, so there is
      // nothing to print beside it, and the result's settled and promoted
      // rings are deliberately not drawn: they are bounded rings of ids the
      // daemon keeps so a client can reconcile rows it stored, and this
      // page stores none, so a count of them would read as a total that
      // the ring cannot actually hold.
      label.textContent = m.text;
      row.appendChild(label);
      const btn = document.createElement('button');
      btn.textContent = 'withdraw';
      btn.style.marginLeft = '6px';
      btn.onclick = async () => {
        btn.disabled = true;
        const c = await rcCall(
          '/session/' +
            encodeURIComponent(id) +
            '/mid-turn-messages/' +
            encodeURIComponent(m.messageId),
          { method: 'DELETE' },
        );
        // Same ruling as the prompt queue: the daemon answers 200 for a
        // messageId it does not know and the contract says a miss is
        // {removed:false}, so c.ok is not the verdict.
        const gone = c.ok && !!c.body && c.body.removed === true;
        if (gone) {
          label.textContent = 'withdrawn  ' + m.text;
        } else if (!c.ok) {
          label.textContent =
            m.text + '  [withdraw failed: ' + rcDetail(c) + ']';
        } else {
          label.textContent = m.text + '  [the daemon did not withdraw it]';
        }
      };
      row.appendChild(btn);
      out.appendChild(row);
    }
  };

  // #110: the write half of this queue. It lives here, in the panel that
  // already shows what is held, and not in the composer: issue #70 settled
  // that chat-side queueing is its own client control rather than an
  // inverted Send, and that ruling stands. Nothing here presses Send,
  // disables Send, or waits for a turn to end.
  $('mid-turn-send').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('mid-turn-write');
    const id = verbSessionId('mid-turn-id');
    const text = ($('mid-turn-text').value || '').trim();
    if (!id) {
      out.textContent = 'watch a session, or enter an id';
      return;
    }
    if (text === '') {
      out.textContent = 'type a message first';
      return;
    }
    out.textContent = 'loading…';
    const r = await rcCall(
      '/session/' + encodeURIComponent(id) + '/mid-turn-message',
      { method: 'POST', body: JSON.stringify({ message: text }) },
    );
    if (!r.ok) {
      out.textContent = 'send failed: ' + rcDetail(r);
      return;
    }
    if (r.body.accepted === false) {
      // The turn ended between listing and writing, so the daemon declined
      // to hold the text and said why. The gateway passes that answer
      // through at 200 on purpose (src/routes/sessionQueue.ts), and the one
      // action it implies is to send the thing the ordinary way, so it is
      // drawn as an instruction rather than a failure.
      out.textContent =
        'the turn already ended' +
        (r.body.reason ? ' (' + r.body.reason + ')' : '') +
        ' - send it as a prompt instead';
      return;
    }
    out.textContent =
      'held for the running turn' +
      (r.body.messageId ? ' (' + r.body.messageId + ')' : '');
    $('mid-turn-text').value = '';
  };

  $('mid-turn-now').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('mid-turn-write');
    const id = verbSessionId('mid-turn-id');
    if (!id) {
      out.textContent = 'watch a session, or enter an id';
      return;
    }
    out.textContent = 'loading…';
    const r = await rcCall(
      '/session/' + encodeURIComponent(id) + '/mid-turn-messages/send-now',
      { method: 'POST' },
    );
    if (!r.ok) {
      out.textContent = 'deliver failed: ' + rcDetail(r);
      return;
    }
    // requested:true means messages were waiting and the agent was asked,
    // not that a response was cut short. The SDK documents that
    // distinction, so the page claims no more than the field says.
    out.textContent =
      r.body.requested === true
        ? 'asked the agent to deliver the held messages now'
        : 'nothing was waiting to deliver';
  };

  // #124. The daemon's roll-up of one conversation, asked on press.
  // Two rules in this renderer come straight from the payload's shape
  // rather than from taste.
  //
  // `sources` is per-subagent spend with the MAIN conversation's own calls
  // excluded by design (the SDK documents them as the aggregate remainder),
  // so summing that list would print a number labelled like a session
  // total while being nothing of the kind. It is drawn per row and never
  // added up. The total the page does print is `models[*].tokens.total`,
  // which is the whole conversation.
  //
  // `skills` and `sources` are optional on the wire. Absent is not zero:
  // printing "0 skill calls" for a daemon that reported nothing would
  // state a fact about a thing it never measured, so an absent block draws
  // no row at all.
  function statsDuration(ms) {
    const mins = Math.round(ms / 60000);
    if (mins < 60) return mins + 'm';
    return Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm';
  }

  $('stats-load').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('stats-body');
    const id = verbSessionId('stats-id');
    if (!id) {
      out.textContent = 'watch a session, or enter an id';
      return;
    }
    out.textContent = 'loading\u2026';
    const r = await rcCall(
      '/session/' + encodeURIComponent(id) + '/stats',
    );
    if (!r.ok) {
      // The gateway distinguishes three failures here and the page passes
      // all three on: a conversation the pool has no binding for is
      // session_not_loaded (src/routes/sessionStats.ts), which is an
      // instruction to open it, not a missing conversation.
      out.textContent = 'stats failed: ' + rcDetail(r);
      return;
    }
    const st = r.body || {};
    const rows = [];
    rows.push(
      'ran ' +
        statsDuration(st.durationMs || 0) +
        ', ' +
        (st.promptCount || 0) +
        ' prompts',
    );
    let grandTokens = 0;
    for (const model of Object.keys(st.models || {})) {
      const m = st.models[model];
      const t = (m && m.tokens) || {};
      grandTokens += t.total || 0;
      const api = (m && m.api) || {};
      rows.push(
        model +
          '  ' +
          (t.total || 0) +
          ' tok (' +
          (t.prompt || 0) +
          ' in, ' +
          (t.candidates || 0) +
          ' out)' +
          ', ' +
          (api.totalRequests || 0) +
          ' calls' +
          (api.totalErrors ? ', ' + api.totalErrors + ' errors' : ''),
      );
    }
    rows.push('total ' + grandTokens + ' tokens');
    const tools = st.tools || {};
    if (tools.totalCalls) {
      rows.push(
        tools.totalCalls +
          ' tool calls, ' +
          (tools.totalSuccess || 0) +
          ' ok, ' +
          (tools.totalFail || 0) +
          ' failed',
      );
      for (const name of Object.keys(tools.byName || {})) {
        const t = tools.byName[name];
        const d = (t && t.decisions) || {};
        rows.push(
          '  ' +
            name +
            '  ' +
            (t.count || 0) +
            (t.fail ? ', ' + t.fail + ' failed' : '') +
            (d.reject ? ', ' + d.reject + ' refused' : ''),
        );
      }
    }
    const files = st.files || {};
    rows.push(
      'lines +' +
        (files.totalLinesAdded || 0) +
        ' / -' +
        (files.totalLinesRemoved || 0),
    );
    if (Array.isArray(st.sources)) {
      for (const src of st.sources) {
        const t = (src && src.tokens) || {};
        rows.push(
          'subagent ' +
            (src.name || src.id || '?') +
            '  ' +
            (t.total || 0) +
            ' tok',
        );
      }
    }
    // No row at all when the daemon reported no skills, rather than a row
    // claiming zero. See the note above.
    if (st.skills && st.skills.totalCalls) {
      rows.push(
        st.skills.totalCalls +
          ' skill calls, ' +
          (st.skills.totalFail || 0) +
          ' failed',
      );
    }
    renderRows(out, rows);
  };

  // Turn outline & bookmarks (#126 & #321) live in /ui/modules/panel-bookmarks.js.

  // #124. The session resources read. Every state is drawn in the daemon's
  // own words: skill level, MCP status and transport are all open unions, so
  // a value this file has never heard of gets a row carrying the daemon's
  // word rather than being dropped or relabelled as something known.
  // And nothing here draws an authentication verdict, because this route
  // never reports those fields and printing one from their absence would be
  // an invented verdict (src/routes/sessionResources.ts).
  $('resources-load').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('resources-body');
    const id = verbSessionId('resources-id');
    if (!id) {
      out.textContent = 'watch a session, or enter an id';
      return;
    }
    out.textContent = 'loading\u2026';
    const r = await rcCall(
      '/session/' + encodeURIComponent(id) + '/resources',
    );
    if (!r.ok) {
      // The gateway distinguishes these and the page passes every one on:
      // session_not_loaded means the pool holds no binding for it, which is
      // an instruction to open the conversation rather than a claim that it
      // is missing (src/routes/sessionResources.ts).
      out.textContent = 'resources failed: ' + rcDetail(r);
      return;
    }
    const st = r.body || {};
    const skills =
      Array.isArray(st.skills && st.skills.skills) ? st.skills.skills : [];
    const mcp = st.mcp || {};
    const servers = Array.isArray(mcp.servers) ? mcp.servers : [];
    const rows = [];
    const countWord = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
    rows.push(
      countWord(skills.length, 'skill') +
        ', ' +
        countWord(servers.length, 'server'),
    );
    for (const s of skills) {
      const reason =
        typeof (s && s.disabledReason) === 'string' ? s.disabledReason : '';
      rows.push(
        '  ' +
          String((s && s.name) || '(unnamed)') +
          ' [' +
          String((s && s.level) || 'unknown') +
          ']' +
          (reason
            ? ' off (' + reason + ')'
            : (s && s.modelInvocable === false
              ? ' not model-invocable'
              : '')),
      );
    }
    for (const s of servers) {
      rows.push(
        '  ' +
          String((s && s.name) || '(unnamed)') +
          ' ' +
          String((s && s.transport) || 'unknown') +
          ' [' +
          String((s && s.mcpStatus) || 'unknown') +
          ']' +
          (s && s.disabled ? ' disabled' : ''),
      );
    }
    // The budget belongs to this session's manager, which is why the row
    // says so rather than reading as a workspace total.
    if (Number.isFinite(Number(mcp.clientCount))) {
      rows.push(
        Number(mcp.clientCount) +
          ' clients' +
          (Number.isFinite(Number(mcp.clientBudget))
            ? ' of ' + Number(mcp.clientBudget)
            : '') +
          (typeof mcp.budgetMode === 'string'
            ? ', budget ' + mcp.budgetMode
            : ''),
      );
    }
    renderRows(out, rows);
  };

  // #123. The two diagnostics reads share one handler because the payloads
  // share one envelope, and a reader switching between startup checks and
  // environment cells should see the same layout. Two things it does on
  // purpose. It draws the daemon's own status word with no switch over the
  // members it knows, so a check or a status added by a newer daemon still
  // appears rather than being drawn as nothing. And it prints a value only
  // when the daemon sent one, which is what keeps an env_var row saying
  // merely "set": the type guarantees a value is always omitted for that
  // kind (types.ts:3067), so reaching for an absent field here would be the
  // page inventing a secret's contents.
  $('diag-load').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('diag-body');
    const kindEl = document.querySelector(
      'input[name="diag-kind"]:checked',
    );
    const rawKind = kindEl ? kindEl.value : 'preflight';
    const kind =
      rawKind === 'env' || rawKind === 'voice' || rawKind === 'session-info'
        ? rawKind
        : 'preflight';
    out.textContent = 'loading\u2026';
    const r = await rcCall(wsTargetQuery('/rc/workspace/' + kind));
    if (!r.ok) {
      // Each route carries its own unsupported verdict
      // (src/routes/workspaceDiagnostics.ts).
      out.textContent = 'diagnostics failed: ' + rcDetail(r);
      return;
    }
    const st = r.body || {};
    if (kind === 'voice') {
      const rows = ['voice: ' + (st.enabled === true ? 'enabled' : 'disabled')];
      if (typeof st.mode === 'string') rows.push('  mode: ' + st.mode);
      if (typeof st.language === 'string') rows.push('  language: ' + st.language);
      const vm = st.voiceModel;
      const vmLabel =
        vm && typeof vm === 'object' && typeof vm.name === 'string'
          ? vm.name
          : typeof vm === 'string' && vm
            ? vm
            : '(none)';
      rows.push('  model: ' + vmLabel);
      if (Array.isArray(st.availableVoiceModels)) {
        rows.push('  available models: ' + st.availableVoiceModels.length);
      }
      renderRows(out, rows);
      return;
    }
    if (kind === 'session-info') {
      const rows = [
        'session store: ' + Number(st.total || 0) + ' total',
        '  active: ' + Number(st.active || 0),
        '  archived: ' + Number(st.archived || 0),
        '  live: ' + Number(st.live || 0),
      ];
      renderRows(out, rows);
      return;
    }
    const cells = Array.isArray(st.cells) ? st.cells : [];
    const errs = Array.isArray(st.errors) ? st.errors : [];
    const rows = [];
    const n = cells.length;
    rows.push(
      n +
        (kind === 'env' ? ' environment cell' : ' check') +
        (n === 1 ? '' : 's') +
        (st.acpChannelLive === false ? ', channel not live' : ''),
    );
    const statusWord = (c) => String((c && c.status) || 'unknown');
    for (const c of cells) {
      const label =
        kind === 'env'
          ? String((c && c.name) || '(unnamed)')
          : String((c && c.kind) || '(unknown)');
      let line = '  ' + label + '  ' + statusWord(c);
      if (typeof (c && c.value) === 'string') line += ' = ' + c.value;
      if (typeof (c && c.present) === 'boolean')
        line += c.present ? ' set' : ' not set';
      if (typeof (c && c.locality) === 'string')
        line += ' [' + c.locality + ']';
      // The daemon's own words for what is wrong, in preference to anything
      // this page could say about it.
      if (typeof (c && c.error) === 'string')
        line +=
          ' - ' +
          c.error +
          (typeof (c && c.errorKind) === 'string'
            ? ' (' + c.errorKind + ')'
            : '');
      if (typeof (c && c.hint) === 'string') line += ' - ' + c.hint;
      rows.push(line);
    }
    // `errors` is its own field on the envelope, so it gets its own rows
    // rather than being folded into the cells, which would invent a kind
    // the daemon never named.
    for (const e of errs) {
      rows.push(
        '  ! ' +
          String((e && e.kind) || '(unknown)') +
          '  ' +
          statusWord(e) +
          (typeof (e && e.error) === 'string' ? ' - ' + e.error : ''),
      );
    }
    renderRows(out, rows);
  };

  // Diagnostics Storage & cleanup (#319) lives in /ui/modules/panel-diag-storage.js.

  $('inv-load').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('inv-body');
    const kindEl = document.querySelector(
      'input[name="inv-kind"]:checked',
    );
    const kind =
      kindEl && (kindEl.value === 'providers' || kindEl.value === 'hooks')
        ? kindEl.value
        : 'skills';
    out.textContent = 'loading\u2026';
    const r = await rcCall('/rc/workspace/' + kind);
    if (!r.ok) {
      // Three routes, three verdicts. The page passes each through as the
      // route named it, so a daemon that serves skills but not hooks says
      // which one it will not answer
      // (src/routes/workspaceInventory.ts).
      out.textContent = 'inventory failed: ' + rcDetail(r);
      return;
    }
    const st = r.body || {};
    const items = Array.isArray(st[kind]) ? st[kind] : [];
    const errs = Array.isArray(st.errors) ? st.errors : [];
    const rows = [];
    const n = items.length;
    rows.push(
      n +
        ' ' +
        kind +
        (st.disabled === true ? ', all disabled' : '') +
        (st.acpChannelLive === false ? ', channel not live' : ''),
    );
    const statusWord = (c) => String((c && c.status) || 'unknown');
    const tail = (c) => {
      // The daemon's own words for what is wrong, in preference to anything
      // this page could say about it.
      let line = '';
      if (typeof (c && c.error) === 'string')
        line +=
          ' - ' +
          c.error +
          (typeof (c && c.errorKind) === 'string'
            ? ' (' + c.errorKind + ')'
            : '');
      if (typeof (c && c.hint) === 'string') line += ' - ' + c.hint;
      return line;
    };
    for (const c of items) {
      if (kind === 'skills') {
        // A disabled skill stays on the row list: it is installed, and
        // `disabledReason` is the fact the reader came for.
        let line =
          '  ' +
          String((c && c.name) || '(unnamed)') +
          '  ' +
          statusWord(c);
        if (typeof (c && c.level) === 'string')
          line += ' [' + c.level + ']';
        if (typeof (c && c.disabledReason) === 'string')
          line += ' off (' + c.disabledReason + ')';
        rows.push(line + tail(c));
      } else if (kind === 'providers') {
        // `authType` is the provider's identity. No baseUrl and no envKey:
        // see the note on the panel, which says plainly that this is
        // readability and not a secret filter.
        let line =
          '  ' +
          String((c && c.authType) || '(unnamed)') +
          '  ' +
          statusWord(c);
        if (c && c.current === true) line += ' (current)';
        if (Array.isArray(c && c.models))
          line += '  ' + c.models.length + ' models';
        rows.push(line + tail(c));
      } else {
        // Hook identity only. The whole `config` block stays undrawn: the
        // daemon masks env VALUES to a constant while leaving the key names
        // and leaves `command` unmasked
        // (packages/cli/src/acp-integration/acpAgent.ts:2549), so a printed
        // env row would put a variable name beside a string that reads like
        // content.
        let line =
          '  ' +
          String((c && c.eventName) || '(unknown event)') +
          (c && c.enabled === true ? '  on' : '  off');
        if (typeof (c && c.source) === 'string')
          line += ' [' + c.source + ']';
        if (typeof (c && c.matcher) === 'string')
          line += ' match ' + c.matcher;
        rows.push(line + tail(c));
      }
    }
    for (const e of errs) {
      rows.push(
        '  ! ' +
          String((e && e.kind) || '(unknown)') +
          '  ' +
          statusWord(e) +
          (typeof (e && e.error) === 'string' ? ' - ' + e.error : ''),
      );
    }
    renderRows(out, rows);
  };

  function wsaDrawAgents(st) {
    const box = $('ctx-agent-tools');
    if (!box) return;
    box.textContent = '';
    if (!wsmGate('workspaceAgentWrites', 'workspace_agents')) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const cwd = ctx.wsTargetCwd || '';
    const targetUrl = (base) => {
      if (!cwd) return base;
      return (
        base +
        (base.includes('?') ? '&' : '?') +
        'workspace=' +
        encodeURIComponent(cwd)
      );
    };
    const agents = (Array.isArray(st && st.agents) ? st.agents : []).filter(
      (a) =>
        a &&
        a.level === 'project' &&
        a.isBuiltin !== true &&
        typeof a.name === 'string',
    );
    const bar = document.createElement('div');
    bar.style.cssText =
      'display:flex;flex-wrap:wrap;gap:8px;margin-top:8px;align-items:center';
    const status = document.createElement('div');
    status.dataset.wsa = 'status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.style.cssText = 'font-size:12px;margin-top:6px';
    for (const a of agents) {
      const name = a.name;
      const del = wsfFileButton('Delete ' + name, async () => {
        const ok = await wsfAsk({
          title: 'Delete project agent ' + name + '?',
          sub: 'Removes the workspace subagent definition from .qwen/agents.',
          go: 'Delete',
          danger: true,
        });
        if (!ok) return;
        status.textContent = 'deleting ' + name + '...';
        const r = await rcCall(
          targetUrl(
            '/rc/workspace/agents/' +
              encodeURIComponent(name) +
              '?scope=workspace',
          ),
          { method: 'DELETE' },
        );
        if (!r.ok) {
          status.textContent = 'delete failed: ' + rcDetail(r);
          return;
        }
        setStatus('deleted agent ' + name);
        const curKind = document.querySelector(
          'input[name="ctx-kind"]:checked',
        );
        if (curKind && curKind.value === 'agents') $('ctx-load').click();
      });
      del.dataset.wsa = 'delete';
      del.dataset.agentName = name;
      del.style.minWidth = '44px';
      bar.appendChild(del);
    }
    const form = document.createElement('div');
    form.dataset.wsa = 'form';
    form.hidden = true;
    form.style.cssText =
      'display:flex;flex-direction:column;gap:8px;margin-top:8px';
    form.style.display = 'none';
    const toggleForm = (show) => {
      form.hidden = !show;
      form.style.display = show ? 'flex' : 'none';
    };
    const newBtn = wsfFileButton('New project agent', () => {
      toggleForm(form.hidden);
    });
    newBtn.dataset.wsa = 'new-toggle';
    newBtn.style.minWidth = '44px';
    bar.appendChild(newBtn);

    const nameIn = document.createElement('input');
    nameIn.type = 'text';
    nameIn.dataset.wsa = 'name';
    nameIn.placeholder = 'agent name (e.g. code-reviewer)';
    nameIn.style.cssText =
      'font-size:16px;min-height:44px;box-sizing:border-box;width:100%';
    const descIn = document.createElement('input');
    descIn.type = 'text';
    descIn.dataset.wsa = 'desc';
    descIn.placeholder = 'short description';
    descIn.style.cssText =
      'font-size:16px;min-height:44px;box-sizing:border-box;width:100%';
    const promptIn = document.createElement('textarea');
    promptIn.rows = 3;
    promptIn.dataset.wsa = 'prompt';
    promptIn.placeholder = 'system prompt instructions';
    promptIn.style.cssText =
      'font-size:16px;box-sizing:border-box;width:100%';
    const saveBtn = wsfFileButton('Save project agent', async () => {
      const name = (nameIn.value || '').trim();
      const description = (descIn.value || '').trim();
      const systemPrompt = promptIn.value || '';
      if (!name || !description || !systemPrompt.trim()) {
        status.textContent =
          'Enter an agent name, description, and system prompt.';
        return;
      }
      saveBtn.disabled = true;
      status.textContent = 'saving ' + name + '...';
      const r = await rcCall(targetUrl('/rc/workspace/agents'), {
        method: 'POST',
        body: JSON.stringify({
          name,
          description,
          systemPrompt,
          scope: 'workspace',
        }),
      });
      saveBtn.disabled = false;
      if (!r.ok) {
        status.textContent = 'create failed: ' + rcDetail(r);
        return;
      }
      setStatus('created agent ' + name);
      const curKind = document.querySelector(
        'input[name="ctx-kind"]:checked',
      );
      if (curKind && curKind.value === 'agents') $('ctx-load').click();
    });
    saveBtn.dataset.wsa = 'save';
    saveBtn.style.minWidth = '44px';
    saveBtn.style.alignSelf = 'flex-start';
    form.append(nameIn, descIn, promptIn, saveBtn);
    box.append(bar, form, status);
  }

  $('ctx-load').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('ctx-body');
    const agentBox = $('ctx-agent-tools');
    if (agentBox) {
      agentBox.textContent = '';
      agentBox.hidden = true;
    }
    const kindEl = document.querySelector(
      'input[name="ctx-kind"]:checked',
    );
    const kind = kindEl && kindEl.value === 'agents' ? 'agents' : 'memory';
    out.textContent = 'loading\u2026';
    const r = await rcCall(wsTargetQuery('/rc/workspace/' + kind));
    if (!r.ok) {
      // Two routes, two verdicts, each passed through as the route named it
      // (src/routes/workspaceContext.ts), because a daemon can serve one and
      // not the other.
      out.textContent = 'context failed: ' + rcDetail(r);
      return;
    }
    const st = r.body || {};
    const items = Array.isArray(kind === 'memory' ? st.files : st.agents)
      ? kind === 'memory'
        ? st.files
        : st.agents
      : [];
    const errs = Array.isArray(st.errors) ? st.errors : [];
    const rows = [];
    const statusWord = (c) => String((c && c.status) || 'unknown');
    const tail = (c) => {
      // The daemon's own words for what is wrong, in preference to anything
      // this page could say about it.
      let line = '';
      if (typeof (c && c.error) === 'string')
        line +=
          ' - ' +
          c.error +
          (typeof (c && c.errorKind) === 'string'
            ? ' (' + c.errorKind + ')'
            : '');
      if (typeof (c && c.hint) === 'string') line += ' - ' + c.hint;
      return line;
    };
    if (kind === 'memory') {
      rows.push(
        items.length +
          ' context files' +
          (st.initialized === false ? ', not initialized' : ''),
      );
      for (const f of items) {
        // The last path segment plus the scope, not the directory. The
        // directory is a host fact the caller could already read off the
        // route at this scope, so omitting it is readability on a phone
        // screen and not a secret filter - but the global entry's directory
        // is a home path, which is the one that would fill the row twice
        // over. Nothing here reads `content`: this gateway never asks the
        // daemon for file text, and the flag is not reachable from the wire
        // (src/routes/workspaceContext.ts).
        const path = typeof (f && f.path) === 'string' ? f.path : '';
        const seg = path.split('/').filter(Boolean).pop() || '(unnamed)';
        let line = '  ' + seg;
        if (typeof (f && f.scope) === 'string')
          line += '  [' + f.scope + ']';
        if (typeof (f && f.bytes) === 'number')
          line += '  ' + f.bytes + ' B';
        if (f && f.truncated === true) line += ' truncated';
        rows.push(line + tail(f));
      }
    } else {
      rows.push(items.length + ' agents');
      for (const a of items) {
        // Identity and level only. No `filePath`: same reasoning as the
        // skills panel in D60, where the name is what the reader came for
        // and the definition path is a host fact beside it.
        let line = '  ' + String((a && a.name) || '(unnamed)');
        if (typeof (a && a.level) === 'string')
          line += '  [' + a.level + ']';
        if (a && a.isBuiltin === true) line += ' builtin';
        if (Array.isArray(a && a.tools))
          line += '  ' + a.tools.length + ' tools';
        if (typeof (a && a.model) === 'string') line += ' via ' + a.model;
        rows.push(line + tail(a));
      }
    }
    for (const e of errs) {
      rows.push(
        '  ! ' +
          String((e && e.kind) || '(unknown)') +
          '  ' +
          statusWord(e) +
          (typeof (e && e.error) === 'string' ? ' - ' + e.error : ''),
      );
    }
    renderRows(out, rows);
    if (kind === 'memory') wsmDrawEdits(out, st);
    else wsaDrawAgents(st);
  };

  $('fork-btn').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('fork-result');
    const id = ($('fork-id').value || ctx.watchedSessionId || '').trim();
    if (!id) {
      out.textContent = 'enter a parent session id';
      return;
    }
    out.textContent = 'forking…';
    // An optional human name (cycle 86): when set, the gateway appends a
    // custom_title record so the fork shows this name in the picker / on
    // resume / via /rc/sessions. Omitted when blank -> an unnamed fork.
    const forkName = ($('fork-name').value || '').trim();
    const mode = $('fork-mode').value || 'include';
    const fromRaw = ($('fork-from').value || '').trim();
    const payload = { transcript: mode };
    if (forkName) payload.name = forkName;
    if (
      fromRaw !== '' &&
      Number.isInteger(Number(fromRaw)) &&
      Number(fromRaw) >= 0
    ) {
      payload.fromEventId = Number(fromRaw);
    }
    try {
      const res = await fetch(
        '/session/' + encodeURIComponent(id) + '/fork',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token(),
          },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) {
        let code = res.status;
        try {
          const b = await res.json();
          if (b && b.code) code = b.code;
        } catch {
          /* non-JSON */
        }
        out.textContent =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs write scope'
            : 'fork failed: ' + code;
        return;
      }
      const data = await res.json();
      out.textContent = '';
      const a = document.createElement('div');
      a.textContent = 'forked -> ' + data.sessionId;
      const b = document.createElement('div');
      b.textContent =
        'parent ' + data.parentSessionId + '  at ' + data.forkedAt;
      out.appendChild(a);
      out.appendChild(b);
    } catch (e) {
      out.textContent = failureOf(e, 'forking');
    }
  };

  // #98. Seven gateway surfaces whose backend shipped before anything drew
  // them. Each one answers with a fact the owner can only learn by reading
  // it, and three of those answers look identical if a handler flattens
  // them: the route is not mounted on this gateway, the caller's token
  // lacks the scope, or the store is genuinely empty. Every branch below
  // keeps its own words, and every server field reaches the DOM through
  // textContent, like the rest of the page.
  async function codeOf(res) {
    try {
      const b = await res.json();
      return b && b.code ? b.code : res.status;
    } catch {
      return res.status;
    }
  }
  // A read-only surface: returns the parsed body, or null after it has
  // already drawn why there is no body. `notMounted` is the per-route
  // wording for a 404, because an absent route means something different
  // on every one of these panels.
  async function surfaceGet(path, out, notMounted) {
    if (!token()) {
      setStatus('pair first');
      return null;
    }
    out.textContent = 'loading…';
    try {
      const res = await fetch(path, {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (res.status === 404) {
        out.textContent = notMounted;
        return null;
      }
      if (res.status === 503) {
        out.textContent = 'unavailable: ' + (await codeOf(res));
        return null;
      }
      if (!res.ok) {
        out.textContent =
          res.status === 401 || res.status === 403
            ? 'not authorized for this'
            : 'failed (' + (await codeOf(res)) + ')';
        return null;
      }
      return await res.json();
    } catch (e) {
      out.textContent = 'error: ' + e;
      return null;
    }
  }
  function infoRow(text) {
    const row = document.createElement('div');
    row.className = 'token-row';
    const info = document.createElement('span');
    info.textContent = text;
    row.appendChild(info);
    return row;
  }

  // GET /rc/usage?group_by=&since= - the route is mounted only when a
  // usage store is wired, so a 404 here means cost tracking is off on this
  // gateway rather than that the call was wrong. Owner sees every row; a
  // lesser token sees only its own, and the route applies that filter
  // itself, so nothing here narrows the result a second time.
  $('load-usage').onclick = async () => {
    const out = $('usage-out');
    const q =
      '?group_by=' +
      encodeURIComponent($('usage-group').value) +
      '&since=' +
      encodeURIComponent($('usage-since').value.trim() || '24h');
    const body = await surfaceGet(
      '/rc/usage' + q,
      out,
      'not enabled - this gateway has no usage store',
    );
    if (!body) return;
    const rows = Array.isArray(body.rows) ? body.rows : [];
    out.textContent = '';
    if (rows.length === 0) {
      out.textContent = '(no rows in that window)';
      return;
    }
    for (const r of rows) {
      const eff = r.efficiency || {};
      const per1k =
        eff.costCentsPer1kOutputTokens === null ||
        eff.costCentsPer1kOutputTokens === undefined
          ? 'no output tokens'
          : eff.costCentsPer1kOutputTokens.toFixed(2) + ' c/1k out';
      out.appendChild(
        infoRow(
          (r.displayLabel || r.key || 'unlabeled') +
            '  in ' +
            r.tokensIn +
            '  out ' +
            r.tokensOut +
            '  cached ' +
            r.tokensCached +
            '  ' +
            r.costCents.toFixed(2) +
            ' cents  ' +
            per1k,
        ),
      );
    }
  };

  // GET /rc/peers - an mDNS browse that blocks for about five seconds by
  // design. 503 means the optional discovery dependency is not installed,
  // which is an install fact, not a failure to retry. The button is held
  // down for the whole browse so a second tap cannot start a second one.
  $('browse-peers').onclick = async () => {
    const out = $('peers-out');
    const btn = $('browse-peers');
    btn.disabled = true;
    try {
      const body = await surfaceGet(
        '/rc/peers',
        out,
        'no such route on this gateway',
      );
      if (!body) return;
      const peers = Array.isArray(body.peers) ? body.peers : [];
      out.textContent = '';
      if (peers.length === 0) {
        out.textContent = '(nothing answering on the LAN)';
        return;
      }
      for (const p of peers) {
        out.appendChild(
          infoRow(
            (p.name || 'unnamed') +
              '  ' +
              p.host +
              ':' +
              p.port +
              '  v' +
              (p.version || '?') +
              '  ' +
              (p.tlsRequired ? 'tls' : 'no tls') +
              '  ' +
              (p.workspace || ''),
          ),
        );
      }
    } finally {
      btn.disabled = false;
    }
  };

  // POST /policy/explain - a dry-run against the live policy. Two facts here
  // are worth drawing rather than summarising: `source` separates "a rule
  // matched" from "nothing matched and the default answered", which a
  // bare allow/deny word would collapse; and a matched rule carrying
  // `quotaNotEvaluated` won this dry-run WITHOUT its per-window quota
  // being consulted, so live it could be skipped instead. Suppressing
  // that flag would make the dry-run promise an outcome it never tested.
  $('run-explain').onclick = async () => {
    const out = $('explain-out');
    const tool = $('explain-tool').value.trim();
    if (!tool) {
      out.textContent = 'a tool name is required';
      return;
    }
    if (!token()) {
      setStatus('pair first');
      return;
    }
    const body = { tool };
    const p = $('explain-path').value.trim();
    if (p) body.path = p;
    const op = $('explain-op').value;
    if (op) body.operation = op;
    out.textContent = 'asking…';
    try {
      const res = await fetch('/policy/explain', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify(body),
      });
      // The route is mounted only when a policy exists, so an absent
      // route (404, answered in HTML by the router) and the route's own
      // 503 are the same fact: this gateway has no policy to ask.
      if (res.status === 503 || res.status === 404) {
        out.textContent = 'no policy loaded on this gateway';
        return;
      }
      if (!res.ok) {
        out.textContent = 'explain failed: ' + (await codeOf(res));
        return;
      }
      const data = await res.json();
      const d = data.decision || {};
      out.textContent = '';
      out.appendChild(
        infoRow(
          d.action +
            '  (' +
            (d.source === 'default' ? 'no rule matched, the default answered' : 'a rule matched') +
            (d.ruleId ? ', rule ' + d.ruleId : '') +
            (d.reason ? ', ' + d.reason : '') +
            (d.requireScope ? ', needs scope ' + d.requireScope : '') +
            ')',
        ),
      );
      for (const t of Array.isArray(data.trace) ? data.trace : []) {
        out.appendChild(
          infoRow(
            '#' +
              t.index +
              '  ' +
              (t.id || 'unnamed rule') +
              '  ' +
              t.status +
              '  ' +
              t.reason +
              (t.action ? '  → ' + t.action : '') +
              (t.quotaNotEvaluated
                ? '  (quota NOT consulted: live it may be skipped once its window is full)'
                : ''),
          ),
        );
      }
    } catch (e) {
      out.textContent = failureOf(e, 'the explanation');
    }
  };

  // /rc/cors - an allowlist, so the panel is list, admit, remove. A
  // config-sourced origin is listed but the store refuses to delete it
  // (409), because the config file is its source of truth: the row says
  // that instead of offering a Remove that can only fail.
  async function listCorsOrigins() {
    const out = $('cors-out');
    const body = await surfaceGet(
      '/rc/cors',
      out,
      'no such route on this gateway',
    );
    if (!body) return;
    const origins = Array.isArray(body.origins) ? body.origins : [];
    out.textContent = '';
    if (origins.length === 0) {
      out.textContent = '(no admitted origins)';
      return;
    }
    for (const o of origins) {
      const row = document.createElement('div');
      row.className = 'token-row';
      const info = document.createElement('span');
      info.textContent =
        o.origin +
        '  [' +
        o.source +
        ']' +
        (o.admittedByTokenId ? '  by ' + o.admittedByTokenId : '');
      row.appendChild(info);
      if (o.source === 'config') {
        const note = document.createElement('span');
        note.textContent = 'set in the config file; edit that to remove it';
        row.appendChild(note);
      } else {
        const btn = document.createElement('button');
        btn.textContent = 'Remove';
        btn.onclick = async () => {
          if (
            !window.confirm(
              'Remove ' + o.origin + '? Pages on it can no longer call this gateway.',
            )
          )
            return;
          btn.disabled = true;
          try {
            const res = await fetch(
              '/rc/cors/' + encodeURIComponent(o.origin),
              {
                method: 'DELETE',
                headers: { Authorization: 'Bearer ' + token() },
              },
            );
            if (res.ok) await listCorsOrigins();
            else {
              btn.disabled = false;
              setStatus('remove failed: ' + (await codeOf(res)));
            }
          } catch (e) {
            btn.disabled = false;
            setStatus(failureOf(e, 'removing'));
          }
        };
        row.appendChild(btn);
      }
      out.appendChild(row);
    }
  }
  $('list-cors').onclick = listCorsOrigins;
  $('admit-cors').onclick = async () => {
    const out = $('cors-out');
    if (!token()) {
      setStatus('pair first');
      return;
    }
    const origin = $('cors-origin').value.trim();
    if (!origin) {
      out.textContent = 'enter an origin to admit';
      return;
    }
    try {
      const res = await fetch('/rc/cors', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify({ origin }),
      });
      if (!res.ok) {
        out.textContent = 'admit failed: ' + (await codeOf(res));
        return;
      }
      $('cors-origin').value = '';
      await listCorsOrigins();
    } catch (e) {
      out.textContent = failureOf(e, 'admitting the origin');
    }
  };

  // GET /rc/share/whoami - answers for a SHARE token only, and `owner`
  // implies write/approve/session:read but NOT share (scopes.ts), so this
  // page's own token is refused by design. Drawing that as a failure would
  // be wrong: the honest line is that the route describes a guest link,
  // and the way to try it is to open one of the links created above.
  $('whoami-btn').onclick = async () => {
    const out = $('whoami-out');
    if (!token()) {
      setStatus('pair first');
      return;
    }
    out.textContent = 'asking…';
    try {
      const res = await fetch('/rc/share/whoami', {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (res.status === 403) {
        out.textContent =
          'this page holds an owner token, which is not a share token: ' +
          'open one of the share links above to see this from the ' +
          'receiving side';
        return;
      }
      if (!res.ok) {
        out.textContent = 'whoami failed: ' + (await codeOf(res));
        return;
      }
      const s = await res.json();
      out.textContent = '';
      out.appendChild(
        infoRow(
          (s.label || 'unlabelled') +
            '  ' +
            s.scope +
            '  session ' +
            (s.sessionId || 'unlocked') +
            '  expires ' +
            (s.expiresAt || 'never') +
            '  uses left ' +
            (s.usesRemaining === null ? 'unlimited' : s.usesRemaining),
        ),
      );
    } catch (e) {
      out.textContent = failureOf(e, 'the whoami lookup');
    }
  };

  // GET /rc/bridges and /rc/bridges/bans. The registry is in-memory and
  // advisory - a bridge re-registers on reconnect and a missed heartbeat
  // prunes it - so an absent row means "not connected right now", not
  // "deleted". The help text says so because the list reads as durable.
  $('list-bridges').onclick = async () => {
    const out = $('bridges-out');
    const body = await surfaceGet(
      '/rc/bridges',
      out,
      'no such route on this gateway',
    );
    if (!body) return;
    const bridges = Array.isArray(body.bridges) ? body.bridges : [];
    // #187: More's Chat bridges row names what is registered.
    moreFacts.bridges = bridges.map((b) => String(b.displayName || b.id));
    out.textContent = '';
    if (bridges.length === 0) {
      out.textContent = '(no bridges registered right now)';
      return;
    }
    for (const b of bridges) {
      out.appendChild(
        infoRow(
          (b.displayName || b.id) +
            '  id ' +
            b.id +
            '  token ' +
            b.tokenId +
            '  seen ' +
            new Date(b.registeredAt).toISOString() +
            '  ' +
            (b.supportsActions ? 'actions ' : '') +
            'markdown:' +
            (b.supportsMarkdown || 'none') +
            '  ' +
            (b.supportsThreads ? 'threads ' : '') +
            (b.supportsEdits ? 'edits ' : '') +
            '  max ' +
            (b.maxMessageBytes || '?') +
            'B/' +
            (b.maxMessageChars || '?') +
            'ch',
        ),
      );
    }
  };
  $('list-bans').onclick = async () => {
    const out = $('bridges-out');
    const body = await surfaceGet(
      '/rc/bridges/bans',
      out,
      'no such route on this gateway',
    );
    if (!body) return;
    const banned = Array.isArray(body.banned) ? body.banned : [];
    out.textContent = '';
    if (banned.length === 0) {
      out.textContent = '(no banned chat users)';
      return;
    }
    for (const s of banned) out.appendChild(infoRow('banned: ' + s));
  };

  // GET /rc/agents - a workspace-wide list; a session-locked caller is
  // confined to its own session by the route itself, so the panel draws
  // what comes back without narrowing it again. Steering uses window.prompt
  // like the fork panel above rather than a second inline form.
  $('list-agents').onclick = async () => {
    const out = $('agents-out');
    const st = $('agents-status').value;
    const body = await surfaceGet(
      '/rc/agents' + (st ? '?status=' + encodeURIComponent(st) : ''),
      out,
      'no such route on this gateway',
    );
    if (!body) return;
    const agents = Array.isArray(body.agents) ? body.agents : [];
    out.textContent = '';
    if (agents.length === 0) {
      out.textContent = '(no agents)';
      return;
    }
    for (const a of agents) {
      const row = document.createElement('div');
      row.className = 'token-row';
      const info = document.createElement('span');
      info.textContent =
        a.status +
        '  ' +
        (a.agentType || 'agent') +
        '  ' +
        (a.task || '') +
        '  session ' +
        a.sessionId +
        (a.costMicrocents === undefined
          ? ''
          : '  ' + (a.costMicrocents / 1000000).toFixed(2) + ' cents') +
        (a.finishedAt ? '  finished ' + a.finishedAt : '');
      row.appendChild(info);
      const steer = document.createElement('button');
      steer.textContent = 'Steer';
      steer.onclick = async () => {
        const content = window.prompt('Instruction for this agent:');
        if (!content) return;
        steer.disabled = true;
        try {
          const res = await fetch(
            '/rc/agents/' + encodeURIComponent(a.agentId) + '/message',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer ' + token(),
              },
              body: JSON.stringify({ content }),
            },
          );
          setStatus(
            res.ok ? 'steered' : 'steer failed: ' + (await codeOf(res)),
          );
        } catch (e) {
          setStatus(failureOf(e, 'steering the turn'));
        }
        steer.disabled = false;
      };
      row.appendChild(steer);
      const stop = document.createElement('button');
      stop.textContent = 'Stop';
      stop.onclick = async () => {
        stop.disabled = true;
        try {
          const res = await fetch(
            '/rc/agents/' + encodeURIComponent(a.agentId) + '/cancel',
            { method: 'POST', headers: { Authorization: 'Bearer ' + token() } },
          );
          if (res.ok) info.textContent = 'cancelled  ' + info.textContent;
          else {
            stop.disabled = false;
            setStatus('stop failed: ' + (await codeOf(res)));
          }
        } catch (e) {
          stop.disabled = false;
          setStatus(failureOf(e, 'stopping the turn'));
        }
      };
      row.appendChild(stop);
      out.appendChild(row);
    }
  };

  // Voice input (cycle 68): push-to-talk dictation into the composer via the
  // browser SpeechRecognition API. Fills #prompt with the final transcript;
  // sending stays MANUAL unless the opt-in "auto-send" box is checked (cycle
  // 99), which sends once dictation ends on a pause. Recognition runs in the
  // browser; only the final transcript reaches #prompt. Graceful degradation:
  // when the API is absent (headless/Firefox) the controls are disabled, so
  // the composer never breaks.
  //
  // #182: the language and auto-send are the reader's settings, so they come
  // back after a reload. Applied here, while the script loads and before the
  // app is shown. A saved language this page no longer lists is dropped
  // rather than forced into the select, which would show it blank.
  (function restoreDictationPrefs() {
    const NAME = 'dictation';
    const lang = $('dictate-lang');
    const auto = $('dictate-autosend');
    const saved = uiRead(
      NAME,
      (v) =>
        isPlainObject(v) &&
        typeof v.lang === 'string' &&
        typeof v.autosend === 'boolean',
    );
    if (saved) {
      if (Array.from(lang.options).some((o) => o.value === saved.lang)) {
        lang.value = saved.lang;
      }
      auto.checked = saved.autosend;
    }
    const save = () =>
      uiWrite(NAME, { lang: lang.value, autosend: auto.checked });
    lang.addEventListener('change', save);
    auto.addEventListener('change', save);
  })();
  (function () {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const dictate = $('dictate');
    const interimEl = $('dictate-interim');
    // #120: the button is a glyph and a word now, so the running label goes
    // into the word. Writing textContent on the button would replace both
    // spans and the mic would never come back.
    const dictateWord = dictate.querySelector('.w');
    const engineEl = $('dictate-engine');
    if (!SR) {
      // The tag changes with the state it describes. Leaving "browser" on a
      // dead control would replace one false promise with another, and the
      // absence is the fact worth drawing here: there is no other engine to
      // fall back to, because the gateway has no transcribe route. (#97)
      dictate.disabled = true;
      dictate.title =
        'dictation needs a browser speech engine, and this browser has none';
      engineEl.textContent = 'no browser engine';
      engineEl.title =
        'the gateway has no transcribe route, so there is no other engine to fall back to';
      $('dictate-lang').disabled = true;
      $('dictate-autosend').disabled = true;
      return;
    }
    let rec = null;
    dictate.onclick = () => {
      if (rec) {
        try {
          rec.stop();
        } catch (e) {
          /* already stopping */
        }
        return;
      }
      rec = new SR();
      // Chosen language, else the browser default (cycle 83).
      rec.lang = $('dictate-lang').value || navigator.language || 'en-US';
      // Show partial transcription live (cycle 83); only FINAL text is
      // appended to the prompt.
      rec.interimResults = true;
      rec.continuous = false;
      dictateWord.textContent = 'Stop';
      // Per-session flags for the opt-in auto-send (cycle 99): only send when
      // this dictation actually captured FINAL speech and did not error.
      let gotFinal = false;
      let errored = false;
      rec.onresult = (ev) => {
        let interim = '';
        let final = '';
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const r = ev.results[i];
          if (r.isFinal) final += r[0].transcript;
          else interim += r[0].transcript;
        }
        if (final) {
          gotFinal = true;
          const ta = $('prompt');
          // Append final text (complement typing).
          ta.value = ta.value
            ? ta.value + ' ' + final.trim()
            : final.trim();
          // A programmatic write fires no input event (#182).
          saveDraft();
        }
        // Live interim preview (cleared on end); textContent → XSS-safe.
        interimEl.textContent = interim;
      };
      const reset = () => {
        rec = null;
        dictateWord.textContent = 'Dictate';
        interimEl.textContent = '';
      };
      rec.onerror = (e) => {
        errored = true;
        setStatus('voice: ' + (e && e.error ? e.error : 'error'));
        reset();
      };
      rec.onend = () => {
        // Auto-send (opt-in) when dictation ends on a pause/stop AND we
        // captured real speech AND no error fired. Reset first so the UI is
        // idle when send() runs; send() itself guards on a watched session +
        // non-empty prompt, so a no-op is harmless.
        const shouldSend =
          $('dictate-autosend').checked && gotFinal && !errored;
        reset();
        if (shouldSend) {
          // #173: through the press, as drainOutbox does, not a direct call
          // of the handler: a click honours the disabled state, a direct
          // call does not. A second POST went out mid-turn and Send came
          // back enabled with its label stuck on "waiting...". The words
          // stay in the composer when Send is held.
          if ($('send').disabled) {
            setStatus('voice: a send is in flight, the words stay in the composer');
          } else {
            $('send').click();
          }
        }
      };
      try {
        rec.start();
      } catch (e) {
        setStatus(failureOf(e, 'starting voice input'));
        reset();
      }
    };
  })();

  return {
    applyRenamedTitle,
    closeTaskOutputSheet,
    closeWfSheet,
    renameSession,
    renderRunsBody,
  };
  });
})();
