/* global TranscriptView */
/* Conversation subagents roster/trace/controls (#110, #208, #308) and Global subagents (#315). */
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

  register('agents', function (ctx) {
    const {
      $,
      askChoice,
      closeH1Menu,
      daemonHasFeature,
      fmtK,
      h1Clock,
      h1Text,
      isThread,
      paintRowMarks,
      rcCall,
      rcDetail,
      relativeTime,
      renderStatusLine,
      resumeConversation,
      setListOpen,
      setMoreOpen,
      strOr,
      token,
      transcriptModel,
      turnRunning,
    } = ctx;

    // ---- Stop ONE subagent (issue #110) ----------------------------------
    // The nested subagent row's cancel button. Distinct from the Stop
    // button, which throws away the whole turn: this asks the daemon to
    // cancel just this child while the parent keeps going.
    //
    // busy/note live on item.sub (not on a closure) so a row scrolled away
    // and rebuilt still shows the in-flight state, the same contract
    // doForkHere uses with item.busy/item.note. The child settles on the
    // daemon's own event stream, so nothing is patched here on success.
    async function doCancelSubagent(sessionId, item) {
      const sub = item && item.sub;
      // The daemon matches this against task.toolUseId, i.e. the PARENT
      // Agent tool's call id, which is what the model keys the sub on.
      const ref = item && item.toolCallId;
      const show = (busy, note) => {
        if (sub) {
          sub.cancelBusy = busy;
          sub.cancelNote = note;
        }
        transcriptModel.touch(item);
      };
      if (!sessionId) return show(false, 'watch a session first');
      if (!token()) return show(false, 'pair first');
      if (!ref) return show(false, 'no reference for this subagent');
      if (
        !window.confirm(
          'Stop this subagent? The rest of the turn keeps running.',
        )
      )
        return;
      show(true, 'stopping...');
      const r = await rcCall(
        '/session/' +
          encodeURIComponent(sessionId) +
          '/subagents/' +
          encodeURIComponent(ref) +
          '/cancel',
        { method: 'POST' },
      );
      if (!r.ok) return show(false, 'stop failed: ' + rcDetail(r));
      show(false, 'stopped');
    }

    // ---- Read ONE subagent's cost (issue #110) --------------------------
    // The nested row's cost button. The stream carries the child's text and
    // tool calls but never its usage: renderSessionUpdate skips
    // updateLiveTokens for child frames on purpose, because the child's
    // tokens are not this session's.
    //
    // The runs panel under Operations already prints a token count, so this
    // is not the page's only cost read and does not pretend to be. The
    // difference is which question each answers: that panel lists whatever
    // the daemon's task registry still holds at the moment you press it, in
    // a separate manual panel, while this prices the row you are already
    // looking at, by its own tool-use reference.
    //
    // No session guard, unlike the stored-file preview. The answer is
    // written onto item.sub, and a switch calls transcriptModel.clear(),
    // which drops every item, so an abandoned row cannot repaint; the view
    // only marks rows it still holds. doCancelSubagent leans on the same
    // fact, and the preview needed a guard only because it writes into one
    // global box that survives the switch.
    async function doCostSubagent(sessionId, item) {
      const sub = item && item.sub;
      // The daemon matches this against task.toolUseId, the PARENT Agent
      // tool's call id, which is the same value cancel uses.
      const ref = item && item.toolCallId;
      const show = (busy, note) => {
        if (sub) {
          sub.costBusy = busy;
          sub.costNote = note;
        }
        transcriptModel.touch(item);
      };
      if (!sessionId) return show(false, 'watch a session first');
      if (!token()) return show(false, 'pair first');
      if (!ref) return show(false, 'no reference for this subagent');
      show(true, 'reading...');
      const r = await rcCall(
        '/session/' +
          encodeURIComponent(sessionId) +
          '/subagents/' +
          encodeURIComponent(ref),
      );
      if (!r.ok) return show(false, 'cost failed: ' + rcDetail(r));
      const b = (r && r.body) || {};
      // Only what the daemon actually sent. A resolution with no usage
      // fields says so rather than drawing 0, because 0 is a number nobody
      // reported and a reader cannot tell it apart from a free run.
      if (typeof b.totalTokens !== 'number') {
        return show(false, 'the daemon named no usage');
      }
      const split =
        typeof b.inputTokens === 'number' && typeof b.outputTokens === 'number'
          ? ' (' +
            fmtK(b.inputTokens) +
            ' in / ' +
            fmtK(b.outputTokens) +
            ' out)'
          : '';
      return show(false, fmtK(b.totalTokens) + ' tok' + split);
    }

    // ---- The conversation's agents (issue #110) --------------------------
    // The ask, verbatim: "I want and need subagent control and visibility!"
    // Three surfaces over one state:
    //  - #agents-chip, "2 agents", at the end of the status line while the
    //    conversation has agents running. It is in the status line's own 44px
    //    row, so it costs no height and no transcript row moves when it
    //    comes or goes (#177 and #190 keep a reader's rows where they are).
    //  - the Agents sheet (More > This conversation > Agents, or the chip):
    //    the roster, running first, then paused, then finished, each with
    //    its Stop while it runs.
    //  - one agent's trace (a row, or the trace button on the inline
    //    subagent block): its steps in order, newest at the bottom, followed
    //    while it runs, with Stop under them in the thumb zone.
    // Where each fact comes from, because the daemon's routes are not shaped
    // the way the screen is:
    //  - GET /session/:id/agents is the roster. A running agent comes from
    //    the daemon's registry with live stats and its last ten activities; a
    //    finished one is read back off its sidecar, which carries neither.
    //    No row names a model, so none is drawn.
    //  - GET /session/:id/agent-trace is lineage only, who spawned whom. It
    //    carries no steps. The steps are the stream's: the child frames the
    //    transcript model already keeps on each Agent tool row (the child's
    //    words and tool calls, in the order they came). For an agent this
    //    page never saw stream, the daemon's recent activities stand in.
    //  - Stop is the write-scoped subagent cancel the inline block uses.
    // All of it is gated on the gateway's sessionAgents flag AND the
    // daemon's session_agents tag, so an old gateway or daemon shows none
    // of it and is never asked.
    const AGENTS_POLL_OPEN_MS = 3000; // the sheet is open and something runs
    const AGENTS_POLL_MS = 5000; // the sheet is shut and something runs
    const AGENT_MSG_CLIP = 200000; // #274: render subagent output expanded in full (safety ceiling only)
    const AGENT_TASK_CLIP = 200000;
    // var, not const: renderStatusLine calls agentsOnStatus, and a call that
    // reached it before this line ran would otherwise throw on the binding.
    var agentsState = {
      sessionId: null,
      rows: null, // the last roster's agent rows, null before one answered
      readAt: 0, // this page's clock when that roster was read
      now: 0, // the daemon's clock in that roster (its own `now`)
      err: '',
      stale: false,
      reading: false,
      timer: null,
      gen: 0,
      wasLive: false,
      // ref -> { busy, note } for a Stop, kept per agent so a row redrawn
      // by the next read still shows that its stop is in flight.
      stops: new Map(),
      // ref -> { busy, note } for a sent message, kept per agent across
      // roster polls and trace redraws.
      msgs: new Map(),
      // ref -> { busy, note } for pause, resume, and abandon actions (#267).
      ctrls: new Map(),
      drafts: new Map(),
      // parent tool call id -> the tool row whose child frames the model
      // keeps, for every Agent row on the page, running or settled.
      stream: new Map(),
      // The Agent rows the stream has touched during the turn now running.
      // Only these count as running on the stream's word: an Agent row from
      // an earlier turn that never saw its settle (a crash, a replay cut
      // short) must not read as running because some later turn is.
      liveSubs: new Set(),
    };
    var agentSheet = {
      open: false,
      view: 'list',
      fromList: false, // true when opened from Agents roster; false from inline trace (#276)
      pushedHistory: false,
      key: null, // the agent the trace view shows
      opener: null, // what had focus when the sheet opened
      lineage: null, // { key, nodes } from the last lineage read
      lineageErr: '',
      lineageAt: 0,
      usage: new Map(), // ref -> the inspect read's line, for a finished agent
      expanded: new Set(), // the messages and task shown whole
      followed: null, // the key the trace last scrolled to the end for
      msgRef: null, // the agent ref currently bound to #agent-msg
      clock: null,
      renderTimer: null,
      // A finger or button held down in the sheet: a redraw then would
      // replace the button under it and the tap would land on nothing, so
      // redraws wait for the release.
      holding: false,
    };

    function agentsOn() {
      return (
        !!(
          ctx.caps &&
          ctx.caps.remoteControl &&
          ctx.caps.remoteControl.sessionAgents === true
        ) && daemonHasFeature('session_agents')
      );
    }
    function agentLineageOn() {
      return agentsOn() && daemonHasFeature('session_agent_trace');
    }
    function subagentControlsOn() {
      if (!agentsOn() || !ctx.caps) return false;
      if (ctx.caps.subagentControls === false) return false;
      const rcOn = !!(
        ctx.caps.remoteControl &&
        ctx.caps.remoteControl.subagentControls === true
      );
      return (
        (rcOn || ctx.caps.subagentControls === true) &&
        daemonHasFeature('session_subagent_controls')
      );
    }
    // A reader's token cannot stop anything; an old gateway does not say,
    // and then the button is offered and the gateway's refusal is printed.
    function agentsWritable() {
      return !(
        ctx.caps &&
        ctx.caps.remoteControl &&
        ctx.caps.remoteControl.writeScope === false
      );
    }
    // The cancel route matches a reference against the agent's own id or
    // the parent tool call that launched it; the tool call is preferred, so
    // a Stop here and the inline block's cancel name the same agent alike.
    function agentRef(row) {
      return (row && (row.toolUseId || row.id)) || '';
    }
    function agentStreamItem(ref) {
      return (ref && agentsState.stream.get(ref)) || null;
    }

    // The stream's half: which Agent rows the model holds, kept as the model
    // changes rather than by walking every row on every redraw.
    function agentsRescanStream() {
      agentsState.stream.clear();
      for (const it of transcriptModel.items) {
        if (it && it.kind === 'tool' && it.sub && it.toolCallId) {
          agentsState.stream.set(it.toolCallId, it);
        }
      }
    }
    transcriptModel.subscribe((ev) => {
      if (!ev) return;
      if (ev.type === 'reset') {
        agentsRescanStream();
        agentsSoon(null);
        return;
      }
      const it = ev.item;
      if (!it || it.kind !== 'tool' || !it.toolCallId) return;
      if (turnRunning()) agentsState.liveSubs.add(it.toolCallId);
      if (!it.sub) return;
      agentsState.stream.set(it.toolCallId, it);
      agentsSoon(it);
    });
    function agentStreamLive(item) {
      return (
        !!item && turnRunning() && agentsState.liveSubs.has(item.toolCallId)
      );
    }

    // One agent as the screen draws it, from its roster row, its stream row,
    // or both. The stream is live and the roster is up to a poll old, so a
    // stream that has settled the child wins over a roster still saying it
    // runs; a stream row from a turn that is over (a replay that never saw
    // the settle) yields to the roster.
    function agentView(row, item) {
      const sub = item && item.sub;
      const now = Date.now();
      let state;
      const streamSettledSinceRead = !!(
        sub &&
        sub.done &&
        !sub.settledBySweep &&
        typeof sub.endedAt === 'number' &&
        agentsState.readAt > 0 &&
        sub.endedAt > agentsState.readAt
      );
      if (
        row &&
        (row.status === 'running' || row.status === 'paused') &&
        !streamSettledSinceRead
      ) {
        state = row.status;
      } else if (sub && sub.done) {
        state =
          row && row.status !== 'running' && row.status !== 'paused'
            ? row.status
            : sub.failed
              ? 'failed'
              : 'completed';
      } else if (
        sub &&
        (agentStreamLive(item) || (!sub.done && sub.reopened))
      ) {
        state = 'running';
      } else if (row) {
        state = row.status;
      } else {
        state = 'completed';
      }
      const running = state === 'running';
      // How long it ran or has been running. The roster's runtimeMs is the
      // daemon's own subtraction, so no clock skew reaches it; a running one
      // grows from the moment it was read. The stream's own times stand in
      // where the roster has no row, or disagrees because it is behind.
      const subMs = sub
        ? (sub.done && sub.endedAt != null ? sub.endedAt : now) - sub.startedAt
        : 0;
      const rowMs =
        row && typeof row.runtimeMs === 'number' ? row.runtimeMs : 0;
      let ms;
      if (!row) ms = subMs;
      else if (running && row.status === 'running')
        ms = rowMs + (now - agentsState.readAt);
      else if (running || (sub && row.status === 'running')) ms = subMs;
      else ms = rowMs;
      const ref = agentRef(row) || (item && item.toolCallId) || '';
      return {
        key: ref,
        ref,
        id: (row && row.id) || '',
        toolUseId: (row && row.toolUseId) || (item && item.toolCallId) || '',
        row,
        item,
        name:
          (row && strOr(row.subagentType, '')) || (sub && sub.type) || 'agent',
        desc: row
          ? strOr(row.description, '') || strOr(row.label, '')
          : strOr(item && item.label, ''),
        state,
        running,
        ms: Math.max(0, ms),
        // A running clock is drawn from this base and this instant, so the
        // tick needs no read: base + (now - at).
        clockAt: now,
      };
    }
    // The roster and the stream's running children the roster has not
    // listed yet (it is up to a poll behind), in the sheet's order.
    function agentViews() {
      const out = [];
      const seen = new Set();
      for (const r of agentsState.rows || []) {
        if (r.toolUseId) seen.add(r.toolUseId);
        if (r.id) seen.add(r.id);
        out.push(agentView(r, agentStreamItem(r.toolUseId)));
      }
      for (const [ref, it] of agentsState.stream) {
        if (seen.has(ref) || !it.sub || it.sub.done) continue;
        if (!agentStreamLive(it)) continue;
        out.push(agentView(null, it));
      }
      const rank = (v) =>
        v.state === 'running' ? 0 : v.state === 'paused' ? 1 : 2;
      const start = (v) =>
        v.row && typeof v.row.startTime === 'number'
          ? v.row.startTime
          : Number.MAX_SAFE_INTEGER;
      const end = (v) =>
        v.row
          ? typeof v.row.endTime === 'number'
            ? v.row.endTime
            : v.row.startTime || 0
          : 0;
      // Running: the longest-running first, so the order holds still while
      // new ones join at the bottom. Paused and finished: the latest first.
      return out
        .map((v, i) => ({ v, i }))
        .sort(
          (a, b) =>
            rank(a.v) - rank(b.v) ||
            (rank(a.v) === 0 ? start(a.v) - start(b.v) : end(b.v) - end(a.v)) ||
            a.i - b.i,
        )
        .map((x) => x.v);
    }
    function agentsRunningCount() {
      let n = 0;
      for (const v of agentViews()) if (v.running) n += 1;
      return n;
    }
    function agentsPausedCount() {
      let n = 0;
      for (const v of agentViews()) if (v.state === 'paused') n += 1;
      return n;
    }
    function agentsGap() {
      if (agentsState && agentsState.sessionId) agentsState.stale = true;
    }
    function agentFind(key) {
      if (!key) return null;
      for (const r of agentsState.rows || []) {
        if (r.toolUseId === key || r.id === key) {
          return agentView(r, agentStreamItem(r.toolUseId));
        }
      }
      const it = agentStreamItem(key);
      if (it) return agentView(null, it);
      // A nested agent known only from the lineage read.
      const node =
        agentSheet.lineage &&
        agentSheet.lineage.nodes.find(
          (n) => n.agentId === key || n.toolUseId === key,
        );
      if (!node) return null;
      return {
        key,
        ref: node.toolUseId || node.agentId,
        id: node.agentId,
        toolUseId: node.toolUseId || '',
        row: null,
        item: null,
        node,
        name: strOr(node.agentType, '') || 'agent',
        desc: strOr(node.description, ''),
        state: strOr(node.status, '') || 'unknown',
        running: node.status === 'running',
        ms: 0,
        clockAt: Date.now(),
      };
    }

    // ---- Reading the roster ----------------------------------------------
    // While anything runs (a turn, or an agent the roster still lists as
    // running, which a background agent can be long after the turn), the
    // roster is read every few seconds: 3 with the sheet open, 5 without.
    // Idle, nothing is read; the turn starting or ending, a watch, the sheet
    // opening and a Stop each read once. A hidden page reads nothing.
    function agentsLive() {
      return turnRunning() || agentsRunningCount() > 0;
    }
    function agentsSchedule(ms) {
      if (agentsState.timer) clearTimeout(agentsState.timer);
      agentsState.timer = null;
      if (!ctx.watchedSessionId || !agentsOn()) return;
      agentsState.timer = setTimeout(() => {
        agentsState.timer = null;
        void agentsRead();
      }, ms);
    }
    async function agentsRead() {
      syncAgentsForSession();
      const sid = ctx.watchedSessionId;
      if (!sid || !agentsOn() || !token()) return;
      if (document.hidden) {
        if (agentsLive()) agentsSchedule(AGENTS_POLL_MS);
        return;
      }
      if (agentsState.reading) return;
      agentsState.reading = true;
      const gen = agentsState.gen;
      const r = await rcCall('/session/' + encodeURIComponent(sid) + '/agents');
      agentsState.reading = false;
      if (gen !== agentsState.gen || sid !== ctx.watchedSessionId) return;
      if (!r.ok) {
        agentsState.err = r.code;
      } else {
        const b = r.body || {};
        agentsState.err = '';
        agentsState.stale = false;
        agentsState.rows = (Array.isArray(b.tasks) ? b.tasks : []).filter(
          (t) => t && typeof t === 'object' && t.kind === 'agent' && t.id,
        );
        agentsState.readAt = Date.now();
        agentsState.now = typeof b.now === 'number' ? b.now : 0;
        for (const row of agentsState.rows) {
          const it = row.toolUseId && agentStreamItem(row.toolUseId);
          if (row.status === 'running') {
            if (it && it.sub && it.sub.done) {
              it.sub.done = false;
              it.sub.failed = false;
              it.sub.endedAt = null;
              it.sub.settledBySweep = false;
              it.sub.reopened = true;
              agentsState.liveSubs.add(row.toolUseId);
              transcriptModel.touch(it);
            }
          } else if (
            it &&
            it.sub &&
            !it.sub.done &&
            (row.status === 'paused' || !turnRunning())
          ) {
            it.sub.done = true;
            it.sub.failed = row.status === 'failed';
            it.sub.endedAt = Date.now();
            it.sub.settledBySweep = row.status === 'paused';
            it.sub.reopened = false;
            transcriptModel.touch(it);
            agentsState.liveSubs.delete(row.toolUseId);
          }
        }
      }
      renderAgents();
      renderStatusLine();
      if (agentsLive()) {
        agentsSchedule(agentSheet.open ? AGENTS_POLL_OPEN_MS : AGENTS_POLL_MS);
      }
    }
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && agentsState.sessionId && agentsLive()) {
        agentsSchedule(0);
      }
    });
    // A switch takes the last conversation's agents off screen at once and
    // reads this one's; a re-watch of the same conversation keeps them.
    function syncAgentsForSession() {
      const sid = ctx.watchedSessionId || null;
      if (agentsState.sessionId === sid) return;
      agentsState.sessionId = sid;
      agentsState.gen += 1;
      agentsState.rows = null;
      agentsState.err = '';
      agentsState.stale = false;
      agentsState.reading = false;
      agentsState.stops.clear();
      agentsState.msgs.clear();
      agentsState.ctrls.clear();
      agentsState.drafts.clear();
      agentsState.liveSubs.clear();
      agentsState.wasLive = false;
      agentSheet.usage.clear();
      agentSheet.lineage = null;
      if (agentSheet.open) closeAgentsSheet(false);
      renderAgents();
      if (sid && agentsOn()) agentsSchedule(0);
      else agentsSchedule(-1);
    }
    // Called by renderStatusLine, which runs whenever the turn starts, ends
    // or ticks: a change of turn state reads the roster once at once.
    function agentsOnStatus(running) {
      if (!agentsState || !agentsOn()) return;
      syncAgentsForSession();
      if (running !== agentsState.wasLive) {
        agentsState.wasLive = running;
        if (!running) agentsState.liveSubs.clear();
        if (ctx.watchedSessionId) agentsSchedule(running ? 0 : 400);
      }
      renderAgentsChrome();
    }
    // A stream change redraws soon, and only what it changed: the chip and
    // the More row always, the list when the set of running agents moved,
    // the trace when the frames were its agent's. Several frames a second
    // must not each rebuild the sheet.
    var agentsSoonTimer = null;
    var agentsTouched = new Set();
    var agentsRunSig = '';
    function agentsRunningSig() {
      return agentViews()
        .filter((v) => v.running)
        .map((v) => v.key)
        .join('|');
    }
    function agentsSoon(item) {
      if (!agentsOn()) return;
      agentsTouched.add(item && item.toolCallId ? item.toolCallId : '*');
      if (agentsSoonTimer) return;
      agentsSoonTimer = setTimeout(() => {
        agentsSoonTimer = null;
        const touched = new Set(agentsTouched);
        agentsTouched.clear();
        const sig = agentsRunningSig();
        const moved = sig !== agentsRunSig;
        agentsRunSig = sig;
        renderAgentsChrome();
        if (moved) renderStatusLine();
        if (!agentSheet.open) return;
        if (moved || touched.has('*')) return renderAgentSheetSoon();
        if (agentSheet.view !== 'trace') return;
        const v = agentFind(agentSheet.key);
        if (v && (touched.has(v.toolUseId) || touched.has(v.key))) {
          renderAgentSheetSoon();
        }
      }, 150);
    }

    // ---- Drawing ---------------------------------------------------------
    function agentsChipText(n) {
      return n === 1 ? '1 agent' : n + ' agents';
    }
    function agentsPausedChipText(n) {
      return n + ' paused';
    }
    function renderAgentsChrome() {
      const on = agentsOn();
      const sid = ctx.watchedSessionId;
      const n = on && sid ? agentsRunningCount() : 0;
      const paused = on && sid ? agentsPausedCount() : 0;
      const showChip = n > 0 || paused > 0;
      const chip = $('agents-chip');
      if (chip) {
        if (chip.hidden !== !showChip) chip.hidden = !showChip;
        const chipState = n > 0 ? 'running' : paused > 0 ? 'paused' : '';
        if (chipState) chip.dataset.state = chipState;
        else delete chip.dataset.state;
        h1Text(
          $('agents-chip-text'),
          n > 0
            ? agentsChipText(n)
            : paused > 0
              ? agentsPausedChipText(paused)
              : '',
        );
        chip.setAttribute(
          'aria-label',
          n > 0
            ? agentsChipText(n) + ' running: open the agents'
            : paused > 0
              ? (paused === 1 ? '1 agent paused' : paused + ' agents paused') +
                ': open the agents'
              : 'open the agents',
        );
      }
      const row = $('more-agents');
      if (row) {
        if (row.hidden !== !on) row.hidden = !on;
        row.disabled = !sid;
        const total = (agentsState.rows || []).length;
        h1Text(
          $('more-agents-val'),
          n > 0
            ? n + ' running'
            : paused > 0
              ? paused + ' paused'
              : total
                ? String(total)
                : '',
        );
      }
      if (
        typeof paintRowMarks === 'function' &&
        typeof ctx.pastConvos !== 'undefined' &&
        Array.isArray(ctx.pastConvos) &&
        $('past-list')
      ) {
        paintRowMarks();
      }
      if (typeof renderGlobalSubagentsChrome === 'function') {
        renderGlobalSubagentsChrome();
      }
    }
    function renderAgents() {
      renderAgentsChrome();
      if (agentSheet.open) renderAgentSheetSoon();
    }
    function renderAgentSheetSoon() {
      if (agentSheet.renderTimer) return;
      agentSheet.renderTimer = setTimeout(() => {
        agentSheet.renderTimer = null;
        if (agentSheet.holding) {
          agentSheet.pending = true;
          return;
        }
        renderAgentSheet();
      }, 60);
    }
    function agentEl(tag, cls, text) {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      if (text != null) e.textContent = text;
      return e;
    }
    function agentDuration(v) {
      return h1Clock(Math.floor(v.ms / 1000));
    }
    // A running clock carries its own base, so the 1s tick rewrites the
    // text without reading or rebuilding anything.
    function agentClock(v) {
      const c = agentEl('span', 'ag-clock', agentDuration(v));
      if (v.running) {
        c.dataset.base = String(v.ms);
        c.dataset.at = String(v.clockAt);
      }
      return c;
    }
    function agentsTick() {
      const now = Date.now();
      for (const c of document.querySelectorAll(
        '#agents-sheet .ag-clock[data-base]',
      )) {
        const ms = Number(c.dataset.base) + (now - Number(c.dataset.at));
        h1Text(c, h1Clock(Math.floor(Math.max(0, ms) / 1000)));
      }
    }
    function agentStateWord(v) {
      if (v.state === 'running') return 'running';
      if (v.state === 'paused') return 'paused';
      if (v.state === 'failed') return 'failed';
      if (v.state === 'cancelled') return 'stopped';
      if (v.state === 'completed') return 'done';
      return v.state || '';
    }
    // What the row says under its name: what it used, if the daemon said,
    // and whose child it is. Absent is not zero: a daemon that predates #208,
    // or a sidecar that never recorded stats, leaves the row saying nothing
    // rather than 0 tok.
    function agentLiveNowText(v) {
      if (!v || !v.row) return '';
      if (v.running) {
        const phase = strOr(v.row.activityPhase, '');
        const tool = v.row.activeTool;
        if (phase === 'waiting_approval') {
          return tool && tool.name
            ? 'waiting for approval: ' +
                tool.name +
                (tool.description ? ' (' + tool.description + ')' : '')
            : 'waiting for approval';
        }
        if (phase === 'tool' && tool && tool.name) {
          return (
            'running ' +
            tool.name +
            (tool.description ? ': ' + tool.description : '')
          );
        }
        if (phase === 'responding') return 'responding...';
        if (phase === 'thinking') return 'thinking...';
      }
      return '';
    }
    function agentLatestPreview(v) {
      if (!v || !v.row) return '';
      const text = strOr(v.row.latestText, '').replace(/\s+/g, ' ').trim();
      if (text) {
        return text.length > 100 ? text.slice(0, 97) + '...' : text;
      }
      const thought = strOr(v.row.latestThought, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (thought) {
        const short =
          thought.length > 90 ? thought.slice(0, 87) + '...' : thought;
        return 'thinking: ' + short;
      }
      return '';
    }
    function agentFacts(v) {
      const bits = [];
      const liveNow = agentLiveNowText(v);
      if (liveNow) bits.push(liveNow);
      const st = v.row && v.row.stats;
      if (st && typeof st.totalTokens === 'number') {
        bits.push(fmtK(st.totalTokens) + ' tok');
      }
      if (st && typeof st.toolUses === 'number') {
        bits.push(st.toolUses + (st.toolUses === 1 ? ' tool' : ' tools'));
      }
      if (v.row && v.row.parentName) bits.push('from ' + v.row.parentName);
      if (v.row && v.row.isBackgrounded) bits.push('background');
      return bits.join(' · ');
    }
    function agentStopNote(ref) {
      const s = agentsState.stops.get(ref);
      return s ? s.note : '';
    }
    function agentStopBusy(ref) {
      const s = agentsState.stops.get(ref);
      return !!(s && s.busy);
    }
    function agentMsgNote(ref) {
      const m = agentsState.msgs.get(ref);
      return m ? m.note : '';
    }
    function agentMsgBusy(ref) {
      const m = agentsState.msgs.get(ref);
      return !!(m && m.busy);
    }
    function agentCtrlNote(ref) {
      const c = agentsState.ctrls.get(ref);
      return c ? c.note : '';
    }
    function agentCtrlBusy(ref) {
      const c = agentsState.ctrls.get(ref);
      return !!(c && c.busy);
    }
    function agentAnyBusy(ref) {
      return !!(
        ref &&
        (agentStopBusy(ref) || agentMsgBusy(ref) || agentCtrlBusy(ref))
      );
    }
    function agentLine1(v) {
      const l1 = agentEl('span', 'ag-l1');
      const dot = agentEl('span', 'ag-dot');
      dot.dataset.state = v.state;
      l1.appendChild(dot);
      l1.appendChild(agentEl('span', 'ag-name', v.name));
      l1.appendChild(agentEl('span', 'ag-st', agentStateWord(v)));
      l1.appendChild(agentClock(v));
      return l1;
    }
    // #208 / #308. Absent on a daemon that predates the field: no empty span.
    // Rendered on its own line below .ag-l1 so inline actions never squeeze
    // it to 0px on narrow screens.
    function agentModelEl(v) {
      const model = v && v.row && strOr(v.row.model, '');
      return model ? agentEl('span', 'ag-model', model) : null;
    }
    function agentListBody(body) {
      if (agentsState.rows === null && !agentsState.err) {
        body.appendChild(agentEl('div', 'ag-empty', 'Reading the agents...'));
        return;
      }
      if (agentsState.err) {
        body.appendChild(
          agentEl(
            'div',
            'ag-empty ag-warn',
            'Could not read the agents: ' + agentsState.err,
          ),
        );
      }
      const views = agentViews();
      if (!views.length) {
        if (!agentsState.err) {
          body.appendChild(
            agentEl('div', 'ag-empty', 'No agents in this conversation yet.'),
          );
        }
        return;
      }
      const groups = [
        ['running', 'Running'],
        ['paused', 'Paused'],
        ['done', 'Finished'],
      ];
      for (const [g, label] of groups) {
        const list = views.filter((v) =>
          g === 'done'
            ? v.state !== 'running' && v.state !== 'paused'
            : v.state === g,
        );
        if (!list.length) continue;
        body.appendChild(
          agentEl('div', 'ag-grp', label + ' (' + list.length + ')'),
        );
        for (const v of list) {
          const row = agentEl('div', 'ag-row');
          row.dataset.key = v.key;
          row.dataset.state = v.state;
          const open = agentEl('button', 'ag-open');
          open.type = 'button';
          open.dataset.key = v.key;
          open.setAttribute(
            'aria-label',
            v.name + ', ' + agentStateWord(v) + ': open its trace',
          );
          open.appendChild(agentLine1(v));
          const modelEl = agentModelEl(v);
          if (modelEl) open.appendChild(modelEl);
          open.appendChild(agentEl('span', 'ag-l2', v.desc));
          const preview = agentLatestPreview(v);
          if (preview) {
            open.appendChild(agentEl('span', 'ag-l3 ag-live-say', preview));
          }
          const note = agentStopNote(v.ref) || agentMsgNote(v.ref);
          open.appendChild(
            agentEl('span', 'ag-l3', note ? note : agentFacts(v)),
          );
          const ctrlNote =
            agentCtrlNote(v.ref) ||
            (v.state === 'paused' && v.row
              ? strOr(v.row.resumeBlockedReason, '')
              : '');
          if (ctrlNote) {
            open.appendChild(agentEl('span', 'ag-note', ctrlNote));
          }
          row.appendChild(open);
          const ctrlsOn = subagentControlsOn();
          if (v.running && v.ref && agentsWritable()) {
            const actions = agentEl('div', 'ag-actions');
            const canPause = !!(
              ctrlsOn &&
              v.row &&
              v.row.isBackgrounded &&
              v.row.canPause !== false &&
              !v.row.pauseBlockedReason
            );
            if (canPause) {
              const pause = agentEl('button', 'ag-pause', 'Pause');
              pause.type = 'button';
              pause.dataset.ref = v.ref;
              pause.disabled = agentAnyBusy(v.ref);
              pause.setAttribute('aria-label', 'Pause ' + v.name);
              actions.appendChild(pause);
            }
            const stop = agentEl('button', 'ag-stop', 'Stop');
            stop.type = 'button';
            stop.dataset.ref = v.ref;
            stop.dataset.name = v.name;
            stop.disabled = agentAnyBusy(v.ref);
            stop.setAttribute('aria-label', 'Stop ' + v.name);
            actions.appendChild(stop);
            row.appendChild(actions);
          } else if (
            v.state === 'paused' &&
            v.ref &&
            agentsWritable() &&
            ctrlsOn
          ) {
            const actions = agentEl('div', 'ag-actions');
            const resume = agentEl('button', 'ag-resume', 'Resume');
            resume.type = 'button';
            resume.dataset.ref = v.ref;
            resume.disabled = !!(
              (v.row && strOr(v.row.resumeBlockedReason, '')) ||
              agentAnyBusy(v.ref)
            );
            resume.setAttribute('aria-label', 'Resume ' + v.name);
            actions.appendChild(resume);
            const abandon = agentEl('button', 'ag-abandon', 'Abandon');
            abandon.type = 'button';
            abandon.dataset.ref = v.ref;
            abandon.disabled = agentAnyBusy(v.ref);
            abandon.setAttribute('aria-label', 'Abandon ' + v.name);
            actions.appendChild(abandon);
            row.appendChild(actions);
          }
          body.appendChild(row);
        }
      }
    }

    // The steps of one agent, oldest first. The stream's record interleaves
    // the child's words with its tool calls by where each call started in
    // the words (the model's textAt); a record from before that was kept
    // puts the words after the calls, which is all it can say.
    function agentSteps(v) {
      const steps = [];
      const sub = v.item && v.item.sub;
      const subSteps = [];
      if (sub) {
        const text = sub.text || '';
        const spans = Array.isArray(sub.textSpans) ? sub.textSpans : [];
        const thoughts = Array.isArray(sub.thoughts) ? sub.thoughts : [];
        const tools = Array.isArray(sub.tools) ? sub.tools : [];
        const spanTime = (from, to) => {
          for (const sp of spans) {
            if (
              sp &&
              typeof sp.to === 'number' &&
              typeof sp.from === 'number' &&
              sp.to > from &&
              sp.from < to &&
              typeof sp.time === 'number' &&
              Number.isFinite(sp.time)
            ) {
              return sp.time;
            }
          }
          return null;
        };
        let at = 0;
        let thIdx = 0;
        let tlIdx = 0;
        const words = (from, to) => {
          const t = text.slice(from, to);
          if (t.trim()) {
            subSteps.push({
              kind: 'msg',
              text: t.trim(),
              time: spanTime(from, to),
              streaming: false,
            });
          }
        };
        while (thIdx < thoughts.length || tlIdx < tools.length) {
          const th = thIdx < thoughts.length ? thoughts[thIdx] : null;
          const tl = tlIdx < tools.length ? tools[tlIdx] : null;
          const thPos =
            th && typeof th.textAt === 'number'
              ? Math.min(Math.max(0, th.textAt), text.length)
              : Infinity;
          const tlPos =
            tl && typeof tl.textAt === 'number'
              ? Math.min(Math.max(0, tl.textAt), text.length)
              : Infinity;
          const nextCut = Math.min(thPos, tlPos, text.length);
          if (nextCut > at) {
            words(at, nextCut);
            at = nextCut;
          }
          const takeThought =
            th &&
            thPos <= at &&
            (!tl ||
              thPos < tlPos ||
              (typeof th.toolIdx === 'number' ? th.toolIdx : 0) <= tlIdx);
          if (takeThought) {
            const thText = strOr(th.text, '').trim();
            if (thText) {
              subSteps.push({
                kind: 'thought',
                text: thText,
                time:
                  typeof th.time === 'number' && Number.isFinite(th.time)
                    ? th.time
                    : null,
                streaming: !!(th.streaming && v.running),
              });
            }
            thIdx += 1;
          } else if (tl && tlPos <= at) {
            subSteps.push({
              kind: 'tool',
              label: tl.label || 'tool',
              status: tl.status || '',
              time:
                typeof tl.time === 'number' && Number.isFinite(tl.time)
                  ? tl.time
                  : null,
            });
            tlIdx += 1;
          } else {
            break;
          }
        }
        words(at, text.length);
      }
      const msgs = v.row && Array.isArray(v.row.messages) ? v.row.messages : [];
      if (msgs.length) {
        const resultsByCallId = new Map();
        const seenToolIds = new Set();
        let hasAgentTurnInMsgs = false;
        for (const m of msgs) {
          if (m && m.role === 'tool_result' && m.callId) {
            resultsByCallId.set(
              m.callId,
              m.success === false ? 'failed' : 'completed',
            );
          }
        }
        const taskPrompt = v.row ? strOr(v.row.prompt, '').trim() : '';
        let skippedInitialPrompt = false;
        for (const m of msgs) {
          if (!m || typeof m !== 'object') continue;
          const msgTime =
            typeof m.timestamp === 'number' &&
            Number.isFinite(m.timestamp) &&
            m.timestamp > 0
              ? m.timestamp
              : null;
          if (m.role === 'user') {
            const txt = strOr(m.content, '').trim();
            if (!txt) continue;
            if (!skippedInitialPrompt && taskPrompt && txt === taskPrompt) {
              skippedInitialPrompt = true;
              continue;
            }
            skippedInitialPrompt = true;
            steps.push({ kind: 'user', text: txt, time: msgTime });
          } else if (m.role === 'assistant') {
            const txt = strOr(m.content, '').trim();
            if (!txt) continue;
            hasAgentTurnInMsgs = true;
            if (m.thought) {
              steps.push({
                kind: 'thought',
                text: txt,
                time: msgTime,
                streaming: !!m.streaming,
              });
            } else {
              steps.push({
                kind: 'msg',
                text: txt,
                time: msgTime,
                streaming: !!m.streaming,
              });
            }
          } else if (m.role === 'tool_call') {
            hasAgentTurnInMsgs = true;
            if (m.callId) seenToolIds.add(m.callId);
            const name = strOr(m.toolName, 'tool');
            const desc = strOr(m.description, '');
            const label = desc ? name + ': ' + desc : name;
            const status = m.callId
              ? resultsByCallId.get(m.callId) || (v.running ? 'running' : '')
              : '';
            steps.push({ kind: 'tool', label, status, time: msgTime });
          }
        }
        if (steps.length) {
          if (!hasAgentTurnInMsgs && subSteps.length) {
            return { steps: subSteps.concat(steps), from: 'transcript' };
          }
          if (sub && Array.isArray(sub.tools)) {
            for (const t of sub.tools) {
              if (!t || (t.id && seenToolIds.has(t.id))) continue;
              steps.push({
                kind: 'tool',
                label: t.label || 'tool',
                status: t.status || '',
                time:
                  typeof t.time === 'number' && Number.isFinite(t.time)
                    ? t.time
                    : null,
              });
            }
          }
          return { steps, from: 'transcript' };
        }
      }
      if (subSteps.length) return { steps: subSteps, from: 'stream' };
      const acts =
        v.row && Array.isArray(v.row.recentActivities)
          ? v.row.recentActivities
          : [];
      for (const a of acts) {
        if (!a || typeof a !== 'object') continue;
        steps.push({
          kind: 'act',
          label: strOr(a.name, 'tool'),
          desc: strOr(a.description, ''),
          at: typeof a.at === 'number' ? a.at : null,
        });
      }
      return { steps, from: steps.length ? 'daemon' : '' };
    }
    function agentFmtStamp(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
      if (
        typeof TranscriptView !== 'undefined' &&
        TranscriptView &&
        typeof TranscriptView.formatStamp === 'function'
      ) {
        return TranscriptView.formatStamp(ms, ctx.stampZone || undefined);
      }
      return '';
    }
    function agentStepHead(whoText, ms, streaming) {
      const head = agentEl('div', 'ag-step-head');
      const who = agentEl('span', 'ag-step-who', whoText);
      if (streaming) who.dataset.streaming = 'true';
      head.appendChild(who);
      const stamp = agentFmtStamp(ms);
      if (stamp) head.appendChild(agentEl('span', 'ag-step-time', stamp));
      return head;
    }
    function appendAgentLiveIndicator(body, v, steps) {
      if (!v || !v.running) return;
      const row = v.row;
      const sub = v.item && v.item.sub;
      let phase = strOr(row && row.activityPhase, '');
      if (!phase) {
        if (sub && sub.thinking) phase = 'thinking';
        else {
          const last = steps.length ? steps[steps.length - 1] : null;
          if (last && last.kind === 'thought' && last.streaming)
            phase = 'thinking';
          else if (last && last.kind === 'msg' && last.streaming)
            phase = 'responding';
          else if (
            last &&
            last.kind === 'tool' &&
            (last.status === 'running' || last.status === 'in_progress')
          )
            phase = 'tool';
          else phase = 'thinking';
        }
      }
      let label = 'Thinking...';
      const tool = row && row.activeTool;
      if (phase === 'waiting_approval') {
        label =
          tool && tool.name
            ? 'Waiting for approval: ' +
              tool.name +
              (tool.description ? ' (' + tool.description + ')' : '')
            : 'Waiting for approval';
      } else if (phase === 'tool') {
        if (tool && tool.name) {
          label =
            'Running ' +
            tool.name +
            (tool.description ? ': ' + tool.description : '') +
            '...';
        } else {
          const last = steps.length ? steps[steps.length - 1] : null;
          label =
            last && last.kind === 'tool' && last.label
              ? 'Running ' + last.label + '...'
              : 'Running tool...';
        }
      } else if (phase === 'responding') {
        label = 'Responding...';
      }
      const ind = agentEl('div', 'ag-live-ind');
      ind.dataset.phase = phase;
      ind.appendChild(agentEl('span', 'ag-live-dot'));
      ind.appendChild(agentEl('span', 'ag-live-label', label));
      ind.appendChild(agentClock(v));
      body.appendChild(ind);
    }
    // How long ago, on the daemon's own clock: its `now` against its own
    // `at`, so a phone whose clock is off by minutes still reads it right.
    function agentAgo(at) {
      if (at == null || !agentsState.now) return '';
      const secs = Math.max(
        0,
        Math.floor(
          (agentsState.now + (Date.now() - agentsState.readAt) - at) / 1000,
        ),
      );
      return h1Clock(secs) + ' ago';
    }
    function agentClipped(text, key, clip) {
      const wrap = agentEl('div', 'ag-clip');
      const whole = agentSheet.expanded.has(key);
      if (text.length <= clip || whole) {
        wrap.appendChild(agentEl('span', 'tx', text));
        return wrap;
      }
      // The end of a message is the part still being written, so the
      // clipped view keeps the end and offers the rest above it.
      const more = agentEl(
        'button',
        'ag-more',
        'show all ' + text.length + ' characters',
      );
      more.type = 'button';
      more.dataset.expand = key;
      wrap.appendChild(more);
      wrap.appendChild(agentEl('span', 'tx', '…' + text.slice(-clip)));
      return wrap;
    }
    function agentTraceBody(body, v) {
      const sum = agentEl('div', 'ag-sum');
      sum.appendChild(agentLine1(v));
      const modelEl = agentModelEl(v);
      if (modelEl) sum.appendChild(modelEl);
      if (v.desc) sum.appendChild(agentEl('div', null, v.desc));
      const facts = agentFacts(v);
      if (facts) sum.appendChild(agentEl('div', 'ag-l3', facts));
      const usage = agentSheet.usage.get(v.ref);
      if (usage && !(v.row && v.row.stats)) {
        sum.appendChild(agentEl('div', 'ag-l3', usage));
      }
      const liveNow = agentLiveNowText(v);
      if (liveNow) {
        sum.appendChild(
          agentEl('div', 'ag-l3 ag-live-now', 'Currently: ' + liveNow),
        );
      }
      const err = v.row && strOr(v.row.error, '');
      if (err) sum.appendChild(agentEl('div', 'ag-warn', 'error: ' + err));
      const blocked = v.row && strOr(v.row.resumeBlockedReason, '');
      if (blocked) {
        sum.appendChild(agentEl('div', 'ag-warn', 'cannot resume: ' + blocked));
      }
      const task = v.row && strOr(v.row.prompt, '');
      if (task) {
        const t = agentEl('div', 'ag-task');
        t.appendChild(agentEl('div', 'ag-k', 'Task'));
        if (task.length > AGENT_TASK_CLIP && !agentSheet.expanded.has('task')) {
          t.appendChild(
            agentEl('span', null, task.slice(0, AGENT_TASK_CLIP) + '… '),
          );
          const more = agentEl('button', 'ag-more', 'show the whole task');
          more.type = 'button';
          more.dataset.expand = 'task';
          t.appendChild(more);
        } else {
          t.appendChild(agentEl('span', null, task));
        }
        sum.appendChild(t);
      }
      body.appendChild(sum);
      // Lineage: who spawned this agent and what it spawned, from the
      // daemon's trace. A child is a row of its own, opening its trace.
      const lin = agentSheet.lineage;
      const node =
        lin &&
        lin.nodes.find(
          (n) =>
            (v.id && n.agentId === v.id) ||
            (v.toolUseId && n.toolUseId === v.toolUseId),
        );
      if (node) {
        const parent =
          node.parentAgentId &&
          lin.nodes.find((n) => n.agentId === node.parentAgentId);
        if (node.parentAgentId) {
          body.appendChild(
            agentEl(
              'div',
              'ag-sum ag-l3',
              'spawned by ' +
                (parent
                  ? strOr(parent.agentType, 'an agent')
                  : 'an agent no longer listed'),
            ),
          );
        }
        if (node.lineageState && node.lineageState !== 'complete') {
          body.appendChild(
            agentEl('div', 'ag-sum ag-warn', 'lineage ' + node.lineageState),
          );
        }
        const kids = lin.nodes.filter((n) => n.parentAgentId === node.agentId);
        if (kids.length) {
          body.appendChild(
            agentEl('div', 'ag-grp', 'Spawned (' + kids.length + ')'),
          );
          for (const k of kids) {
            const row = agentEl('div', 'ag-row');
            const open = agentEl('button', 'ag-open');
            open.type = 'button';
            open.dataset.key = k.toolUseId || k.agentId;
            const l1 = agentEl('span', 'ag-l1');
            const dot = agentEl('span', 'ag-dot');
            dot.dataset.state = strOr(k.status, '');
            l1.appendChild(dot);
            l1.appendChild(
              agentEl('span', 'ag-name', strOr(k.agentType, 'agent')),
            );
            l1.appendChild(agentEl('span', 'ag-st', strOr(k.status, '')));
            open.appendChild(l1);
            const kidRow = (agentsState.rows || []).find(
              (r) =>
                r &&
                ((k.agentId && r.id === k.agentId) ||
                  (k.toolUseId && r.toolUseId === k.toolUseId)),
            );
            const kidModel =
              strOr(k.model, '') || (kidRow && strOr(kidRow.model, '')) || '';
            if (kidModel) {
              open.appendChild(agentEl('span', 'ag-model', kidModel));
            }
            open.appendChild(
              agentEl('span', 'ag-l2', strOr(k.description, '')),
            );
            row.appendChild(open);
            body.appendChild(row);
          }
        }
      } else if (agentSheet.lineageErr) {
        body.appendChild(
          agentEl('div', 'ag-sum ag-l3', 'lineage: ' + agentSheet.lineageErr),
        );
      }
      const { steps, from } = agentSteps(v);
      body.appendChild(
        agentEl('div', 'ag-grp', 'Steps (' + steps.length + ')'),
      );
      if (!steps.length) {
        body.appendChild(
          agentEl(
            'div',
            'ag-empty',
            v.running
              ? 'No steps yet.'
              : 'This page holds no steps for this agent, and the daemon reports them only while an agent runs.',
          ),
        );
        appendAgentLiveIndicator(body, v, steps);
        return;
      }
      if (from === 'daemon') {
        body.appendChild(
          agentEl(
            'div',
            'ag-sum ag-l3',
            'its last ' +
              steps.length +
              ' tool calls, as the daemon reports them',
          ),
        );
      }
      const ol = agentEl('ol', 'ag-steps');
      steps.forEach((st, i) => {
        const li = agentEl('li', 'ag-step ' + st.kind);
        li.dataset.kind = st.kind;
        if (st.kind === 'msg') {
          const liveMsg = !!(st.streaming && v.running);
          if (liveMsg || st.time) {
            li.appendChild(
              agentStepHead(
                liveMsg ? 'Responding...' : 'Assistant',
                st.time,
                liveMsg,
              ),
            );
          }
          li.appendChild(agentClipped(st.text, 'msg-' + i, AGENT_MSG_CLIP));
        } else if (st.kind === 'thought') {
          const liveThought = !!(st.streaming && v.running);
          li.appendChild(
            agentStepHead(
              liveThought ? 'Thinking...' : 'Thought',
              st.time,
              liveThought,
            ),
          );
          li.appendChild(agentClipped(st.text, 'thought-' + i, AGENT_MSG_CLIP));
        } else if (st.kind === 'user') {
          li.appendChild(agentStepHead('You', st.time, false));
          li.appendChild(agentClipped(st.text, 'user-' + i, AGENT_MSG_CLIP));
        } else if (st.kind === 'tool') {
          const rowEl = agentEl('div', 'ag-step-row');
          rowEl.appendChild(agentEl('span', null, '\u{1F527} ' + st.label));
          if (st.status) rowEl.appendChild(agentEl('span', 'st', st.status));
          const stamp = agentFmtStamp(st.time);
          if (stamp) rowEl.appendChild(agentEl('span', 'ag-step-time', stamp));
          li.appendChild(rowEl);
        } else {
          const rowEl = agentEl('div', 'ag-step-row');
          rowEl.appendChild(
            agentEl(
              'span',
              null,
              '\u{1F527} ' + st.label + (st.desc ? ': ' + st.desc : ''),
            ),
          );
          const stamp = agentFmtStamp(st.at) || agentAgo(st.at);
          if (stamp) rowEl.appendChild(agentEl('span', 'ag-step-time', stamp));
          li.appendChild(rowEl);
        }
        ol.appendChild(li);
      });
      body.appendChild(ol);
      appendAgentLiveIndicator(body, v, steps);
    }
    function renderAgentSheet() {
      if (!agentSheet.open) return;
      const body = $('agents-body');
      const trace = agentSheet.view === 'trace';
      const v = trace ? agentFind(agentSheet.key) : null;
      // Follow the newest step while the reader is at the end; leave them be
      // once they have scrolled up to read something.
      const atEnd = body.scrollHeight - body.scrollTop - body.clientHeight < 48;
      const fresh = trace && agentSheet.followed !== agentSheet.key;
      const keepTop = body.scrollTop;
      // A keyboard reader's place: the control with focus is rebuilt, so
      // the one that stands for the same thing takes the focus back.
      const had = body.contains(document.activeElement)
        ? document.activeElement
        : null;
      const hadSel = had
        ? had.dataset.ref
          ? (had.classList.contains('ag-pause')
              ? '.ag-pause'
              : had.classList.contains('ag-resume')
                ? '.ag-resume'
                : had.classList.contains('ag-abandon')
                  ? '.ag-abandon'
                  : '.ag-stop') +
            '[data-ref="' +
            CSS.escape(had.dataset.ref) +
            '"]'
          : had.dataset.key
            ? '.ag-open[data-key="' + CSS.escape(had.dataset.key) + '"]'
            : had.dataset.expand
              ? '[data-expand="' + CSS.escape(had.dataset.expand) + '"]'
              : ''
        : '';
      agentSheet.pending = false;
      body.textContent = '';
      const backBtn = $('agents-back');
      const backLbl = $('agents-back-label');
      const backToList = !!(trace && agentSheet.fromList);
      backBtn.hidden = false;
      if (backLbl) h1Text(backLbl, backToList ? 'Agents' : 'Back');
      backBtn.setAttribute(
        'aria-label',
        backToList ? 'Back to all agents' : 'Back to conversation',
      );
      h1Text($('agents-title'), trace ? (v ? v.name : 'Agent') : 'Agents');
      if (!trace) {
        agentListBody(body);
      } else if (!v) {
        body.appendChild(
          agentEl('div', 'ag-empty', 'This agent is no longer listed.'),
        );
      } else {
        agentTraceBody(body, v);
      }
      const foot = $('agents-foot');
      const msgRow = $('agent-msg-row');
      const msgInput = $('agent-msg');
      const msgSend = $('agent-send');
      const footBar = $('agent-foot-bar');
      const ctrlsOn = subagentControlsOn();
      const writable = !!(v && v.ref && agentsWritable());
      const stoppable = !!(writable && v.running);
      const pausable = !!(
        writable &&
        ctrlsOn &&
        v.running &&
        v.row &&
        v.row.isBackgrounded &&
        v.row.canPause !== false &&
        !v.row.pauseBlockedReason
      );
      const pausedManaged = !!(writable && ctrlsOn && v.state === 'paused');
      const resumeBlocked = !!(
        v &&
        v.row &&
        strOr(v.row.resumeBlockedReason, '')
      );
      const messageable = !!(
        writable &&
        !(v.row && !v.running && resumeBlocked) &&
        (v.running ||
          v.state === 'paused' ||
          (v.state === 'completed' && v.row && v.row.isBackgrounded))
      );
      const pauseBlockedText =
        v &&
        v.running &&
        v.row &&
        v.row.isBackgrounded &&
        v.row.canPause === false
          ? strOr(v.row.pauseBlockedReason, '')
          : '';
      const blockedNote =
        v && v.state === 'paused' && v.row
          ? strOr(v.row.resumeBlockedReason, '')
          : pauseBlockedText;
      const actionNote = v
        ? agentCtrlNote(v.ref) || agentStopNote(v.ref) || agentMsgNote(v.ref)
        : '';
      const note = actionNote || blockedNote;
      const hasFootButtons = stoppable || pausable || pausedManaged;
      foot.hidden = !(trace && v && (hasFootButtons || messageable || note));
      if (msgRow) msgRow.hidden = !(trace && v && messageable);
      if (msgInput) {
        const ref = v && v.ref ? v.ref : null;
        if (agentSheet.msgRef !== ref) {
          agentSheet.msgRef = ref;
          msgInput.value = (ref && agentsState.drafts.get(ref)) || '';
        }
        const busy = !!(ref && agentAnyBusy(ref));
        msgInput.disabled = busy;
        const ph =
          v && v.state === 'paused'
            ? ctrlsOn
              ? 'Optional message to resume with...'
              : 'Message to resume ' + (v.name || 'this agent')
            : v && v.state === 'completed'
              ? 'Message to continue ' + (v.name || 'this agent')
              : 'Message ' + ((v && v.name) || 'this agent');
        msgInput.placeholder = ph;
        msgInput.setAttribute('aria-label', ph);
        if (msgSend) {
          msgSend.hidden = pausedManaged;
          msgSend.disabled = busy;
        }
      }
      if (footBar) {
        footBar.hidden = !(trace && v && (hasFootButtons || note));
      }
      const busyNow = !!(v && agentAnyBusy(v.ref));
      $('agent-pause').hidden = !pausable;
      $('agent-pause').disabled = busyNow;
      $('agent-resume').hidden = !pausedManaged;
      $('agent-resume').disabled = !!(
        pausedManaged &&
        (resumeBlocked || busyNow)
      );
      $('agent-abandon').hidden = !pausedManaged;
      $('agent-abandon').disabled = busyNow;
      $('agent-stop').hidden = !stoppable;
      $('agent-stop').disabled = busyNow;
      h1Text($('agent-stop-note'), note);
      if (trace && (fresh || (atEnd && v && v.running))) {
        body.scrollTop = body.scrollHeight;
        agentSheet.followed = agentSheet.key;
      } else {
        body.scrollTop = keepTop;
      }
      if (hadSel) {
        const again = body.querySelector(hadSel);
        if (again) again.focus({ preventScroll: true });
      }
    }

    // ---- Opening, closing, stopping --------------------------------------
    function openAgentsSheet(view, key) {
      if (!agentsOn() || !ctx.watchedSessionId) return;
      syncAgentsForSession();
      const sheet = $('agents-sheet');
      if (!agentSheet.open) {
        agentSheet.opener = document.activeElement;
        agentSheet.open = true;
        sheet.hidden = false;
        agentSheet.clock = setInterval(agentsTick, 1000);
        try {
          history.pushState(
            Object.assign({}, history.state || {}, { qwenAgentsSheet: true }),
            '',
          );
          agentSheet.pushedHistory = true;
        } catch {
          agentSheet.pushedHistory = false;
        }
      }
      closeH1Menu(false);
      agentSheet.fromList = view === 'list';
      agentSheet.view = view;
      agentSheet.key = key || null;
      agentSheet.expanded.clear();
      agentSheet.followed = null;
      renderAgentSheet();
      void agentsRead();
      if (view === 'trace') void agentTraceOpened(agentSheet.key);
      $('agents-close').focus({ preventScroll: true });
    }
    function closeAgentsSheet(refocus) {
      if (!agentSheet.open) return;
      agentSheet.open = false;
      agentSheet.fromList = false;
      if (agentSheet.pushedHistory) {
        agentSheet.pushedHistory = false;
        try {
          if (history.state && history.state.qwenAgentsSheet) {
            const nextState = Object.assign({}, history.state);
            delete nextState.qwenAgentsSheet;
            history.replaceState(nextState, '');
          }
        } catch {
          // Ignore history state errors in restricted embeds.
        }
      }
      $('agents-sheet').hidden = true;
      $('agents-body').textContent = '';
      if (agentSheet.clock) clearInterval(agentSheet.clock);
      agentSheet.clock = null;
      const back = agentSheet.opener;
      agentSheet.opener = null;
      if (refocus && back && back.isConnected)
        back.focus({ preventScroll: true });
      // The poll falls back to its closed-sheet pace on its next turn.
    }
    window.addEventListener('popstate', () => {
      if (agentSheet.open) {
        agentSheet.pushedHistory = false;
        closeAgentsSheet(true);
      }
    });
    function openAgentTrace(key) {
      if (!key) return;
      openAgentsSheet('trace', key);
    }
    // What a trace reads as it opens: the lineage (who spawned it, what it
    // spawned), and for a finished agent whose sidecar carries no usage, the
    // one inspect read that does.
    async function agentTraceOpened(key) {
      const sid = ctx.watchedSessionId;
      const gen = agentsState.gen;
      const v0 = agentFind(key);
      if (
        v0 &&
        !v0.running &&
        v0.ref &&
        !(v0.row && v0.row.stats) &&
        !agentSheet.usage.has(v0.ref)
      ) {
        agentSheet.usage.set(v0.ref, 'reading what it used...');
        void (async () => {
          const r = await rcCall(
            '/session/' +
              encodeURIComponent(sid) +
              '/subagents/' +
              encodeURIComponent(v0.ref),
          );
          if (gen !== agentsState.gen) return;
          const b = (r && r.body) || {};
          agentSheet.usage.set(
            v0.ref,
            !r.ok
              ? 'usage: ' + r.code
              : typeof b.totalTokens === 'number'
                ? 'used ' +
                  fmtK(b.totalTokens) +
                  ' tok' +
                  (typeof b.inputTokens === 'number' &&
                  typeof b.outputTokens === 'number'
                    ? ' (' +
                      fmtK(b.inputTokens) +
                      ' in / ' +
                      fmtK(b.outputTokens) +
                      ' out)'
                    : '')
                : 'the daemon named no usage',
          );
          renderAgentSheetSoon();
        })();
      }
      await agentReadLineage(key);
    }
    // The lineage read, narrowed on the daemon to the tree this agent is in
    // when the roster can name that tree's root, and read whole otherwise
    // (an agent the roster does not list, or whose ancestor it dropped).
    async function agentReadLineage(key) {
      if (!agentLineageOn()) return;
      const sid = ctx.watchedSessionId;
      const gen = agentsState.gen;
      const v = agentFind(key);
      let root = '';
      if (v && v.row && v.row.id) {
        const byId = new Map((agentsState.rows || []).map((r) => [r.id, r]));
        let cur = v.row;
        for (
          let i = 0;
          i < 32 && cur.parentAgentId && byId.has(cur.parentAgentId);
          i++
        ) {
          cur = byId.get(cur.parentAgentId);
        }
        root = cur.parentAgentId ? '' : cur.id;
      }
      const path = '/session/' + encodeURIComponent(sid) + '/agent-trace';
      const has = (body) =>
        body &&
        Array.isArray(body.nodes) &&
        body.nodes.some(
          (n) =>
            n &&
            ((v && v.id && n.agentId === v.id) ||
              n.agentId === key ||
              (n.toolUseId && n.toolUseId === key)),
        );
      let r = await rcCall(
        root ? path + '?rootAgentId=' + encodeURIComponent(root) : path,
      );
      if (r.ok && root && !has(r.body)) r = await rcCall(path);
      if (gen !== agentsState.gen) return;
      agentSheet.lineageAt = Date.now();
      if (!r.ok) {
        agentSheet.lineageErr = r.code;
        renderAgentSheetSoon();
        return;
      }
      agentSheet.lineageErr = '';
      agentSheet.lineage = {
        key,
        nodes: (Array.isArray(r.body.nodes) ? r.body.nodes : []).filter(
          (n) => n && typeof n === 'object' && typeof n.agentId === 'string',
        ),
      };
      renderAgentSheetSoon();
    }
    function setAgentStop(ref, busy, note) {
      agentsState.stops.set(ref, { busy, note });
      // The inline block names the same child, so it says the same thing.
      const it = agentStreamItem(ref);
      if (it && it.sub) {
        it.sub.cancelBusy = busy;
        it.sub.cancelNote = note;
        transcriptModel.touch(it);
      }
      renderAgents();
    }
    async function stopAgent(ref, name) {
      const sid = ctx.watchedSessionId;
      if (!sid || !ref || agentStopBusy(ref)) return;
      const pick = await askChoice(
        'Stop ' + (name || 'this agent') + '?',
        'The rest of the turn keeps running.',
        [['stop', 'Stop this agent']],
      );
      if (pick !== 'stop' || sid !== ctx.watchedSessionId) return;
      setAgentStop(ref, true, 'stopping...');
      const r = await rcCall(
        '/session/' +
          encodeURIComponent(sid) +
          '/subagents/' +
          encodeURIComponent(ref) +
          '/cancel',
        { method: 'POST' },
      );
      if (sid !== ctx.watchedSessionId) return;
      // The daemon's verdict, not the status code: a 200 can carry
      // cancelled false, and that is not a stop.
      setAgentStop(
        ref,
        false,
        !r.ok
          ? 'stop failed: ' + rcDetail(r)
          : r.body && r.body.cancelled === true
            ? 'stopped'
            : 'the daemon did not stop it',
      );
      agentsSchedule(600);
    }

    function setAgentMsg(ref, busy, note) {
      agentsState.msgs.set(ref, { busy, note });
      renderAgents();
    }
    async function sendAgentMessage(ref) {
      const sid = ctx.watchedSessionId;
      const input = $('agent-msg');
      const text = input ? input.value.trim() : '';
      if (!sid || !ref || !text || agentMsgBusy(ref)) return;
      setAgentMsg(ref, true, 'sending...');
      const r = await rcCall(
        '/session/' +
          encodeURIComponent(sid) +
          '/subagents/' +
          encodeURIComponent(ref) +
          '/message',
        { method: 'POST', body: JSON.stringify({ message: text }) },
      );
      if (sid !== ctx.watchedSessionId) return;
      const delivered = !!(r.ok && r.body && r.body.delivered === true);
      if (delivered) {
        agentsState.drafts.delete(ref);
        if (input && agentSheet.msgRef === ref) input.value = '';
        const vNow = agentFind(ref);
        if (vNow && vNow.item && vNow.item.sub) {
          vNow.item.sub.done = false;
          vNow.item.sub.endedAt = null;
          vNow.item.sub.settledBySweep = false;
          vNow.item.sub.reopened = true;
          if (vNow.item.toolCallId) {
            agentsState.liveSubs.add(vNow.item.toolCallId);
          }
          transcriptModel.touch(vNow.item);
        }
        if (vNow && vNow.row) {
          if (!Array.isArray(vNow.row.messages)) vNow.row.messages = [];
          vNow.row.messages.push({
            role: 'user',
            content: text,
            timestamp: Date.now(),
          });
          if (r.body && r.body.status === 'running') {
            vNow.row.status = 'running';
            vNow.row.activityPhase = 'thinking';
          }
        }
      }
      const act = r.body && r.body.action;
      const failDetail =
        r.body &&
        (strOr(r.body.detail, '') ||
          strOr(r.body.error, '') ||
          (r.body.code && r.body.reason
            ? r.body.reason + ' (' + r.body.code + ')'
            : strOr(r.body.reason, '')
              ? 'the daemon did not deliver it (' + r.body.reason + ')'
              : strOr(r.body.code, '')));
      setAgentMsg(
        ref,
        false,
        !r.ok
          ? 'message failed: ' + rcDetail(r)
          : delivered
            ? act === 'resumed'
              ? 'resumed'
              : act === 'continued'
                ? 'continued'
                : 'sent'
            : failDetail || 'the daemon did not deliver it',
      );
      agentsSchedule(400);
    }

    function setAgentCtrl(ref, busy, note) {
      agentsState.ctrls.set(ref, { busy, note });
      if (agentSheet.open && !agentSheet.holding) renderAgentSheet();
      renderAgents();
    }
    async function pauseAgent(ref) {
      const sid = ctx.watchedSessionId;
      if (!sid || !ref || agentAnyBusy(ref)) return;
      setAgentCtrl(ref, true, 'pausing...');
      const r = await rcCall(
        '/session/' +
          encodeURIComponent(sid) +
          '/subagents/' +
          encodeURIComponent(ref) +
          '/pause',
        { method: 'POST', body: '{}' },
      );
      if (sid !== ctx.watchedSessionId) return;
      if (!r.ok) {
        setAgentCtrl(ref, false, 'pause failed: ' + rcDetail(r));
        agentsSchedule(200);
        return;
      }
      const outcome = r.body && r.body.outcome;
      if (outcome === 'paused') {
        agentsState.stops.delete(ref);
        agentsState.msgs.delete(ref);
        const vNow = agentFind(ref);
        if (vNow && vNow.item && vNow.item.sub && !vNow.item.sub.done) {
          vNow.item.sub.done = true;
          vNow.item.sub.failed = false;
          vNow.item.sub.endedAt = Date.now();
          vNow.item.sub.settledBySweep = true;
          vNow.item.sub.reopened = false;
          transcriptModel.touch(vNow.item);
          if (vNow.item.toolCallId) {
            agentsState.liveSubs.delete(vNow.item.toolCallId);
          }
        }
        agentsState.liveSubs.delete(ref);
        if (vNow && vNow.row) {
          vNow.row.status = 'paused';
          vNow.row.canPause = false;
          vNow.row.endTime = Date.now();
        }
        setAgentCtrl(ref, false, '');
        agentsSchedule(100);
        return;
      }
      const why =
        (r.body &&
          (strOr(r.body.reason, '') ||
            strOr(r.body.detail, '') ||
            strOr(r.body.code, ''))) ||
        (outcome === 'already_settled'
          ? 'agent already settled (' +
            ((r.body && strOr(r.body.status, '')) || 'done') +
            ')'
          : 'the daemon refused to pause it');
      setAgentCtrl(ref, false, why);
      agentsSchedule(200);
    }
    async function resumeAgent(ref, fromInput) {
      const sid = ctx.watchedSessionId;
      if (!sid || !ref || agentAnyBusy(ref)) return;
      const input = $('agent-msg');
      const text =
        fromInput && input && agentSheet.msgRef === ref
          ? input.value.trim()
          : '';
      const payload = text ? { message: text } : {};
      setAgentCtrl(ref, true, 'resuming...');
      const r = await rcCall(
        '/session/' +
          encodeURIComponent(sid) +
          '/subagents/' +
          encodeURIComponent(ref) +
          '/resume',
        { method: 'POST', body: JSON.stringify(payload) },
      );
      if (sid !== ctx.watchedSessionId) return;
      if (!r.ok) {
        setAgentCtrl(ref, false, 'resume failed: ' + rcDetail(r));
        agentsSchedule(200);
        return;
      }
      const outcome = r.body && r.body.outcome;
      if (outcome === 'resumed') {
        agentsState.drafts.delete(ref);
        agentsState.stops.delete(ref);
        agentsState.msgs.delete(ref);
        if (input && agentSheet.msgRef === ref) input.value = '';
        const vNow = agentFind(ref);
        if (vNow && vNow.item && vNow.item.sub) {
          vNow.item.sub.done = false;
          vNow.item.sub.failed = false;
          vNow.item.sub.endedAt = null;
          vNow.item.sub.settledBySweep = false;
          vNow.item.sub.reopened = true;
          if (vNow.item.toolCallId) {
            agentsState.liveSubs.add(vNow.item.toolCallId);
          }
          transcriptModel.touch(vNow.item);
        }
        if (vNow && vNow.row) {
          vNow.row.status = 'running';
          vNow.row.canPause = true;
          delete vNow.row.endTime;
          if (text) {
            if (!Array.isArray(vNow.row.messages)) vNow.row.messages = [];
            vNow.row.messages.push({
              role: 'user',
              content: text,
              timestamp: Date.now(),
            });
          }
        }
        setAgentCtrl(ref, false, '');
        agentsSchedule(100);
        return;
      }
      const why =
        (r.body &&
          (strOr(r.body.reason, '') ||
            strOr(r.body.detail, '') ||
            strOr(r.body.code, ''))) ||
        'the daemon refused to resume it';
      setAgentCtrl(ref, false, why);
      agentsSchedule(200);
    }
    async function abandonAgent(ref) {
      const sid = ctx.watchedSessionId;
      if (!sid || !ref || agentAnyBusy(ref)) return;
      setAgentCtrl(ref, true, 'abandoning...');
      const r = await rcCall(
        '/session/' +
          encodeURIComponent(sid) +
          '/subagents/' +
          encodeURIComponent(ref) +
          '/abandon',
        { method: 'POST', body: '{}' },
      );
      if (sid !== ctx.watchedSessionId) return;
      if (!r.ok) {
        setAgentCtrl(ref, false, 'abandon failed: ' + rcDetail(r));
        agentsSchedule(200);
        return;
      }
      const outcome = r.body && r.body.outcome;
      if (outcome === 'abandoned') {
        const vNow = agentFind(ref);
        if (vNow && vNow.item && vNow.item.sub && !vNow.item.sub.done) {
          vNow.item.sub.done = true;
          vNow.item.sub.failed = false;
          vNow.item.sub.endedAt = Date.now();
          vNow.item.sub.settledBySweep = false;
          vNow.item.sub.reopened = false;
          transcriptModel.touch(vNow.item);
          if (vNow.item.toolCallId) {
            agentsState.liveSubs.delete(vNow.item.toolCallId);
          }
        }
        agentsState.liveSubs.delete(ref);
        agentsState.ctrls.delete(ref);
        agentsState.stops.delete(ref);
        agentsState.msgs.delete(ref);
        agentsState.drafts.delete(ref);
        if (Array.isArray(agentsState.rows)) {
          agentsState.rows = agentsState.rows.filter(
            (row) => agentRef(row) !== ref && row.id !== ref,
          );
        }
        if (agentSheet.view === 'trace' && agentSheet.key === ref) {
          agentSheet.view = 'list';
          agentSheet.key = null;
        }
        renderAgentsChrome();
        if (agentSheet.open) renderAgentSheet();
        agentsSchedule(100);
        return;
      }
      const why =
        (r.body &&
          (strOr(r.body.reason, '') ||
            strOr(r.body.detail, '') ||
            strOr(r.body.code, ''))) ||
        'the daemon did not abandon it';
      setAgentCtrl(ref, false, why);
      agentsSchedule(200);
    }

    $('agents-sheet').addEventListener('pointerdown', () => {
      agentSheet.holding = true;
    });
    const agentsRelease = () => {
      if (!agentSheet.holding) return;
      agentSheet.holding = false;
      // After the click has been dispatched on the button that was pressed.
      if (agentSheet.pending) setTimeout(renderAgentSheetSoon, 0);
    };
    document.addEventListener('pointerup', agentsRelease, true);
    document.addEventListener('pointercancel', agentsRelease, true);
    $('agents-chip').addEventListener('click', () => openAgentsSheet('list'));
    $('more-agents').addEventListener('click', () => {
      // As Find does: More shuts, and the sheet is over the chat.
      setMoreOpen(false);
      openAgentsSheet('list');
    });
    $('agents-close').addEventListener('click', () => closeAgentsSheet(true));
    $('agents-back').addEventListener('click', () => {
      if (agentSheet.view === 'trace' && agentSheet.fromList) {
        agentSheet.view = 'list';
        agentSheet.key = null;
        renderAgentSheet();
        $('agents-close').focus({ preventScroll: true });
        return;
      }
      closeAgentsSheet(true);
    });
    $('agent-pause').addEventListener('click', () => {
      const v = agentFind(agentSheet.key);
      if (v && v.ref) void pauseAgent(v.ref);
    });
    $('agent-resume').addEventListener('click', () => {
      const v = agentFind(agentSheet.key);
      if (v && v.ref) void resumeAgent(v.ref, true);
    });
    $('agent-abandon').addEventListener('click', () => {
      const v = agentFind(agentSheet.key);
      if (v && v.ref) void abandonAgent(v.ref);
    });
    $('agent-stop').addEventListener('click', () => {
      const v = agentFind(agentSheet.key);
      if (v) void stopAgent(v.ref, v.name);
    });
    $('agent-send').addEventListener('click', () => {
      const v = agentFind(agentSheet.key);
      if (v && v.ref) void sendAgentMessage(v.ref);
    });
    $('agent-msg').addEventListener('input', () => {
      if (agentSheet.msgRef) {
        agentsState.drafts.set(agentSheet.msgRef, $('agent-msg').value);
      }
    });
    $('agent-msg').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        const v = agentFind(agentSheet.key);
        if (!v || !v.ref) return;
        if (v.state === 'paused' && subagentControlsOn()) {
          void resumeAgent(v.ref, true);
        } else {
          void sendAgentMessage(v.ref);
        }
      }
    });
    $('agents-sheet').addEventListener('click', (e) => {
      if (e.target === $('agents-sheet')) return closeAgentsSheet(true);
      const t = e.target.closest('button');
      if (!t || !$('agents-body').contains(t)) return;
      if (t.dataset.expand) {
        agentSheet.expanded.add(t.dataset.expand);
        renderAgentSheet();
        return;
      }
      if (t.classList.contains('ag-pause') && t.dataset.ref) {
        void pauseAgent(t.dataset.ref);
        return;
      }
      if (t.classList.contains('ag-resume') && t.dataset.ref) {
        void resumeAgent(t.dataset.ref, false);
        return;
      }
      if (t.classList.contains('ag-abandon') && t.dataset.ref) {
        void abandonAgent(t.dataset.ref);
        return;
      }
      if (t.classList.contains('ag-stop') && t.dataset.ref) {
        void stopAgent(t.dataset.ref, t.dataset.name);
        return;
      }
      if (t.classList.contains('ag-open') && t.dataset.key) {
        agentSheet.fromList = true;
        agentSheet.view = 'trace';
        agentSheet.key = t.dataset.key;
        agentSheet.expanded.clear();
        agentSheet.followed = null;
        renderAgentSheet();
        void agentTraceOpened(t.dataset.key);
        $('agents-back').focus({ preventScroll: true });
      }
    });
    $('agents-sheet').addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      closeAgentsSheet(true);
    });

    // ---- #315: Global subagent count & status summary --------------------
    // Aggregates GET /rc/subagents/summary (all active workspaces,
    // Antigravity subagents, and gateway-managed agents) with live client
    // state for instant updates and renders:
    //  - #list-subagents-bar in #list-screen (Conversations)
    //  - #more-subagents in #more-screen
    //  - #global-subagents-sheet (drill-down & status filters)
    const GLOBAL_SUBAGENTS_POLL_MS = 5000;
    const GLOBAL_SUBAGENTS_OPEN_POLL_MS = 3000;
    const globalSubagentsState = {
      server: null,
      open: false,
      filter: 'all',
      timer: null,
      reading: false,
      opener: null,
      err: '',
    };
    function globalSubagentsSupported() {
      return Boolean(
        ctx.caps &&
          ctx.caps.remoteControl &&
          ctx.caps.remoteControl.subagentsSummary === true &&
          ctx.caps.remoteControl.ownerScope !== false,
      );
    }
    function normalizeGlobalSubagentStatus(raw) {
      const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
      if (s === 'active' || s === 'running' || s === 'in_progress') {
        return 'active';
      }
      if (s === 'paused' || s === 'blocked' || s === 'waiting') {
        return 'paused';
      }
      if (
        s === 'failed' ||
        s === 'error' ||
        s === 'errored' ||
        s === 'orphaned'
      ) {
        return 'failed';
      }
      if (
        s === 'cancelled' ||
        s === 'canceled' ||
        s === 'abandoned' ||
        s === 'stopped' ||
        s === 'killed'
      ) {
        return 'cancelled';
      }
      return 'completed';
    }
    function computeGlobalSubagentsSummary() {
      const byKey = new Map();
      const seenThreadSessions = new Set();
      const srv = globalSubagentsState.server;
      if (srv && Array.isArray(srv.items)) {
        for (const raw of srv.items) {
          if (!raw || typeof raw !== 'object') continue;
          const status = normalizeGlobalSubagentStatus(raw.status);
          const source =
            raw.source === 'in-process' ||
            raw.source === 'thread' ||
            raw.source === 'gateway'
              ? raw.source
              : 'thread';
          const sessionId = strOr(raw.sessionId, '');
          const id = strOr(raw.id, sessionId);
          if (!id) continue;
          const key =
            source === 'in-process'
              ? 'inproc:' + sessionId + ':' + id
              : 'session:' + (sessionId || id);
          if (source !== 'in-process' && sessionId) {
            seenThreadSessions.add(sessionId);
          }
          byKey.set(key, {
            id,
            source,
            status,
            name: strOr(raw.name, 'subagent'),
            model: strOr(raw.model, ''),
            description: strOr(raw.description, ''),
            sessionId,
            agentKey: strOr(raw.agentKey, ''),
            parentSessionId: strOr(raw.parentSessionId, ''),
            parentTitle: strOr(raw.parentTitle, ''),
            cwd: strOr(raw.cwd, ''),
            engine: raw.engine === 'antigravity' ? 'antigravity' : 'qwen',
            updatedAt: strOr(raw.updatedAt, ''),
          });
        }
      }
      // Merge the currently watched session's live in-process roster for
      // immediate 0ms updates between 5s summary polls.
      if (
        ctx.watchedSessionId &&
        agentsState &&
        Array.isArray(agentsState.rows)
      ) {
        const watchedRow =
          typeof ctx.pastConvos !== 'undefined' && Array.isArray(ctx.pastConvos)
            ? ctx.pastConvos.find(
                (c) => c && c.sessionId === ctx.watchedSessionId,
              )
            : null;
        const parentTitle = strOr(
          (watchedRow && watchedRow.title) ||
            ($('h1-title-text') && $('h1-title-text').textContent),
          '',
        );
        const parentCwd = strOr(
          (watchedRow && watchedRow.cwd) ||
            (typeof ctx.curDirPath === 'string' ? ctx.curDirPath : ''),
          '',
        );
        for (const row of agentsState.rows) {
          if (!row || row.kind !== 'agent' || !row.id) continue;
          const key = 'inproc:' + ctx.watchedSessionId + ':' + row.id;
          const name =
            strOr(row.subagentType, '') ||
            strOr(row.agentType, '') ||
            strOr(row.name, '') ||
            strOr(row.description, '') ||
            'subagent';
          const desc = strOr(row.description, '');
          const ts =
            typeof row.endTime === 'number'
              ? new Date(row.endTime).toISOString()
              : typeof row.startTime === 'number'
                ? new Date(row.startTime).toISOString()
                : '';
          byKey.set(key, {
            id: String(row.id),
            source: 'in-process',
            status: normalizeGlobalSubagentStatus(row.status),
            name,
            model: strOr(row.model, ''),
            description: desc && desc !== name ? desc : '',
            sessionId: ctx.watchedSessionId,
            agentKey: strOr(row.toolUseId, '') || String(row.id),
            parentSessionId: ctx.watchedSessionId,
            parentTitle,
            cwd: parentCwd,
            engine: 'qwen',
            updatedAt: ts,
          });
        }
      }
      // Merge sub-session threads visible in pastConvos that are either live
      // or spawned by a currently live (or watched) parent conversation.
      if (
        typeof ctx.pastConvos !== 'undefined' &&
        Array.isArray(ctx.pastConvos)
      ) {
        const liveParents = new Set();
        const parentMeta = new Map();
        if (ctx.watchedSessionId) liveParents.add(ctx.watchedSessionId);
        for (const c of ctx.pastConvos) {
          if (!c || !c.sessionId) continue;
          if (typeof isThread === 'function' && isThread(c)) continue;
          parentMeta.set(c.sessionId, c);
          if (c.live) liveParents.add(c.sessionId);
        }
        for (const c of ctx.pastConvos) {
          if (!c || !c.sessionId) continue;
          if (typeof isThread !== 'function' || !isThread(c)) continue;
          if (seenThreadSessions.has(c.sessionId)) continue;
          const parentId =
            strOr(c.liveState && c.liveState.parentSessionId, '') ||
            strOr(c.liveState && c.liveState.spawnedBy, '') ||
            strOr(c.spawnedBy, '');
          if (!c.live && (!parentId || !liveParents.has(parentId))) continue;
          let status = 'completed';
          if (c.live && c.liveState) {
            if (
              c.liveState.isWaitingForPermission === true ||
              c.liveState.isWaitingForUserQuestion === true
            ) {
              status = 'paused';
            } else if (
              c.liveState.hasActivePrompt === true ||
              c.liveState.activeWorkState === 'active' ||
              c.liveState.hasRunningBackgroundTasks === true
            ) {
              status = 'active';
            }
          }
          const pRow = parentId ? parentMeta.get(parentId) : null;
          seenThreadSessions.add(c.sessionId);
          byKey.set('session:' + c.sessionId, {
            id: c.sessionId,
            source: 'thread',
            status,
            name:
              strOr(c.title, '') ||
              'subagent ' + String(c.sessionId).slice(0, 8),
            model: '',
            description: strOr(c.preview, ''),
            sessionId: c.sessionId,
            agentKey: '',
            parentSessionId: parentId,
            parentTitle: strOr(pRow && pRow.title, ''),
            cwd: strOr(c.cwd, '') || strOr(pRow && pRow.cwd, ''),
            engine: c.engine === 'antigravity' ? 'antigravity' : 'qwen',
            updatedAt: strOr(c.updatedAt, ''),
          });
        }
      }
      const rank = {
        active: 0,
        paused: 1,
        failed: 2,
        completed: 3,
        cancelled: 4,
      };
      const items = [...byKey.values()].sort((a, b) => {
        const rd = (rank[a.status] ?? 9) - (rank[b.status] ?? 9);
        if (rd !== 0) return rd;
        const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
        const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
        if (Number.isFinite(tb) && Number.isFinite(ta) && tb !== ta) {
          return tb - ta;
        }
        return a.name.localeCompare(b.name);
      });
      const counts = {
        active: 0,
        paused: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
      };
      for (const it of items) {
        if (Object.prototype.hasOwnProperty.call(counts, it.status)) {
          counts[it.status] += 1;
        }
      }
      return { total: items.length, counts, items };
    }
    function formatGlobalSubagentsAria(summary) {
      const c = summary.counts;
      const totalWord =
        summary.total === 1
          ? '1 subagent total'
          : summary.total + ' subagents total';
      const parts = [
        c.active + ' active',
        c.paused + ' paused',
        c.completed + ' completed',
        c.failed + ' failed',
      ];
      if (c.cancelled > 0) parts.push(c.cancelled + ' cancelled');
      return totalWord + ': ' + parts.join(', ');
    }
    function formatGlobalSubagentsMoreVal(summary) {
      if (summary.total <= 0) return '';
      const c = summary.counts;
      const parts = [];
      if (c.active > 0) parts.push(c.active + ' active');
      if (c.paused > 0) parts.push(c.paused + ' paused');
      if (c.failed > 0) parts.push(c.failed + ' failed');
      if (c.completed > 0 && parts.length < 2) {
        parts.push(c.completed + ' done');
      }
      return parts.length > 0 ? parts.join(' · ') : String(summary.total);
    }
    function renderGlobalSubagentsChrome() {
      const summary = computeGlobalSubagentsSummary();
      const show = summary.total > 0;
      const aria = show
        ? formatGlobalSubagentsAria(summary) + ': open subagents summary'
        : 'Open subagents summary';

      const listBar = $('list-subagents-bar');
      if (listBar) {
        if (listBar.hidden !== !show) listBar.hidden = !show;
        if (show) {
          h1Text(
            $('list-subagents-title'),
            'Subagents (' + summary.total + ')',
          );
          const pills = $('list-subagents-pills');
          if (pills) {
            pills.textContent = '';
            const specs = [
              ['active', 'active'],
              ['paused', 'paused'],
              ['completed', 'completed'],
              ['failed', 'failed'],
            ];
            if (summary.counts.cancelled > 0) {
              specs.push(['cancelled', 'cancelled']);
            }
            for (const [k, lbl] of specs) {
              const n = summary.counts[k] || 0;
              if (n <= 0 && k === 'cancelled') continue;
              const pill = document.createElement('span');
              pill.className = 'gsb-pill';
              if (n > 0) pill.dataset.state = k;
              pill.textContent = n + ' ' + lbl;
              pills.appendChild(pill);
            }
          }
          listBar.setAttribute('aria-label', aria);
        }
      }

      const moreRow = $('more-subagents');
      if (moreRow) {
        const canShowMore = globalSubagentsSupported() || show;
        if (moreRow.hidden !== !canShowMore) moreRow.hidden = !canShowMore;
        h1Text($('more-subagents-val'), formatGlobalSubagentsMoreVal(summary));
      }

      if (globalSubagentsState.open) {
        renderGlobalSubagentsSheet(summary);
      }
    }
    function renderGlobalSubagentsSheet(precomputed) {
      const body = $('global-subagents-body');
      if (!body) return;
      const summary = precomputed || computeGlobalSubagentsSummary();
      h1Text(
        $('global-subagents-title'),
        summary.total > 0 ? 'Subagents (' + summary.total + ')' : 'Subagents',
      );
      body.textContent = '';

      const stats = document.createElement('div');
      stats.className = 'gs-stats';
      for (const [key, lbl] of [
        ['active', 'Active'],
        ['paused', 'Paused'],
        ['completed', 'Completed'],
        ['failed', 'Failed'],
      ]) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'gs-stat';
        btn.dataset.state = key;
        btn.dataset.filter = key;
        btn.setAttribute(
          'aria-pressed',
          globalSubagentsState.filter === key ? 'true' : 'false',
        );
        const nEl = document.createElement('span');
        nEl.className = 'gs-stat-n';
        nEl.textContent = String(summary.counts[key] || 0);
        const lEl = document.createElement('span');
        lEl.className = 'gs-stat-lbl';
        lEl.textContent = lbl;
        btn.appendChild(nEl);
        btn.appendChild(lEl);
        stats.appendChild(btn);
      }
      body.appendChild(stats);

      const filtered =
        globalSubagentsState.filter === 'all'
          ? summary.items
          : summary.items.filter(
              (it) => it.status === globalSubagentsState.filter,
            );
      if (filtered.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'gs-empty';
        empty.textContent = globalSubagentsState.err
          ? 'Could not load subagents (' + globalSubagentsState.err + ').'
          : globalSubagentsState.filter === 'all'
            ? 'No active or recent subagents across open workspaces.'
            : 'No ' + globalSubagentsState.filter + ' subagents.';
        body.appendChild(empty);
        return;
      }

      const groups = [
        ['active', 'Active'],
        ['paused', 'Paused'],
        ['failed', 'Failed'],
        ['completed', 'Completed'],
        ['cancelled', 'Cancelled'],
      ];
      for (const [st, label] of groups) {
        const list = filtered.filter((it) => it.status === st);
        if (!list.length) continue;
        const grp = document.createElement('div');
        grp.className = 'gs-grp';
        grp.textContent = label + ' (' + list.length + ')';
        body.appendChild(grp);
        for (const it of list) {
          const row = document.createElement('button');
          row.type = 'button';
          row.className = 'gs-row';
          row.dataset.source = it.source;
          row.dataset.session = it.sessionId;
          if (it.agentKey) row.dataset.agentKey = it.agentKey;
          if (it.cwd) row.dataset.cwd = it.cwd;
          if (it.parentTitle) row.dataset.title = it.parentTitle;
          const l1 = document.createElement('div');
          l1.className = 'gs-l1';
          const dot = document.createElement('span');
          dot.className = 'gs-dot';
          dot.dataset.state = it.status;
          dot.setAttribute('aria-hidden', 'true');
          l1.appendChild(dot);
          const name = document.createElement('span');
          name.className = 'gs-name';
          name.textContent = it.name;
          l1.appendChild(name);
          if (it.model) {
            const mdl = document.createElement('span');
            mdl.className = 'gs-badge';
            mdl.textContent = it.model;
            l1.appendChild(mdl);
          }
          const srcBadge = document.createElement('span');
          srcBadge.className = 'gs-badge';
          srcBadge.textContent =
            it.source === 'in-process'
              ? 'in-process'
              : it.engine === 'antigravity'
                ? 'antigravity'
                : 'thread';
          l1.appendChild(srcBadge);
          row.appendChild(l1);

          const metaParts = [];
          if (it.parentTitle) metaParts.push('in ' + it.parentTitle);
          if (it.cwd) {
            const base = it.cwd.split('/').filter(Boolean).pop() || it.cwd;
            metaParts.push(base);
          }
          if (it.updatedAt && typeof relativeTime === 'function') {
            const rel = relativeTime(it.updatedAt);
            if (rel) metaParts.push(rel);
          }
          if (metaParts.length > 0) {
            const meta = document.createElement('div');
            meta.className = 'gs-meta';
            meta.textContent = metaParts.join(' · ');
            row.appendChild(meta);
          }
          if (it.description) {
            const desc = document.createElement('div');
            desc.className = 'gs-desc';
            desc.textContent = it.description;
            row.appendChild(desc);
          }
          body.appendChild(row);
        }
      }
    }
    async function refreshGlobalSubagents(fresh) {
      if (!token() || !globalSubagentsSupported()) {
        renderGlobalSubagentsChrome();
        return;
      }
      if (document.hidden && !fresh) return;
      if (globalSubagentsState.reading) return;
      globalSubagentsState.reading = true;
      try {
        const r = await rcCall(
          '/rc/subagents/summary' + (fresh ? '?fresh=1' : ''),
        );
        if (r.ok && r.body && typeof r.body === 'object') {
          globalSubagentsState.server = r.body;
          globalSubagentsState.err = '';
        } else if (!r.ok && r.status !== 403 && r.status !== 404) {
          globalSubagentsState.err = r.code || 'unavailable';
        }
      } finally {
        globalSubagentsState.reading = false;
      }
      renderGlobalSubagentsChrome();
    }
    function startGlobalSubagentsPoll() {
      stopGlobalSubagentsPoll();
      if (!token()) return;
      const ms = globalSubagentsState.open
        ? GLOBAL_SUBAGENTS_OPEN_POLL_MS
        : GLOBAL_SUBAGENTS_POLL_MS;
      globalSubagentsState.timer = setInterval(() => {
        if (!document.hidden) void refreshGlobalSubagents(false);
      }, ms);
      void refreshGlobalSubagents(false);
    }
    function stopGlobalSubagentsPoll() {
      if (globalSubagentsState.timer) {
        clearInterval(globalSubagentsState.timer);
        globalSubagentsState.timer = null;
      }
    }
    function openGlobalSubagentsSheet() {
      const sheet = $('global-subagents-sheet');
      if (!sheet) return;
      if (!globalSubagentsState.open) {
        globalSubagentsState.opener = document.activeElement;
        globalSubagentsState.open = true;
        sheet.hidden = false;
      }
      closeH1Menu(false);
      renderGlobalSubagentsSheet();
      startGlobalSubagentsPoll();
      void refreshGlobalSubagents(true);
      if ($('global-subagents-close')) {
        $('global-subagents-close').focus({ preventScroll: true });
      }
    }
    function closeGlobalSubagentsSheet(refocus) {
      if (!globalSubagentsState.open) return;
      globalSubagentsState.open = false;
      const sheet = $('global-subagents-sheet');
      if (sheet) sheet.hidden = true;
      startGlobalSubagentsPoll();
      const back = globalSubagentsState.opener;
      globalSubagentsState.opener = null;
      if (refocus && back && typeof back.focus === 'function') {
        try {
          back.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    }
    if ($('list-subagents-bar')) {
      $('list-subagents-bar').addEventListener('click', () =>
        openGlobalSubagentsSheet(),
      );
    }
    if ($('more-subagents')) {
      $('more-subagents').addEventListener('click', () => {
        setMoreOpen(false);
        openGlobalSubagentsSheet();
      });
    }
    if ($('global-subagents-close')) {
      $('global-subagents-close').addEventListener('click', () =>
        closeGlobalSubagentsSheet(true),
      );
    }
    if ($('global-subagents-refresh')) {
      $('global-subagents-refresh').addEventListener('click', () => {
        void refreshGlobalSubagents(true);
      });
    }
    if ($('global-subagents-sheet')) {
      $('global-subagents-sheet').addEventListener('click', (e) => {
        if (e.target === $('global-subagents-sheet')) {
          return closeGlobalSubagentsSheet(true);
        }
        const statBtn = e.target.closest('button.gs-stat');
        if (statBtn && statBtn.dataset.filter) {
          const next = statBtn.dataset.filter;
          globalSubagentsState.filter =
            globalSubagentsState.filter === next ? 'all' : next;
          renderGlobalSubagentsSheet();
          return;
        }
        const rowBtn = e.target.closest('button.gs-row');
        if (!rowBtn) return;
        const sid = rowBtn.dataset.session;
        const src = rowBtn.dataset.source;
        const agentKey = rowBtn.dataset.agentKey || '';
        const cwd = rowBtn.dataset.cwd || undefined;
        const title = rowBtn.dataset.title || '';
        closeGlobalSubagentsSheet(false);
        if (typeof setListOpen === 'function') setListOpen(false);
        if (!sid) return;
        if (src === 'in-process') {
          if (sid === ctx.watchedSessionId) {
            if (agentsOn()) {
              openAgentsSheet(agentKey ? 'trace' : 'list', agentKey || null);
            }
          } else if (typeof resumeConversation === 'function') {
            void resumeConversation(sid, cwd, title, { explicit: true }).then(
              (ok) => {
                if (ok && agentsOn()) {
                  openAgentsSheet(
                    agentKey ? 'trace' : 'list',
                    agentKey || null,
                  );
                }
              },
            );
          }
        } else if (typeof resumeConversation === 'function') {
          void resumeConversation(sid, cwd, title, { explicit: true });
        }
      });
      $('global-subagents-sheet').addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        closeGlobalSubagentsSheet(true);
      });
    }
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && token()) {
        void refreshGlobalSubagents(false);
      }
    });

    // -- #110: Organize and Sources (More > This conversation) ----------
    // Organize files the conversation on screen under a named group of its
    // folder, a colour tag, or neither: the daemon's organization store,
    // the one the list's chip reads through the session catalog (#132).
    // The daemon keeps group and colour apart, but its own UI treats them
    // as one choice and the chip draws the colour over the group, so a pick
    // here sends both, the other cleared. Pinning, the store's third field,
    // is not offered: the list does not draw it. The groups offered are the
    // ones the catalog lists for this conversation's own folder, read as
    // the sheet opens (a group of another folder is one the daemon will not
    // file it under). A typed name files it under the group of that name,
    // compared as the daemon compares them (trimmed, any case), and makes
    // the group first when there is none. Drawn only for a token that holds
    // write, on a gateway that mounts the route, over a daemon that
    // advertises session_organization.
    //

    return {
      agentViews,
      agentsChipText,
      agentsGap,
      agentsLive,
      agentsOn,
      agentsOnStatus,
      agentsPausedChipText,
      agentsPausedCount,
      agentsRunningCount,
      agentsSchedule,
      doCancelSubagent,
      doCostSubagent,
      openAgentTrace,
      renderAgentSheetSoon,
      renderGlobalSubagentsChrome,
      startGlobalSubagentsPoll,
      syncAgentsForSession,
      AGENTS_POLL_MS,
      agentSheet,
      agentsState,
    };
  });
})();
