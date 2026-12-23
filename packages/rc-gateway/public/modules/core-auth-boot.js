/* Health polling, auth gate, pairing, push notifications, and wake/restore. */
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

  register('core-auth-boot', function (ctx) {
  const {
    $,
    TOKEN_ID_KEY,
    TOKEN_KEY,
    WAKE_STALE_STREAM_MS,
    WATCHED_KEY,
    WINDOW_KEY,
    activateWarmSession,
    agentsLive,
    agentsOn,
    agentsSchedule,
    armPlaceRestore,
    askWhoIsWatching,
    bridge,
    browseTo,
    browseToSavedFolder,
    clearWatchRetry,
    closeArtSheet,
    closeH1Menu,
    closeListToChat,
    closePanel,
    daemonHasFeature,
    describeFailure,
    drainOutbox,
    ensureWarmStreamsAlive,
    failureOf,
    fetchWorkspaceTrust,
    isNativeShell,
    liveRowMeta,
    loadDaemonManifest,
    loadPermDecisions,
    loadPermOverlays,
    loadPermRules,
    loadRecentWorkspaces,
    loadStampZone,
    loadWorkspaceConfigApprovals,
    loadWorkspaceFiles,
    loadWorkspaceList,
    loadWorkspaceMcp,
    loadWorkspaceTools,
    loadWorkspaceTrust,
    paneLayout,
    parkCurrentSession,
    permRulesGate,
    permRulesStatusEl,
    pollDaemonHealths,
    rcCall,
    readRoster,
    refreshPastConversations,
    refreshPendingCards,
    renderBtwGate,
    renderPermDecisionsSection,
    renderPermOverlaysSection,
    renderPermRulesSection,
    renderRecapGate,
    renderRecentWorkspaces,
    renderStatusLine,
    renderWsSectionPlaceholder,
    renderWsTargetLabels,
    renderWsTargetSelector,
    renderWtResetGate,
    rosterLive,
    rowFolder,
    setArchivedOpen,
    setDirPickerOpen,
    setListOpen,
    setMoreOpen,
    setSheetOpen,
    setStatus,
    setWsTarget,
    showApp,
    showAuthGate,
    showJoinedNote,
    showLiveElsewhereNote,
    startGlobalSubagentsPoll,
    startHostTabsPoll,
    startLiveTick,
    startPastConvosPoll,
    startPendingCardsPoll,
    startWatch,
    strOr,
    switchToConversation,
    syncDaemonStorageCard,
    syncNativeDispatchedOutbox,
    token,
    turnRunning,
    warmHistory,
    warmSessions,
    wsLastData,
    wsSectionStatusEl,
    wsTargetQuery,
  } = ctx;


  // Global 401 teardown: any 401 from THIS gateway (same-origin request)
  // means the stored token is no longer valid - drop it and fall back to
  // the pairing screen. Scoped to same-origin ONLY: the multi-workspace
  // pool (add-multi-workspace-client) fetches OTHER daemons' absolute
  // URLs and already reports their 401s as a per-row "RE-PAIR REQUIRED"
  // status (spec 4.6) - that must NOT tear down this browser's own
  // gateway session.
  (function installAuthTeardown() {
    const realFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      // Capture the token that was current when THIS request was fired.
      // If a concurrent re-pair (doPair -> showApp) replaces the stored
      // token before this request's response arrives, the stale 401
      // below must not wipe out the new, valid token.
      const tokenAtRequest = isNativeShell()
        ? ctx.nativeSessionToken
        : localStorage.getItem(TOKEN_KEY);
      const res = await realFetch(input, init);
      if (res.status === 401) {
        try {
          const reqUrl = new URL(
            typeof input === 'string' || input instanceof String
              ? String(input)
              : input.url,
            location.href,
          );
          const curTok = isNativeShell()
            ? ctx.nativeSessionToken
            : localStorage.getItem(TOKEN_KEY);
          if (reqUrl.origin === location.origin && curTok === tokenAtRequest) {
            if (isNativeShell()) {
              ctx.nativeSessionToken = null;
              void bridge.clearToken().catch(() => {});
            } else {
              localStorage.removeItem(TOKEN_KEY);
              localStorage.removeItem(TOKEN_ID_KEY);
            }
            showAuthGate();
          }
        } catch {
          /* malformed/opaque URL - nothing to tear down */
        }
      }
      return res;
    };
  })();
  let healthRecoveryTimer = null;
  function setStatusDot(ok) {
    ctx.gatewayOk = !!ok;
    if (ctx.gatewayOk && healthRecoveryTimer) {
      clearTimeout(healthRecoveryTimer);
      healthRecoveryTimer = null;
    }
    $('h1-status').title =
      (ok ? 'Gateway reachable' : 'Gateway unreachable') +
      ' · ' +
      new Date().toLocaleTimeString();
    renderStatusLine();
  }

  // Keep the dot live independent of the Daemons section (which only
  // populates for owner tokens with a configured clients.toml - see
  // loadDaemonManifest above). A bare, unauthenticated /rc/health probe
  // covers every pairing, not just multi-daemon setups.
  function probeGatewayHealth() {
    if (document.hidden) return; // pause while backgrounded, like pollDaemonHealths
    const armFastRetry = () => {
      if (healthRecoveryTimer) return;
      healthRecoveryTimer = setTimeout(() => {
        healthRecoveryTimer = null;
        probeGatewayHealth();
      }, 10000);
    };
    fetch('/rc/health', { signal: AbortSignal.timeout(10000) })
      .then((res) => {
        setStatusDot(res.ok);
        if (!res.ok) armFastRetry();
      })
      .catch(() => {
        setStatusDot(false);
        armFastRetry();
      });
  }
  function startHealthPoll() {
    if (ctx.healthPollId) return;
    ctx.healthPollId = setInterval(probeGatewayHealth, 60000);
  }

  // Task #27: gate the workspace-control sections on the daemon's
  // capabilities (remoteControl.workspaceControl). A section stays
  // hidden when its capability is false or absent (older daemons). The
  // footer mode picker is deliberately NOT capability-gated - the mode
  // route is always mounted; the picker appears once the context
  // reports more than one available mode.
  function applyWorkspaceControlGating() {
    const wc =
      (ctx.caps && ctx.caps.remoteControl && ctx.caps.remoteControl.workspaceControl) ||
      {};
    // Sections start as a Load placeholder (no auto-load - these reads
    // hit the daemon workspace). Only seed the placeholder when the body
    // is still empty so a re-gate never wipes loaded content.
    const sections = {
      'ws-trust': [
        wc.trust,
        'ws-trust-body',
        'load workspace trust',
        loadWorkspaceTrust,
      ],
      'ws-mcp': [
        wc.mcp,
        'ws-mcp-body',
        'load MCP servers',
        loadWorkspaceMcp,
      ],
      'ws-tools': [
        wc.tools,
        'ws-tools-body',
        'load tool settings',
        loadWorkspaceTools,
      ],
      // The file reads are NOT in the static block above: the gateway
      // always mounts /rc/workspace/{list,glob,file,file/bytes}, so it
      // cannot say whether they answer. Only the daemon's own list can,
      // so this section is revealed by the daemon's tag instead.
      'ws-files': [
        daemonHasFeature('workspace_file_read'),
        'ws-files-body',
        'load workspace files',
        loadWorkspaceFiles,
      ],
    };
    for (const [id, [on, bodyId, label, loader]] of Object.entries(
      sections,
    )) {
      const el = $(id);
      if (el) el.hidden = !on;
      const body = $(bodyId);
      if (on && body && body.childElementCount === 0) {
        renderWsSectionPlaceholder(bodyId, label, loader);
      }
    }
    // #124: this is the one function that runs after capabilities land on
    // either auth path, which is why a composer control's gate lives here
    // despite the name of the function.
    renderRecapGate();
    renderBtwGate(); // #133, same reason
    renderWtResetGate(); // #134, same reason
    void loadWorkspaceConfigApprovals(false); // #242: surface held-at-boot workspace config
    if (typeof startGlobalSubagentsPoll === 'function') {
      startGlobalSubagentsPoll();
    }

    // rc-workspace-scoping (#28): the target selector appears when at
    // least one workspace-control surface is available on this daemon.
    const anyControl = !!(
      wc.trust ||
      wc.mcp ||
      wc.tools ||
      daemonHasFeature('workspace_file_read') ||
      permRulesGate()
    );
    const targetSec = $('ws-target');
    if (targetSec) {
      targetSec.hidden = !anyControl;
      if (anyControl) {
        renderWsTargetLabels();
        renderWsTargetSelector();
        $('ws-target-select').onchange = (e) => setWsTarget(e.target.value);
        void loadWorkspaceList();
      }
    }
    renderPermRulesSection();
    if (permRulesGate()) void loadPermRules(false);
    // issue #32: the decisions feed shares the permissions capability gate.
    renderPermDecisionsSection();
    if (permRulesGate()) void loadPermDecisions();
    // issue #33: the overlays section shares the same gate.
    renderPermOverlaysSection();
    if (permRulesGate()) void loadPermOverlays(false);
    // #319: show owner-only daemon storage & cleanup card in Diagnostics.
    syncDaemonStorageCard();
  }

  function compareSemver(a, b) {
    const pa = String(a || '0.0.0')
      .split('.')
      .map((x) => parseInt(x, 10) || 0);
    const pb = String(b || '0.0.0')
      .split('.')
      .map((x) => parseInt(x, 10) || 0);
    for (let i = 0; i < 3; i++) {
      if ((pa[i] || 0) < (pb[i] || 0)) return -1;
      if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    }
    return 0;
  }

  function checkShellVersionGate(capsBody) {
    const gateEl = $('shell-update-gate');
    if (!gateEl) return true;
    gateEl.hidden = true;
    gateEl.textContent = '';
    if (!isNativeShell()) return true;
    const ns =
      capsBody &&
      capsBody.remoteControl &&
      capsBody.remoteControl.nativeShells;
    if (!ns || !ns.minShellVersion) return true;
    const plat = String((bridge && bridge.platform) || '');
    const key = plat.startsWith('ios')
      ? 'ios'
      : plat.startsWith('android')
        ? 'android'
        : null;
    if (!key || typeof ns.minShellVersion[key] !== 'string') return true;
    const curVer = String(
      (bridge && bridge.version && bridge.version.shell) || '0.0.0',
    );
    const minVer = ns.minShellVersion[key];
    if (compareSemver(curVer, minVer) < 0) {
      gateEl.textContent =
        'Update required: shell version ' +
        curVer +
        ' is older than required minimum ' +
        minVer +
        '.';
      gateEl.hidden = false;
      showAuthGate();
      return false;
    }
    return true;
  }

  async function runAuthGate() {
    const scanBtn = $('scan-qr-btn');
    if (scanBtn) {
      scanBtn.hidden = !(
        isNativeShell() &&
        'scanQR' in bridge &&
        typeof bridge.scanQR === 'function'
      );
    }
    const unlockBtn = $('unlock-biometric-btn');
    if (unlockBtn) unlockBtn.hidden = true;
    if (isNativeShell() && !ctx.nativeSessionToken) {
      try {
        await bridge.getToken();
      } catch (err) {
        const msg = String((err && (err.code || err.message)) || err || '');
        showAuthGate();
        if (msg.includes('biometric_failed')) {
          if (unlockBtn) unlockBtn.hidden = false;
          pairFeedback(
            'Biometric unlock failed or was cancelled - tap Unlock to retry.',
            false,
          );
        }
        return;
      }
    }
    const t = token();
    if (!t) {
      showAuthGate();
      return;
    }
    try {
      const res = await fetch('/rc/capabilities', {
        headers: { Authorization: 'Bearer ' + t },
      });
      if (res.ok) {
        // Task #27: keep the body - workspaceControl gates the
        // permission-rules / trust / MCP / tools sections.
        ctx.caps = await res.json().catch(() => null);
        if (!checkShellVersionGate(ctx.caps)) return;
        setStatusDot(true);
        showApp();
        startHealthPoll();
        startPastConvosPoll(); // issue #35: keep the past-conversations list fresh
        startHostTabsPoll(); // #212: crashed and lost tabs on the host
        startPendingCardsPoll(); // issue #46: recover lost question cards while watching
        startLiveTick(); // #255: the laptop's list pane is up from the start
        applyWorkspaceControlGating();
        renderRecentWorkspaces();
        void browseToSavedFolder(); // #182: the folder the reader left
        void loadDaemonManifest();
        void loadStampZone(); // issue #80: the reader's stamp zone
        // A ?session= push deep link (#40) wins over the persisted
        // watch: handleSessionDeepLink() returns true only when the
        // param was present (and scrubbed), so a plain reload still
        // restores the previously watched session as before.
        if (!handleSessionDeepLink()) restoreWatchedSession();
        // issue #48: notifications are on by default - silently
        // (re)enable unless the user opted out in Settings.
        void autoEnableNotifications();
      } else {
        setStatusDot(false);
        showAuthGate();
      }
    } catch {
      setStatusDot(false);
      showAuthGate();
    }
  }
  if ($('unlock-biometric-btn')) {
    $('unlock-biometric-btn').onclick = () => void runAuthGate();
  }

  function urlBase64ToUint8Array(base64url) {
    const padding = '='.repeat((4 - (base64url.length % 4)) % 4);
    const base64 = (base64url + padding)
      .replace(/-/g, '+')
      .replace(/_/g, '/');
    const raw = atob(base64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  // Best-effort mirror of the bearer token into IndexedDB (DB qwen-rc, store
  // auth, key token) for cycle-12 inline voting from the service worker.
  // Wrapped so IndexedDB absence/errors never break pairing.
  function idbPutToken(tok) {
    if (isNativeShell()) return;
    try {
      if (!('indexedDB' in self) || !tok) return;
      const req = indexedDB.open('qwen-rc', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('auth')) {
          db.createObjectStore('auth');
        }
      };
      req.onsuccess = () => {
        try {
          const db = req.result;
          const tx = db.transaction('auth', 'readwrite');
          tx.objectStore('auth').put(tok, 'token');
        } catch {
          /* best-effort */
        }
      };
    } catch {
      /* best-effort */
    }
  }

  // Feedback shown right next to the Pair button (the global #status is far
  // down the page, so on its own it read as "no feedback"). ok=true green,
  // ok=false red, ok=null neutral (in-progress). Mirrors to #status too.
  const pairFeedback = (msg, ok) => {
    const el = $('pair-feedback');
    el.textContent = msg;
    el.style.color =
      ok === true ? 'green' : ok === false ? 'crimson' : 'inherit';
    setStatus(msg);
  };

  async function doPair(code) {
    if (!code) return pairFeedback('enter a code', false);
    $('pair').disabled = true;
    pairFeedback('pairing…', null);
    try {
      const res = await fetch('/rc/pair/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, label: 'web' }),
      });
      if (!res.ok) {
        const failBody = await res.json().catch(() => null);
        pairFeedback(
          res.status === 400
            ? '✗ invalid or expired code - get a fresh one and retry'
            : '✗ ' + describeFailure(res, failBody, 'pairing'),
          false,
        );
        return;
      }
      const data = await res.json();
      if (isNativeShell()) {
        await bridge.setToken(data.token);
      } else {
        localStorage.setItem(TOKEN_KEY, data.token);
        try {
          if (data.id) localStorage.setItem(TOKEN_ID_KEY, String(data.id));
          else localStorage.removeItem(TOKEN_ID_KEY);
        } catch {
          /* private mode: the list just marks nothing */
        }
        idbPutToken(data.token);
      }
      $('code').value = ''; // single-use; clear it once redeemed
      // Task #27: authGate() ran before any token existed, so fetch the
      // capabilities now (non-fatal - without them the workspace
      // control sections simply stay hidden).
      try {
        const capsRes = await fetch('/rc/capabilities', {
          headers: { Authorization: 'Bearer ' + data.token },
        });
        if (capsRes.ok) ctx.caps = await capsRes.json().catch(() => null);
      } catch {
        /* best-effort */
      }
      if (!checkShellVersionGate(ctx.caps)) return;
      applyWorkspaceControlGating();
      showApp();
      startHealthPoll();
      startPastConvosPoll(); // issue #35: same as the auth-gate path
      startHostTabsPoll(); // #212: same as the auth-gate path
      startPendingCardsPoll(); // issue #46: same as the auth-gate path
      startLiveTick(); // #255: same as the auth-gate path
      // authGate() (above) only populates the directory picker for a
      // token that ALREADY existed at script load - a fresh pair (QR or
      // manual code) has no such run, so #dir-list would otherwise show
      // "(loading…)" forever until a manual reload. Now that a token
      // exists, populate it (this covers BOTH the QR auto-pair and the
      // manual code+Pair-button path, since both call doPair).
      // renderRecentWorkspaces + browseTo are function declarations
      // defined later in this script but hoisted, so both are callable
      // here regardless of source order.
      renderRecentWorkspaces();
      void browseTo();
      // A fresh pair (QR or code) happens AFTER the script-load manifest
      // fetch (which bailed on !token()), so re-attempt it now: owner
      // tokens reveal the daemon switcher + the "all daemons" search
      // toggle (add-multi-workspace-client task 4.1).
      void loadDaemonManifest();
      // #173: the two things the load-with-a-token path does that this one
      // skipped, so a freshly paired phone had an empty time zone select
      // and no push until a reload.
      void loadStampZone();
      void autoEnableNotifications();
      // A fresh device may arrive via a push deep link (#40) and pair
      // from the auth gate: authGate() won't re-run after pairing, so
      // handle any surviving ?session= param here (no-op if absent), and
      // otherwise check for a persisted or live cross-device session (#113).
      if (!handleSessionDeepLink()) restoreWatchedSession();
      pairFeedback(
        '✓ paired - scopes: ' + (data.scopes || []).join(', '),
        true,
      );
    } catch (e) {
      pairFeedback(
        '✗ ' + describeFailure(null, null, { did: 'pairing', err: e }),
        false,
      );
    } finally {
      $('pair').disabled = false;
    }
  }

  $('pair').onclick = () => doPair($('code').value.trim());
  if ($('scan-qr-btn')) {
    $('scan-qr-btn').onclick = async () => {
      if (!('scanQR' in bridge) || typeof bridge.scanQR !== 'function') {
        return pairFeedback('QR camera scanner is not available here.', false);
      }
      $('scan-qr-btn').disabled = true;
      pairFeedback('scanning QR code…', null);
      try {
        const raw = String((await bridge.scanQR()) || '').trim();
        const pairMatch = /^qwen-rc-pair:([^;]+)(?:;|$)/i.exec(raw);
        const hashMatch = /[#&]code=([^&]+)/.exec(raw);
        const code = pairMatch
          ? pairMatch[1].trim()
          : hashMatch
            ? decodeURIComponent(hashMatch[1]).trim()
            : raw;
        if (!code) {
          pairFeedback('QR scan returned no pairing code.', false);
          return;
        }
        $('code').value = code;
        await doPair(code);
      } catch (err) {
        const msg = String((err && (err.code || err.message)) || err || '');
        if (msg.includes('qr_cancelled')) {
          pairFeedback('QR scan cancelled.', false);
        } else if (msg.includes('qr_timeout')) {
          pairFeedback('QR scan timed out - try again.', false);
        } else {
          pairFeedback('QR scan failed: ' + msg, false);
        }
      } finally {
        $('scan-qr-btn').disabled = false;
      }
    };
  }
  (function syncNativeConnectionsControls() {
    const canShowConnections =
      isNativeShell() && typeof bridge.showConnections === 'function';
    const moreRow = $('more-connections');
    const moreVal = $('more-connections-val');
    const authBtn = $('auth-connections-btn');
    const installRow = document.querySelector(
      '#more-screen .row[data-panel="install"]',
    );
    if (installRow && isNativeShell()) {
      installRow.hidden = true;
    }
    if (moreRow) {
      moreRow.hidden = !canShowConnections;
      if (moreVal) {
        moreVal.textContent =
          canShowConnections &&
          typeof bridge.connectionName === 'string' &&
          bridge.connectionName
            ? bridge.connectionName
            : '';
      }
      moreRow.onclick = () => {
        if (typeof bridge.showConnections === 'function') {
          void bridge.showConnections();
        }
      };
    }
    if (authBtn) {
      authBtn.hidden = !canShowConnections;
      authBtn.onclick = () => {
        if (typeof bridge.showConnections === 'function') {
          void bridge.showConnections();
        }
      };
    }
  })();

  // issue #48: notifications are on by default. The Settings toggle
  // reflects this device's subscription (via the service worker's
  // pushManager); boot auto-enables unless the user opted out
  // (localStorage flag, set when the toggle is switched off).
  let notifSwReg = null;
  // #173: why the last attempt to turn notifications on did not take, so the
  // Settings row can say it while the toggle reads off.
  let notifError = '';

  const pushSupported = () =>
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window;

  async function getNotifSubscription() {
    if (!pushSupported()) return null;
    try {
      if (!notifSwReg) {
        notifSwReg =
          (await navigator.serviceWorker.getRegistration('/ui/sw.js')) ||
          null;
      }
      if (!notifSwReg) return null;
      return (await notifSwReg.pushManager.getSubscription()) || null;
    } catch (e) {
      return null;
    }
  }

  async function refreshNotifToggle() {
    const btn = $('enable');
    const state = $('notif-state');
    if (!pushSupported()) {
      btn.textContent = 'Enable notifications';
      btn.disabled = true;
      state.textContent = 'push unsupported in this browser';
      return;
    }
    const sub = await getNotifSubscription();
    if (sub) {
      btn.textContent = 'Disable notifications';
      state.textContent = 'enabled';
      return;
    }
    btn.textContent = 'Enable notifications';
    state.textContent =
      Notification.permission === 'denied'
        ? 'disabled - browser permission denied (re-allow it in the site settings)'
        : Notification.permission === 'granted'
          ? 'disabled' +
            (notifError ? ': ' + notifError + ', will retry on the next load' : '')
          : 'disabled - browser permission not asked yet';
  }

  // register SW -> VAPID key -> subscribe -> POST the subscription.
  // Callers must have ensured Notification.permission is 'granted'.
  async function subscribeNotifications() {
    if (!notifSwReg) {
      notifSwReg = await navigator.serviceWorker.register('/ui/sw.js');
    }
    const vapidRes = await fetch('/rc/push/vapid', {
      headers: { Authorization: 'Bearer ' + token() },
    });
    if (!vapidRes.ok) {
      throw new Error('vapid fetch failed (' + vapidRes.status + ')');
    }
    const { applicationServerKey } = await vapidRes.json();
    const sub = await notifSwReg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(applicationServerKey),
    });
    // #173: the browser keeps the subscription the moment subscribe()
    // returns, whether or not the gateway ever hears of it. Left in place
    // after a refusal it read as "enabled" and made every boot return early
    // on "already enabled", so no push could arrive. A failure of any kind
    // here gives it back, so the next boot starts over.
    let failure = '';
    try {
      const subRes = await fetch('/rc/push/subscribe', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify({
          subscription: sub.toJSON ? sub.toJSON() : sub,
        }),
      });
      idbPutToken(token());
      if (subRes.status !== 201) {
        failure = describeFailure(
          subRes,
          await subRes.json().catch(() => null),
          'subscribing',
        );
      }
    } catch (e) {
      failure = describeFailure(null, null, { did: 'subscribing', err: e });
    }
    if (failure) {
      try {
        await sub.unsubscribe();
      } catch (e) {
        /* the browser may already have dropped it */
      }
      throw new Error(failure);
    }
    notifError = '';
  }

  async function syncNativeApnsRegistration() {
    if (!token() || !isNativeShell()) return false;
    const ns =
      ctx.caps && ctx.caps.remoteControl && ctx.caps.remoteControl.nativeShells;
    if (!ns || ns.apnsEnabled !== true) return false;
    if (!('registerApns' in bridge) || typeof bridge.registerApns !== 'function') {
      return false;
    }
    const reg = await bridge.registerApns();
    if (!reg || !reg.deviceToken || !reg.bundleId) return false;
    const shellVersion = String(
      (bridge.version && bridge.version.shell) || '1.0.0',
    );
    const res = await fetch('/rc/native-push/apns/register', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token(),
      },
      body: JSON.stringify({
        deviceToken: reg.deviceToken,
        bundleId: reg.bundleId,
        shellVersion,
      }),
    });
    if (!res.ok) {
      throw new Error(
        describeFailure(
          res,
          await res.json().catch(() => null),
          'registering APNs push',
        ),
      );
    }
    const body = await res.json().catch(() => ({}));
    ctx.nativeApnsSubId = typeof body.id === 'string' ? body.id : null;
    return true;
  }

  // Returns 'ok' | 'denied' | 'not-granted' (prompt never showed) |
  // 'unsupported' | 'no-token'.
  async function enableNotifications() {
    if (!token()) return 'no-token';
    if (await syncNativeApnsRegistration()) {
      try {
        localStorage.removeItem('rc-notif-optout');
      } catch (e) {
        /* private mode */
      }
      return 'ok';
    }
    if (!pushSupported()) return 'unsupported';
    if (Notification.permission === 'default') {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted')
        return perm === 'denied' ? 'denied' : 'not-granted';
    }
    if (Notification.permission !== 'granted') return 'denied';
    await subscribeNotifications();
    try {
      localStorage.removeItem('rc-notif-optout');
    } catch (e) {
      /* private mode */
    }
    return 'ok';
  }

  async function disableNotifications() {
    if (ctx.nativeApnsSubId && token()) {
      try {
        await fetch(
          '/rc/native-push/apns/register/' +
            encodeURIComponent(ctx.nativeApnsSubId),
          {
            method: 'DELETE',
            headers: { Authorization: 'Bearer ' + token() },
          },
        );
      } catch {
        /* best-effort */
      }
      ctx.nativeApnsSubId = null;
    }
    if (
      isNativeShell() &&
      'unregisterApns' in bridge &&
      typeof bridge.unregisterApns === 'function'
    ) {
      try {
        await bridge.unregisterApns();
      } catch {
        /* best-effort */
      }
    }
    const sub = await getNotifSubscription();
    if (sub) {
      // Drop the gateway-side record first (matched by endpoint),
      // then the browser-side subscription.
      try {
        const listRes = await fetch('/rc/push/subscriptions', {
          headers: { Authorization: 'Bearer ' + token() },
        });
        if (listRes.ok) {
          const { subscriptions } = await listRes.json();
          for (const rec of subscriptions) {
            if (rec.endpoint === sub.endpoint) {
              await fetch(
                '/rc/push/subscriptions/' + encodeURIComponent(rec.id),
                {
                  method: 'DELETE',
                  headers: { Authorization: 'Bearer ' + token() },
                },
              );
            }
          }
        }
      } catch (e) {
        /* best-effort - the local unsubscribe still holds */
      }
      try {
        await sub.unsubscribe();
      } catch (e) {
        /* ignore */
      }
    }
    // Opt out so the boot auto-enable does not switch this back on.
    try {
      localStorage.setItem('rc-notif-optout', '1');
    } catch (e) {
      /* private mode */
    }
  }

  async function autoEnableNotifications() {
    try {
      if (!token()) return;
      let optedOut = false;
      try {
        optedOut = localStorage.getItem('rc-notif-optout') === '1';
      } catch (e) {
        /* private mode */
      }
      if (optedOut) return;
      if (await syncNativeApnsRegistration()) return;
      if (!pushSupported()) return;
      if (await getNotifSubscription()) return; // already enabled
      if (Notification.permission === 'denied') return;
      const r = await enableNotifications();
      if (r === 'not-granted') {
        // The browser will not prompt without a user gesture; try
        // again on the first click.
        const onFirstClick = () => {
          void enableNotifications()
            .then((r2) => {
              if (r2 === 'ok') void refreshNotifToggle();
            })
            .catch((e2) => {
              notifError = String((e2 && e2.message) || e2);
              setStatus('notifications: ' + notifError);
              void refreshNotifToggle();
            });
        };
        document.addEventListener('click', onFirstClick, { once: true });
      }
    } catch (e) {
      // Best-effort at boot, and the Settings toggle is the manual path,
      // but a refusal is said (#173): silence read as notifications on.
      notifError = String((e && e.message) || e);
      setStatus('notifications: ' + notifError);
    } finally {
      void refreshNotifToggle();
    }
  }

  $('enable').onclick = async () => {
    const sub = await getNotifSubscription();
    if (sub) {
      await disableNotifications();
      void refreshNotifToggle();
      return;
    }
    $('enable').disabled = true;
    try {
      const r = await enableNotifications();
      setStatus(
        r === 'ok'
          ? 'notifications enabled'
          : r === 'no-token'
            ? 'pair first'
            : r === 'unsupported'
              ? 'push unsupported'
              : 'notifications not enabled (permission not granted)',
      );
    } catch (e) {
      setStatus(failureOf(e, 'enabling notifications'));
    } finally {
      $('enable').disabled = false;
      void refreshNotifToggle();
    }
  };

  // Tokens, shares, push prefs/digest, search, commands, and snooze live in /ui/modules/panel-access-search.js.
  // Multi-daemon registry, GPU, and Llama-Swap live in /ui/modules/panel-daemons.js.
  // Issue #34 - drift detection: other clients (the CLI, another dashboard
  // tab) can change workspace settings while this tab is backgrounded,
  // leaving the displayed sections stale. On refocus, re-fetch each
  // workspace GET and, only when the data differs from the last render,
  // re-render that section and flag it. The loaders keep wsLastData in
  // sync, so a change made in THIS tab does not look like an external one.
  const WS_DRIFT_THROTTLE_MS = 5000;
  async function refreshWorkspaceSections() {
    if (!token()) return;
    const now = Date.now();
    if (now - ctx.wsLastFocusCheck < WS_DRIFT_THROTTLE_MS) return;
    ctx.wsLastFocusCheck = now;
    const sections = {
      trust: loadWorkspaceTrust,
      mcp: loadWorkspaceMcp,
      tools: loadWorkspaceTools,
      perms: loadPermRules,
    };
    const fetches = {
      trust: fetchWorkspaceTrust,
      mcp: () =>
        fetch(wsTargetQuery('/rc/workspace/mcp'), {
          headers: { Authorization: 'Bearer ' + token() },
        }),
      tools: () =>
        fetch(wsTargetQuery('/rc/workspace/settings'), {
          headers: { Authorization: 'Bearer ' + token() },
        }),
      perms: () =>
        fetch(wsTargetQuery('/rc/workspace/permissions'), {
          headers: { Authorization: 'Bearer ' + token() },
        }),
    };
    for (const key of Object.keys(sections)) {
      let data;
      try {
        const res = await fetches[key]();
        if (!res.ok) continue; // don't clobber a good view on auth/error
        data = await res.json();
      } catch {
        continue;
      }
      if (wsLastData[key] === null) {
        wsLastData[key] = data; // seed lazily; nothing to compare yet
        continue;
      }
      if (JSON.stringify(data) === JSON.stringify(wsLastData[key]))
        continue;
      await sections[key](false);
      wsLastData[key] = data;
      const status =
        key === 'perms'
          ? permRulesStatusEl()
          : wsSectionStatusEl('ws-' + key + '-status');
      status.textContent = 'updated externally - reloaded';
    }
  }
  window.addEventListener('focus', () => {
    if (
      ctx.watchedSessionId &&
      !ctx.watchStreamAlive &&
      !ctx.watchRetryTimer &&
      !$('watch').disabled &&
      token()
    ) {
      refreshOnWake();
      return;
    }
    void refreshWorkspaceSections();
  });
  window.addEventListener('online', () => {
    if (
      ctx.watchedSessionId &&
      !ctx.watchStreamAlive &&
      !ctx.watchRetryTimer &&
      !$('watch').disabled &&
      token()
    ) {
      refreshOnWake();
    }
  });

  // Spec 4.2: polling pauses while the tab is backgrounded and RESUMES ON
  // visibility return (the interval alone would just keep skipping).
  // Also reconnects the session SSE stream if it died while backgrounded
  // (mobile screen-off kills connections).
  function refreshOnWake(forceFromNative) {
    if (document.hidden && !forceFromNative) return;
    const now = Date.now();
    const awayMs = ctx.lastPageHiddenAt > 0 ? now - ctx.lastPageHiddenAt : 0;
    ctx.lastPageHiddenAt = 0;
    void syncNativeDispatchedOutbox(ctx.watchedSessionId).then(() => {
      if (ctx.watchedSessionId && ctx.outbox.length > 0 && !turnRunning()) {
        drainOutbox(0);
      }
    });
    // #186: what is waiting on the reader is asked for first, ahead of
    // every other catch-up read, so a request raised while the page was
    // away is the first answer back and is pinned the moment it lands.
    // A card the stream delivered while hidden is already in place.
    if (ctx.watchedSessionId) {
      if (ctx.watchStreamAlive || !token()) {
        void refreshPendingCards(ctx.watchedSessionId).then(() => {
          if (ctx.watchedSessionId && ctx.outbox.length > 0 && !turnRunning()) {
            drainOutbox(0);
          }
        });
      }
      if (agentsOn() && (ctx.agentSheet.open || agentsLive() || (ctx.agentsState.rows && ctx.agentsState.rows.length > 0))) {
        agentsSchedule(0);
      }
      if (ctx.roster.sessionId === ctx.watchedSessionId && (rosterLive().length > 0 || ctx.roster.listed)) {
        void readRoster(ctx.watchedSessionId);
      }
    }
    void pollDaemonHealths();
    // issue #35: the 30 s tick is paused while hidden - catch up now.
    void refreshPastConversations(ctx.curDirPath);
    ensureWarmStreamsAlive(true);
    // When Android freezes WebView during screen-off/Doze, JS timers do not
    // advance, so watchStreamAlive can stay true on a half-dead socket that
    // missed heartbeats. Detect missed >28s heartbeats and immediately
    // reconnect from lastSeenEventId while keeping the warm transcript.
    const watchZombieAfterSleep =
      ctx.watchStreamAlive &&
      ctx.lastWatchByteAt > 0 &&
      now - ctx.lastWatchByteAt >
        (forceFromNative || awayMs > 15_000 ? 20_000 : WAKE_STALE_STREAM_MS);
    if (ctx.watchedSessionId && (!ctx.watchStreamAlive || watchZombieAfterSleep) && token()) {
      // The user is back: drop the pending backoff retry, reconnect
      // now, and give the stream a fresh retry budget.
      clearWatchRetry();
      ctx.watchRetryAttempt = 0;
      startWatch(ctx.watchedSessionId, ctx.lastSeenEventId, ctx.watchedSessionTitle, {
        keepWarm: ctx.lastSeenEventId != null || ctx.activeModel.items.length > 0,
      });
    }
    // issue #46: the 5 s tick is paused while hidden; the catch-up read
    // went out first, above. (startWatch's own refresh duplicates it when
    // the stream just reconnected; the card dedupe makes that harmless.)
    void refreshWorkspaceSections();
  }
  window.__qwenNativeWake = () => {
    refreshOnWake(true);
  };
  document.addEventListener('visibilitychange', () => refreshOnWake(false));
  window.addEventListener('online', () => refreshOnWake(false));
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) refreshOnWake(false);
  });
  // #173: open a conversation known only by its id (a push deep link, a
  // search hit). The folder is not known, so the recent folders are probed
  // for it and the match is resumed, which loads the transcript in-band; if
  // none lists it the watch replays from 0 so a persisted transcript
  // rebuilds. A watch with no cursor would clear the rows and replay
  // nothing. `ready` is a promise to wait on before the switch (the deep
  // link's pending-card read).
  async function openConversationById(id, ready, hintCwd) {
    const warm = warmSessions.get(id);
    if (warm && !warm.needsResync && (warm.model.items.length > 0 || warm.lastSeenEventId != null)) {
      if (ready) await ready;
      activateWarmSession(id, { cwd: hintCwd || warm.cwd, title: warm.title, hostTerminal: true });
      return;
    }
    const known = liveRowMeta(id);
    if (known && (known.cwd || hintCwd)) {
      if (ready) await ready;
      switchToConversation(id, hintCwd || rowFolder(known), strOr(known.title, ''), {
        hostTerminal: true,
        live: !!known.live,
      });
      return;
    }
    if (typeof hintCwd === 'string' && hintCwd) {
      if (ready) await ready;
      switchToConversation(id, hintCwd, '', { hostTerminal: true });
      return;
    }
    // #172: the probe can take a folder's worth of reads, and a reader
    // who taps another conversation meanwhile has answered it. Without
    // this the probe's resume landed last and took the page back.
    const gen = ctx.switchGen;
    for (const cwd of loadRecentWorkspaces()) {
      try {
        const res = await fetch(
          '/rc/sessions?cwd=' + encodeURIComponent(cwd),
          { headers: { Authorization: 'Bearer ' + token() } },
        );
        if (gen !== ctx.switchGen) return;
        if (!res.ok) continue;
        const body = await res.json();
        if (gen !== ctx.switchGen) return;
        const s = (body.sessions || []).find((x) => x && x.sessionId === id);
        if (s) {
          if (ready) await ready;
          if (gen !== ctx.switchGen) return;
          switchToConversation(id, cwd, strOr(s.title, ''), {
            hostTerminal: true,
            live: !!s.live,
          });
          return;
        }
      } catch {
        /* unreachable workspace: keep probing */
      }
    }
    // No recent workspace listed it: replay from 0, like
    // restoreWatchedSession, so a persisted transcript rebuilds.
    if (ready) await ready;
    if (gen !== ctx.switchGen) return;
    parkCurrentSession(id);
    void startWatch(id, 0);
  }

  // #281: allow the native Android shell to focus or open a session
  // deep-linked from a notification without destroying the live WebView.
  window.__qwenOpenSession = (sessionId, _permissionId, cwd) => {
    setMoreOpen(false);
    closeListToChat();
    if (!sessionId || typeof sessionId !== 'string') {
      if (ctx.watchedSessionId) {
        void refreshPendingCards(ctx.watchedSessionId, true);
      }
      return;
    }
    if (sessionId === ctx.watchedSessionId) {
      void refreshPendingCards(sessionId, true);
      if (!ctx.watchStreamAlive && token()) {
        clearWatchRetry();
        ctx.watchRetryAttempt = 0;
        void startWatch(ctx.watchedSessionId, ctx.lastSeenEventId, ctx.watchedSessionTitle);
      }
      return;
    }
    const pinned = Promise.race([
      refreshPendingCards(sessionId, true),
      new Promise((r) => setTimeout(r, 1500)),
    ]);
    void openConversationById(sessionId, pinned, typeof cwd === 'string' ? cwd : '');
  };

  // Native Android system Back hook: closes open overlays/sheets first,
  // then flips instantly back to the previous warm conversation or opens
  // the conversation list, instead of destroying the live WebView.
  let listOpenedViaBack = false;
  if ($('h1-list')) {
    $('h1-list').addEventListener('click', () => {
      listOpenedViaBack = false;
    });
  }
  window.__qwenHandleBack = () => {
    const renameDlg = $('rename-dialog');
    if (renameDlg && renameDlg.open) {
      ctx.renameDialogSubject = null;
      renameDlg.close();
      return true;
    }
    const modelDlg = $('model-picker-dialog');
    if (modelDlg && modelDlg.open) {
      modelDlg.close();
      return true;
    }
    const ask = $('h1-ask');
    if (ask && !ask.hidden) {
      const cancel = ask.querySelector('.cancel');
      if (cancel) cancel.click();
      else ask.hidden = true;
      return true;
    }
    if (typeof ctx.artSheet === 'object' && ctx.artSheet.open) {
      closeArtSheet(true);
      return true;
    }
    for (const [id, closeBtnId] of [
      ['agents-sheet', 'agents-close'],
      ['sources-sheet', 'sources-close'],
      ['org-sheet', 'org-close'],
      ['goal-sheet', 'goal-close'],
      ['hooks-sheet', 'hooks-close'],
      ['wf-sheet', 'wf-close'],
      ['task-output-sheet', 'task-output-close'],
    ]) {
      const el = $(id);
      if (el && !el.hidden) {
        const btn = $(closeBtnId);
        if (btn) btn.click();
        else el.hidden = true;
        return true;
      }
    }
    if (!$('panel-screen').hidden) {
      closePanel(true);
      return true;
    }
    if (!$('more-screen').hidden) {
      setMoreOpen(false);
      return true;
    }
    if (!$('h1-menu').hidden) {
      closeH1Menu(true);
      return true;
    }
    if (!$('h1-sheet').hidden && !paneLayout()) {
      setSheetOpen(false);
      return true;
    }
    if (!$('stored').hidden) {
      $('stored-toggle').click();
      return true;
    }
    if (!$('h1-tools').hidden) {
      $('h1-plus').click();
      return true;
    }
    if (!$('dir-picker').hidden) {
      setDirPickerOpen(false);
      return true;
    }
    if (!$('archived-view').hidden) {
      setArchivedOpen(false);
      return true;
    }
    if (!paneLayout() && !$('list-screen').hidden) {
      if (ctx.watchedSessionId && !listOpenedViaBack) {
        closeListToChat();
        return true;
      }
      listOpenedViaBack = false;
      return false;
    }
    while (warmHistory.length > 0) {
      const prevId = warmHistory.pop();
      if (prevId && prevId !== ctx.watchedSessionId && warmSessions.has(prevId)) {
        const slot = warmSessions.get(prevId);
        if (slot && !slot.needsResync) {
          listOpenedViaBack = false;
          activateWarmSession(prevId, {
            cwd: slot.cwd,
            title: slot.title,
            hostTerminal: true,
          });
          return true;
        }
      }
    }
    if (!paneLayout() && $('list-screen').hidden) {
      listOpenedViaBack = true;
      setListOpen(true);
      return true;
    }
    return false;
  };

  // Turn-end push deep link (#40): a push notification's URL is
  // /ui/?session=<id>. The push payload is metadata-only - it carries
  // NO cwd - so the session's workspace is resolved by probing the
  // recent-workspace list (most recent first) against
  // GET /rc/sessions?cwd=. If no workspace lists the session (fresh
  // device, stale recent list), fall back to startWatch() - attaching
  // the event stream does not need a cwd, and a 401/404 surfaces in
  // the status line. Returns true synchronously when a ?session= param
  // was present and handled, so callers can SKIP restoreWatchedSession():
  // startWatch() creates a fresh AbortController without aborting a
  // prior one, so racing the two would leak a second live SSE stream.
  function handleSessionDeepLink() {
    const m = /[?&]session=([^&]+)/.exec(location.search);
    if (!m) return false;
    // Scrub immediately (like the auto-pair hash scrub, above) so the
    // session id never lingers in the URL or history. #186: before the
    // decode, so a link that cannot be decoded is scrubbed too.
    history.replaceState(history.state, '', location.pathname);
    // #186: a link mangled on its way here (a stray %, an escape cut in
    // half) makes decodeURIComponent throw, and the throw used to land in
    // authGate's catch and show the pairing gate over a token that was
    // fine. A link that cannot be read names no conversation, so the page
    // carries on as a plain load does and the caller restores the last one.
    let id = '';
    try {
      id = decodeURIComponent(m[1]);
    } catch {
      id = '';
    }
    if (!id || /[\u0000-\u001f]/.test(id)) {
      setStatus('the link named no conversation this page could read');
      return false;
    }
    // #186: a push is about something waiting, so what is pending is asked
    // for first and pinned before the transcript is fetched. The watch
    // below waits for that answer, bounded so a status read that hangs
    // does not hold the conversation back.
    ctx.deepLinkSessionId = id;
    // #187: the card is on the chat screen, so a panel screen the reload
    // would have brought back does not cover it.
    setMoreOpen(false);
    const pinned = Promise.race([
      refreshPendingCards(id, true),
      new Promise((r) => setTimeout(r, 1500)),
    ]);
    void openConversationById(id, pinned);
    return true;
  }

  // Auto-restore: if a watched session was persisted (mobile screen-off
  // discards the page), reconnect on reload.  The DOM is empty after a
  // full reload, so replay from event 0 to rebuild the transcript.
  // (visibilitychange keeps the DOM intact and tails from lastSeenEventId.)
  // #50: this window's own pointer is read first, so a reload comes back on the
  // conversation this window was looking at rather than on whichever window
  // wrote the shared record last. A window that has never picked has no
  // per-window record and falls through to the shared one, so the first load
  // on a new device still lands on the conversation the other device was on,
  // which is the mirroring that is wanted. Both records hold the same shape,
  // so one parse serves either.
  function restoreWatchedSession() {
    // #77: which record this came off is the whole question, so it is kept
    // rather than folded away. A per-window record means this window is
    // coming back to a conversation it chose, which is never a join. Only a
    // restore off the shared record can be one, and only then does it ask
    // whether a live window is already on that conversation.
    const own =
      sessionStorage.getItem(WINDOW_KEY) ||
      (history.state &&
      typeof history.state === 'object' &&
      typeof history.state[WINDOW_KEY] === 'string'
        ? history.state[WINDOW_KEY]
        : null);
    if (own && !sessionStorage.getItem(WINDOW_KEY)) {
      try {
        sessionStorage.setItem(WINDOW_KEY, own);
      } catch {
        /* ignore storage errors */
      }
    }
    const raw = own || localStorage.getItem(WATCHED_KEY);
    if (!raw) {
      // #113: a phone or browser profile with no local pointer checks
      // whether a conversation is already live on a host terminal tab or
      // watched on another device, and joins it instead of stranding the
      // user on a blank screen that would mint a second session id.
      void restoreCrossDeviceActiveSession();
      return;
    }
    try {
      const { sessionId, lastEventId, title, cwd } = JSON.parse(raw);
      if (sessionId) {
        ctx.lastSeenEventId = lastEventId ?? null;
        // issue #46: restore the workspace too, so if the from-0 replay
        // hits a resync the self-heal can re-resume without a re-tap.
        ctx.watchedSessionCwd = typeof cwd === 'string' && cwd ? cwd : null;
        startWatch(sessionId, 0, title || null);
        // #182: once the replay has rebuilt the rows, put the reader back on
        // the row they were reading rather than at the end. Armed after
        // startWatch, which drops any restore for a conversation it leaves.
        armPlaceRestore(sessionId);
        // #77: asked after startWatch, never before it, so the wait for an
        // answer is never between the reader and their transcript. The
        // answer is compared against the session this window actually came
        // up on rather than against "any answer", because a sibling on a
        // DIFFERENT conversation is the multi-window case working as
        // designed, and saying "you joined" there would be a lie.
        if (!own) {
          void askWhoIsWatching().then((busyId) => {
            if (busyId && busyId === String(sessionId)) {
              showJoinedNote(title, ctx.watchedSessionCwd);
              return;
            }
            void checkCrossDeviceActiveOnRestore(String(sessionId), title);
          });
        }
      }
    } catch {
      /* corrupt entry - ignore */
    }
  }

  async function fetchActiveServerSession() {
    if (!token()) return null;
    const rc = ctx.caps && ctx.caps.remoteControl;
    if (!rc || rc.activeSession !== true) return null;
    const r = await rcCall('/rc/sessions/active');
    if (!r.ok || !r.body || !r.body.active || !r.body.active.sessionId) {
      return null;
    }
    return r.body.active;
  }

  async function restoreCrossDeviceActiveSession() {
    const gen = ctx.switchGen;
    if (ctx.watchedSessionId !== null) return;
    const act = await fetchActiveServerSession();
    if (!act || gen !== ctx.switchGen || ctx.watchedSessionId !== null) return;
    ctx.watchedSessionCwd =
      typeof act.cwd === 'string' && act.cwd ? act.cwd : null;
    startWatch(act.sessionId, 0, null);
    showJoinedNote(
      null,
      ctx.watchedSessionCwd,
      act.source === 'host_tab'
        ? 'from a terminal on the host'
        : 'from another device',
    );
  }

  async function checkCrossDeviceActiveOnRestore(restoredId, title) {
    const act = await fetchActiveServerSession();
    if (!act || ctx.watchedSessionId !== restoredId) return;
    if (act.sessionId === restoredId) {
      if (act.source === 'host_tab' || (act.watcherCount && act.watcherCount >= 2)) {
        showJoinedNote(
          title,
          ctx.watchedSessionCwd || act.cwd,
          act.source === 'host_tab'
            ? 'from a terminal on the host'
            : 'from another device',
        );
      }
      return;
    }
    showLiveElsewhereNote(act.sessionId, act.cwd || null, act.source);
  }
  return {
    doPair,
    openConversationById,
    runAuthGate,
    setStatusDot,
  };
  });
})();
