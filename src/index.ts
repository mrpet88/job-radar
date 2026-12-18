import fs from "node:fs/promises";
import path from "node:path";
import type { Board, Job } from "./types.js";
import { criteria, sources, atsDomains, discovery, seedBoards, demoteCompanies, probeCompanies, probing, screening } from "./config.js";
import { fetchArbeitnow } from "./sources/arbeitnow.js";
import { fetchAdzuna } from "./sources/adzuna.js";
import { fetchRemoteOk } from "./sources/remoteok.js";
import { fetchRemotive } from "./sources/remotive.js";
import { fetchJobicy } from "./sources/jobicy.js";
import { fetchJooble } from "./sources/jooble.js";
import { fetchReliefWeb } from "./sources/reliefweb.js";
import { fetchBoard } from "./sources/ats/index.js";
import { discover } from "./discover.js";
import { probe } from "./probe.js";
import { loadBoards, saveBoards, mergeBoards, boardKey, loadDead, saveDead, pruneExpiredDead, loadDiscoveryOffset, saveDiscoveryOffset, loadProbeState, saveProbeState, loadSeenHistory, loadRoleState, saveRoleState, loadScreenState, saveScreenState, shouldSkip, pruneReason } from "./boards.js";
import { matchesCriteria, keywordMatch, dedupe, scoreJob, collapseCrossPosting, detectLanguageRequirement, matchAny, roleKey } from "./filter.js";
import { trackRoles, migrateSeenHistory, carryForward } from "./roles.js";
import { emptyIndex, addBoard, checkAgainstEmployers, isAggregated } from "./verify.js";
import { prettify } from "./util/http.js";
import { renderHtml } from "./render.js";
import { screen } from "./screen.js";
import { writeDigest } from "./digest.js";
import { pool } from "./util/http.js";

const DATA_DIR = path.resolve("data");
const STORE = path.join(DATA_DIR, "jobs.json");
// Email body for the run, written outside data/ so it's neither committed nor published.
const DIGEST = path.resolve("digest.html");

type StoredJob = Job & { isNew?: boolean };

// Last run's output: the carry-forward pool, and (once) the role-state migration seed.
async function loadPrevious(): Promise<StoredJob[]> {
  try { return JSON.parse(await fs.readFile(STORE, "utf8")) as StoredJob[]; }
  catch { return []; }
}

// A source that failed this run keeps last run's roles on the list for up to this
// long, marked as carried. Without it a one-day outage empties its roles and the
// list (and, before role-state, the digest) swings with every hiccup.
const CARRY_MAX_DAYS = 3;
// Time the slow retry pass for rate-limited boards may add to a run.
const RETRY_BUDGET_MS = 120_000;

// The CV for the AI screen: the JOB_RADAR_CV secret in CI, or a local cv.md.
// cv.md is gitignored — the repo is public and the CV must never be committed.
async function loadCv(): Promise<string> {
  if (process.env.JOB_RADAR_CV?.trim()) return process.env.JOB_RADAR_CV.trim();
  try { return (await fs.readFile(path.resolve("cv.md"), "utf8")).trim(); }
  catch { return ""; }
}

// Origins (boardKeys, "adzuna:nl", source names) that returned nothing reliable
// this run, whether they errored, were skipped for back-off, or have no key.
const unavailable = new Set<string>();

async function safe(label: string, fn: () => Promise<Job[]>): Promise<Job[]> {
  try { return (await fn()).map((j) => ({ ...j, origin: j.origin ?? label })); }
  catch (e) { console.warn(`[${label}] failed:`, (e as Error).message); unavailable.add(label); return []; }
}

async function main() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const previous = await loadPrevious();
  const collected: Job[] = [];
  const nowIso = new Date().toISOString();

  // Role memory (first/last sighting). Seeded once from the old seen-history.json.
  let roleState = await loadRoleState();
  if (!roleState) {
    const prevRun = previous.length ? (await fs.stat(STORE)).mtime.toISOString() : undefined;
    roleState = migrateSeenHistory(await loadSeenHistory(), previous, prevRun);
    console.log(`[roles] migrated ${Object.keys(roleState).length} roles from seen-history.json`);
  }

  // Denylist of gone (404) boards; expired entries drop so revived boards return.
  const dead = pruneExpiredDead(await loadDead());

  // ── Registry: start from saved boards + config seed boards ──
  const seeds = seedBoards.map(({ firstSeen, ...c }) => c);
  // mergeBoards keeps the stored copy of a known board, so lay the seed's own
  // fields back over it: config is the source of truth for hand-set boards
  // (a SuccessFactors `location`, say), while harvest state (lastOk, fails,
  // firstSeen) stays as stored.
  const seedByKey = new Map(seeds.map((s) => [boardKey(s), s]));
  let boards = mergeBoards(await loadBoards(), seeds).merged
    .map((b) => ({ ...b, ...seedByKey.get(boardKey(b)) }));

  // ── Discover new ATS boards via the search API ──
  // Discovery is restricted to lead-tier keyword groups: companies posting IC roles
  // get picked up anyway once any lead role surfaces their board, and every posting
  // on a known board is then harvested for free. This roughly halves query volume.
  if (discovery.enabled) {
    const leadGroups = criteria.keywordTiers.find((t) => t.tier === "lead")?.groups ?? [];
    const offset = await loadDiscoveryOffset();
    const { candidates, webJobs, queriesRun, nextOffset } =
      await discover(leadGroups, atsDomains, discovery, discovery.maxQueriesPerRun, discovery.locationTerms, offset);
    await saveDiscoveryOffset(nextOffset);
    const { merged, added } = mergeBoards(boards, candidates, dead);
    boards = merged;
    collected.push(...webJobs.map((j) => ({ ...j, origin: "web" })));
    console.log(`[discover] ${queriesRun} queries (offset ${offset}→${nextOffset}) → ${added.length} new boards, ${webJobs.length} web hits`);
  } else if (process.env.JOB_RADAR_DISCOVER === "false") {
    console.log("[discover] skipped (JOB_RADAR_DISCOVER=false — harvest-only run)");
  } else {
    console.log("[discover] skipped (no search API key — set BRAVE_API_KEY or GOOGLE_API_KEY+GOOGLE_CSE_CX)");
  }

  // ── Probe named employers for a careers board (free, no search credits) ──
  // Runs before the harvest so anything resolved this run is picked up immediately.
  if (probing.enabled && probeCompanies.length) {
    const state = await loadProbeState();
    const r = await probe(probeCompanies, state);
    await saveProbeState(r.state);
    const { merged, added } = mergeBoards(boards, r.candidates, dead);
    boards = merged;
    console.log(`[probe] ${r.tried} probed, ${r.skipped} skipped (resolved/cooling) → ${r.resolved} resolved, ${added.length} new boards` +
      (r.mismatched ? `, ${r.mismatched} rejected on name mismatch` : "") +
      (r.inconclusive ? `, ${r.inconclusive} inconclusive (will retry next run)` : ""));
  } else if (!probing.enabled) {
    console.log("[probe] skipped (JOB_RADAR_PROBE=false)");
  }

  // ── Harvest every known board directly (no key, no quota) ──
  // Every successful board also feeds the employer index, which aggregator roles are
  // checked against further down (src/verify.ts).
  const employers = emptyIndex();
  if (boards.length) {
    const gone = new Set<string>();   // returned 404/410 → the board is gone
    const transient = new Map<string, number>();   // "vendor status" → count, for the log
    const rateLimited = new Set<string>();
    let skipped = 0;
    // Vendors that pay a request per posting only fetch titles that could match.
    const titleGate = (title: string) => keywordMatch(title, criteria);
    const harvested = await pool(boards, 5, async (b) => {
      const key = boardKey(b);
      if (shouldSkip(b)) { skipped++; unavailable.add(key); return []; }
      b.lastTry = nowIso;
      try {
        const jobs = (await fetchBoard(b, undefined, titleGate)).map((j) => ({ ...j, origin: key }));
        b.lastOk = nowIso; b.fails = 0;
        // Workday is read to 100 postings and SuccessFactors only returns gated titles,
        // so those lists can confirm a role but not rule one out.
        const complete = b.vendor !== "successfactors" && !(b.vendor === "workday" && jobs.length >= 100);
        addBoard(employers, jobs, [b.name ?? "", prettify(b.token)], complete);
        return jobs;
      } catch (e) {
        b.fails = (b.fails ?? 0) + 1;
        unavailable.add(key);
        const msg = (e as Error).message;
        if (/HTTP 4(04|10)/.test(msg)) gone.add(key);
        else {
          const kind = msg.match(/HTTP \d+/)?.[0] ?? ((e as Error).name === "TimeoutError" ? "timeout" : "network");
          if (kind === "HTTP 429") { rateLimited.add(key); b.fails -= 1; }   // counted after the retry below
          const k = `${b.vendor} ${kind}`;
          transient.set(k, (transient.get(k) ?? 0) + 1);
        }
        return [];
      }
    });
    // Second pass for rate-limited boards (HTTP 429 is nearly every transient failure):
    // two at a time with a pause, once the burst that triggered the limit is over.
    // Bounded to RETRY_BUDGET_MS so it can't stretch the run; boards it doesn't reach
    // count as failed and back off like any other.
    const limited = boards.filter((b) => rateLimited.has(boardKey(b)));
    if (limited.length) {
      let recovered = 0, unreached = 0;
      const deadline = Date.now() + RETRY_BUDGET_MS;
      await new Promise((r) => setTimeout(r, 5_000));
      const retried = await pool(limited, 2, async (b) => {
        if (Date.now() > deadline) { b.fails = (b.fails ?? 0) + 1; unreached++; return []; }
        await new Promise((r) => setTimeout(r, 250));
        try {
          const key = boardKey(b);
          const jobs = (await fetchBoard(b, { retries: 0 }, titleGate)).map((j) => ({ ...j, origin: key }));
          b.lastOk = nowIso; b.fails = 0; unavailable.delete(key); recovered++;
          const complete = b.vendor !== "successfactors" && !(b.vendor === "workday" && jobs.length >= 100);
          addBoard(employers, jobs, [b.name ?? "", prettify(b.token)], complete);
          return jobs;
        } catch { b.fails = (b.fails ?? 0) + 1; return []; }
      });
      harvested.push(...retried);
      console.log(`[ats] retried ${limited.length} rate-limited boards → ${recovered} recovered` +
        (unreached ? `, ${unreached} not reached in time` : ""));
    }
    let n = 0;
    for (const r of harvested) { collected.push(...r); n += r.length; }
    const nTransient = [...transient.values()].reduce((x, y) => x + y, 0);
    console.log(`[ats] harvested ${boards.length - skipped} boards (${skipped} backing off) → ${n} jobs`);
    if (gone.size || nTransient) {
      const top = [...transient].sort((x, y) => y[1] - x[1]).slice(0, 8).map(([k, c]) => `${k} ${c}`).join(", ");
      console.log(`[ats] ${gone.size} gone (404), ${nTransient} transient${top ? ` (${top})` : ""}`);
    }

    // Gone boards go after two 404s in a row and are denylisted so discovery stops
    // re-adding them. Transient failures back off instead (see src/boards.ts) and only
    // drop a board that has failed for weeks without one success.
    const reasons = new Map(boards.map((b) => [b, pruneReason(b, gone.has(boardKey(b)))]));
    const dropped = boards.filter((b) => reasons.get(b));
    boards = boards.filter((b) => !reasons.get(b));
    for (const b of dropped) if (reasons.get(b) === "gone") dead[boardKey(b)] = nowIso;
    if (dropped.length) {
      const g = dropped.filter((b) => reasons.get(b) === "gone").length;
      console.log(`[ats] pruned ${dropped.length} boards (${g} gone, ${dropped.length - g} abandoned; ${Object.keys(dead).length} denylisted)`);
    }
  }

  // ── Aggregators ──
  if (sources.arbeitnow.enabled)
    collected.push(...await safe("arbeitnow", () =>
      fetchArbeitnow({ maxPages: 5, visaSponsorship: criteria.visaSponsorship })));
  else unavailable.add("arbeitnow");

  // Flatten every tier's groups into a unique term list for keyword-search sources.
  const allTerms = [...new Set(criteria.keywordTiers.flatMap((t) => t.groups).flat())];

  if (sources.adzuna.enabled) {
    // Adzuna 'what_or' takes space-separated terms; flatten unique keyword terms.
    const what = allTerms.join(" ");
    try {
      const r = await fetchAdzuna({
        appId: sources.adzuna.appId, appKey: sources.adzuna.appKey,
        countries: criteria.countries, what, maxPages: sources.adzuna.maxPagesPerCountry,
      });
      collected.push(...r.jobs);
      for (const c of r.failed) unavailable.add(`adzuna:${c}`);
    } catch (e) {
      console.warn("[adzuna] failed:", (e as Error).message);
      for (const c of criteria.countries) unavailable.add(`adzuna:${c}`);
    }
  } else {
    console.log("[adzuna] skipped (no ADZUNA_APP_ID / ADZUNA_APP_KEY set)");
    for (const c of criteria.countries) unavailable.add(`adzuna:${c}`);
  }

  if (sources.remoteok.enabled) collected.push(...await safe("remoteok", fetchRemoteOk));
  else unavailable.add("remoteok");
  if (sources.remotive.enabled) collected.push(...await safe("remotive", fetchRemotive));
  else unavailable.add("remotive");
  if (sources.jobicy.enabled) collected.push(...await safe("jobicy", fetchJobicy));
  else unavailable.add("jobicy");
  if (sources.jooble.enabled) {
    const keywords = allTerms.join(" ");
    collected.push(...await safe("jooble", () =>
      fetchJooble({ apiKey: sources.jooble.apiKey, keywords })));
  } else unavailable.add("jooble");
  if (sources.reliefweb.enabled) {
    collected.push(...await safe("reliefweb", () => fetchReliefWeb(sources.reliefweb)));
  } else {
    console.log("[reliefweb] skipped (no RELIEFWEB_APPNAME set)");
  }

  // ── Age aggregator roles by when Job Radar first saw them ──
  // Adzuna re-stamps `created` when it re-ingests an ad, so a role listed since
  // October can arrive dated last week and slip past maxAgeDays. The first sighting
  // in role-state can't move forward, so the older of the two dates counts.
  for (const j of collected) {
    if (!isAggregated(j)) continue;
    const first = roleState[roleKey(j)]?.first;
    if (first && (!j.postedAt || first < j.postedAt.slice(0, 10))) j.postedAt = first;
  }

  // ── Filter → dedupe → collapse → verify → screen → score → write ──
  const nlTerms = criteria.location?.onsiteCountries ?? [];
  const gated = dedupe(collected.filter((j) => matchesCriteria(j, criteria)));
  // Collapse cross-posted duplicates (same role across many countries) to one row,
  // then check aggregator roles against the employer's own board where we have it.
  const collapsed = checkAgainstEmployers(collapseCrossPosting(gated, nlTerms), employers);
  const checked = collapsed.filter((j) => j.boardCheck);
  if (checked.length) {
    const off = checked.filter((j) => j.boardCheck === "not-on-employer-board").length;
    console.log(`[verify] ${checked.length} aggregator roles checked against employer boards: ${checked.length - off} confirmed, ${off} not found (likely closed)`);
  }
  // AI screen: drop what keyword rules can't see (off-profile, Dutch required,
  // remote-but-one-country-only). Unjudged roles pass; see src/screen.ts.
  let screened = collapsed;
  const cv = screening.enabled ? await loadCv() : "";
  if (screening.enabled && cv) {
    const r = await screen(collapsed, await loadScreenState(), cv, screening);
    await saveScreenState(r.state);
    screened = r.kept;
    const why = [...r.dropped].map(([k, n]) => `${k} ${n}`).join(" · ") || "none";
    console.log(`[screen] judged ${r.judged} new · dropped ${collapsed.length - r.kept.length} (${why})` +
      (r.pending ? ` · ${r.pending} still unjudged, kept for now` : ""));
  } else {
    console.log(`[screen] skipped (${!screening.enabled ? "no GEMINI_API_KEY or JOB_RADAR_SCREEN=false" : "no CV — set JOB_RADAR_CV or add cv.md"})`);
  }
  // Role memory: is each role new, back after a real absence, or simply still listed?
  // A role that went missing for a day or two (a source failing) is not new again.
  const tracked = trackRoles(screened, roleState);
  await saveRoleState(tracked.state);
  // Score + detect language while the description is still present (both need it).
  const scored = screened.map((j) => {
    const { tier, score } = scoreJob(j, criteria, demoteCompanies);
    const s = tracked.sightings.get(roleKey(j));
    return {
      ...j, tier,
      // A role missing from the employer's own board sinks rather than disappears.
      score: j.boardCheck === "not-on-employer-board" ? score / 2 : score,
      languageRequirement: detectLanguageRequirement(j.details ?? j.description),
      repostCount: s && s.listings >= 2 ? s.listings : undefined,
      firstSeenAt: s?.first,
      isNew: s?.isNew ?? false,
      relistedAfterDays: s?.relistedAfterDays,
      lastSeenAt: nowIso,
    };
  });

  // Carry forward last run's roles from sources that failed this run, for a few days.
  const carried = carryForward(previous, scored, unavailable, CARRY_MAX_DAYS);
  if (carried.length) console.log(`[carry] kept ${carried.length} roles from ${new Set(carried.map((c) => c.origin)).size} unavailable sources`);

  // Drop the description before storing/rendering: the card links straight to the
  // source posting, so the ad text isn't needed in the frontend. Keeps jobs.json
  // small and the dashboard a clean, scannable list. (excludeKeywords, scoring and
  // language detection already consumed the full description above.)
  const enriched: StoredJob[] = [...scored, ...carried]
    .map((j) => ({ ...j, description: undefined, details: undefined, carried: j.carried || undefined }));
  // Rank by score (on-target lead roles first), then most recent.
  enriched.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) ||
    (b.postedAt ?? "").localeCompare(a.postedAt ?? ""));

  await fs.writeFile(STORE, JSON.stringify(enriched, null, 2));
  await fs.writeFile(path.join(DATA_DIR, "index.html"), renderHtml(enriched, nlTerms));
  await saveBoards(boards);
  await saveDead(dead);

  // Email digest: the new roles in dashboard order (best first). Written only when
  // there's something to report — the CI mail step keys off the file existing.
  const repo = process.env.GITHUB_REPOSITORY;   // "owner/name" on Actions
  const dashboardUrl = process.env.JOB_RADAR_DASHBOARD_URL ||
    (repo ? `https://${repo.split("/")[0]}.github.io/${repo.split("/")[1]}/` : undefined);
  // JOB_RADAR_DIGEST_FORCE=true mails the current top 20 even on a quiet run, so the
  // email path can be exercised on demand instead of waiting for a run to find something.
  const forced = process.env.JOB_RADAR_DIGEST_FORCE === "true";
  // The digest leads with roles that are new or back after a gap. Aggregator roles the
  // employer's own board doesn't list get their own short "unverified" section.
  const likelyClosed = (j: StoredJob) => j.boardCheck === "not-on-employer-board";
  const newJobs = enriched.filter((j) => j.isNew && !likelyClosed(j));
  const relisted = enriched.filter((j) => j.relistedAfterDays && !likelyClosed(j));
  const unverified = enriched.filter((j) => (j.isNew || j.relistedAfterDays) && likelyClosed(j));
  const quiet = !newJobs.length && !relisted.length;
  const mailed = await writeDigest(DIGEST, {
    fresh: quiet && forced ? enriched.slice(0, 20) : newJobs,
    relisted: quiet && forced ? [] : relisted,
    unverified: quiet && forced ? [] : unverified,
  }, nlTerms, dashboardUrl, forced && quiet);

  const tierCount = (name: string) => enriched.filter((j) => j.tier === name).length;
  const collapsedAway = enriched.reduce((n, j) => n + (j.otherLocations ?? 0), 0);
  const leadNl = enriched.filter((j) =>
    j.tier === "lead" &&
    (matchAny((j.location || "").toLowerCase(), nlTerms) ||
      (j.remote && /\b(eu|europe|european|emea|eea)\b/.test((j.location || "").toLowerCase()))));

  console.log(`\n── Job Radar ──`);
  console.log(`known boards:     ${boards.length}`);
  console.log(`collected (raw):  ${collected.length}`);
  console.log(`gated+deduped:    ${gated.length}`);
  console.log(`after collapse:   ${collapsed.length}  (${collapsedAway} cross-posts folded)`);
  console.log(`after AI screen:  ${enriched.length}`);
  console.log(`by tier:          lead ${tierCount("lead")} · adjacent ${tierCount("adjacent")} · ic ${tierCount("ic")}`);
  console.log(`lead NL/remote-EU: ${leadNl.length}`);
  console.log(`NEW this run:     ${newJobs.length}  (+${relisted.length} relisted, ${unverified.length} unverified, ${carried.length} carried)`);
  console.log(`→ data/jobs.json + data/index.html + data/boards.json written`);
  console.log(mailed ? `→ digest.html written (email will go out in CI)` : `→ no digest (nothing new to email)`);
  if (leadNl.length) {
    console.log(`\nLead-tier NL / remote-EU:`);
    for (const j of leadNl.slice(0, 25))
      console.log(`  • [${j.score}] ${j.title} — ${j.company} (${j.location || "?"})${j.otherLocations ? ` +${j.otherLocations} loc` : ""}${j.languageRequirement ? ` {${j.languageRequirement}}` : ""} [${j.source}]`);
  }
  if (newJobs.length) {
    console.log(`\nNew roles:`);
    for (const j of newJobs.slice(0, 15))
      console.log(`  • ${j.title} — ${j.company} (${j.location || "?"}) [${j.source}]`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
