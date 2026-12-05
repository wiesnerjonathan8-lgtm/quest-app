(function () {
  const STORAGE_KEY = 'quest_app_state_v1';
  const SYNC_CONFIG_KEY = 'quest_onedrive_config_v1';
  const GCAL_CACHE_KEY = 'quest_gcal_cache_v1';

  const DEFAULT_DATA = () => ({
    version: 1,
    updatedAt: new Date().toISOString(),
    areas: [
      { id: 'area-work', name: 'Deep Work & Projekte', color: '#6366f1' },
      { id: 'area-health', name: 'Gesundheit & Fokus', color: '#10b981' }
    ],
    goals: [
      { id: 'goal-1', areaId: 'area-work', title: 'Wichtige Aufgaben umsetzen', weeklyTargetHours: 10 },
      { id: 'goal-2', areaId: 'area-health', title: 'Training & Regeneration', weeklyTargetHours: 4 }
    ],
    tasks: [],
    activeTimer: null, // { taskId, startedAt }
    timeEntries: [],   // { id, taskId, goalId, startedAt, endedAt, durationSeconds }
    reflections: []    // { id, weekKey, good, drain, next, createdAt }
  });

  let state = loadState();
  let timerInterval = null;
  let syncTimeout = null;
  let weekOffset = 0;
  let selectedMobileDate = null;
  let draggedTaskId = null;
  let calWeekOffset = 0;
  let calMobileDate = null;
  let calendarEvents = loadCachedCalendarEvents();
  let otherTasksCollapsed = true;

  // --- Utilities ---
  function uid(prefix) {
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  function todayIso() {
    const d = new Date();
    const off = d.getTimezoneOffset() * 60000;
    return new Date(d.getTime() - off).toISOString().slice(0, 10);
  }

  function getIsoWeekKey(dateObj = new Date()) {
    const d = new Date(Date.UTC(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate()));
    const dayNum = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
    return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
  }

  function isSameIsoWeek(isoString, weekKey) {
    if (!isoString) return false;
    return getIsoWeekKey(new Date(isoString)) === weekKey;
  }

  function formatHMS(totalSeconds) {
    const s = Math.max(0, Math.floor(totalSeconds));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    return [hrs, mins, secs].map((v) => String(v).padStart(2, '0')).join(':');
  }

  function formatHours(seconds) {
    return (seconds / 3600).toFixed(1);
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  // --- Persistence & Sync ---
  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return DEFAULT_DATA();
      const parsed = JSON.parse(raw);
      return { ...DEFAULT_DATA(), ...parsed };
    } catch {
      return DEFAULT_DATA();
    }
  }

  function saveState(triggerSync = true) {
    state.updatedAt = new Date().toISOString();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    if (triggerSync) {
      scheduleCloudPush();
    }
  }

  function setSyncUi(status, label) {
    const dot = document.getElementById('sync-dot');
    const txt = document.getElementById('sync-label');
    dot.className = `sync-dot ${status}`;
    txt.textContent = label;
  }

  function scheduleCloudPush() {
    if (!window.QuestCloudSync || !window.QuestCloudSync.isSignedIn()) return;
    clearTimeout(syncTimeout);
    syncTimeout = setTimeout(() => syncWithOneDrive(true), 700);
  }

  function loadCachedCalendarEvents() {
    try {
      return JSON.parse(localStorage.getItem(GCAL_CACHE_KEY) || '[]');
    } catch {
      return [];
    }
  }

  async function loadCalendarEventsForWeek() {
    const hint = document.getElementById('cal-sync-hint');
    if (!window.QuestCloudSync || !window.QuestCloudSync.isSignedIn()) {
      if (hint) hint.textContent = 'Google-Login im Zahnrad aktivieren für Kalender-Termine';
      return;
    }
    const days = getWeekDays(calWeekOffset);
    if (hint) hint.textContent = 'Lade Google Kalender...';
    try {
      calendarEvents = await window.QuestCloudSync.fetchCalendarEvents(days[0].iso, days[6].iso);
      localStorage.setItem(GCAL_CACHE_KEY, JSON.stringify(calendarEvents));
      if (hint) hint.textContent = `${calendarEvents.length} Google-Termine geladen`;
      renderCalendar();
    } catch (err) {
      console.error('Calendar load error:', err);
      if (hint) hint.textContent = 'Kalender-Fehler (Calendar API aktivieren & neu anmelden)';
    }
  }

  async function syncWithOneDrive(pushOnly = false) {
    if (!window.QuestCloudSync || !window.QuestCloudSync.isSignedIn()) {
      setSyncUi('', 'Lokal');
      return;
    }
    setSyncUi('syncing', 'Synct...');
    try {
      const remoteResult = await window.QuestCloudSync.pullAll(state);
      if (!pushOnly && remoteResult.mergedState) {
        state = remoteResult.mergedState;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        renderAll();
      }
      await window.QuestCloudSync.pushState(state);
      setSyncUi('synced', 'Google Drive');
      if (!pushOnly) {
        loadCalendarEventsForWeek();
      }
    } catch (err) {
      console.error('Google Drive Sync Error:', err);
      setSyncUi('error', navigator.onLine ? 'Sync-Fehler' : 'Offline');
    }
  }

  // --- Domain Helpers ---
  function getActiveTask() {
    return state.tasks.find((t) => t.status === 'active') || null;
  }

  function getGoal(goalId) {
    return state.goals.find((g) => g.id === goalId) || null;
  }

  function getArea(areaId) {
    return state.areas.find((a) => a.id === areaId) || null;
  }

  function getTaskLoggedSeconds(taskId) {
    let total = state.timeEntries
      .filter((e) => e.taskId === taskId)
      .reduce((acc, e) => acc + (e.durationSeconds || 0), 0);
    if (state.activeTimer && state.activeTimer.taskId === taskId) {
      total += Math.max(0, Math.floor((Date.now() - state.activeTimer.startedAt) / 1000));
    }
    return total;
  }

  function getGoalWeekSeconds(goalId, weekKey = getIsoWeekKey()) {
    let total = state.timeEntries
      .filter((e) => e.goalId === goalId && isSameIsoWeek(e.startedAt, weekKey))
      .reduce((acc, e) => acc + (e.durationSeconds || 0), 0);
    if (state.activeTimer) {
      const activeTask = state.activeTimer.taskId ? state.tasks.find((t) => t.id === state.activeTimer.taskId) : null;
      const activeGoalId = state.activeTimer.goalId || (activeTask && activeTask.goalId);
      if (activeGoalId === goalId) {
        total += Math.max(0, Math.floor((Date.now() - state.activeTimer.startedAt) / 1000));
      }
    }
    return total;
  }

  // --- Core Actions (Single-Task / Direct Quest Goal + Timer) ---
  function startTimerForGoal(goalId) {
    if (state.activeTimer && !state.activeTimer.taskId && state.activeTimer.goalId === goalId) {
      stopTimer();
      return;
    }
    stopTimer();
    const goal = getGoal(goalId);
    if (!goal) return;
    state.tasks.forEach((t) => {
      if (t.status === 'active') t.status = 'backlog';
    });
    state.activeTimer = { taskId: null, goalId: goal.id, title: goal.title, startedAt: Date.now() };
    saveState();
    renderAll();
  }

  function startTimerForTask(taskId) {
    if (state.activeTimer && state.activeTimer.taskId === taskId) {
      stopTimer();
      return;
    }
    stopTimer();
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) return;
    state.tasks.forEach((t) => {
      if (t.status === 'active') t.status = 'backlog';
    });
    task.status = 'active';
    state.activeTimer = { taskId: task.id, goalId: task.goalId || null, title: task.title, startedAt: Date.now() };
    saveState();
    renderAll();
  }

  function stopTimer() {
    if (!state.activeTimer) return;
    const { taskId, goalId, title, startedAt } = state.activeTimer;
    const endedAt = Date.now();
    const durationSeconds = Math.max(1, Math.floor((endedAt - startedAt) / 1000));
    const task = taskId ? state.tasks.find((t) => t.id === taskId) : null;
    const resolvedGoalId = goalId || (task ? task.goalId : null);
    const goal = resolvedGoalId ? getGoal(resolvedGoalId) : null;
    state.timeEntries.push({
      id: uid('te'),
      taskId: taskId || null,
      goalId: resolvedGoalId,
      title: title || (task ? task.title : (goal ? goal.title : 'Quest')),
      startedAt: new Date(startedAt).toISOString(),
      endedAt: new Date(endedAt).toISOString(),
      durationSeconds
    });
    state.activeTimer = null;
    saveState();
    renderAll();
  }

  function activateTask(taskId, autoStart = false) {
    stopTimer();
    state.tasks.forEach((t) => {
      if (t.status === 'active') t.status = 'backlog';
    });
    const target = state.tasks.find((t) => t.id === taskId);
    if (target) {
      target.status = 'active';
      if (autoStart) {
        state.activeTimer = { taskId: target.id, goalId: target.goalId || null, title: target.title, startedAt: Date.now() };
      }
    }
    saveState();
    switchTab('focus');
    renderAll();
  }

  function completeTaskById(taskId) {
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) return;
    if (state.activeTimer && state.activeTimer.taskId === taskId) {
      stopTimer();
    }
    task.status = 'done';
    task.completedAt = new Date().toISOString();
    saveState();
    showToast('Task erledigt! Ab in die Done-Liste.');
    renderAll();
  }

  function formatHM(totalSeconds) {
    const mins = Math.floor(Math.max(0, totalSeconds) / 60);
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return `${h}h ${String(m).padStart(2, '0')}m`;
  }

  // --- Rendering ---
  function renderFocus() {
    const today = todayIso();
    const weekKey = getIsoWeekKey();

    // Header Datum & Fortschritt
    const dateTitle = document.getElementById('home-date-title');
    if (dateTitle) {
      dateTitle.textContent = new Date().toLocaleDateString('de-DE', {
        weekday: 'long', day: 'numeric', month: 'long'
      });
    }

    let todaySecs = getDayLoggedSeconds(today);
    let weekSecs = state.timeEntries
      .filter((e) => isSameIsoWeek(e.startedAt, weekKey))
      .reduce((a, b) => a + (b.durationSeconds || 0), 0);
    if (state.activeTimer) {
      const liveSec = Math.max(0, Math.floor((Date.now() - state.activeTimer.startedAt) / 1000));
      todaySecs += liveSec;
      weekSecs += liveSec;
    }

    const totalTargetHours = state.goals.reduce((a, g) => a + (Number(g.weeklyTargetHours) || 0), 0) || 1;
    const weekPct = Math.min(100, Math.round(((weekSecs / 3600) / totalTargetHours) * 100));

    document.getElementById('home-today-time').textContent = `${formatHM(todaySecs)} heute`;
    document.getElementById('home-week-time').textContent = `${formatHours(weekSecs)} / ${totalTargetHours}h Woche`;
    document.getElementById('home-week-bar').style.width = `${weekPct}%`;

    // Active Timer Banner
    const banner = document.getElementById('active-timer-banner');
    const bannerDoneBtn = document.getElementById('banner-done-btn');
    if (state.activeTimer) {
      const liveSec = Math.max(0, Math.floor((Date.now() - state.activeTimer.startedAt) / 1000));
      const goal = state.activeTimer.goalId ? getGoal(state.activeTimer.goalId) : null;
      const area = goal ? getArea(goal.areaId) : null;
      document.getElementById('banner-dot').style.background = area ? area.color : '#fbbf24';
      document.getElementById('banner-title').textContent = state.activeTimer.title || (goal ? goal.title : 'Quest');
      document.getElementById('banner-clock').textContent = formatHMS(liveSec);
      bannerDoneBtn.classList.toggle('hidden', !state.activeTimer.taskId);
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }

    // PRIORITÄT 1: WOCHENZIELE (QUEST WORK)
    const questsBox = document.getElementById('home-quests-list');
    if (state.goals.length === 0) {
      questsBox.innerHTML = `<div class="card"><p class="hint-text">Noch keine Wochenziele angelegt. Klicke oben auf „Ziele verwalten“.</p></div>`;
    } else {
      questsBox.innerHTML = state.goals.map((g) => {
        const area = getArea(g.areaId);
        const color = area ? area.color : '#6366f1';
        const secs = getGoalWeekSeconds(g.id, weekKey);
        const hrs = secs / 3600;
        const pct = Math.min(100, Math.round((hrs / (g.weeklyTargetHours || 1)) * 100));
        const isRunning = !!(state.activeTimer && !state.activeTimer.taskId && state.activeTimer.goalId === g.id);
        const liveSession = isRunning ? formatHMS((Date.now() - state.activeTimer.startedAt) / 1000) : '';

        return `
          <div class="priority-quest-card ${isRunning ? 'is-running' : ''}">
            <div class="pq-top">
              <div class="pq-info">
                <div class="pq-title">${escapeHtml(g.title)}</div>
                <div class="pq-meta">
                  <span class="area-dot" style="background:${color}"></span>
                  <span>${escapeHtml(area ? area.name : 'Ziel')}</span>
                  <span>•</span>
                  <span>${hrs.toFixed(1)} / ${g.weeklyTargetHours} h (${pct}%)</span>
                  ${isRunning ? `<span class="pq-live-time">● ${liveSession}</span>` : ''}
                </div>
              </div>
              <div class="pq-actions">
                <button type="button" class="btn btn-sm ${isRunning ? 'btn-secondary' : 'btn-primary'}" data-start-goal="${g.id}">
                  ${isRunning ? '⏸ Pause' : '▶ Start'}
                </button>
              </div>
            </div>
            <div class="progress-track">
              <div class="progress-fill ${isRunning ? 'gold-fill' : ''}" style="width:${pct}%"></div>
            </div>
          </div>`;
      }).join('');
    }

    // PRIORITÄT 2: ZUSÄTZLICHE TASKS (OTHER - AUFKLAPPBAR)
    populateGoalSelect('quick-goal-select');
    const openTasks = state.tasks
      .filter((t) => t.status !== 'done')
      .sort((a, b) => {
        const aToday = a.scheduledDate === today ? 0 : 1;
        const bToday = b.scheduledDate === today ? 0 : 1;
        if (aToday !== bToday) return aToday - bToday;
        return (a.createdAt || '').localeCompare(b.createdAt || '');
      });

    document.getElementById('other-tasks-count').textContent = String(openTasks.length);
    document.getElementById('other-tasks-body').classList.toggle('collapsed', otherTasksCollapsed);
    document.getElementById('other-tasks-chevron').textContent = otherTasksCollapsed ? '▸' : '▾';

    const otherBox = document.getElementById('home-other-list');
    if (openTasks.length === 0) {
      otherBox.innerHTML = `<p class="hint-text">Keine zusätzlichen Tasks offen.</p>`;
    } else {
      otherBox.innerHTML = openTasks.map((t) => {
        const goal = getGoal(t.goalId);
        const area = goal ? getArea(goal.areaId) : null;
        const isRunning = !!(state.activeTimer && state.activeTimer.taskId === t.id);
        const liveSession = isRunning ? formatHMS((Date.now() - state.activeTimer.startedAt) / 1000) : '';
        return `
          <div class="priority-quest-card ${isRunning ? 'is-running' : ''}">
            <div class="pq-top">
              <div class="pq-info">
                <div class="pq-title">${escapeHtml(t.title)}</div>
                <div class="pq-meta">
                  <span class="area-dot" style="background:${area ? area.color : '#6366f1'}"></span>
                  <span>${escapeHtml(goal ? goal.title : 'Zusatz')}</span>
                  ${t.scheduledDate ? `<span>• ${escapeHtml(t.scheduledDate)}</span>` : ''}
                  ${isRunning ? `<span class="pq-live-time">● ${liveSession}</span>` : ''}
                </div>
              </div>
              <div class="pq-actions">
                <button type="button" class="btn-micro play" data-home-task-play="${t.id}">${isRunning ? '⏸' : '▶'}</button>
                <button type="button" class="btn-micro" data-home-task-done="${t.id}" title="Erledigt">✓</button>
                <button type="button" class="btn-micro" data-home-task-del="${t.id}" title="Löschen">✕</button>
              </div>
            </div>
          </div>`;
      }).join('');
    }
  }

  function renderDone() {
    const today = todayIso();
    const currentWeek = getIsoWeekKey();
    const todaySecs = state.timeEntries
      .filter((e) => e.startedAt.slice(0, 10) === today)
      .reduce((a, b) => a + b.durationSeconds, 0);
    const weekSecs = state.timeEntries
      .filter((e) => isSameIsoWeek(e.startedAt, currentWeek))
      .reduce((a, b) => a + b.durationSeconds, 0);

    document.getElementById('done-today-hours').textContent = `${formatHours(todaySecs)} h`;
    document.getElementById('done-week-hours').textContent = `${formatHours(weekSecs)} h`;

    const doneTasks = state.tasks
      .filter((t) => t.status === 'done')
      .sort((a, b) => new Date(b.completedAt || 0) - new Date(a.completedAt || 0));

    const container = document.getElementById('done-list-container');
    if (doneTasks.length === 0) {
      container.innerHTML = `<div class="card"><p class="hint-text">Noch keine abgeschlossenen Quests. Schließe deine erste Fokus-Aufgabe ab!</p></div>`;
      return;
    }

    const groups = { Heute: [], 'Diese Woche': [], Früher: [] };
    for (const t of doneTasks) {
      const compDate = (t.completedAt || '').slice(0, 10);
      if (compDate === today) groups.Heute.push(t);
      else if (isSameIsoWeek(t.completedAt, currentWeek)) groups['Diese Woche'].push(t);
      else groups.Früher.push(t);
    }

    let html = '';
    for (const [label, items] of Object.entries(groups)) {
      if (items.length === 0) continue;
      html += `<div class="group-label">${label}</div>`;
      for (const t of items) {
        const goal = getGoal(t.goalId);
        const area = goal ? getArea(goal.areaId) : null;
        const secs = getTaskLoggedSeconds(t.id);
        html += `
          <div class="list-item">
            <div class="list-item-main">
              <div class="list-item-title">${escapeHtml(t.title)}</div>
              <div class="list-item-sub">
                <span class="area-dot" style="background:${area ? area.color : '#6366f1'}"></span>
                <span>${escapeHtml(goal ? goal.title : 'Kein Ziel')}</span>
                <span>•</span>
                <span>${formatHMS(secs)}</span>
              </div>
            </div>
            <div class="list-item-actions">
              <button class="btn btn-sm btn-secondary" data-reopen-id="${t.id}">Nochmal</button>
              <button class="btn btn-sm btn-secondary" data-delete-done-id="${t.id}" title="Löschen">✕</button>
            </div>
          </div>`;
      }
    }
    container.innerHTML = html;
  }

  function populateGoalSelect(selectId) {
    const sel = document.getElementById(selectId);
    if (!sel) return;
    sel.innerHTML = state.goals.map((g) => {
      const area = getArea(g.areaId);
      return `<option value="${g.id}">${escapeHtml(area ? area.name + ' → ' : '')}${escapeHtml(g.title)}</option>`;
    }).join('');
  }

  function populateAreaSelect(selectId) {
    const sel = document.getElementById(selectId);
    if (!sel) return;
    sel.innerHTML = state.areas.map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('');
  }

  function getWeekDays(offsetWeeks = 0) {
    const now = new Date();
    const dayOfWeek = now.getDay() || 7; // Mon=1 .. Sun=7
    const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (dayOfWeek - 1) + offsetWeeks * 7);
    const names = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
    const days = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
      const off = d.getTimezoneOffset() * 60000;
      const iso = new Date(d.getTime() - off).toISOString().slice(0, 10);
      const dd = String(d.getDate()).padStart(2, '0');
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      days.push({ iso, shortName: names[i], dayNum: dd, label: `${dd}.${mm}.`, dateObj: d });
    }
    return days;
  }

  function getDayLoggedSeconds(isoDate) {
    return state.timeEntries
      .filter((e) => (e.startedAt || '').slice(0, 10) === isoDate)
      .reduce((acc, e) => acc + (e.durationSeconds || 0), 0);
  }

  function sortDayTasks(tasks) {
    return [...tasks].sort((a, b) => {
      // Done tasks at bottom
      if (a.status === 'done' && b.status !== 'done') return 1;
      if (a.status !== 'done' && b.status === 'done') return -1;
      // Optional scheduledTime ascending
      const ta = a.scheduledTime || '99:99';
      const tb = b.scheduledTime || '99:99';
      if (ta !== tb) return ta.localeCompare(tb);
      return (a.createdAt || '').localeCompare(b.createdAt || '');
    });
  }

  function renderWeekBoard() {
    const today = todayIso();
    const days = getWeekDays(weekOffset);
    if (!selectedMobileDate || !days.some((d) => d.iso === selectedMobileDate)) {
      selectedMobileDate = days.some((d) => d.iso === today) ? today : days[0].iso;
    }

    const weekKey = getIsoWeekKey(days[0].dateObj);
    const rangeLabel = document.getElementById('week-range-label');
    if (rangeLabel) {
      rangeLabel.textContent = `${weekKey} (${days[0].label} – ${days[6].label})`;
    }

    const dateInput = document.getElementById('pool-task-date');
    if (dateInput && !dateInput.value) {
      dateInput.value = selectedMobileDate;
    }

    // Mobile day pills
    const pillsEl = document.getElementById('mobile-day-pills');
    if (pillsEl) {
      pillsEl.innerHTML = days.map((d) => {
        const hasTasks = state.tasks.some((t) => t.scheduledDate === d.iso && t.status !== 'done');
        const cls = [
          'day-pill',
          d.iso === today ? 'today' : '',
          d.iso === selectedMobileDate ? 'selected' : ''
        ].filter(Boolean).join(' ');
        return `
          <button type="button" class="${cls}" data-select-day="${d.iso}">
            <span>${d.shortName}</span>
            <strong>${d.dayNum}</strong>
            ${hasTasks ? '<span class="day-pill-dot"></span>' : '<span style="height:7px"></span>'}
          </button>`;
      }).join('');
    }

    // Day move options HTML
    const moveOptions = (currentIso) => {
      let opts = `<option value="">Pool</option>`;
      for (const d of days) {
        opts += `<option value="${d.iso}" ${d.iso === currentIso ? 'selected' : ''}>${d.shortName} ${d.dayNum}.</option>`;
      }
      return opts;
    };

    // 7-day columns
    const boardEl = document.getElementById('week-board-container');
    if (!boardEl) return;

    boardEl.innerHTML = days.map((d) => {
      const dayTasks = sortDayTasks(state.tasks.filter((t) => t.scheduledDate === d.iso));
      const daySecs = getDayLoggedSeconds(d.iso);
      const colCls = [
        'day-col',
        d.iso === today ? 'today' : '',
        d.iso === selectedMobileDate ? 'mobile-visible' : ''
      ].filter(Boolean).join(' ');

      const tasksHtml = dayTasks.length === 0
        ? `<p class="hint-text" style="font-size:0.75rem;margin:4px 0;">Keine Quests</p>`
        : dayTasks.map((t) => {
            const goal = getGoal(t.goalId);
            const area = goal ? getArea(goal.areaId) : null;
            const color = area ? area.color : '#6366f1';
            const cardCls = [
              'day-task-card',
              t.status === 'active' ? 'is-active' : '',
              t.status === 'done' ? 'is-done' : ''
            ].filter(Boolean).join(' ');

            return `
              <div class="${cardCls}" style="border-left-color:${color}" draggable="true" data-drag-task="${t.id}">
                <div class="day-task-top">
                  <div class="day-task-title">${escapeHtml(t.title)}</div>
                  ${t.scheduledTime ? `<span class="day-task-time">${escapeHtml(t.scheduledTime)}</span>` : ''}
                </div>
                <div class="day-task-actions">
                  <div class="day-task-btns">
                    <button type="button" class="btn-micro play" data-activate-id="${t.id}" title="Sofort im Fokus starten">${t.status === 'active' ? 'Aktiv' : '▶'}</button>
                    <button type="button" class="btn-micro" data-delete-id="${t.id}" title="Löschen">✕</button>
                  </div>
                  <select class="day-move-select" data-move-task="${t.id}" title="Auf anderen Tag schieben">
                    ${moveOptions(d.iso)}
                  </select>
                </div>
              </div>`;
          }).join('');

      return `
        <div class="${colCls}" data-drop-date="${d.iso}">
          <div class="day-col-head">
            <div>
              <span class="day-col-name">${d.shortName}</span>
              <span class="day-col-date">${d.label}</span>
            </div>
            ${daySecs > 0 ? `<span class="day-col-hours">${formatHours(daySecs)}h</span>` : ''}
          </div>
          <div class="day-tasks">${tasksHtml}</div>
          <button type="button" class="day-quick-add" data-quick-day="${d.iso}">+ Quest</button>
        </div>`;
    }).join('');
  }

  function renderGoalsAndPool() {
    populateAreaSelect('new-goal-area');
    populateGoalSelect('pool-task-goal');
    renderWeekBoard();

    const weekKey = getIsoWeekKey();
    const goalsBox = document.getElementById('goals-list-container');
    goalsBox.innerHTML = state.goals.map((g) => {
      const area = getArea(g.areaId);
      const secs = getGoalWeekSeconds(g.id, weekKey);
      const hrs = secs / 3600;
      const pct = Math.min(100, Math.round((hrs / (g.weeklyTargetHours || 1)) * 100));
      return `
        <div class="goal-row">
          <div class="goal-row-top">
            <div class="goal-title-wrap">
              <span class="area-dot" style="background:${area ? area.color : '#6366f1'}"></span>
              <span>${escapeHtml(g.title)}</span>
            </div>
            <div class="goal-row-actions">
              <span class="goal-hours">${hrs.toFixed(1)} / ${g.weeklyTargetHours} h (${pct}%)</span>
              <button type="button" class="btn-micro" data-edit-goal-id="${g.id}" title="Stunden-Limit bearbeiten">✎</button>
              <button type="button" class="btn-micro" data-delete-goal-id="${g.id}" title="Wochenziel löschen">✕</button>
            </div>
          </div>
          <div class="progress-track">
            <div class="progress-fill" style="width:${pct}%"></div>
          </div>
        </div>`;
    }).join('');

    const days = getWeekDays(weekOffset);
    const dayOpts = days.map((d) => `<option value="${d.iso}">${d.shortName} ${d.dayNum}.</option>`).join('');
    const poolTasks = state.tasks.filter((t) => t.status === 'backlog' && !t.scheduledDate);
    const poolBox = document.getElementById('pool-list-container');
    if (poolTasks.length === 0) {
      poolBox.innerHTML = `<p class="hint-text">Alle offenen Aufgaben sind bereits auf Wochentage verteilt.</p>`;
      return;
    }

    poolBox.innerHTML = poolTasks.map((t) => {
      const goal = getGoal(t.goalId);
      const area = goal ? getArea(goal.areaId) : null;
      return `
        <div class="list-item" draggable="true" data-drag-task="${t.id}">
          <div class="list-item-main">
            <div class="list-item-title">${escapeHtml(t.title)}</div>
            <div class="list-item-sub">
              <span class="area-dot" style="background:${area ? area.color : '#6366f1'}"></span>
              <span>${escapeHtml(goal ? goal.title : 'Kein Ziel')}</span>
            </div>
          </div>
          <div class="list-item-actions">
            <select class="day-move-select" data-move-task="${t.id}" title="Wochentag zuweisen">
              <option value="">Tag...</option>
              ${dayOpts}
            </select>
            <button class="btn btn-sm btn-primary" data-activate-id="${t.id}">▶</button>
            <button class="btn btn-sm btn-secondary" data-delete-id="${t.id}" title="Löschen">✕</button>
          </div>
        </div>`;
    }).join('');
  }

  function timeStrToMinutes(hhmm) {
    if (!hhmm || !hhmm.includes(':')) return 0;
    const [h, m] = hhmm.split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  }

  function isoToLocalHHMM(isoStr) {
    const d = new Date(isoStr);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function isoToLocalDate(isoStr) {
    const d = new Date(isoStr);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function renderCalendar() {
    const gridEl = document.getElementById('cal-grid-container');
    if (!gridEl) return;

    const today = todayIso();
    const days = getWeekDays(calWeekOffset);
    if (!calMobileDate || !days.some((d) => d.iso === calMobileDate)) {
      calMobileDate = days.some((d) => d.iso === today) ? today : days[0].iso;
    }

    const weekKey = getIsoWeekKey(days[0].dateObj);
    const rangeEl = document.getElementById('cal-range-label');
    if (rangeEl) rangeEl.textContent = `${weekKey} (${days[0].label} – ${days[6].label})`;

    // Mobile day pills
    const pillsEl = document.getElementById('cal-mobile-pills');
    if (pillsEl) {
      pillsEl.innerHTML = days.map((d) => {
        const cls = [
          'day-pill',
          d.iso === today ? 'today' : '',
          d.iso === calMobileDate ? 'selected' : ''
        ].filter(Boolean).join(' ');
        return `
          <button type="button" class="${cls}" data-cal-day="${d.iso}">
            <span>${d.shortName}</span>
            <strong>${d.dayNum}</strong>
          </button>`;
      }).join('');
    }

    const START_HOUR = 6;
    const END_HOUR = 24;
    const PX_PER_HOUR = 48;

    // Collect Quest sessions (including running timer & direct goal timers)
    const allQuestSessions = state.timeEntries.map((e) => {
      const task = e.taskId ? state.tasks.find((t) => t.id === e.taskId) : null;
      const goal = getGoal(e.goalId || (task && task.goalId));
      const area = goal ? getArea(goal.areaId) : null;
      return {
        date: isoToLocalDate(e.startedAt),
        startTime: isoToLocalHHMM(e.startedAt),
        endTime: isoToLocalHHMM(e.endedAt || e.startedAt),
        title: e.title || (task ? task.title : (goal ? goal.title : 'Quest')),
        color: area ? area.color : '#6366f1'
      };
    });

    if (state.activeTimer) {
      const activeTask = state.activeTimer.taskId ? state.tasks.find((t) => t.id === state.activeTimer.taskId) : null;
      const goal = getGoal(state.activeTimer.goalId || (activeTask && activeTask.goalId));
      const area = goal ? getArea(goal.areaId) : null;
      const label = state.activeTimer.title || (activeTask ? activeTask.title : (goal ? goal.title : 'Aktiv'));
      allQuestSessions.push({
        date: isoToLocalDate(new Date(state.activeTimer.startedAt).toISOString()),
        startTime: isoToLocalHHMM(new Date(state.activeTimer.startedAt).toISOString()),
        endTime: isoToLocalHHMM(new Date().toISOString()),
        title: `${label} (läuft)`,
        color: area ? area.color : '#22d3ee'
      });
    }

    // Time labels column
    let hourLabelsHtml = '';
    for (let h = START_HOUR; h < END_HOUR; h++) {
      hourLabelsHtml += `<div class="cal-hour-label">${String(h).padStart(2, '0')}:00</div>`;
    }

    const timeColHtml = `
      <div class="cal-time-col">
        <div class="cal-col-header"></div>
        <div class="cal-allday-row" style="font-size:0.65rem;color:var(--text-muted);text-align:right;padding-right:6px;">Tag</div>
        <div>${hourLabelsHtml}</div>
      </div>`;

    const clampBlock = (startMin, endMin) => {
      const minStart = START_HOUR * 60;
      const maxEnd = END_HOUR * 60;
      const s = Math.max(minStart, Math.min(maxEnd - 15, startMin));
      const e = Math.max(s + 15, Math.min(maxEnd, endMin));
      const top = ((s - minStart) / 60) * PX_PER_HOUR;
      const height = Math.max(20, ((e - s) / 60) * PX_PER_HOUR);
      return { top, height };
    };

    const dayColsHtml = days.map((d) => {
      const dayEvents = calendarEvents.filter((ev) => ev.date === d.iso);
      const allDayEvents = dayEvents.filter((ev) => ev.isAllDay);
      const timedEvents = dayEvents.filter((ev) => !ev.isAllDay);
      const dayQuests = allQuestSessions.filter((q) => q.date === d.iso);

      const allDayHtml = allDayEvents.map((ev) =>
        `<div class="cal-allday-chip" data-edit-event-id="${escapeHtml(ev.id)}" title="${escapeHtml(ev.summary)}">${escapeHtml(ev.summary)}</div>`
      ).join('');

      const questBlocksHtml = dayQuests.map((q) => {
        const sMin = timeStrToMinutes(q.startTime);
        const eMin = Math.max(sMin + 10, timeStrToMinutes(q.endTime));
        const { top, height } = clampBlock(sMin, eMin);
        return `
          <div class="cal-block quest-block" style="top:${top}px;height:${height}px;background:${q.color};" title="${escapeHtml(q.title)} (${q.startTime}–${q.endTime})">
            <span class="cal-block-time">${q.startTime}–${q.endTime}</span>
            <span class="cal-block-title">${escapeHtml(q.title)}</span>
          </div>`;
      }).join('');

      const gcalBlocksHtml = timedEvents.map((ev) => {
        const sMin = timeStrToMinutes(ev.startTime);
        const eMin = Math.max(sMin + 15, timeStrToMinutes(ev.endTime));
        const { top, height } = clampBlock(sMin, eMin);
        return `
          <div class="cal-block gcal-block" data-edit-event-id="${escapeHtml(ev.id)}" style="top:${top}px;height:${height}px;" title="Bearbeiten: ${escapeHtml(ev.summary)}">
            <span class="cal-block-time">${ev.startTime}–${ev.endTime}</span>
            <span class="cal-block-title">${escapeHtml(ev.summary)}</span>
          </div>`;
      }).join('');

      const colCls = ['cal-day-col', d.iso === calMobileDate ? 'mobile-visible' : ''].filter(Boolean).join(' ');
      return `
        <div class="${colCls}">
          <div class="cal-col-header ${d.iso === today ? 'today' : ''}">
            <strong>${d.shortName} ${d.label}</strong>
          </div>
          <div class="cal-allday-row">${allDayHtml}</div>
          <div class="cal-day-track">
            ${questBlocksHtml}
            ${gcalBlocksHtml}
          </div>
        </div>`;
    }).join('');

    gridEl.innerHTML = timeColHtml + dayColsHtml;
  }

  function renderReflect() {
    const weekKey = getIsoWeekKey();
    document.getElementById('reflect-week-badge').textContent = weekKey;

    // Weekly Bar Chart (Mo-So)
    const days = getWeekDays(0);
    const dayHours = days.map((d) => ({ ...d, hrs: getDayLoggedSeconds(d.iso) / 3600 }));
    const totalWeekHrs = dayHours.reduce((a, b) => a + b.hrs, 0);
    const maxHrs = Math.max(1, ...dayHours.map((d) => d.hrs));

    const totalBadge = document.getElementById('reflect-total-week-badge');
    if (totalBadge) totalBadge.textContent = `${totalWeekHrs.toFixed(1)} h`;

    const chartEl = document.getElementById('reflect-week-chart');
    if (chartEl) {
      chartEl.innerHTML = dayHours.map((d) => {
        const pct = Math.round((d.hrs / maxHrs) * 100);
        return `
          <div class="bar-col">
            <span class="bar-val">${d.hrs > 0 ? d.hrs.toFixed(1) : ''}</span>
            <div class="bar-fill-wrap">
              <div class="bar-fill" style="height:${pct}%"></div>
            </div>
            <span class="bar-day">${d.shortName}</span>
          </div>`;
      }).join('');
    }

    // Weekly reflection goals recap
    document.getElementById('reflect-goals-recap').innerHTML = state.goals.map((g) => {
      const hrs = getGoalWeekSeconds(g.id, weekKey) / 3600;
      const pct = Math.min(100, Math.round((hrs / (g.weeklyTargetHours || 1)) * 100));
      return `
        <div class="goal-row" style="margin-bottom:8px;">
          <div class="goal-row-top">
            <span>${escapeHtml(g.title)}</span>
            <span class="goal-hours">${hrs.toFixed(1)} / ${g.weeklyTargetHours} h</span>
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
        </div>`;
    }).join('');

    const pastBox = document.getElementById('past-reflections-container');
    pastBox.innerHTML = state.reflections.slice(0, 5).map((r) => `
      <div class="list-item">
        <div class="list-item-main">
          <div class="list-item-title">${escapeHtml(r.weekKey)}</div>
          <div class="list-item-sub">${escapeHtml(r.good || '')} ${r.next ? '→ Fokus: ' + escapeHtml(r.next) : ''}</div>
        </div>
      </div>
    `).join('');
  }

  function renderAll() {
    renderFocus();
    renderDone();
    renderGoalsAndPool();
    renderCalendar();
    renderReflect();
  }

  // --- Navigation & Modals ---
  function switchTab(tabName) {
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.view').forEach((v) => {
      v.classList.toggle('active', v.id === `view-${tabName}`);
    });
    if (tabName === 'calendar') {
      renderCalendar();
      loadCalendarEventsForWeek();
    }
  }

  function openEventModal(ev = null) {
    const modal = document.getElementById('event-modal');
    const delBtn = document.getElementById('delete-event-btn');
    document.getElementById('event-modal-title').textContent = ev ? 'Termin bearbeiten' : 'Neuer Google-Kalender-Termin';
    document.getElementById('event-id-input').value = ev ? ev.id : '';
    document.getElementById('event-summary-input').value = ev ? ev.summary : '';
    document.getElementById('event-date-input').value = (ev && ev.date) || calMobileDate || todayIso();
    document.getElementById('event-start-input').value = (ev && ev.startTime) || '10:00';
    document.getElementById('event-end-input').value = (ev && ev.endTime) || '11:00';
    document.getElementById('event-desc-input').value = (ev && ev.description) || '';
    delBtn.classList.toggle('hidden', !ev);
    modal.classList.remove('hidden');
  }

  function openPickModal() {
    const pool = state.tasks.filter((t) => t.status === 'backlog');
    const box = document.getElementById('pick-modal-list');
    if (pool.length === 0) {
      box.innerHTML = `<p class="hint-text">Keine Aufgaben im Pool. Lege im Tab „Ziele & Pool“ Aufgaben an oder nutze den Schnellstart.</p>`;
    } else {
      box.innerHTML = pool.map((t) => {
        const goal = getGoal(t.goalId);
        return `
          <div class="list-item">
            <div class="list-item-main">
              <div class="list-item-title">${escapeHtml(t.title)}</div>
              <div class="list-item-sub">${escapeHtml(goal ? goal.title : '')}</div>
            </div>
            <button class="btn btn-sm btn-primary" data-pick-start="${t.id}">Starten</button>
          </div>`;
      }).join('');
    }
    document.getElementById('pick-modal').classList.remove('hidden');
  }

  // --- Event Listeners ---
  function bindEvents() {
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Home / Focus Priority Quests + Collapsible Other Tasks
    document.getElementById('banner-stop-btn').addEventListener('click', stopTimer);
    document.getElementById('banner-done-btn').addEventListener('click', () => {
      if (state.activeTimer && state.activeTimer.taskId) {
        completeTaskById(state.activeTimer.taskId);
      }
    });
    document.getElementById('home-manage-goals-btn').addEventListener('click', () => switchTab('goals'));
    document.getElementById('toggle-other-tasks-btn').addEventListener('click', () => {
      otherTasksCollapsed = !otherTasksCollapsed;
      renderFocus();
    });

    document.getElementById('home-quests-list').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-start-goal]');
      if (!btn) return;
      startTimerForGoal(btn.dataset.startGoal);
    });

    document.getElementById('home-other-list').addEventListener('click', (e) => {
      const playBtn = e.target.closest('[data-home-task-play]');
      if (playBtn) {
        startTimerForTask(playBtn.dataset.homeTaskPlay);
        return;
      }
      const doneBtn = e.target.closest('[data-home-task-done]');
      if (doneBtn) {
        completeTaskById(doneBtn.dataset.homeTaskDone);
        return;
      }
      const delBtn = e.target.closest('[data-home-task-del]');
      if (delBtn) {
        if (state.activeTimer && state.activeTimer.taskId === delBtn.dataset.homeTaskDel) stopTimer();
        state.tasks = state.tasks.filter((t) => t.id !== delBtn.dataset.homeTaskDel);
        saveState();
        renderAll();
      }
    });

    document.getElementById('quick-start-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = document.getElementById('quick-task-input');
      const goalSel = document.getElementById('quick-goal-select');
      const title = input.value.trim();
      if (!title) return;
      state.tasks.push({
        id: uid('task'),
        title,
        goalId: goalSel.value || (state.goals[0] && state.goals[0].id) || null,
        status: 'backlog',
        scheduledDate: todayIso(),
        scheduledTime: '',
        createdAt: new Date().toISOString()
      });
      input.value = '';
      otherTasksCollapsed = false;
      saveState();
      renderAll();
    });

    // Done list reopen & delete
    document.getElementById('done-list-container').addEventListener('click', (e) => {
      const reopenBtn = e.target.closest('[data-reopen-id]');
      if (reopenBtn) {
        activateTask(reopenBtn.dataset.reopenId, false);
        return;
      }
      const delBtn = e.target.closest('[data-delete-done-id]');
      if (delBtn) {
        state.tasks = state.tasks.filter((t) => t.id !== delBtn.dataset.deleteDoneId);
        saveState();
        renderAll();
      }
    });

    // Goal edit (weekly limit) & delete
    document.getElementById('goals-list-container').addEventListener('click', (e) => {
      const editBtn = e.target.closest('[data-edit-goal-id]');
      if (editBtn) {
        const g = getGoal(editBtn.dataset.editGoalId);
        if (!g) return;
        const input = prompt(`Neues Wochenziel-Limit (Stunden/Woche) für „${g.title}“:`, String(g.weeklyTargetHours));
        if (input === null) return;
        const val = parseFloat(input.replace(',', '.'));
        if (!Number.isNaN(val) && val > 0) {
          g.weeklyTargetHours = val;
          saveState();
          renderAll();
          showToast(`Limit auf ${val} h/Woche geändert.`);
        }
        return;
      }
      const delBtn = e.target.closest('[data-delete-goal-id]');
      if (delBtn) {
        const g = getGoal(delBtn.dataset.deleteGoalId);
        if (!g) return;
        if (!confirm(`Wochenziel „${g.title}“ wirklich löschen?`)) return;
        if (state.activeTimer && state.activeTimer.goalId === g.id) stopTimer();
        state.goals = state.goals.filter((item) => item.id !== g.id);
        saveState();
        renderAll();
        showToast('Wochenziel gelöscht.');
      }
    });

    // Goals & Pool
    document.getElementById('toggle-add-goal-btn').addEventListener('click', () => {
      document.getElementById('add-goal-form').classList.toggle('hidden');
    });

    document.getElementById('add-area-btn').addEventListener('click', () => {
      const nameInput = document.getElementById('new-area-name');
      const colorInput = document.getElementById('new-area-color');
      const name = nameInput.value.trim();
      if (!name) return;
      const area = { id: uid('area'), name, color: colorInput.value || '#6366f1' };
      state.areas.push(area);
      nameInput.value = '';
      saveState();
      renderGoalsAndPool();
      document.getElementById('new-goal-area').value = area.id;
      showToast('Lebensbereich angelegt.');
    });

    document.getElementById('add-goal-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const title = document.getElementById('new-goal-title').value.trim();
      const hours = parseFloat(document.getElementById('new-goal-hours').value) || 5;
      const areaId = document.getElementById('new-goal-area').value;
      if (!title) return;
      state.goals.push({ id: uid('goal'), areaId, title, weeklyTargetHours: hours });
      document.getElementById('new-goal-title').value = '';
      document.getElementById('add-goal-form').classList.add('hidden');
      saveState();
      renderAll();
      showToast('Wochenziel gespeichert.');
    });

    document.getElementById('add-pool-task-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const title = document.getElementById('pool-task-title').value.trim();
      const goalId = document.getElementById('pool-task-goal').value;
      const scheduledDate = document.getElementById('pool-task-date').value || null;
      const scheduledTime = document.getElementById('pool-task-time').value || '';
      if (!title) return;
      state.tasks.push({
        id: uid('task'),
        title,
        goalId,
        status: 'backlog',
        scheduledDate,
        scheduledTime,
        createdAt: new Date().toISOString()
      });
      document.getElementById('pool-task-title').value = '';
      document.getElementById('pool-task-time').value = '';
      saveState();
      renderGoalsAndPool();
    });

    // Week navigation
    document.getElementById('week-prev-btn').addEventListener('click', () => {
      weekOffset -= 1;
      selectedMobileDate = null;
      renderGoalsAndPool();
    });
    document.getElementById('week-next-btn').addEventListener('click', () => {
      weekOffset += 1;
      selectedMobileDate = null;
      renderGoalsAndPool();
    });
    document.getElementById('week-today-btn').addEventListener('click', () => {
      weekOffset = 0;
      selectedMobileDate = todayIso();
      renderGoalsAndPool();
    });

    // Mobile day pills
    document.getElementById('mobile-day-pills').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-select-day]');
      if (!btn) return;
      selectedMobileDate = btn.dataset.selectDay;
      document.getElementById('pool-task-date').value = selectedMobileDate;
      renderWeekBoard();
    });

    // Shared click/change/drag delegation for Weekly Board + Pool
    const goalsSection = document.getElementById('view-goals');
    goalsSection.addEventListener('click', (e) => {
      const actBtn = e.target.closest('[data-activate-id]');
      if (actBtn) {
        activateTask(actBtn.dataset.activateId, true);
        return;
      }
      const delBtn = e.target.closest('[data-delete-id]');
      if (delBtn) {
        state.tasks = state.tasks.filter((t) => t.id !== delBtn.dataset.deleteId);
        saveState();
        renderGoalsAndPool();
        return;
      }
      const quickDayBtn = e.target.closest('[data-quick-day]');
      if (quickDayBtn) {
        const dayIso = quickDayBtn.dataset.quickDay;
        const dateEl = document.getElementById('pool-task-date');
        const titleEl = document.getElementById('pool-task-title');
        dateEl.value = dayIso;
        titleEl.focus();
        titleEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });

    goalsSection.addEventListener('change', (e) => {
      const moveSel = e.target.closest('[data-move-task]');
      if (!moveSel) return;
      const task = state.tasks.find((t) => t.id === moveSel.dataset.moveTask);
      if (task) {
        task.scheduledDate = moveSel.value || null;
        saveState();
        renderGoalsAndPool();
      }
    });

    goalsSection.addEventListener('dragstart', (e) => {
      const card = e.target.closest('[data-drag-task]');
      if (!card) return;
      draggedTaskId = card.dataset.dragTask;
      if (e.dataTransfer) {
        e.dataTransfer.setData('text/plain', draggedTaskId);
        e.dataTransfer.effectAllowed = 'move';
      }
    });

    goalsSection.addEventListener('dragover', (e) => {
      const col = e.target.closest('[data-drop-date], #unscheduled-pool-card');
      if (!col || !draggedTaskId) return;
      e.preventDefault();
      col.classList.add('drag-over');
    });

    goalsSection.addEventListener('dragleave', (e) => {
      const col = e.target.closest('[data-drop-date], #unscheduled-pool-card');
      if (col) col.classList.remove('drag-over');
    });

    goalsSection.addEventListener('drop', (e) => {
      const col = e.target.closest('[data-drop-date], #unscheduled-pool-card');
      if (!col || !draggedTaskId) return;
      e.preventDefault();
      col.classList.remove('drag-over');
      const task = state.tasks.find((t) => t.id === draggedTaskId);
      if (task) {
        task.scheduledDate = col.dataset.dropDate || null;
        saveState();
        renderGoalsAndPool();
      }
      draggedTaskId = null;
    });

    // Pick Modal
    document.getElementById('pick-modal-list').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-pick-start]');
      if (!btn) return;
      document.getElementById('pick-modal').classList.add('hidden');
      activateTask(btn.dataset.pickStart, true);
    });
    document.getElementById('close-pick-btn').addEventListener('click', () => document.getElementById('pick-modal').classList.add('hidden'));
    document.getElementById('close-pick-backdrop').addEventListener('click', () => document.getElementById('pick-modal').classList.add('hidden'));

    // Calendar Timeline navigation & Google Event CRUD
    document.getElementById('cal-prev-btn').addEventListener('click', () => {
      calWeekOffset -= 1;
      calMobileDate = null;
      renderCalendar();
      loadCalendarEventsForWeek();
    });
    document.getElementById('cal-next-btn').addEventListener('click', () => {
      calWeekOffset += 1;
      calMobileDate = null;
      renderCalendar();
      loadCalendarEventsForWeek();
    });
    document.getElementById('cal-today-btn').addEventListener('click', () => {
      calWeekOffset = 0;
      calMobileDate = todayIso();
      renderCalendar();
      loadCalendarEventsForWeek();
    });
    document.getElementById('cal-mobile-pills').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-cal-day]');
      if (!btn) return;
      calMobileDate = btn.dataset.calDay;
      renderCalendar();
    });
    document.getElementById('cal-new-event-btn').addEventListener('click', () => {
      if (!window.QuestCloudSync || !window.QuestCloudSync.isSignedIn()) {
        showToast('Bitte zuerst im Zahnrad mit Google anmelden.');
        return;
      }
      openEventModal(null);
    });
    document.getElementById('cal-grid-container').addEventListener('click', (e) => {
      const el = e.target.closest('[data-edit-event-id]');
      if (!el) return;
      const ev = calendarEvents.find((item) => item.id === el.dataset.editEventId);
      if (ev) openEventModal(ev);
    });

    const closeEventModal = () => document.getElementById('event-modal').classList.add('hidden');
    document.getElementById('close-event-btn').addEventListener('click', closeEventModal);
    document.getElementById('close-event-backdrop').addEventListener('click', closeEventModal);
    document.getElementById('cancel-event-btn').addEventListener('click', closeEventModal);

    document.getElementById('event-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!window.QuestCloudSync || !window.QuestCloudSync.isSignedIn()) {
        showToast('Bitte zuerst mit Google anmelden.');
        return;
      }
      const eventId = document.getElementById('event-id-input').value;
      const payload = {
        summary: document.getElementById('event-summary-input').value.trim(),
        date: document.getElementById('event-date-input').value,
        startTime: document.getElementById('event-start-input').value,
        endTime: document.getElementById('event-end-input').value,
        description: document.getElementById('event-desc-input').value.trim()
      };
      try {
        if (eventId) {
          await window.QuestCloudSync.updateCalendarEvent(eventId, payload);
          showToast('Termin aktualisiert.');
        } else {
          await window.QuestCloudSync.createCalendarEvent(payload);
          showToast('Termin in Google Kalender erstellt.');
        }
        closeEventModal();
        await loadCalendarEventsForWeek();
      } catch (err) {
        showToast(err.message || 'Fehler beim Speichern.');
      }
    });

    document.getElementById('delete-event-btn').addEventListener('click', async () => {
      const eventId = document.getElementById('event-id-input').value;
      if (!eventId || !window.QuestCloudSync) return;
      try {
        await window.QuestCloudSync.deleteCalendarEvent(eventId);
        closeEventModal();
        showToast('Termin gelöscht.');
        await loadCalendarEventsForWeek();
      } catch (err) {
        showToast(err.message || 'Fehler beim Löschen.');
      }
    });

    // Reflection Form
    document.getElementById('reflection-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const good = document.getElementById('reflect-good').value.trim();
      const drain = document.getElementById('reflect-drain').value.trim();
      const next = document.getElementById('reflect-next').value.trim();
      if (!good && !drain && !next) return;
      state.reflections.unshift({
        id: uid('ref'),
        weekKey: getIsoWeekKey(),
        good,
        drain,
        next,
        createdAt: new Date().toISOString()
      });
      document.getElementById('reflect-good').value = '';
      document.getElementById('reflect-drain').value = '';
      document.getElementById('reflect-next').value = '';
      saveState();
      renderReflect();
      showToast('Wochenreflexion gespeichert.');
    });

    // Settings Modal & Backup
    const settingsModal = document.getElementById('settings-modal');
    document.getElementById('open-settings-btn').addEventListener('click', () => {
      const cfg = loadSyncConfig();
      document.getElementById('azure-client-id').value = cfg.clientId || '';
      document.getElementById('onedrive-folder-path').value = cfg.folderPath || '11_QEST_app/data';
      settingsModal.classList.remove('hidden');
    });
    document.getElementById('close-settings-btn').addEventListener('click', () => settingsModal.classList.add('hidden'));
    document.getElementById('close-settings-backdrop').addEventListener('click', () => settingsModal.classList.add('hidden'));

    document.getElementById('save-sync-config-btn').addEventListener('click', async () => {
      const cfg = {
        clientId: document.getElementById('azure-client-id').value.trim(),
        folderPath: document.getElementById('onedrive-folder-path').value.trim() || '11_QEST_app/data'
      };
      localStorage.setItem(SYNC_CONFIG_KEY, JSON.stringify(cfg));
      if (window.QuestCloudSync) {
        await window.QuestCloudSync.init(cfg);
      }
      showToast('Sync-Einstellungen gespeichert.');
    });

    document.getElementById('ms-login-btn').addEventListener('click', async () => {
      if (!window.QuestCloudSync) return;
      try {
        await window.QuestCloudSync.signIn();
        await syncWithOneDrive(false);
        showToast('Mit Google Drive verbunden.');
      } catch (err) {
        showToast(err.message || 'Anmeldung fehlgeschlagen.');
      }
    });

    document.getElementById('ms-logout-btn').addEventListener('click', async () => {
      if (!window.QuestCloudSync) return;
      await window.QuestCloudSync.signOut();
      setSyncUi('', 'Lokal');
      showToast('Abgemeldet.');
    });

    document.getElementById('sync-status-btn').addEventListener('click', () => syncWithOneDrive(false));

    document.getElementById('export-json-btn').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `quest-backup-${todayIso()}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });

    document.getElementById('import-json-input').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const imported = JSON.parse(await file.text());
        state = { ...DEFAULT_DATA(), ...imported };
        saveState();
        renderAll();
        showToast('Backup wiederhergestellt.');
      } catch {
        showToast('Ungültige JSON-Datei.');
      }
      e.target.value = '';
    });
  }

  function loadSyncConfig() {
    try {
      return JSON.parse(localStorage.getItem(SYNC_CONFIG_KEY) || '{}');
    } catch {
      return {};
    }
  }

  // --- Boot ---
  async function init() {
    renderAll();
    bindEvents();

    // Live UI ticker when timer runs (1s)
    timerInterval = setInterval(() => {
      if (state.activeTimer) {
        renderFocus();
      }
    }, 1000);

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    const cfg = loadSyncConfig();
    if (window.QuestCloudSync && cfg.clientId) {
      await window.QuestCloudSync.init(cfg);
      if (window.QuestCloudSync.isSignedIn()) {
        syncWithOneDrive(false);
      }
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
