/**
 * Parser für Handy-App-Tracking-Exporte (StayFree, App Usage, ActivityWatch JSON/CSV).
 * Filtert gezielt Social-Media-Plattformen heraus und aggregiert Minuten pro Tag & Plattform.
 */
(function (global) {
  const SOCIAL_KEYWORDS = [
    { match: /instagram/i, label: 'Instagram' },
    { match: /tiktok|musically/i, label: 'TikTok' },
    { match: /youtube/i, label: 'YouTube' },
    { match: /reddit/i, label: 'Reddit' },
    { match: /\b(twitter|x\.com)\b|com\.twitter/i, label: 'X / Twitter' },
    { match: /facebook|katana/i, label: 'Facebook' },
    { match: /snapchat/i, label: 'Snapchat' },
    { match: /twitch/i, label: 'Twitch' },
    { match: /threads|barcelona/i, label: 'Threads' },
    { match: /pinterest/i, label: 'Pinterest' }
  ];

  function detectSocialPlatform(appName) {
    if (!appName) return null;
    for (const rule of SOCIAL_KEYWORDS) {
      if (rule.match.test(appName)) {
        return rule.label;
      }
    }
    return null;
  }

  function parseDurationToMinutes(raw) {
    if (typeof raw === 'number' && !Number.isNaN(raw)) {
      // Heuristic: values > 1440 are likely seconds
      return raw > 1440 ? Math.round(raw / 60) : Math.round(raw);
    }
    const text = String(raw || '').trim();
    if (!text) return 0;

    // HH:MM:SS or MM:SS
    const colonParts = text.split(':').map((n) => Number(n));
    if (colonParts.length === 3 && colonParts.every((n) => !Number.isNaN(n))) {
      return Math.round(colonParts[0] * 60 + colonParts[1] + colonParts[2] / 60);
    }
    if (colonParts.length === 2 && colonParts.every((n) => !Number.isNaN(n))) {
      return Math.round(colonParts[0] + colonParts[1] / 60);
    }

    // "1h 25m" or "45m" or "90 min"
    let total = 0;
    const hMatch = text.match(/(\d+(?:[.,]\d+)?)\s*h/i);
    const mMatch = text.match(/(\d+(?:[.,]\d+)?)\s*m/i);
    if (hMatch || mMatch) {
      if (hMatch) total += parseFloat(hMatch[1].replace(',', '.')) * 60;
      if (mMatch) total += parseFloat(mMatch[1].replace(',', '.'));
      return Math.round(total);
    }

    const num = parseFloat(text.replace(',', '.'));
    if (!Number.isNaN(num)) {
      return num > 1440 ? Math.round(num / 60) : Math.round(num);
    }
    return 0;
  }

  function splitCsvLine(line, delimiter) {
    const out = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === delimiter && !inQuotes) {
        out.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    out.push(current.trim());
    return out;
  }

  function normalizeDate(raw, fallbackDate) {
    const text = String(raw || '').trim();
    if (!text) return fallbackDate;
    const iso = text.match(/(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
    const de = text.match(/(\d{2})\.(\d{2})\.(\d{4})/);
    if (de) return `${de[3]}-${de[2]}-${de[1]}`;
    return fallbackDate;
  }

  function parseCsvTracking(csvText, fallbackDate) {
    const lines = csvText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) return [];

    const delimiter = lines[0].includes(';') ? ';' : ',';
    const headers = splitCsvLine(lines[0], delimiter).map((h) => h.toLowerCase());

    const appIdx = headers.findIndex((h) => /app|name|package|application|platform/.test(h));
    const durIdx = headers.findIndex((h) => /duration|time|usage|minutes|dauer|zeit|min/.test(h));
    const dateIdx = headers.findIndex((h) => /date|day|datum|tag/.test(h));

    if (appIdx === -1 || durIdx === -1) return [];

    const aggregated = new Map();
    for (let i = 1; i < lines.length; i++) {
      const cols = splitCsvLine(lines[i], delimiter);
      const platform = detectSocialPlatform(cols[appIdx]);
      if (!platform) continue;

      const minutes = parseDurationToMinutes(cols[durIdx]);
      if (minutes <= 0) continue;

      const date = dateIdx >= 0 ? normalizeDate(cols[dateIdx], fallbackDate) : fallbackDate;
      const key = `${date}__${platform}`;
      aggregated.set(key, (aggregated.get(key) || 0) + minutes);
    }

    return Array.from(aggregated.entries()).map(([key, minutes]) => {
      const [date, platform] = key.split('__');
      return { date, platform, minutes, source: 'import' };
    });
  }

  function parseJsonTracking(jsonText, fallbackDate) {
    const data = JSON.parse(jsonText);
    const aggregated = new Map();

    const addEntry = (appName, minutes, date) => {
      const platform = detectSocialPlatform(appName);
      if (!platform || minutes <= 0) return;
      const key = `${date}__${platform}`;
      aggregated.set(key, (aggregated.get(key) || 0) + minutes);
    };

    // ActivityWatch bucket export format: { buckets: { ...: { events: [...] } } }
    if (data && data.buckets && typeof data.buckets === 'object') {
      for (const bucket of Object.values(data.buckets)) {
        const events = Array.isArray(bucket.events) ? bucket.events : [];
        for (const ev of events) {
          const appName = ev.data && (ev.data.app || ev.data.package || ev.data.title);
          const minutes = Math.round((Number(ev.duration) || 0) / 60);
          const date = normalizeDate(ev.timestamp, fallbackDate);
          addEntry(appName, minutes, date);
        }
      }
    } else if (Array.isArray(data)) {
      for (const item of data) {
        const appName = item.app || item.platform || item.name || item.package;
        const minutes = parseDurationToMinutes(item.minutes ?? item.duration ?? item.time);
        const date = normalizeDate(item.date || item.timestamp, fallbackDate);
        addEntry(appName, minutes, date);
      }
    }

    return Array.from(aggregated.entries()).map(([key, minutes]) => {
      const [date, platform] = key.split('__');
      return { date, platform, minutes, source: 'import' };
    });
  }

  function parseTrackingFile(filename, content, fallbackDate) {
    const today = fallbackDate || new Date().toISOString().slice(0, 10);
    if (filename.toLowerCase().endsWith('.json') || content.trim().startsWith('{') || content.trim().startsWith('[')) {
      return parseJsonTracking(content, today);
    }
    return parseCsvTracking(content, today);
  }

  global.QuestTrackingParser = {
    detectSocialPlatform,
    parseDurationToMinutes,
    parseTrackingFile
  };
})(typeof window !== 'undefined' ? window : globalThis);
