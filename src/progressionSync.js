import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { Storage } from "./storage.js";

const ANIME_STATS_BASE = "https://anime-stats.net/api/v4";
const DELAY_MS = 350;
const MISSING_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJsonWithRetry(url, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; AnimeHub-Progression-Sync/1.0)",
          Accept: "application/json",
        },
      });
      if (res.ok) {
        return await res.json();
      }
      if (res.status === 404) {
        return { error: true, status: 404 };
      }
      console.warn(`[ProgressionSync] HTTP ${res.status} en ${url} (Intento ${attempt}/${maxRetries})`);
    } catch (err) {
      console.warn(`[ProgressionSync] Error de red en ${url}: ${err.message} (Intento ${attempt}/${maxRetries})`);
    }
    await sleep(attempt * 1200);
  }
  return null;
}

async function getExpectedEpisodeCount(malId) {
  const animeData = await Storage.readJsonSafe(path.join(config.paths.anime, `${malId}.json`));
  const count = Number(animeData?.episodes || animeData?.num_episodes || 0);
  return Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
}

function normalizeEpisodes(rawAnime, maxEpisodes = 0) {
  if (!rawAnime || rawAnime.single_data === true || !Array.isArray(rawAnime.eps)) {
    return [];
  }
  const byEp = new Map();
  for (const item of rawAnime.eps) {
    const ep = Number(item.id ?? item.episode);
    const score = Number(item.malRating);
    const votes = Number(item.malUserScores || 0);
    if (!Number.isFinite(ep) || ep <= 0 || !Number.isFinite(score) || score <= 0) {
      continue;
    }
    if (maxEpisodes > 0 && ep > maxEpisodes) {
      continue;
    }
    byEp.set(ep, {
      ep,
      score: Math.round(score * 100) / 100,
      votes: Number.isFinite(votes) && votes > 0 ? Math.trunc(votes) : 0,
    });
  }
  return Array.from(byEp.values()).sort((a, b) => a.ep - b.ep);
}

async function trimExistingProgressionFiles() {
  const progFiles = await fs.readdir(config.paths.progression);
  let trimmed = 0;
  for (const file of progFiles) {
    if (!file.endsWith(".json")) continue;
    const id = Number(path.basename(file, ".json"));
    if (!id || Number.isNaN(id)) continue;
    const maxEpisodes = await getExpectedEpisodeCount(id);
    if (maxEpisodes <= 0) continue;
    const data = await Storage.loadAnimeProgression(id);
    if (!data || !Array.isArray(data.eps)) continue;
    const filtered = data.eps.filter((e) => Number(e.ep) > 0 && Number(e.ep) <= maxEpisodes);
    if (filtered.length !== data.eps.length) {
      if (filtered.length === 0) {
        await fs.unlink(path.join(config.paths.progression, file));
      } else {
        await Storage.saveAnimeProgression(id, { ...data, eps: filtered });
      }
      trimmed++;
    }
  }
  if (trimmed > 0) {
    console.log(`[ProgressionSync] Recortados episodios extra en ${trimmed} archivos existentes.`);
  }
}

function mergeEpisodes(existingEps, incomingEps, maxEpisodes = 0) {
  const byEp = new Map();
  for (const item of [...(existingEps || []), ...(incomingEps || [])]) {
    const ep = Number(item?.ep);
    const score = Number(item?.score);
    const votes = Number(item?.votes || 0);
    if (!Number.isFinite(ep) || ep <= 0 || !Number.isFinite(score) || score <= 0) continue;
    if (maxEpisodes > 0 && ep > maxEpisodes) continue;
    byEp.set(ep, {
      ep,
      score: Math.round(score * 100) / 100,
      votes: Number.isFinite(votes) && votes > 0 ? Math.trunc(votes) : 0,
    });
  }
  return Array.from(byEp.values()).sort((a, b) => a.ep - b.ep);
}

async function syncCurrentSeason() {
  console.log("[ProgressionSync] Sincronizando temporada actual desde /anime/current-anime...");
  const res = await fetchJsonWithRetry(`${ANIME_STATS_BASE}/anime/current-anime`);
  const list = res?.data?.anime;
  if (!Array.isArray(list)) {
    console.warn("[ProgressionSync] No se pudo obtener /anime/current-anime.");
    return 0;
  }

  let saved = 0;
  for (const anime of list) {
    const malId = Number(anime?.malId);
    if (!malId || Number.isNaN(malId)) continue;
    const maxEpisodes = (await getExpectedEpisodeCount(malId)) || Number(anime?.episodes || 0);
    const currentEps = normalizeEpisodes(anime, maxEpisodes);
    const existing = await Storage.loadAnimeProgression(malId);
    let mergedEps = mergeEpisodes(existing?.eps, currentEps, maxEpisodes);

    if (mergedEps.length > 0 && mergedEps[0].ep > 1) {
      const fullRes = await fetchJsonWithRetry(`${ANIME_STATS_BASE}/anime/show/${malId}`);
      if (fullRes && !fullRes.error && fullRes.data?.anime) {
        const fullEps = normalizeEpisodes(fullRes.data.anime, maxEpisodes);
        mergedEps = mergeEpisodes(fullEps, mergedEps, maxEpisodes);
      }
      await sleep(DELAY_MS);
    }

    if (mergedEps.length === 0) continue;

    await Storage.saveAnimeProgression(malId, {
      malId,
      updatedAt: new Date().toISOString(),
      eps: mergedEps,
    });
    saved++;
  }
  console.log(`[ProgressionSync] Temporada actual: ${saved} animes actualizados.`);
  return saved;
}

export async function syncAnimeProgression() {
  console.log(`\n==================================================`);
  console.log(`[ProgressionSync] Iniciando sincronización desde ${ANIME_STATS_BASE}`);
  console.log(`==================================================`);

  await Storage.initDirectories();
  await trimExistingProgressionFiles();
  await syncCurrentSeason();

  const missingMap = (await Storage.readJsonSafe(config.paths.progressionMissingJson)) || {};
  const now = Date.now();
  const files = await fs.readdir(config.paths.anime);
  const jsonFiles = files.filter((f) => f.endsWith(".json"));

  const pending = [];
  for (const file of jsonFiles) {
    const id = Number(path.basename(file, ".json"));
    if (!id || Number.isNaN(id)) continue;
    if (Storage.hasAnimeProgression(id)) {
      const existing = await Storage.loadAnimeProgression(id);
      if (existing?.eps?.length > 0 && existing.eps[0].ep <= 1) {
        continue;
      }
    }

    const missingTs = Number(missingMap[String(id)] || 0);
    if (missingTs > 0 && now - missingTs < MISSING_TTL_MS) {
      continue;
    }
    pending.push(id);
  }

  const maxPerRun = Number(process.env.PROGRESSION_SYNC_LIMIT || 0);
  const toProcess = maxPerRun > 0 ? pending.slice(0, maxPerRun) : pending;

  console.log(`[ProgressionSync] ${jsonFiles.length} animes totales, ${pending.length} pendientes. Procesando ${toProcess.length}...`);

  let count = 0;
  let savedCount = 0;
  let skippedCount = 0;
  let errors = 0;

  for (const id of toProcess) {
    count++;
    process.stdout.write(`[ProgressionSync] [${count}/${toProcess.length}] MAL ID ${id}... `);

    try {
      const res = await fetchJsonWithRetry(`${ANIME_STATS_BASE}/anime/show/${id}`);
      if (!res) {
        console.log("✗ Error de red");
        errors++;
      } else if (res.error || !res.data?.anime) {
        missingMap[String(id)] = now;
        skippedCount++;
        console.log("- Sin datos en anime-stats");
      } else {
        const maxEpisodes = (await getExpectedEpisodeCount(id)) || Number(res.data.anime?.episodes || 0);
        const eps = normalizeEpisodes(res.data.anime, maxEpisodes);
        if (eps.length === 0) {
          missingMap[String(id)] = now;
          skippedCount++;
          console.log("- Sin progresión por episodio");
        } else {
          delete missingMap[String(id)];
          await Storage.saveAnimeProgression(id, {
            malId: id,
            updatedAt: new Date().toISOString(),
            eps,
          });
          savedCount++;
          console.log(`✓ (${eps.length} eps)`);
        }
      }
    } catch (err) {
      console.log(`✗ Error: ${err.message}`);
      errors++;
    }

    await sleep(DELAY_MS);
  }

  await Storage.writeJsonAtomic(config.paths.progressionMissingJson, missingMap);

  console.log(`\n==================================================`);
  console.log(`[ProgressionSync] Finalizado: ${count} procesados, ${savedCount} guardados, ${skippedCount} sin progresión, ${errors} errores.`);
  console.log(`==================================================\n`);
}

if (process.argv[1]?.endsWith("progressionSync.js")) {
  syncAnimeProgression().catch((e) => {
    console.error("[ProgressionSync] Error fatal:", e);
    process.exit(1);
  });
}
