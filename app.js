(function () {
  const STORAGE_KEY = 'quest_app_state_v1';
  const SYNC_CONFIG_KEY = 'quest_onedrive_config_v1';
  const GCAL_CACHE_KEY = 'quest_gcal_cache_v1';
  const HEALTH_CACHE_KEY = 'quest_health_cache_v3';
  const FITNESS_KEYWORDS_RE = /(fitness|train|tranier|sport|workout|laufen|joggen|rennen|wandern|radfahr|cycling|gym|kraft|schwimm|yoga|hiit|boxen|pilates|klettern|fußball|tennis|gehen|rudern)/i;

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
    activeTimer: null, // { taskId, goalId, title, startedAt }
    pausedFocus: null, // { taskId, goalId, title }
    timeEntries: [],   // { id, taskId, goalId, startedAt, endedAt, durationSeconds }
    reflections: [],   // { id, weekKey, good, drain, next, createdAt }
    deletedIds: []
  });

  let state = loadState();
  let timerInterval = null;
  let syncTimeout = null;
  let weekOffset = 0;
  let planerNeedsScrollToToday = true;
  let draggedTaskId = null;
  let calWeekOffset = 0;
  let calNeedsScrollToToday = true;
  const CAL_ZOOM_STEPS = [36, 48, 72, 100];
  let calZoomIdx = 1; // 48px = 100%
  let calendarEvents = loadCachedCalendarEvents();
  let healthData = loadCachedHealthData();
  let otherTasksCollapsed = false;
  let draggedSessionId = null;
  let reflectChartRange = 'week'; // 'week' | 'month'
  let reflectChartOffset = 0; // weeks or months offset from current
  let reflectSelectedDayIso = null;
  const hiddenReflectGoalIds = new Set();

  // --- YouTube Focus Music Player ---
  const MUSIC_AUTO_KEY = 'quest_focus_music_auto_v1';
  const FOCUS_MUSIC_PRESETS = {
    lofi: { label: 'Lo-Fi Beats', url: 'https://www.youtube.com/watch?v=jfKfPfyJRdk' },
    synthwave: { label: 'Synthwave / Deep Work', url: 'https://www.youtube.com/watch?v=4xDzrJKXOOY' },
    ambient: { label: 'Regen & Ambient', url: 'https://www.youtube.com/watch?v=mPZkdNFkNps' },
    workout: { label: 'Workout / Energie', url: 'https://www.youtube.com/watch?v=7NOSDKb0HlU' },
    classic: { label: 'Klassik', url: 'https://www.youtube.com/watch?v=4Tr0otuiQuU' }
  };
  let musicAutoEnabled = localStorage.getItem(MUSIC_AUTO_KEY) !== '0';
  let musicDismissedForTimerStart = null;
  let musicSessionOverride = null; // { preset, url, label }
  let currentMusicEmbedUrl = '';

  function parseYouTubeEmbedUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    const str = rawUrl.trim();
    if (!str) return null;
    try {
      const u = new URL(str.startsWith('http') ? str : `https://${str}`);
      const host = u.hostname.replace(/^www\./, '').toLowerCase();
      let videoId = '';
      let listId = u.searchParams.get('list') || '';
      if (host === 'youtu.be') {
        videoId = u.pathname.replace(/^\/+/, '').split('/')[0];
      } else if (host.endsWith('youtube.com')) {
        if (u.pathname === '/watch') {
          videoId = u.searchParams.get('v') || '';
        } else if (u.pathname.startsWith('/live/') || u.pathname.startsWith('/embed/') || u.pathname.startsWith('/shorts/')) {
          videoId = u.pathname.split('/')[2] || '';
        }
      }
      if (videoId) {
        const listParam = listId ? `&list=${encodeURIComponent(listId)}` : '';
        return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoId)}?autoplay=1&rel=0&modestbranding=1${listParam}`;
      }
      if (listId) {
        return `https://www.youtube-nocookie.com/embed/videoseries?list=${encodeURIComponent(listId)}&autoplay=1&rel=0&modestbranding=1`;
      }
    } catch {
      return null;
    }
    return null;
  }

  function autoPickMusicPreset(titleText) {
    const txt = (titleText || '').toLowerCase();
    if (/(fitness|workout|training|laufen|sport|gym|wandern|radfahren|cardio|kraft)/.test(txt)) return 'workout';
    if (/(trading|analyse|code|programm|lernen|projekt|deep|arbeit|focus|fokus)/.test(txt)) return 'synthwave';
    if (/(lesen|buch|reflexion|medit|ruhe|schlaf)/.test(txt)) return 'ambient';
    return 'lofi';
  }

  function resolveFocusMusic() {
    if (!state.activeTimer) return null;
    if (musicSessionOverride) {
      const embedUrl = parseYouTubeEmbedUrl(musicSessionOverride.url);
      if (embedUrl) return { preset: musicSessionOverride.preset, label: musicSessionOverride.label, embedUrl };
    }
    const task = state.activeTimer.taskId ? state.tasks.find((t) => t.id === state.activeTimer.taskId) : null;
    const goal = getGoal(state.activeTimer.goalId || (task && task.goalId));
    const goalPreset = (goal && goal.musicPreset) || 'auto';
    if (goalPreset === 'none') return null;

    if (goalPreset === 'custom' && goal && goal.musicUrl) {
      const embedUrl = parseYouTubeEmbedUrl(goal.musicUrl);
      if (embedUrl) return { preset: 'custom', label: `${goal.title} · Eigener Mix`, embedUrl };
    }
    if (goalPreset !== 'auto' && FOCUS_MUSIC_PRESETS[goalPreset]) {
      const p = FOCUS_MUSIC_PRESETS[goalPreset];
      return { preset: goalPreset, label: p.label, embedUrl: parseYouTubeEmbedUrl(p.url) };
    }
    const picked = autoPickMusicPreset(`${goal ? goal.title : ''} ${state.activeTimer.title || ''}`);
    const p = FOCUS_MUSIC_PRESETS[picked] || FOCUS_MUSIC_PRESETS.lofi;
    return { preset: picked, label: `${p.label} (Auto)`, embedUrl: parseYouTubeEmbedUrl(p.url) };
  }

  function updateMusicToggleUi() {
    const btn = document.getElementById('music-toggle-btn');
    if (!btn) return;
    btn.classList.toggle('music-on', musicAutoEnabled);
    btn.title = musicAutoEnabled
      ? 'Fokus-Musik: Automatisch AN (Klick zum Ausschalten)'
      : 'Fokus-Musik: AUS (Klick zum Einschalten)';
  }

  function syncFocusMusicPlayer() {
    updateMusicToggleUi();
    const bar = document.getElementById('focus-music-bar');
    const iframe = document.getElementById('focus-music-iframe');
    const labelEl = document.getElementById('focus-music-label');
    const presetSel = document.getElementById('focus-music-preset');
    if (!bar || !iframe) return;

    const timerStart = state.activeTimer ? state.activeTimer.startedAt : null;
    if (!timerStart) {
      musicSessionOverride = null;
      musicDismissedForTimerStart = null;
      if (currentMusicEmbedUrl) {
        currentMusicEmbedUrl = '';
        iframe.src = '';
      }
      bar.classList.add('hidden');
      return;
    }

    if (!musicAutoEnabled || musicDismissedForTimerStart === timerStart) {
      if (currentMusicEmbedUrl) {
        currentMusicEmbedUrl = '';
        iframe.src = '';
      }
      bar.classList.add('hidden');
      return;
    }

    const resolved = resolveFocusMusic();
    if (!resolved || !resolved.embedUrl) {
      if (currentMusicEmbedUrl) {
        currentMusicEmbedUrl = '';
        iframe.src = '';
      }
      bar.classList.add('hidden');
      return;
    }

    bar.classList.remove('hidden');
    if (labelEl) labelEl.textContent = resolved.label;
    if (presetSel && resolved.preset && presetSel.value !== resolved.preset) {
      presetSel.value = resolved.preset;
    }
    if (currentMusicEmbedUrl !== resolved.embedUrl) {
      currentMusicEmbedUrl = resolved.embedUrl;
      iframe.src = resolved.embedUrl;
    }
  }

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

  function saveState(triggerSync = true, immediate = false) {
    state.updatedAt = new Date().toISOString();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    if (triggerSync) {
      if (immediate) {
        clearTimeout(syncTimeout);
        syncWithOneDrive(true);
      } else {
        scheduleCloudPush();
      }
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

  function loadCachedHealthData() {
    try {
      return JSON.parse(localStorage.getItem(HEALTH_CACHE_KEY) || '{"sleep":[],"workouts":[]}');
    } catch {
      return { sleep: [], workouts: [] };
    }
  }

  async function loadHealthConnectData() {
    if (!window.QuestCloudSync || !window.QuestCloudSync.isSignedIn() || !window.QuestHealthConnect) return;
    try {
      const zipInfo = await window.QuestCloudSync.fetchHealthConnectZip();
      if (!zipInfo || !zipInfo.buffer) return;
      if (
        healthData.modifiedTime &&
        healthData.modifiedTime === zipInfo.modifiedTime &&
        healthData.heartRateByDate &&
        healthData.distanceKmByDate &&
        Array.isArray(healthData.hrAlerts) &&
        (healthData.sleep.length || healthData.workouts.length)
      ) {
        return;
      }
      const parsed = await window.QuestHealthConnect.parseHealthConnectZip(zipInfo.buffer);
      healthData = { ...parsed, modifiedTime: zipInfo.modifiedTime };
      localStorage.setItem(HEALTH_CACHE_KEY, JSON.stringify(healthData));
      renderCalendar();
      renderReflect();
      syncQuestEntriesToGoogleCalendar();
    } catch (err) {
      console.warn('Health Connect sync skipped:', err);
    }
  }

  async function syncSingleEntryToGoogleCalendar(entry) {
    if (!entry || !window.QuestCloudSync || !window.QuestCloudSync.isSignedIn() || !window.QuestCloudSync.upsertQuestCalendarEntry) return;
    try {
      const task = entry.taskId ? state.tasks.find((t) => t.id === entry.taskId) : null;
      const goal = getGoal(entry.goalId || (task && task.goalId));
      const title = entry.title || (task ? task.title : (goal ? goal.title : 'Quest'));
      const desc = goal ? `Quest · Ziel: ${goal.title}` : 'Quest Focus';
      const evId = await window.QuestCloudSync.upsertQuestCalendarEntry({
        key: entry.id,
        keyType: 'questEntryId',
        googleEventId: entry.googleEventId || null,
        summary: title,
        description: desc,
        startIso: entry.startedAt,
        endIso: entry.endedAt || entry.startedAt
      });
      if (evId && entry.googleEventId !== evId) {
        entry.googleEventId = evId;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      }
    } catch (err) {
      console.warn('Single Quest calendar mirror failed:', err);
    }
  }

  let questCalSyncInFlight = false;
  async function syncQuestEntriesToGoogleCalendar() {
    if (questCalSyncInFlight) return;
    if (!window.QuestCloudSync || !window.QuestCloudSync.isSignedIn() || !window.QuestCloudSync.fetchQuestMirrorIndex) return;
    questCalSyncInFlight = true;
    try {
      const { calId, byKey } = await window.QuestCloudSync.fetchQuestMirrorIndex(21);
      if (!calId) return;
      const cutoffMs = Date.now() - 21 * 86400000;
      let stateChanged = false;

      // 1. Mirror recent Quest sessions & completed 30-min task blocks
      const recentEntries = state.timeEntries.filter((e) => new Date(e.startedAt).getTime() >= cutoffMs);
      for (const entry of recentEntries) {
        const existingEv = byKey.get(entry.id);
        if (existingEv) {
          if (entry.googleEventId !== existingEv.id) {
            entry.googleEventId = existingEv.id;
            stateChanged = true;
          }
          continue;
        }
        const task = entry.taskId ? state.tasks.find((t) => t.id === entry.taskId) : null;
        const goal = getGoal(entry.goalId || (task && task.goalId));
        const title = entry.title || (task ? task.title : (goal ? goal.title : 'Quest'));
        const evId = await window.QuestCloudSync.upsertQuestCalendarEntry({
          key: entry.id,
          keyType: 'questEntryId',
          googleEventId: entry.googleEventId || null,
          summary: title,
          description: goal ? `Quest · Ziel: ${goal.title}` : 'Quest Focus',
          startIso: entry.startedAt,
          endIso: entry.endedAt || entry.startedAt
        });
        if (evId) {
          entry.googleEventId = evId;
          stateChanged = true;
        }
      }

      // 2. Mirror recent standalone Samsung Health workouts & sleep (last 14 days)
      const healthCutoff = Date.now() - 14 * 86400000;
      const { standaloneWorkouts } = getReconciledHealthWorkouts();
      for (const w of standaloneWorkouts) {
        if (!w.startMs || !w.endMs || w.startMs < healthCutoff) continue;
        const hKey = w.id || `hc-w-${w.startMs}`;
        if (byKey.has(hKey)) continue;
        await window.QuestCloudSync.upsertQuestCalendarEntry({
          key: hKey,
          keyType: 'questHealthId',
          summary: `🏋️ ${w.title}`,
          description: `Samsung Health Training (${w.durationMinutes} Min.)`,
          startIso: new Date(w.startMs).toISOString(),
          endIso: new Date(w.endMs).toISOString()
        });
      }
      for (const s of healthData.sleep || []) {
        if (!s.startMs || !s.endMs || s.endMs < healthCutoff) continue;
        const hKey = s.id || `hc-s-${s.startMs}`;
        if (byKey.has(hKey)) continue;
        const h = Math.floor(s.durationMinutes / 60);
        const m = s.durationMinutes % 60;
        await window.QuestCloudSync.upsertQuestCalendarEntry({
          key: hKey,
          keyType: 'questHealthId',
          summary: `🌙 Schlaf (${h}h ${String(m).padStart(2, '0')}m)`,
          description: 'Samsung Health Schlaf',
          startIso: new Date(s.startMs).toISOString(),
          endIso: new Date(s.endMs).toISOString()
        });
      }
      for (const a of healthData.hrAlerts || []) {
        if (!a.startMs || !a.endMs || a.startMs < healthCutoff) continue;
        const hKey = a.id || `hc-hr-${a.startMs}`;
        if (byKey.has(hKey)) continue;
        await window.QuestCloudSync.upsertQuestCalendarEntry({
          key: hKey,
          keyType: 'questHealthId',
          summary: `⚡ ${a.title}`,
          description: `Samsung Health Extremwert (Ø Basis: ${healthData.baselineAvgBpm || 72} bpm)`,
          startIso: new Date(a.startMs).toISOString(),
          endIso: new Date(a.endMs).toISOString()
        });
      }

      if (stateChanged) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      }
    } catch (err) {
      console.warn('Quest calendar mirror skipped:', err);
    } finally {
      questCalSyncInFlight = false;
    }
  }

  async function loadCalendarEventsForWeek(offsetOverride = null) {
    const hint = document.getElementById('cal-sync-hint');
    if (!window.QuestCloudSync || !window.QuestCloudSync.isSignedIn()) {
      if (hint) hint.textContent = 'Google-Login im Zahnrad aktivieren für Kalender-Termine';
      return;
    }
    const days = offsetOverride !== null ? getWeekDays(offsetOverride) : getCalendarDays();
    const startIso = days[0].iso;
    const endIso = days[days.length - 1].iso;
    if (hint) hint.textContent = 'Lade Google Kalender...';
    try {
      const fetched = await window.QuestCloudSync.fetchCalendarEvents(startIso, endIso);
      // Merge into calendarEvents cache (replace only dates inside fetched range)
      const outside = calendarEvents.filter((ev) => !ev.date || ev.date < startIso || ev.date > endIso);
      calendarEvents = [...outside, ...fetched];
      localStorage.setItem(GCAL_CACHE_KEY, JSON.stringify(calendarEvents));
      if (hint) hint.textContent = `${fetched.length} Google-Termine geladen`;
      renderCalendar();
      renderWeekBoard();
    } catch (err) {
      console.error('Calendar load error:', err);
      if (hint) hint.textContent = 'Kalender-Fehler (Calendar API aktivieren & neu anmelden)';
    }
  }

  async function syncGoogleTasks() {
    if (!window.QuestCloudSync || !window.QuestCloudSync.isSignedIn() || !window.QuestCloudSync.fetchAllGoogleTasks) return;
    try {
      const { lists, tasks: gTasks } = await window.QuestCloudSync.fetchAllGoogleTasks();
      const deletedSet = new Set(state.deletedIds || []);
      let changed = false;

      // Map Google Task Lists -> Quest Goals (except default "Meine Aufgaben" / "My Tasks")
      const isDefaultListName = (name) => /^(meine aufgaben|my tasks|aufgaben|tasks)$/i.test((name || '').trim());
      const listIdToGoalId = new Map();
      const palette = ['#8ab4f8', '#81c995', '#fdd663', '#f28b82', '#c58af9', '#78d9ec'];

      for (let i = 0; i < lists.length; i++) {
        const list = lists[i];
        if (!list.title || isDefaultListName(list.title)) continue;
        let goal = state.goals.find(
          (g) => g.googleTaskListId === list.id || g.title.trim().toLowerCase() === list.title.toLowerCase()
        );
        if (!goal && !deletedSet.has(`gtl-${list.id}`)) {
          goal = {
            id: uid('goal'),
            googleTaskListId: list.id,
            title: list.title,
            weeklyTargetHours: 5,
            period: 'week',
            color: palette[i % palette.length]
          };
          state.goals.push(goal);
          changed = true;
        } else if (goal && goal.googleTaskListId !== list.id) {
          goal.googleTaskListId = list.id;
          changed = true;
        }
        if (goal) listIdToGoalId.set(list.id, goal.id);
      }

      // Reverse direction: ensure every Quest Goal also exists as a Google Tasks list
      if (window.QuestCloudSync.createGoogleTaskList) {
        for (const g of state.goals) {
          if (g.googleTaskListId) {
            if (!listIdToGoalId.has(g.googleTaskListId)) listIdToGoalId.set(g.googleTaskListId, g.id);
            continue;
          }
          const matchingList = lists.find((l) => l.title.toLowerCase() === g.title.trim().toLowerCase());
          if (matchingList) {
            g.googleTaskListId = matchingList.id;
            listIdToGoalId.set(matchingList.id, g.id);
            changed = true;
          } else {
            const createdList = await window.QuestCloudSync.createGoogleTaskList(g.title).catch(() => null);
            if (createdList && createdList.id) {
              g.googleTaskListId = createdList.id;
              listIdToGoalId.set(createdList.id, g.id);
              changed = true;
            }
          }
        }
      }

      for (const gt of gTasks) {
        if (deletedSet.has(`gt-${gt.googleTaskId}`)) continue;
        const mappedGoalId = listIdToGoalId.get(gt.googleTaskListId) || null;
        let existing = state.tasks.find((t) => t.googleTaskId === gt.googleTaskId);
        if (!existing) {
          if (gt.completed) continue;
          state.tasks.push({
            id: uid('task'),
            googleTaskId: gt.googleTaskId,
            googleTaskListId: gt.googleTaskListId,
            title: gt.title,
            goalId: mappedGoalId,
            status: 'backlog',
            scheduledDate: gt.dueDate || null,
            scheduledTime: '',
            estimatedMinutes: null,
            recurrence: 'none',
            completedDates: [],
            order: state.tasks.length * 10,
            createdAt: gt.updated || new Date().toISOString()
          });
          changed = true;
        } else {
          if (existing.googleTaskListId !== gt.googleTaskListId) { existing.googleTaskListId = gt.googleTaskListId; changed = true; }
          if (mappedGoalId && existing.goalId !== mappedGoalId) { existing.goalId = mappedGoalId; changed = true; }
          if (existing.title !== gt.title) { existing.title = gt.title; changed = true; }
          if (gt.dueDate && existing.scheduledDate !== gt.dueDate) { existing.scheduledDate = gt.dueDate; changed = true; }
          if (gt.completed && existing.status !== 'done') {
            existing.status = 'done';
            existing.completedAt = gt.updated || new Date().toISOString();
            ensureCompletionCalendarEntry(existing, existing.scheduledDate || isoToLocalDate(existing.completedAt));
            changed = true;
          } else if (!gt.completed && existing.status === 'done') {
            existing.status = 'backlog';
            changed = true;
          }
        }
      }

      if (changed) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        renderAll();
      }
    } catch (err) {
      console.warn('Google Tasks sync skipped:', err);
    }
  }

  function rolloverOverdueTasks() {
    const today = todayIso();
    let movedCount = 0;
    for (const t of state.tasks) {
      if (t.status === 'done') continue;
      if (t.recurrence && t.recurrence !== 'none') continue;
      if (t.scheduledDate && t.scheduledDate < today) {
        t.scheduledDate = today;
        movedCount += 1;
        if (t.googleTaskId && window.QuestCloudSync && window.QuestCloudSync.isSignedIn()) {
          window.QuestCloudSync.updateGoogleTask(t.googleTaskId, {
            dueDate: today,
            listId: t.googleTaskListId || '@default'
          }).catch(() => {});
        }
      }
    }
    if (movedCount > 0) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      showToast(movedCount === 1
        ? '1 unerledigte Aufgabe automatisch auf heute verschoben.'
        : `${movedCount} unerledigte Aufgaben automatisch auf heute verschoben.`);
    }
    return movedCount;
  }

  async function syncWithOneDrive(pushOnly = false) {
    if (!window.QuestCloudSync || !window.QuestCloudSync.isSignedIn()) {
      const hasCfg = !!(loadSyncConfig().clientId);
      setSyncUi('', hasCfg && window.QuestCloudSync && window.QuestCloudSync.wasConnected() ? 'Sync (1-Klick)' : 'Lokal');
      return;
    }
    setSyncUi('syncing', 'Synct...');
    try {
      if (pushOnly) {
        await window.QuestCloudSync.pushState(state);
        setSyncUi('synced', 'Google Sync');
        return;
      }
      const remoteResult = await window.QuestCloudSync.pullAll(state);
      if (remoteResult.mergedState) {
        state = remoteResult.mergedState;
        rolloverOverdueTasks();
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        renderAll();
      }
      await window.QuestCloudSync.pushState(state);
      setSyncUi('synced', 'Google Sync');
      loadCalendarEventsForWeek();
      loadHealthConnectData();
      syncGoogleTasks();
      syncQuestEntriesToGoogleCalendar();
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
    return (state.areas || []).find((a) => a.id === areaId) || null;
  }

  function getGoalColor(goal) {
    if (!goal) return '#6366f1';
    if (goal.color) return goal.color;
    const area = goal.areaId ? getArea(goal.areaId) : null;
    return area ? area.color : '#6366f1';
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

  function getGoalPeriodLabel(period) {
    if (period === 'month') return 'Monat';
    if (period === 'year') return 'Jahr';
    return 'Woche';
  }

  function isEntryInGoalPeriod(isoString, period) {
    if (!isoString) return false;
    const now = new Date();
    if (period === 'month') {
      const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      return isoToLocalDate(isoString).slice(0, 7) === ym;
    }
    if (period === 'year') {
      return isoToLocalDate(isoString).slice(0, 4) === String(now.getFullYear());
    }
    return isSameIsoWeek(isoString, getIsoWeekKey(now));
  }

  function isFitnessText(text) {
    return FITNESS_KEYWORDS_RE.test(text || '');
  }

  function findFitnessGoal() {
    return state.goals.find((g) => isFitnessText(g.title)) || null;
  }

  function isEntryFitnessRelated(entry) {
    if (!entry) return false;
    if (isFitnessText(entry.title)) return true;
    const task = entry.taskId ? state.tasks.find((t) => t.id === entry.taskId) : null;
    if (task && isFitnessText(task.title)) return true;
    const goal = getGoal(entry.goalId || (task && task.goalId));
    if (goal && isFitnessText(goal.title)) return true;
    return false;
  }

  function getWorkoutTimestamps(w) {
    if (w.startMs && w.endMs) return { startMs: w.startMs, endMs: w.endMs };
    if (!w.date || !w.startTime) return null;
    const [y, m, d] = w.date.split('-').map(Number);
    const [sh, sm] = w.startTime.split(':').map(Number);
    const [eh, em] = (w.endTime || w.startTime).split(':').map(Number);
    const startMs = new Date(y, m - 1, d, sh, sm, 0).getTime();
    const endMs = Math.max(startMs + (w.durationMinutes || 1) * 60000, new Date(y, m - 1, d, eh, em, 0).getTime());
    return { startMs, endMs };
  }

  /**
   * Ordnet Uhr-Workouts aus Health Connect zu:
   * - Überlappt ein Uhr-Workout (±15 Min.) mit einer Quest-Fitness-Session -> vereint (kein Doppel-Block, keine Doppelzählung).
   * - Gibt es keine passende Quest-Session -> zählt automatisch zum Fitness-Ziel & erscheint als grüner Block im Kalender.
   */
  function getReconciledHealthWorkouts() {
    const workouts = healthData.workouts || [];
    const TOLERANCE_MS = 15 * 60 * 1000;
    const mergedEntryMap = new Map(); // timeEntry.id -> workout
    const standaloneWorkouts = [];

    for (const w of workouts) {
      const ts = getWorkoutTimestamps(w);
      if (!ts) continue;

      const matchingEntry = state.timeEntries.find((e) => {
        if (!isEntryFitnessRelated(e)) return false;
        const eStart = new Date(e.startedAt).getTime();
        const eEnd = new Date(e.endedAt || e.startedAt).getTime();
        return eStart <= ts.endMs + TOLERANCE_MS && eEnd >= ts.startMs - TOLERANCE_MS;
      });

      if (matchingEntry) {
        mergedEntryMap.set(matchingEntry.id, w);
      } else {
        standaloneWorkouts.push(w);
      }
    }

    return { mergedEntryMap, standaloneWorkouts };
  }

  function getGoalPeriodSeconds(goal) {
    if (!goal) return 0;
    const period = goal.period || 'week';
    let total = state.timeEntries
      .filter((e) => e.goalId === goal.id && isEntryInGoalPeriod(e.startedAt, period))
      .reduce((acc, e) => acc + (e.durationSeconds || 0), 0);

    // Add standalone Samsung Health workouts (not already tracked via Quest) to the Fitness goal
    const fitnessGoal = findFitnessGoal();
    if (fitnessGoal && fitnessGoal.id === goal.id) {
      const { standaloneWorkouts } = getReconciledHealthWorkouts();
      for (const w of standaloneWorkouts) {
        const ts = getWorkoutTimestamps(w);
        if (ts && isEntryInGoalPeriod(new Date(ts.startMs).toISOString(), period)) {
          total += (Number(w.durationMinutes) || 0) * 60;
        }
      }
    }

    if (state.activeTimer) {
      const activeTask = state.activeTimer.taskId ? state.tasks.find((t) => t.id === state.activeTimer.taskId) : null;
      const activeGoalId = state.activeTimer.goalId || (activeTask && activeTask.goalId);
      if (activeGoalId === goal.id) {
        total += Math.max(0, Math.floor((Date.now() - state.activeTimer.startedAt) / 1000));
      }
    }
    return total;
  }

  function taskAppearsOnDate(task, isoDate) {
    const rec = task.recurrence || 'none';
    if (rec === 'none') {
      return task.scheduledDate === isoDate;
    }
    if (task.scheduledDate && isoDate < task.scheduledDate) return false;
    const [y, m, d] = isoDate.split('-').map(Number);
    const dow = new Date(y, m - 1, d).getDay(); // 0=Sun .. 6=Sat
    if (rec === 'daily') return true;
    if (rec === 'weekdays') return dow >= 1 && dow <= 5;
    if (rec === 'weekly') {
      if (!task.scheduledDate) return dow === 1;
      const [sy, sm, sd] = task.scheduledDate.split('-').map(Number);
      return dow === new Date(sy, sm - 1, sd).getDay();
    }
    return false;
  }

  function isTaskDoneOnDate(task, isoDate) {
    if (task.recurrence && task.recurrence !== 'none') {
      return Array.isArray(task.completedDates) && task.completedDates.includes(isoDate);
    }
    return task.status === 'done';
  }

  function getRecurrenceLabel(rec) {
    if (rec === 'daily') return '↻ Täglich';
    if (rec === 'weekdays') return '↻ Mo–Fr';
    if (rec === 'weekly') return '↻ Wöchentl.';
    return '';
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

  function markDeleted(id) {
    if (!id) return;
    if (!Array.isArray(state.deletedIds)) state.deletedIds = [];
    if (!state.deletedIds.includes(id)) {
      state.deletedIds.push(id);
      if (state.deletedIds.length > 500) state.deletedIds = state.deletedIds.slice(-500);
    }
  }

  // --- Core Actions (Single-Task / Direct Quest Goal + Timer) ---
  function startTimerForGoal(goalId) {
    if (state.activeTimer && !state.activeTimer.taskId && state.activeTimer.goalId === goalId) {
      stopTimer();
      return;
    }
    stopTimer(false);
    const goal = getGoal(goalId);
    if (!goal) return;
    state.tasks.forEach((t) => {
      if (t.status === 'active') t.status = 'backlog';
    });
    state.pausedFocus = null;
    state.activeTimer = { taskId: null, goalId: goal.id, title: goal.title, startedAt: Date.now() };
    saveState();
    renderAll();
  }

  function startTimerForTask(taskId) {
    if (state.activeTimer && state.activeTimer.taskId === taskId) {
      stopTimer();
      return;
    }
    stopTimer(false);
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) return;
    state.tasks.forEach((t) => {
      if (t.status === 'active') t.status = 'backlog';
    });
    task.status = 'active';
    state.pausedFocus = null;
    state.activeTimer = { taskId: task.id, goalId: task.goalId || null, title: task.title, startedAt: Date.now() };
    saveState();
    renderAll();
  }

  function stopTimer(keepPaused = true) {
    if (!state.activeTimer) return;
    const { taskId, goalId, title, startedAt } = state.activeTimer;
    const endedAt = Date.now();
    const durationSeconds = Math.max(1, Math.floor((endedAt - startedAt) / 1000));
    const task = taskId ? state.tasks.find((t) => t.id === taskId) : null;
    const resolvedGoalId = goalId || (task ? task.goalId : null);
    const goal = resolvedGoalId ? getGoal(resolvedGoalId) : null;
    const resolvedTitle = title || (task ? task.title : (goal ? goal.title : 'Quest'));
    const newEntry = {
      id: uid('te'),
      taskId: taskId || null,
      goalId: resolvedGoalId,
      title: resolvedTitle,
      startedAt: new Date(startedAt).toISOString(),
      endedAt: new Date(endedAt).toISOString(),
      durationSeconds
    };
    state.timeEntries.push(newEntry);
    state.activeTimer = null;
    state.pausedFocus = keepPaused ? { taskId: taskId || null, goalId: resolvedGoalId, title: resolvedTitle } : null;
    saveState();
    renderAll();
    syncSingleEntryToGoogleCalendar(newEntry);
  }

  function activateTask(taskId, autoStart = false) {
    stopTimer(false);
    state.tasks.forEach((t) => {
      if (t.status === 'active') t.status = 'backlog';
    });
    const target = state.tasks.find((t) => t.id === taskId);
    if (target) {
      target.status = 'active';
      if (autoStart) {
        state.pausedFocus = null;
        state.activeTimer = { taskId: target.id, goalId: target.goalId || null, title: target.title, startedAt: Date.now() };
      } else {
        state.pausedFocus = { taskId: target.id, goalId: target.goalId || null, title: target.title };
      }
    }
    saveState();
    switchTab('goals');
    renderAll();
  }

  function ensureCompletionCalendarEntry(task, onDate = todayIso()) {
    if (!task) return;
    const hasSession = state.timeEntries.some(
      (e) => e.taskId === task.id && isoToLocalDate(e.startedAt) === onDate
    );
    if (hasSession) return;

    const durMin = Math.max(15, Number(task.estimatedMinutes) || 30);
    const [y, m, d] = onDate.split('-').map(Number);
    let startDt;
    let endDt;

    if (task.scheduledTime && task.scheduledTime.includes(':')) {
      const [sh, sm] = task.scheduledTime.split(':').map(Number);
      startDt = new Date(y, m - 1, d, sh || 0, sm || 0, 0);
      endDt = new Date(startDt.getTime() + durMin * 60000);
    } else if (onDate === todayIso()) {
      endDt = new Date();
      startDt = new Date(endDt.getTime() - durMin * 60000);
      const minStart = new Date(y, m - 1, d, 6, 0, 0);
      if (startDt < minStart) {
        startDt = minStart;
        endDt = new Date(startDt.getTime() + durMin * 60000);
      }
    } else {
      startDt = new Date(y, m - 1, d, 12, 0, 0);
      endDt = new Date(startDt.getTime() + durMin * 60000);
    }

    const quickEntry = {
      id: uid('te'),
      taskId: task.id,
      goalId: task.goalId || null,
      title: `✓ ${task.title}`,
      startedAt: startDt.toISOString(),
      endedAt: endDt.toISOString(),
      durationSeconds: durMin * 60,
      isQuickComplete: true
    };
    state.timeEntries.push(quickEntry);
    syncSingleEntryToGoogleCalendar(quickEntry);
  }

  function completeTaskById(taskId, onDate = todayIso()) {
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) return;
    if (state.activeTimer && state.activeTimer.taskId === taskId) {
      stopTimer(false);
    }
    if (state.pausedFocus && state.pausedFocus.taskId === taskId) {
      state.pausedFocus = null;
    }
    ensureCompletionCalendarEntry(task, onDate);
    if (task.recurrence && task.recurrence !== 'none') {
      if (!Array.isArray(task.completedDates)) task.completedDates = [];
      if (!task.completedDates.includes(onDate)) task.completedDates.push(onDate);
      task.status = 'backlog';
      showToast('Für heute erledigt & im Kalender eingetragen!');
    } else {
      task.status = 'done';
      task.completedAt = new Date().toISOString();
      if (task.googleTaskId && window.QuestCloudSync && window.QuestCloudSync.isSignedIn()) {
        window.QuestCloudSync.updateGoogleTask(task.googleTaskId, {
          completed: true,
          listId: task.googleTaskListId || '@default'
        });
      }
      showToast('Erledigt & im Kalender eingetragen!');
    }
    saveState();
    renderAll();
  }

  function formatHM(totalSeconds) {
    const mins = Math.floor(Math.max(0, totalSeconds) / 60);
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return `${h}h ${String(m).padStart(2, '0')}m`;
  }

  function getSmartFocusSuggestion() {
    const today = todayIso();
    const now = new Date();
    const nowMin = now.getHours() * 60 + now.getMinutes();

    const todaysOpen = sortDayTasks(
      state.tasks.filter((t) => taskAppearsOnDate(t, today) && !isTaskDoneOnDate(t, today))
    );

    // 1. Scheduled task with time closest / currently active (uses estimatedMinutes if set)
    const timed = todaysOpen.filter((t) => t.scheduledTime);
    if (timed.length > 0) {
      const currentOrNext = timed.find((t) => timeStrToMinutes(t.scheduledTime) + (Number(t.estimatedMinutes) || 45) >= nowMin) || timed[0];
      const durTxt = currentOrNext.estimatedMinutes ? ` · ${currentOrNext.estimatedMinutes} Min.` : '';
      return {
        kind: 'task',
        task: currentOrNext,
        badge: `Jetzt dran · ${currentOrNext.scheduledTime} Uhr${durTxt}`
      };
    }

    // 2. Any open task planned for today (incl. recurring)
    if (todaysOpen.length > 0) {
      const durTxt = todaysOpen[0].estimatedMinutes ? ` · ${todaysOpen[0].estimatedMinutes} Min.` : '';
      return {
        kind: 'task',
        task: todaysOpen[0],
        badge: (todaysOpen[0].recurrence && todaysOpen[0].recurrence !== 'none' ? 'Heute wiederkehrend' : 'Heute im Planer') + durTxt
      };
    }

    // 3. Fallback: first Goal with lowest progress
    if (state.goals.length > 0) {
      const sortedGoals = [...state.goals].sort((a, b) => {
        const pa = (getGoalPeriodSeconds(a) / 3600) / (a.weeklyTargetHours || 1);
        const pb = (getGoalPeriodSeconds(b) / 3600) / (b.weeklyTargetHours || 1);
        return pa - pb;
      });
      return { kind: 'goal', goal: sortedGoals[0], badge: 'Prioritäts-Ziel' };
    }

    return null;
  }

  // --- Rendering ---
  function renderFocus() {
    const today = todayIso();
    const weekKey = getIsoWeekKey();

    let todaySecs = getDayLoggedSeconds(today);
    let weekSecs = state.timeEntries
      .filter((e) => isSameIsoWeek(e.startedAt, weekKey))
      .reduce((a, b) => a + (b.durationSeconds || 0), 0);
    if (state.activeTimer) {
      const liveSec = Math.max(0, Math.floor((Date.now() - state.activeTimer.startedAt) / 1000));
      todaySecs += liveSec;
      weekSecs += liveSec;
    }

    const weekGoalsTarget = state.goals
      .filter((g) => !g.period || g.period === 'week')
      .reduce((a, g) => a + (Number(g.weeklyTargetHours) || 0), 0) || 1;
    const weekPct = Math.min(100, Math.round(((weekSecs / 3600) / weekGoalsTarget) * 100));

    const todayTimeEl = document.getElementById('home-today-time');
    const weekTimeEl = document.getElementById('home-week-time');
    const weekBarEl = document.getElementById('home-week-bar');
    if (todayTimeEl) todayTimeEl.textContent = `${formatHM(todaySecs)} heute`;
    if (weekTimeEl) weekTimeEl.textContent = `${formatHours(weekSecs)} / ${weekGoalsTarget}h Woche`;
    if (weekBarEl) weekBarEl.style.width = `${weekPct}%`;

    // Compact Live Focus Bar at top of Planer
    const cardEl = document.getElementById('smart-focus-card');
    if (state.activeTimer) {
      const liveSec = Math.max(0, Math.floor((Date.now() - state.activeTimer.startedAt) / 1000));
      const task = state.activeTimer.taskId ? state.tasks.find((t) => t.id === state.activeTimer.taskId) : null;
      const goal = getGoal(state.activeTimer.goalId || (task && task.goalId));
      const color = goal ? getGoalColor(goal) : '#8ab4f8';
      const title = state.activeTimer.title || (task ? task.title : (goal ? goal.title : 'Quest'));
      const subText = goal
        ? `${goal.title} · ${(getGoalPeriodSeconds(goal) / 3600).toFixed(1)} / ${goal.weeklyTargetHours} h (${getGoalPeriodLabel(goal.period)})`
        : 'Aktiver Fokus läuft';

      cardEl.className = 'smart-focus-bar is-running';
      cardEl.innerHTML = `
        <div class="focus-bar-info">
          <span class="area-dot" style="background:${color};width:10px;height:10px;"></span>
          <div>
            <div class="focus-bar-title">${escapeHtml(title)}</div>
            <div class="focus-bar-sub">${escapeHtml(subText)}</div>
          </div>
        </div>
        <div class="focus-bar-right">
          <span class="focus-bar-clock" id="live-smart-clock">${formatHMS(liveSec)}</span>
          <button type="button" class="btn btn-sm btn-secondary" data-focus-stop="1">⏸ Pause</button>
          ${task ? `<button type="button" class="btn btn-sm btn-success" data-focus-complete="${task.id}">✓ Erledigt</button>` : ''}
        </div>`;
    } else if (state.pausedFocus) {
      const pf = state.pausedFocus;
      const task = pf.taskId ? state.tasks.find((t) => t.id === pf.taskId && t.status !== 'done') : null;
      const goal = pf.goalId ? getGoal(pf.goalId) : (task ? getGoal(task.goalId) : null);
      if (!task && !goal) state.pausedFocus = null;
      if (state.pausedFocus) {
        const color = goal ? getGoalColor(goal) : '#8ab4f8';
        const title = task ? task.title : (goal ? goal.title : pf.title);
        const loggedSec = task ? getTaskLoggedSeconds(task.id) : (goal ? getGoalPeriodSeconds(goal) : 0);
        cardEl.className = 'smart-focus-bar';
        cardEl.innerHTML = `
          <div class="focus-bar-info">
            <span class="area-dot" style="background:${color};width:10px;height:10px;"></span>
            <div>
              <div class="focus-bar-title">${escapeHtml(title)} <span class="recur-badge">Pausiert</span></div>
              <div class="focus-bar-sub">Bisher: ${formatHMS(loggedSec)}</div>
            </div>
          </div>
          <div class="focus-bar-right">
            ${task
              ? `<button type="button" class="btn btn-sm btn-primary" data-home-task-play="${task.id}">▶ Weiter</button>
                 <button type="button" class="btn btn-sm btn-success" data-home-task-done="${task.id}">✓ Erledigt</button>`
              : `<button type="button" class="btn btn-sm btn-primary" data-start-goal="${goal.id}">▶ Weiter</button>`}
            <button type="button" class="btn btn-sm btn-secondary" data-clear-paused="1" title="Vorschlag zeigen">✕</button>
          </div>`;
      }
    }
    if (!state.activeTimer && !state.pausedFocus) {
      const suggestion = getSmartFocusSuggestion();
      cardEl.className = 'smart-focus-bar';
      if (!suggestion) {
        cardEl.innerHTML = `
          <div class="focus-bar-info">
            <div>
              <div class="focus-bar-title">Bereit für deine nächste Quest</div>
              <div class="focus-bar-sub">Wähle unten eine Aufgabe oder starte ein Ziel direkt.</div>
            </div>
          </div>`;
      } else if (suggestion.kind === 'task') {
        const t = suggestion.task;
        const goal = getGoal(t.goalId);
        const color = getGoalColor(goal);
        cardEl.innerHTML = `
          <div class="focus-bar-info">
            <span class="area-dot" style="background:${color};width:10px;height:10px;"></span>
            <div>
              <div class="focus-bar-title">${escapeHtml(t.title)}</div>
              <div class="focus-bar-sub">${escapeHtml(suggestion.badge)}${goal ? ' · ' + escapeHtml(goal.title) : ''}</div>
            </div>
          </div>
          <div class="focus-bar-right">
            <button type="button" class="btn btn-sm btn-primary" data-home-task-play="${t.id}">▶ Start</button>
            <button type="button" class="btn btn-sm btn-success" data-home-task-done="${t.id}">✓ Erledigt</button>
          </div>`;
      } else {
        const g = suggestion.goal;
        const color = getGoalColor(g);
        const hrs = getGoalPeriodSeconds(g) / 3600;
        cardEl.innerHTML = `
          <div class="focus-bar-info">
            <span class="area-dot" style="background:${color};width:10px;height:10px;"></span>
            <div>
              <div class="focus-bar-title">${escapeHtml(g.title)}</div>
              <div class="focus-bar-sub">${hrs.toFixed(1)} / ${g.weeklyTargetHours} h (${getGoalPeriodLabel(g.period)})</div>
            </div>
          </div>
          <div class="focus-bar-right">
            <button type="button" class="btn btn-sm btn-primary" data-start-goal="${g.id}">▶ Ziel starten</button>
          </div>`;
      }
    }

    // Compact Goals Strip right inside Planer
    document.getElementById('other-tasks-count').textContent = String(state.goals.length);
    document.getElementById('other-tasks-body').classList.toggle('collapsed', otherTasksCollapsed);
    document.getElementById('other-tasks-chevron').textContent = otherTasksCollapsed ? '▸' : '▾';

    const goalsGrid = document.getElementById('planer-goals-grid');
    if (goalsGrid) {
      if (state.goals.length === 0) {
        goalsGrid.innerHTML = `<p class="hint-text">Noch keine Ziele angelegt.</p>`;
      } else {
        goalsGrid.innerHTML = state.goals.map((g) => {
          const color = getGoalColor(g);
          const hrs = getGoalPeriodSeconds(g) / 3600;
          const pct = Math.min(100, Math.round((hrs / (g.weeklyTargetHours || 1)) * 100));
          const isRunning = !!(state.activeTimer && !state.activeTimer.taskId && state.activeTimer.goalId === g.id);
          return `
            <div class="priority-quest-card ${isRunning ? 'is-running' : ''}">
              <div class="pq-top">
                <div class="pq-info">
                  <div class="pq-title">${escapeHtml(g.title)}</div>
                  <div class="pq-meta">
                    <span class="area-dot" style="background:${color}"></span>
                    <span>${hrs.toFixed(1)} / ${g.weeklyTargetHours} h (${getGoalPeriodLabel(g.period)} · ${pct}%)</span>
                  </div>
                </div>
                <div class="pq-actions">
                  <button type="button" class="btn-micro play" data-start-goal="${g.id}">${isRunning ? '⏸' : '▶'}</button>
                  <button type="button" class="btn-micro" data-focus-edit-goal="${g.id}" title="Ziel bearbeiten">✎</button>
                  <button type="button" class="btn-micro" data-focus-del-goal="${g.id}" title="Ziel löschen">✕</button>
                </div>
              </div>
              <div class="progress-track">
                <div class="progress-fill ${isRunning ? 'gold-fill' : ''}" style="width:${pct}%"></div>
              </div>
            </div>`;
        }).join('');
      }
    }
    syncFocusMusicPlayer();
  }

  function renderDone() {
    const today = todayIso();
    const currentWeek = getIsoWeekKey();
    const todaySecs = getDayLoggedSeconds(today);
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
    const prev = sel.value;
    const opts = state.goals.map((g) => `<option value="${g.id}">${escapeHtml(g.title)}</option>`).join('');
    sel.innerHTML = opts + `<option value="">Ohne Wochenziel</option>`;
    if (prev && Array.from(sel.options).some((o) => o.value === prev)) {
      sel.value = prev;
    }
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
    let total = state.timeEntries
      .filter((e) => isoToLocalDate(e.startedAt) === isoDate)
      .reduce((acc, e) => acc + (e.durationSeconds || 0), 0);
    // Include standalone watch workouts (non-overlapping) in daily total
    const { standaloneWorkouts } = getReconciledHealthWorkouts();
    for (const w of standaloneWorkouts) {
      if (w.date === isoDate) {
        total += (Number(w.durationMinutes) || 0) * 60;
      }
    }
    return total;
  }

  function sortDayTasks(tasks, forDate = null) {
    return [...tasks].sort((a, b) => {
      const aDone = forDate ? isTaskDoneOnDate(a, forDate) : a.status === 'done';
      const bDone = forDate ? isTaskDoneOnDate(b, forDate) : b.status === 'done';
      if (aDone && !bDone) return 1;
      if (!aDone && bDone) return -1;
      // Explicit manual order via ▲/▼ takes priority when set
      const aHasManual = typeof a.manualOrder === 'number';
      const bHasManual = typeof b.manualOrder === 'number';
      if (aHasManual && bHasManual && a.manualOrder !== b.manualOrder) {
        return a.manualOrder - b.manualOrder;
      }
      // Fallback: optional scheduledTime ascending
      const ta = a.scheduledTime || '99:99';
      const tb = b.scheduledTime || '99:99';
      if (ta !== tb) return ta.localeCompare(tb);
      return (a.createdAt || '').localeCompare(b.createdAt || '');
    });
  }

  function moveTaskOrder(taskId, dayIso, delta) {
    const dayTasks = sortDayTasks(
      state.tasks.filter((t) => taskAppearsOnDate(t, dayIso) && !isTaskDoneOnDate(t, dayIso)),
      dayIso
    );
    const idx = dayTasks.findIndex((t) => t.id === taskId);
    const targetIdx = idx + delta;
    if (idx === -1 || targetIdx < 0 || targetIdx >= dayTasks.length) return;
    // Lock current visual order into manualOrder, then swap
    dayTasks.forEach((t, i) => { t.manualOrder = i * 10; });
    const tmp = dayTasks[idx].manualOrder;
    dayTasks[idx].manualOrder = dayTasks[targetIdx].manualOrder;
    dayTasks[targetIdx].manualOrder = tmp;
    saveState();
    renderAll();
  }

  function renderWeekBoard() {
    const today = todayIso();
    const days = getWeekDays(weekOffset);

    const weekKey = getIsoWeekKey(days[0].dateObj);
    const rangeLabel = document.getElementById('week-range-label');
    if (rangeLabel) {
      rangeLabel.textContent = `${weekKey} (${days[0].label} – ${days[6].label})`;
    }

    const dateInput = document.getElementById('pool-task-date');
    if (dateInput && !dateInput.value) {
      dateInput.value = days.some((d) => d.iso === today) ? today : days[0].iso;
    }

    // Forward-looking day move options: Heute + nächste 14 Tage + Anderes Datum + Ohne Datum
    const buildMoveOptions = (currentIso) => {
      const names = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
      const now = new Date();
      const upcoming = [];
      for (let i = 0; i < 15; i++) {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
        const off = d.getTimezoneOffset() * 60000;
        const iso = new Date(d.getTime() - off).toISOString().slice(0, 10);
        const dd = String(d.getDate()).padStart(2, '0');
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const suffix = i === 0 ? ' (Heute)' : (i === 1 ? ' (Morgen)' : '');
        upcoming.push({ iso, label: `${names[d.getDay()]} ${dd}.${mm}.${suffix}` });
      }

      let opts = '';
      if (currentIso && !upcoming.some((u) => u.iso === currentIso)) {
        const [cy, cm, cd] = currentIso.split('-').map(Number);
        const cDate = new Date(cy, cm - 1, cd);
        opts += `<option value="${currentIso}" selected>${names[cDate.getDay()]} ${String(cd).padStart(2, '0')}.${String(cm).padStart(2, '0')}.</option>`;
      }
      for (const u of upcoming) {
        opts += `<option value="${u.iso}" ${u.iso === currentIso ? 'selected' : ''}>${u.label}</option>`;
      }
      opts += `<option value="__custom__">📅 Anderes Datum...</option>`;
      opts += `<option value="" ${!currentIso ? 'selected' : ''}>Ohne Datum</option>`;
      return opts;
    };
    const moveOptions = buildMoveOptions;

    // 7-day columns (alle 7 Tage nebeneinander, auf Mobil horizontal scrollbar)
    const boardEl = document.getElementById('week-board-container');
    if (!boardEl) return;
    const prevScrollLeft = boardEl.scrollLeft;

    boardEl.innerHTML = days.map((d) => {
      const dayTasks = sortDayTasks(state.tasks.filter((t) => taskAppearsOnDate(t, d.iso)), d.iso);
      const daySecs = getDayLoggedSeconds(d.iso);
      const plannedMins = dayTasks
        .filter((t) => !isTaskDoneOnDate(t, d.iso))
        .reduce((acc, t) => acc + (Number(t.estimatedMinutes) || 0), 0);
      const colCls = [
        'day-col',
        d.iso === today ? 'today' : ''
      ].filter(Boolean).join(' ');

      const dayEvents = calendarEvents
        .filter((ev) => ev.date === d.iso)
        .sort((a, b) => {
          if (a.isAllDay && !b.isAllDay) return -1;
          if (!a.isAllDay && b.isAllDay) return 1;
          return (a.startTime || '').localeCompare(b.startTime || '');
        });

      const eventsHtml = dayEvents.map((ev) => {
        const c = escapeHtml(ev.calendarColor || '#38bdf8');
        const timeLbl = ev.isAllDay ? 'Ganztägig' : `${ev.startTime}–${ev.endTime}`;
        return `
          <div class="day-event-card" data-edit-event-id="${escapeHtml(ev.id)}" style="border-left-color:${c};" title="${escapeHtml(ev.calendarName || 'Google Kalender')}: ${escapeHtml(ev.summary)}">
            <div class="day-event-time"><span>📅 ${timeLbl}</span></div>
            <div class="day-event-title">${escapeHtml(ev.summary)}</div>
          </div>`;
      }).join('');

      const tasksHtml = (dayTasks.length === 0 && dayEvents.length === 0)
        ? `<p class="hint-text" style="font-size:0.75rem;margin:4px 0;">Keine Quests</p>`
        : eventsHtml + dayTasks.map((t) => {
            const goal = getGoal(t.goalId);
            const color = getGoalColor(goal);
            const doneToday = isTaskDoneOnDate(t, d.iso);
            const isRecurring = !!(t.recurrence && t.recurrence !== 'none');
            const cardCls = [
              'day-task-card',
              t.status === 'active' ? 'is-active' : '',
              doneToday ? 'is-done' : ''
            ].filter(Boolean).join(' ');

            return `
              <div class="${cardCls}" style="border-left-color:${color}" draggable="true" data-drag-task="${t.id}">
                <div class="day-task-top">
                  <div style="display:flex;align-items:flex-start;gap:7px;min-width:0;flex:1;">
                    <button type="button" class="btn-check-circle" data-complete-day-task="${t.id}" data-complete-date="${d.iso}" title="Erledigt">✓</button>
                    <div class="day-task-title" data-edit-task-id="${t.id}" style="cursor:pointer;" title="Klicken zum Bearbeiten">${escapeHtml(t.title)}</div>
                  </div>
                  <div class="day-task-badges">
                    ${t.scheduledTime ? `<span class="day-task-time">${escapeHtml(t.scheduledTime)}</span>` : ''}
                    ${t.estimatedMinutes ? `<span class="dur-badge">${t.estimatedMinutes}m</span>` : ''}
                  </div>
                </div>
                ${(isRecurring || t.googleTaskId) ? `<div style="display:flex;gap:4px;flex-wrap:wrap;">${isRecurring ? `<span class="recur-badge">${getRecurrenceLabel(t.recurrence)}</span>` : ''}${t.googleTaskId ? `<span class="gtask-tag">Google Tasks</span>` : ''}</div>` : ''}
                <div class="day-task-actions">
                  <div class="day-task-btns">
                    <button type="button" class="btn-micro play" data-activate-id="${t.id}" title="Sofort im Fokus starten">${t.status === 'active' ? 'Aktiv' : '▶'}</button>
                    <button type="button" class="btn-micro" data-edit-task-id="${t.id}" title="Bearbeiten">✎</button>
                    <button type="button" class="btn-micro" data-order-up="${t.id}" data-order-day="${d.iso}" title="Nach oben">▲</button>
                    <button type="button" class="btn-micro" data-order-down="${t.id}" data-order-day="${d.iso}" title="Nach unten">▼</button>
                    <button type="button" class="btn-micro" data-delete-id="${t.id}" title="Löschen">✕</button>
                  </div>
                  ${!isRecurring ? `<select class="day-move-select" data-move-task="${t.id}" title="Auf anderen Tag schieben">${moveOptions(d.iso)}</select>` : ''}
                </div>
              </div>`;
          }).join('');

      const headerMeta = [
        daySecs > 0 ? `${formatHours(daySecs)}h` : '',
        plannedMins > 0 ? `Plan ${(plannedMins / 60).toFixed(1)}h` : ''
      ].filter(Boolean).join(' · ');

      return `
        <div class="${colCls}" data-drop-date="${d.iso}">
          <div class="day-col-head">
            <div>
              <span class="day-col-name">${d.shortName}</span>
              <span class="day-col-date">${d.label}</span>
            </div>
            ${headerMeta ? `<span class="day-col-hours">${headerMeta}</span>` : ''}
          </div>
          <div class="day-tasks">${tasksHtml}</div>
          <button type="button" class="day-quick-add" data-quick-day="${d.iso}">+ Quest</button>
        </div>`;
    }).join('');

    if (planerNeedsScrollToToday) {
      planerNeedsScrollToToday = false;
      requestAnimationFrame(() => {
        const todayCol = boardEl.querySelector('.day-col.today');
        if (todayCol && boardEl.scrollWidth > boardEl.clientWidth) {
          boardEl.scrollLeft = Math.max(0, todayCol.offsetLeft - boardEl.offsetLeft - 8);
        }
      });
    } else {
      boardEl.scrollLeft = prevScrollLeft;
    }
  }

  function renderGoalsAndPool() {
    populateGoalSelect('pool-task-goal');
    renderWeekBoard();

    const goalsBox = document.getElementById('goals-list-container');
    goalsBox.innerHTML = state.goals.map((g) => {
      const color = getGoalColor(g);
      const secs = getGoalPeriodSeconds(g);
      const hrs = secs / 3600;
      const pct = Math.min(100, Math.round((hrs / (g.weeklyTargetHours || 1)) * 100));
      const periodLbl = getGoalPeriodLabel(g.period);
      const isRunning = !!(state.activeTimer && !state.activeTimer.taskId && state.activeTimer.goalId === g.id);
      return `
        <div class="goal-row">
          <div class="goal-row-top">
            <div class="goal-title-wrap">
              <span class="area-dot" style="background:${color}"></span>
              <span>${escapeHtml(g.title)}</span>
              <span class="recur-badge">${periodLbl}</span>
            </div>
            <div class="goal-row-actions">
              <span class="goal-hours">${hrs.toFixed(1)} / ${g.weeklyTargetHours} h (${pct}%)</span>
              <button type="button" class="btn-micro play" data-start-goal="${g.id}" title="Ziel direkt starten">${isRunning ? '⏸' : '▶'}</button>
              <button type="button" class="btn-micro" data-edit-goal-id="${g.id}" title="Stunden-Limit bearbeiten">✎</button>
              <button type="button" class="btn-micro" data-delete-goal-id="${g.id}" title="Ziel löschen">✕</button>
            </div>
          </div>
          <div class="progress-track">
            <div class="progress-fill ${isRunning ? 'gold-fill' : ''}" style="width:${pct}%"></div>
          </div>
        </div>`;
    }).join('');

    const upcomingDayOpts = (() => {
      const names = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
      const now = new Date();
      let html = '';
      for (let i = 0; i < 15; i++) {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
        const off = d.getTimezoneOffset() * 60000;
        const iso = new Date(d.getTime() - off).toISOString().slice(0, 10);
        const dd = String(d.getDate()).padStart(2, '0');
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const suffix = i === 0 ? ' (Heute)' : (i === 1 ? ' (Morgen)' : '');
        html += `<option value="${iso}">${names[d.getDay()]} ${dd}.${mm}.${suffix}</option>`;
      }
      html += `<option value="__custom__">📅 Anderes Datum...</option>`;
      return html;
    })();
    const poolTasks = state.tasks.filter((t) => t.status === 'backlog' && !t.scheduledDate);
    const poolCountBadge = document.getElementById('pool-count-badge');
    if (poolCountBadge) poolCountBadge.textContent = String(poolTasks.length);

    const poolCard = document.getElementById('unscheduled-pool-card');
    if (poolCard) poolCard.classList.toggle('hidden', poolTasks.length === 0);

    const poolBox = document.getElementById('pool-list-container');
    if (poolTasks.length === 0) {
      poolBox.innerHTML = '';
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
            <select class="day-move-select" data-move-task="${t.id}" title="Datum zuweisen">
              <option value="">Datum...</option>
              ${upcomingDayOpts}
            </select>
            <button class="btn btn-sm btn-secondary" data-edit-task-id="${t.id}" title="Bearbeiten">✎</button>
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

  function getCalendarDays() {
    return getWeekDays(calWeekOffset);
  }

  function renderCalendar() {
    const gridEl = document.getElementById('cal-grid-container');
    if (!gridEl) return;

    const wrapperEl = document.getElementById('cal-wrapper') || gridEl.parentElement;
    const prevScrollLeft = wrapperEl ? wrapperEl.scrollLeft : 0;

    const today = todayIso();
    const days = getCalendarDays();

    const PX_PER_HOUR = CAL_ZOOM_STEPS[calZoomIdx] || 48;
    gridEl.style.setProperty('--cal-hour-px', `${PX_PER_HOUR}px`);
    gridEl.className = 'cal-grid';

    const zoomLbl = document.getElementById('cal-zoom-label');
    if (zoomLbl) zoomLbl.textContent = `${Math.round((PX_PER_HOUR / 48) * 100)}%`;

    const weekKey = getIsoWeekKey(days[0].dateObj);
    const rangeEl = document.getElementById('cal-range-label');
    if (rangeEl) {
      rangeEl.textContent = `${weekKey} (${days[0].label} – ${days[days.length - 1].label})`;
    }

    const START_HOUR = 6;
    const END_HOUR = 24;

    // Collect Quest sessions (merged with watch workouts when overlapping)
    const { mergedEntryMap, standaloneWorkouts } = getReconciledHealthWorkouts();
    const allQuestSessions = state.timeEntries.map((e) => {
      const task = e.taskId ? state.tasks.find((t) => t.id === e.taskId) : null;
      const goal = getGoal(e.goalId || (task && task.goalId));
      const mergedWorkout = mergedEntryMap.get(e.id);
      const baseTitle = e.title || (task ? task.title : (goal ? goal.title : 'Quest'));
      return {
        entryId: e.id,
        date: isoToLocalDate(e.startedAt),
        startTime: isoToLocalHHMM(e.startedAt),
        endTime: isoToLocalHHMM(e.endedAt || e.startedAt),
        title: mergedWorkout ? `${baseTitle} · 🏋️ ${mergedWorkout.title}` : baseTitle,
        color: getGoalColor(goal),
        editable: true
      };
    });

    if (state.activeTimer) {
      const activeTask = state.activeTimer.taskId ? state.tasks.find((t) => t.id === state.activeTimer.taskId) : null;
      const goal = getGoal(state.activeTimer.goalId || (activeTask && activeTask.goalId));
      const label = state.activeTimer.title || (activeTask ? activeTask.title : (goal ? goal.title : 'Aktiv'));
      allQuestSessions.push({
        entryId: null,
        date: isoToLocalDate(new Date(state.activeTimer.startedAt).toISOString()),
        startTime: isoToLocalHHMM(new Date(state.activeTimer.startedAt).toISOString()),
        endTime: isoToLocalHHMM(new Date().toISOString()),
        title: `${label} (läuft)`,
        color: goal ? getGoalColor(goal) : '#22d3ee',
        editable: false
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
      const dayOpenTasks = sortDayTasks(
        state.tasks.filter((t) => taskAppearsOnDate(t, d.iso) && !isTaskDoneOnDate(t, d.iso)),
        d.iso
      );
      const allDayOpenTasks = dayOpenTasks.filter((t) => !t.scheduledTime);
      const timedOpenTasks = dayOpenTasks.filter((t) => !!t.scheduledTime);
      const daySleep = (healthData.sleep || []).filter((s) => s.date === d.iso);
      const dayWorkouts = standaloneWorkouts.filter((w) => w.date === d.iso);
      const dayHrAlerts = (healthData.hrAlerts || []).filter((a) => a.date === d.iso);
      const daySteps = healthData.stepsByDate && healthData.stepsByDate[d.iso];
      const dayKcal = healthData.caloriesByDate && healthData.caloriesByDate[d.iso];
      const dayDist = healthData.distanceKmByDate && healthData.distanceKmByDate[d.iso];
      const dayHr = healthData.heartRateByDate && healthData.heartRateByDate[d.iso];

      const metricsParts = [];
      if (daySteps) metricsParts.push(`👟 ${Number(daySteps).toLocaleString('de-DE')}`);
      if (dayDist) metricsParts.push(`${dayDist.toFixed(1)} km`);
      if (dayKcal) metricsParts.push(`🔥 ${dayKcal}`);
      const metricsTitle = [
        daySteps ? `Schritte: ${Number(daySteps).toLocaleString('de-DE')}` : '',
        dayDist ? `Distanz: ${dayDist.toFixed(2)} km` : '',
        dayKcal ? `Aktiv-Kalorien: ${dayKcal} kcal` : '',
        dayHr ? `Puls: Min ${dayHr.min} / Ø ${dayHr.avg} / Max ${dayHr.max} bpm` : ''
      ].filter(Boolean).join(' · ');
      const metricsPillHtml = metricsParts.length
        ? `<div class="cal-metrics-pill" title="${escapeHtml(metricsTitle)}">${metricsParts.join(' · ')}</div>`
        : '';

      const sleepPillsHtml = daySleep.map((s) => {
        const h = Math.floor(s.durationMinutes / 60);
        const m = s.durationMinutes % 60;
        return `<div class="cal-sleep-pill" title="Schlaf ${s.startTime}–${s.endTime}">🌙 ${h}h ${String(m).padStart(2, '0')}m</div>`;
      }).join('');

      const openTaskChipsHtml = allDayOpenTasks.map((t) => {
        const goal = getGoal(t.goalId);
        const color = getGoalColor(goal);
        return `<div class="cal-task-chip" data-cal-task-id="${escapeHtml(t.id)}" style="border-left-color:${color};" title="Aufgabe bearbeiten: ${escapeHtml(t.title)}">○ ${escapeHtml(t.title)}</div>`;
      }).join('');

      const allDayHtml = metricsPillHtml + sleepPillsHtml + openTaskChipsHtml + allDayEvents.map((ev) =>
        `<div class="cal-allday-chip" data-edit-event-id="${escapeHtml(ev.id)}" style="border-left-color:${escapeHtml(ev.calendarColor || '#38bdf8')};" title="${escapeHtml(ev.calendarName || 'Google Kalender')}: ${escapeHtml(ev.summary)}">${escapeHtml(ev.summary)}</div>`
      ).join('');

      const sleepBlocksHtml = daySleep.map((s) => {
        const endMin = timeStrToMinutes(s.endTime);
        if (endMin <= START_HOUR * 60) return '';
        const h = Math.floor(s.durationMinutes / 60);
        const m = s.durationMinutes % 60;
        const { top, height } = clampBlock(START_HOUR * 60, endMin);
        return `
          <div class="cal-block sleep-block" style="top:${top}px;height:${height}px;" title="Schlaf ${s.startTime}–${s.endTime} (${h}h ${String(m).padStart(2, '0')}m)">
            <span class="cal-block-time">🌙 Schlaf bis ${s.endTime}</span>
            <span class="cal-block-title">${h}h ${String(m).padStart(2, '0')}m</span>
          </div>`;
      }).join('');

      const workoutBlocksHtml = dayWorkouts.map((w) => {
        const sMin = timeStrToMinutes(w.startTime);
        const eMin = Math.max(sMin + 15, timeStrToMinutes(w.endTime));
        const { top, height } = clampBlock(sMin, eMin);
        const bpmSub = w.maxBpm ? ` · ❤️ ${w.avgBpm}/${w.maxBpm}` : '';
        const bpmTip = w.maxBpm ? `, Puls Ø ${w.avgBpm} / Max ${w.maxBpm} bpm` : '';
        return `
          <div class="cal-block health-block" style="top:${top}px;height:${height}px;" title="Samsung Health: ${escapeHtml(w.title)} (${w.startTime}–${w.endTime}, ${w.durationMinutes} Min.${bpmTip})">
            <span class="cal-block-time">🏋️ ${w.startTime}–${w.endTime}${bpmSub}</span>
            <span class="cal-block-title">${escapeHtml(w.title)}</span>
          </div>`;
      }).join('');

      const alertBlocksHtml = dayHrAlerts.map((a) => {
        const sMin = timeStrToMinutes(a.startTime);
        const eMin = Math.max(sMin + 15, timeStrToMinutes(a.endTime));
        const { top, height } = clampBlock(sMin, eMin);
        const cls = a.severity === 'high' ? 'cal-block alert-block high' : 'cal-block alert-block';
        const icon = a.kind === 'low_spo2' ? '🩸' : (a.kind === 'low_hr' ? '💙' : '⚡');
        return `
          <div class="${cls}" style="top:${top}px;height:${height}px;" title="${escapeHtml(a.title)} (${a.startTime}–${a.endTime}, Basis-Puls ~${healthData.baselineAvgBpm || 72} bpm)">
            <span class="cal-block-time">${icon} ${a.startTime}</span>
            <span class="cal-block-title">${escapeHtml(a.title)}</span>
          </div>`;
      }).join('');

      const plannedTaskBlocksHtml = timedOpenTasks.map((t) => {
        const sMin = timeStrToMinutes(t.scheduledTime);
        const dur = Math.max(20, Number(t.estimatedMinutes) || 30);
        const { top, height } = clampBlock(sMin, sMin + dur);
        const goal = getGoal(t.goalId);
        const color = getGoalColor(goal);
        return `
          <div class="cal-block planned-task-block" data-cal-task-id="${escapeHtml(t.id)}" style="top:${top}px;height:${height}px;border-left-color:${color};" title="Geplante Aufgabe (${t.scheduledTime}): ${escapeHtml(t.title)} · Klick zum Bearbeiten">
            <span class="cal-block-time">○ ${escapeHtml(t.scheduledTime)}</span>
            <span class="cal-block-title">${escapeHtml(t.title)}</span>
          </div>`;
      }).join('');

      const questBlocksHtml = dayQuests.map((q) => {
        const sMin = timeStrToMinutes(q.startTime);
        const eMin = Math.max(sMin + 10, timeStrToMinutes(q.endTime));
        const { top, height } = clampBlock(sMin, eMin);
        const dragAttrs = q.editable && q.entryId
          ? `draggable="true" data-drag-session-id="${escapeHtml(q.entryId)}" data-edit-session-id="${escapeHtml(q.entryId)}"`
          : '';
        return `
          <div class="cal-block quest-block" ${dragAttrs} style="top:${top}px;height:${height}px;background-color:${q.color};" title="${escapeHtml(q.title)} (${q.startTime}–${q.endTime}) · Ziehen zum Verschieben, Klick zum Bearbeiten">
            <span class="cal-block-time">${q.startTime}–${q.endTime}</span>
            <span class="cal-block-title">${escapeHtml(q.title)}</span>
          </div>`;
      }).join('');

      const gcalBlocksHtml = timedEvents.map((ev) => {
        const sMin = timeStrToMinutes(ev.startTime);
        const eMin = Math.max(sMin + 15, timeStrToMinutes(ev.endTime));
        const { top, height } = clampBlock(sMin, eMin);
        const c = escapeHtml(ev.calendarColor || '#38bdf8');
        return `
          <div class="cal-block gcal-block" data-edit-event-id="${escapeHtml(ev.id)}" style="top:${top}px;height:${height}px;border-color:${c};" title="${escapeHtml(ev.calendarName || 'Google Kalender')}: ${escapeHtml(ev.summary)}">
            <span class="cal-block-time">${ev.startTime}–${ev.endTime}</span>
            <span class="cal-block-title">${escapeHtml(ev.summary)}</span>
          </div>`;
      }).join('');

      const nowObj = new Date();
      const nowMin = nowObj.getHours() * 60 + nowObj.getMinutes();
      const nowLineHtml = (d.iso === today && nowMin >= START_HOUR * 60 && nowMin <= END_HOUR * 60)
        ? `<div class="cal-now-line" style="top:${((nowMin - START_HOUR * 60) / 60) * PX_PER_HOUR}px;"></div>`
        : '';

      const colCls = ['cal-day-col', d.iso === today ? 'is-today' : ''].filter(Boolean).join(' ');
      return `
        <div class="${colCls}">
          <div class="cal-col-header ${d.iso === today ? 'today' : ''}">
            <strong>${d.shortName} ${d.label}</strong>
          </div>
          <div class="cal-allday-row">${allDayHtml}</div>
          <div class="cal-day-track" data-cal-drop-date="${d.iso}">
            ${sleepBlocksHtml}
            ${workoutBlocksHtml}
            ${alertBlocksHtml}
            ${plannedTaskBlocksHtml}
            ${questBlocksHtml}
            ${gcalBlocksHtml}
            ${nowLineHtml}
          </div>
        </div>`;
    }).join('');

    gridEl.innerHTML = timeColHtml + dayColsHtml;

    if (wrapperEl) {
      if (calNeedsScrollToToday) {
        calNeedsScrollToToday = false;
        requestAnimationFrame(() => {
          const todayCol = gridEl.querySelector('.cal-day-col.is-today');
          if (todayCol && wrapperEl.scrollWidth > wrapperEl.clientWidth) {
            wrapperEl.scrollLeft = Math.max(0, todayCol.offsetLeft - 46);
          }
        });
      } else {
        wrapperEl.scrollLeft = prevScrollLeft;
      }
    }
  }

  function renderReflect() {
    const weekKey = getIsoWeekKey();
    const prevWeekDays = getWeekDays(-1);
    const prevWeekKey = getIsoWeekKey(prevWeekDays[0].dateObj);
    document.getElementById('reflect-week-badge').textContent = weekKey;
    const fmtMin = (m) => `${Math.floor(m / 60)}h ${String(Math.round(m % 60)).padStart(2, '0')}m`;

    // --- 1. Weekly Productivity KPIs + Delta vs Last Week ---
    const days = getWeekDays(0);
    const dayHours = days.map((d) => ({ ...d, hrs: getDayLoggedSeconds(d.iso) / 3600 }));
    const totalWeekHrs = dayHours.reduce((a, b) => a + b.hrs, 0);
    const prevWeekHrs = prevWeekDays.reduce((a, d) => a + getDayLoggedSeconds(d.iso) / 3600, 0);
    const deltaHrs = totalWeekHrs - prevWeekHrs;

    const weekDoneCount = state.tasks.filter((t) => {
      if (t.status === 'done' && t.completedAt && isSameIsoWeek(t.completedAt, weekKey)) return true;
      return false;
    }).length + state.tasks.reduce((acc, t) => {
      if (Array.isArray(t.completedDates)) {
        return acc + t.completedDates.filter((dt) => isSameIsoWeek(dt, weekKey)).length;
      }
      return acc;
    }, 0);

    const weekGoals = state.goals.filter((g) => !g.period || g.period === 'week');
    const goalTargetSum = weekGoals.reduce((a, g) => a + (Number(g.weeklyTargetHours) || 0), 0);
    const goalAchievedSum = weekGoals.reduce((a, g) => a + Math.min(Number(g.weeklyTargetHours) || 0, getGoalWeekSeconds(g.id, weekKey) / 3600), 0);
    const overallGoalPct = goalTargetSum > 0 ? Math.round((goalAchievedSum / goalTargetSum) * 100) : 0;

    // Streak: consecutive days up to today (or yesterday) with logged time or completed task
    let streakDays = 0;
    for (let i = 0; i < 60; i++) {
      const dt = new Date();
      dt.setDate(dt.getDate() - i);
      const off = dt.getTimezoneOffset() * 60000;
      const iso = new Date(dt.getTime() - off).toISOString().slice(0, 10);
      const hasActivity = getDayLoggedSeconds(iso) > 0 || state.tasks.some((t) =>
        (t.completedAt && isoToLocalDate(t.completedAt) === iso) ||
        (Array.isArray(t.completedDates) && t.completedDates.includes(iso))
      );
      if (hasActivity) streakDays += 1;
      else if (i > 0) break;
    }

    // Peak focus hour across last 21 days
    const hourBuckets = new Array(24).fill(0);
    const threeWeeksAgo = Date.now() - 21 * 86400000;
    for (const e of state.timeEntries) {
      const st = new Date(e.startedAt);
      if (st.getTime() < threeWeeksAgo) continue;
      hourBuckets[st.getHours()] += (e.durationSeconds || 0);
    }
    let peakHour = -1;
    let peakSec = 0;
    for (let h = 0; h < 24; h++) {
      if (hourBuckets[h] > peakSec) {
        peakSec = hourBuckets[h];
        peakHour = h;
      }
    }
    const bestDay = dayHours.reduce((best, cur) => (cur.hrs > best.hrs ? cur : best), { shortName: '—', hrs: 0 });

    const totalBadge = document.getElementById('reflect-total-week-badge');
    if (totalBadge) totalBadge.textContent = `${totalWeekHrs.toFixed(1)} h`;
    const peakBadge = document.getElementById('reflect-peak-badge');
    if (peakBadge) {
      peakBadge.textContent = peakHour >= 0
        ? `Peak: ${String(peakHour).padStart(2, '0')}–${String((peakHour + 2) % 24).padStart(2, '0')} Uhr`
        : 'Mo–So';
    }

    const kpiGrid = document.getElementById('reflect-kpi-grid');
    if (kpiGrid) {
      const deltaBadge = prevWeekHrs > 0
        ? `<span class="kpi-delta ${deltaHrs >= 0 ? 'up' : 'down'}">${deltaHrs >= 0 ? '▲' : '▼'} ${Math.abs(deltaHrs).toFixed(1)}h</span>`
        : '';
      kpiGrid.innerHTML = `
        <div class="track-box">
          <div class="track-box-label">⏱ Fokus (${weekKey})</div>
          <div class="track-box-value">${totalWeekHrs.toFixed(1)} h${deltaBadge}</div>
          <div class="track-box-sub">${prevWeekHrs > 0 ? `Vorwoche (${prevWeekKey}): ${prevWeekHrs.toFixed(1)} h` : 'Erste aktive Woche'}</div>
        </div>
        <div class="track-box">
          <div class="track-box-label">🎯 Ziel-Erfüllung</div>
          <div class="track-box-value">${overallGoalPct}%</div>
          <div class="track-box-sub">${goalAchievedSum.toFixed(1)} / ${goalTargetSum.toFixed(1)} h Wochenziele</div>
        </div>
        <div class="track-box">
          <div class="track-box-label">✓ Erledigte Quests</div>
          <div class="track-box-value">${weekDoneCount}</div>
          <div class="track-box-sub">${bestDay.hrs > 0 ? `Stärkster Tag: ${bestDay.shortName} (${bestDay.hrs.toFixed(1)}h)` : 'Noch keine Einträge'}</div>
        </div>
        <div class="track-box">
          <div class="track-box-label">🔥 Fokus-Serie</div>
          <div class="track-box-value">${streakDays} ${streakDays === 1 ? 'Tag' : 'Tage'}</div>
          <div class="track-box-sub">${peakHour >= 0 ? `Beste Fokus-Zeit: ab ${String(peakHour).padStart(2, '0')}:00` : 'Starte eine Session'}</div>
        </div>`;
    }

    // --- 2. Stacked Goals-per-Day Chart (Woche / Monat) + Matching Goal Distribution ---
    const getDayGoalSecondsMap = (isoDate) => {
      const map = new Map(); // goalId or '__other__' -> seconds
      const addSec = (key, sec) => {
        if (!sec || sec <= 0) return;
        map.set(key, (map.get(key) || 0) + sec);
      };
      for (const e of state.timeEntries) {
        if (isoToLocalDate(e.startedAt) !== isoDate) continue;
        const task = e.taskId ? state.tasks.find((t) => t.id === e.taskId) : null;
        const gid = e.goalId || (task && task.goalId) || '__other__';
        addSec(gid, e.durationSeconds || 0);
      }
      const fitnessGoal = findFitnessGoal();
      const { standaloneWorkouts } = getReconciledHealthWorkouts();
      for (const w of standaloneWorkouts) {
        if (w.date === isoDate) {
          addSec(fitnessGoal ? fitnessGoal.id : '__other__', (Number(w.durationMinutes) || 0) * 60);
        }
      }
      return map;
    };

    const getMonthDaysList = (monthOffset = 0) => {
      const now = new Date();
      const target = new Date(now.getFullYear(), now.getMonth() + monthOffset, 1);
      const year = target.getFullYear();
      const month = target.getMonth();
      const numDays = new Date(year, month + 1, 0).getDate();
      const names = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
      const pad = (n) => String(n).padStart(2, '0');
      const list = [];
      for (let day = 1; day <= numDays; day++) {
        const d = new Date(year, month, day);
        const iso = `${year}-${pad(month + 1)}-${pad(day)}`;
        list.push({
          iso,
          shortName: String(day),
          weekdayName: names[d.getDay()],
          label: `${pad(day)}.${pad(month + 1)}.`,
          dateObj: d
        });
      }
      const monthNames = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
      return { days: list, periodLabel: `${monthNames[month]} ${year}` };
    };

    let chartDays = [];
    let chartPeriodLabel = '';
    if (reflectChartRange === 'month') {
      const m = getMonthDaysList(reflectChartOffset);
      chartDays = m.days;
      chartPeriodLabel = m.periodLabel;
    } else {
      chartDays = getWeekDays(reflectChartOffset);
      chartPeriodLabel = getIsoWeekKey(chartDays[0].dateObj);
    }

    document.querySelectorAll('[data-reflect-range]').forEach((b) => {
      b.classList.toggle('active', b.dataset.reflectRange === reflectChartRange);
    });
    const periodLblEl = document.getElementById('reflect-chart-period-label');
    if (periodLblEl) periodLblEl.textContent = chartPeriodLabel;

    const goalMetaMap = new Map();
    for (const g of state.goals) {
      goalMetaMap.set(g.id, { title: g.title, color: getGoalColor(g) });
    }
    goalMetaMap.set('__other__', { title: 'Ohne Ziel', color: '#64748b' });

    const periodGoalTotals = new Map();
    const chartData = chartDays.map((d) => {
      const gMap = getDayGoalSecondsMap(d.iso);
      let totalSec = 0;
      const segs = [];
      for (const [gid, sec] of gMap.entries()) {
        totalSec += sec;
        periodGoalTotals.set(gid, (periodGoalTotals.get(gid) || 0) + sec);
        const meta = goalMetaMap.get(gid) || { title: 'Ohne Ziel', color: '#64748b' };
        segs.push({ gid, title: meta.title, color: meta.color, hrs: sec / 3600 });
      }
      segs.sort((a, b) => b.hrs - a.hrs);
      return { ...d, hrs: totalSec / 3600, segs };
    });

    const todayStr = todayIso();
    // Build one series per Goal (plus 'Ohne Ziel' only if it has logged time in this period)
    const seriesList = state.goals.map((g) => ({
      id: g.id,
      title: g.title,
      color: getGoalColor(g),
      totalHrs: (periodGoalTotals.get(g.id) || 0) / 3600,
      values: chartDays.map((d, idx) => {
        const seg = chartData[idx].segs.find((s) => s.gid === g.id);
        return seg ? seg.hrs : 0;
      })
    }));
    const otherTotalHrs = (periodGoalTotals.get('__other__') || 0) / 3600;
    if (otherTotalHrs > 0.05) {
      seriesList.push({
        id: '__other__',
        title: 'Ohne Ziel',
        color: '#64748b',
        totalHrs: otherTotalHrs,
        values: chartDays.map((d, idx) => {
          const seg = chartData[idx].segs.find((s) => s.gid === '__other__');
          return seg ? seg.hrs : 0;
        })
      });
    }

    const visibleSeries = seriesList.filter((s) => !hiddenReflectGoalIds.has(s.id));
    const maxLineVal = Math.max(
      1,
      ...visibleSeries.flatMap((s) => s.values)
    );
    // Clean Y-axis ceiling (1h, 2h, 3h, 4h, 6h, 8h, 10h, ...)
    const yMax = maxLineVal <= 1 ? 1
      : maxLineVal <= 2 ? 2
      : maxLineVal <= 4 ? Math.ceil(maxLineVal)
      : Math.ceil(maxLineVal / 2) * 2;
    const yTicks = yMax <= 2 ? [0, yMax / 2, yMax] : [0, yMax / 4, yMax / 2, (3 * yMax) / 4, yMax];

    const chartEl = document.getElementById('reflect-week-chart');
    if (chartEl) {
      const isMonth = reflectChartRange === 'month';
      const W = isMonth ? Math.max(600, chartDays.length * 22 + 56) : 560;
      const H = 195;
      const padL = 36;
      const padR = 16;
      const padT = 14;
      const padB = 30;
      const plotW = W - padL - padR;
      const plotH = H - padT - padB;
      const n = chartDays.length;
      const xOf = (i) => padL + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
      const yOf = (val) => padT + plotH - (Math.min(yMax, Math.max(0, val)) / yMax) * plotH;

      // Horizontal gridlines & Y labels
      const gridSvg = yTicks.map((tv) => {
        const y = yOf(tv).toFixed(1);
        const lbl = Number.isInteger(tv) ? `${tv}h` : `${tv.toFixed(1)}h`;
        return `
          <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#2c2e31" stroke-dasharray="${tv === 0 ? '' : '3,3'}" stroke-width="1" />
          <text x="${padL - 6}" y="${(Number(y) + 3.5).toFixed(1)}" text-anchor="end" fill="#9aa0a6" font-size="10">${lbl}</text>`;
      }).join('');

      // Selected day or today subtle vertical guide
      const activeDayIdx = reflectSelectedDayIso
        ? chartDays.findIndex((d) => d.iso === reflectSelectedDayIso)
        : chartDays.findIndex((d) => d.iso === todayStr);
      const guideSvg = activeDayIdx >= 0
        ? `<line x1="${xOf(activeDayIdx).toFixed(1)}" y1="${padT}" x2="${xOf(activeDayIdx).toFixed(1)}" y2="${padT + plotH}" stroke="rgba(138,180,248,0.35)" stroke-width="1.5" />`
        : '';

      // Colored curves + points for each visible goal
      const curvesSvg = visibleSeries.map((s) => {
        const pts = s.values.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(' ');
        const dots = s.values.map((v, i) => {
          if (isMonth && v <= 0) return '';
          const r = v > 0 ? (isMonth ? 3 : 4) : 2;
          const opacity = v > 0 ? 1 : 0.35;
          return `<circle cx="${xOf(i).toFixed(1)}" cy="${yOf(v).toFixed(1)}" r="${r}" fill="${s.color}" opacity="${opacity}" stroke="#1e1f20" stroke-width="1" />`;
        }).join('');
        return `
          <polyline fill="none" stroke="${s.color}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" points="${pts}" />
          ${dots}`;
      }).join('');

      // X-axis labels & clickable day columns
      const hitW = Math.max(14, plotW / Math.max(1, n));
      const xSvg = chartDays.map((d, i) => {
        const x = xOf(i);
        const isToday = d.iso === todayStr;
        const isSel = d.iso === reflectSelectedDayIso;
        const showLabel = !isMonth || i === 0 || i === n - 1 || (i + 1) % 2 === 1 || isToday;
        const fill = (isSel || isToday) ? '#8ab4f8' : '#9aa0a6';
        const fw = (isSel || isToday) ? '700' : '400';
        const tipParts = chartData[i].segs.map((s) => `${s.title}: ${s.hrs.toFixed(1)}h`).join(' · ');
        const tip = `${d.weekdayName || d.shortName} ${d.label} (${chartData[i].hrs.toFixed(1)}h)${tipParts ? ' — ' + tipParts : ''}`;
        return `
          ${showLabel ? `<text x="${x.toFixed(1)}" y="${H - 10}" text-anchor="middle" fill="${fill}" font-weight="${fw}" font-size="${isMonth ? 9.5 : 11}">${d.shortName}</text>` : ''}
          <rect x="${(x - hitW / 2).toFixed(1)}" y="${padT}" width="${hitW.toFixed(1)}" height="${plotH + 22}" fill="transparent" style="cursor:pointer;" data-reflect-day="${d.iso}"><title>${escapeHtml(tip)}</title></rect>`;
      }).join('');

      chartEl.className = '';
      chartEl.innerHTML = `
        <svg class="goal-line-svg ${isMonth ? 'month-mode' : ''}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
          ${gridSvg}
          ${guideSvg}
          ${curvesSvg}
          ${xSvg}
        </svg>`;
    }

    const detailEl = document.getElementById('reflect-day-detail');
    if (detailEl) {
      const sel = reflectSelectedDayIso ? chartData.find((d) => d.iso === reflectSelectedDayIso) : null;
      if (sel) {
        detailEl.classList.remove('hidden');
        const items = seriesList.map((s) => {
          const dayIdx = chartDays.findIndex((d) => d.iso === sel.iso);
          const hrs = dayIdx >= 0 ? s.values[dayIdx] : 0;
          return `<span class="goal-dist-item"><span class="area-dot" style="background:${s.color};"></span><strong>${escapeHtml(s.title)}</strong> ${hrs.toFixed(1)}h</span>`;
        }).join('');
        detailEl.innerHTML = `<strong>${sel.weekdayName || sel.shortName} ${sel.label} (${sel.hrs.toFixed(1)} h):</strong> ${items}`;
      } else {
        detailEl.classList.add('hidden');
        detailEl.innerHTML = '';
      }
    }

    const breakdownEl = document.getElementById('reflect-goal-breakdown');
    if (breakdownEl) {
      const sumHrs = seriesList.reduce((a, b) => a + b.totalHrs, 0);
      const legend = seriesList.map((s) => {
        const pct = sumHrs > 0 ? Math.round((s.totalHrs / sumHrs) * 100) : 0;
        const isHidden = hiddenReflectGoalIds.has(s.id);
        return `<button type="button" class="goal-dist-item toggleable ${isHidden ? 'is-hidden' : ''}" data-toggle-goal-line="${escapeHtml(s.id)}" title="Kurve ein-/ausblenden"><span class="area-dot" style="background:${s.color};"></span><strong>${escapeHtml(s.title)}</strong> ${s.totalHrs.toFixed(1)}h${sumHrs > 0 ? ` (${pct}%)` : ''}</button>`;
      }).join('');
      const segs = sumHrs > 0
        ? seriesList.filter((s) => s.totalHrs > 0.02).map((s) => {
            const pct = Math.max(2, Math.round((s.totalHrs / sumHrs) * 100));
            return `<div class="goal-dist-seg" style="width:${pct}%;background:${s.color};" title="${escapeHtml(s.title)}: ${s.totalHrs.toFixed(1)}h (${pct}%)"></div>`;
          }).join('')
        : '';
      breakdownEl.innerHTML = `
        <div class="section-kicker">Ziele in ${chartPeriodLabel} · ${sumHrs.toFixed(1)} h (Antippen zum Ein-/Ausblenden)</div>
        ${segs ? `<div class="goal-dist-bar">${segs}</div>` : ''}
        <div class="goal-dist-legend">${legend}</div>`;
    }

    // --- 3. Samsung Health Deep Dive ---
    const sleeps = healthData.sleep || [];
    const workouts = healthData.workouts || [];
    const stepsEntries = Object.entries(healthData.stepsByDate || {}).sort((a, b) => b[0].localeCompare(a[0]));
    const kcalEntries = Object.entries(healthData.caloriesByDate || {}).sort((a, b) => b[0].localeCompare(a[0]));
    const distEntries = Object.entries(healthData.distanceKmByDate || {}).sort((a, b) => b[0].localeCompare(a[0]));
    const hrEntries = Object.entries(healthData.heartRateByDate || {}).sort((a, b) => b[0].localeCompare(a[0]));
    const spo2Entries = Object.entries(healthData.spo2ByDate || {}).sort((a, b) => b[0].localeCompare(a[0]));

    const lastSleep = sleeps[0];
    const avgSleepMin = sleeps.length
      ? Math.round(sleeps.slice(0, 7).reduce((a, s) => a + s.durationMinutes, 0) / Math.min(7, sleeps.length))
      : 0;
    const avgSteps = stepsEntries.length
      ? Math.round(stepsEntries.slice(0, 7).reduce((a, b) => a + b[1], 0) / Math.min(7, stepsEntries.length))
      : 0;
    const avgKcal = kcalEntries.length
      ? Math.round(kcalEntries.slice(0, 7).reduce((a, b) => a + b[1], 0) / Math.min(7, kcalEntries.length))
      : 0;
    const weekDistKm = distEntries.slice(0, 7).reduce((a, b) => a + b[1], 0);
    const avgDistKm = distEntries.length ? weekDistKm / Math.min(7, distEntries.length) : 0;
    const avgRestHr = hrEntries.length
      ? Math.round(hrEntries.slice(0, 7).reduce((a, b) => a + (b[1].min || 0), 0) / Math.min(7, hrEntries.length))
      : 0;
    const avgMeanHr = hrEntries.length
      ? Math.round(hrEntries.slice(0, 7).reduce((a, b) => a + (b[1].avg || 0), 0) / Math.min(7, hrEntries.length))
      : 0;
    const maxWeekHr = hrEntries.length
      ? Math.max(...hrEntries.slice(0, 7).map((b) => b[1].max || 0))
      : 0;
    const lastSpo2 = spo2Entries[0];

    const weekWorkouts = workouts.filter((w) => isSameIsoWeek(w.date, weekKey));
    const weekWorkMin = weekWorkouts.reduce((a, b) => a + b.durationMinutes, 0);

    const statusEl = document.getElementById('reflect-health-status');
    if (statusEl) {
      statusEl.textContent = (stepsEntries.length || workouts.length || sleeps.length || hrEntries.length)
        ? `${stepsEntries.length} Tage · ${hrEntries.length} Puls-Tage · ${workouts.length} Workouts`
        : 'Warte auf Health Connect.zip';
    }

    const healthGrid = document.getElementById('reflect-health-grid');
    if (healthGrid) {
      healthGrid.innerHTML = `
        <div class="track-box">
          <div class="track-box-label">🌙 Schlaf (Letzter / Ø)</div>
          <div class="track-box-value">${lastSleep ? fmtMin(lastSleep.durationMinutes) : '—'}</div>
          <div class="track-box-sub">${lastSleep ? `${lastSleep.startTime}–${lastSleep.endTime}${avgSleepMin ? ` · Ø ${fmtMin(avgSleepMin)}` : ''}` : 'Noch keine Schlafdaten'}</div>
        </div>
        <div class="track-box">
          <div class="track-box-label">❤️ Ruhepuls / Ø Puls (7T)</div>
          <div class="track-box-value">${avgRestHr ? `${avgRestHr} / ${avgMeanHr} bpm` : '—'}</div>
          <div class="track-box-sub">${maxWeekHr ? `Max 7T: ${maxWeekHr} bpm${lastSpo2 ? ` · SpO2 ${lastSpo2[1]}%` : ''}` : 'Noch keine Pulsdaten'}</div>
        </div>
        <div class="track-box">
          <div class="track-box-label">👟 Schritte &amp; Distanz (7T)</div>
          <div class="track-box-value">${avgSteps ? avgSteps.toLocaleString('de-DE') : '—'}</div>
          <div class="track-box-sub">${avgDistKm ? `Ø ${avgDistKm.toFixed(1)} km/Tag (${weekDistKm.toFixed(1)} km / 7T)` : 'Noch keine Schritte'}</div>
        </div>
        <div class="track-box">
          <div class="track-box-label">🔥 Kalorien &amp; Training</div>
          <div class="track-box-value">${avgKcal ? `${avgKcal} kcal/T` : '—'}</div>
          <div class="track-box-sub">${weekWorkouts.length}x Training (${fmtMin(weekWorkMin)}) in ${weekKey}</div>
        </div>`;
    }

    // Sleep Stages bar for latest sleep with stages
    const stagesEl = document.getElementById('reflect-sleep-stages');
    if (stagesEl) {
      const sleepWithStages = sleeps.find((s) => s.stages && (s.stages.deep + s.stages.rem + s.stages.light) > 0);
      if (sleepWithStages) {
        const st = sleepWithStages.stages;
        const tot = Math.max(1, st.deep + st.rem + st.light + st.awake);
        const deepPct = Math.round((st.deep / tot) * 100);
        const remPct = Math.round((st.rem / tot) * 100);
        const lightPct = Math.round((st.light / tot) * 100);
        const awakePct = Math.max(0, 100 - deepPct - remPct - lightPct);
        const recoveryPct = deepPct + remPct;
        stagesEl.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span class="section-kicker">Schlafphasen (${sleepWithStages.date})</span>
            <span class="week-badge">${recoveryPct}% Tief + REM</span>
          </div>
          <div class="sleep-stage-bar">
            ${deepPct ? `<div class="stage-deep" style="width:${deepPct}%"></div>` : ''}
            ${remPct ? `<div class="stage-rem" style="width:${remPct}%"></div>` : ''}
            ${lightPct ? `<div class="stage-light" style="width:${lightPct}%"></div>` : ''}
            ${awakePct ? `<div class="stage-awake" style="width:${awakePct}%"></div>` : ''}
          </div>
          <div class="sleep-stage-legend">
            <span><span class="area-dot" style="background:#3b82f6;"></span>Tief: ${fmtMin(st.deep)} (${deepPct}%)</span>
            <span><span class="area-dot" style="background:#22d3ee;"></span>REM: ${fmtMin(st.rem)} (${remPct}%)</span>
            <span><span class="area-dot" style="background:#64748b;"></span>Leicht: ${fmtMin(st.light)} (${lightPct}%)</span>
            <span><span class="area-dot" style="background:#f28b82;"></span>Wach: ${fmtMin(st.awake)} (${awakePct}%)</span>
          </div>`;
      } else {
        stagesEl.innerHTML = '';
      }
    }

    // Stress / High-BPM & Extreme Values overview (last 14 days)
    const hrAlertsEl = document.getElementById('reflect-hr-alerts');
    const recentAlerts = (healthData.hrAlerts || []).filter((a) => a.startMs >= Date.now() - 14 * 86400000);
    if (hrAlertsEl) {
      if (recentAlerts.length > 0) {
        const pills = recentAlerts.slice(0, 8).map((a) => {
          const icon = a.kind === 'low_spo2' ? '🩸' : (a.kind === 'low_hr' ? '💙' : '⚡');
          const dtLbl = a.date.slice(8, 10) + '.' + a.date.slice(5, 7) + '.';
          return `<span class="hr-alert-pill ${a.severity === 'high' ? 'high' : ''}">${icon} ${dtLbl} ${a.startTime} · ${escapeHtml(a.title)}</span>`;
        }).join('');
        hrAlertsEl.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span class="section-kicker">⚡ Stress- &amp; Puls-Extremwerte (14 Tage, außerhalb Training)</span>
            <span class="week-badge">Basis ~${healthData.baselineAvgBpm || 72} bpm</span>
          </div>
          <div class="hr-alerts-list">${pills}</div>`;
      } else {
        hrAlertsEl.innerHTML = '';
      }
    }

    // 7-day Steps & Distance mini chart
    const stepsChartEl = document.getElementById('reflect-steps-chart');
    if (stepsChartEl) {
      const last7Steps = stepsEntries.slice(0, 7).reverse();
      if (last7Steps.length > 0) {
        const maxS = Math.max(4000, ...last7Steps.map((x) => x[1]));
        const bars = last7Steps.map(([iso, cnt]) => {
          const pct = Math.min(100, Math.round((cnt / maxS) * 100));
          const dist = healthData.distanceKmByDate && healthData.distanceKmByDate[iso];
          const lbl = iso.slice(8, 10) + '.' + iso.slice(5, 7) + '.';
          return `
            <div class="bar-col">
              <span class="bar-val" style="color:var(--success);">${(cnt / 1000).toFixed(1)}k</span>
              <div class="bar-fill-wrap"><div class="bar-fill" style="height:${pct}%"></div></div>
              <span class="bar-day">${lbl}</span>
              ${dist ? `<span class="bar-sub">${dist.toFixed(1)}km</span>` : ''}
            </div>`;
        }).join('');
        stepsChartEl.innerHTML = `
          <div class="section-kicker" style="margin-bottom:4px;">Bewegung (Letzte ${last7Steps.length} Tage · Schritte &amp; km)</div>
          <div class="health-mini-chart">${bars}</div>`;
      } else {
        stepsChartEl.innerHTML = '';
      }
    }

    // --- 4. Smart Insights ---
    const insightsEl = document.getElementById('reflect-insights');
    if (insightsEl) {
      const insights = [];
      if (prevWeekHrs > 0) {
        if (deltaHrs >= 0.5) {
          insights.push({ cls: 'good', text: `Starke Woche: Du hast bereits ${deltaHrs.toFixed(1)} h mehr Fokuszeit als in ${prevWeekKey}.` });
        } else if (deltaHrs <= -0.5) {
          insights.push({ cls: 'warn', text: `Du liegst aktuell ${Math.abs(deltaHrs).toFixed(1)} h hinter Vorwoche (${prevWeekHrs.toFixed(1)} h).` });
        }
      }
      const openGoals = weekGoals
        .map((g) => ({ title: g.title, rem: Math.max(0, (Number(g.weeklyTargetHours) || 0) - getGoalWeekSeconds(g.id, weekKey) / 3600) }))
        .filter((x) => x.rem > 0.2)
        .sort((a, b) => b.rem - a.rem);
      if (openGoals.length > 0) {
        insights.push({ cls: '', text: `Größtes offenes Wochenziel: „${openGoals[0].title}“ (${openGoals[0].rem.toFixed(1)} h übrig).` });
      } else if (weekGoals.length > 0) {
        insights.push({ cls: 'good', text: 'Alle Wochenziele sind zu 100% erreicht!' });
      }
      const sleepWithStages = sleeps.find((s) => s.stages && (s.stages.deep + s.stages.rem) > 0);
      if (sleepWithStages) {
        const st = sleepWithStages.stages;
        const recPct = Math.round(((st.deep + st.rem) / Math.max(1, st.deep + st.rem + st.light + st.awake)) * 100);
        insights.push({
          cls: recPct >= 35 ? 'good' : 'warn',
          text: `Letzter Schlaf (${fmtMin(sleepWithStages.durationMinutes)}): ${recPct}% Tief- & REM-Anteil${avgRestHr ? ` · Ø Ruhepuls ${avgRestHr} bpm` : ''}.`
        });
      }
      if (recentAlerts.length > 0) {
        const last7Alerts = recentAlerts.filter((a) => a.startMs >= Date.now() - 7 * 86400000);
        if (last7Alerts.length > 0) {
          const topPeak = Math.max(...last7Alerts.map((a) => a.peakBpm || 0));
          insights.push({
            cls: 'warn',
            text: `Stress-/Puls-Monitor: ${last7Alerts.length} Puls-Spitze${last7Alerts.length === 1 ? '' : 'n'} außerhalb des Trainings in 7 Tagen${topPeak ? ` (Peak ${topPeak} bpm)` : ''} – im Kalender markiert.`
          });
        }
      }
      if (avgSteps > 0) {
        insights.push({
          cls: avgSteps >= 7500 ? 'good' : 'warn',
          text: avgSteps >= 7500
            ? `Sehr aktiv: Ø ${avgSteps.toLocaleString('de-DE')} Schritte & ${avgDistKm.toFixed(1)} km pro Tag.`
            : `Ø ${avgSteps.toLocaleString('de-DE')} Schritte/Tag (${avgDistKm.toFixed(1)} km) – Zielbereich für Energie liegt ab ca. 7.500 Schritten.`
        });
      }
      insightsEl.innerHTML = insights.slice(0, 4).map((ins) =>
        `<div class="insight-item ${ins.cls}">${escapeHtml(ins.text)}</div>`
      ).join('');
    }

    // --- 5. Weekly reflection goals recap & past reflections ---
    document.getElementById('reflect-goals-recap').innerHTML = state.goals.map((g) => {
      const hrs = getGoalPeriodSeconds(g) / 3600;
      const pct = Math.min(100, Math.round((hrs / (g.weeklyTargetHours || 1)) * 100));
      return `
        <div class="goal-row" style="margin-bottom:8px;">
          <div class="goal-row-top">
            <span>${escapeHtml(g.title)} <span class="recur-badge">${getGoalPeriodLabel(g.period)}</span></span>
            <span class="goal-hours">${hrs.toFixed(1)} / ${g.weeklyTargetHours} h (${pct}%)</span>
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
      if (calWeekOffset === 0) calNeedsScrollToToday = true;
      renderCalendar();
      loadCalendarEventsForWeek();
    }
  }

  function openEventModal(ev = null) {
    const modal = document.getElementById('event-modal');
    const delBtn = document.getElementById('delete-event-btn');
    document.getElementById('event-modal-title').textContent = ev ? 'Termin bearbeiten' : 'Neuer Google-Kalender-Termin';
    document.getElementById('event-id-input').value = ev ? ev.id : '';
    const calIdInput = document.getElementById('event-cal-id-input');
    if (calIdInput) calIdInput.value = (ev && ev.calendarId) || 'primary';
    document.getElementById('event-summary-input').value = ev ? ev.summary : '';
    document.getElementById('event-date-input').value = (ev && ev.date) || todayIso();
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
    // Focus Music global toggle & mini-player controls
    const musicToggleBtn = document.getElementById('music-toggle-btn');
    if (musicToggleBtn) {
      musicToggleBtn.addEventListener('click', () => {
        musicAutoEnabled = !musicAutoEnabled;
        localStorage.setItem(MUSIC_AUTO_KEY, musicAutoEnabled ? '1' : '0');
        if (musicAutoEnabled) musicDismissedForTimerStart = null;
        syncFocusMusicPlayer();
        showToast(musicAutoEnabled ? 'Fokus-Musik bei Start aktiviert.' : 'Fokus-Musik stummgeschaltet.');
      });
    }
    const musicStopBtn = document.getElementById('focus-music-stop-btn');
    if (musicStopBtn) {
      musicStopBtn.addEventListener('click', () => {
        if (state.activeTimer) musicDismissedForTimerStart = state.activeTimer.startedAt;
        syncFocusMusicPlayer();
      });
    }
    const musicSizeBtn = document.getElementById('focus-music-size-btn');
    if (musicSizeBtn) {
      musicSizeBtn.addEventListener('click', () => {
        const wrap = document.getElementById('focus-music-frame-wrap');
        if (!wrap) return;
        const expanded = wrap.classList.toggle('expanded');
        musicSizeBtn.textContent = expanded ? '▴' : '▾';
      });
    }
    const musicPresetSel = document.getElementById('focus-music-preset');
    if (musicPresetSel) {
      musicPresetSel.addEventListener('change', () => {
        const val = musicPresetSel.value;
        if (val === 'custom') {
          const url = prompt('YouTube-Link oder Playlist-URL einfügen:');
          if (!url || !parseYouTubeEmbedUrl(url)) {
            showToast('Kein gültiger YouTube-Link.');
            syncFocusMusicPlayer();
            return;
          }
          musicSessionOverride = { preset: 'custom', url: url.trim(), label: 'Eigener YouTube-Mix' };
        } else if (FOCUS_MUSIC_PRESETS[val]) {
          const p = FOCUS_MUSIC_PRESETS[val];
          musicSessionOverride = { preset: val, url: p.url, label: p.label };
        }
        syncFocusMusicPlayer();
      });
    }

    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Live Focus Bar & Goals Strip inside Planer
    document.getElementById('smart-focus-card').addEventListener('click', (e) => {
      if (e.target.closest('[data-focus-stop]')) { stopTimer(true); return; }
      if (e.target.closest('[data-clear-paused]')) { state.pausedFocus = null; saveState(); renderFocus(); return; }
      const compBtn = e.target.closest('[data-focus-complete]');
      if (compBtn) { completeTaskById(compBtn.dataset.focusComplete); return; }
      const playTask = e.target.closest('[data-home-task-play]');
      if (playTask) { startTimerForTask(playTask.dataset.homeTaskPlay); return; }
      const doneTask = e.target.closest('[data-home-task-done]');
      if (doneTask) { completeTaskById(doneTask.dataset.homeTaskDone); return; }
      const startGoal = e.target.closest('[data-start-goal]');
      if (startGoal) { startTimerForGoal(startGoal.dataset.startGoal); return; }
    });

    document.getElementById('toggle-other-tasks-btn').addEventListener('click', () => {
      otherTasksCollapsed = !otherTasksCollapsed;
      renderFocus();
    });

    document.getElementById('planer-goals-grid').addEventListener('click', (e) => {
      const startGoal = e.target.closest('[data-start-goal]');
      if (startGoal) {
        startTimerForGoal(startGoal.dataset.startGoal);
        return;
      }
      const editGoalBtn = e.target.closest('[data-focus-edit-goal]');
      if (editGoalBtn) {
        const g = getGoal(editGoalBtn.dataset.focusEditGoal);
        if (g) openGoalsModalForEdit(g);
        return;
      }
      const delGoalBtn = e.target.closest('[data-focus-del-goal]');
      if (delGoalBtn) {
        const g = getGoal(delGoalBtn.dataset.focusDelGoal);
        if (!g || !confirm(`Ziel „${g.title}“ wirklich löschen?`)) return;
        if (state.activeTimer && state.activeTimer.goalId === g.id) stopTimer(false);
        if (state.pausedFocus && state.pausedFocus.goalId === g.id) state.pausedFocus = null;
        if (g.googleTaskListId) markDeleted(`gtl-${g.googleTaskListId}`);
        markDeleted(g.id);
        state.goals = state.goals.filter((item) => item.id !== g.id);
        saveState(true, true);
        renderAll();
        showToast('Ziel gelöscht.');
      }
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
        markDeleted(delBtn.dataset.deleteDoneId);
        state.tasks = state.tasks.filter((t) => t.id !== delBtn.dataset.deleteDoneId);
        saveState();
        renderAll();
      }
    });

    // Goals Modal (full create & edit)
    const resetGoalForm = () => {
      document.getElementById('edit-goal-id').value = '';
      document.getElementById('new-goal-title').value = '';
      document.getElementById('new-goal-hours').value = '5';
      document.getElementById('new-goal-period').value = 'week';
      document.getElementById('new-goal-color').value = '#6366f1';
      const mp = document.getElementById('new-goal-music-preset');
      const mu = document.getElementById('new-goal-music-url');
      if (mp) mp.value = 'auto';
      if (mu) mu.value = '';
      document.getElementById('save-goal-submit-btn').textContent = 'Ziel hinzufügen';
      document.getElementById('cancel-edit-goal-btn').classList.add('hidden');
    };
    const openGoalsModal = () => {
      resetGoalForm();
      renderGoalsAndPool();
      document.getElementById('goals-modal').classList.remove('hidden');
    };
    const openGoalsModalForEdit = (g) => {
      openGoalsModal();
      document.getElementById('edit-goal-id').value = g.id;
      document.getElementById('new-goal-title').value = g.title;
      document.getElementById('new-goal-hours').value = String(g.weeklyTargetHours || 5);
      document.getElementById('new-goal-period').value = g.period || 'week';
      document.getElementById('new-goal-color').value = getGoalColor(g);
      const mp = document.getElementById('new-goal-music-preset');
      const mu = document.getElementById('new-goal-music-url');
      if (mp) mp.value = g.musicPreset || 'auto';
      if (mu) mu.value = g.musicUrl || '';
      document.getElementById('save-goal-submit-btn').textContent = 'Änderungen speichern';
      document.getElementById('cancel-edit-goal-btn').classList.remove('hidden');
      setTimeout(() => document.getElementById('new-goal-title').focus(), 40);
    };
    const closeGoalsModal = () => {
      resetGoalForm();
      document.getElementById('goals-modal').classList.add('hidden');
    };

    document.getElementById('open-goals-modal-btn').addEventListener('click', openGoalsModal);
    document.getElementById('close-goals-btn').addEventListener('click', closeGoalsModal);
    document.getElementById('close-goals-backdrop').addEventListener('click', closeGoalsModal);
    document.getElementById('cancel-edit-goal-btn').addEventListener('click', resetGoalForm);

    // Goal start, full edit & delete
    document.getElementById('goals-list-container').addEventListener('click', (e) => {
      const startBtn = e.target.closest('[data-start-goal]');
      if (startBtn) {
        startTimerForGoal(startBtn.dataset.startGoal);
        closeGoalsModal();
        switchTab('goals');
        return;
      }
      const editBtn = e.target.closest('[data-edit-goal-id]');
      if (editBtn) {
        const g = getGoal(editBtn.dataset.editGoalId);
        if (!g) return;
        document.getElementById('edit-goal-id').value = g.id;
        document.getElementById('new-goal-title').value = g.title;
        document.getElementById('new-goal-hours').value = String(g.weeklyTargetHours || 5);
        document.getElementById('new-goal-period').value = g.period || 'week';
        document.getElementById('new-goal-color').value = getGoalColor(g);
        const mp = document.getElementById('new-goal-music-preset');
        const mu = document.getElementById('new-goal-music-url');
        if (mp) mp.value = g.musicPreset || 'auto';
        if (mu) mu.value = g.musicUrl || '';
        document.getElementById('save-goal-submit-btn').textContent = 'Änderungen speichern';
        document.getElementById('cancel-edit-goal-btn').classList.remove('hidden');
        document.getElementById('new-goal-title').focus();
        return;
      }
      const delBtn = e.target.closest('[data-delete-goal-id]');
      if (delBtn) {
        const g = getGoal(delBtn.dataset.deleteGoalId);
        if (!g) return;
        if (!confirm(`Ziel „${g.title}“ wirklich löschen?`)) return;
        if (state.activeTimer && state.activeTimer.goalId === g.id) stopTimer(false);
        if (state.pausedFocus && state.pausedFocus.goalId === g.id) state.pausedFocus = null;
        markDeleted(g.id);
        state.goals = state.goals.filter((item) => item.id !== g.id);
        saveState();
        renderAll();
        showToast('Ziel gelöscht.');
      }
    });

    document.getElementById('add-goal-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const editId = document.getElementById('edit-goal-id').value;
      const title = document.getElementById('new-goal-title').value.trim();
      const hours = parseFloat(document.getElementById('new-goal-hours').value) || 5;
      const period = document.getElementById('new-goal-period').value || 'week';
      const color = document.getElementById('new-goal-color').value || '#6366f1';
      const musicUrl = (document.getElementById('new-goal-music-url')?.value || '').trim();
      let musicPreset = document.getElementById('new-goal-music-preset')?.value || 'auto';
      if (musicUrl && musicPreset === 'auto') musicPreset = 'custom';
      if (!title) return;

      if (editId) {
        const g = getGoal(editId);
        if (g) {
          const renamed = g.title !== title;
          g.title = title;
          g.weeklyTargetHours = hours;
          g.period = period;
          g.color = color;
          g.musicPreset = musicPreset;
          g.musicUrl = musicUrl;
          if (renamed && g.googleTaskListId && window.QuestCloudSync && window.QuestCloudSync.isSignedIn() && window.QuestCloudSync.renameGoogleTaskList) {
            window.QuestCloudSync.renameGoogleTaskList(g.googleTaskListId, title).catch(() => {});
          }
        }
        showToast('Ziel aktualisiert.');
      } else {
        const newGoal = { id: uid('goal'), title, weeklyTargetHours: hours, period, color, musicPreset, musicUrl };
        state.goals.push(newGoal);
        if (window.QuestCloudSync && window.QuestCloudSync.isSignedIn() && window.QuestCloudSync.createGoogleTaskList) {
          window.QuestCloudSync.createGoogleTaskList(title).then((created) => {
            if (created && created.id) {
              newGoal.googleTaskListId = created.id;
              saveState(true);
              renderAll();
            }
          }).catch(() => {});
        }
        showToast('Ziel gespeichert.');
      }
      resetGoalForm();
      saveState();
      renderAll();
    });

    const openTaskModal = (defaultDate = '', existingTask = null) => {
      populateGoalSelect('pool-task-goal');
      document.getElementById('task-modal-title').textContent = existingTask ? 'Quest bearbeiten' : 'Neue Quest planen';
      document.getElementById('edit-task-id').value = existingTask ? existingTask.id : '';
      document.getElementById('pool-task-title').value = existingTask ? existingTask.title : '';
      document.getElementById('pool-task-goal').value = existingTask ? (existingTask.goalId || '') : (state.goals[0] ? state.goals[0].id : '');
      document.getElementById('pool-task-date').value = existingTask ? (existingTask.scheduledDate || '') : defaultDate;
      document.getElementById('pool-task-time').value = existingTask ? (existingTask.scheduledTime || '') : '';
      document.getElementById('pool-task-duration').value = existingTask && existingTask.estimatedMinutes ? String(existingTask.estimatedMinutes) : '';
      document.getElementById('pool-task-recurrence').value = existingTask ? (existingTask.recurrence || 'none') : 'none';
      document.getElementById('task-modal').classList.remove('hidden');
      setTimeout(() => document.getElementById('pool-task-title').focus(), 40);
    };
    const closeTaskModal = () => document.getElementById('task-modal').classList.add('hidden');

    const openNewTaskBtn = document.getElementById('open-new-task-modal-btn');
    if (openNewTaskBtn) openNewTaskBtn.addEventListener('click', () => openTaskModal(todayIso()));
    const addPoolOnlyBtn = document.getElementById('add-pool-only-btn');
    if (addPoolOnlyBtn) addPoolOnlyBtn.addEventListener('click', () => openTaskModal(''));
    document.getElementById('close-task-btn').addEventListener('click', closeTaskModal);
    document.getElementById('close-task-backdrop').addEventListener('click', closeTaskModal);
    document.getElementById('cancel-task-btn').addEventListener('click', closeTaskModal);

    document.getElementById('add-pool-task-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const editId = document.getElementById('edit-task-id').value;
      const title = document.getElementById('pool-task-title').value.trim();
      const goalId = document.getElementById('pool-task-goal').value || null;
      const scheduledDate = document.getElementById('pool-task-date').value || null;
      const scheduledTime = document.getElementById('pool-task-time').value || '';
      const durRaw = parseInt(document.getElementById('pool-task-duration').value, 10);
      const estimatedMinutes = (!Number.isNaN(durRaw) && durRaw > 0) ? durRaw : null;
      const recurrence = document.getElementById('pool-task-recurrence').value || 'none';
      if (!title) return;
      const effectiveDate = scheduledDate || (recurrence !== 'none' ? todayIso() : null);

      if (editId) {
        const existing = state.tasks.find((t) => t.id === editId);
        if (existing) {
          existing.title = title;
          existing.goalId = goalId;
          existing.scheduledDate = effectiveDate;
          existing.scheduledTime = scheduledTime;
          existing.estimatedMinutes = estimatedMinutes;
          existing.recurrence = recurrence;
          if (existing.googleTaskId && window.QuestCloudSync && window.QuestCloudSync.isSignedIn()) {
            window.QuestCloudSync.updateGoogleTask(existing.googleTaskId, {
              title,
              dueDate: effectiveDate,
              listId: existing.googleTaskListId || '@default'
            });
          }
        }
        closeTaskModal();
        saveState();
        renderAll();
        showToast('Quest aktualisiert.');
        return;
      }

      const newTask = {
        id: uid('task'),
        googleTaskId: null,
        title,
        goalId,
        status: 'backlog',
        scheduledDate: effectiveDate,
        scheduledTime,
        estimatedMinutes,
        recurrence,
        completedDates: [],
        order: state.tasks.length * 10,
        createdAt: new Date().toISOString()
      };
      state.tasks.push(newTask);
      closeTaskModal();
      saveState();
      renderAll();

      // Mirror non-recurring tasks to the matching Google Tasks list (goal -> list, or @default)
      if (recurrence === 'none' && window.QuestCloudSync && window.QuestCloudSync.isSignedIn() && window.QuestCloudSync.createGoogleTask) {
        const linkedGoal = goalId ? getGoal(goalId) : null;
        const targetListId = (linkedGoal && linkedGoal.googleTaskListId) ? linkedGoal.googleTaskListId : '@default';
        window.QuestCloudSync.createGoogleTask({ title, dueDate: effectiveDate, listId: targetListId }).then((created) => {
          if (created && created.id) {
            newTask.googleTaskId = created.id;
            newTask.googleTaskListId = created.listId || targetListId;
            saveState(true);
            renderAll();
          }
        }).catch(() => {});
      }

      // Helpful hint if weekdays task is created on Sat/Sun
      if (recurrence === 'weekdays' && effectiveDate) {
        const [y, m, d] = effectiveDate.split('-').map(Number);
        const dow = new Date(y, m - 1, d).getDay();
        if (dow === 0 || dow === 6) {
          showToast('Gespeichert (Mo–Fr) – erscheint ab Montag!');
          return;
        }
      }
      showToast(recurrence !== 'none' ? 'Wiederkehrende Quest gespeichert.' : 'Quest geplant.');
    });

    // Week navigation
    document.getElementById('week-prev-btn').addEventListener('click', () => {
      weekOffset -= 1;
      planerNeedsScrollToToday = false;
      const b = document.getElementById('week-board-container');
      if (b) b.scrollLeft = 0;
      renderGoalsAndPool();
      loadCalendarEventsForWeek(weekOffset);
    });
    document.getElementById('week-next-btn').addEventListener('click', () => {
      weekOffset += 1;
      planerNeedsScrollToToday = false;
      const b = document.getElementById('week-board-container');
      if (b) b.scrollLeft = 0;
      renderGoalsAndPool();
      loadCalendarEventsForWeek(weekOffset);
    });
    document.getElementById('week-today-btn').addEventListener('click', () => {
      weekOffset = 0;
      planerNeedsScrollToToday = true;
      renderGoalsAndPool();
      loadCalendarEventsForWeek(0);
    });

    // Shared click/change/drag delegation for Weekly Board + Pool
    const goalsSection = document.getElementById('view-goals');
    goalsSection.addEventListener('click', (e) => {
      const gcalCard = e.target.closest('[data-edit-event-id]');
      if (gcalCard) {
        const ev = calendarEvents.find((item) => item.id === gcalCard.dataset.editEventId);
        if (ev) {
          if (ev.readOnly) {
            showToast(`Schreibgeschützter Kalender (${ev.calendarName || 'Google'})`);
          } else {
            openEventModal(ev);
          }
        }
        return;
      }
      const actBtn = e.target.closest('[data-activate-id]');
      if (actBtn) {
        activateTask(actBtn.dataset.activateId, true);
        return;
      }
      const delBtn = e.target.closest('[data-delete-id]');
      if (delBtn) {
        const delId = delBtn.dataset.deleteId;
        const target = state.tasks.find((t) => t.id === delId);
        if (state.activeTimer && state.activeTimer.taskId === delId) stopTimer(false);
        if (state.pausedFocus && state.pausedFocus.taskId === delId) state.pausedFocus = null;
        if (target && target.googleTaskId) {
          markDeleted(`gt-${target.googleTaskId}`);
          if (window.QuestCloudSync && window.QuestCloudSync.isSignedIn()) {
            window.QuestCloudSync.deleteGoogleTask(target.googleTaskId, target.googleTaskListId || '@default');
          }
        }
        markDeleted(delId);
        state.tasks = state.tasks.filter((t) => t.id !== delId);
        saveState(true, true);
        renderAll();
        return;
      }
      const editTaskBtn = e.target.closest('[data-edit-task-id]');
      if (editTaskBtn) {
        const t = state.tasks.find((item) => item.id === editTaskBtn.dataset.editTaskId);
        if (t) openTaskModal(t.scheduledDate || '', t);
        return;
      }
      const upBtn = e.target.closest('[data-order-up]');
      if (upBtn) {
        moveTaskOrder(upBtn.dataset.orderUp, upBtn.dataset.orderDay, -1);
        return;
      }
      const downBtn = e.target.closest('[data-order-down]');
      if (downBtn) {
        moveTaskOrder(downBtn.dataset.orderDown, downBtn.dataset.orderDay, 1);
        return;
      }
      const completeDayBtn = e.target.closest('[data-complete-day-task]');
      if (completeDayBtn) {
        completeTaskById(completeDayBtn.dataset.completeDayTask, completeDayBtn.dataset.completeDate);
        return;
      }
      const quickDayBtn = e.target.closest('[data-quick-day]');
      if (quickDayBtn) {
        openTaskModal(quickDayBtn.dataset.quickDay);
      }
    });

    goalsSection.addEventListener('change', (e) => {
      const moveSel = e.target.closest('[data-move-task]');
      if (!moveSel) return;
      const task = state.tasks.find((t) => t.id === moveSel.dataset.moveTask);
      if (!task) return;
      if (moveSel.value === '__custom__') {
        openTaskModal(task.scheduledDate || todayIso(), task);
        setTimeout(() => {
          const dt = document.getElementById('pool-task-date');
          if (dt) {
            dt.focus();
            if (typeof dt.showPicker === 'function') {
              try { dt.showPicker(); } catch {}
            }
          }
        }, 50);
        renderGoalsAndPool();
        return;
      }
      task.scheduledDate = moveSel.value || null;
      if (task.googleTaskId && window.QuestCloudSync && window.QuestCloudSync.isSignedIn()) {
        window.QuestCloudSync.updateGoogleTask(task.googleTaskId, {
          dueDate: task.scheduledDate || '',
          listId: task.googleTaskListId || '@default'
        });
      }
      saveState();
      renderAll();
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
      if (!draggedTaskId) return;
      const targetCard = e.target.closest('[data-drag-task]');
      const col = e.target.closest('[data-drop-date], #unscheduled-pool-card');
      if (!col && !targetCard) return;
      e.preventDefault();
      goalsSection.querySelectorAll('.drop-before').forEach((el) => el.classList.remove('drop-before'));
      if (targetCard && targetCard.dataset.dragTask !== draggedTaskId) {
        targetCard.classList.add('drop-before');
      }
      if (col) col.classList.add('drag-over');
    });

    goalsSection.addEventListener('dragleave', (e) => {
      const targetCard = e.target.closest('[data-drag-task]');
      if (targetCard) targetCard.classList.remove('drop-before');
      const col = e.target.closest('[data-drop-date], #unscheduled-pool-card');
      if (col) col.classList.remove('drag-over');
    });

    goalsSection.addEventListener('drop', (e) => {
      if (!draggedTaskId) return;
      const targetCard = e.target.closest('[data-drag-task]');
      const col = e.target.closest('[data-drop-date], #unscheduled-pool-card');
      if (!col && !targetCard) return;
      e.preventDefault();
      goalsSection.querySelectorAll('.drop-before, .drag-over').forEach((el) => {
        el.classList.remove('drop-before', 'drag-over');
      });

      const dragged = state.tasks.find((t) => t.id === draggedTaskId);
      draggedTaskId = null;
      if (!dragged) return;

      const targetDate = col && col.dataset.dropDate ? col.dataset.dropDate : null;
      const isRecurring = !!(dragged.recurrence && dragged.recurrence !== 'none');
      if (!isRecurring) {
        dragged.scheduledDate = targetDate;
      }

      // Reorder inside the target day column (syncs immediately to Focus tab too!)
      if (targetDate) {
        const dayTasks = sortDayTasks(
          state.tasks.filter((t) => t.id !== dragged.id && taskAppearsOnDate(t, targetDate) && !isTaskDoneOnDate(t, targetDate)),
          targetDate
        );
        const beforeId = targetCard && targetCard.dataset.dragTask !== dragged.id ? targetCard.dataset.dragTask : null;
        const insertIdx = beforeId ? dayTasks.findIndex((t) => t.id === beforeId) : -1;
        if (insertIdx >= 0) {
          dayTasks.splice(insertIdx, 0, dragged);
        } else {
          dayTasks.push(dragged);
        }
        dayTasks.forEach((t, i) => { t.manualOrder = i * 10; });
      }

      saveState();
      renderAll();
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

    // Calendar Timeline zoom, week navigation & Google Event CRUD
    document.getElementById('cal-zoom-in-btn').addEventListener('click', () => {
      if (calZoomIdx < CAL_ZOOM_STEPS.length - 1) {
        calZoomIdx += 1;
        renderCalendar();
      }
    });
    document.getElementById('cal-zoom-out-btn').addEventListener('click', () => {
      if (calZoomIdx > 0) {
        calZoomIdx -= 1;
        renderCalendar();
      }
    });
    document.getElementById('cal-prev-btn').addEventListener('click', () => {
      calWeekOffset -= 1;
      calNeedsScrollToToday = false;
      const w = document.getElementById('cal-wrapper');
      if (w) w.scrollLeft = 0;
      renderCalendar();
      loadCalendarEventsForWeek();
    });
    document.getElementById('cal-next-btn').addEventListener('click', () => {
      calWeekOffset += 1;
      calNeedsScrollToToday = false;
      const w = document.getElementById('cal-wrapper');
      if (w) w.scrollLeft = 0;
      renderCalendar();
      loadCalendarEventsForWeek();
    });
    document.getElementById('cal-today-btn').addEventListener('click', () => {
      calWeekOffset = 0;
      calNeedsScrollToToday = true;
      renderCalendar();
      loadCalendarEventsForWeek();
    });
    document.getElementById('cal-new-event-btn').addEventListener('click', () => {
      if (!window.QuestCloudSync || !window.QuestCloudSync.isSignedIn()) {
        showToast('Bitte zuerst im Zahnrad mit Google anmelden.');
        return;
      }
      openEventModal(null);
    });
    const openSessionModal = (entryId) => {
      const entry = state.timeEntries.find((x) => x.id === entryId);
      if (!entry) return;
      populateGoalSelect('session-goal-select');
      const task = entry.taskId ? state.tasks.find((t) => t.id === entry.taskId) : null;
      const goal = getGoal(entry.goalId || (task && task.goalId));
      document.getElementById('session-id-input').value = entry.id;
      document.getElementById('session-title-input').value = entry.title || (task ? task.title : (goal ? goal.title : 'Quest'));
      document.getElementById('session-goal-select').value = entry.goalId || '';
      document.getElementById('session-date-input').value = isoToLocalDate(entry.startedAt);
      document.getElementById('session-start-input').value = isoToLocalHHMM(entry.startedAt);
      document.getElementById('session-end-input').value = isoToLocalHHMM(entry.endedAt || entry.startedAt);
      document.getElementById('session-modal').classList.remove('hidden');
    };
    const closeSessionModal = () => document.getElementById('session-modal').classList.add('hidden');
    document.getElementById('close-session-btn').addEventListener('click', closeSessionModal);
    document.getElementById('close-session-backdrop').addEventListener('click', closeSessionModal);
    document.getElementById('cancel-session-btn').addEventListener('click', closeSessionModal);

    document.getElementById('session-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const id = document.getElementById('session-id-input').value;
      const entry = state.timeEntries.find((x) => x.id === id);
      if (!entry) return;
      const title = document.getElementById('session-title-input').value.trim();
      const goalId = document.getElementById('session-goal-select').value || null;
      const dateStr = document.getElementById('session-date-input').value;
      const startStr = document.getElementById('session-start-input').value;
      const endStr = document.getElementById('session-end-input').value;
      const [y, m, d] = dateStr.split('-').map(Number);
      const [sh, sm] = startStr.split(':').map(Number);
      const [eh, em] = endStr.split(':').map(Number);
      const startDt = new Date(y, m - 1, d, sh, sm, 0);
      let endDt = new Date(y, m - 1, d, eh, em, 0);
      if (endDt <= startDt) endDt = new Date(startDt.getTime() + 15 * 60000);

      entry.title = title || entry.title;
      entry.goalId = goalId;
      entry.startedAt = startDt.toISOString();
      entry.endedAt = endDt.toISOString();
      entry.durationSeconds = Math.max(60, Math.floor((endDt - startDt) / 1000));
      closeSessionModal();
      saveState();
      renderAll();
      syncSingleEntryToGoogleCalendar(entry);
      showToast('Session aktualisiert.');
    });

    document.getElementById('delete-session-btn').addEventListener('click', () => {
      const id = document.getElementById('session-id-input').value;
      if (!id) return;
      if (!confirm('Diese getrackte Session wirklich löschen?')) return;
      const targetEntry = state.timeEntries.find((x) => x.id === id);
      if (targetEntry && targetEntry.googleEventId && window.QuestCloudSync && window.QuestCloudSync.deleteQuestCalendarEntry) {
        window.QuestCloudSync.deleteQuestCalendarEntry(targetEntry.googleEventId);
      }
      markDeleted(id);
      state.timeEntries = state.timeEntries.filter((x) => x.id !== id);
      closeSessionModal();
      saveState(true, true);
      renderAll();
      showToast(window.QuestCloudSync && window.QuestCloudSync.isSignedIn() ? 'Session gelöscht & gesynct.' : 'Lokal gelöscht (oben auf Sync tippen).');
    });

    const calGrid = document.getElementById('cal-grid-container');
    calGrid.addEventListener('click', (e) => {
      const sessEl = e.target.closest('[data-edit-session-id]');
      if (sessEl) {
        openSessionModal(sessEl.dataset.editSessionId);
        return;
      }
      const taskEl = e.target.closest('[data-cal-task-id]');
      if (taskEl) {
        const task = state.tasks.find((t) => t.id === taskEl.dataset.calTaskId);
        if (task) openTaskModal(task.scheduledDate || todayIso(), task);
        return;
      }
      const el = e.target.closest('[data-edit-event-id]');
      if (!el) return;
      const ev = calendarEvents.find((item) => item.id === el.dataset.editEventId);
      if (ev) {
        if (ev.readOnly) {
          showToast(`Schreibgeschützter Kalender (${ev.calendarName || 'Google'})`);
          return;
        }
        openEventModal(ev);
      }
    });

    // Drag & Drop for tracked Quest sessions on the Calendar Timeline (15-min snap)
    calGrid.addEventListener('dragstart', (e) => {
      const sessEl = e.target.closest('[data-drag-session-id]');
      if (!sessEl) return;
      draggedSessionId = sessEl.dataset.dragSessionId;
      if (e.dataTransfer) {
        e.dataTransfer.setData('text/plain', draggedSessionId);
        e.dataTransfer.effectAllowed = 'move';
      }
    });

    calGrid.addEventListener('dragover', (e) => {
      const track = e.target.closest('[data-cal-drop-date]');
      if (!track || !draggedSessionId) return;
      e.preventDefault();
      track.classList.add('drag-over');
    });

    calGrid.addEventListener('dragleave', (e) => {
      const track = e.target.closest('[data-cal-drop-date]');
      if (track) track.classList.remove('drag-over');
    });

    calGrid.addEventListener('drop', (e) => {
      const track = e.target.closest('[data-cal-drop-date]');
      if (!track || !draggedSessionId) return;
      e.preventDefault();
      track.classList.remove('drag-over');

      const entry = state.timeEntries.find((x) => x.id === draggedSessionId);
      draggedSessionId = null;
      if (!entry) return;

      const rect = track.getBoundingClientRect();
      const offsetY = Math.max(0, e.clientY - rect.top);
      const pxPerHour = CAL_ZOOM_STEPS[calZoomIdx] || 48;
      const rawMinutes = 6 * 60 + (offsetY / pxPerHour) * 60;
      const snappedMin = Math.max(6 * 60, Math.min(23 * 60 + 45, Math.round(rawMinutes / 15) * 15));

      const [y, m, d] = track.dataset.calDropDate.split('-').map(Number);
      const newStart = new Date(y, m - 1, d, Math.floor(snappedMin / 60), snappedMin % 60, 0);
      const durMs = Math.max(60000, (entry.durationSeconds || 900) * 1000);
      const newEnd = new Date(newStart.getTime() + durMs);

      entry.startedAt = newStart.toISOString();
      entry.endedAt = newEnd.toISOString();
      saveState();
      renderAll();
      syncSingleEntryToGoogleCalendar(entry);
      showToast(`Verschoben auf ${track.dataset.calDropDate} ${isoToLocalHHMM(entry.startedAt)}`);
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
      const calIdEl = document.getElementById('event-cal-id-input');
      const payload = {
        summary: document.getElementById('event-summary-input').value.trim(),
        date: document.getElementById('event-date-input').value,
        startTime: document.getElementById('event-start-input').value,
        endTime: document.getElementById('event-end-input').value,
        description: document.getElementById('event-desc-input').value.trim(),
        calendarId: (calIdEl && calIdEl.value) || 'primary'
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
      const calIdEl = document.getElementById('event-cal-id-input');
      const calId = (calIdEl && calIdEl.value) || 'primary';
      if (!eventId || !window.QuestCloudSync) return;
      try {
        await window.QuestCloudSync.deleteCalendarEvent(eventId, calId);
        closeEventModal();
        showToast('Termin gelöscht.');
        await loadCalendarEventsForWeek();
      } catch (err) {
        showToast(err.message || 'Fehler beim Löschen.');
      }
    });

    // Reflection Chart controls (Woche / Monat + Prev/Next + Tap day for breakdown)
    const refModeSwitch = document.getElementById('reflect-chart-mode-switch');
    if (refModeSwitch) {
      refModeSwitch.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-reflect-range]');
        if (!btn) return;
        reflectChartRange = btn.dataset.reflectRange;
        reflectChartOffset = 0;
        reflectSelectedDayIso = null;
        renderReflect();
      });
    }
    const refPrevBtn = document.getElementById('reflect-chart-prev');
    if (refPrevBtn) {
      refPrevBtn.addEventListener('click', () => {
        reflectChartOffset -= 1;
        reflectSelectedDayIso = null;
        renderReflect();
      });
    }
    const refNextBtn = document.getElementById('reflect-chart-next');
    if (refNextBtn) {
      refNextBtn.addEventListener('click', () => {
        reflectChartOffset += 1;
        reflectSelectedDayIso = null;
        renderReflect();
      });
    }
    const refWeekChart = document.getElementById('reflect-week-chart');
    if (refWeekChart) {
      refWeekChart.addEventListener('click', (e) => {
        const col = e.target.closest('[data-reflect-day]');
        if (!col) return;
        const iso = col.dataset.reflectDay;
        reflectSelectedDayIso = reflectSelectedDayIso === iso ? null : iso;
        renderReflect();
      });
    }
    const refBreakdown = document.getElementById('reflect-goal-breakdown');
    if (refBreakdown) {
      refBreakdown.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-toggle-goal-line]');
        if (!btn) return;
        const gid = btn.dataset.toggleGoalLine;
        if (hiddenReflectGoalIds.has(gid)) hiddenReflectGoalIds.delete(gid);
        else hiddenReflectGoalIds.add(gid);
        renderReflect();
      });
    }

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

    // Voice Command Controller (Web Speech API, de-DE)
    const voiceBtn = document.getElementById('voice-cmd-btn');
    if (voiceBtn) {
      voiceBtn.addEventListener('click', startVoiceCommand);
    }

    document.getElementById('sync-status-btn').addEventListener('click', async () => {
      if (!window.QuestCloudSync) return;
      const cfg = loadSyncConfig();
      if (!cfg.clientId) {
        document.getElementById('open-settings-btn').click();
        return;
      }
      if (!window.QuestCloudSync.isSignedIn()) {
        try {
          setSyncUi('syncing', 'Verbindet...');
          await window.QuestCloudSync.signIn();
          await syncWithOneDrive(false);
          showToast('Google Sync aktualisiert.');
        } catch (err) {
          setSyncUi('error', 'Reconnect');
          showToast(err.message || 'Bitte erneut anmelden.');
        }
        return;
      }
      syncWithOneDrive(false);
    });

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

  function resolveSpokenDate(lower) {
    const now = new Date();
    const toIso = (d) => {
      const off = d.getTimezoneOffset() * 60000;
      return new Date(d.getTime() - off).toISOString().slice(0, 10);
    };
    if (/\bübermorgen\b/.test(lower)) {
      return toIso(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 2));
    }
    if (/\bmorgen\b/.test(lower)) {
      return toIso(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
    }
    const dayNames = ['sonntag', 'montag', 'dienstag', 'mittwoch', 'donnerstag', 'freitag', 'samstag'];
    for (let i = 0; i < dayNames.length; i++) {
      if (new RegExp(`\\b${dayNames[i]}\\b`).test(lower)) {
        let diff = (i - now.getDay() + 7) % 7;
        if (diff === 0) diff = 7;
        return toIso(new Date(now.getFullYear(), now.getMonth(), now.getDate() + diff));
      }
    }
    return todayIso();
  }

  function handleVoiceTranscript(rawText) {
    const text = (rawText || '').trim();
    const lower = text.toLowerCase();
    if (!text) return;

    // 1. Pause / Stopp
    if (/^(pause|stopp|stop|anhalten)\b/.test(lower)) {
      if (state.activeTimer) {
        stopTimer(true);
        showToast('Timer pausiert.');
      } else {
        showToast('Kein aktiver Timer.');
      }
      return;
    }

    // 2. Erledigt / Fertig
    if (/^(erledigt|fertig|abhaken|abschließen)\b/.test(lower)) {
      const targetTaskId = (state.activeTimer && state.activeTimer.taskId) || (state.pausedFocus && state.pausedFocus.taskId);
      if (targetTaskId) {
        completeTaskById(targetTaskId);
      } else {
        showToast('Kein aktiver Task zum Abhaken.');
      }
      return;
    }

    // 3. Weiter / Start (ohne Namen)
    if (/^(weiter|start|los)\s*$/.test(lower)) {
      if (state.pausedFocus) {
        if (state.pausedFocus.taskId) startTimerForTask(state.pausedFocus.taskId);
        else if (state.pausedFocus.goalId) startTimerForGoal(state.pausedFocus.goalId);
        return;
      }
      const sug = getSmartFocusSuggestion();
      if (sug && sug.kind === 'task') startTimerForTask(sug.task.id);
      else if (sug && sug.kind === 'goal') startTimerForGoal(sug.goal.id);
      return;
    }

    // 4. Starte <Name>
    const startMatch = text.match(/^(?:starte|start|fokus)\s+(.+)$/i);
    if (startMatch) {
      const query = startMatch[1].trim().toLowerCase();
      const matchedTask = state.tasks.find((t) => t.status !== 'done' && t.title.toLowerCase().includes(query));
      if (matchedTask) {
        activateTask(matchedTask.id, true);
        showToast(`Gestartet: ${matchedTask.title}`);
        return;
      }
      const matchedGoal = state.goals.find((g) => g.title.toLowerCase().includes(query));
      if (matchedGoal) {
        startTimerForGoal(matchedGoal.id);
        switchTab('goals');
        showToast(`Ziel gestartet: ${matchedGoal.title}`);
        return;
      }
      showToast(`Nicht gefunden: „${startMatch[1]}“`);
      return;
    }

    // 5. Neue Quest / Aufgabe erstellen
    const createMatch = text.match(/^(?:neue aufgabe|neue quest|erstelle|plane|hinzufügen|aufgabe|quest)\s+(.+)$/i);
    if (createMatch) {
      let body = createMatch[1].trim();
      const bodyLower = body.toLowerCase();
      const scheduledDate = resolveSpokenDate(bodyLower);

      // Recurrence
      let recurrence = 'none';
      if (/\btäglich\b/.test(bodyLower)) recurrence = 'daily';
      else if (/\bwerktags\b/.test(bodyLower)) recurrence = 'weekdays';
      else if (/\bwöchentlich\b/.test(bodyLower)) recurrence = 'weekly';

      // Time (e.g. "10 Uhr", "14:30", "9 Uhr 30")
      let scheduledTime = '';
      const timeMatch = body.match(/\b(\d{1,2})(?::(\d{2}))?\s*uhr(?:\s*(\d{2}))?\b/i) || body.match(/\b(\d{1,2}):(\d{2})\b/);
      if (timeMatch) {
        const hh = String(Math.min(23, parseInt(timeMatch[1], 10))).padStart(2, '0');
        const mm = String(Math.min(59, parseInt(timeMatch[2] || timeMatch[3] || '0', 10))).padStart(2, '0');
        scheduledTime = `${hh}:${mm}`;
      }

      // Duration (e.g. "45 Minuten", "1 Stunde")
      let estimatedMinutes = null;
      const minMatch = body.match(/\b(\d+)\s*(?:minuten|minute|min)\b/i);
      const hrMatch = body.match(/\b(\d+(?:[.,]\d+)?)\s*(?:stunden|stunde|std)\b/i);
      if (minMatch) estimatedMinutes = parseInt(minMatch[1], 10);
      else if (hrMatch) estimatedMinutes = Math.round(parseFloat(hrMatch[1].replace(',', '.')) * 60);

      // Clean parsed tokens out of title
      let title = body
        .replace(/\b(heute|morgen|übermorgen|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|täglich|werktags|wöchentlich)\b/gi, '')
        .replace(/\b\d{1,2}(?::\d{2})?\s*uhr(?:\s*\d{2})?\b/gi, '')
        .replace(/\b\d{1,2}:\d{2}\b/g, '')
        .replace(/\b\d+\s*(?:minuten|minute|min)\b/gi, '')
        .replace(/\b\d+(?:[.,]\d+)?\s*(?:stunden|stunde|std)\b/gi, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
      if (!title) title = body;

      // Auto-match Goal if title contains goal name
      const matchedGoal = state.goals.find((g) => title.toLowerCase().includes(g.title.toLowerCase()));
      state.tasks.push({
        id: uid('task'),
        title,
        goalId: matchedGoal ? matchedGoal.id : null,
        status: 'backlog',
        scheduledDate,
        scheduledTime,
        estimatedMinutes,
        recurrence,
        completedDates: [],
        order: state.tasks.length * 10,
        createdAt: new Date().toISOString()
      });
      saveState();
      renderAll();
      showToast(`🎤 Erstellt: ${title} (${scheduledDate}${scheduledTime ? ' ' + scheduledTime : ''}${estimatedMinutes ? ' · ' + estimatedMinutes + 'm' : ''})`);
      return;
    }

    showToast(`Verstanden: „${text}“ – sag z. B. „Starte Trading“, „Pause“ oder „Neue Quest ...“`);
  }

  function startVoiceCommand() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      showToast('Sprachsteuerung wird in diesem Browser nicht unterstützt.');
      return;
    }
    const btn = document.getElementById('voice-cmd-btn');
    const rec = new SpeechRec();
    rec.lang = 'de-DE';
    rec.interimResults = false;
    rec.maxAlternatives = 1;

    btn.classList.add('listening');
    showToast('🎤 Ich höre zu... (z. B. „Starte Trading“ oder „Neue Quest ...“)');

    rec.onresult = (event) => {
      const transcript = event.results[0] && event.results[0][0] ? event.results[0][0].transcript : '';
      handleVoiceTranscript(transcript);
    };
    rec.onerror = (event) => {
      showToast(`Mikrofon-Fehler: ${event.error}`);
    };
    rec.onend = () => {
      btn.classList.remove('listening');
    };
    rec.start();
  }

  function updateLiveClockTick() {
    if (!state.activeTimer) return;
    const liveSec = Math.max(0, Math.floor((Date.now() - state.activeTimer.startedAt) / 1000));
    const clockEl = document.getElementById('live-smart-clock');
    if (clockEl) clockEl.textContent = formatHMS(liveSec);

    const today = todayIso();
    const weekKey = getIsoWeekKey();
    const todaySecs = getDayLoggedSeconds(today) + liveSec;
    const weekSecs = state.timeEntries
      .filter((e) => isSameIsoWeek(e.startedAt, weekKey))
      .reduce((a, b) => a + (b.durationSeconds || 0), 0) + liveSec;
    const weekGoalsTarget = state.goals
      .filter((g) => !g.period || g.period === 'week')
      .reduce((a, g) => a + (Number(g.weeklyTargetHours) || 0), 0) || 1;
    const weekPct = Math.min(100, Math.round(((weekSecs / 3600) / weekGoalsTarget) * 100));

    const todayEl = document.getElementById('home-today-time');
    const weekEl = document.getElementById('home-week-time');
    const barEl = document.getElementById('home-week-bar');
    if (todayEl) todayEl.textContent = `${formatHM(todaySecs)} heute`;
    if (weekEl) weekEl.textContent = `${formatHours(weekSecs)} / ${weekGoalsTarget}h Woche`;
    if (barEl) barEl.style.width = `${weekPct}%`;
  }

  // --- Boot ---
  async function init() {
    if (window.visualViewport) {
      const updateVvHeight = () => {
        document.documentElement.style.setProperty('--vv-height', `${Math.round(window.visualViewport.height)}px`);
      };
      updateVvHeight();
      window.visualViewport.addEventListener('resize', updateVvHeight);
    }
    rolloverOverdueTasks();
    renderAll();
    bindEvents();

    // Live UI ticker when timer runs (updates only text, never destroys buttons)
    timerInterval = setInterval(() => {
      if (state.activeTimer) {
        updateLiveClockTick();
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
      } else if (window.QuestCloudSync.wasConnected()) {
        setSyncUi('', 'Sync (1-Klick)');
      }
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
