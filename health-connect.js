/**
 * Client-side Reader für Android Health Connect Scheduled Export (`Health Connect.zip`).
 * Entpackt `health_connect_export.db` (SQLite) lokal im Browser via JSZip + sql.js.
 * Liest Schlaf (`sleep_session_record_table`) und Trainings (`exercise_session_record_table`).
 */
(function (global) {
  const SQL_WASM_BASE = 'https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/';

  const EXERCISE_TYPES = {
    2: 'Badminton',
    4: 'Baseball',
    5: 'Basketball',
    8: 'Radfahren',
    11: 'Boxen',
    13: 'Calisthenics',
    16: 'Tanzen',
    25: 'Crosstrainer',
    29: 'HIIT',
    31: 'Wandern',
    35: 'Kampfsport',
    44: 'Pilates',
    46: 'Rudern',
    48: 'Klettern',
    53: 'Krafttraining',
    56: 'Laufen',
    57: 'Laufband',
    61: 'Skifahren',
    64: 'Fußball',
    73: 'Dehnen',
    74: 'Schwimmen',
    78: 'Tennis',
    79: 'Gehen',
    80: 'Gewichtheben',
    83: 'Yoga'
  };

  let sqlPromise = null;

  function getSqlJs() {
    if (!sqlPromise) {
      if (typeof global.initSqlJs !== 'function') {
        return Promise.reject(new Error('sql.js nicht geladen'));
      }
      sqlPromise = global.initSqlJs({
        locateFile: (file) => SQL_WASM_BASE + file
      });
    }
    return sqlPromise;
  }

  function epochMsToLocalDate(ms) {
    const d = new Date(Number(ms));
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function epochMsToLocalHHMM(ms) {
    const d = new Date(Number(ms));
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function localDateDaysToIso(daysSinceEpoch) {
    const d = new Date(Date.UTC(1970, 0, 1 + Number(daysSinceEpoch)));
    return d.toISOString().slice(0, 10);
  }

  async function parseHealthConnectZip(arrayBuffer) {
    if (typeof global.JSZip === 'undefined') {
      throw new Error('JSZip nicht geladen');
    }
    const zip = await global.JSZip.loadAsync(arrayBuffer);
    const dbEntryName = Object.keys(zip.files).find((n) => n.endsWith('.db') || n.toLowerCase().includes('health_connect'));
    if (!dbEntryName) {
      throw new Error('Keine SQLite-Datenbank in Health Connect.zip gefunden');
    }

    const dbBytes = await zip.files[dbEntryName].async('uint8array');
    const SQL = await getSqlJs();
    const db = new SQL.Database(dbBytes);

    const sleep = [];
    const workouts = [];
    const stepsByDate = {};
    const caloriesByDate = {};

    try {
      const sleepRes = db.exec(
        'SELECT start_time, end_time, title FROM sleep_session_record_table ORDER BY start_time DESC LIMIT 60'
      );
      if (sleepRes.length > 0) {
        for (const row of sleepRes[0].values) {
          const startMs = Number(row[0]);
          const endMs = Number(row[1]);
          if (!startMs || !endMs || endMs <= startMs) continue;
          const durationMinutes = Math.round((endMs - startMs) / 60000);
          // Assign sleep to the wake-up date (end_time)
          sleep.push({
            date: epochMsToLocalDate(endMs),
            startTime: epochMsToLocalHHMM(startMs),
            endTime: epochMsToLocalHHMM(endMs),
            durationMinutes,
            title: row[2] || 'Schlaf'
          });
        }
      }
    } catch {
      // table may be empty or absent
    }

    try {
      const exRes = db.exec(
        'SELECT start_time, end_time, exercise_type, title FROM exercise_session_record_table ORDER BY start_time DESC LIMIT 120'
      );
      if (exRes.length > 0) {
        for (const row of exRes[0].values) {
          const startMs = Number(row[0]);
          const endMs = Number(row[1]);
          const exType = Number(row[2]);
          if (!startMs || !endMs || endMs <= startMs) continue;
          const durationMinutes = Math.max(1, Math.round((endMs - startMs) / 60000));
          workouts.push({
            id: `hc-w-${startMs}`,
            startMs,
            endMs,
            date: epochMsToLocalDate(startMs),
            startTime: epochMsToLocalHHMM(startMs),
            endTime: epochMsToLocalHHMM(endMs),
            durationMinutes,
            title: row[3] || EXERCISE_TYPES[exType] || 'Training'
          });
        }
      }
    } catch {
      // table may be empty or absent
    }

    try {
      const stepsRes = db.exec(
        'SELECT local_date, SUM(count) FROM steps_record_table GROUP BY local_date ORDER BY local_date DESC LIMIT 45'
      );
      if (stepsRes.length > 0) {
        for (const row of stepsRes[0].values) {
          const ld = Number(row[0]);
          const cnt = Math.round(Number(row[1]) || 0);
          if (ld > 0 && cnt > 0) stepsByDate[localDateDaysToIso(ld)] = cnt;
        }
      }
    } catch {
      // ignore
    }

    try {
      const calRes = db.exec(
        'SELECT local_date, SUM(energy) FROM active_calories_burned_record_table GROUP BY local_date ORDER BY local_date DESC LIMIT 45'
      );
      if (calRes.length > 0) {
        for (const row of calRes[0].values) {
          const ld = Number(row[0]);
          const kcal = Math.round((Number(row[1]) || 0) / 1000);
          if (ld > 0 && kcal > 0) caloriesByDate[localDateDaysToIso(ld)] = kcal;
        }
      }
    } catch {
      // ignore
    }

    db.close();
    return {
      sleep,
      workouts,
      stepsByDate,
      caloriesByDate,
      syncedAt: new Date().toISOString()
    };
  }

  global.QuestHealthConnect = {
    parseHealthConnectZip
  };
})(typeof window !== 'undefined' ? window : globalThis);
