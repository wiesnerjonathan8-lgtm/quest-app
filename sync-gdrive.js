/**
 * Google Drive Sync via Google Identity Services (GIS OAuth2) + Google Drive API v3.
 * Liest & schreibt `quest-data.json` sowie `tracking-pc-*.json` direkt im Ordner `/11_QEST_app/data` in Google Drive.
 */
(function (global) {
  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
  const TOKEN_STORAGE_KEY = 'quest_gdrive_token_v1';

  let tokenClient = null;
  let accessToken = null;
  let tokenExpiresAt = 0;
  let config = {
    clientId: '',
    folderPath: '11_QEST_app/data'
  };
  let cachedFolderId = null;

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
  }

  function clearToken() {
    accessToken = null;
    tokenExpiresAt = 0;
    cachedFolderId = null;
    localStorage.removeItem(TOKEN_STORAGE_KEY);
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
    await requestToken('consent');
  }

  async function signOut() {
    if (accessToken && global.google && global.google.accounts && global.google.accounts.oauth2) {
      try {
        global.google.accounts.oauth2.revoke(accessToken, () => {});
      } catch {
        // ignore
      }
    }
    clearToken();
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

  function mergeById(localArr = [], remoteArr = []) {
    const map = new Map();
    for (const item of remoteArr) {
      if (item && item.id) map.set(item.id, item);
    }
    for (const item of localArr) {
      if (item && item.id) map.set(item.id, item);
    }
    return Array.from(map.values());
  }

  function mergeStates(localState, remoteState) {
    if (!remoteState) return localState;
    const localNewer = new Date(localState.updatedAt || 0) >= new Date(remoteState.updatedAt || 0);
    const primary = localNewer ? localState : remoteState;
    const secondary = localNewer ? remoteState : localState;

    const taskMap = new Map();
    for (const t of secondary.tasks || []) taskMap.set(t.id, t);
    for (const t of primary.tasks || []) taskMap.set(t.id, t);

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
      areas: mergeById(secondary.areas, primary.areas),
      goals: mergeById(secondary.goals, primary.goals),
      tasks: mergedTasks,
      timeEntries: mergeById(secondary.timeEntries, primary.timeEntries),
      socialLogs: mergeById(secondary.socialLogs, primary.socialLogs),
      reflections: mergeById(secondary.reflections, primary.reflections),
      pcTracking: { ...(secondary.pcTracking || {}), ...(primary.pcTracking || {}) },
      activeTimer: primary.activeTimer || null
    };
  }

  async function pullPcTracking(mergedState, folderId) {
    try {
      const q = `'${folderId}' in parents and trashed=false`;
      const res = await driveFetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&orderBy=name desc&pageSize=20`);
      if (!res.ok) return mergedState;
      const listing = await res.json();
      const files = (listing.files || [])
        .filter((f) => /^tracking-pc-\d{4}-\d{2}-\d{2}\.json$/i.test(f.name))
        .slice(0, 7);

      const nextPc = { ...(mergedState.pcTracking || {}) };
      for (const file of files) {
        const dateKey = file.name.slice(12, 22);
        const content = await readJsonById(file.id).catch(() => null);
        if (content) nextPc[dateKey] = content;
      }
      return { ...mergedState, pcTracking: nextPc };
    } catch {
      return mergedState;
    }
  }

  async function pullAll(localState) {
    const folderId = await getTargetFolderId();
    const fileId = await findFileInFolder('quest-data.json', folderId);
    const remoteState = fileId ? await readJsonById(fileId) : null;
    let merged = mergeStates(localState, remoteState);
    merged = await pullPcTracking(merged, folderId);
    return { mergedState: merged };
  }

  async function pushState(state) {
    await writeJsonFile('quest-data.json', state);
  }

  global.QuestCloudSync = {
    init,
    isSignedIn,
    signIn,
    signOut,
    pullAll,
    pushState,
    mergeStates
  };
})(typeof window !== 'undefined' ? window : globalThis);
