/**
 * Google Drive, Calendar & Tasks Sync via Google Identity Services (GIS OAuth2).
 * - Quest-Daten (`quest-data.json`) liegen privat in Google Drive (`11_QEST_app/data`).
 * - Alle Google-Kalender werden gelesen & bearbeitet; Quest-Sessions & Health-Einträge werden in einen eigenen Google-Kalender „Quest“ gespiegelt.
 * - Alle Google-Tasks-Listen werden 2-Wege mit Quest-Zielen & Aufgaben synchronisiert.
 */
(function (global) {
  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/tasks';
  const TOKEN_STORAGE_KEY = 'quest_gdrive_token_v4';
  const CONNECTED_FLAG_KEY = 'quest_gdrive_was_connected_v1';

  let tokenClient = null;
  let accessToken = null;
  let tokenExpiresAt = 0;
  let config = {
    clientId: '',
    folderPath: '11_QEST_app/data'
  };
  let cachedFolderId = null;
  let cachedQuestCalendarId = null;

  function loadStoredToken() {
    try {
      const raw = localStorage.getItem(TOKEN_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed.accessToken && parsed.expiresAt && Date.now() < parsed.expiresAt - 60000) {
        accessToken = parsed.accessToken;
        tokenExpiresAt = parsed.expiresAt;
      }
    } catch {
      // ignore
    }
  }

  function saveToken(token, expiresInSec) {
    accessToken = token;
    tokenExpiresAt = Date.now() + (Number(expiresInSec || 3600) * 1000);
    localStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify({
      accessToken,
      expiresAt: tokenExpiresAt
    }));
    localStorage.setItem(CONNECTED_FLAG_KEY, '1');
  }

  function clearToken(fullLogout = false) {
    accessToken = null;
    tokenExpiresAt = 0;
    cachedFolderId = null;
    cachedQuestCalendarId = null;
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    if (fullLogout) {
      localStorage.removeItem(CONNECTED_FLAG_KEY);
    }
  }

  function wasConnected() {
    return localStorage.getItem(CONNECTED_FLAG_KEY) === '1';
  }

  function updateAccountUi() {
    const info = document.getElementById('ms-account-info');
    const loginBtn = document.getElementById('ms-login-btn');
    const logoutBtn = document.getElementById('ms-logout-btn');
    if (!info || !loginBtn || !logoutBtn) return;

    if (isSignedIn()) {
      info.textContent = 'Mit Google Drive verbunden.';
      loginBtn.classList.add('hidden');
      logoutBtn.classList.remove('hidden');
    } else {
      info.textContent = config.clientId
        ? 'Nicht verbunden. Klicke auf „Mit Google anmelden“.'
        : 'Bitte zuerst deine Google OAuth Client-ID eintragen und speichern.';
      loginBtn.classList.remove('hidden');
      logoutBtn.classList.add('hidden');
    }
  }

  async function init(userConfig) {
    config = {
      clientId: (userConfig && userConfig.clientId) || '',
      folderPath: ((userConfig && userConfig.folderPath) || '11_QEST_app/data').replace(/^\/+|\/+$/g, '')
    };
    cachedFolderId = null;
    loadStoredToken();
    updateAccountUi();
  }

  function isSignedIn() {
    return !!(accessToken && Date.now() < tokenExpiresAt - 30000);
  }

  function requestToken(promptMode = '') {
    return new Promise((resolve, reject) => {
      if (!config.clientId) {
        reject(new Error('Bitte zuerst die Google Client-ID speichern.'));
        return;
      }
      if (!global.google || !global.google.accounts || !global.google.accounts.oauth2) {
        reject(new Error('Google Login-Bibliothek offline oder noch nicht geladen.'));
        return;
      }
      tokenClient = global.google.accounts.oauth2.initTokenClient({
        client_id: config.clientId,
        scope: DRIVE_SCOPE,
        callback: (resp) => {
          if (resp.error) {
            reject(new Error(resp.error_description || resp.error));
            return;
          }
          saveToken(resp.access_token, resp.expires_in);
          updateAccountUi();
          resolve(resp.access_token);
        }
      });
      tokenClient.requestAccessToken({ prompt: promptMode });
    });
  }

  async function signIn() {
    try {
      await requestToken('');
    } catch {
      await requestToken('select_account');
    }
  }

  async function signOut() {
    if (accessToken && global.google && global.google.accounts && global.google.accounts.oauth2) {
      try {
        global.google.accounts.oauth2.revoke(accessToken, () => {});
      } catch {
        // ignore
      }
    }
    clearToken(true);
    updateAccountUi();
  }

  async function ensureToken() {
    if (isSignedIn()) return accessToken;
    return requestToken('');
  }

  async function driveFetch(url, options = {}) {
    const token = await ensureToken();
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${token}`);
    const res = await fetch(url, { ...options, headers });
    if (res.status === 401) {
      clearToken();
      updateAccountUi();
      throw new Error('Google-Sitzung abgelaufen. Bitte erneut anmelden.');
    }
    return res;
  }

  async function findOrCreateFolder(name, parentId = 'root') {
    const q = `name='${name.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and '${parentId}' in parents and trashed=false`;
    const listRes = await driveFetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)`);
    if (!listRes.ok) throw new Error(`Drive Folder Error (${listRes.status})`);
    const data = await listRes.json();
    if (data.files && data.files.length > 0) {
      return data.files[0].id;
    }

    const createRes = await driveFetch('https://www.googleapis.com/drive/v3/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        mimeType: 'application/vnd.google-apps.folder',
        parents: [parentId]
      })
    });
    if (!createRes.ok) throw new Error(`Drive Create Folder Error (${createRes.status})`);
    const created = await createRes.json();
    return created.id;
  }

  async function getTargetFolderId() {
    if (cachedFolderId) return cachedFolderId;
    const parts = config.folderPath.split('/').filter(Boolean);
    let currentParent = 'root';
    for (const seg of parts) {
      currentParent = await findOrCreateFolder(seg, currentParent);
    }
    cachedFolderId = currentParent;
    return cachedFolderId;
  }

  async function findFileInFolder(filename, folderId) {
    const q = `name='${filename.replace(/'/g, "\\'")}' and '${folderId}' in parents and trashed=false`;
    const res = await driveFetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)`);
    if (!res.ok) throw new Error(`Drive Search Error (${res.status})`);
    const data = await res.json();
    return data.files && data.files.length > 0 ? data.files[0].id : null;
  }

  async function readJsonById(fileId) {
    const res = await driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`);
    if (!res.ok) throw new Error(`Drive Read Error (${res.status})`);
    return res.json();
  }

  async function writeJsonFile(filename, dataObj) {
    const folderId = await getTargetFolderId();
    const existingId = await findFileInFolder(filename, folderId);
    const bodyText = JSON.stringify(dataObj, null, 2);

    if (existingId) {
      const res = await driveFetch(`https://www.googleapis.com/upload/drive/v3/files/${existingId}?uploadType=media`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: bodyText
      });
      if (!res.ok) throw new Error(`Drive Update Error (${res.status})`);
      return res.json();
    }

    const boundary = 'quest_boundary_' + Date.now();
    const metadata = JSON.stringify({
      name: filename,
      parents: [folderId],
      mimeType: 'application/json'
    });
    const multipartBody =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
      `--${boundary}\r\nContent-Type: application/json\r\n\r\n${bodyText}\r\n--${boundary}--`;

    const res = await driveFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: multipartBody
    });
    if (!res.ok) throw new Error(`Drive Create Error (${res.status})`);
    return res.json();
  }

  function mergeById(localArr = [], remoteArr = [], deletedSet = new Set()) {
    const map = new Map();
    for (const item of remoteArr) {
      if (item && item.id && !deletedSet.has(item.id)) map.set(item.id, item);
    }
    for (const item of localArr) {
      if (item && item.id && !deletedSet.has(item.id)) map.set(item.id, item);
    }
    return Array.from(map.values());
  }

  function mergeStates(localState, remoteState) {
    if (!remoteState) return localState;
    const localNewer = new Date(localState.updatedAt || 0) >= new Date(remoteState.updatedAt || 0);
    const primary = localNewer ? localState : remoteState;
    const secondary = localNewer ? remoteState : localState;

    const deletedSet = new Set([
      ...(secondary.deletedIds || []),
      ...(primary.deletedIds || [])
    ]);

    const taskMap = new Map();
    for (const t of secondary.tasks || []) {
      if (t && t.id && !deletedSet.has(t.id)) taskMap.set(t.id, t);
    }
    for (const t of primary.tasks || []) {
      if (t && t.id && !deletedSet.has(t.id)) taskMap.set(t.id, t);
    }

    let foundActive = false;
    const mergedTasks = Array.from(taskMap.values()).map((t) => {
      if (t.status === 'active') {
        if (!foundActive) {
          foundActive = true;
          return t;
        }
        return { ...t, status: 'backlog' };
      }
      return t;
    });

    return {
      ...primary,
      areas: mergeById(secondary.areas, primary.areas, deletedSet),
      goals: mergeById(secondary.goals, primary.goals, deletedSet),
      tasks: mergedTasks,
      timeEntries: mergeById(secondary.timeEntries, primary.timeEntries, deletedSet),
      reflections: mergeById(secondary.reflections, primary.reflections, deletedSet),
      deletedIds: Array.from(deletedSet).slice(-500),
      activeTimer: primary.activeTimer || null,
      pausedFocus: primary.pausedFocus || null
    };
  }

  async function pullAll(localState) {
    const folderId = await getTargetFolderId();
    const fileId = await findFileInFolder('quest-data.json', folderId);
    const remoteState = fileId ? await readJsonById(fileId) : null;
    const merged = mergeStates(localState, remoteState);
    return { mergedState: merged };
  }

  async function pushState(state) {
    await writeJsonFile('quest-data.json', state);
  }

  // --- Google Calendar API v3 (ALLE Kalender lesen + „Quest“-Kalender 2-Wege-Sync) ---
  function localIsoWithOffset(dateStr, timeStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const [hh, mm] = (timeStr || '00:00').split(':').map(Number);
    const dt = new Date(y, m - 1, d, hh, mm, 0);
    const tzMin = -dt.getTimezoneOffset();
    const sign = tzMin >= 0 ? '+' : '-';
    const abs = Math.abs(tzMin);
    const offH = String(Math.floor(abs / 60)).padStart(2, '0');
    const offM = String(abs % 60).padStart(2, '0');
    const pad = (n) => String(n).padStart(2, '0');
    return `${y}-${pad(m)}-${pad(d)}T${pad(hh)}:${pad(mm)}:00${sign}${offH}:${offM}`;
  }

  function normalizeCalendarEvent(ev, meta = {}) {
    const isAllDay = !!(ev.start && ev.start.date && !ev.start.dateTime);
    let date = '';
    let startTime = '';
    let endTime = '';
    if (isAllDay) {
      date = ev.start.date;
    } else if (ev.start && ev.start.dateTime) {
      const s = new Date(ev.start.dateTime);
      const e = ev.end && ev.end.dateTime ? new Date(ev.end.dateTime) : new Date(s.getTime() + 3600000);
      const pad = (n) => String(n).padStart(2, '0');
      date = `${s.getFullYear()}-${pad(s.getMonth() + 1)}-${pad(s.getDate())}`;
      startTime = `${pad(s.getHours())}:${pad(s.getMinutes())}`;
      endTime = `${pad(e.getHours())}:${pad(e.getMinutes())}`;
    }
    return {
      id: ev.id,
      calendarId: meta.calendarId || 'primary',
      calendarName: meta.calendarName || 'Google Kalender',
      calendarColor: meta.calendarColor || '#38bdf8',
      readOnly: !!meta.readOnly,
      summary: ev.summary || '(Ohne Titel)',
      description: ev.description || '',
      date,
      startTime,
      endTime,
      isAllDay
    };
  }

  async function fetchCalendarList() {
    if (!isSignedIn()) return [];
    const res = await driveFetch('https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=reader&maxResults=50');
    if (!res.ok) return [];
    const data = await res.json();
    return (data.items || []).filter((c) => !c.deleted && !c.hidden);
  }

  async function getOrCreateQuestCalendarId() {
    if (cachedQuestCalendarId) return cachedQuestCalendarId;
    if (!isSignedIn()) return null;
    try {
      const list = await fetchCalendarList();
      const existing = list.find((c) => (c.summary || '').trim().toLowerCase() === 'quest' && c.accessRole === 'owner');
      if (existing) {
        cachedQuestCalendarId = existing.id;
        return cachedQuestCalendarId;
      }
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Vienna';
      const createRes = await driveFetch('https://www.googleapis.com/calendar/v3/calendars', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          summary: 'Quest',
          description: 'Synchronisierte Quest-Sessions, erledigte Quests & Samsung Health Daten',
          timeZone: tz
        })
      });
      if (!createRes.ok) return null;
      const created = await createRes.json();
      cachedQuestCalendarId = created.id;
      // Set clean Google Blue color & ensure selected in user's Google Calendar
      await driveFetch(`https://www.googleapis.com/calendar/v3/users/me/calendarList/${encodeURIComponent(created.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ selected: true, backgroundColor: '#039be5', foregroundColor: '#ffffff' })
      }).catch(() => {});
      return cachedQuestCalendarId;
    } catch {
      return null;
    }
  }

  async function fetchQuestMirrorIndex(daysBack = 21) {
    const calId = await getOrCreateQuestCalendarId();
    if (!calId) return { calId: null, byKey: new Map() };
    const start = new Date(Date.now() - daysBack * 86400000).toISOString();
    const end = new Date(Date.now() + 14 * 86400000).toISOString();
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events?timeMin=${encodeURIComponent(start)}&timeMax=${encodeURIComponent(end)}&singleEvents=true&maxResults=250`;
    const res = await driveFetch(url);
    const byKey = new Map();
    if (res.ok) {
      const data = await res.json();
      for (const ev of data.items || []) {
        if (ev.status === 'cancelled') continue;
        const priv = ev.extendedProperties && ev.extendedProperties.private;
        const key = priv && (priv.questEntryId || priv.questHealthId);
        if (key) byKey.set(key, ev);
      }
    }
    return { calId, byKey };
  }

  async function upsertQuestCalendarEntry({ key, keyType = 'questEntryId', googleEventId = null, summary, description = 'Quest Focus', startIso, endIso }) {
    if (!isSignedIn() || !startIso || !endIso) return null;
    const calId = await getOrCreateQuestCalendarId();
    if (!calId) return null;
    const startDt = new Date(startIso);
    let endDt = new Date(endIso);
    if (endDt.getTime() <= startDt.getTime() + 60000) {
      endDt = new Date(startDt.getTime() + 15 * 60000);
    }
    const body = {
      summary: summary || 'Quest',
      description,
      start: { dateTime: startDt.toISOString() },
      end: { dateTime: endDt.toISOString() },
      extendedProperties: { private: { [keyType]: String(key) } }
    };
    if (googleEventId) {
      const res = await driveFetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(googleEventId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (res.ok) {
        const updated = await res.json();
        return updated.id;
      }
    }
    const res = await driveFetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) return null;
    const created = await res.json();
    return created.id;
  }

  async function deleteQuestCalendarEntry(googleEventId) {
    if (!isSignedIn() || !googleEventId) return;
    const calId = await getOrCreateQuestCalendarId();
    if (!calId) return;
    await driveFetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(googleEventId)}`, {
      method: 'DELETE'
    }).catch(() => {});
  }

  async function fetchCalendarEvents(weekStartIso, weekEndIso) {
    if (!isSignedIn()) return [];
    const timeMin = localIsoWithOffset(weekStartIso, '00:00');
    const timeMax = localIsoWithOffset(weekEndIso, '23:59');

    let calendars = await fetchCalendarList();
    if (calendars.length === 0) {
      calendars = [{ id: 'primary', summary: 'Google Kalender', backgroundColor: '#38bdf8', accessRole: 'owner', selected: true }];
    }

    // Track Quest mirror calendar ID and skip it when reading back (to prevent duplicates)
    const questCal = calendars.find((c) => (c.summary || '').trim().toLowerCase() === 'quest' && c.accessRole === 'owner');
    if (questCal) cachedQuestCalendarId = questCal.id;

    const targetCals = calendars.filter((c) => {
      if (c.selected === false) return false;
      if (questCal && c.id === questCal.id) return false;
      return true;
    });

    const results = await Promise.all(targetCals.map(async (cal) => {
      try {
        const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal.id)}/events?timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}&singleEvents=true&orderBy=startTime&maxResults=250`;
        const res = await driveFetch(url);
        if (!res.ok) return [];
        const data = await res.json();
        const readOnly = cal.accessRole !== 'owner' && cal.accessRole !== 'writer';
        return (data.items || [])
          .filter((ev) => {
            if (ev.status === 'cancelled') return false;
            const priv = ev.extendedProperties && ev.extendedProperties.private;
            if (priv && (priv.questEntryId || priv.questHealthId)) return false;
            return true;
          })
          .map((ev) => normalizeCalendarEvent(ev, {
            calendarId: cal.id,
            calendarName: cal.summaryOverride || cal.summary || 'Google Kalender',
            calendarColor: cal.backgroundColor || '#38bdf8',
            readOnly
          }));
      } catch {
        return [];
      }
    }));

    return results.flat();
  }

  async function createCalendarEvent({ summary, date, startTime, endTime, description = '', calendarId = 'primary' }) {
    const body = {
      summary: summary || 'Neuer Termin',
      description,
      start: { dateTime: localIsoWithOffset(date, startTime) },
      end: { dateTime: localIsoWithOffset(date, endTime) }
    };
    const res = await driveFetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error(`Termin anlegen fehlgeschlagen (${res.status})`);
    return normalizeCalendarEvent(await res.json(), { calendarId });
  }

  async function updateCalendarEvent(eventId, { summary, date, startTime, endTime, description = '', calendarId = 'primary' }) {
    const body = {
      summary: summary || 'Termin',
      description,
      start: { dateTime: localIsoWithOffset(date, startTime) },
      end: { dateTime: localIsoWithOffset(date, endTime) }
    };
    const res = await driveFetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error(`Termin speichern fehlgeschlagen (${res.status})`);
    return normalizeCalendarEvent(await res.json(), { calendarId });
  }

  async function deleteCalendarEvent(eventId, calendarId = 'primary') {
    const res = await driveFetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, {
      method: 'DELETE'
    });
    if (!res.ok && res.status !== 204) throw new Error(`Termin löschen fehlgeschlagen (${res.status})`);
  }

  async function fetchHealthConnectZip() {
    if (!isSignedIn()) return null;
    const folderId = await getTargetFolderId();
    const q = `name contains 'Health Connect' and '${folderId}' in parents and trashed=false`;
    const listRes = await driveFetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,modifiedTime)&orderBy=modifiedTime desc&pageSize=3`);
    if (!listRes.ok) return null;
    const listing = await listRes.json();
    const file = (listing.files || []).find((f) => f.name.toLowerCase().endsWith('.zip'));
    if (!file) return null;

    const dlRes = await driveFetch(`https://www.googleapis.com/drive/v3/files/${file.id}?alt=media`);
    if (!dlRes.ok) return null;
    const buffer = await dlRes.arrayBuffer();
    return { buffer, modifiedTime: file.modifiedTime, name: file.name };
  }

  // --- Google Tasks API v1 (2-Wege-Sync für ALLE Listen <-> Quest-Ziele) ---
  async function fetchGoogleTaskLists() {
    if (!isSignedIn()) return [];
    const res = await driveFetch('https://tasks.googleapis.com/tasks/v1/users/@me/lists?maxResults=50');
    if (!res.ok) throw new Error(`TaskLists API (${res.status})`);
    const data = await res.json();
    return (data.items || []).map((l) => ({ id: l.id, title: (l.title || '').trim() }));
  }

  async function createGoogleTaskList(title) {
    if (!isSignedIn() || !title) return null;
    const res = await driveFetch('https://tasks.googleapis.com/tasks/v1/users/@me/lists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: title.trim() })
    });
    if (!res.ok) return null;
    return res.json();
  }

  async function renameGoogleTaskList(listId, title) {
    if (!isSignedIn() || !listId || !title) return null;
    const res = await driveFetch(`https://tasks.googleapis.com/tasks/v1/users/@me/lists/${encodeURIComponent(listId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: title.trim() })
    });
    if (!res.ok) return null;
    return res.json();
  }

  async function fetchAllGoogleTasks() {
    if (!isSignedIn()) return { lists: [], tasks: [] };
    const lists = await fetchGoogleTaskLists();
    const allTasks = [];
    for (const list of lists) {
      const res = await driveFetch(`https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(list.id)}/tasks?showCompleted=true&showHidden=false&maxResults=100`);
      if (!res.ok) continue;
      const data = await res.json();
      for (const t of data.items || []) {
        if (t.deleted || !(t.title || '').trim()) continue;
        allTasks.push({
          googleTaskId: t.id,
          googleTaskListId: list.id,
          googleTaskListTitle: list.title,
          title: t.title.trim(),
          notes: t.notes || '',
          dueDate: t.due ? t.due.slice(0, 10) : null,
          completed: t.status === 'completed',
          updated: t.updated || ''
        });
      }
    }
    return { lists, tasks: allTasks };
  }

  async function createGoogleTask({ title, dueDate = null, notes = '', listId = '@default' }) {
    if (!isSignedIn()) return null;
    const body = { title, notes };
    if (dueDate) body.due = `${dueDate}T00:00:00.000Z`;
    const res = await driveFetch(`https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId || '@default')}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) return null;
    const created = await res.json();
    return { ...created, listId: listId || '@default' };
  }

  async function updateGoogleTask(googleTaskId, { title, dueDate, completed, listId = '@default' }) {
    if (!isSignedIn() || !googleTaskId) return null;
    const body = {};
    if (title !== undefined) body.title = title;
    if (dueDate !== undefined) body.due = dueDate ? `${dueDate}T00:00:00.000Z` : null;
    if (completed !== undefined) body.status = completed ? 'completed' : 'needsAction';
    const res = await driveFetch(`https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId || '@default')}/tasks/${encodeURIComponent(googleTaskId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) return null;
    return res.json();
  }

  async function deleteGoogleTask(googleTaskId, listId = '@default') {
    if (!isSignedIn() || !googleTaskId) return;
    await driveFetch(`https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId || '@default')}/tasks/${encodeURIComponent(googleTaskId)}`, {
      method: 'DELETE'
    }).catch(() => {});
  }

  global.QuestCloudSync = {
    init,
    isSignedIn,
    wasConnected,
    signIn,
    signOut,
    pullAll,
    pushState,
    mergeStates,
    fetchCalendarList,
    getOrCreateQuestCalendarId,
    fetchQuestMirrorIndex,
    upsertQuestCalendarEntry,
    deleteQuestCalendarEntry,
    fetchCalendarEvents,
    createCalendarEvent,
    updateCalendarEvent,
    deleteCalendarEvent,
    fetchHealthConnectZip,
    fetchGoogleTaskLists,
    createGoogleTaskList,
    renameGoogleTaskList,
    fetchAllGoogleTasks,
    createGoogleTask,
    updateGoogleTask,
    deleteGoogleTask
  };
})(typeof window !== 'undefined' ? window : globalThis);
