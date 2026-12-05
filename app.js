(function () {
  const STORAGE_KEY = 'quest_app_state_v1';
  const SYNC_CONFIG_KEY = 'quest_onedrive_config_v1';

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
    socialLogs: [],    // { id, date, platform, minutes, source }
    pcTracking: {},    // { 'YYYY-MM-DD': { categories: {...}, topApps: [...] } }
    reflections: []    // { id, weekKey, good, drain, next, createdAt }
  });

  let state = loadState();
  let timerInterval = null;
  let syncTimeout = null;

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
      const activeTask = getActiveTask();
      if (activeTask && activeTask.goalId === goalId) {
        total += Math.max(0, Math.floor((Date.now() - state.activeTimer.startedAt) / 1000));
      }
    }
    return total;
  }

  // --- Core Actions (Single-Task + Timer) ---
  function startTimerForTask(taskId) {
    if (state.activeTimer) {
      if (state.activeTimer.taskId === taskId) return;
      stopTimer();
    }
    state.activeTimer = { taskId, startedAt: Date.now() };
    saveState();
    renderFocus();
  }

  function stopTimer() {
    if (!state.activeTimer) return;
    const { taskId, startedAt } = state.activeTimer;
    const endedAt = Date.now();
    const durationSeconds = Math.max(1, Math.floor((endedAt - startedAt) / 1000));
    const task = state.tasks.find((t) => t.id === taskId);
    state.timeEntries.push({
      id: uid('te'),
      taskId,
      goalId: task ? task.goalId : null,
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
    // Enforce Principle 1: only ONE active task at a time
    state.tasks.forEach((t) => {
      if (t.status === 'active') t.status = 'backlog';
    });
    const target = state.tasks.find((t) => t.id === taskId);
    if (target) {
      target.status = 'active';
      if (autoStart) {
        state.activeTimer = { taskId: target.id, startedAt: Date.now() };
      }
    }
    saveState();
    switchTab('focus');
    renderAll();
  }

  function completeActiveTask() {
    const active = getActiveTask();
    if (!active) return;
    stopTimer();
    active.status = 'done';
    active.completedAt = new Date().toISOString();
    saveState();
    showToast('Quest erledigt! Ab in die Done-Liste.');
    renderAll();
  }

  function parkActiveTask() {
    const active = getActiveTask();
    if (!active) return;
    stopTimer();
    active.status = 'backlog';
    saveState();
    renderAll();
  }

  // --- Rendering ---
  function renderFocus() {
    const active = getActiveTask();
    const activeBox = document.getElementById('focus-active-container');
    const emptyBox = document.getElementById('focus-empty-container');
    const timerDisplay = document.getElementById('timer-display');
    const toggleBtn = document.getElementById('timer-toggle-btn');

    if (!active) {
      activeBox.classList.add('hidden');
      emptyBox.classList.remove('hidden');
      populateGoalSelect('quick-goal-select');
      return;
    }

    emptyBox.classList.add('hidden');
    activeBox.classList.remove('hidden');

    const goal = getGoal(active.goalId);
    const area = goal ? getArea(goal.areaId) : null;

    document.getElementById('focus-area-dot').style.background = area ? area.color : '#6366f1';
    document.getElementById('focus-area-name').textContent = area ? area.name : 'Ohne Bereich';
    document.getElementById('focus-goal-name').textContent = goal ? goal.title : 'Kein Ziel';

    if (goal) {
      const weekHrs = formatHours(getGoalWeekSeconds(goal.id));
      document.getElementById('focus-goal-progress').textContent = `${weekHrs} / ${goal.weeklyTargetHours}h`;
    } else {
      document.getElementById('focus-goal-progress').textContent = '';
    }

    document.getElementById('focus-task-title').textContent = active.title;

    const isRunning = !!(state.activeTimer && state.activeTimer.taskId === active.id);
    const totalSec = getTaskLoggedSeconds(active.id);
    const sessionSec = isRunning
      ? Math.max(0, Math.floor((Date.now() - state.activeTimer.startedAt) / 1000))
      : 0;

    timerDisplay.textContent = formatHMS(isRunning ? sessionSec : totalSec);
    timerDisplay.classList.toggle('running', isRunning);
    document.getElementById('focus-task-meta').textContent = `Gesamt auf dieser Quest: ${formatHMS(totalSec)}`;
    toggleBtn.textContent = isRunning ? 'Pause' : 'Start';
    toggleBtn.classList.toggle('btn-secondary', isRunning);
    toggleBtn.classList.toggle('btn-primary', !isRunning);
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

  function renderGoalsAndPool() {
    populateAreaSelect('new-goal-area');
    populateGoalSelect('pool-task-goal');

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
            <span class="goal-hours">${hrs.toFixed(1)} / ${g.weeklyTargetHours} h (${pct}%)</span>
          </div>
          <div class="progress-track">
            <div class="progress-fill" style="width:${pct}%"></div>
          </div>
        </div>`;
    }).join('');

    const poolTasks = state.tasks.filter((t) => t.status === 'backlog');
    const poolBox = document.getElementById('pool-list-container');
    if (poolTasks.length === 0) {
      poolBox.innerHTML = `<p class="hint-text">Dein Quest-Pool ist leer. Füge oben eine neue Aufgabe hinzu.</p>`;
      return;
    }

    poolBox.innerHTML = poolTasks.map((t) => {
      const goal = getGoal(t.goalId);
      const area = goal ? getArea(goal.areaId) : null;
      return `
        <div class="list-item">
          <div class="list-item-main">
            <div class="list-item-title">${escapeHtml(t.title)}</div>
            <div class="list-item-sub">
              <span class="area-dot" style="background:${area ? area.color : '#6366f1'}"></span>
              <span>${escapeHtml(goal ? goal.title : 'Kein Ziel')}</span>
            </div>
          </div>
          <div class="list-item-actions">
            <button class="btn btn-sm btn-primary" data-activate-id="${t.id}">Fokus</button>
            <button class="btn btn-sm btn-secondary" data-delete-id="${t.id}" title="Löschen">✕</button>
          </div>
        </div>`;
    }).join('');
  }

  function renderReflectAndTracking() {
    const weekKey = getIsoWeekKey();
    const today = todayIso();
    document.getElementById('reflect-week-badge').textContent = weekKey;
    document.getElementById('social-date-input').value = document.getElementById('social-date-input').value || today;

    // Social Media summary
    const todaySocial = state.socialLogs.filter((l) => l.date === today);
    const weekSocial = state.socialLogs.filter((l) => isSameIsoWeek(l.date, weekKey));
    const todaySocialMin = todaySocial.reduce((a, b) => a + b.minutes, 0);
    const weekSocialMin = weekSocial.reduce((a, b) => a + b.minutes, 0);

    // Breakdown top platform
    const byPlat = {};
    for (const l of weekSocial) {
      byPlat[l.platform] = (byPlat[l.platform] || 0) + l.minutes;
    }
    const topPlat = Object.entries(byPlat).sort((a, b) => b[1] - a[1])[0];

    // PC Tracking summary
    const pcToday = state.pcTracking && state.pcTracking[today];
    const pcDeepMin = pcToday && pcToday.categories ? Math.round((pcToday.categories['Deep Work'] || 0) / 60) : 0;
    const pcSocialMin = pcToday && pcToday.categories ? Math.round((pcToday.categories['Social Media'] || 0) / 60) : 0;

    // Quest Input Hours this week
    const weekQuestSecs = state.timeEntries
      .filter((e) => isSameIsoWeek(e.startedAt, weekKey))
      .reduce((a, b) => a + b.durationSeconds, 0);

    document.getElementById('tracking-summary-grid').innerHTML = `
      <div class="track-box">
        <div class="track-box-label">Handy Social Media (Heute)</div>
        <div class="track-box-value">${todaySocialMin} Min.</div>
        <div class="track-box-sub">Woche: ${(weekSocialMin / 60).toFixed(1)} h</div>
      </div>
      <div class="track-box">
        <div class="track-box-label">Top Social Plattform</div>
        <div class="track-box-value">${topPlat ? escapeHtml(topPlat[0]) : '—'}</div>
        <div class="track-box-sub">${topPlat ? topPlat[1] + ' Min. diese Woche' : 'Noch keine Einträge'}</div>
      </div>
      <div class="track-box">
        <div class="track-box-label">PC-Tracker (Heute)</div>
        <div class="track-box-value">${pcDeepMin} Min. Fokus</div>
        <div class="track-box-sub">Ablenkung PC: ${pcSocialMin} Min.</div>
      </div>
      <div class="track-box">
        <div class="track-box-label">Quest Input (Woche)</div>
        <div class="track-box-value">${formatHours(weekQuestSecs)} h</div>
        <div class="track-box-sub">Gemessene Quest-Zeit</div>
      </div>
    `;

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
    renderReflectAndTracking();
  }

  // --- Navigation & Modals ---
  function switchTab(tabName) {
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.view').forEach((v) => {
      v.classList.toggle('active', v.id === `view-${tabName}`);
    });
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

    document.getElementById('timer-toggle-btn').addEventListener('click', () => {
      const active = getActiveTask();
      if (!active) return;
      if (state.activeTimer && state.activeTimer.taskId === active.id) {
        stopTimer();
      } else {
        startTimerForTask(active.id);
      }
    });

    document.getElementById('complete-task-btn').addEventListener('click', completeActiveTask);
    document.getElementById('park-task-btn').addEventListener('click', parkActiveTask);
    document.getElementById('switch-task-btn').addEventListener('click', openPickModal);
    document.getElementById('pick-from-pool-btn').addEventListener('click', openPickModal);

    document.getElementById('quick-start-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = document.getElementById('quick-task-input');
      const goalSel = document.getElementById('quick-goal-select');
      const title = input.value.trim();
      if (!title) return;
      const task = {
        id: uid('task'),
        title,
        goalId: goalSel.value || (state.goals[0] && state.goals[0].id) || null,
        status: 'backlog',
        createdAt: new Date().toISOString()
      };
      state.tasks.push(task);
      input.value = '';
      activateTask(task.id, true);
    });

    // Done list reopen
    document.getElementById('done-list-container').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-reopen-id]');
      if (!btn) return;
      activateTask(btn.dataset.reopenId, false);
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
      if (!title) return;
      state.tasks.push({
        id: uid('task'),
        title,
        goalId,
        status: 'backlog',
        createdAt: new Date().toISOString()
      });
      document.getElementById('pool-task-title').value = '';
      saveState();
      renderGoalsAndPool();
    });

    document.getElementById('pool-list-container').addEventListener('click', (e) => {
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
      }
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

    // Social Media Quick Form & CSV/JSON Import
    document.getElementById('social-quick-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const platform = document.getElementById('social-platform-select').value;
      const minutes = parseInt(document.getElementById('social-minutes-input').value, 10);
      const date = document.getElementById('social-date-input').value || todayIso();
      if (!minutes || minutes <= 0) return;
      state.socialLogs.push({ id: uid('soc'), date, platform, minutes, source: 'manual' });
      document.getElementById('social-minutes-input').value = '';
      saveState();
      renderReflectAndTracking();
      showToast(`${minutes} Min. ${platform} eingetragen.`);
    });

    document.getElementById('tracking-file-input').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const text = await file.text();
      const parsed = window.QuestTrackingParser.parseTrackingFile(file.name, text, todayIso());
      if (parsed.length === 0) {
        showToast('Keine Social-Media-Daten erkannt.');
      } else {
        for (const row of parsed) {
          state.socialLogs.push({ id: uid('soc'), ...row });
        }
        saveState();
        renderReflectAndTracking();
        showToast(`${parsed.length} Social-Media-Einträge importiert.`);
      }
      e.target.value = '';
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
      renderReflectAndTracking();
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
