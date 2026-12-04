#!/usr/bin/env node
/**
 * Reel / MediaOrg — anime kind audit and repair
 *
 *   node fix-anime-kind.js                audit every interacted title, write anime-fix.sql
 *   node fix-anime-kind.js --apply        also PATCH the confident rows into Supabase
 *   node fix-anime-kind.js --all          audit every row in `media`, not just interacted ones
 *   node fix-anime-kind.js --include-cjk  treat Chinese and Korean animation as anime too
 *   node fix-anime-kind.js --jikan        cross-check the flagged rows against MyAnimeList
 *   node fix-anime-kind.js --json         also write anime-audit.json, for diffing a later run
 *   node fix-anime-kind.js --refresh-map  re-download the id mapping instead of using the cache
 *
 * ## Why this exists
 *
 * `media.kind` is written by whichever adapter first produced the title. TMDB
 * has no anime kind — an anime series is a `tv` record and an anime film is a
 * `movie` record, both carrying the Animation genre like anything else — so
 * `fromTmdbMovie` and `fromTmdbTv` emitted `movie` / `show` unconditionally
 * until the client fix in `4b350fc`. The feed is mostly TMDB, so most of the
 * anime either of you has swiped is stored as an ordinary film or show and is
 * invisible to the Anime chip on the collections sheet.
 *
 * This script does not guess from titles. It refetches each title from its own
 * source and decides from the record. The rules are below, in order, each with
 * the confidence that decides whether it may be applied without you reading it.
 *
 * ## It writes nothing unless you ask it to
 *
 * The default run touches no database. It prints a line for every interacted
 * title — including the ones it leaves alone — and writes `anime-fix.sql` with
 * one idempotent UPDATE per change: confident changes as live statements,
 * every judgement call as a commented-out statement with its evidence beside
 * it. That file is the manual check. Read it, uncomment what you agree with,
 * run it in the Supabase SQL editor.
 *
 * `--apply` PATCHes the confident tier directly and still leaves the flagged
 * rows for you. The flagged tier is never applied automatically, flag or no
 * flag.
 *
 * Re-running is safe. Every statement matches one key and sets one computed
 * value, so a second run over fixed rows reports no change.
 *
 * ## What it will not touch
 *
 * - `interaction` rows. Your swipes, ratings, notes and progress are untouched;
 *   this only ever writes `media.kind`.
 * - Any title whose source record cannot be fetched. Reported as unreachable
 *   and left exactly as it is, rather than downgraded to a guess.
 */

const SUPA = "https://qxmtxmumnudsyyhvzpkc.supabase.co";
const KEY = "sb_publishable_3wETr10Yuy8RvDUhbl94Og_BoqZvcVQ";
const WORKER = "https://mediaorg.d86532an.workers.dev";

const UA = "MediaOrg-anime-audit/1.0 (personal two-user media tracker)";
const WORKER_GAP = 260;    // TMDB allows 40 per 10s; the worker caches on top
const JIKAN_GAP = 1100;    // Jikan: 3/s and 60/min. 1/s with room to spare
const TVMAZE_GAP = 400;

const MAP_URL =
  "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json";
const MAP_CACHE = "anime-map.json";
const OUT_SQL = "anime-fix.sql";
const OUT_JSON = "anime-audit.json";

const APPLY = process.argv.includes("--apply");
const ALL = process.argv.includes("--all");
const INCLUDE_CJK = process.argv.includes("--include-cjk");
const USE_JIKAN = process.argv.includes("--jikan");
const JSON_OUT = process.argv.includes("--json");
const REFRESH_MAP = process.argv.includes("--refresh-map");

const fs = require("fs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ===================================================================== rules
 *
 * Verified 2026-12-04. The two ids below are the ones worth re-checking if
 * this ever starts misbehaving, since TMDB's keyword namespace is editable:
 *
 *   16      Animation. The same id in TMDB's movie and tv genre lists, which
 *           are otherwise different lists. TMDB has no anime genre at all —
 *           their own forum answer to this exact question is "use Animation
 *           plus the keyword".
 *   210024  the keyword literally named "anime", shared across movies and tv.
 *           Contributor-maintained and deliberately sparse: TMDB's bible caps
 *           keywords at roughly 5-10 per show, so `anime` is routinely crowded
 *           out. Presence is evidence; absence is NOT evidence. No rule here
 *           requires it.
 *   327471  the keyword "anime inspired" — a NEGATIVE signal. It is what
 *           contributors use for the Castlevania / Arcane / Blue Eye Samurai
 *           class, which is precisely the set a naive Animation rule ruins.
 *
 * Two keyword ids that look useful and are not, recorded so nobody adds them:
 *   13141 "based on manga" catches Japanese LIVE ACTION (Kingdom, 2019).
 *   287501 "korean anime" is aeni, which is the --include-cjk question, not
 *          the Japanese one. It is quoted next to 210024 in the TMDB forum
 *          thread everyone copies from, which is how it ends up pasted in.
 */
const RULES = {
  ANIMATION: 16,
  KW_ANIME: 210024,
  KW_ANIME_INSPIRED: 327471,
  KW_KOREAN_ANIME: 287501,
  JP_LANG: "ja",
  JP: "JP",
  CJK: ["CN", "KR", "TW", "HK", "MO", "KP"],
  CJK_LANG: ["zh", "ko", "cn", "yue"],
};

/* The verdict every classifier returns. `kind: null` means leave it alone.
 *   tier auto    applied by --apply, written live into the SQL file
 *   tier review  written commented out; you decide
 *   tier ok      no change proposed
 *
 * The asymmetry is deliberate. Labelling a Japanese animated film an anime
 * film costs nothing, because it is one. Labelling Arcane anime is a wrong
 * answer on a shelf you look at every day, and the two are separated by a
 * judgement no genre id encodes. So the rules that fire on an explicit
 * editorial decision — ours, TMDB's, or AniDB's — are auto; the rules that
 * would have us arbitrate a genuine disagreement are not.
 */
const verdict = (kind, tier, rule, why) => ({ kind, tier, rule, why });

/* ------------------------------------------------------------ the mapping
 *
 * Fribb/anime-lists is the only public dataset carrying TMDB ids alongside
 * MAL and AniDB ones. A hit means AniDB's or MAL's editors have already
 * decided the title is anime, which is a better answer than any field test
 * — it is how Demon Slayer's films (catalogued under the *series* TMDB id),
 * OVAs and ONAs come out right.
 *
 * Coverage, measured on the copy downloaded 2026-12-04: 39,845 entries, of
 * which 8,546 carry a TMDB id — 4,302 distinct tv ids, 1,432 distinct movie
 * ids. So a hit is strong and a miss proves nothing. No rule rejects on a
 * miss.
 *
 * Note the asymmetry in the data: `themoviedb_id.tv` is a scalar and
 * `themoviedb_id.movie` is an array. Older rows carry a bare number. All
 * three shapes are handled.
 */
async function loadMap() {
  let raw;
  if (!REFRESH_MAP && fs.existsSync(MAP_CACHE)) {
    raw = JSON.parse(fs.readFileSync(MAP_CACHE, "utf8"));
    console.log(`id mapping: ${MAP_CACHE} (cached; --refresh-map to re-download)`);
  } else {
    console.log("id mapping: downloading…");
    const r = await fetch(MAP_URL, { headers: { "user-agent": UA } });
    if (!r.ok) throw new Error(`mapping download failed: HTTP ${r.status}`);
    raw = await r.json();
    fs.writeFileSync(MAP_CACHE, JSON.stringify(raw));
    console.log(`id mapping: ${raw.length} entries, cached to ${MAP_CACHE}`);
  }

  const tv = new Map(), movie = new Map();
  const push = (m, id, e) => {
    if (id == null) return;
    if (!m.has(id)) m.set(id, []);
    m.get(id).push(e);
  };
  for (const e of raw) {
    const t = e.themoviedb_id;
    if (t == null) continue;
    if (typeof t === "number") { push(movie, t, e); continue; }
    if (t.tv != null) push(tv, Number(t.tv), e);
    if (Array.isArray(t.movie)) for (const id of t.movie) push(movie, Number(id), e);
    else if (typeof t.movie === "number") push(movie, t.movie, e);
  }
  console.log(`            ${tv.size} tv ids, ${movie.size} movie ids\n`);
  return { tv, movie };
}

/* --------------------------------------------------------------- classify */

function originOf(d) {
  const lang = d.original_language || null;
  const cc = []
    .concat(d.origin_country || [])
    .concat((d.production_countries || []).map((c) => c.iso_3166_1));
  return {
    lang,
    cc,
    jp: lang === RULES.JP_LANG || cc.includes(RULES.JP),
    cjk: cc.some((c) => RULES.CJK.includes(c)) || RULES.CJK_LANG.includes(lang),
    label: `${lang || "?"}/${cc.join("+") || "-"}`,
  };
}

/**
 * TMDB, from a detail response with `keywords` appended. Ordered; first match
 * wins. The order is the rule: an external editorial decision beats a field
 * test, a field test beats a keyword, and the negative keyword beats the
 * absence of everything.
 */
function classifyTmdb(d, sub, map) {
  const isMovie = sub === "movie";
  let animeKind = isMovie ? "anime film" : "anime";
  const genres = (d.genres || []).map((g) => g.id)
    .concat(d.genre_ids || []);
  const kw = (d.keywords && (d.keywords.keywords || d.keywords.results)) || [];
  const kwIds = kw.map((k) => k.id);
  const kwNames = kw.map((k) => String(k.name || "").toLowerCase());
  const has = (id, name) => kwIds.includes(id) || kwNames.includes(name);
  const o = originOf(d);

  /* R0, the hard gate. If TMDB does not call it animated, it is not anime,
     and Japanese live action is excluded here by construction rather than by
     a special case further down. There is no escape hatch: a title you
     believe is anime without the Animation genre is a wrong TMDB record, and
     the fix belongs upstream at TMDB, not in a heuristic here. */
  if (!genres.includes(RULES.ANIMATION)) {
    return verdict(null, "ok", "R0", o.jp ? "live action, Japanese" : "live action");
  }

  const animeInspired = has(RULES.KW_ANIME_INSPIRED, "anime inspired");
  const animeKw = has(RULES.KW_ANIME, "anime");

  /* R1, a hit in the AniDB/MAL mapping. Someone whose whole job is this
     question has already answered it. A mapped entry also knows film from
     series better than the endpoint does, which is how a film catalogued
     under its series' tv id comes out as a film. */
  const hit = (isMovie ? map.movie : map.tv).get(Number(d.id)) || [];
  if (hit.length) {
    const types = [...new Set(hit.map((e) => String(e.type || "").toUpperCase()))];
    if (types.length && types.every((t) => t === "MOVIE")) animeKind = "anime film";
    const mal = hit.map((e) => e.mal_id).filter(Boolean).slice(0, 3).join(",");
    const ev = `mapped to MAL ${mal || "?"} · ${types.join("/") || "?"} · ${o.label}`;

    // Japanese, or carrying no CJK signal at all: take the mapping's word.
    if (o.jp || !o.cjk) return verdict(animeKind, "auto", "R1", ev);
    // Chinese or Korean. Both MAL and AniDB admit donghua and aeni; whether
    // *you two* shelve them as anime is a taxonomy decision, not a fact.
    return verdict(animeKind, INCLUDE_CJK ? "auto" : "review", "R1-cjk",
      `${ev} — donghua/aeni, in MAL but not Japanese`);
  }

  /* R4 before R2: an explicit "anime inspired" tag with no Japanese signal is
     TMDB's contributors saying out loud that this is the Castlevania class. */
  if (animeInspired && !o.jp) {
    return verdict(null, "ok", "R4", `animated · anime-inspired, not Japanese (${o.label})`);
  }
  /* The contradiction: a Japanese signal AND the anime-inspired tag. The data
     disagrees with itself, so neither answer gets applied unread. */
  if (animeInspired && o.jp) {
    return verdict(animeKind, "review", "R2/R4",
      `animated · Japanese (${o.label}) BUT tagged anime-inspired — contradictory record`);
  }

  /* R2, the rule that fixes the backlog. For tv, origin_country is the more
     durable signal and original_language the fallback; for movies it is the
     other way round. Testing both as an OR covers each type's primary. */
  if (o.jp) {
    return verdict(animeKind, "auto", "R2",
      `animated · Japanese (${o.label})${animeKw ? " · anime keyword" : ""}`);
  }

  /* R3, the anime keyword without any Japanese field. A Japanese studio's ONA
     commissioned in English lands here. Applied, but logged, because the
     keyword is contributor-added and could have been applied loosely. */
  if (animeKw) {
    return verdict(animeKind, "auto", "R3",
      `animated · anime keyword, no Japanese field (${o.label}) — audit this one`);
  }

  /* R5, animation from the rest of CJK with no mapping hit and no keyword. */
  if (o.cjk) {
    return verdict(animeKind, INCLUDE_CJK ? "auto" : "review", "R5",
      `animated · ${o.label} — CJK but not in MAL either, weak`);
  }

  /* R8, the default, and the one that keeps Pixar off the shelf. */
  return verdict(null, "ok", "R8", `animated, not Japanese (${o.label})`);
}

/* An anime series TMDB files as tv, with one episode, released straight to
   video, is an OVA — which is a film for our purposes. `type` is TMDB's own
   seven-value field and `Video` is defined as exactly this. Both kinds land
   under the one Anime chip anyway, so this is tidiness, not correctness. */
function ovaAdjust(d, v) {
  if (!v.kind || v.kind !== "anime") return v;
  if (d.type === "Video" && d.number_of_episodes === 1) {
    return verdict("anime film", v.tier, v.rule, v.why + " · OVA (type Video, 1 episode)");
  }
  return v;
}

/** TVMaze states an Anime genre outright, so it needs no heuristic. */
function classifyTvmaze(s) {
  const genres = (s.genres || []).map((g) => String(g).toLowerCase());
  const country =
    (s.network && s.network.country && s.network.country.code) ||
    (s.webChannel && s.webChannel.country && s.webChannel.country.code) || null;
  if (genres.includes("anime")) {
    return verdict("anime", "auto", "TVM", `tvmaze genre Anime${country ? " · " + country : ""}`);
  }
  if (country === RULES.JP && genres.includes("animation")) {
    return verdict("anime", "review", "TVM?", "tvmaze animation · JP, no Anime genre");
  }
  return verdict(null, "ok", "TVM", "tvmaze, not anime");
}

/** MAL is anime by construction; this only checks the stored kind agrees. */
function classifyJikan(a) {
  const t = String(a.type || "");
  if (["Music", "CM", "PV"].includes(t)) {
    return verdict(null, "ok", "MAL", `mal type ${t} — not a title`);
  }
  return verdict(t === "Movie" ? "anime film" : "anime", "auto", "MAL", `mal type ${t || "?"}`);
}

/**
 * R7, the Jikan fallback, for flagged rows only. A match hardens a guess; a
 * miss proves nothing and never rejects. Never run on rows R0 already
 * excluded: a live-action adaptation shares its title with the anime it came
 * from, which is exactly where a title search misfires.
 */
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

async function jikanConfirm(title, year) {
  const q = encodeURIComponent(String(title).slice(0, 80));
  const range = year
    ? `&start_date=${year - 1}-01-01&end_date=${year + 1}-12-31`
    : "";
  const j = await getJSON(
    `https://api.jikan.moe/v4/anime?q=${q}${range}&limit=10&sfw=true`);
  const want = norm(title);
  for (const a of j.data || []) {
    if (a.approved === false) continue;
    const names = [a.title, a.title_english, a.title_japanese]
      .concat(a.title_synonyms || [])
      .concat((a.titles || []).map((t) => t.title));
    if (!names.some((n) => norm(n) === want)) continue;
    const ay = a.year || (a.aired && a.aired.from ? +a.aired.from.slice(0, 4) : null);
    if (year && ay && Math.abs(ay - year) > 1) continue;
    const t = String(a.type || "");
    if (["Music", "CM", "PV"].includes(t)) continue;
    return { kind: t === "Movie" ? "anime film" : "anime", mal: a.mal_id, type: t };
  }
  return null;
}

/* ================================================================ plumbing */

const sbHeaders = () => ({
  apikey: KEY,
  Authorization: "Bearer " + KEY,
  "Content-Type": "application/json",
});

async function sbGet(path) {
  const r = await fetch(`${SUPA}/rest/v1/${path}`, { headers: sbHeaders() });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

async function sbPatchKind(key, kind) {
  const r = await fetch(`${SUPA}/rest/v1/media?key=eq.${encodeURIComponent(key)}`, {
    method: "PATCH",
    headers: { ...sbHeaders(), Prefer: "return=minimal" },
    body: JSON.stringify({ kind }),
  });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 300)}`);
}

async function getJSON(url) {
  const r = await fetch(url, { headers: { accept: "application/json", "user-agent": UA } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

const sqlStr = (s) => "'" + String(s).replace(/'/g, "''") + "'";

/* ==================================================================== main */

async function main() {
  const map = await loadMap();

  const titles = ALL
    ? (await sbGet("media?select=key,title,year,kind,source&limit=5000")).map((m) => ({
        media_key: m.key, media: m,
      }))
    : await sbGet("interaction?select=media_key,media(key,title,year,kind,source)&limit=5000")
        .catch(async () => {
          const [ints, media] = await Promise.all([
            sbGet("interaction?select=media_key&limit=5000"),
            sbGet("media?select=key,title,year,kind,source&limit=5000"),
          ]);
          const byKey = Object.fromEntries(media.map((m) => [m.key, m]));
          return ints.map((i) => ({ media_key: i.media_key, media: byKey[i.media_key] || null }));
        });

  const seen = new Map();
  for (const row of titles) {
    const k = row.media_key;
    if (!seen.has(k)) seen.set(k, row.media || { key: k, title: k, kind: null });
  }
  const list = [...seen.entries()].map(([key, m]) => ({ key, ...m }));
  list.sort((a, b) => String(a.title).localeCompare(String(b.title)));

  console.log(`${list.length} ${ALL ? "titles in media" : "titles interacted with"}.`);
  console.log(INCLUDE_CJK ? "--include-cjk: donghua and aeni count as anime." : "");
  console.log(APPLY ? "APPLY — confident changes will be written to the database.\n"
                    : "Audit only. Nothing will be written to the database.\n");

  const rows = [];
  const broken = [];
  let done = 0;

  for (const t of list) {
    done++;
    const parts = (t.key || "").split(":");     // tmdb:movie:1234 | mal:5 | tvmaze:82
    const src = parts[0], sub = parts[1], id = parts[2];
    const label = `${String(done).padStart(3)}/${list.length}  ${t.title}`;
    let v;

    try {
      if (src === "tmdb") {
        const path = sub === "movie" ? "movie" : "tv";
        const d = await getJSON(`${WORKER}/tmdb/${path}/${id}?append_to_response=keywords`);
        v = ovaAdjust(d, classifyTmdb(d, sub, map));
        await sleep(WORKER_GAP);
      } else if (src === "tvmaze") {
        v = classifyTvmaze(await getJSON(`https://api.tvmaze.com/shows/${sub}`));
        await sleep(TVMAZE_GAP);
      } else if (src === "mal") {
        const j = await getJSON(`https://api.jikan.moe/v4/anime/${sub}`);
        v = classifyJikan(j.data || {});
        await sleep(JIKAN_GAP);
      } else {
        v = verdict(null, "ok", "—", `unknown source ${src}`);
      }

      // R7. Only for what the rules refused to decide, and only ever upward.
      if (USE_JIKAN && v.tier === "review" && v.rule !== "R2/R4") {
        const c = await jikanConfirm(t.title, t.year);
        await sleep(JIKAN_GAP);
        if (c) v = verdict(c.kind, "auto", v.rule + "+R7",
          `${v.why} · confirmed MAL ${c.mal} (${c.type})`);
        else v = verdict(v.kind, "review", v.rule + "+R7",
          `${v.why} · no MAL match (proves nothing)`);
      }
    } catch (e) {
      broken.push({ key: t.key, title: t.title, error: e.message });
      console.log(`${label}\n      !! ${e.message} — left as ${t.kind}`);
      continue;
    }

    const from = t.kind || null;
    const to = v.kind;
    const changes = !!to && to !== from;
    rows.push({ key: t.key, title: t.title, year: t.year, from, to,
                tier: v.tier, rule: v.rule, why: v.why, changes });

    console.log(`${label}\n      ${changes ? `${from || "—"} → ${to}` : from || "—"}` +
      `${changes && v.tier === "review" ? "   [review]" : ""}   ${v.rule}  ${v.why}`);
  }

  /* ------------------------------------------------------------- report */

  const auto = rows.filter((r) => r.changes && r.tier === "auto");
  const review = rows.filter((r) => r.changes && r.tier === "review");
  // The opposite error, and the one that quietly pollutes the Anime chip.
  const wrong = rows.filter((r) => !r.changes && /anime/.test(r.from || "") && !r.to);

  const byRule = {};
  for (const r of auto.concat(review)) byRule[r.rule] = (byRule[r.rule] || 0) + 1;

  console.log(`\n${"=".repeat(68)}`);
  console.log(`${rows.length} checked, ${broken.length} unreachable`);
  console.log(`${auto.length} confident changes` +
    (Object.keys(byRule).length ? `   (${Object.entries(byRule)
      .map(([k, n]) => `${k}:${n}`).join(" ")})` : ""));
  console.log(`${review.length} flagged for you to decide`);
  console.log(`${wrong.length} stored as anime with nothing supporting it`);

  const dump = (title, set, fmt) => {
    if (!set.length) return;
    console.log(`\n${title}`);
    for (const r of set) console.log("  " + fmt(r));
  };
  dump("flagged — your taxonomy, not a fact:", review,
    (r) => `${r.title} (${r.year || "?"})  ${r.from} → ${r.to}   ${r.rule}  ${r.why}`);
  dump("stored as anime, the source disagrees:", wrong,
    (r) => `${r.title} (${r.year || "?"})  is ${r.from}   ${r.rule}  ${r.why}`);
  dump("unreachable, unchanged:", broken, (b) => `${b.title}   ${b.error}`);

  if (review.length && !USE_JIKAN) {
    console.log(`\n--jikan would cross-check those ${review.length} against MyAnimeList.`);
  }

  /* ---------------------------------------------------------------- sql */

  const stamp = new Date().toISOString().slice(0, 10);
  const sql = [
    `-- Reel / MediaOrg — media.kind corrections, generated ${stamp}`,
    `-- fix-anime-kind.js over ${ALL ? "every row in media" : "every interacted title"}` +
      ` (${rows.length} checked).`,
    `--`,
    `-- Idempotent: each statement matches one key and sets one computed value,`,
    `-- so a second run changes nothing. Safe to run more than once.`,
    `--`,
    `-- Rules: R1 a hit in the AniDB/MAL id mapping · R2 animated and Japanese`,
    `-- · R3 TMDB's own anime keyword · R4 tagged "anime inspired" · R5 CJK`,
    `-- animation · R7 confirmed against MyAnimeList · MAL/TVM the other sources.`,
    ``,
    `begin;`,
    ``,
    `-- ${auto.length} confident.`,
    ...(auto.length
      ? auto.map((r) => `update media set kind = ${sqlStr(r.to)} where key = ${sqlStr(r.key)};` +
          `   -- ${r.title} (${r.year || "?"}) was ${r.from} · ${r.rule} ${r.why}`)
      : [`-- (none)`]),
    ``,
    `-- ${review.length} flagged. Each is a judgement the rules refused to make for`,
    `-- you: Chinese or Korean animation that MyAnimeList counts and TMDB does not`,
    `-- call Japanese, or a record that contradicts itself. Uncomment what you want.`,
    `-- Or re-run with --include-cjk to take them all.`,
    ...(review.length
      ? review.map((r) => `-- update media set kind = ${sqlStr(r.to)} where key = ${sqlStr(r.key)};` +
          `   -- ${r.title} (${r.year || "?"}) is ${r.from} · ${r.rule} ${r.why}`)
      : [`-- (none)`]),
    ``,
    `-- ${wrong.length} stored as anime that the source does not support. Check each`,
    `-- before uncommenting: a kind you set by hand would also land here.`,
    ...(wrong.length
      ? wrong.map((r) => {
          const back = /^tmdb:movie:/.test(r.key) ? "movie" : "show";
          return `-- update media set kind = ${sqlStr(back)} where key = ${sqlStr(r.key)};` +
            `   -- ${r.title} (${r.year || "?"}) is ${r.from} · ${r.rule} ${r.why}`;
        })
      : [`-- (none)`]),
    ``,
    `commit;`,
    ``,
    `-- Then reload the app. \`media\` is read on boot into mediaCache, which is`,
    `-- what the Anime chip on the collections sheet filters on.`,
    ``,
  ].join("\n");

  fs.writeFileSync(OUT_SQL, sql);
  console.log(`\nwrote ${OUT_SQL}`);

  if (JSON_OUT) {
    fs.writeFileSync(OUT_JSON,
      JSON.stringify({ at: new Date().toISOString(), includeCjk: INCLUDE_CJK, rows, broken }, null, 2));
    console.log(`wrote ${OUT_JSON}`);
  }

  /* -------------------------------------------------------------- apply */

  if (APPLY && auto.length) {
    console.log(`\napplying ${auto.length} confident changes…`);
    let ok = 0;
    for (const r of auto) {
      try { await sbPatchKind(r.key, r.to); ok++; }
      catch (e) { console.log(`  !! ${r.title}: ${e.message}`); }
    }
    console.log(`${ok}/${auto.length} written.`);
    if (review.length) {
      console.log(`The ${review.length} flagged rows were not touched. They are in ${OUT_SQL}, commented out.`);
    }
  } else if (!APPLY && (auto.length || review.length)) {
    console.log(`Nothing was written. Run ${OUT_SQL}, or re-run with --apply for the confident tier.`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
