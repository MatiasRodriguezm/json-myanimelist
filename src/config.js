import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

dotenv.config({ path: path.join(rootDir, ".env") });

export const config = {
  port: Number(process.env.PORT || 4000),
  malClientId: process.env.MAL_CLIENT_ID || "fdfaa87254aa7ccb69b33147a5205743",
  simklClientId: process.env.SIMKL_CLIENT_ID || "0d620452abba0665e7646b01f74957173262ac7b4aab07b8daf66509dc9441f8",
  tmdbApiKey: process.env.TMDB_API_KEY || "f488298237fdc75bc52316481f5f8b67",
  tmdbApiToken: process.env.TMDB_API_TOKEN || "eyJhbGciOiJIUzI1NiJ9.eyJhdWQiOiJmNDg4Mjk4MjM3ZmRjNzViYzUyMzE2NDgxZjVmOGI2NyIsIm5iZiI6MTc4NTc3NDQ5NC41LCJzdWIiOiI2YTcwYzE5ZWU5YWRjODMwZjNhMjczMGUiLCJzY29wZXMiOlsiYXBpX3JlYWQiXSwidmVyc2lvbiI6MX0.DztoCObCbWwli0Qva8UrFAeZjb7epzMjv4R0NMTchLw",
  cronSchedule: process.env.CRON_SCHEDULE || "0 */6 * * *",
  syncOnStartup: process.env.SYNC_ON_STARTUP === "true" || process.env.SYNC_ON_STARTUP === undefined,
  syncApiKey: process.env.SYNC_API_KEY || "",
  paths: {
    root: rootDir,
    data: path.join(rootDir, "data"),
    anime: path.join(rootDir, "data", "anime"),
    reviews: path.join(rootDir, "data", "reviews"),
    progression: path.join(rootDir, "data", "progression"),
    progressionMissingJson: path.join(rootDir, "data", "progression_missing.json"),
    genres: path.join(rootDir, "data", "genres"),
    themes: path.join(rootDir, "data", "themes"),
    producersDir: path.join(rootDir, "data", "producers"),
    homeJson: path.join(rootDir, "data", "home.json"),
    popularYearJson: path.join(rootDir, "data", "popular_year.json"),
    producersJson: path.join(rootDir, "data", "producers.json"),
    discoverJson: path.join(rootDir, "data", "discover.json"),
    metadataIndexJson: path.join(rootDir, "data", "metadata_index.json"),
    statusJson: path.join(rootDir, "data", "status.json"),
    livechartScheduleJson: path.join(rootDir, "data", "livechart_past_schedule.json"),
    livechartMalMapJson: path.join(rootDir, "data", "livechart_mal_map.json"),
    simklCalendarJson: path.join(rootDir, "data", "simkl_calendar.json"),
    malSimklMapJson: path.join(rootDir, "data", "mal_simkl_map.json"),
    malTmdbMapJson: path.join(rootDir, "data", "mal_tmdb_map.json"),
  },
  // Límites para recolección automática
  collector: {
    homeRankingLimit: 25,
    seasonLimit: 500,
    discoverSectionLimit: 50,
    requestDelayMs: 250, // Respetar la API de MyAnimeList para evitar 429
    simklRequestDelayMs: 200, // Respetar la API de Simkl
    tmdbRequestDelayMs: 150, // Respetar la API de TheMovieDB
  },
};
