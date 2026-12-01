import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { Storage } from "./storage.js";

const JIKAN_BASE_URL = process.env.JIKAN_API_URL || "https://animejikanapi-7p32.onrender.com";
const DELAY_MS = 300;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(url, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "AnimeHub-Review-Sync/1.0" },
      });
      if (res.ok) {
        return await res.json();
      }
      if (res.status === 404) {
        return { hasNextPage: false, lastVisiblePage: 1, results: [] };
      }
      console.warn(`[ReviewSync] HTTP ${res.status} en ${url} (Intento ${attempt}/${maxRetries})`);
    } catch (err) {
      console.warn(`[ReviewSync] Error de red en ${url}: ${err.message} (Intento ${attempt}/${maxRetries})`);
    }
    await sleep(attempt * 1200);
  }
  return null;
}

export async function syncAnimeReviews() {
  console.log(`\n==================================================`);
  console.log(`[ReviewSync] Iniciando sincronización de reseñas desde ${JIKAN_BASE_URL}`);
  console.log(`==================================================`);

  await Storage.initDirectories();
  const animeDir = config.paths.anime;
  const files = await fs.readdir(animeDir);
  const jsonFiles = files.filter((f) => f.endsWith(".json"));

  const pending = [];
  for (const file of jsonFiles) {
    const id = Number(path.basename(file, ".json"));
    if (!id || Number.isNaN(id)) continue;
    if (!Storage.hasAnimeReviews(id)) {
      pending.push(id);
    }
  }

  const maxPerRun = Number(process.env.REVIEW_SYNC_LIMIT || 0);
  const toProcess = maxPerRun > 0 ? pending.slice(0, maxPerRun) : pending;

  console.log(`[ReviewSync] ${jsonFiles.length} animes totales, ${pending.length} sin reseñas cacheadas. Procesando ${toProcess.length}...`);

  let count = 0;
  let successCount = 0;
  let errors = 0;

  for (const id of toProcess) {
    count++;
    process.stdout.write(`[ReviewSync] [${count}/${toProcess.length}] ID ${id}... `);

    try {
      const res = await fetchWithRetry(`${JIKAN_BASE_URL}/anime/${id}/reviews`);
      if (res && Array.isArray(res.results)) {
        const payload = {
          animeId: id,
          updatedAt: new Date().toISOString(),
          hasNextPage: Boolean(res.hasNextPage),
          lastVisiblePage: Number(res.lastVisiblePage || 1),
          results: res.results,
        };
        await Storage.saveAnimeReviews(id, payload);
        successCount++;
        console.log(`✓ (${res.results.length} reseñas)`);
      } else {
        console.log(`✗ Respuesta inválida`);
        errors++;
      }
    } catch (err) {
      console.log(`✗ Error: ${err.message}`);
      errors++;
    }

    await sleep(DELAY_MS);
  }

  console.log(`\n==================================================`);
  console.log(`[ReviewSync] Finalizado: ${count} procesados, ${successCount} guardados, ${errors} errores.`);
  console.log(`==================================================\n`);
}

if (process.argv[1]?.endsWith("reviewSync.js")) {
  syncAnimeReviews().catch((e) => {
    console.error("[ReviewSync] Error fatal:", e);
    process.exit(1);
  });
}
