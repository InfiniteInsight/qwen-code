/* Conversation Organize, Sources, Goal, and Hooks sheets. */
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

  register('organize-sheets', function (ctx) {
  const {
    $,
    GROUP_SWATCHES,
    catalogState,
    closeH1Menu,
    daemonHasFeature,
    failureDetailLine,
    groupSwatch,
    h1Text,
    listShown,
    networkFailureLine,
    rcDetail,
    redrawWithCatalog,
    refreshCatalog,
    sessionCatalogOn,
    setMoreOpen,
    strOr,
    token,
    wsfAsk,
  } = ctx;

  // Sources is the conversation's reference list: files in its folder,
  // files it was sent, web links. Each is a pointer the daemon keeps,
  // never the contents, so there is no size to show. A reader sees the
  // list; a token with write also adds a path or a link and removes a row,
  // asked first by name. The daemon's add takes no file content, so there
  // is no picker: a file from the phone becomes a source by being sent.
  var ORG_PRESETS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'];
  var orgSheet = {
    open: false,
    opener: null,
    sid: null,
    cwd: null,
    groups: null, // this folder's groups, null while they are read
    colors: ORG_PRESETS,
    groupsNote: '',
    current: null, // { groupId, color } once known, else null
    busy: false,
    note: '',
    tone: '',
    gen: 0,
  };
  var srcSheet = {
    open: false,
    opener: null,
    sid: null,
    rows: null,
    listNote: '',
    busy: false,
    note: '',
    tone: '',
    gen: 0,
    count: new Map(), // session id -> how many sources the last read held
  };
  function organizeOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(
      rc &&
      rc.sessionOrganization === true &&
      rc.writeScope === true &&
      daemonHasFeature('session_organization')
    );
  }
  function sourcesOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(
      rc &&
      rc.sessionSources === true &&
      daemonHasFeature('session_sources')
    );
  }
  function sourcesWritable() {
    return !!(
      ctx.caps &&
      ctx.caps.remoteControl &&
      ctx.caps.remoteControl.writeScope === true
    );
  }
  // rcCall, keeping the refusal's own words: the daemon's source
  // validator says what is wrong (a path that is not relative, a link
  // with a password), and a code alone cannot.
  async function convCall(path, init) {
    let res;
    try {
      res = await fetch(path, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
      });
    } catch (e) {
      // #211: `error` stays the short word callers compare against; `detail`
      // names the origin and the error for the line a sheet prints.
      return {
        ok: false,
        status: 0,
        code: 'network',
        error: 'the gateway did not answer',
        detail: networkFailureLine(e),
      };
    }
    let body = null;
    try {
      const text = await res.text();
      body = text ? JSON.parse(text) : {};
    } catch {
      body = null;
    }
    if (res.ok) {
      return body
        ? { ok: true, status: res.status, body }
        : { ok: false, status: res.status, code: 'bad response body', error: '' };
    }
    return {
      ok: false,
      status: res.status,
      code: body && typeof body.code === 'string' ? body.code : String(res.status),
      error: body && typeof body.error === 'string' ? body.error : '',
      // #211: status, code, message, the daemon's answer and the next step.
      detail: failureDetailLine(res, body),
    };
  }
  function orgMark(c) {
    if (!c) return null;
    return {
      groupId: typeof c.groupId === 'string' && c.groupId ? c.groupId : null,
      color: typeof c.color === 'string' && c.color ? c.color : null,
    };
  }
  function orgGroupName(id) {
    const g =
      (orgSheet.groups || []).find((x) => x.id === id) ||
      catalogState.groups.get(id);
    return g ? strOr(g.name, '') : '';
  }
  // What the conversation is filed under, in words, as the chip reads it:
  // a colour tag over a group.
  function orgFiledText(cur) {
    if (!cur) return '';
    if (cur.color) return 'Tagged ' + cur.color + '.';
    if (cur.groupId) {
      const n = orgGroupName(cur.groupId);
      return n ? 'Filed under ' + n + '.' : 'Filed under a group of another folder.';
    }
    return 'Not filed under anything.';
  }
  function orgCwd() {
    if (ctx.watchedSessionCwd) return ctx.watchedSessionCwd;
    const c = catalogState.rows.get(ctx.watchedSessionId);
    return c && typeof c.workspace === 'string' && c.workspace ? c.workspace : null;
  }
  // The two rows' visibility and values, drawn whenever More opens.
  function renderConvRows() {
    const sid = ctx.watchedSessionId;
    const org = $('more-organize');
    const onOrg = organizeOn();
    if (org.hidden !== !onOrg) org.hidden = !onOrg;
    org.disabled = !sid;
    const mark = sid ? orgMark(catalogState.rows.get(sid)) : null;
    h1Text(
      $('more-organize-val'),
      !mark
        ? ''
        : mark.color
          ? mark.color + ' tag'
          : mark.groupId
            ? orgGroupName(mark.groupId)
            : '',
    );
    const src = $('more-sources');
    const onSrc = sourcesOn();
    if (src.hidden !== !onSrc) src.hidden = !onSrc;
    src.disabled = !sid;
    const n = sid ? srcSheet.count.get(sid) : undefined;
    h1Text($('more-sources-val'), typeof n === 'number' ? String(n) : '');
    const gl = $('more-goal');
    const onGoal = goalOn();
    if (gl.hidden !== !onGoal) gl.hidden = !onGoal;
    gl.disabled = !sid;
    h1Text($('more-goal-val'), sid ? goalRowValue(goalHeld(sid)) : '');
    const hk = $('more-hooks');
    const onHooks = hooksOn();
    if (hk.hidden !== !onHooks) hk.hidden = !onHooks;
    hk.disabled = !sid;
    hooksRowRender($('more-hooks-val'), sid ? hooksHeld(sid) : null);
  }
  new MutationObserver(() => {
    if (!$('more-screen').hidden) renderConvRows();
  }).observe($('more-screen'), { attributes: true, attributeFilter: ['hidden'] });

  function orgEl(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function orgDot(color) {
    const d = orgEl('span', 'gd');
    d.setAttribute('aria-hidden', 'true');
    const sw = groupSwatch(color);
    if (sw) d.style.background = sw;
    return d;
  }
  // The colour a new group is given: the first preset no group of this
  // folder has, so a new one stands apart from the rest.
  function orgNewColor() {
    const used = new Set((orgSheet.groups || []).map((g) => g.color));
    return orgSheet.colors.find((c) => !used.has(c)) ||
      orgSheet.colors[(orgSheet.groups || []).length % orgSheet.colors.length];
  }
  function orgGroupCrudOn() {
    return !!(
      ctx.caps &&
      ctx.caps.remoteControl &&
      ctx.caps.remoteControl.workspaceSessionGroups === true &&
      ctx.caps.remoteControl.writeScope !== false &&
      orgSheet.cwd
    );
  }
  function renderOrgSheet() {
    if (!orgSheet.open) return;
    const cur = orgSheet.current;
    h1Text($('org-now'), cur ? orgFiledText(cur) : 'Reading where this conversation is filed...');
    const box = $('org-groups');
    box.textContent = '';
    const canManage = orgGroupCrudOn();
    const makeRowBtn = (key, label, color, pressed) => {
      const b = orgEl('button', 'org-row');
      b.type = 'button';
      b.dataset.org = key;
      b.disabled = orgSheet.busy;
      b.setAttribute('aria-pressed', String(!!pressed));
      b.appendChild(color === undefined ? orgEl('span', 'gd') : orgDot(color));
      b.appendChild(orgEl('span', 'gn', label));
      const tick = orgEl('span', 'tick', '✓');
      tick.setAttribute('aria-hidden', 'true');
      b.appendChild(tick);
      return b;
    };
    box.appendChild(makeRowBtn('none', 'None', undefined, cur && !cur.groupId && !cur.color));
    for (const g of orgSheet.groups || []) {
      const gName = strOr(g.name, g.id);
      const b = makeRowBtn('group:' + g.id, gName, g.color, cur && !cur.color && cur.groupId === g.id);
      if (canManage) {
        const item = orgEl('div', 'org-item');
        item.appendChild(b);
        const ren = orgEl('button', 'org-grp-act', 'Rename');
        ren.type = 'button';
        ren.dataset.groupRename = g.id;
        ren.disabled = orgSheet.busy;
        ren.setAttribute('aria-label', 'Rename ' + gName);
        const del = orgEl('button', 'org-grp-act danger', 'Delete');
        del.type = 'button';
        del.dataset.groupDelete = g.id;
        del.disabled = orgSheet.busy;
        del.setAttribute('aria-label', 'Delete ' + gName);
        item.appendChild(ren);
        item.appendChild(del);
        box.appendChild(item);
      } else {
        box.appendChild(b);
      }
    }
    h1Text($('org-groups-note'), orgSheet.groups === null ? 'Reading this folder\'s groups...' : orgSheet.groupsNote);
    $('org-new').hidden = !orgSheet.cwd;
    const dot = $('org-new-dot');
    const sw = groupSwatch(orgNewColor());
    dot.style.background = sw || '';
    $('org-new-add').disabled = orgSheet.busy || orgSheet.groups === null;
    const colors = $('org-colors');
    colors.textContent = '';
    for (const c of orgSheet.colors) {
      const b = orgEl('button', 'org-sw');
      b.type = 'button';
      b.dataset.org = 'color:' + c;
      b.disabled = orgSheet.busy;
      b.setAttribute('aria-label', c + ' tag');
      b.setAttribute('aria-pressed', String(!!(cur && cur.color === c)));
      b.appendChild(orgDot(c));
      colors.appendChild(b);
    }
    const note = $('org-note');
    h1Text(note, orgSheet.note);
    if (orgSheet.tone) note.dataset.tone = orgSheet.tone;
    else delete note.dataset.tone;
  }
  function openOrgSheet() {
    if (!organizeOn() || !ctx.watchedSessionId) return;
    orgSheet.gen += 1;
    if (!orgSheet.open) {
      orgSheet.opener = document.activeElement;
      orgSheet.open = true;
      $('org-sheet').hidden = false;
    }
    closeH1Menu(false);
    orgSheet.sid = ctx.watchedSessionId;
    orgSheet.cwd = orgCwd();
    orgSheet.current = orgMark(catalogState.rows.get(orgSheet.sid));
    orgSheet.groups = null;
    orgSheet.colors = ORG_PRESETS;
    orgSheet.groupsNote = '';
    orgSheet.busy = false;
    orgSheet.note = '';
    orgSheet.tone = '';
    $('org-new-name').value = '';
    renderOrgSheet();
    void orgReadGroups();
    $('org-close').focus({ preventScroll: true });
  }
  function closeOrgSheet(refocus) {
    if (!orgSheet.open) return;
    orgSheet.open = false;
    orgSheet.gen += 1;
    $('org-sheet').hidden = true;
    const back = orgSheet.opener;
    orgSheet.opener = null;
    if (refocus && back && back.isConnected) back.focus({ preventScroll: true });
  }
  // This folder's groups, and where the conversation is filed, from one
  // catalog read of this folder alone: the list's own catalog state
  // merges the groups of every folder it shows.
  async function orgReadGroups() {
    const gen = orgSheet.gen;
    const sid = orgSheet.sid;
    const cwd = orgSheet.cwd;
    const done = (note) => {
      if (orgSheet.groups === null) orgSheet.groups = [];
      orgSheet.groupsNote = note;
      renderOrgSheet();
    };
    if (!cwd) {
      return done('This conversation\'s folder is not known here, so its groups cannot be listed. A colour tag still works.');
    }
    const readDirectGroups = async () => {
      if (!(ctx.caps && ctx.caps.remoteControl && ctx.caps.remoteControl.workspaceSessionGroups === true)) {
        return null;
      }
      return convCall('/rc/workspace/session-groups?workspace=' + encodeURIComponent(cwd));
    };
    if (!sessionCatalogOn()) {
      const gr = await readDirectGroups();
      if (gen !== orgSheet.gen || !orgSheet.open) return;
      if (!gr) {
        return done('This gateway cannot list groups. A colour tag still works.');
      }
      if (!gr.ok) {
        return done('The groups could not be read (' + gr.code + ').');
      }
      const gb = gr.body || {};
      const glist = Array.isArray(gb.groups) ? gb.groups : [];
      orgSheet.groups = glist
        .filter((g) => g && typeof g.id === 'string' && typeof g.name === 'string')
        .sort((x, y) => (Number(x.order) || 0) - (Number(y.order) || 0));
      const goffered = Array.isArray(gb.colorOptions)
        ? gb.colorOptions.filter((c) => typeof c === 'string' && GROUP_SWATCHES[c])
        : [];
      if (goffered.length) orgSheet.colors = goffered;
      return done(
        orgSheet.groups.length
          ? ''
          : 'No groups in this folder yet. Type a name below to make one.',
      );
    }
    const r = await convCall('/rc/sessions/catalog', {
      method: 'POST',
      body: JSON.stringify({
        workspaces: [cwd],
        options: { view: 'organized', size: 100 },
        includeGroups: true,
      }),
    });
    if (gen !== orgSheet.gen || !orgSheet.open) return;
    if (!r.ok) {
      if (r.status === 403) {
        const gr = await readDirectGroups();
        if (gen !== orgSheet.gen || !orgSheet.open) return;
        if (gr && gr.ok) {
          const gb = gr.body || {};
          const glist = Array.isArray(gb.groups) ? gb.groups : [];
          orgSheet.groups = glist
            .filter((g) => g && typeof g.id === 'string' && typeof g.name === 'string')
            .sort((x, y) => (Number(x.order) || 0) - (Number(y.order) || 0));
          const goffered = Array.isArray(gb.colorOptions)
            ? gb.colorOptions.filter((c) => typeof c === 'string' && GROUP_SWATCHES[c])
            : [];
          if (goffered.length) orgSheet.colors = goffered;
          return done(
            orgSheet.groups.length
              ? ''
              : 'No groups in this folder yet. Type a name below to make one.',
          );
        }
      }
      return done(
        r.status === 403
          ? 'Listing groups needs an owner token. A colour tag still works.'
          : 'The groups could not be read (' + r.code + ').',
      );
    }
    const b = r.body;
    const list = b.groups && Array.isArray(b.groups.groups) ? b.groups.groups : [];
    orgSheet.groups = list
      .filter((g) => g && typeof g.id === 'string' && typeof g.name === 'string')
      .sort((x, y) => (Number(x.order) || 0) - (Number(y.order) || 0));
    const offered =
      b.groups && Array.isArray(b.groups.colorOptions)
        ? b.groups.colorOptions.filter((c) => typeof c === 'string' && GROUP_SWATCHES[c])
        : [];
    if (offered.length) orgSheet.colors = offered;
    const member = (Array.isArray(b.workspaces) ? b.workspaces : []).find(
      (w) => w && w.workspace === cwd,
    );
    const mine = (Array.isArray(b.sessions) ? b.sessions : []).find(
      (s) => s && s.sessionId === sid,
    );
    if (mine) orgSheet.current = orgMark(mine);
    else if (!orgSheet.current) orgSheet.current = null;
    done(
      member && member.error
        ? strOr(member.error.message, 'The groups could not be read.')
        : orgSheet.groups.length
          ? ''
          : 'No groups in this folder yet. Type a name below to make one.',
    );
  }
  function orgRefusalText(r) {
    if (r.code === 'group_not_found') return 'That group is not in this conversation\'s folder.';
    if (r.code === 'session_not_found') return 'The daemon does not have this conversation open.';
    if (r.code === 'organization_unsupported') return 'This daemon cannot file conversations.';
    if (r.status === 403) return 'Filing needs a token that can write.';
    return 'Not changed: ' + rcDetail(r);
  }
  // One PATCH, and what the daemon says it now holds: the list's catalog
  // row takes the daemon's answer, not the request, and the next list
  // open reads the catalog again.
  async function orgApply(update) {
    const sid = orgSheet.sid;
    if (!sid || orgSheet.busy) return;
    const gen = orgSheet.gen;
    orgSheet.busy = true;
    orgSheet.note = 'Filing...';
    orgSheet.tone = '';
    renderOrgSheet();
    const r = await convCall('/session/' + encodeURIComponent(sid) + '/organization', {
      method: 'PATCH',
      body: JSON.stringify(update),
    });
    if (r.ok) {
      const mark = orgMark(r.body);
      const row = catalogState.rows.get(sid);
      if (row) {
        catalogState.rows.set(sid, { ...row, groupId: mark.groupId, color: mark.color });
      }
      for (const g of orgSheet.groups || []) {
        if (!catalogState.groups.has(g.id)) catalogState.groups.set(g.id, g);
      }
      catalogState.readAt = 0;
      redrawWithCatalog();
      if (listShown()) void refreshCatalog(false);
    }
    if (gen !== orgSheet.gen || !orgSheet.open) return;
    orgSheet.busy = false;
    if (r.ok) {
      orgSheet.current = orgMark(r.body);
      orgSheet.note = orgFiledText(orgSheet.current);
      orgSheet.tone = '';
    } else {
      orgSheet.note = orgRefusalText(r);
      orgSheet.tone = 'err';
    }
    renderOrgSheet();
    renderConvRows();
  }
  // A typed name: the group of that name if this folder has one, else a
  // new group made first and then filed under.
  async function orgFileByName() {
    const name = ($('org-new-name').value || '').trim();
    if (!name || orgSheet.busy || orgSheet.groups === null) {
      if (!name) {
        orgSheet.note = 'Type a group name first.';
        orgSheet.tone = 'err';
        renderOrgSheet();
      }
      return;
    }
    const key = name.toLowerCase();
    const same = () =>
      (orgSheet.groups || []).find((g) => strOr(g.name, '').trim().toLowerCase() === key);
    let g = same();
    if (!g) {
      const gen = orgSheet.gen;
      orgSheet.busy = true;
      orgSheet.note = 'Making the group ' + name + '...';
      orgSheet.tone = '';
      renderOrgSheet();
      const r = await convCall(
        '/rc/workspace/session-groups?workspace=' + encodeURIComponent(orgSheet.cwd),
        { method: 'POST', body: JSON.stringify({ name, color: orgNewColor() }) },
      );
      if (gen !== orgSheet.gen || !orgSheet.open) return;
      orgSheet.busy = false;
      if (r.ok && r.body && r.body.group && typeof r.body.group.id === 'string') {
        g = r.body.group;
        orgSheet.groups = [...(orgSheet.groups || []), g];
      } else if (r.code === 'group_name_conflict') {
        // Made elsewhere since this sheet read the groups.
        await orgReadGroups();
        if (gen !== orgSheet.gen || !orgSheet.open) return;
        g = same();
      }
      if (!g) {
        orgSheet.note =
          r.code === 'invalid_group_name'
            ? 'A group name is 1 to 64 characters.'
            : 'The group was not made: ' + rcDetail(r);
        orgSheet.tone = 'err';
        renderOrgSheet();
        return;
      }
    }
    $('org-new-name').value = '';
    await orgApply({ groupId: g.id, color: null });
  }
  async function orgRenameGroup(gid) {
    if (!orgSheet.cwd || orgSheet.busy) return;
    const g = (orgSheet.groups || []).find((x) => x && x.id === gid);
    if (!g) return;
    const curName = strOr(g.name, g.id);
    const next = await wsfAsk({
      title: 'Rename group',
      sub: 'Update this folder group name across filed conversations.',
      go: 'Rename',
      input: {
        label: 'Group name',
        value: curName,
        placeholder: 'group name',
        check: (v) =>
          !v || v.length > 64 ? 'A group name is 1 to 64 characters.' : '',
      },
    });
    if (!next || next === curName || !orgSheet.open || orgSheet.busy) return;
    const gen = orgSheet.gen;
    orgSheet.busy = true;
    orgSheet.note = 'Renaming ' + curName + '...';
    orgSheet.tone = '';
    renderOrgSheet();
    const r = await convCall(
      '/rc/workspace/session-groups/' +
        encodeURIComponent(gid) +
        '?workspace=' +
        encodeURIComponent(orgSheet.cwd),
      { method: 'PATCH', body: JSON.stringify({ name: next }) },
    );
    if (gen !== orgSheet.gen || !orgSheet.open) return;
    orgSheet.busy = false;
    if (r.ok && r.body && r.body.group) {
      const updated = r.body.group;
      orgSheet.groups = (orgSheet.groups || []).map((x) =>
        x && x.id === gid ? updated : x,
      );
      catalogState.groups.set(gid, updated);
      catalogState.readAt = 0;
      redrawWithCatalog();
      if (listShown()) void refreshCatalog(false);
      orgSheet.note = 'Renamed group to ' + strOr(updated.name, next) + '.';
      orgSheet.tone = '';
    } else {
      orgSheet.note = 'Not renamed: ' + rcDetail(r);
      orgSheet.tone = 'err';
    }
    renderOrgSheet();
    renderConvRows();
  }
  async function orgDeleteGroup(gid) {
    if (!orgSheet.cwd || orgSheet.busy) return;
    const g = (orgSheet.groups || []).find((x) => x && x.id === gid);
    if (!g) return;
    const curName = strOr(g.name, g.id);
    const ok = await wsfAsk({
      title: 'Delete group ' + curName + '?',
      sub: 'Conversations filed under it stay in the folder ungrouped.',
      go: 'Delete',
      danger: true,
    });
    if (!ok || !orgSheet.open || orgSheet.busy) return;
    const gen = orgSheet.gen;
    orgSheet.busy = true;
    orgSheet.note = 'Deleting ' + curName + '...';
    orgSheet.tone = '';
    renderOrgSheet();
    const r = await convCall(
      '/rc/workspace/session-groups/' +
        encodeURIComponent(gid) +
        '?workspace=' +
        encodeURIComponent(orgSheet.cwd),
      { method: 'DELETE' },
    );
    if (gen !== orgSheet.gen || !orgSheet.open) return;
    orgSheet.busy = false;
    if (r.ok) {
      orgSheet.groups = (orgSheet.groups || []).filter(
        (x) => !x || x.id !== gid,
      );
      catalogState.groups.delete(gid);
      for (const [sid, row] of catalogState.rows.entries()) {
        if (row && row.groupId === gid) {
          catalogState.rows.set(sid, { ...row, groupId: null });
        }
      }
      if (orgSheet.current && orgSheet.current.groupId === gid) {
        orgSheet.current = { ...orgSheet.current, groupId: null };
      }
      catalogState.readAt = 0;
      redrawWithCatalog();
      if (listShown()) void refreshCatalog(false);
      orgSheet.note = 'Deleted group ' + curName + '.';
      orgSheet.tone = '';
    } else {
      orgSheet.note = 'Not deleted: ' + rcDetail(r);
      orgSheet.tone = 'err';
    }
    renderOrgSheet();
    renderConvRows();
  }
  $('more-organize').addEventListener('click', () => {
    setMoreOpen(false);
    openOrgSheet();
  });
  $('org-close').addEventListener('click', () => closeOrgSheet(true));
  $('org-new-add').addEventListener('click', () => void orgFileByName());
  $('org-new-name').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    void orgFileByName();
  });
  $('org-sheet').addEventListener('click', (e) => {
    if (e.target === $('org-sheet')) return closeOrgSheet(true);
    const ren = e.target.closest('button[data-group-rename]');
    if (ren && !ren.disabled) {
      void orgRenameGroup(ren.dataset.groupRename);
      return;
    }
    const del = e.target.closest('button[data-group-delete]');
    if (del && !del.disabled) {
      void orgDeleteGroup(del.dataset.groupDelete);
      return;
    }
    const t = e.target.closest('button[data-org]');
    if (!t || t.disabled) return;
    const k = t.dataset.org;
    if (k === 'none') void orgApply({ groupId: null, color: null });
    else if (k.startsWith('group:')) void orgApply({ groupId: k.slice(6), color: null });
    else if (k.startsWith('color:')) void orgApply({ color: k.slice(6), groupId: null });
  });
  $('org-sheet').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    closeOrgSheet(true);
  });

  // Where a source is, in words: its kind, then its path or link.
  function srcWhere(s) {
    const l = (s && s.locator) || {};
    if (l.type === 'workspace_file') return { kind: 'file', text: strOr(l.workspacePath, '') };
    if (l.type === 'url') return { kind: 'link', text: strOr(l.url, ''), url: l.url };
    if (l.type === 'attachment') return { kind: 'attached file', text: 'sent with a message' };
    return { kind: strOr(s && s.kind, 'source'), text: '' };
  }
  function renderSrcSheet() {
    if (!srcSheet.open) return;
    const writable = sourcesWritable();
    const list = $('src-list');
    list.textContent = '';
    for (const s of srcSheet.rows || []) {
      if (!s || typeof s.id !== 'string') continue;
      const li = orgEl('li', 'src-row');
      li.dataset.id = s.id;
      const txt = orgEl('div', 'src-txt');
      const title = strOr(s.title, '(untitled)');
      txt.appendChild(orgEl('span', 'src-t', title));
      const w = srcWhere(s);
      const line = orgEl('span', 'src-l');
      line.appendChild(orgEl('span', 'src-k', w.kind));
      let safe = null;
      if (w.url) {
        try {
          const u = new URL(w.url);
          if (u.protocol === 'https:' || u.protocol === 'http:') safe = u.href;
        } catch {
          safe = null;
        }
      }
      if (safe) {
        const a = orgEl('a', null, w.text);
        a.href = safe;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        line.appendChild(a);
      } else {
        line.appendChild(document.createTextNode(w.text));
      }
      line.title = w.text;
      txt.appendChild(line);
      li.appendChild(txt);
      if (writable) {
        const rm = orgEl('button', 'cv-btn src-rm', 'Remove');
        rm.type = 'button';
        rm.dataset.id = s.id;
        rm.dataset.title = title;
        rm.disabled = srcSheet.busy;
        rm.setAttribute('aria-label', 'Remove ' + title);
        li.appendChild(rm);
      }
      list.appendChild(li);
    }
    h1Text(
      $('src-list-note'),
      srcSheet.rows === null
        ? srcSheet.listNote || 'Reading the sources...'
        : srcSheet.listNote || (srcSheet.rows.length ? '' : 'No sources yet.'),
    );
    $('src-add').hidden = !writable;
    $('src-add-btn').disabled = srcSheet.busy;
    const note = $('src-note');
    h1Text(note, srcSheet.note);
    if (srcSheet.tone) note.dataset.tone = srcSheet.tone;
    else delete note.dataset.tone;
  }
  async function srcRead() {
    const gen = srcSheet.gen;
    const sid = srcSheet.sid;
    const r = await convCall('/session/' + encodeURIComponent(sid) + '/sources');
    if (gen !== srcSheet.gen || !srcSheet.open) return;
    if (r.ok && Array.isArray(r.body.sources)) {
      srcSheet.rows = r.body.sources;
      srcSheet.listNote = '';
      srcSheet.count.set(sid, r.body.sources.length);
    } else if (!r.ok) {
      srcSheet.listNote =
        r.code === 'sources_unsupported'
          ? 'This daemon keeps no sources.'
          : r.code === 'session_not_found'
            ? 'The daemon does not have this conversation open.'
            : 'The sources could not be read: ' + rcDetail(r);
    }
    renderSrcSheet();
    renderConvRows();
  }
  function openSrcSheet() {
    if (!sourcesOn() || !ctx.watchedSessionId) return;
    srcSheet.gen += 1;
    if (!srcSheet.open) {
      srcSheet.opener = document.activeElement;
      srcSheet.open = true;
      $('src-sheet').hidden = false;
    }
    closeH1Menu(false);
    srcSheet.sid = ctx.watchedSessionId;
    srcSheet.rows = null;
    srcSheet.listNote = '';
    srcSheet.busy = false;
    srcSheet.note = '';
    srcSheet.tone = '';
    $('src-where').value = '';
    $('src-name').value = '';
    renderSrcSheet();
    void srcRead();
    $('src-close').focus({ preventScroll: true });
  }
  function closeSrcSheet(refocus) {
    if (!srcSheet.open) return;
    srcSheet.open = false;
    srcSheet.gen += 1;
    $('src-sheet').hidden = true;
    const back = srcSheet.opener;
    srcSheet.opener = null;
    if (refocus && back && back.isConnected) back.focus({ preventScroll: true });
  }
  // What was typed, as the daemon's add takes it: a link when it starts
  // with http:// or https://, else a path in the conversation's folder.
  // A full path inside that folder is made relative to it, the form the
  // daemon keeps; any other full path goes as typed, for the daemon to
  // refuse in its own words. The title, when none is typed, is the
  // file's name or the link's host and path.
  function srcInput(where, typedTitle) {
    if (/^https?:\/\//i.test(where)) {
      let t = typedTitle;
      if (!t) {
        try {
          const u = new URL(where);
          t = (u.host + u.pathname).replace(/\/+$/, '');
        } catch {
          t = where;
        }
      }
      return { title: t.slice(0, 200), locator: { type: 'url', url: where } };
    }
    let p = where;
    const cwd = ctx.watchedSessionCwd || orgCwd();
    if (cwd && p.startsWith(cwd.replace(/\/+$/, '') + '/')) {
      p = p.slice(cwd.replace(/\/+$/, '').length + 1);
    }
    const leaf = p.replace(/\/+$/, '').split('/').pop() || p;
    return {
      title: (typedTitle || leaf).slice(0, 200),
      locator: { type: 'workspace_file', workspacePath: p },
    };
  }
  function srcRefusalText(r) {
    if (r.code === 'invalid_source') return r.error || 'The daemon refused that source.';
    if (r.code === 'client_not_bound') return r.error;
    if (r.code === 'source_limit_reached') return 'This conversation already has 200 sources.';
    if (r.code === 'session_not_found') return 'The daemon does not have this conversation open.';
    if (r.status === 403) return 'Changing sources needs a token that can write.';
    return 'Not changed: ' + rcDetail(r);
  }
  async function srcAdd() {
    const where = ($('src-where').value || '').trim();
    if (srcSheet.busy) return;
    if (!where) {
      srcSheet.note = 'Type a path in this folder, or a link.';
      srcSheet.tone = 'err';
      renderSrcSheet();
      return;
    }
    const input = srcInput(where, ($('src-name').value || '').trim());
    const gen = srcSheet.gen;
    srcSheet.busy = true;
    srcSheet.note = 'Adding ' + input.title + '...';
    srcSheet.tone = '';
    renderSrcSheet();
    const r = await convCall('/session/' + encodeURIComponent(srcSheet.sid) + '/sources', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    if (gen !== srcSheet.gen || !srcSheet.open) return;
    srcSheet.busy = false;
    if (r.ok && r.body && r.body.source) {
      const t = strOr(r.body.source.title, input.title);
      srcSheet.note =
        r.body.change === 'unchanged'
          ? t + ' is already a source.'
          : r.body.change === 'updated'
            ? 'Retitled ' + t + '.'
            : 'Added ' + t + '.';
      srcSheet.tone = '';
      $('src-where').value = '';
      $('src-name').value = '';
      await srcRead();
      return;
    }
    srcSheet.note = srcRefusalText(r);
    srcSheet.tone = 'err';
    renderSrcSheet();
  }
  // Asked first, by name; the verdict is the daemon's `removed`, so a
  // row already gone says so rather than claiming a removal.
  async function srcRemove(id, title) {
    if (srcSheet.busy || !id) return;
    if (
      !window.confirm(
        'Remove ' + title + ' from this conversation\'s sources? The file or page itself is not touched.',
      )
    ) {
      return;
    }
    const gen = srcSheet.gen;
    srcSheet.busy = true;
    srcSheet.note = 'Removing ' + title + '...';
    srcSheet.tone = '';
    renderSrcSheet();
    const r = await convCall(
      '/session/' + encodeURIComponent(srcSheet.sid) + '/sources/' + encodeURIComponent(id),
      { method: 'DELETE' },
    );
    if (gen !== srcSheet.gen || !srcSheet.open) return;
    srcSheet.busy = false;
    if (r.ok) {
      srcSheet.note =
        r.body.removed === true ? 'Removed ' + title + '.' : title + ' was not in the list any more.';
      srcSheet.tone = '';
      await srcRead();
      return;
    }
    srcSheet.note = srcRefusalText(r);
    srcSheet.tone = 'err';
    renderSrcSheet();
  }
  $('more-sources').addEventListener('click', () => {
    setMoreOpen(false);
    openSrcSheet();
  });
  $('src-close').addEventListener('click', () => closeSrcSheet(true));
  $('src-add-btn').addEventListener('click', () => void srcAdd());
  for (const id of ['src-where', 'src-name']) {
    $(id).addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      void srcAdd();
    });
  }
  $('src-sheet').addEventListener('click', (e) => {
    if (e.target === $('src-sheet')) return closeSrcSheet(true);
    const t = e.target.closest('button.src-rm');
    if (t && !t.disabled) void srcRemove(t.dataset.id, t.dataset.title);
  });
  $('src-sheet').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    closeSrcSheet(true);
  });

  // -- #135: Goal (More > This conversation) ---------------------------
  // The session goal, the one the CLI's /goal sets: what the agent keeps
  // taking turns toward. The daemon keeps one per session, as a snapshot
  // { v: 2, goal, activity } whose goal has an objective, a status
  // (active, paused, blocked, usage_limited or complete), a turn count
  // and an optional lastReason, the words for why it is in that status.
  // The row's value is the status and the first words, once the page
  // knows them: from a read (as More opens, as the sheet opens, as a turn
  // ends) or from the snapshot the stream itself carries in a frame's
  // _meta.goalState, which is newer than any read. The sheet shows the
  // whole goal. Set sends the typed words and nothing else: the gateway
  // makes it a create or, over an existing goal, a replace that carries
  // the version it saw, so a goal that moved is refused and shown rather
  // than overwritten. Replacing a live goal and clearing ask first. A
  // reader sees the goal and none of Set or Clear. Drawn on a gateway
  // that serves the routes; the daemon advertises no tag for goals, so a
  // daemon without them says so in the sheet.
  var goalSheet = {
    open: false,
    opener: null,
    sid: null,
    busy: false,
    note: '',
    tone: '',
    readNote: '',
    gen: 0,
    known: new Map(), // session id -> { snap, at } as last read or streamed
    reading: new Map(), // session id -> the read in flight
    timer: null,
    oldDaemon: false, // a read answered goal_unsupported: stop asking
  };
  function goalOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(rc && rc.sessionGoal === true);
  }
  function goalWritable() {
    return !!(ctx.caps && ctx.caps.remoteControl && ctx.caps.remoteControl.writeScope === true);
  }
  var GOAL_STATUS_WORDS = {
    active: 'active',
    paused: 'paused',
    blocked: 'blocked',
    usage_limited: 'usage limited',
    complete: 'done',
  };
  function goalStatusWord(status) {
    return GOAL_STATUS_WORDS[status] || strOr(status, 'unknown');
  }
  // A snapshot the daemon or the stream sent, or null for anything else.
  function goalSnap(x) {
    if (!x || typeof x !== 'object' || x.v !== 2 || !('goal' in x)) return null;
    const g = x.goal;
    if (g !== null && (!g || typeof g !== 'object' || typeof g.objective !== 'string')) return null;
    return x;
  }
  function goalHeld(sid) {
    const k = sid ? goalSheet.known.get(sid) : null;
    return k ? k.snap : null;
  }
  function goalFirstWords(text, max) {
    const t = String(text).replace(/\s+/g, ' ').trim();
    if (t.length <= max) return t;
    // Whole words: back up to the last space unless that leaves almost nothing.
    let cut = t.slice(0, max);
    const sp = cut.lastIndexOf(' ');
    if (sp > max / 2) cut = cut.slice(0, sp);
    return cut.trimEnd() + '…';
  }
  // What the row says: nothing until known, nothing for no goal.
  function goalRowValue(snap) {
    const g = snap && snap.goal;
    if (!g) return '';
    return goalStatusWord(g.status) + ' · ' + goalFirstWords(g.objective, 40);
  }
  function goalNote(sid, snap) {
    const ok = goalSnap(snap);
    if (!sid || !ok) return false;
    goalSheet.known.set(sid, { snap: ok, at: Date.now() });
    if (goalSheet.open && goalSheet.sid === sid) renderGoalSheet();
    renderConvRows();
    return true;
  }
  // The sheet, drawn from what the page holds for its session.
  function renderGoalSheet() {
    if (!goalSheet.open) return;
    const snap = goalHeld(goalSheet.sid);
    const g = snap && snap.goal;
    const writable = goalWritable();
    $('goal-now').hidden = !g;
    if (g) {
      h1Text($('goal-objective'), g.objective);
      const st = $('goal-status');
      h1Text(
        st,
        goalStatusWord(g.status).replace(/^./, (c) => c.toUpperCase()) +
          (g.status === 'active' && snap.activity === 'running'
            ? ', working'
            : g.status === 'active' && snap.activity === 'verifying'
              ? ', checking'
              : ''),
      );
      st.dataset.status = String(g.status);
      const n = typeof g.turnCount === 'number' ? g.turnCount : 0;
      h1Text($('goal-turns'), n > 0 ? n + (n === 1 ? ' turn' : ' turns') : '');
      const why = typeof g.lastReason === 'string' ? g.lastReason.trim() : '';
      $('goal-reason').hidden = !why;
      h1Text($('goal-reason-text'), why);
    }
    h1Text(
      $('goal-empty'),
      goalSheet.readNote ||
        (snap === null
          ? goalSheet.oldDaemon
            ? 'This daemon keeps no goals.'
            : 'Reading the goal...'
          : g
            ? ''
            : 'No goal is set for this conversation.'),
    );
    $('goal-clear').hidden = !(writable && g);
    $('goal-clear').disabled = goalSheet.busy;
    $('goal-edit').hidden = !writable;
    $('goal-set').disabled = goalSheet.busy;
    const note = $('goal-note');
    h1Text(note, goalSheet.note);
    if (goalSheet.tone) note.dataset.tone = goalSheet.tone;
    else delete note.dataset.tone;
  }
  function goalReadNote(r) {
    if (r.code === 'goal_unsupported') return 'This daemon keeps no goals.';
    if (r.code === 'session_not_found') return 'The daemon does not have this conversation open.';
    return 'The goal could not be read: ' + rcDetail(r);
  }
  // One read at a time per session; what it finds is what the page holds.
  function goalRead(sid) {
    if (!sid || goalSheet.oldDaemon) return Promise.resolve(null);
    const inflight = goalSheet.reading.get(sid);
    if (inflight) return inflight;
    const p = (async () => {
      const r = await convCall('/session/' + encodeURIComponent(sid) + '/goal');
      goalSheet.reading.delete(sid);
      if (r.ok && goalNote(sid, r.body.snapshot)) {
        if (goalSheet.open && goalSheet.sid === sid) goalSheet.readNote = '';
        return goalHeld(sid);
      }
      if (!r.ok && r.code === 'goal_unsupported') goalSheet.oldDaemon = true;
      if (goalSheet.open && goalSheet.sid === sid) {
        goalSheet.readNote = r.ok ? 'The goal could not be read.' : goalReadNote(r);
        renderGoalSheet();
      }
      return null;
    })();
    goalSheet.reading.set(sid, p);
    return p;
  }
  // A turn is what moves a goal on, so one ending asks again; a burst of
  // frames asks once.
  function goalRefreshSoon() {
    if (!goalOn() || !ctx.watchedSessionId || goalSheet.oldDaemon) return;
    const sid = ctx.watchedSessionId;
    if (goalSheet.timer) clearTimeout(goalSheet.timer);
    goalSheet.timer = setTimeout(() => {
      goalSheet.timer = null;
      void goalRead(sid);
    }, 250);
  }
  // A frame that carries the goal's snapshot (the daemon stamps one on the
  // update it emits at each transition) is newer than any read.
  function goalFromFrame(u) {
    const gs = u && u._meta && u._meta.goalState;
    if (gs && goalOn() && ctx.watchedSessionId) goalNote(ctx.watchedSessionId, gs);
  }
  // Opening More reads the goal once, so the row says what it holds.
  new MutationObserver(() => {
    if ($('more-screen').hidden || !goalOn() || !ctx.watchedSessionId) return;
    const k = goalSheet.known.get(ctx.watchedSessionId);
    if (!k || Date.now() - k.at > 15000) void goalRead(ctx.watchedSessionId);
  }).observe($('more-screen'), { attributes: true, attributeFilter: ['hidden'] });
  function openGoalSheet() {
    if (!goalOn() || !ctx.watchedSessionId) return;
    goalSheet.gen += 1;
    if (!goalSheet.open) {
      goalSheet.opener = document.activeElement;
      goalSheet.open = true;
      $('goal-sheet').hidden = false;
    }
    closeH1Menu(false);
    goalSheet.sid = ctx.watchedSessionId;
    goalSheet.busy = false;
    goalSheet.note = '';
    goalSheet.tone = '';
    goalSheet.readNote = '';
    $('goal-text').value = '';
    renderGoalSheet();
    void goalRead(goalSheet.sid);
    $('goal-close').focus({ preventScroll: true });
  }
  function closeGoalSheet(refocus) {
    if (!goalSheet.open) return;
    goalSheet.open = false;
    goalSheet.gen += 1;
    $('goal-sheet').hidden = true;
    const back = goalSheet.opener;
    goalSheet.opener = null;
    if (refocus && back && back.isConnected) back.focus({ preventScroll: true });
  }
  function goalRefusalText(r) {
    if (r.code === 'untrusted_workspace') {
      return 'This conversation\'s folder is not trusted, so it cannot take a goal. Trust the folder, then try again.';
    }
    if (r.code === 'goal_unsupported') return 'This daemon keeps no goals.';
    if (r.code === 'session_not_found') return 'The daemon does not have this conversation open.';
    if (r.code === 'invalid_goal') return r.error || 'That is not a goal.';
    if (r.status === 403) return 'Changing the goal needs a token that can write.';
    return 'Not changed: ' + rcDetail(r);
  }
  async function goalSet() {
    if (goalSheet.busy) return;
    const text = ($('goal-text').value || '').trim();
    if (!text) {
      goalSheet.note = 'Type what the agent should work toward.';
      goalSheet.tone = 'err';
      renderGoalSheet();
      return;
    }
    const cur = goalHeld(goalSheet.sid);
    const live = cur && cur.goal && cur.goal.status !== 'complete' ? cur.goal : null;
    if (
      live &&
      !window.confirm(
        'Replace the current goal "' + goalFirstWords(live.objective, 60) + '"? Its turns so far are not carried over.',
      )
    ) {
      return;
    }
    const gen = goalSheet.gen;
    const sid = goalSheet.sid;
    goalSheet.busy = true;
    goalSheet.note = 'Setting the goal...';
    goalSheet.tone = '';
    renderGoalSheet();
    const r = await convCall('/session/' + encodeURIComponent(sid) + '/goal', {
      method: 'POST',
      body: JSON.stringify({ objective: text }),
    });
    if (gen !== goalSheet.gen || !goalSheet.open) return;
    goalSheet.busy = false;
    if (r.ok && goalSnap(r.body.snapshot)) {
      goalSheet.note = 'Goal set.';
      goalSheet.tone = '';
      goalSheet.readNote = '';
      $('goal-text').value = '';
      goalNote(sid, r.body.snapshot);
      return;
    }
    if (r.status === 409) {
      // It moved while this was sent: show what it is now, keep the text.
      goalSheet.note = 'The goal changed while you were typing. It is shown as it is now; Set again to replace it.';
      goalSheet.tone = 'err';
      void goalRead(sid);
      renderGoalSheet();
      return;
    }
    goalSheet.note = goalRefusalText(r);
    goalSheet.tone = 'err';
    renderGoalSheet();
  }
  // Asked first, by the goal's own words; the verdict is the daemon's
  // `cleared`, so a goal already gone says so rather than claiming a clear.
  async function goalClear() {
    if (goalSheet.busy) return;
    const cur = goalHeld(goalSheet.sid);
    if (!cur || !cur.goal) return;
    if (
      !window.confirm(
        'Clear the goal "' + goalFirstWords(cur.goal.objective, 60) + '"? The agent stops working toward it.',
      )
    ) {
      return;
    }
    const gen = goalSheet.gen;
    const sid = goalSheet.sid;
    goalSheet.busy = true;
    goalSheet.note = 'Clearing the goal...';
    goalSheet.tone = '';
    renderGoalSheet();
    const r = await convCall('/session/' + encodeURIComponent(sid) + '/goal/clear', {
      method: 'POST',
      body: '{}',
    });
    if (gen !== goalSheet.gen || !goalSheet.open) return;
    goalSheet.busy = false;
    if (r.ok) {
      goalSheet.note = r.body.cleared === true ? 'Goal cleared.' : 'There was no goal to clear.';
      goalSheet.tone = '';
      goalSheet.readNote = '';
      if (!goalNote(sid, r.body.snapshot)) await goalRead(sid);
      renderGoalSheet();
      return;
    }
    goalSheet.note = goalRefusalText(r);
    goalSheet.tone = 'err';
    renderGoalSheet();
  }
  $('more-goal').addEventListener('click', () => {
    setMoreOpen(false);
    openGoalSheet();
  });
  $('goal-close').addEventListener('click', () => closeGoalSheet(true));
  $('goal-set').addEventListener('click', () => void goalSet());
  $('goal-clear').addEventListener('click', () => void goalClear());
  $('goal-text').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    void goalSet();
  });
  $('goal-sheet').addEventListener('click', (e) => {
    if (e.target === $('goal-sheet')) closeGoalSheet(true);
  });
  $('goal-sheet').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    closeGoalSheet(true);
  });

  // -- #135: Hooks (More > This conversation) --------------------------
  // The hooks configured to run in this conversation: an event (PreToolUse,
  // Stop, ...), an optional matcher, and what runs (a command, an http
  // call, a prompt, a function). Two lists. The session's own, which any
  // token reads (GET /session/:id/hooks): the hooks a skill or the agent
  // registered while it ran. And, for a token that can write, the ones in
  // the settings files, from the workspace read the Operations page already
  // uses (/rc/workspace/hooks, write floor, which also hands this page the
  // whole command, so the first words are taken here by the same rule the
  // gateway applies to the session's). The daemon keeps no run history, so
  // there is no last run, exit code or output to draw, and the sheet says
  // so. What it can show of a failure is the daemon's own status cells (a
  // hook system that failed to initialize, say), in full, and the row
  // counts them. Read when More opens, when the sheet opens, on Refresh and
  // when a turn ends.
  var hooksSheet = {
    open: false,
    opener: null,
    sid: null,
    gen: 0,
    known: new Map(), // session id -> { session, ws, wsNote, at }
    reading: new Map(),
    readNote: '',
    note: '',
    timer: null,
    oldDaemon: false, // a read answered hooks_unsupported: stop asking
  };
  function hooksOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(rc && rc.sessionHooks === true);
  }
  function hooksHeld(sid) {
    return sid ? hooksSheet.known.get(sid) || null : null;
  }
  // The first words of a command: the program, and one plain word after it.
  // Leading NAME=value assignments are skipped. The same rule as
  // commandPreview in src/routes/sessionHooks.ts.
  function hooksPreview(command) {
    if (typeof command !== 'string') return '';
    const words = command.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i += 1;
    if (i >= words.length) return '';
    const out = [words[i]];
    const next = words[i + 1];
    if (next !== undefined && next.length <= 40 && /^[A-Za-z0-9_.\/~@+][A-Za-z0-9_.\/~@+-]*$/.test(next)) out.push(next);
    const t = out.join(' ');
    return t.length > 80 ? t.slice(0, 80) + '…' : t;
  }
  // One list row for either source: a session entry as the gateway projects
  // it, or a settings entry as the workspace read sends it.
  function hooksItemFromSession(h) {
    return {
      origin: 'session',
      eventName: strOr(h.eventName, '(unknown event)'),
      matcher: strOr(h.matcher, ''),
      source: strOr(h.source, 'session'),
      enabled: h.enabled === true,
      type: strOr(h.type, 'unknown'),
      name: strOr(h.name, ''),
      description: strOr(h.description, ''),
      timeout: typeof h.timeout === 'number' ? h.timeout : null,
      command: strOr(h.command, ''),
      host: strOr(h.host, ''),
      skill: strOr(h.skill, ''),
    };
  }
  function hooksItemFromSettings(e) {
    const c = e && e.config && typeof e.config === 'object' ? e.config : {};
    let host = '';
    if (c.type === 'http' && typeof c.url === 'string') {
      try {
        host = new URL(c.url).host;
      } catch {
        host = '';
      }
    }
    return {
      origin: 'settings',
      eventName: strOr(e && e.eventName, '(unknown event)'),
      matcher: strOr(e && e.matcher, ''),
      source: strOr(e && e.source, 'settings'),
      enabled: !!e && e.enabled === true,
      type: strOr(c.type, 'unknown'),
      name: strOr(c.name, ''),
      description: strOr(c.description, ''),
      timeout: typeof c.timeout === 'number' ? c.timeout : null,
      command: c.type === 'command' ? hooksPreview(c.command) : '',
      host,
      skill: '',
    };
  }
  function hooksItems(held) {
    if (!held) return { session: [], settings: [] };
    const sh = Array.isArray(held.session && held.session.hooks) ? held.session.hooks : [];
    const wh = held.ws && Array.isArray(held.ws.hooks) ? held.ws.hooks : [];
    return {
      session: sh.map(hooksItemFromSession),
      settings: wh.map(hooksItemFromSettings),
    };
  }
  // The daemon's status cells, from both reads, as lines in its own words.
  function hooksProblems(held) {
    const out = [];
    const take = (where, cells) => {
      for (const c of Array.isArray(cells) ? cells : []) {
        if (!c || typeof c !== 'object') continue;
        let line = strOr(c.kind, 'hooks') + ': ' + strOr(c.status, 'unknown');
        if (typeof c.error === 'string' && c.error) line += ' - ' + c.error;
        if (typeof c.errorKind === 'string' && c.errorKind) line += ' (' + c.errorKind + ')';
        if (typeof c.hint === 'string' && c.hint) line += ' - ' + c.hint;
        out.push({ where, line });
      }
    };
    if (held) {
      take('This conversation', held.session && held.session.errors);
      take('Settings', held.ws && held.ws.errors);
    }
    return out;
  }
  function hooksTimeoutWord(it) {
    if (it.timeout === null) return '';
    // Seconds for a command, http or prompt hook; a function hook, and a
    // legacy command value of 1000 or more, are milliseconds.
    const secs = it.type === 'function' || it.timeout >= 1000 ? it.timeout / 1000 : it.timeout;
    return 'timeout ' + (Math.round(secs * 10) / 10) + 's';
  }
  var HOOKS_ORIGIN_WORDS = {
    session: 'this conversation',
    project: 'project settings',
    user: 'user settings',
    system: 'system settings',
    extensions: 'an extension',
    workspace: 'workspace settings',
  };
  function hooksWhat(it) {
    if (it.type === 'command') return it.command || 'a command';
    if (it.type === 'http') return it.host ? 'http ' + it.host : 'an http request';
    if (it.type === 'prompt') return 'a prompt to the model';
    if (it.type === 'function') return 'a function';
    return it.type;
  }
  function hooksCountWord(n) {
    return n + (n === 1 ? ' hook' : ' hooks');
  }
  // The row: how many hooks, and how many problems in the warning colour.
  // Nothing until the page has read them.
  function hooksRowRender(el, held) {
    if (!el) return;
    let text = '';
    let bad = '';
    if (held) {
      const it = hooksItems(held);
      const probs = hooksProblems(held).length;
      const disabled = held.session && held.session.disabled === true;
      text = hooksCountWord(it.session.length + it.settings.length) + (disabled ? ', all off' : '');
      if (probs > 0) bad = probs + (probs === 1 ? ' error' : ' errors');
    }
    const key = text + '|' + bad;
    if (el.dataset.key === key) return;
    el.dataset.key = key;
    el.textContent = '';
    if (text) el.appendChild(document.createTextNode(text));
    if (bad) {
      if (text) el.appendChild(document.createTextNode(' · '));
      const s = document.createElement('span');
      s.className = 'hv-bad';
      s.textContent = bad;
      el.appendChild(s);
    }
  }
  function hooksCard(it) {
    const card = document.createElement('div');
    card.className = 'hk';
    card.dataset.enabled = it.enabled ? 'true' : 'false';
    card.dataset.origin = it.origin;
    const top = document.createElement('div');
    top.className = 'hk-top';
    const ev = document.createElement('strong');
    ev.className = 'hk-ev';
    ev.textContent = it.eventName;
    top.appendChild(ev);
    if (it.matcher) {
      const m = document.createElement('span');
      m.className = 'hk-m';
      m.textContent = 'matches ' + it.matcher;
      top.appendChild(m);
    }
    if (!it.enabled) {
      const off = document.createElement('span');
      off.className = 'hk-off';
      off.textContent = 'off';
      top.appendChild(off);
    }
    card.appendChild(top);
    const what = document.createElement('div');
    what.className = 'hk-what';
    what.textContent = hooksWhat(it);
    card.appendChild(what);
    if (it.name || it.description) {
      const d = document.createElement('div');
      d.className = 'hk-desc';
      d.textContent = it.name && it.description ? it.name + ': ' + it.description : it.name || it.description;
      card.appendChild(d);
    }
    const meta = [HOOKS_ORIGIN_WORDS[it.source] || it.source];
    if (it.skill) meta.push('skill ' + it.skill);
    meta.push(it.type);
    const tw = hooksTimeoutWord(it);
    if (tw) meta.push(tw);
    const mt = document.createElement('div');
    mt.className = 'hk-meta';
    mt.textContent = meta.join(' · ');
    card.appendChild(mt);
    return card;
  }
  function renderHooksSheet() {
    if (!hooksSheet.open) return;
    const held = hooksHeld(hooksSheet.sid);
    const it = hooksItems(held);
    const writable = goalWritable();
    const banner = $('hooks-banner');
    const off = !!(held && held.session && held.session.disabled === true);
    banner.hidden = !off;
    h1Text(banner, off ? 'All hooks are switched off in this conversation. They are listed, and none will run.' : '');
    const probs = hooksProblems(held);
    const pbox = $('hooks-problems');
    pbox.hidden = probs.length === 0;
    pbox.textContent = '';
    for (const p of probs) {
      const row = document.createElement('p');
      row.className = 'hp';
      const k = document.createElement('span');
      k.className = 'hp-k';
      k.textContent = p.where + ': ';
      row.appendChild(k);
      row.appendChild(document.createTextNode(p.line));
      pbox.appendChild(row);
    }
    const list = $('hooks-list');
    list.textContent = '';
    const group = (title, items) => {
      if (items.length === 0) return;
      const g = document.createElement('div');
      g.className = 'cv-grp';
      g.textContent = title + ' (' + items.length + ')';
      list.appendChild(g);
      for (const x of items) list.appendChild(hooksCard(x));
    };
    group('In this conversation', it.session);
    group('From your settings', it.settings);
    const none = it.session.length + it.settings.length === 0;
    h1Text(
      $('hooks-empty'),
      hooksSheet.readNote ||
        (held === null
          ? hooksSheet.oldDaemon
            ? 'This daemon does not report hooks.'
            : 'Reading the hooks...'
          : none
            ? writable
              ? 'No hooks are configured for this conversation.'
              : 'No hooks have been registered in this conversation.'
            : ''),
    );
    h1Text(
      $('hooks-scope'),
      held === null
        ? ''
        : writable
          ? held.wsNote
          : 'Hooks from the settings files are listed for a token that can write. This one shows only what this conversation registered.',
    );
    $('hooks-scope').dataset.tone = writable && held && held.wsNote ? 'err' : '';
    $('hooks-refresh').disabled = hooksSheet.reading.has(hooksSheet.sid);
    h1Text($('hooks-note'), hooksSheet.note);
  }
  function hooksReadNote(r) {
    if (r.code === 'hooks_unsupported') return 'This daemon does not report hooks.';
    if (r.code === 'session_not_found') return 'The daemon does not have this conversation open.';
    return 'The hooks could not be read: ' + rcDetail(r);
  }
  // One read at a time per session; what it finds is what the page holds.
  function hooksRead(sid) {
    if (!sid || hooksSheet.oldDaemon) return Promise.resolve(null);
    const inflight = hooksSheet.reading.get(sid);
    if (inflight) return inflight;
    const p = (async () => {
      try {
        const r = await convCall('/session/' + encodeURIComponent(sid) + '/hooks');
        if (!(r.ok && r.body && Array.isArray(r.body.hooks))) {
          if (!r.ok && r.code === 'hooks_unsupported') hooksSheet.oldDaemon = true;
          if (hooksSheet.open && hooksSheet.sid === sid) {
            hooksSheet.readNote = r.ok ? 'The hooks could not be read.' : hooksReadNote(r);
          }
          return null;
        }
        let ws = null;
        let wsNote = '';
        if (goalWritable()) {
          const cwd = typeof r.body.workspaceCwd === 'string' ? r.body.workspaceCwd : '';
          const w = await convCall('/rc/workspace/hooks' + (cwd ? '?workspace=' + encodeURIComponent(cwd) : ''));
          if (w.ok && w.body && Array.isArray(w.body.hooks)) ws = w.body;
          else wsNote = 'The hooks from your settings could not be read: ' + rcDetail(w);
        }
        hooksSheet.known.set(sid, { session: r.body, ws, wsNote, at: Date.now() });
        if (hooksSheet.open && hooksSheet.sid === sid) hooksSheet.readNote = '';
        return hooksHeld(sid);
      } finally {
        hooksSheet.reading.delete(sid);
        if (hooksSheet.open && hooksSheet.sid === sid) renderHooksSheet();
        renderConvRows();
      }
    })();
    hooksSheet.reading.set(sid, p);
    return p;
  }
  // A turn ending asks again; a burst of frames asks once.
  function hooksRefreshSoon() {
    if (!hooksOn() || !ctx.watchedSessionId || hooksSheet.oldDaemon) return;
    const sid = ctx.watchedSessionId;
    if (hooksSheet.timer) clearTimeout(hooksSheet.timer);
    hooksSheet.timer = setTimeout(() => {
      hooksSheet.timer = null;
      void hooksRead(sid);
    }, 250);
  }
  // Opening More reads the hooks once, so the row says what it holds.
  new MutationObserver(() => {
    if ($('more-screen').hidden || !hooksOn() || !ctx.watchedSessionId) return;
    const k = hooksSheet.known.get(ctx.watchedSessionId);
    if (!k || Date.now() - k.at > 15000) void hooksRead(ctx.watchedSessionId);
  }).observe($('more-screen'), { attributes: true, attributeFilter: ['hidden'] });
  function openHooksSheet() {
    if (!hooksOn() || !ctx.watchedSessionId) return;
    hooksSheet.gen += 1;
    if (!hooksSheet.open) {
      hooksSheet.opener = document.activeElement;
      hooksSheet.open = true;
      $('hooks-sheet').hidden = false;
    }
    closeH1Menu(false);
    hooksSheet.sid = ctx.watchedSessionId;
    hooksSheet.readNote = '';
    hooksSheet.note = '';
    renderHooksSheet();
    void hooksRead(hooksSheet.sid);
    $('hooks-close').focus({ preventScroll: true });
  }
  function closeHooksSheet(refocus) {
    if (!hooksSheet.open) return;
    hooksSheet.open = false;
    hooksSheet.gen += 1;
    $('hooks-sheet').hidden = true;
    const back = hooksSheet.opener;
    hooksSheet.opener = null;
    if (refocus && back && back.isConnected) back.focus({ preventScroll: true });
  }
  async function hooksRefresh() {
    const sid = hooksSheet.sid;
    if (!sid || hooksSheet.reading.has(sid)) return;
    hooksSheet.note = 'Reading the hooks...';
    renderHooksSheet();
    const held = await hooksRead(sid);
    if (!hooksSheet.open || hooksSheet.sid !== sid) return;
    hooksSheet.note = held ? 'Read just now.' : '';
    renderHooksSheet();
  }
  $('more-hooks').addEventListener('click', () => {
    setMoreOpen(false);
    openHooksSheet();
  });
  $('hooks-close').addEventListener('click', () => closeHooksSheet(true));
  $('hooks-refresh').addEventListener('click', () => void hooksRefresh());
  $('hooks-sheet').addEventListener('click', (e) => {
    if (e.target === $('hooks-sheet')) closeHooksSheet(true);
  });
  $('hooks-sheet').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    closeHooksSheet(true);
  });

  return {
    convCall,
    goalFromFrame,
    goalRefreshSoon,
    hooksRefreshSoon,
    orgCwd,
    orgEl,
    srcInput,
  };
  });
})();
