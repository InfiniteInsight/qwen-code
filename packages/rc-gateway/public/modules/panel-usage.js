/* Usage & token analytics dashboard panel (#329). */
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

  register('usage', function (ctx) {
    const { $, panelAuthHeaders, describeFailure, failureOf, token } = ctx;

    const VALID_RANGES = ['today', 'week', 'month'];

    function usageDashboardOn() {
      const rc = ctx.caps && ctx.caps.remoteControl;
      if (!rc || rc.usageDashboard !== true) return false;
      return rc.ownerScope === true || rc.writeScope === true;
    }

    const usageState = {
      range: 'today',
      loading: false,
      note: '',
      data: null,
    };

    function formatCompactTokens(value) {
      const n =
        typeof value === 'number' && Number.isFinite(value) && value >= 0
          ? value
          : 0;
      if (n < 1000) return String(Math.round(n));
      if (n < 1_000_000) {
        const k = n / 1000;
        return (k >= 100 ? k.toFixed(0) : k.toFixed(1)) + 'K';
      }
      if (n < 1_000_000_000) {
        const m = n / 1_000_000;
        return (m >= 100 ? m.toFixed(0) : m.toFixed(2)) + 'M';
      }
      const b = n / 1_000_000_000;
      return b.toFixed(2) + 'B';
    }

    function formatInt(value) {
      const n =
        typeof value === 'number' && Number.isFinite(value)
          ? Math.round(value)
          : 0;
      return n.toLocaleString();
    }

    function formatPct(fraction) {
      const f =
        typeof fraction === 'number' && Number.isFinite(fraction)
          ? Math.max(0, Math.min(1, fraction))
          : 0;
      return (f * 100).toFixed(1) + '%';
    }

    function setUsageNote(text) {
      usageState.note = text || '';
      const el = $('usage-note');
      if (!el) return;
      el.textContent = usageState.note;
      el.hidden = !usageState.note;
    }

    function syncRangeButtons() {
      for (const r of VALID_RANGES) {
        const btn = $('usage-range-' + r);
        if (btn) btn.setAttribute('aria-selected', String(usageState.range === r));
      }
      const refBtn = $('usage-refresh');
      if (refBtn) refBtn.disabled = usageState.loading;
    }

    function addKpiCard(container, label, value, sub) {
      const card = document.createElement('div');
      card.className = 'usage-kpi';
      const lbl = document.createElement('div');
      lbl.className = 'usage-kpi-label';
      lbl.textContent = label;
      const val = document.createElement('div');
      val.className = 'usage-kpi-val';
      val.textContent = value;
      card.appendChild(lbl);
      card.appendChild(val);
      if (sub) {
        const subEl = document.createElement('div');
        subEl.className = 'usage-kpi-sub';
        subEl.textContent = sub;
        card.appendChild(subEl);
      }
      container.appendChild(card);
    }

    function renderUsageKpis(data) {
      const wrap = $('usage-kpis');
      if (!wrap) return;
      wrap.textContent = '';
      const s = data && data.summary ? data.summary : null;
      if (!s) {
        if (usageState.loading) {
          const loading = document.createElement('div');
          loading.className = 'cfg-meta';
          loading.textContent = 'Loading usage analytics...';
          wrap.appendChild(loading);
        }
        return;
      }
      addKpiCard(
        wrap,
        'Total tokens',
        formatCompactTokens(s.totalTokens),
        'In ' +
          formatCompactTokens(s.inputTokens) +
          ' / Out ' +
          formatCompactTokens(s.outputTokens),
      );
      addKpiCard(
        wrap,
        'Cache read rate',
        formatPct(s.cacheReadRate),
        'Cached ' + formatCompactTokens(s.cachedTokens),
      );
      addKpiCard(wrap, 'Requests', formatInt(s.requests));
      addKpiCard(wrap, 'Sessions', formatInt(s.sessions));
      addKpiCard(wrap, 'Tool calls', formatInt(s.toolCalls));
      addKpiCard(
        wrap,
        'Lines +/-',
        '+' + formatInt(s.linesAdded) + ' / -' + formatInt(s.linesRemoved),
      );
    }

    function renderUsageModels(data) {
      const list = $('usage-models-list');
      const empty = $('usage-models-empty');
      if (!list || !empty) return;
      list.textContent = '';
      const models =
        data && Array.isArray(data.models) ? data.models : [];
      empty.hidden = models.length > 0 || usageState.loading;
      for (const m of models) {
        const row = document.createElement('div');
        row.className = 'usage-model-row';

        const head = document.createElement('div');
        head.className = 'usage-model-head';
        const name = document.createElement('span');
        name.className = 'usage-model-name';
        name.textContent = String(m.model || 'unknown');
        const stats = document.createElement('span');
        stats.className = 'usage-model-stats';
        stats.textContent =
          formatCompactTokens(m.totalTokens) +
          ' (' +
          formatPct(m.share) +
          ') | cache ' +
          formatPct(m.cacheReadRate);
        head.appendChild(name);
        head.appendChild(stats);
        row.appendChild(head);

        const track = document.createElement('div');
        track.className = 'usage-bar-track';
        const fill = document.createElement('div');
        fill.className = 'usage-bar-fill';
        const sharePct =
          typeof m.share === 'number' && Number.isFinite(m.share)
            ? Math.max(0, Math.min(100, Math.round(m.share * 100)))
            : 0;
        fill.style.width = (sharePct > 0 ? Math.max(2, sharePct) : 0) + '%';
        track.appendChild(fill);
        row.appendChild(track);

        list.appendChild(row);
      }
    }

    function renderUsageActivity(data) {
      const chart = $('usage-activity-chart');
      const title = $('usage-activity-title');
      const empty = $('usage-activity-empty');
      if (!chart || !empty) return;
      chart.textContent = '';

      const useHourly =
        usageState.range === 'today' &&
        data &&
        data.hourly &&
        Array.isArray(data.hourly.hours) &&
        data.hourly.hours.length > 0;

      if (useHourly) {
        if (title) {
          title.textContent =
            'Hourly activity' +
            (data.hourly.date ? ' (' + String(data.hourly.date) + ')' : '');
        }
        const hours = data.hourly.hours;
        let maxTokens = 0;
        for (const h of hours) {
          const t = Number(h && h.totalTokens) || 0;
          if (t > maxTokens) maxTokens = t;
        }
        empty.hidden = maxTokens > 0 || usageState.loading;
        const bars = document.createElement('div');
        bars.className = 'usage-bars usage-bars-hourly';
        for (const h of hours) {
          const tokens = Number(h && h.totalTokens) || 0;
          const hr = Number(h && h.hour);
          const col = document.createElement('div');
          col.className = 'usage-bar-col';
          const hrLabel = Number.isFinite(hr)
            ? String(hr).padStart(2, '0')
            : '';
          col.title =
            hrLabel +
            ':00 - ' +
            formatCompactTokens(tokens) +
            ' tokens (' +
            formatInt(h && h.requests) +
            ' req)';

          const slot = document.createElement('div');
          slot.className = 'usage-bar-slot';
          const bar = document.createElement('div');
          bar.className =
            'usage-bar-vert' +
            (h && h.status === 'current' ? ' is-current' : '');
          const pct =
            maxTokens > 0 && tokens > 0
              ? Math.max(6, Math.round((tokens / maxTokens) * 100))
              : 0;
          bar.style.height = pct + '%';
          slot.appendChild(bar);
          col.appendChild(slot);

          const lbl = document.createElement('span');
          lbl.className = 'usage-bar-lbl';
          lbl.textContent =
            hr === 0 || hr === 6 || hr === 12 || hr === 18 || hr === 23
              ? hrLabel
              : '';
          col.appendChild(lbl);
          bars.appendChild(col);
        }
        chart.appendChild(bars);
        return;
      }

      if (title) {
        title.textContent =
          usageState.range === 'week'
            ? 'Daily activity (7d)'
            : usageState.range === 'month'
              ? 'Daily activity (30d)'
              : 'Daily activity';
      }
      const daily = data && Array.isArray(data.daily) ? data.daily : [];
      let maxTokens = 0;
      for (const d of daily) {
        const t = Number(d && d.tokens) || 0;
        if (t > maxTokens) maxTokens = t;
      }
      empty.hidden = daily.length > 0 || usageState.loading;
      if (daily.length === 0) return;

      const bars = document.createElement('div');
      bars.className = 'usage-bars usage-bars-daily';
      const step = daily.length > 10 ? Math.ceil(daily.length / 5) : 1;
      for (let i = 0; i < daily.length; i++) {
        const d = daily[i];
        const tokens = Number(d && d.tokens) || 0;
        const dateStr = String((d && d.date) || '');
        const col = document.createElement('div');
        col.className = 'usage-bar-col';
        col.title =
          dateStr +
          ': ' +
          formatCompactTokens(tokens) +
          ' tokens (' +
          formatInt(d && d.sessions) +
          ' sessions)';

        const slot = document.createElement('div');
        slot.className = 'usage-bar-slot';
        const bar = document.createElement('div');
        bar.className = 'usage-bar-vert';
        const pct =
          maxTokens > 0 && tokens > 0
            ? Math.max(6, Math.round((tokens / maxTokens) * 100))
            : 0;
        bar.style.height = pct + '%';
        slot.appendChild(bar);
        col.appendChild(slot);

        const lbl = document.createElement('span');
        lbl.className = 'usage-bar-lbl';
        const showLabel = i === 0 || i === daily.length - 1 || i % step === 0;
        lbl.textContent = showLabel ? dateStr.slice(5) : '';
        col.appendChild(lbl);
        bars.appendChild(col);
      }
      chart.appendChild(bars);
    }

    function renderUsageHeatmap(data) {
      const grid = $('usage-heatmap-grid');
      const meta = $('usage-heatmap-meta');
      const empty = $('usage-heatmap-empty');
      if (!grid || !empty) return;
      grid.textContent = '';

      const hm =
        data && data.heatmap && typeof data.heatmap === 'object'
          ? data.heatmap
          : null;
      const keys = hm ? Object.keys(hm).sort() : [];
      empty.hidden = keys.length > 0 || usageState.loading;
      if (meta) meta.textContent = '';
      if (keys.length === 0) return;

      let maxTokens = 0;
      let activeDays = 0;
      for (const k of keys) {
        const cell = hm[k];
        const t = Number(cell && cell.tokens) || 0;
        if (t > 0) activeDays++;
        if (t > maxTokens) maxTokens = t;
      }

      if (meta) {
        meta.textContent =
          String(activeDays) +
          ' active days in last ' +
          String(keys.length) +
          ' days';
      }

      for (const k of keys) {
        const cellData = hm[k];
        const tokens = Number(cellData && cellData.tokens) || 0;
        const rate = Number(cellData && cellData.cacheReadRate) || 0;
        let lvl = 0;
        if (tokens > 0 && maxTokens > 0) {
          const ratio = tokens / maxTokens;
          if (ratio >= 0.75) lvl = 4;
          else if (ratio >= 0.5) lvl = 3;
          else if (ratio >= 0.25) lvl = 2;
          else lvl = 1;
        }
        const cell = document.createElement('div');
        cell.className = 'usage-hm-cell lvl-' + String(lvl);
        cell.title =
          k +
          ': ' +
          formatCompactTokens(tokens) +
          ' tokens (cache ' +
          formatPct(rate) +
          ')';
        cell.setAttribute('aria-label', cell.title);
        grid.appendChild(cell);
      }
    }

    function renderUsageSkills(data) {
      const list = $('usage-skills-list');
      const empty = $('usage-skills-empty');
      if (!list || !empty) return;
      list.textContent = '';
      const skills =
        data && Array.isArray(data.skills) ? data.skills : [];
      empty.hidden = skills.length > 0 || usageState.loading;
      for (const sk of skills) {
        const row = document.createElement('div');
        row.className = 'usage-skill-row';
        const name = document.createElement('span');
        name.className = 'usage-skill-name';
        name.textContent = String((sk && sk.name) || '');
        const count = document.createElement('span');
        count.className = 'cfg-badge';
        count.textContent = formatInt(sk && sk.count) + ' calls';
        row.appendChild(name);
        row.appendChild(count);
        list.appendChild(row);
      }
    }

    function renderUsagePanel() {
      syncRangeButtons();
      const updatedEl = $('usage-updated');
      if (updatedEl) {
        if (usageState.data && typeof usageState.data.generatedAt === 'string') {
          const d = new Date(usageState.data.generatedAt);
          updatedEl.textContent = Number.isNaN(d.getTime())
            ? usageState.data.generatedAt
            : 'Updated ' + d.toLocaleTimeString();
        } else {
          updatedEl.textContent = '';
        }
      }
      renderUsageKpis(usageState.data);
      renderUsageModels(usageState.data);
      renderUsageActivity(usageState.data);
      renderUsageHeatmap(usageState.data);
      renderUsageSkills(usageState.data);
    }

    async function loadUsageDashboard(refresh) {
      if (!token() || !usageDashboardOn()) return;
      usageState.loading = true;
      setUsageNote('');
      renderUsagePanel();
      try {
        const params = new URLSearchParams();
        params.set('range', usageState.range);
        params.set('heatmapDays', '183');
        if (refresh) params.set('refresh', '1');
        const res = await fetch('/rc/usage/dashboard?' + params.toString(), {
          headers: panelAuthHeaders(false),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) {
          setUsageNote(
            describeFailure(res, body, 'loading usage analytics'),
          );
          return;
        }
        usageState.data = body;
      } catch (e) {
        setUsageNote(failureOf(e, 'loading usage analytics'));
      } finally {
        usageState.loading = false;
        renderUsagePanel();
      }
    }

    function setUsageRange(range) {
      if (!VALID_RANGES.includes(range)) return;
      usageState.range = range;
      renderUsagePanel();
      void loadUsageDashboard(false);
    }

    for (const r of VALID_RANGES) {
      const btn = $('usage-range-' + r);
      if (btn) {
        btn.addEventListener('click', () => setUsageRange(r));
      }
    }
    const refreshBtn = $('usage-refresh');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        void loadUsageDashboard(true);
      });
    }

    return {
      usageDashboardOn,
      usageState,
      formatCompactTokens,
      formatPct,
      setUsageNote,
      setUsageRange,
      renderUsagePanel,
      loadUsageDashboard,
    };
  });
})();
