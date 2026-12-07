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
    const distanceKmByDate = {};
    const heartRateByDate = {};
    const spo2ByDate = {};

    // Read sleep stages grouped by parent sleep session row_id
    const stagesByParent = new Map();
    try {
      const stageRes = db.exec(
        'SELECT parent_key, stage_type, SUM(stage_end_time - stage_start_time) FROM sleep_stages_table GROUP BY parent_key, stage_type'
      );
      if (stageRes.length > 0) {
        for (const row of stageRes[0].values) {
          const parentKey = Number(row[0]);
          const stageType = Number(row[1]);
          const mins = Math.round((Number(row[2]) || 0) / 60000);
          if (!stagesByParent.has(parentKey)) {
            stagesByParent.set(parentKey, { awake: 0, light: 0, deep: 0, rem: 0 });
          }
          const st = stagesByParent.get(parentKey);
          if (stageType === 1 || stageType === 3) st.awake += mins;
          else if (stageType === 4 || stageType === 2) st.light += mins;
          else if (stageType === 5) st.deep += mins;
          else if (stageType === 6) st.rem += mins;
        }
      }
    } catch {
      // ignore if table absent
    }

    try {
      const sleepRes = db.exec(
        'SELECT row_id, start_time, end_time, title FROM sleep_session_record_table ORDER BY start_time DESC LIMIT 60'
      );
      if (sleepRes.length > 0) {
        for (const row of sleepRes[0].values) {
          const rowId = Number(row[0]);
          const startMs = Number(row[1]);
          const endMs = Number(row[2]);
          if (!startMs || !endMs || endMs <= startMs) continue;
          const durationMinutes = Math.round((endMs - startMs) / 60000);
          const stages = stagesByParent.get(rowId) || null;
          // Assign sleep to the wake-up date (end_time)
          sleep.push({
            id: `hc-s-${startMs}`,
            startMs,
            endMs,
            date: epochMsToLocalDate(endMs),
            startTime: epochMsToLocalHHMM(startMs),
            endTime: epochMsToLocalHHMM(endMs),
            durationMinutes,
            stages,
            title: row[3] || 'Schlaf'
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

    try {
      const distRes = db.exec(
        'SELECT local_date, SUM(distance) FROM distance_record_table GROUP BY local_date ORDER BY local_date DESC LIMIT 45'
      );
      if (distRes.length > 0) {
        for (const row of distRes[0].values) {
          const ld = Number(row[0]);
          const meters = Number(row[1]) || 0;
          if (ld > 0 && meters > 0) {
            distanceKmByDate[localDateDaysToIso(ld)] = Math.round((meters / 1000) * 100) / 100;
          }
        }
      }
    } catch {
      // ignore
    }

    try {
      const hrRes = db.exec(`
        SELECT hr.local_date, MIN(s.beats_per_minute), AVG(s.beats_per_minute), MAX(s.beats_per_minute), COUNT(*)
        FROM heart_rate_record_table hr
        JOIN heart_rate_record_series_table s ON s.parent_key = hr.row_id
        WHERE s.beats_per_minute > 30 AND s.beats_per_minute < 230
        GROUP BY hr.local_date
        ORDER BY hr.local_date DESC
        LIMIT 45
      `);
      if (hrRes.length > 0) {
        for (const row of hrRes[0].values) {
          const ld = Number(row[0]);
          if (ld > 0) {
            heartRateByDate[localDateDaysToIso(ld)] = {
              min: Math.round(Number(row[1]) || 0),
              avg: Math.round(Number(row[2]) || 0),
              max: Math.round(Number(row[3]) || 0),
              samples: Number(row[4]) || 0
            };
          }
        }
      }
    } catch {
      // ignore
    }

    try {
      const spo2Res = db.exec(
        'SELECT local_date, AVG(percentage) FROM oxygen_saturation_record_table GROUP BY local_date ORDER BY local_date DESC LIMIT 30'
      );
      if (spo2Res.length > 0) {
        for (const row of spo2Res[0].values) {
          const ld = Number(row[0]);
          const pct = Math.round((Number(row[1]) || 0) * 10) / 10;
          if (ld > 0 && pct > 0) spo2ByDate[localDateDaysToIso(ld)] = pct;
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
      distanceKmByDate,
      heartRateByDate,
      spo2ByDate,
      syncedAt: new Date().toISOString()
    };
  }

  global.QuestHealthConnect = {
    parseHealthConnectZip
  };
})(typeof window !== 'undefined' ? window : globalThis);
