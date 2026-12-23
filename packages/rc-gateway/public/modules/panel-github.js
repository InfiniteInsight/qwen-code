/* GitHub accounts & Clone from GitHub (#257). */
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

  register('github', function (ctx) {
  const {
    $,
    copyText,
    describeFailure,
    failureDetailLine,
    failureOf,
    joinPath,
    relativeTime,
    setStatus,
    startConversationIn,
    token,
  } = ctx;

  // #257. More > Host > GitHub: the accounts the gateway can clone with
  // (the host's gh logins, read-only, and the OAuth accounts connected
  // here, each with Forget) and Connect with GitHub, the device flow. The
  // flow's user code is shown only while its flow is pending. It is kept
  // in this one object and in the page's text, never in storage, the URL
  // or the console, and it leaves the page when the flow ends or the panel
  // closes. Polling is one chain of timeouts, so only one flow polls, and
  // a failed check is shown and tried again until the code expires.
  const GITHUB_POLL_MS = 2000;
  const GITHUB_POLL_MARGIN_MS = 5000;
  const GITHUB_REVOKE_URL = 'https://github.com/settings/applications';
  const GITHUB_FAILED_WORDS = {
    scope_missing: 'the grant did not include repo access',
    expiring_token_unsupported:
      'the client id is a GitHub App, which gives expiring tokens; use an OAuth App',
    device_flow_disabled:
      'device flow is off for this OAuth App; turn it on in the app settings on GitHub',
    incorrect_client_credentials: 'GitHub does not know this client id',
    user_lookup_failed: 'GitHub would not say whose token it was',
    store_failed: 'the gateway could not save the token',
    stopped: 'the gateway was shutting down',
    invalid_response: 'GitHub sent an answer the gateway could not use',
    invalid_login: 'GitHub named a login the gateway does not accept',
  };
  const GITHUB_REGISTER_URL = 'https://github.com/settings/applications/new';
  // gh's failure to list its logins, in words: one it could not even run
  // (ENOENT: not on the host's PATH) is said as such.
  function githubGhWords(err) {
    return /^ENOENT\b/.test(String(err || ''))
      ? 'gh is not installed on the host'
      : 'gh could not list its logins: ' + err;
  }
  // The friendly words for a GitHub error code named in a failure's
  // message (oauth/start says "GitHub device code request failed: <code>").
  function githubCodeWords(body) {
    const msg = body && typeof body.error === 'string' ? body.error : '';
    for (const code of Object.keys(GITHUB_FAILED_WORDS)) {
      if (new RegExp('\\b' + code + '\\b').test(msg)) return GITHUB_FAILED_WORDS[code];
    }
    return '';
  }
  const githubState = {
    accounts: null, // GitHubAccount[] from the last good read
    oauthConfigured: null, // null until the first read says
    configPath: '',
    ghError: '',
    loading: false,
    loadError: '',
    readSeq: 0,
    gen: 0, // bumped on every start and stop: an overtaken answer is dropped
    starting: false,
    flow: null, // { id, userCode, uri, minutes, deadline, pollErr, copyNote, timer }
    startError: '',
    ended: '', // how the last flow ended, in words
    retry: false, // the last flow did not connect: offer Start again
    confirm: '', // the login whose Forget awaits a yes
    forgetting: false,
    notice: '', // a result worth saying: connected, forgotten
    noticeRevoke: false, // the notice links the GitHub applications page
    configError: '', // why the gateway could not use its client id file
    storeError: '', // why the gateway refused its OAuth token store
    notConfiguredWhy: '', // the gateway's own 409 oauth_not_configured line
  };
  let githubSig = '';
  function githubOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(rc && rc.githubClone === true);
  }
  function githubAuth() {
    return { Authorization: 'Bearer ' + token() };
  }
  // The accounts, or null when they could not be read (githubState.loadError
  // then says why). Task 8's clone screen reads the same list.
  async function readGitHubAccounts() {
    if (!token() || !githubOn()) return null;
    const seq = ++githubState.readSeq;
    githubState.loading = true;
    renderGitHub();
    const did = 'reading the GitHub accounts';
    let res = null;
    let body = null;
    let threw = null;
    try {
      res = await fetch('/rc/github/accounts', { headers: githubAuth() });
      body = await res.json().catch(() => null);
    } catch (e) {
      threw = e;
    }
    if (seq !== githubState.readSeq) return githubState.accounts;
    githubState.loading = false;
    if (threw || !res.ok || !body || !Array.isArray(body.accounts)) {
      githubState.loadError = threw
        ? failureOf(threw, did)
        : !res.ok
          ? describeFailure(res, body, did)
          : did + ' failed: the answer had no account list';
      renderGitHub();
      return null;
    }
    githubState.loadError = '';
    githubState.accounts = body.accounts.filter(
      (a) => a && typeof a.login === 'string' && typeof a.id === 'string',
    );
    githubState.oauthConfigured = body.oauthConfigured === true;
    githubState.configPath =
      typeof body.oauthConfigPath === 'string' ? body.oauthConfigPath : '';
    githubState.ghError =
      typeof body.ghError === 'string' ? body.ghError : '';
    githubState.configError =
      typeof body.oauthConfigError === 'string' ? body.oauthConfigError : '';
    githubState.storeError =
      typeof body.oauthStoreError === 'string' ? body.oauthStoreError : '';
    renderGitHub();
    return githubState.accounts;
  }
  // Ends any flow and forgets every word about one: the code is gone from
  // the page when this returns.
  function stopGitHubFlow() {
    githubState.gen++;
    const f = githubState.flow;
    if (f && f.timer) clearTimeout(f.timer);
    githubState.flow = null;
    githubState.starting = false;
    githubState.startError = '';
    githubState.ended = '';
    githubState.retry = false;
    githubState.confirm = '';
    githubState.notice = '';
    githubState.noticeRevoke = false;
    renderGitHub();
  }
  async function connectGitHub() {
    if (!githubOn() || githubState.starting || githubState.flow) return;
    githubState.starting = true;
    githubState.startError = '';
    githubState.ended = '';
    githubState.notice = '';
    githubState.noticeRevoke = false;
    githubState.confirm = '';
    const gen = ++githubState.gen;
    renderGitHub();
    const did = 'starting the GitHub connection';
    let res = null;
    let body = null;
    let threw = null;
    try {
      res = await fetch('/rc/github/oauth/start', {
        method: 'POST',
        headers: githubAuth(),
      });
      body = await res.json().catch(() => null);
    } catch (e) {
      threw = e;
    }
    if (gen !== githubState.gen) return; // the panel closed meanwhile
    githubState.starting = false;
    if (threw) {
      githubState.startError = failureOf(threw, did);
    } else if (
      res.status === 409 &&
      body &&
      body.code === 'oauth_not_configured'
    ) {
      githubState.oauthConfigured = false;
      if (typeof body.configPath === 'string') {
        githubState.configPath = body.configPath;
      }
      githubState.notConfiguredWhy = failureDetailLine(res, body);
    } else if (
      res.status === 409 &&
      body &&
      body.code === 'oauth_store_refused'
    ) {
      githubState.oauthConfigured = false;
      githubState.storeError =
        typeof body.error === 'string' && body.error
          ? body.error
          : failureDetailLine(res, body);
    } else if (!res.ok) {
      const words = githubCodeWords(body);
      githubState.startError =
        describeFailure(res, body, did) +
        (words ? '. ' + words.charAt(0).toUpperCase() + words.slice(1) + '.' : '');
    } else if (
      !body ||
      typeof body.flowId !== 'string' ||
      typeof body.userCode !== 'string' ||
      !Number.isFinite(body.expiresIn)
    ) {
      githubState.startError =
        did + ' failed: the answer had no code to show';
    } else {
      githubState.flow = {
        id: body.flowId,
        userCode: body.userCode,
        uri:
          typeof body.verificationUri === 'string' &&
          body.verificationUri.startsWith('https://github.com/')
            ? body.verificationUri
            : 'https://github.com/login/device',
        minutes: Math.max(1, Math.round(body.expiresIn / 60)),
        deadline:
          Date.now() + body.expiresIn * 1000 + GITHUB_POLL_MARGIN_MS,
        pollErr: '',
        copyNote: '',
        timer: null,
      };
      scheduleGitHubPoll(gen);
    }
    renderGitHub();
  }
  function scheduleGitHubPoll(gen) {
    const f = githubState.flow;
    if (!f) return;
    f.timer = setTimeout(() => void pollGitHubFlow(gen), GITHUB_POLL_MS);
  }
  async function pollGitHubFlow(gen) {
    const f = githubState.flow;
    if (!f || gen !== githubState.gen) return;
    f.timer = null;
    if (Date.now() > f.deadline) {
      endGitHubFlow(gen, 'expired', null);
      return;
    }
    const did = 'checking the GitHub connection';
    let res = null;
    let body = null;
    let threw = null;
    try {
      res = await fetch(
        '/rc/github/oauth/' + encodeURIComponent(f.id),
        { headers: githubAuth() },
      );
      body = await res.json().catch(() => null);
    } catch (e) {
      threw = e;
    }
    if (gen !== githubState.gen || githubState.flow !== f) return;
    if (threw) {
      f.pollErr = failureOf(threw, did);
    } else if (
      res.status === 404 &&
      body &&
      body.code === 'flow_not_found'
    ) {
      endGitHubFlow(gen, 'lost', null);
      return;
    } else if (!res.ok) {
      f.pollErr = describeFailure(res, body, did);
    } else if (!body || typeof body.state !== 'string') {
      f.pollErr = did + ' failed: the answer had no state';
    } else if (body.state !== 'pending') {
      endGitHubFlow(gen, body.state, body);
      return;
    } else {
      f.pollErr = '';
    }
    renderGitHub();
    scheduleGitHubPoll(gen);
  }
  function endGitHubFlow(gen, how, body) {
    if (gen !== githubState.gen) return;
    const f = githubState.flow;
    if (f && f.timer) clearTimeout(f.timer);
    githubState.flow = null;
    githubState.retry = how !== 'connected';
    if (how === 'connected') {
      const who = body && typeof body.login === 'string' ? body.login : '';
      githubState.notice =
        'Connected the GitHub account' + (who ? ' ' + who : '') +
        '. Clones can use it now.';
      void readGitHubAccounts();
    } else if (how === 'denied') {
      githubState.ended =
        'GitHub says the request was denied on github.com, so nothing was connected.';
    } else if (how === 'expired') {
      githubState.ended =
        'The code expired before it was approved on GitHub, so nothing was connected.';
    } else if (how === 'lost') {
      githubState.ended =
        'The gateway no longer knows this connection (it probably restarted), so nothing was connected.';
    } else {
      const code = body && typeof body.code === 'string' ? body.code : '';
      githubState.ended =
        'The connection failed' +
        (code ? ': ' + (GITHUB_FAILED_WORDS[code] || code) : '') +
        ', so nothing was connected.';
    }
    renderGitHub();
  }
  async function copyGitHubCode() {
    const f = githubState.flow;
    if (!f) return;
    const ok = await copyText(f.userCode);
    if (githubState.flow !== f) return;
    f.copyNote = ok
      ? 'Code copied.'
      : 'Could not copy the code here. Touch and hold it to select it, then copy.';
    renderGitHub();
  }
  async function forgetGitHubAccount(login) {
    if (githubState.forgetting) return;
    githubState.forgetting = true;
    githubState.confirm = '';
    renderGitHub();
    const did = 'forgetting the GitHub account ' + login;
    let res = null;
    let body = null;
    let threw = null;
    try {
      res = await fetch(
        '/rc/github/accounts/oauth/' + encodeURIComponent(login),
        { method: 'DELETE', headers: githubAuth() },
      );
      body = await res.json().catch(() => null);
    } catch (e) {
      threw = e;
    }
    githubState.forgetting = false;
    if (threw) {
      githubState.startError = failureOf(threw, did);
    } else if (!res.ok) {
      githubState.startError = describeFailure(res, body, did);
    } else {
      githubState.startError = '';
      githubState.notice =
        'Forgot ' + login + ' on this gateway. Its token stays valid at GitHub until you revoke it there: ';
      githubState.noticeRevoke = true;
    }
    renderGitHub();
    void readGitHubAccounts();
  }
  function githubWhen(iso) {
    const t = typeof iso === 'string' ? relativeTime(iso) : '';
    return t ? 'connected ' + t : 'connected';
  }
  function githubLink(cls, href, text) {
    const a = document.createElement('a');
    if (cls) a.className = cls;
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = text;
    return a;
  }
  function githubBtn(id, text, label) {
    const b = document.createElement('button');
    b.type = 'button';
    if (id) b.id = id;
    b.textContent = text;
    if (label) b.setAttribute('aria-label', label);
    return b;
  }
  function renderGitHub() {
    const st = githubState;
    const f = st.flow;
    const accounts = st.accounts || [];
    // What the panel is drawn from; the poll redraws only on a change,
    // so a button being pressed is not replaced under the finger.
    const sig = JSON.stringify([
      accounts.map((a) => [a.id, a.source, a.login, a.connectedAt, a.error]),
      st.accounts === null,
      st.oauthConfigured,
      st.configPath,
      st.ghError,
      st.loading,
      st.loadError,
      st.starting,
      f && [f.id, f.userCode, f.uri, f.minutes, f.pollErr, f.copyNote],
      st.startError,
      st.ended,
      st.retry,
      st.confirm,
      st.forgetting,
      st.notice,
      st.noticeRevoke,
      st.configError,
      st.storeError,
      st.notConfiguredWhy,
    ]);
    if (sig === githubSig) return;
    githubSig = sig;
    const had = document.activeElement;
    const focusId =
      had && had.id && $('panel-github').contains(had) ? had.id : '';

    // The note: problems first, then what just happened.
    const note = $('github-note');
    note.textContent = '';
    const say = (text, warn, link) => {
      const p = document.createElement('p');
      if (warn) p.className = 'gh-warn';
      p.append(text);
      if (link) p.append(link);
      note.append(p);
    };
    if (st.loadError) say(st.loadError, true);
    if (st.ghError) say(githubGhWords(st.ghError), true);
    if (st.startError) say(st.startError, true);
    if (st.ended) say(st.ended, true);
    if (st.notice) {
      say(
        st.notice,
        false,
        st.noticeRevoke
          ? githubLink('', GITHUB_REVOKE_URL, 'github.com/settings/applications')
          : null,
      );
    }
    note.hidden = note.childElementCount === 0;

    // The accounts.
    const box = $('github-accounts');
    box.textContent = '';
    for (const a of accounts) {
      const el = document.createElement('div');
      el.className = 'gh-entry';
      el.dataset.account = a.id;
      const text = document.createElement('div');
      text.className = 'gh-text';
      const lines = [
        ['gh-login', a.login],
        [
          'gh-how',
          a.source === 'gh' ? 'gh on this host' : githubWhen(a.connectedAt),
        ],
      ];
      if (typeof a.error === 'string' && a.error) {
        lines.push(['gh-err', 'problem: ' + a.error]);
      }
      for (const [cls, v] of lines) {
        const d = document.createElement('span');
        d.className = cls;
        d.textContent = v;
        text.append(d);
      }
      el.append(text);
      if (a.source === 'oauth') {
        const b = githubBtn('', 'Forget', 'Forget ' + a.login);
        b.className = 'gh-forget';
        b.dataset.login = a.login;
        b.disabled = st.forgetting;
        el.append(b);
      }
      box.append(el);
    }
    const empty = $('github-empty');
    const emptyText = st.loading && st.accounts === null
      ? 'Reading the GitHub accounts…'
      : st.accounts !== null && accounts.length === 0
        ? 'No GitHub accounts yet. Connect one below, or log in with gh on the host.'
        : '';
    empty.textContent = emptyText;
    empty.hidden = emptyText === '';

    // Forget's question.
    const conf = $('github-confirm');
    conf.textContent = '';
    conf.hidden = !st.confirm;
    if (st.confirm) {
      const q = document.createElement('p');
      q.textContent =
        'Forget ' + st.confirm + ' on this gateway? Clones with this account will stop working until you connect it again.';
      const acts = document.createElement('div');
      acts.className = 'gh-actions';
      const yes = githubBtn('github-forget-yes', 'Forget ' + st.confirm);
      yes.dataset.login = st.confirm;
      acts.append(yes, githubBtn('github-forget-no', 'Keep it'));
      conf.append(q, acts);
    }

    // Connect, or why it cannot.
    const conn = $('github-connect');
    conn.textContent = '';
    const line = (text, warn) => {
      const p = document.createElement('p');
      if (warn) p.className = 'gh-warn';
      p.append(...(Array.isArray(text) ? text : [text]));
      conn.append(p);
      return p;
    };
    if (st.storeError) {
      line(
        'Connect with GitHub is off: the gateway refused its OAuth token store. gh logins on the host still work.',
      );
      line(st.storeError, true);
      line('Fix that, then restart the gateway.');
    } else if (st.oauthConfigured === false) {
      line(
        'OAuth is not set up on this gateway. Register a GitHub OAuth App with device flow on, then put its client ID in ' +
          st.configPath +
          '.',
      );
      const shape = document.createElement('code');
      shape.textContent = '{"clientId": "<your app\'s client ID>"}';
      line(['The file holds ', shape, '.']);
      line([
        'Register the app at ',
        githubLink('', GITHUB_REGISTER_URL, 'github.com/settings/applications/new'),
      ]).id = 'github-register';
      line('Then restart the gateway: it reads the file only when it starts.');
      if (st.configError) {
        line('The gateway could not use the file it has: ' + st.configError, true);
      }
      if (st.notConfiguredWhy) line(st.notConfiguredWhy, true);
    } else {
      const b = githubBtn(
        'github-connect-btn',
        st.starting
          ? 'Asking GitHub…'
          : f
            ? 'Waiting for GitHub…'
            : st.retry
              ? 'Start again'
              : 'Connect with GitHub',
      );
      b.disabled = st.starting || !!f;
      conn.append(b);
    }

    // The code, while the flow is pending: the only place it is drawn.
    const flow = $('github-flow');
    flow.textContent = '';
    flow.hidden = !f;
    if (f) {
      const lead = document.createElement('div');
      lead.textContent = 'On github.com, enter this code:';
      const code = document.createElement('div');
      code.id = 'github-code';
      code.className = 'gh-code';
      code.textContent = f.userCode;
      const acts = document.createElement('div');
      acts.className = 'gh-actions';
      acts.append(
        githubBtn('github-copy', 'Copy code'),
        githubLink('gh-open', f.uri, 'Open github.com/login/device'),
      );
      acts.lastChild.id = 'github-open';
      const sub = document.createElement('div');
      sub.className = 'gh-sub';
      sub.textContent =
        'Waiting for you to approve it on GitHub. The code works for ' +
        f.minutes +
        ' min. This page checks every 2 s.';
      flow.append(lead, code, acts, sub);
      if (f.copyNote) {
        const c = document.createElement('div');
        c.className = 'gh-sub';
        c.id = 'github-copy-note';
        c.textContent = f.copyNote;
        flow.append(c);
      }
      if (f.pollErr) {
        const e = document.createElement('div');
        e.className = 'gh-warn';
        e.textContent = f.pollErr + '. Still trying.';
        flow.append(e);
      }
    }
    if (focusId) {
      const again = document.getElementById(focusId);
      if (again && again !== document.activeElement && !again.disabled) {
        again.focus({ preventScroll: true });
      }
    }
  }
  $('panel-github').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    if (b.id === 'github-connect-btn') void connectGitHub();
    else if (b.id === 'github-copy') void copyGitHubCode();
    else if (b.classList.contains('gh-forget')) {
      githubState.confirm = b.dataset.login;
      renderGitHub();
      const yes = $('github-forget-yes');
      if (yes) yes.focus({ preventScroll: true });
    } else if (b.id === 'github-forget-no') {
      githubState.confirm = '';
      renderGitHub();
    } else if (b.id === 'github-forget-yes') {
      void forgetGitHubAccount(b.dataset.login);
    }
  });


  // ---- Clone from GitHub (#257) ----------------------------------------
  // The screen behind the folder screen's Clone from GitHub. It asks the
  // gateway to clone a repo (POST /rc/github/clone), follows the job once
  // a second (GET /rc/github/clone/:id), and when git is done either
  // starts the conversation in the clone at once (the repo brings
  // nothing: hasFindings === false) or lists what it brings and asks.
  // A done job that does not say hasFindings, or one whose inspection
  // failed, is asked about too. The repo's text and the gateway's are
  // only ever set as text. No token is on this page: the gateway holds
  // them, and the page names an account only by its id.
  const GH_LAST_ACCOUNT_KEY = 'rc.github.lastAccount';
  const GH_SEARCH_MS = 300;
  const GH_POLL_MS = 1000;
  const GH_ORG_LINE =
    'Repos of an organisation that has not approved this app are not listed; use a gh login for those.';
  // What a refused clone means, in words, by the gateway's code. The
  // describeFailure line (code, HTTP status, the gateway's own message)
  // follows it, so the cause is named twice over.
  const GH_REFUSALS = {
    invalid_repo:
      'That is not a GitHub repo name. Use owner/name or a github.com link.',
    dest_not_absolute:
      'The folder must be an absolute path on the host, one that starts with /.',
    dest_parent_missing:
      'The folder to clone into has no parent folder on the host, so nothing was cloned. Pick another folder.',
    dest_not_empty:
      'That folder already has files in it, so nothing was cloned. Pick another folder, or change the name.',
    dest_not_directory:
      'Something that is not a folder is already at that path, so nothing was cloned. Pick another folder.',
    too_many_clones:
      'The host is already running as many clones as it allows, so nothing was cloned. Wait for one to finish, then try again.',
    clone_refused:
      'The gateway would not start the clone (it may be shutting down), so nothing was cloned.',
    account_not_found:
      'The gateway no longer has that GitHub account. Choose another, or connect it again under More, Host, GitHub.',
  };
  const ghc = {
    gen: 0, // bumped on every start, close and reset: an overtaken answer is dropped
    phase: 'form', // form | sending | running | ask | starting | ended
    job: null, // { id, repo, dest } while a clone is followed
    repo: '', // owner/name chosen
    destParent: '', // a folder picked with Pick another folder; '' = <home>/projects
    destTyped: false, // the destination was typed: a new repo does not rewrite it
    home: '', // the host's home folder, once read
    searchSeq: 0,
    searchTimer: null,
    pollTimer: null,
    destSeq: 0,
    picking: false,
    pending: null, // { jobId, repo, dest, account }: see ghcSavePending
    resumeWhy: '', // why the screen opened on its own (Start here on a pending clone)
  };
  // The clone the owner has not answered yet: kept from its 202 until
  // Start or Cancel on its question, or until its failure was seen and
  // left, so leaving the screen or reloading the page cannot skip the
  // question. Ids and paths only, never findings or git's lines.
  const GH_PENDING_KEY = 'rc.github.pendingClone';
  function ghcSavePending(p) {
    ghc.pending = p;
    try {
      sessionStorage.setItem(GH_PENDING_KEY, JSON.stringify(p));
    } catch {
      /* unavailable: kept in memory for this page only */
    }
  }
  function ghcClearPending() {
    ghc.pending = null;
    try {
      sessionStorage.removeItem(GH_PENDING_KEY);
    } catch {
      /* unavailable: nothing was stored */
    }
  }
  function ghcLoadPending() {
    if (ghc.pending) return ghc.pending;
    let p = null;
    try {
      p = JSON.parse(sessionStorage.getItem(GH_PENDING_KEY) || 'null');
    } catch {
      p = null;
    }
    if (
      !p ||
      typeof p !== 'object' ||
      typeof p.jobId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(p.jobId) ||
      typeof p.dest !== 'string' ||
      !p.dest.startsWith('/') ||
      !ghcParseRepo(p.repo)
    ) {
      return null;
    }
    ghc.pending = {
      jobId: p.jobId,
      repo: ghcParseRepo(p.repo),
      dest: p.dest,
      account: typeof p.account === 'string' ? p.account : '',
    };
    return ghc.pending;
  }
  // An absolute path with `.`, `..`, repeated and trailing slashes
  // resolved, or '' for anything else.
  function ghcNormPath(p) {
    if (typeof p !== 'string' || !p.startsWith('/')) return '';
    const out = [];
    for (const part of p.split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..') out.pop();
      else out.push(part);
    }
    return '/' + out.join('/');
  }
  const GH_NOT_ASKED = 'This folder is a clone you have not been asked about yet.';
  const GH_FULL_PATH =
    'Type the full path, starting with /, while a clone is waiting to be asked about.';
  // Start here in the folder screen, aimed at a pending clone's folder or
  // one inside it: open that clone's question instead, and say why.
  // True when it did, so the caller starts nothing.
  function ghcPendingCovers(path) {
    const p = ghcLoadPending();
    // A relative path is resolved on the host (the gateway's folder,
    // usually home), which may well be the clone: refused while one waits.
    if (p && typeof path === 'string' && path !== '' && !path.startsWith('/')) {
      // In its own line too: the field's change event browses the
      // relative path and its failure takes the status line.
      const note = $('new-session-note');
      note.textContent = GH_FULL_PATH;
      note.hidden = false;
      setStatus(GH_FULL_PATH);
      return true;
    }
    const want = ghcNormPath(path);
    const dest = p ? ghcNormPath(p.dest) : '';
    if (!want || !dest || dest === '/') return false;
    if (want !== dest && !want.startsWith(dest + '/')) return false;
    setStatus(GH_NOT_ASKED);
    setGhCloneOpen(true);
    ghc.resumeWhy = GH_NOT_ASKED;
    const box = $('gh-run');
    if (!$('gh-run').hidden && box) {
      const old = $('gh-why');
      if (old) old.remove();
      const why = document.createElement('p');
      why.className = 'ghc-warn';
      why.id = 'gh-why';
      why.textContent = GH_NOT_ASKED;
      box.prepend(why);
    }
    return true;
  }
  // What leaving the screen says about a clone not yet answered.
  const GH_COME_BACK =
    'Open New conversation, then Clone from GitHub, to see what it brings before starting.';
  function ghcLastAccount() {
    try {
      const v = localStorage.getItem(GH_LAST_ACCOUNT_KEY);
      return typeof v === 'string' ? v : '';
    } catch {
      return '';
    }
  }
  function ghcRememberAccount(id) {
    try {
      localStorage.setItem(GH_LAST_ACCOUNT_KEY, id);
    } catch {
      /* unavailable: the next open picks the first account */
    }
  }
  // owner/name from owner/name or a github.com link, else ''. Only fills
  // the box: the gateway checks the repo again.
  function ghcParseRepo(text) {
    let p = String(text || '').trim();
    if (p.startsWith('https://github.com/')) p = p.slice('https://github.com/'.length);
    else if (p.startsWith('git@github.com:')) p = p.slice('git@github.com:'.length);
    if (p.endsWith('/')) p = p.slice(0, -1);
    if (p.endsWith('.git')) p = p.slice(0, -4);
    const parts = p.split('/');
    if (parts.length !== 2) return '';
    const [owner, name] = parts;
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) return '';
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(name) || name === '.' || name === '..') return '';
    return owner + '/' + name;
  }
  function ghcName(repo) {
    const i = String(repo).indexOf('/');
    return i < 0 ? '' : repo.slice(i + 1);
  }
  // The one panel of the screen showing: the form, the run, the question
  // or the end.
  function ghcView(phase) {
    ghc.phase = phase;
    $('gh-form').hidden = !(phase === 'form' || phase === 'sending');
    $('gh-run').hidden = !(phase === 'running' || phase === 'starting');
    $('gh-ask').hidden = phase !== 'ask';
    $('gh-end').hidden = phase !== 'ended';
    const scroller = $('gh-clone').querySelector('.scr-body');
    if (scroller) scroller.scrollTop = 0;
  }
  function ghcSetNote(el, text, cls) {
    el.textContent = '';
    el.className = cls || '';
    el.hidden = !text;
    if (text) el.textContent = text;
  }
  // A refusal: the words, then the failure line in smaller type.
  function ghcSetRefusal(el, words, detail) {
    el.textContent = '';
    el.hidden = false;
    if (words) {
      el.append(words);
      const d = document.createElement('span');
      d.className = 'ghc-detail';
      d.textContent = detail;
      el.append(d);
    } else {
      el.textContent = detail;
    }
  }
  function ghcReset() {
    ghc.resumeWhy = '';
    ghc.gen++;
    clearTimeout(ghc.searchTimer);
    clearTimeout(ghc.pollTimer);
    ghc.searchSeq++;
    ghc.destSeq++;
    ghc.job = null;
    ghc.repo = '';
    ghc.destParent = '';
    ghc.destTyped = false;
    ghc.picking = false;
    $('gh-pick-bar').hidden = true;
    $('gh-search').value = '';
    $('gh-dest').value = '';
    $('gh-repos').textContent = '';
    ghcSetNote($('gh-chosen'), '');
    ghcSetNote($('gh-account-note'), '');
    ghcSetNote($('gh-dest-note'), '');
    ghcSetNote($('gh-clone-note'), '');
    ghcSetNote($('gh-org'), '');
    $('gh-go').disabled = false;
    $('gh-go').textContent = 'Clone';
    ghcView('form');
  }
  async function ghcResumeFromGateway(gen) {
    try {
      const res = await fetch('/rc/github/clone', {
        headers: githubAuth(),
      });
      if (!res.ok) return;
      const body = await res.json().catch(() => null);
      if (gen !== ghc.gen || $('gh-clone').hidden) return;
      if (ghc.phase !== 'form' || ghc.repo || ghc.destTyped) return;
      const list = body && Array.isArray(body.pending) ? body.pending : [];
      if (!list.length) return;
      const first = list[0];
      if (!first || typeof first.dest !== 'string') return;
      if (first.state === 'running' && typeof first.jobId === 'string') {
        const p = {
          jobId: first.jobId,
          repo: ghcText(first.repo),
          dest: first.dest,
          account: ghcText(first.account),
        };
        ghcSavePending(p);
        ghcResume(p);
      } else {
        ghcShowAsk(first);
      }
    } catch {
      // Gateway list is best-effort; POST /session still enforces 409.
    }
  }
  function setGhCloneOpen(open, refocus) {
    const scr = $('gh-clone');
    if (scr.hidden === !open) return;
    if (open) {
      ghcReset();
      scr.hidden = false;
      $('gh-back').focus({ preventScroll: true });
      const pending = ghcLoadPending();
      if (pending) {
        ghcResume(pending);
        return;
      }
      const gen = ghc.gen;
      void ghcLoadAccounts();
      void ghcHome().then(() => ghcSyncDest());
      void ghcResumeFromGateway(gen);
      return;
    }
    const phase = ghc.phase;
    const job = ghc.job;
    ghc.gen++;
    clearTimeout(ghc.searchTimer);
    clearTimeout(ghc.pollTimer);
    ghc.searchSeq++;
    scr.hidden = true;
    // Leaving does not stop a clone, and does not start a conversation.
    if (phase === 'running' && job) {
      setStatus(
        'The clone of ' + job.repo + ' keeps running on the host, into ' + job.dest +
          '. No conversation starts there until you ask. ' + GH_COME_BACK,
      );
    } else if (phase === 'ask' && job) {
      setStatus('The clone stays at ' + job.dest + '. Nothing was started. ' + GH_COME_BACK);
    } else if (phase === 'ended') {
      // Its end was seen: a failure or a lost job is not asked about again.
      ghcClearPending();
    }
    if (refocus && !$('dir-picker').hidden) {
      $('gh-clone-open').focus({ preventScroll: true });
    }
  }
  // The list (and the folder screen over it) shut: so does this one, and
  // a folder pick in progress is over.
  function ghcListClosed() {
    ghc.picking = false;
    $('gh-pick-bar').hidden = true;
    setGhCloneOpen(false);
  }
  // The accounts: the last one used when the gateway still lists it, else
  // the first.
  async function ghcLoadAccounts() {
    const gen = ghc.gen;
    const note = $('gh-account-note');
    const sel = $('gh-account');
    ghcSetNote(note, 'Reading the GitHub accounts…');
    const list = await readGitHubAccounts();
    if (gen !== ghc.gen || $('gh-clone').hidden) return;
    sel.textContent = '';
    if (!list) {
      ghcSetNote(
        note,
        githubState.loadError || 'The GitHub accounts could not be read.',
        'ghc-warn',
      );
      $('gh-go').disabled = true;
      return;
    }
    if (list.length === 0) {
      ghcSetNote(
        note,
        'No GitHub accounts yet. Connect one under More, Host, GitHub, or log in with gh on the host.' +
          (githubState.ghError ? ' ' + githubGhWords(githubState.ghError) + '.' : ''),
        'ghc-warn',
      );
      $('gh-go').disabled = true;
      return;
    }
    for (const a of list) {
      const o = document.createElement('option');
      o.value = a.id;
      o.textContent =
        a.login + (a.source === 'gh' ? ' (gh on this host)' : ' (connected)');
      sel.append(o);
    }
    const stored = ghcLastAccount();
    sel.value = list.some((a) => a.id === stored) ? stored : list[0].id;
    $('gh-go').disabled = false;
    ghcAccountChanged(false);
  }
  function ghcAccountChanged(remember) {
    const id = $('gh-account').value;
    const a = (githubState.accounts || []).find((x) => x.id === id);
    if (remember && id) ghcRememberAccount(id);
    ghcSetNote($('gh-org'), a && a.source === 'oauth' ? GH_ORG_LINE : '');
    const problem =
      a && typeof a.error === 'string' && a.error
        ? a.login + ' is listed as failing by gh (' + a.error + '); a clone with it may fail.'
        : a && a.source === 'gh' && githubState.ghError
          ? githubGhWords(githubState.ghError) + '.'
          : '';
    ghcSetNote($('gh-account-note'), problem, 'ghc-warn');
    if (!ghcParseRepo($('gh-search').value)) {
      void ghcSearch($('gh-search').value.trim());
    }
  }
  async function ghcSearch(q) {
    const account = $('gh-account').value;
    if (!account) return;
    const seq = ++ghc.searchSeq;
    const gen = ghc.gen;
    const box = $('gh-repos');
    if (!box.firstChild) box.textContent = 'Searching…';
    const did = 'searching GitHub repos';
    let res = null;
    let body = null;
    let threw = null;
    try {
      res = await fetch(
        '/rc/github/repos?account=' + encodeURIComponent(account) + '&q=' + encodeURIComponent(q),
        { headers: githubAuth() },
      );
      body = await res.json().catch(() => null);
    } catch (e) {
      threw = e;
    }
    if (seq !== ghc.searchSeq || gen !== ghc.gen) return;
    box.textContent = '';
    const say = (text) => {
      const d = document.createElement('div');
      d.textContent = text;
      box.append(d);
    };
    if (threw) return say(failureOf(threw, did));
    if (!res.ok) return say(describeFailure(res, body, did));
    if (!body || !Array.isArray(body.repos)) {
      return say(did + ' failed: the answer had no repo list');
    }
    for (const r of body.repos) {
      if (!r || typeof r.fullName !== 'string') continue;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ghc-repo';
      b.dataset.repo = r.fullName;
      b.setAttribute('aria-pressed', String(r.fullName === ghc.repo));
      const n = document.createElement('span');
      n.className = 'ghc-repo-name';
      n.textContent = r.fullName;
      const m = document.createElement('span');
      m.className = 'ghc-repo-meta';
      const pushed =
        typeof r.pushedAt === 'string' && r.pushedAt
          ? 'pushed ' + (relativeTime(r.pushedAt) || r.pushedAt)
          : 'never pushed';
      m.textContent = (r.private ? 'private' : 'public') + ', ' + pushed;
      b.append(n, m);
      if (typeof r.description === 'string' && r.description) {
        const d = document.createElement('span');
        d.className = 'ghc-repo-desc';
        d.textContent = r.description;
        b.append(d);
      }
      box.append(b);
    }
    if (!box.firstChild) {
      say(
        q
          ? 'No repo of this account has "' + q + '" in its name. You can still paste owner/name or a github.com link.'
          : 'This account lists no repos. You can still paste owner/name or a github.com link.',
      );
    } else if (body.truncated === true) {
      say('More repos match than are shown. Type more of the name to narrow the list.');
    }
  }
  function ghcChoose(repo) {
    ghc.repo = repo;
    ghcSetNote($('gh-chosen'), repo ? 'Selected repo: ' + repo : '');
    for (const b of $('gh-repos').querySelectorAll('button.ghc-repo')) {
      b.setAttribute('aria-pressed', String(b.dataset.repo === repo));
    }
    ghcSetNote($('gh-clone-note'), '');
    void ghcSyncDest();
  }
  // The host's home folder: the one the gateway reports, else the one the
  // folder browser opens at (GET /rc/fs with no path, as the folder screen
  // asks at boot). '' when neither is known, with the cause in the note
  // under the destination.
  async function ghcHome() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    const known = rc && typeof rc.homeDir === 'string' ? rc.homeDir.replace(/\/+$/, '') : '';
    if (known) return known;
    if (ghc.home) return ghc.home;
    const gen = ghc.gen;
    const did = 'reading the host\'s home folder';
    let res = null;
    let body = null;
    let threw = null;
    try {
      res = await fetch('/rc/fs', { headers: githubAuth() });
      body = await res.json().catch(() => null);
    } catch (e) {
      threw = e;
    }
    if (threw || !res.ok || !body || typeof body.path !== 'string' || !body.path.startsWith('/')) {
      if (gen === ghc.gen) {
        ghcSetNote(
          $('gh-dest-note'),
          (threw
            ? failureOf(threw, did)
            : !res.ok
              ? describeFailure(res, body, did)
              : did + ' failed: the answer had no path') +
            '. Type the full path of the folder to clone into.',
          'ghc-warn',
        );
      }
      return '';
    }
    ghc.home = body.path.replace(/\/+$/, '') || '/';
    if (gen === ghc.gen) ghcSetNote($('gh-dest-note'), '');
    return ghc.home;
  }
  // The destination field: <home>/projects/<name>, or <picked folder>/<name>,
  // until the reader types one. Always absolute: a ~ never goes out.
  async function ghcSyncDest() {
    if (ghc.destTyped || !ghc.repo) return;
    const name = ghcName(ghc.repo);
    const gen = ghc.gen;
    const seq = ++ghc.destSeq;
    let parent = ghc.destParent;
    if (!parent) {
      const home = await ghcHome();
      if (!home) return;
      parent = joinPath(home, 'projects');
    }
    if (gen !== ghc.gen || seq !== ghc.destSeq || ghc.destTyped) return;
    $('gh-dest').value = joinPath(parent, name);
  }
  // Clone: checks, then POST. The answer is a job to follow or a refusal
  // said in words.
  async function ghcClone() {
    if (ghc.phase !== 'form') return;
    const note = $('gh-clone-note');
    ghcSetNote(note, '');
    // Taken before anything is awaited: a second tap finds the form busy.
    ghc.phase = 'sending';
    $('gh-go').disabled = true;
    $('gh-go').textContent = 'Starting the clone…';
    const gen = ghc.gen;
    const settle = (text, cls) => {
      ghc.phase = 'form';
      $('gh-go').disabled = false;
      $('gh-go').textContent = 'Clone';
      ghcSetNote(note, text, cls || 'ghc-warn');
    };
    const account = $('gh-account').value;
    const repo = ghc.repo || ghcParseRepo($('gh-search').value);
    if (!account) return settle('Choose a GitHub account first.');
    if (!repo) {
      return settle(
        'Choose a repo first: tap one in the list, or paste owner/name or a github.com link.',
      );
    }
    let dest = $('gh-dest').value.trim();
    if (dest === '~' || dest.startsWith('~/')) {
      const home = await ghcHome();
      if (gen !== ghc.gen) return;
      if (!home) {
        return settle(
          'The host\'s home folder is not known, so ~ cannot be expanded. Type the full path, starting with /.',
        );
      }
      dest = joinPath(home, dest.slice(2));
      $('gh-dest').value = dest;
    }
    if (!dest) {
      return settle('Say where to put the clone: an absolute path on the host.');
    }
    const did = 'cloning ' + repo;
    let res = null;
    let body = null;
    let threw = null;
    try {
      res = await fetch('/rc/github/clone', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, githubAuth()),
        body: JSON.stringify({ account, repo, dest }),
      });
      body = await res.json().catch(() => null);
    } catch (e) {
      threw = e;
    }
    if (gen !== ghc.gen) {
      // The screen was left while the gateway was answering.
      if (res && res.status === 202) {
        if (body && typeof body.jobId === 'string') {
          ghcSavePending({ jobId: body.jobId, repo, dest, account });
        }
        setStatus('The clone of ' + repo + ' started on the host, into ' + dest + '. ' + GH_COME_BACK);
      }
      return;
    }
    if (threw) return settle(failureOf(threw, did));
    if (!res.ok) {
      settle('');
      const code = body && typeof body.code === 'string' ? body.code : '';
      return ghcSetRefusal(note, GH_REFUSALS[code] || '', describeFailure(res, body, did));
    }
    if (!body || typeof body.jobId !== 'string') {
      return settle(did + ' failed: the answer had no job to follow');
    }
    settle('');
    ghcRememberAccount(account);
    ghcSavePending({ jobId: body.jobId, repo, dest, account });
    ghc.job = { id: body.jobId, repo, dest };
    ghcRenderRun(
      'Cloning ' + repo + ' into ' + dest,
      typeof body.warning === 'string' ? body.warning : '',
    );
    ghcView('running');
    const pgen = ++ghc.gen;
    void ghcPoll(pgen);
  }
  function ghcRenderRun(head, warning) {
    const box = $('gh-run');
    box.textContent = '';
    const add = (cls, id, text) => {
      const p = document.createElement('p');
      if (cls) p.className = cls;
      if (id) p.id = id;
      p.textContent = text;
      box.append(p);
    };
    add('', 'gh-run-head', head);
    add('ghc-line', 'gh-run-line', 'Waiting for git to say something…');
    add('ghc-note', '', 'The clone keeps running on the host if you leave this screen.');
    if (warning) add('ghc-warn', 'gh-run-warn', warning);
    add('ghc-warn', 'gh-run-poll', '');
    $('gh-run-poll').hidden = true;
  }
  function ghcRunPollNote(text) {
    const el = $('gh-run-poll');
    if (!el) return;
    el.textContent = text;
    el.hidden = !text;
  }
  // One loop per started clone: gen says whose it is, and a close, a reset
  // or a newer start drops it.
  async function ghcPoll(pgen) {
    const job = ghc.job;
    if (pgen !== ghc.gen || !job) return;
    ghc.pollTimer = null;
    const did = 'checking the clone of ' + job.repo;
    let res = null;
    let body = null;
    let threw = null;
    try {
      res = await fetch('/rc/github/clone/' + encodeURIComponent(job.id), {
        headers: githubAuth(),
      });
      body = await res.json().catch(() => null);
    } catch (e) {
      threw = e;
    }
    if (pgen !== ghc.gen || ghc.job !== job) return;
    if (threw) {
      ghcRunPollNote(failureOf(threw, did) + '. Still trying.');
    } else if (res.status === 404 && body && body.code === 'job_not_found') {
      ghcClearPending();
      return ghcEnd(
        [
          ['', 'The gateway no longer knows this clone (it probably restarted), so how it ended is unknown.'],
          ['', 'Check the folder ' + job.dest + ' on the host.'],
          [
            'ghc-warn',
            'If the clone finished with repo settings, hooks or agents, starting a conversation there will still list them and ask first.',
          ],
        ],
        [['gh-retry', 'Try again', ghcRetry]],
      );
    } else if (!res.ok) {
      ghcRunPollNote(describeFailure(res, body, did) + '. Still trying.');
    } else if (!body || typeof body.state !== 'string') {
      ghcRunPollNote(did + ' failed: the answer had no state. Still trying.');
    } else if (body.state === 'done') {
      return ghcDone(Object.assign({}, body, { repo: body.repo || job.repo, dest: body.dest || job.dest }));
    } else if (body.state === 'failed') {
      return ghcFailed(body, job);
    } else {
      ghcRunPollNote('');
      const lines = Array.isArray(body.lines) ? body.lines : [];
      const last = lines.length ? String(lines[lines.length - 1]) : '';
      const el = $('gh-run-line');
      const want = last || 'Waiting for git to say something…';
      if (el && el.textContent !== want) el.textContent = want;
    }
    ghc.pollTimer = setTimeout(() => void ghcPoll(pgen), GH_POLL_MS);
  }
  // The end view: each line is [class, text]; each button [id, label, fn].
  function ghcEnd(lines, buttons) {
    clearTimeout(ghc.pollTimer);
    const box = $('gh-end');
    box.textContent = '';
    if (ghc.resumeWhy) lines = [['ghc-warn', ghc.resumeWhy], ...lines];
    for (const [cls, text] of lines) {
      const p = document.createElement('p');
      if (cls) p.className = cls;
      p.textContent = text;
      box.append(p);
    }
    if (buttons.length) {
      const acts = document.createElement('div');
      acts.className = 'ghc-actions';
      for (const [id, label, fn] of buttons) {
        const b = document.createElement('button');
        b.type = 'button';
        b.id = id;
        b.textContent = label;
        b.onclick = fn;
        acts.append(b);
      }
      box.append(acts);
    }
    ghcView('ended');
    const first = box.querySelector('button');
    if (first) first.focus({ preventScroll: true });
  }
  // Back to the form, with the repo and the folder as they were.
  function ghcRetry() {
    ghcClearPending();
    ghc.job = null;
    ghc.gen++;
    ghcSetNote($('gh-clone-note'), '');
    ghcView('form');
  }
  function ghcFailed(st, job) {
    const lines = [['', 'The clone failed: ' + job.repo + '.']];
    if (Number.isFinite(st.exitCode)) {
      lines.push(['', 'git failed with exit code ' + st.exitCode + '.']);
    }
    const err = typeof st.error === 'string' ? st.error : '';
    if (err) lines.push(['ghc-line', err]);
    const out = Array.isArray(st.lines) ? st.lines : [];
    const last = out.length ? String(out[out.length - 1]) : '';
    if (last && !err.includes(last)) {
      lines.push(['ghc-line', 'Last line from git: ' + last]);
    }
    // The gateway refuses redirects on purpose (the token must not
    // follow one), so a renamed or moved repo fails like this.
    const said = [err, ...out.map(String)].join('\n');
    if (/\b30[12]\b|redirect|repository not found/i.test(said)) {
      lines.push(['', 'The repo may have been renamed or moved; search for it by its current name.']);
    }
    ghcEnd(lines, [['gh-retry', 'Try again', ghcRetry]]);
  }
  // git is done. Nothing to ask about: start. Anything else (findings, a
  // failed inspection, or an answer that does not say): ask first.
  function ghcDone(st) {
    // Only a plain "nothing to ask" starts at once: an error (the
    // inspection failed) asks too, whatever hasFindings says.
    if (st.hasFindings === false && !st.error) {
      void ghcStartIn(st.repo, st.dest, st.gitLfsSkipped === true);
      return;
    }
    ghcShowAsk(st);
  }
  // The categories a clone's findings can hold, each with its heading and
  // how an item reads as [name, value]. A category not listed here is
  // still shown, under its own key.
  const GH_FINDING_CATS = [
    ['hooks', 'Hooks', (i) => [i.event, i.command]],
    ['mcpServers', 'MCP servers', (i) => [i.name, i.command || i.url]],
    ['lspServers', 'LSP servers (.lsp.json)', (i) => [i.name, i.command || i.url]],
    ['commands', 'Commands', (i) => [i.key, i.value]],
    ['approval', 'Approval settings', (i) => [i.key, i.value]],
    ['credentials', 'Credentials and model endpoints', (i) => [i.key, i.value]],
    ['dataSinks', 'Data sent elsewhere', (i) => [i.key, i.value]],
    [
      'envFiles',
      '.env files',
      (i) => [
        i.file,
        typeof i.unreadable === 'string' && i.unreadable
          ? 'could not be read: ' + i.unreadable
          : Array.isArray(i.keys) && i.keys.length
            ? 'sets ' + i.keys.join(', ')
            : '',
      ],
    ],
    ['otherSettings', 'Other settings', (i) => [i.key, i.value]],
    [
      'projectExtensions',
      'Project agents, skills and commands',
      (i) => [i.file, typeof i.note === 'string' ? i.note : ''],
    ],
  ];
  function ghcText(v) {
    return typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v);
  }
  // An item of a category the page has no reader for: a string is its own
  // name; an object is read by the usual field names.
  function ghcGenericItem(i) {
    if (typeof i === 'string') return [i, ''];
    if (!i || typeof i !== 'object') return [ghcText(i), ''];
    const first = (names) => {
      for (const n of names) if (typeof i[n] === 'string' && i[n]) return i[n];
      return '';
    };
    const name = first(['key', 'name', 'event', 'file', 'id']);
    const value = first(['value', 'command', 'url']);
    return name || value ? [name || value, name ? value : ''] : ['', JSON.stringify(i)];
  }
  function ghcFindingNodes(f) {
    const out = [];
    const line = (text) => {
      const p = document.createElement('p');
      p.className = 'ghc-warn';
      p.textContent = text;
      out.push(p);
    };
    if (!f || typeof f !== 'object') return out;
    if (typeof f.unreadable === 'string') {
      line('.qwen/settings.json could not be read: ' + f.unreadable);
    }
    if (typeof f.mcpJsonUnreadable === 'string') {
      line('.mcp.json could not be read: ' + f.mcpJsonUnreadable);
    }
    if (typeof f.lspJsonUnreadable === 'string') {
      line('.lsp.json could not be read: ' + f.lspJsonUnreadable);
    }
    const cat = (heading, items) => {
      const sec = document.createElement('section');
      sec.className = 'ghc-cat';
      const h = document.createElement('h3');
      h.textContent = heading;
      const ul = document.createElement('ul');
      for (const [name, value] of items) {
        const li = document.createElement('li');
        const n = document.createElement('span');
        n.className = 'ghc-name';
        n.textContent = ghcText(name);
        li.append(n);
        if (ghcText(value)) {
          const v = document.createElement('span');
          v.className = 'ghc-val';
          v.textContent = ghcText(value);
          li.append(v);
        }
        ul.append(li);
      }
      sec.append(h, ul);
      out.push(sec);
    };
    const known = new Set([
      'file',
      'unreadable',
      'mcpJsonUnreadable',
      'lspJsonUnreadable',
    ]);
    for (const [key, heading, read] of GH_FINDING_CATS) {
      known.add(key);
      if (Array.isArray(f[key]) && f[key].length) {
        cat(heading, f[key].map((i) => (i && typeof i === 'object' ? read(i) : [ghcText(i), ''])));
      }
    }
    for (const key of Object.keys(f)) {
      if (known.has(key)) continue;
      if (Array.isArray(f[key]) && f[key].length) {
        cat(key, f[key].map(ghcGenericItem));
      } else if (typeof f[key] === 'string' && f[key]) {
        line(key + ': ' + f[key]);
      }
    }
    return out;
  }
  function ghcShowAsk(st) {
    clearTimeout(ghc.pollTimer);
    const repo = ghcText(st.repo);
    const dest = ghcText(st.dest);
    const box = $('gh-ask');
    box.textContent = '';
    const p = (text, cls) => {
      const el = document.createElement('p');
      if (cls) el.className = cls;
      el.textContent = text;
      box.append(el);
    };
    if (ghc.resumeWhy) p(ghc.resumeWhy, 'ghc-warn');
    p(repo + ' was cloned to ' + dest + '.');
    p(
      'It brings settings that can run commands, send data or loosen approval on the host. They take effect when a conversation starts in this folder. Nothing has started yet.',
    );
    if (typeof st.error === 'string' && st.error) p(st.error, 'ghc-warn');
    if (st.gitLfsSkipped === true) {
      p(
        'Git LFS smudge was skipped during clone; run git lfs pull in the folder if needed.',
        'ghc-warn',
      );
    }
    const nodes = ghcFindingNodes(st.findings);
    for (const n of nodes) box.append(n);
    if (!nodes.length && !st.error) {
      p('The gateway did not list what the repo brings, so it asks before starting.');
    }
    const acts = document.createElement('div');
    acts.className = 'ghc-actions';
    const go = document.createElement('button');
    go.type = 'button';
    go.id = 'gh-start';
    go.textContent = 'Start a conversation here';
    go.onclick = () =>
      void ghcStartIn(repo, dest, st.gitLfsSkipped === true, true);
    const no = document.createElement('button');
    no.type = 'button';
    no.id = 'gh-cancel';
    no.textContent = 'Cancel';
    no.onclick = () => {
      ghcClearPending();
      ghc.job = null;
      void fetch('/rc/github/clone-dismiss', {
        method: 'POST',
        headers: Object.assign(
          { 'Content-Type': 'application/json' },
          githubAuth(),
        ),
        body: JSON.stringify({ dest }),
      }).catch(() => {});
      ghcEnd(
        [
          ['', 'Nothing was started.'],
          ['', 'The clone stays at ' + dest + '.'],
        ],
        [['gh-again', 'Clone another repo', ghcAnother]],
      );
    };
    acts.append(go, no);
    box.append(acts);
    ghc.job = { id: '', repo, dest };
    ghcView('ask');
    go.focus({ preventScroll: true });
  }
  function ghcAnother() {
    ghcReset();
    void ghcLoadAccounts();
  }
  // Opening the screen with a clone not yet answered follows that clone
  // again: still running, its run; done, its question (or the start,
  // under ghcDone's rule); failed, its failure; forgotten by the gateway,
  // the words for that. The form behind it holds the repo and folder, so
  // Try again keeps them.
  function ghcResume(p) {
    ghc.repo = p.repo;
    ghc.destTyped = true;
    $('gh-search').value = p.repo;
    $('gh-dest').value = p.dest;
    ghcSetNote($('gh-chosen'), 'Selected repo: ' + p.repo);
    ghc.job = { id: p.jobId, repo: p.repo, dest: p.dest };
    ghcRenderRun('Checking the clone of ' + p.repo + ' into ' + p.dest + '…', '');
    ghcView('running');
    const pgen = ++ghc.gen;
    void ghcLoadAccounts();
    void ghcPoll(pgen);
  }
  // The conversation, in the clone. The create is the folder screen's own
  // (startConversationIn): when it works, the page moves onto the new
  // conversation and the list shuts, which closes this screen; when it does
  // not, this screen is still up and says so.
  async function ghcStartIn(repo, dest, lfsSkipped, ackFirst) {
    // Start was pressed (or the repo brings nothing): answered.
    ghcClearPending();
    const gen = ++ghc.gen;
    ghc.job = { id: '', repo, dest };
    ghcRenderRun('Cloned ' + repo + ' into ' + dest + '. Starting a conversation there…', '');
    ghcView('starting');
    if (ackFirst) {
      try {
        const ackRes = await fetch('/rc/github/clone-ack', {
          method: 'POST',
          headers: Object.assign(
            { 'Content-Type': 'application/json' },
            githubAuth(),
          ),
          body: JSON.stringify({ dest }),
        });
        if (!ackRes.ok) {
          const ackBody = await ackRes.json().catch(() => null);
          if (gen !== ghc.gen || $('gh-clone').hidden) return;
          ghcEnd(
            [
              ['', 'The clone is at ' + dest + ', but the conversation did not start.'],
              ['ghc-line', describeFailure(ackRes, ackBody, 'acknowledging the clone')],
            ],
            [
              [
                'gh-restart',
                'Try starting again',
                () => void ghcStartIn(repo, dest, lfsSkipped, true),
              ],
            ],
          );
          return;
        }
      } catch (e) {
        if (gen !== ghc.gen || $('gh-clone').hidden) return;
        ghcEnd(
          [
            ['', 'The clone is at ' + dest + ', but the conversation did not start.'],
            ['ghc-line', failureOf(e, 'acknowledging the clone')],
          ],
          [
            [
              'gh-restart',
              'Try starting again',
              () => void ghcStartIn(repo, dest, lfsSkipped, true),
            ],
          ],
        );
        return;
      }
    }
    await startConversationIn(dest);
    if (gen !== ghc.gen || $('gh-clone').hidden) {
      if (lfsSkipped && $('gh-clone').hidden) {
        $('status').textContent =
          'Git LFS smudge was skipped during clone; run git lfs pull in ' +
          dest +
          ' if needed.';
      }
      return;
    }
    const why = ($('status').textContent || '').trim();
    ghcEnd(
      [
        ['', 'The clone is at ' + dest + ', but the conversation did not start.'],
        ...(why ? [['ghc-line', why]] : []),
      ],
      [['gh-restart', 'Try starting again', () => void ghcStartIn(repo, dest, lfsSkipped, false)]],
    );
  }
  $('gh-clone-open').addEventListener('click', () => setGhCloneOpen(true));
  $('gh-back').addEventListener('click', () => setGhCloneOpen(false, true));
  $('gh-clone').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    setGhCloneOpen(false, true);
  });
  // The folder screen shows the button only where the gateway can clone,
  // and opens with no folder pick pending.
  $('list-new').addEventListener('click', () => {
    $('gh-clone-entry').hidden = !githubOn();
    ghc.picking = false;
    $('gh-pick-bar').hidden = true;
  });
  $('gh-account').addEventListener('change', () => ghcAccountChanged(true));
  $('gh-search').addEventListener('input', () => {
    clearTimeout(ghc.searchTimer);
    const text = $('gh-search').value;
    const ref = ghcParseRepo(text);
    if (ref) {
      // A pasted repo is the repo: no search, and a search still on its
      // way is dropped.
      ghc.searchSeq++;
      $('gh-repos').textContent = '';
      const d = document.createElement('div');
      d.textContent = 'Using ' + ref + ' as typed. No search is needed.';
      $('gh-repos').append(d);
      ghcChoose(ref);
      return;
    }
    ghc.searchTimer = setTimeout(() => void ghcSearch(text.trim()), GH_SEARCH_MS);
  });
  $('gh-repos').addEventListener('click', (e) => {
    const b = e.target.closest('button.ghc-repo');
    if (b) ghcChoose(b.dataset.repo);
  });
  $('gh-dest').addEventListener('input', () => {
    ghc.destTyped = $('gh-dest').value.trim() !== '';
    ghcSetNote($('gh-clone-note'), '');
  });
  $('gh-go').addEventListener('click', () => void ghcClone());
  // Pick another folder: the folder browser (the folder screen under this
  // one) comes back with a bar, and the folder browsed to is where the
  // repo's own folder goes.
  $('gh-pick').addEventListener('click', () => {
    if (ghc.phase !== 'form') return;
    ghc.picking = true;
    $('gh-pick-text').textContent =
      (ghc.repo ? 'Cloning ' + ghc.repo + ': ' : '') +
      'browse to the folder it should go in, then tap Clone into this folder. The clone gets its own folder inside it.';
    $('gh-pick-bar').hidden = false;
    $('gh-clone').hidden = true;
    $('gh-pick-use').focus({ preventScroll: true });
  });
  $('gh-pick-use').addEventListener('click', () => {
    if (!ghc.picking) return;
    if (!ctx.curDirPath) return setStatus('browse a folder first');
    ghc.picking = false;
    $('gh-pick-bar').hidden = true;
    ghc.destParent = ctx.curDirPath;
    ghc.destTyped = false;
    $('gh-clone').hidden = false;
    void ghcSyncDest();
    $('gh-go').focus({ preventScroll: true });
  });
  $('gh-pick-cancel').addEventListener('click', () => {
    if (!ghc.picking) return;
    ghc.picking = false;
    $('gh-pick-bar').hidden = true;
    $('gh-clone').hidden = false;
    $('gh-pick').focus({ preventScroll: true });
  });

  return {
    ghcListClosed,
    ghcPendingCovers,
    ghcReset,
    ghcResume,
    ghcSavePending,
    ghcShowAsk,
    ghcText,
    githubOn,
    readGitHubAccounts,
    renderGitHub,
    stopGitHubFlow,
    GH_NOT_ASKED,
    ghc,
    githubState,
  };
  });
})();
