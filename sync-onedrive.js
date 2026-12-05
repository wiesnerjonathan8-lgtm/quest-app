/**
 * Microsoft OneDrive Sync via MSAL.js (OAuth2 PKCE) + Microsoft Graph API.
 * Liest & schreibt `quest-data.json` sowie `tracking-pc-*.json` direkt im konfigurierten OneDrive-Ordner.
 */
(function (global) {
  const GRAPH_SCOPES = ['User.Read', 'Files.ReadWrite'];
  let msalInstance = null;
  let activeAccount = null;
  let config = {
    clientId: '',
    folderPath: '/11_QEST_app/data'
  };

  function normalizeFolder(path) {
    let p = (path || '/11_QEST_app/data').trim();
    if (!p.startsWith('/')) p = '/' + p;
    if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
    return p;
  }

  function updateAccountUi() {
    const info = document.getElementById('ms-account-info');
    const loginBtn = document.getElementById('ms-login-btn');
    const logoutBtn = document.getElementById('ms-logout-btn');
    if (!info || !loginBtn || !logoutBtn) return;

    if (activeAccount) {
      info.textContent = `Angemeldet als: ${activeAccount.username}`;
      loginBtn.classList.add('hidden');
      logoutBtn.classList.remove('hidden');
    } else {
      info.textContent = config.clientId
        ? 'Nicht angemeldet. Klicke auf „Mit Microsoft anmelden“.'
        : 'Bitte zuerst deine Azure Client-ID eintragen und speichern.';
      loginBtn.classList.remove('hidden');
      logoutBtn.classList.add('hidden');
    }
  }

  async function init(userConfig) {
    config = {
      clientId: (userConfig && userConfig.clientId) || '',
      folderPath: normalizeFolder(userConfig && userConfig.folderPath)
    };

    if (!config.clientId || typeof global.msal === 'undefined') {
      activeAccount = null;
      updateAccountUi();
      return;
    }

    const redirectUri = global.location.origin + global.location.pathname;
    msalInstance = new global.msal.PublicClientApplication({
      auth: {
        clientId: config.clientId,
        authority: 'https://login.microsoftonline.com/common',
        redirectUri
      },
      cache: {
        cacheLocation: 'localStorage',
        storeAuthStateInCookie: false
      }
    });

    if (typeof msalInstance.initialize === 'function') {
      await msalInstance.initialize();
    }

    const redirectResp = await msalInstance.handleRedirectPromise().catch(() => null);
    if (redirectResp && redirectResp.account) {
      activeAccount = redirectResp.account;
    } else {
      const accounts = msalInstance.getAllAccounts();
      activeAccount = accounts.length > 0 ? accounts[0] : null;
    }

    updateAccountUi();
  }

  function isSignedIn() {
    return !!activeAccount;
  }

  async function signIn() {
    if (!config.clientId) {
      throw new Error('Bitte zuerst die Azure Client-ID speichern.');
    }
    if (!msalInstance) {
      await init(config);
    }
    if (!msalInstance) {
      throw new Error('MSAL Bibliothek offline oder nicht geladen.');
    }
    try {
      const resp = await msalInstance.loginPopup({ scopes: GRAPH_SCOPES });
      activeAccount = resp.account;
      updateAccountUi();
    } catch (err) {
      if (err && /popup|monitor_window/i.test(err.errorCode || err.message || '')) {
        await msalInstance.loginRedirect({ scopes: GRAPH_SCOPES });
      } else {
        throw err;
      }
    }
  }

  async function signOut() {
    if (msalInstance && activeAccount) {
      await msalInstance.logoutPopup({ account: activeAccount }).catch(() => {});
    }
    activeAccount = null;
    updateAccountUi();
  }

  async function getAccessToken() {
    if (!msalInstance || !activeAccount) {
      throw new Error('Nicht angemeldet');
    }
    try {
      const resp = await msalInstance.acquireTokenSilent({
        scopes: GRAPH_SCOPES,
        account: activeAccount
      });
      return resp.accessToken;
    } catch {
      const resp = await msalInstance.acquireTokenPopup({
        scopes: GRAPH_SCOPES,
        account: activeAccount
      });
      return resp.accessToken;
    }
  }

  async function graphFetch(url, options = {}) {
    const token = await getAccessToken();
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${token}`);
    return fetch(url, { ...options, headers });
  }

  function encodeGraphPath(path) {
    return path
      .split('/')
      .filter(Boolean)
      .map((seg) => encodeURIComponent(seg))
      .join('/');
  }

  async function readJsonFile(filePath) {
    const encoded = encodeGraphPath(filePath);
    const res = await graphFetch(`https://graph.microsoft.com/v1.0/me/drive/root:/${encoded}:/content`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`OneDrive Read Error (${res.status})`);
    return res.json();
  }

  async function writeJsonFile(filePath, dataObj) {
    const encoded = encodeGraphPath(filePath);
    const res = await graphFetch(`https://graph.microsoft.com/v1.0/me/drive/root:/${encoded}:/content`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dataObj, null, 2)
    });
    if (!res.ok) throw new Error(`OneDrive Write Error (${res.status})`);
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

    // Tasks: keep latest status from newer device, union all unique task IDs
    const taskMap = new Map();
    for (const t of secondary.tasks || []) taskMap.set(t.id, t);
    for (const t of primary.tasks || []) taskMap.set(t.id, t);

    // Enforce single active task after merge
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

  async function pullPcTracking(mergedState) {
    try {
      const encodedFolder = encodeGraphPath(config.folderPath);
      const res = await graphFetch(`https://graph.microsoft.com/v1.0/me/drive/root:/${encodedFolder}:/children`);
      if (!res.ok) return mergedState;
      const listing = await res.json();
      const files = (listing.value || [])
        .filter((f) => /^tracking-pc-\d{4}-\d{2}-\d{2}\.json$/i.test(f.name))
        .slice(-7);

      const nextPc = { ...(mergedState.pcTracking || {}) };
      for (const file of files) {
        const dateKey = file.name.slice(12, 22);
        const content = await readJsonFile(`${config.folderPath}/${file.name}`).catch(() => null);
        if (content) nextPc[dateKey] = content;
      }
      return { ...mergedState, pcTracking: nextPc };
    } catch {
      return mergedState;
    }
  }

  async function pullAll(localState) {
    const remoteState = await readJsonFile(`${config.folderPath}/quest-data.json`);
    let merged = mergeStates(localState, remoteState);
    merged = await pullPcTracking(merged);
    return { mergedState: merged };
  }

  async function pushState(state) {
    await writeJsonFile(`${config.folderPath}/quest-data.json`, state);
  }

  global.QuestOneDrive = {
    init,
    isSignedIn,
    signIn,
    signOut,
    pullAll,
    pushState,
    mergeStates
  };
})(typeof window !== 'undefined' ? window : globalThis);
