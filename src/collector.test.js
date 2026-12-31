import test from "node:test";
import assert from "node:assert/strict";
import { getPreviousSeason } from "./constants.js";
import {
  isRecentlyAiredOrEnded,
  shouldReuseMalDetails,
  shouldReuseSimklEpisodes,
} from "./collector.js";

const DEC_31_2026 = Date.parse("2026-12-31T17:00:00Z");
const JAN_05_2027 = Date.parse("2027-01-05T17:00:00Z");

test("getPreviousSeason handles year rollover from winter to previous fall", () => {
  assert.deepEqual(getPreviousSeason({ year: 2027, season: "winter" }), {
    year: 2026,
    season: "fall",
  });
  assert.deepEqual(getPreviousSeason({ year: 2026, season: "fall" }), {
    year: 2026,
    season: "summer",
  });
});

test("isRecentlyAiredOrEnded stays true across New Year transition for Dec 31 special", () => {
  const karenOgre = { startDate: "2026-12-31", endDate: "2026-12-31" };
  assert.equal(isRecentlyAiredOrEnded(karenOgre, DEC_31_2026), true);
  assert.equal(isRecentlyAiredOrEnded(karenOgre, JAN_05_2027), true);
  assert.equal(
    isRecentlyAiredOrEnded({ startDate: "1998-04-03", endDate: "1999-04-24" }, DEC_31_2026),
    false
  );
});

test("shouldReuseMalDetails forces refresh when episodes or status change on recent special", () => {
  const existing = {
    status: "finished_airing",
    episodes: 1,
    score: null,
    averageEpisodeDurationSeconds: null,
    startDate: "2026-12-31",
    endDate: "2026-12-31",
    genres: [{ id: 4, name: "Comedy" }],
    mal_details_updated_at: "2026-12-31T12:23:00Z",
  };
  const incomingUpdated = {
    status: "finished_airing",
    episodes: 2,
    score: 7.7,
    averageEpisodeDurationSeconds: 1440,
    startDate: "2026-12-31",
    endDate: "2026-12-31",
  };

  assert.equal(shouldReuseMalDetails(existing, incomingUpdated, DEC_31_2026), false);
});

test("shouldReuseMalDetails reuses cache for old finished anime with complete metadata", () => {
  const existing = {
    status: "finished_airing",
    episodes: 26,
    score: 8.75,
    averageEpisodeDurationSeconds: 1440,
    startDate: "1998-04-03",
    endDate: "1999-04-24",
    genres: [{ id: 1, name: "Action" }],
    mal_details_updated_at: "2026-12-20T12:00:00Z",
  };

  assert.equal(shouldReuseMalDetails(existing, existing, DEC_31_2026), true);
});

test("shouldReuseSimklEpisodes refreshes when MAL has more episodes or recent special lacks thumbnails", () => {
  const existing = {
    status: "finished_airing",
    startDate: "2026-12-31",
    endDate: "2026-12-31",
    episodes_data: [
      { episode: 1, title: "TV Special", aired: "2026-12-31T00:00:00+09:00", thumbnail: null },
    ],
  };

  assert.equal(
    shouldReuseSimklEpisodes(
      existing,
      { status: "finished_airing", episodes: 2, startDate: "2026-12-31", endDate: "2026-12-31" },
      DEC_31_2026
    ),
    false
  );

  // Even if episodes matched 1, recent release with null thumbnail should refresh Simkl
  assert.equal(
    shouldReuseSimklEpisodes(
      existing,
      { status: "finished_airing", episodes: 1, startDate: "2026-12-31", endDate: "2026-12-31" },
      DEC_31_2026
    ),
    false
  );

  // Old finished anime with matching episode count stays cached
  const oldExisting = {
    status: "finished_airing",
    startDate: "1998-04-03",
    endDate: "1999-04-24",
    episodes_data: [
      { episode: 1, title: "Asteroid Blues", thumbnail: "https://simkl.in/episodes/1_w.webp" },
      { episode: 2, title: "Stray Dog Strut", thumbnail: "https://simkl.in/episodes/2_w.webp" },
    ],
  };
  assert.equal(
    shouldReuseSimklEpisodes(
      oldExisting,
      { status: "finished_airing", episodes: 2, startDate: "1998-04-03", endDate: "1999-04-24" },
      DEC_31_2026
    ),
    true
  );
});
