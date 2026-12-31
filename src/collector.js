import { config } from "./config.js";
import {
  DISCOVER_SECTIONS,
  getNextSeason,
  getPreviousSeason,
  getSeasonForDate,
  toSpanishSeason,
} from "./constants.js";
import { MalClient } from "./malClient.js";
import { toAnimeSummary } from "./mapper.js";
import { Storage } from "./storage.js";
import { syncLiveChart } from "./livechartScraper.js";
import { SimklClient } from "./simklClient.js";
import { TmdbClient } from "./tmdbClient.js";
import { fetchPopularYearAnime } from "./popularYearSync.js";
import { fetchTopProducers } from "./producerSync.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_RELEASE_WINDOW_DAYS = 21;

function parseIsoDateMs(dateStr) {
  if (!dateStr || typeof dateStr !== "string") return null;
  const clean = dateStr.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return null;
  const ms = Date.parse(`${clean}T00:00:00Z`);
  return Number.isNaN(ms) ? null : ms;
}

export function isRecentlyAiredOrEnded(anime, nowMs = Date.now(), windowDays = RECENT_RELEASE_WINDOW_DAYS) {
  if (!anime) return false;
  const endMs = parseIsoDateMs(anime.endDate || anime.end_date);
  const startMs = parseIsoDateMs(anime.startDate || anime.start_date);
  const refMs = endMs ?? startMs;
  if (refMs == null) return false;
  const diffDays = (nowMs - refMs) / DAY_MS;
  return diffDays >= -2 && diffDays <= windowDays;
}

export function shouldReuseMalDetails(existing, incoming, nowMs = Date.now()) {
  if (!existing || !existing.mal_details_updated_at) return false;
  const updatedMs = new Date(existing.mal_details_updated_at).getTime();
  if (Number.isNaN(updatedMs)) return false;

  const effectiveStatus = (incoming?.status || existing?.status || "").toLowerCase();
  const isFinished = effectiveStatus.includes("finish");
  const isRecent =
    isRecentlyAiredOrEnded(incoming, nowMs) ||
    isRecentlyAiredOrEnded(existing, nowMs);

  const maxMalAge = isRecent
    ? 1 * DAY_MS
    : isFinished
      ? 30 * DAY_MS
      : 5 * DAY_MS;
  const malAge = nowMs - updatedMs;
  if (malAge >= maxMalAge) return false;

  const statusChanged = Boolean(
    existing?.status &&
    incoming?.status &&
    existing.status.toLowerCase() !== incoming.status.toLowerCase()
  );
  if (statusChanged) return false;

  const incomingEpisodes = Number(incoming?.episodes ?? incoming?.num_episodes ?? 0);
  const existingEpisodes = Number(existing?.episodes ?? existing?.num_episodes ?? 0);
  if (incomingEpisodes > 0 && incomingEpisodes !== existingEpisodes) return false;

  const hasMissingCoreMetadata =
    !existing?.status ||
    !Array.isArray(existing?.genres) ||
    existing.genres.length === 0 ||
    (isFinished &&
      (existingEpisodes <= 0 ||
        (existing?.averageEpisodeDurationSeconds == null && existing?.average_episode_duration == null) ||
        (isRecent && existing?.score == null && existing?.mean == null)));

  return !hasMissingCoreMetadata;
}

export function shouldReuseSimklEpisodes(existing, animeData, nowMs = Date.now()) {
  if (!existing || !Array.isArray(existing.episodes_data) || existing.episodes_data.length === 0) {
    return false;
  }
  const effectiveStatus = (animeData?.status || existing?.status || "").toLowerCase();
  const isFinished = effectiveStatus.includes("finish");
  if (!isFinished) return false;

  const expectedEpisodes = Number(animeData?.episodes ?? animeData?.num_episodes ?? 0);
  if (expectedEpisodes > 0 && existing.episodes_data.length < expectedEpisodes) {
    return false;
  }

  const isRecent =
    isRecentlyAiredOrEnded(animeData, nowMs) ||
    isRecentlyAiredOrEnded(existing, nowMs);
  const hasMissingThumbnails = existing.episodes_data.some((ep) => !ep?.thumbnail);
  if (isRecent && hasMissingThumbnails) {
    return false;
  }

  return true;
}

function mergeEpisodeTranslations(freshEpisodes, existingEpisodes) {
  if (!Array.isArray(freshEpisodes) || freshEpisodes.length === 0) return freshEpisodes || [];
  if (!Array.isArray(existingEpisodes) || existingEpisodes.length === 0) return freshEpisodes;
  const existingByEp = new Map(existingEpisodes.map((ep) => [ep.episode, ep]));
  return freshEpisodes.map((ep) => {
    const prev = existingByEp.get(ep.episode);
    if (prev?.title_es && (!ep.title_es || ep.title_es.trim() === "") && prev.title === ep.title) {
      return { ...ep, title_es: prev.title_es };
    }
    return ep;
  });
}

function preserveExistingEnrichment(target, existing) {
  if (!existing) return target;
  const sameSynopsis =
    !target.synopsis ||
    !existing.synopsis ||
    target.synopsis.trim() === existing.synopsis.trim();
  return {
    ...target,
    synopsis_es: target.synopsis_es || (sameSynopsis ? existing.synopsis_es || null : null),
    translations_updated_at: target.translations_updated_at || (sameSynopsis ? existing.translations_updated_at || null : null),
    characters:
      Array.isArray(target.characters) && target.characters.length > 0
        ? target.characters
        : existing.characters || [],
  };
}

export class Collector {
  constructor(
    malClient = new MalClient(),
    simklClient = new SimklClient(),
    tmdbClient = new TmdbClient()
  ) {
    this.mal = malClient;
    this.simkl = simklClient;
    this.tmdb = tmdbClient;
    this.isRunning = false;
  }

  async run() {
    if (this.isRunning) {
      console.warn("[Collector] Ya hay una sincronización en curso. Se omite esta ejecución.");
      return;
    }

    this.isRunning = true;
    const startTime = Date.now();
    console.log(`\n==================================================`);
    console.log(`[Collector] Iniciando sincronización de Catálogos (MAL + LiveChart + Simkl + TMDb): ${new Date().toISOString()}`);
    console.log(`==================================================`);

    try {
      await Storage.initDirectories();

      // 1. Calcular temporadas
      const currentSeason = getSeasonForDate();
      const nextSeason = getNextSeason(currentSeason);
      const previousSeason = getPreviousSeason(currentSeason);
      console.log(`[Collector] Temporada actual: ${currentSeason.season} ${currentSeason.year}`);
      console.log(`[Collector] Próxima temporada: ${nextSeason.season} ${nextSeason.year}`);

      // 2. Recolectar Inicio (HomeFeed)
      console.log(`[Collector] Descargando datos de Inicio (Top Ranking, Temporada actual, Próxima y Populares del Año)...`);
      const [topRankingRes, currentSeasonRes, nextSeasonRes, previousSeasonRes, popularYearData, producersData] = await Promise.all([
        this.mal.getAnimeRanking("all", config.collector.homeRankingLimit),
        this.mal.getSeasonalAnime(currentSeason.year, currentSeason.season, config.collector.seasonLimit),
        this.mal.getSeasonalAnime(nextSeason.year, nextSeason.season, 100),
        this.mal.getSeasonalAnime(previousSeason.year, previousSeason.season, config.collector.seasonLimit).catch((err) => {
          console.warn(`[Collector] No se pudo consultar temporada anterior (${previousSeason.season} ${previousSeason.year}):`, err.message);
          return { data: [] };
        }),
        fetchPopularYearAnime().catch((err) => {
          console.error("[Collector] Error al sincronizar populares del año:", err.message);
          return { popularAnime: [], title: "Animes Más Populares", targetYear: new Date().getFullYear() };
        }),
        fetchTopProducers().catch((err) => {
          console.error("[Collector] Error al sincronizar compañías:", err.message);
          return [];
        }),
      ]);

      const previousSeasonCarryover = (previousSeasonRes.data || [])
        .map((item) => toAnimeSummary(item.node, true))
        .filter((anime) => {
          const status = (anime?.status || "").toLowerCase();
          return status === "currently_airing" || isRecentlyAiredOrEnded(anime);
        });

      const topAnime = (topRankingRes.data || []).map((item) => toAnimeSummary(item.node, true));

      // Ordenar temporada actual por score desc, usuarios desc
      const seasonalAnime = (currentSeasonRes.data || [])
        .map((item) => toAnimeSummary(item.node, true))
        .sort((a, b) => (b.score || 0) - (a.score || 0) || (b.numListUsers || 0) - (a.numListUsers || 0));

      // Ordenar próxima temporada por popularidad/usuarios desc
      const upcomingAnime = (nextSeasonRes.data || [])
        .map((item) => toAnimeSummary(item.node, true))
        .sort((a, b) => (b.numListUsers || 0) - (a.numListUsers || 0) || (b.score || 0) - (a.score || 0));

      const homeFeed = {
        featured: topAnime[0] || null,
        topAnime,
        seasonalAnime,
        upcomingAnime,
        popularYearAnime: popularYearData?.popularAnime || [],
        popularYearTitle: popularYearData?.title || `Animes Más Populares ${popularYearData?.targetYear || ""}`,
        popularYear: popularYearData?.targetYear || null,
        producers: producersData || [],
        currentSeasonTitle: `Temporada actual ${toSpanishSeason(currentSeason.season)} ${currentSeason.year}`,
        upcomingSeasonTitle: `Próxima Temporada ${toSpanishSeason(nextSeason.season)} ${nextSeason.year}`,
        updatedAt: new Date().toISOString(),
      };

      await Storage.saveHomeFeed(homeFeed);
      console.log(`[Collector] ✓ home.json preliminar guardado (${topAnime.length} top, ${seasonalAnime.length} temporada actual, ${upcomingAnime.length} próximos, ${homeFeed.popularYearAnime.length} populares del año).`);

      // 3. Recolectar Pestaña Descubrir
      console.log(`[Collector] Descargando secciones de Descubrir...`);
      const discoverRows = [];

      for (const section of DISCOVER_SECTIONS) {
        console.log(`  -> Obteniendo sección: ${section.title} (${section.sectionId})...`);
        let items = [];

        if (section.isOnaFilter) {
          // Filtrado especial para ONAs: consultar ranking 'all' y filtrar media_type 'ona'
          const onaScanRes = await this.mal.getAnimeRanking("all", 100, 0);
          items = (onaScanRes.data || [])
            .map((item) => toAnimeSummary(item.node, true))
            .filter((anime) => anime.media_type === "ona" || anime.type === "ONA");
        } else {
          const sectionRes = await this.mal.getAnimeRanking(
            section.rankingType,
            config.collector.discoverSectionLimit
          );
          items = (sectionRes.data || []).map((item) => toAnimeSummary(item.node, true));
        }

        discoverRows.push({
          sectionId: section.sectionId,
          rankingType: section.rankingType,
          title: section.title,
          items,
          totalCount: items.length,
        });
      }

      const discoverData = {
        rows: discoverRows,
        updatedAt: new Date().toISOString(),
      };

      await Storage.saveDiscover(discoverData);
      console.log(`[Collector] ✓ discover.json preliminar guardado (${discoverRows.length} secciones).`);

      // 4. Pre-guardar metadata de todos los animes de las listas y enriquecer con Simkl y TheMovieDB (TMDb)
      console.log(`[Collector] Inicializando índices masivos (Simkl + TMDb)...`);
      await Promise.all([this.simkl.init(), this.tmdb.init()]);

      console.log(`[Collector] Verificando metadata individual y enriqueciendo con Simkl y TMDb...`);
      const uniqueAnimeMap = new Map();

      // Recopilar animes de Home (prioridad a MAL sobre Jikan/popularYearAnime)
      for (const anime of [...topAnime, ...seasonalAnime, ...upcomingAnime, ...previousSeasonCarryover]) {
        if (anime && anime.id && !uniqueAnimeMap.has(anime.id)) {
          uniqueAnimeMap.set(anime.id, anime);
        }
      }
      for (const anime of popularYearData?.popularAnime || []) {
        if (anime && anime.id && !uniqueAnimeMap.has(anime.id)) {
          uniqueAnimeMap.set(anime.id, anime);
        }
      }

      // Recopilar animes de Descubrir (sin sobrescribir los ya cargados)
      for (const row of discoverRows) {
        for (const anime of row.items) {
          if (anime && anime.id && !uniqueAnimeMap.has(anime.id)) {
            uniqueAnimeMap.set(anime.id, anime);
          }
        }
      }

      let savedDetailsCount = 0;
      let malEnrichedCount = 0;
      let malReusedCount = 0;
      let simklEnrichedCount = 0;
      let simklReusedCount = 0;
      let tmdbEnrichedCount = 0;
      let tmdbReusedCount = 0;
      const enrichedMap = new Map();

      let currentIndex = 0;
      const totalCount = uniqueAnimeMap.size;

      for (const [id, summary] of uniqueAnimeMap) {
        currentIndex++;
        let animeData = { ...summary };
        const existing = await Storage.loadAnimeDetails(id);
        const nowMs = Date.now();
        const effectiveStatus = animeData.status || existing?.status || "";
        const isFinished = effectiveStatus.toLowerCase().includes("finish");

        // 4.0. Enriquecimiento de Detalles completos de MyAnimeList (related_anime, recommendations, etc.)
        const canReuseMal = shouldReuseMalDetails(existing, animeData, nowMs);

        if (canReuseMal) {
          animeData = preserveExistingEnrichment({
            ...animeData,
            status: animeData.status || existing.status || null,
            season: animeData.season || existing.season || null,
            year: animeData.year || existing.year || null,
            start_season: animeData.start_season || existing.start_season || null,
            averageEpisodeDurationSeconds: animeData.averageEpisodeDurationSeconds ?? existing.averageEpisodeDurationSeconds ?? null,
            average_episode_duration: animeData.average_episode_duration ?? existing.average_episode_duration ?? null,
            episodes: animeData.episodes ?? existing.episodes ?? null,
            num_episodes: animeData.num_episodes ?? existing.num_episodes ?? null,
            score: animeData.score ?? existing.score ?? null,
            mean: animeData.mean ?? existing.mean ?? null,
            genres: Array.isArray(animeData.genres) && animeData.genres.length > 0 ? animeData.genres : (existing.genres || []),
            studios: Array.isArray(animeData.studios) && animeData.studios.length > 0 ? animeData.studios : (existing.studios || []),
            broadcast: animeData.broadcast || existing.broadcast || null,
            pictures: Array.isArray(animeData.pictures) && animeData.pictures.length > 0 ? animeData.pictures : (existing.pictures || []),
            rank: existing.rank ?? animeData.rank,
            popularity: existing.popularity ?? animeData.popularity,
            num_scoring_users: existing.num_scoring_users ?? animeData.num_scoring_users,
            nsfw: existing.nsfw ?? animeData.nsfw,
            source: existing.source ?? animeData.source,
            rating: existing.rating ?? animeData.rating,
            background: existing.background ?? animeData.background,
            related_anime: existing.related_anime || [],
            related_manga: existing.related_manga || [],
            recommendations: existing.recommendations || [],
            statistics: existing.statistics ?? animeData.statistics,
            mal_details_updated_at: existing.mal_details_updated_at,
          }, existing);
          malReusedCount++;
        } else {
          try {
            const rawDetails = await this.mal.getAnimeDetails(id);
            if (rawDetails && rawDetails.id) {
              const fullDetails = toAnimeSummary(rawDetails);
              animeData = preserveExistingEnrichment({
                ...fullDetails,
                backdrop_url: existing?.backdrop_url || animeData.backdrop_url || null,
                logo_url: existing?.logo_url || animeData.logo_url || null,
                tmdb_id: existing?.tmdb_id || animeData.tmdb_id || null,
                tmdb_updated_at: existing?.tmdb_updated_at || null,
                simkl_id: existing?.simkl_id || animeData.simkl_id || null,
                episodes_data: existing?.episodes_data || [],
                specials_data: existing?.specials_data || [],
                mal_details_updated_at: new Date().toISOString(),
              }, existing);
              malEnrichedCount++;
            }
          } catch (malErr) {
            console.warn("[Collector] No se pudieron obtener detalles completos de MAL para anime " + id + " (" + summary.title + "):", malErr.message);
            if (existing) {
              animeData = preserveExistingEnrichment({
                ...animeData,
                related_anime: existing.related_anime || [],
                related_manga: existing.related_manga || [],
                recommendations: existing.recommendations || [],
                background: existing.background || null,
                source: existing.source || null,
                mal_details_updated_at: existing.mal_details_updated_at || null,
              }, existing);
            }
          }
        }

        if (currentIndex % 25 === 0 || currentIndex === totalCount) {
          console.log("  [Collector] Detalle individual: " + currentIndex + "/" + totalCount + " procesados (MAL: " + malEnrichedCount + " nuevos, " + malReusedCount + " en caché)...");
        }

        // 4.1. Enriquecimiento de Episodios Simkl
        if (shouldReuseSimklEpisodes(existing, animeData, nowMs)) {
          animeData.simkl_id = existing.simkl_id || null;
          animeData.episodes_data = existing.episodes_data;
          animeData.specials_data = existing.specials_data || [];
          simklReusedCount++;
        } else {
          try {
            const simklId = await this.simkl.resolveSimklId(id);
            if (simklId) {
              animeData.simkl_id = simklId;
              const { episodes, specials } = await this.simkl.fetchEpisodes(simklId);
              animeData.episodes_data =
                episodes.length > 0
                  ? mergeEpisodeTranslations(episodes, existing?.episodes_data)
                  : (existing?.episodes_data || []);
              animeData.specials_data =
                specials.length > 0
                  ? mergeEpisodeTranslations(specials, existing?.specials_data)
                  : (existing?.specials_data || []);
              if (episodes.length > 0 || specials.length > 0) {
                simklEnrichedCount++;
              }
            } else {
              animeData.simkl_id = existing?.simkl_id || null;
              animeData.episodes_data = existing?.episodes_data || [];
              animeData.specials_data = existing?.specials_data || [];
            }
          } catch (err) {
            console.warn(`[Collector] No se pudieron sincronizar episodios Simkl para anime ${id}:`, err.message);
            animeData.simkl_id = existing?.simkl_id || null;
            animeData.episodes_data = existing?.episodes_data || [];
            animeData.specials_data = existing?.specials_data || [];
          }
        }

        // 4.2. Enriquecimiento de Fondos 1080p y ClearLogos TMDb (con política de revalidación TTL)
        // Finalizados: revalidar cada 15 días. En emisión o próximos: revalidar cada 3 días.
        const tmdbAge = existing?.tmdb_updated_at ? Date.now() - new Date(existing.tmdb_updated_at).getTime() : Infinity;
        const maxTmdbAge = isFinished ? 15 * 24 * 60 * 60 * 1000 : 3 * 24 * 60 * 60 * 1000;
        const canReuseTmdb = existing && existing.backdrop_url && tmdbAge < maxTmdbAge;

        if (canReuseTmdb) {
          animeData.tmdb_id = existing.tmdb_id || null;
          animeData.backdrop_url = existing.backdrop_url;
          animeData.logo_url = existing.logo_url || null;
          animeData.tmdb_updated_at = existing.tmdb_updated_at;
          tmdbReusedCount++;
        } else {
          try {
            const { tmdbId, backdropUrl, logoUrl } = await this.tmdb.getAssetsForAnime(
              id,
              animeData.media_type || animeData.type
            );
            animeData.tmdb_id = tmdbId || existing?.tmdb_id || null;
            animeData.backdrop_url = backdropUrl || existing?.backdrop_url || null;
            animeData.logo_url = logoUrl || existing?.logo_url || null;
            animeData.tmdb_updated_at = new Date().toISOString();
            if (backdropUrl || logoUrl) {
              tmdbEnrichedCount++;
            }
          } catch (tmdbErr) {
            console.warn(`[Collector] No se pudieron sincronizar assets TMDb para anime ${id}:`, tmdbErr.message);
            animeData.tmdb_id = existing?.tmdb_id || null;
            animeData.backdrop_url = existing?.backdrop_url || null;
            animeData.logo_url = existing?.logo_url || null;
            animeData.tmdb_updated_at = existing?.tmdb_updated_at || null;
          }
        }

        enrichedMap.set(id, animeData);
        await Storage.saveAnimeDetails(id, animeData);
        savedDetailsCount++;
      }

      await this.tmdb.saveMapIfChanged();

      // Función auxiliar para transferir assets TMDb y Simkl a cualquier objeto de resumen
      const enrichSummary = (summary, details) => {
        if (!summary || !details) return;
        const bdrop = details.backdrop_url || summary.backdrop_url || null;
        summary.backdrop_url = bdrop ? bdrop.replace("image.tmdb.org/t/p/w1280", "image.tmdb.org/t/p/w780") : null;
        summary.logo_url = details.logo_url || summary.logo_url || null;
        summary.tmdb_id = details.tmdb_id || summary.tmdb_id || null;
        summary.tmdb_updated_at = details.tmdb_updated_at || summary.tmdb_updated_at || null;
        summary.simkl_id = details.simkl_id || summary.simkl_id || null;
        if (details.synopsis_es) summary.synopsis_es = details.synopsis_es;
      };

      // Guardar feeds finales con los backdrops y logos enriquecidos directamente en home.json y discover.json
      homeFeed.topAnime.forEach((a) => enrichSummary(a, enrichedMap.get(a.id)));
      homeFeed.seasonalAnime.forEach((a) => enrichSummary(a, enrichedMap.get(a.id)));
      homeFeed.upcomingAnime.forEach((a) => enrichSummary(a, enrichedMap.get(a.id)));
      homeFeed.featured = homeFeed.topAnime[0] || null;
      if (homeFeed.featured) {
        enrichSummary(homeFeed.featured, enrichedMap.get(homeFeed.featured.id));
      }
      homeFeed.updatedAt = new Date().toISOString();
      await Storage.saveHomeFeed(homeFeed);

      for (const row of discoverRows) {
        row.items.forEach((a) => enrichSummary(a, enrichedMap.get(a.id)));
      }
      discoverData.updatedAt = new Date().toISOString();
      await Storage.saveDiscover(discoverData);

      console.log(`[Collector] ✓ Metadata: ${savedDetailsCount} animes guardados.`);
      console.log(`[Collector]   -> MAL:   ${malEnrichedCount} detalles completos descargados, ${malReusedCount} reutilizados de caché.`);
      console.log(`[Collector]   -> Simkl: ${simklEnrichedCount} frescos, ${simklReusedCount} reutilizados de caché.`);
      console.log(`[Collector]   -> TMDb:  ${tmdbEnrichedCount} frescos, ${tmdbReusedCount} reutilizados de caché.`);
      console.log(`[Collector] ✓ home.json y discover.json actualizados con backdrops y clearlogos embebidos.`);

      // 5. Sincronizar días anteriores de LiveChart (Aislado con try/catch)
      try {
        const lcPayload = await syncLiveChart();
        if (lcPayload?.hiatus?.length > 0) {
          for (const h of lcPayload.hiatus) {
            if (h.malId && Storage.hasAnimeDetails(h.malId)) {
              const details = await Storage.loadAnimeDetails(h.malId);
              if (details) {
                details.is_hiatus = true;
                details.hiatus_note = h.note || "Hiatus";
                await Storage.saveAnimeDetails(h.malId, details);
              }
            }
          }
        }
      } catch (lcError) {
        console.warn("[Collector] Advertencia: Falló recolección de LiveChart, conservando datos previos:", lcError.message);
      }

      const durationSeconds = ((Date.now() - startTime) / 1000).toFixed(1);
      const statusData = {
        status: "success",
        lastSync: new Date().toISOString(),
        durationSeconds: Number(durationSeconds),
        uniqueAnimesInCatalog: uniqueAnimeMap.size,
        totalCachedAnimeFiles: (await Storage.getStats()).cachedAnimeCount,
        malEnrichedCount,
        malReusedCount,
        simklEnrichedCount,
        simklReusedCount,
        tmdbEnrichedCount,
        tmdbReusedCount,
      };
      await Storage.saveStatus(statusData);

      console.log(`==================================================`);
      console.log(`[Collector] Sincronización completada en ${durationSeconds} segundos.`);
      console.log(`==================================================\n`);
    } catch (error) {
      console.error("[Collector] Error crítico durante la sincronización:", error);
      await Storage.saveStatus({
        status: "error",
        lastSync: new Date().toISOString(),
        errorMessage: error.message,
      });
    } finally {
      this.isRunning = false;
    }
  }
}

// Ejecución directa desde consola: `node src/collector.js` o `npm run sync`
if (process.argv[1]?.endsWith("collector.js")) {
  const collector = new Collector();
  collector.run().then(() => process.exit(0));
}
