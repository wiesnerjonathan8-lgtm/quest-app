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
    const hrvByDate = {};
    const hrAlerts = [];
    let baselineAvgBpm = 0;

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
        'SELECT local_date, AVG(percentage), MIN(percentage), MAX(time) FROM oxygen_saturation_record_table GROUP BY local_date ORDER BY local_date DESC LIMIT 30'
      );
      if (spo2Res.length > 0) {
        for (const row of spo2Res[0].values) {
          const ld = Number(row[0]);
          const pct = Math.round((Number(row[1]) || 0) * 10) / 10;
          const minPct = Math.round((Number(row[2]) || 0) * 10) / 10;
          const ts = Number(row[3]) || 0;
          if (ld > 0 && pct > 0) {
            const iso = localDateDaysToIso(ld);
            spo2ByDate[iso] = pct;
            if (minPct > 0 && minPct < 94 && ts > 0) {
              hrAlerts.push({
                id: `hc-spo2-${ts}`,
                kind: 'low_spo2',
                severity: 'high',
                date: iso,
                startMs: ts,
                endMs: ts + 15 * 60000,
                startTime: epochMsToLocalHHMM(ts),
                endTime: epochMsToLocalHHMM(ts + 15 * 60000),
                peakBpm: null,
                value: minPct,
                title: `Niedriger SpO2 (${minPct}%)`
              });
            }
          }
        }
      }
    } catch {
      // ignore
    }

    // Optional HRV table (if synced by future Samsung Health / watch update)
    try {
      const hrvRes = db.exec(
        'SELECT local_date, AVG(heart_rate_variability_millis) FROM heart_rate_variability_rmssd_record_table GROUP BY local_date ORDER BY local_date DESC LIMIT 30'
      );
      if (hrvRes.length > 0) {
        for (const row of hrvRes[0].values) {
          const ld = Number(row[0]);
          const ms = Math.round(Number(row[1]) || 0);
          if (ld > 0 && ms > 0) hrvByDate[localDateDaysToIso(ld)] = ms;
        }
      }
    } catch {
      // ignore
    }

    // Enrich workouts with avg/max BPM & detect non-workout high-BPM / stress spikes & low-BPM extremes
    try {
      const cutoffMs = Date.now() - 30 * 86400000;
      const seriesRes = db.exec(
        `SELECT epoch_millis, beats_per_minute FROM heart_rate_record_series_table WHERE epoch_millis >= ${Math.floor(cutoffMs)} AND beats_per_minute > 30 AND beats_per_minute < 230 ORDER BY epoch_millis ASC`
      );
      if (seriesRes.length > 0) {
        const samples = seriesRes[0].values.map((r) => ({ ms: Number(r[0]), bpm: Number(r[1]) }));

        // Attach avgBpm & maxBpm to each workout
        for (const w of workouts) {
          let sum = 0;
          let cnt = 0;
          let maxB = 0;
          for (const s of samples) {
            if (s.ms >= w.startMs && s.ms <= w.endMs) {
              sum += s.bpm;
              cnt += 1;
              if (s.bpm > maxB) maxB = s.bpm;
            }
          }
          if (cnt > 0) {
            w.avgBpm = Math.round(sum / cnt);
            w.maxBpm = Math.round(maxB);
          }
        }

        const isInsideWorkout = (ms) => workouts.some((w) => ms >= w.startMs - 600000 && ms <= w.endMs + 600000);
        const isInsideSleep = (ms) => sleep.some((sl) => ms >= sl.startMs - 300000 && ms <= sl.endMs + 300000);

        // Compute personal awake non-workout baseline BPM
        let baseSum = 0;
        let baseCnt = 0;
        for (const s of samples) {
          if (!isInsideWorkout(s.ms) && !isInsideSleep(s.ms)) {
            baseSum += s.bpm;
            baseCnt += 1;
          }
        }
        baselineAvgBpm = baseCnt > 0 ? Math.round(baseSum / baseCnt) : 72;
        const highThreshold = Math.max(100, baselineAvgBpm + 25);

        // Collect & cluster high-BPM / stress spikes outside workouts (cluster window: 25 min)
        const highSpikes = samples.filter((s) => s.bpm >= highThreshold && !isInsideWorkout(s.ms));
        let cluster = null;
        const flushCluster = () => {
          if (!cluster) return;
          const endMs = Math.max(cluster.endMs, cluster.startMs + 15 * 60000);
          const avgB = Math.round(cluster.sum / cluster.cnt);
          hrAlerts.push({
            id: `hc-hr-${cluster.startMs}`,
            kind: 'high_hr',
            severity: cluster.peak >= 115 ? 'high' : 'elevated',
            date: epochMsToLocalDate(cluster.startMs),
            startMs: cluster.startMs,
            endMs,
            startTime: epochMsToLocalHHMM(cluster.startMs),
            endTime: epochMsToLocalHHMM(endMs),
            peakBpm: Math.round(cluster.peak),
            avgBpm: avgB,
            samples: cluster.cnt,
            title: cluster.peak >= 115
              ? `Hoher Puls / Stress (${Math.round(cluster.peak)} bpm)`
              : `Stress / Puls-Spitze (${Math.round(cluster.peak)} bpm)`
          });
          cluster = null;
        };

        for (const s of highSpikes) {
          if (cluster && s.ms - cluster.endMs <= 25 * 60000) {
            cluster.endMs = s.ms;
            cluster.peak = Math.max(cluster.peak, s.bpm);
            cluster.sum += s.bpm;
            cluster.cnt += 1;
          } else {
            flushCluster();
            cluster = { startMs: s.ms, endMs: s.ms, peak: s.bpm, sum: s.bpm, cnt: 1 };
          }
        }
        flushCluster();

        // Also detect very low awake BPM extremes (<= 45 bpm outside sleep)
        const lowSpikes = samples.filter((s) => s.bpm <= 45 && !isInsideSleep(s.ms));
        let lowCluster = null;
        const flushLow = () => {
          if (!lowCluster) return;
          const endMs = Math.max(lowCluster.endMs, lowCluster.startMs + 15 * 60000);
          hrAlerts.push({
            id: `hc-lowhr-${lowCluster.startMs}`,
            kind: 'low_hr',
            severity: 'elevated',
            date: epochMsToLocalDate(lowCluster.startMs),
            startMs: lowCluster.startMs,
            endMs,
            startTime: epochMsToLocalHHMM(lowCluster.startMs),
            endTime: epochMsToLocalHHMM(endMs),
            peakBpm: Math.round(lowCluster.minBpm),
            avgBpm: Math.round(lowCluster.minBpm),
            samples: lowCluster.cnt,
            title: `Niedriger Puls (${Math.round(lowCluster.minBpm)} bpm)`
          });
          lowCluster = null;
        };
        for (const s of lowSpikes) {
          if (lowCluster && s.ms - lowCluster.endMs <= 25 * 60000) {
            lowCluster.endMs = s.ms;
            lowCluster.minBpm = Math.min(lowCluster.minBpm, s.bpm);
            lowCluster.cnt += 1;
          } else {
            flushLow();
            lowCluster = { startMs: s.ms, endMs: s.ms, minBpm: s.bpm, cnt: 1 };
          }
        }
        flushLow();
      }
    } catch {
      // ignore
    }

    hrAlerts.sort((a, b) => b.startMs - a.startMs);

    db.close();
    return {
      sleep,
      workouts,
      stepsByDate,
      caloriesByDate,
      distanceKmByDate,
      heartRateByDate,
      spo2ByDate,
      hrvByDate,
      hrAlerts,
      baselineAvgBpm,
      syncedAt: new Date().toISOString()
    };
  }

  global.QuestHealthConnect = {
    parseHealthConnectZip
  };
})(typeof window !== 'undefined' ? window : globalThis);
