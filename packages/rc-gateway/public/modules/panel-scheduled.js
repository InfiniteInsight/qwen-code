/* Scheduled tasks panel (#320). */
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

  register("scheduled", function (ctx) {
  const {
    $,
    activePanelWorkspaceCwd,
    panelAuthHeaders,
    describeFailure,
    failureOf,
    token,
  } = ctx;

  // #320: Scheduled tasks and Pull Request triage / inline merge panels.
  function scheduledTasksOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(
      rc &&
      rc.scheduledTasks === true &&
      rc.ownerScope === true
    );
  }


  const schedState = {
    loading: false,
    tasks: [],
    note: '',
    busyId: null,
    confirmDeleteId: null,
    readSeq: 0,
  };

  function setSchedNote(text) {
    schedState.note = text || '';
    const el = $('sched-note');
    el.textContent = schedState.note;
    el.hidden = !schedState.note;
  }

  function formatNextRun(task) {
    if (!task.enabled) return 'Paused';
    if (typeof task.nextRunAt === 'number' && Number.isFinite(task.nextRunAt)) {
      try {
        return 'Next: ' + new Date(task.nextRunAt).toLocaleString();
      } catch {
        return 'Scheduled';
      }
    }
    return task.recurring ? 'Scheduled' : 'One-shot';
  }

  function renderScheduledPanel() {
    const list = $('sched-list');
    const empty = $('sched-empty');
    list.textContent = '';
    if (schedState.loading && schedState.tasks.length === 0) {
      const p = document.createElement('div');
      p.className = 'sched-meta';
      p.textContent = 'Loading scheduled tasks...';
      list.appendChild(p);
      empty.hidden = true;
      return;
    }
    empty.hidden = schedState.tasks.length > 0;
    const valEl = $('more-scheduled-val');
    if (valEl) {
      valEl.textContent =
        schedState.tasks.length > 0 ? String(schedState.tasks.length) : '';
    }
    for (const task of schedState.tasks) {
      const card = document.createElement('div');
      card.className = 'sched-item';

      const head = document.createElement('div');
      head.className = 'sched-head';

      const titleWrap = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'sched-title';
      const label =
        typeof task.name === 'string' && task.name.trim()
          ? task.name.trim()
          : String(task.prompt || '').slice(0, 80);
      title.textContent = label || task.id;
      titleWrap.appendChild(title);

      const meta = document.createElement('div');
      meta.className = 'sched-meta';
      meta.textContent =
        task.cron +
        ' - ' +
        formatNextRun(task) +
        (task.recurring ? '' : ' (one-shot)');
      titleWrap.appendChild(meta);

      if (task.name && task.prompt) {
        const snippet = document.createElement('div');
        snippet.className = 'sched-meta';
        snippet.textContent =
          task.prompt.length > 120
            ? task.prompt.slice(0, 120) + '...'
            : task.prompt;
        titleWrap.appendChild(snippet);
      }

      head.appendChild(titleWrap);

      const toggleLbl = document.createElement('label');
      toggleLbl.className = 'sched-toggle';
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.checked = task.enabled !== false;
      toggle.disabled = schedState.busyId === task.id;
      toggle.setAttribute('aria-label', 'Enable ' + label);
      toggle.addEventListener('change', () => {
        void toggleScheduledTask(task, toggle.checked);
      });
      const toggleTxt = document.createElement('span');
      toggleTxt.textContent = task.enabled ? 'On' : 'Off';
      toggleLbl.appendChild(toggle);
      toggleLbl.appendChild(toggleTxt);
      head.appendChild(toggleLbl);

      card.appendChild(head);

      const actions = document.createElement('div');
      actions.className = 'sched-actions';

      const runBtn = document.createElement('button');
      runBtn.type = 'button';
      runBtn.textContent = 'Run now';
      runBtn.disabled = !task.enabled || schedState.busyId === task.id;
      runBtn.addEventListener('click', () => {
        void runScheduledTaskNow(task);
      });
      actions.appendChild(runBtn);

      if (schedState.confirmDeleteId === task.id) {
        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.textContent = 'Confirm delete';
        confirmBtn.disabled = schedState.busyId === task.id;
        confirmBtn.addEventListener('click', () => {
          void deleteScheduledTaskItem(task);
        });
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', () => {
          schedState.confirmDeleteId = null;
          renderScheduledPanel();
        });
        actions.appendChild(confirmBtn);
        actions.appendChild(cancelBtn);
      } else {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.textContent = 'Delete';
        delBtn.disabled = schedState.busyId === task.id;
        delBtn.addEventListener('click', () => {
          schedState.confirmDeleteId = task.id;
          renderScheduledPanel();
        });
        actions.appendChild(delBtn);
      }

      card.appendChild(actions);
      list.appendChild(card);
    }
  }

  async function loadScheduledTasks() {
    if (!token() || !scheduledTasksOn()) return;
    const seq = ++schedState.readSeq;
    schedState.loading = true;
    renderScheduledPanel();
    const cwd = activePanelWorkspaceCwd();
    const qs = cwd ? '?workspace=' + encodeURIComponent(cwd) : '';
    try {
      const res = await fetch('/rc/scheduled-tasks' + qs, {
        headers: panelAuthHeaders(false),
      });
      const body = await res.json().catch(() => null);
      if (seq !== schedState.readSeq) return;
      schedState.loading = false;
      if (!res.ok || !body || !Array.isArray(body.tasks)) {
        setSchedNote(
          describeFailure(res, body, 'loading scheduled tasks'),
        );
        renderScheduledPanel();
        return;
      }
      schedState.tasks = body.tasks;
      setSchedNote('');
      renderScheduledPanel();
    } catch (e) {
      if (seq !== schedState.readSeq) return;
      schedState.loading = false;
      setSchedNote(failureOf(e, 'loading scheduled tasks'));
      renderScheduledPanel();
    }
  }

  async function toggleScheduledTask(task, nextEnabled) {
    schedState.busyId = task.id;
    renderScheduledPanel();
    const cwd = activePanelWorkspaceCwd();
    const payload = { enabled: nextEnabled };
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch(
        '/rc/scheduled-tasks/' + encodeURIComponent(task.id),
        {
          method: 'PATCH',
          headers: panelAuthHeaders(true),
          body: JSON.stringify(payload),
        },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setSchedNote(describeFailure(res, body, 'updating scheduled task'));
      } else {
        setSchedNote(nextEnabled ? 'Task enabled.' : 'Task paused.');
        await loadScheduledTasks();
      }
    } catch (e) {
      setSchedNote(failureOf(e, 'updating scheduled task'));
    } finally {
      schedState.busyId = null;
      renderScheduledPanel();
    }
  }

  async function runScheduledTaskNow(task) {
    schedState.busyId = task.id;
    renderScheduledPanel();
    const cwd = activePanelWorkspaceCwd();
    const payload = cwd ? { workspace: cwd } : {};
    try {
      const res = await fetch(
        '/rc/scheduled-tasks/' + encodeURIComponent(task.id) + '/run',
        {
          method: 'POST',
          headers: panelAuthHeaders(true),
          body: JSON.stringify(payload),
        },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setSchedNote(describeFailure(res, body, 'running scheduled task'));
      } else {
        setSchedNote('Triggered manual run.');
        await loadScheduledTasks();
      }
    } catch (e) {
      setSchedNote(failureOf(e, 'running scheduled task'));
    } finally {
      schedState.busyId = null;
      renderScheduledPanel();
    }
  }

  async function deleteScheduledTaskItem(task) {
    schedState.busyId = task.id;
    schedState.confirmDeleteId = null;
    renderScheduledPanel();
    const cwd = activePanelWorkspaceCwd();
    const qs = cwd ? '?workspace=' + encodeURIComponent(cwd) : '';
    try {
      const res = await fetch(
        '/rc/scheduled-tasks/' + encodeURIComponent(task.id) + qs,
        {
          method: 'DELETE',
          headers: panelAuthHeaders(false),
        },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setSchedNote(describeFailure(res, body, 'deleting scheduled task'));
      } else {
        setSchedNote('Scheduled task deleted.');
        await loadScheduledTasks();
      }
    } catch (e) {
      setSchedNote(failureOf(e, 'deleting scheduled task'));
    } finally {
      schedState.busyId = null;
      renderScheduledPanel();
    }
  }

  $('sched-refresh').addEventListener('click', () => {
    void loadScheduledTasks();
  });

  $('sched-presets').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-cron]');
    if (!btn) return;
    $('sched-cron').value = btn.dataset.cron || '';
    $('sched-cron').focus();
  });

  $('sched-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('sched-name').value.trim();
    const cron = $('sched-cron').value.trim();
    const prompt = $('sched-prompt').value.trim();
    const recurring = $('sched-recurring').checked;
    if (!cron || !prompt) {
      setSchedNote('Cron expression and prompt are required.');
      return;
    }
    const submitBtn = $('sched-submit');
    submitBtn.disabled = true;
    const cwd = activePanelWorkspaceCwd();
    const payload = { cron, prompt, recurring };
    if (name) payload.name = name;
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch('/rc/scheduled-tasks', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setSchedNote(describeFailure(res, body, 'creating scheduled task'));
        return;
      }
      $('sched-name').value = '';
      $('sched-cron').value = '';
      $('sched-prompt').value = '';
      $('sched-recurring').checked = true;
      setSchedNote('Scheduled task created.');
      await loadScheduledTasks();
    } catch (err) {
      setSchedNote(failureOf(err, 'creating scheduled task'));
    } finally {
      submitBtn.disabled = false;
    }
  });

  return {
    scheduledTasksOn,
    schedState,
    setSchedNote,
    formatNextRun,
    renderScheduledPanel,
    loadScheduledTasks,
  };
  });
})();
