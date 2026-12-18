import type { Job } from "./types.js";
import { roleKey } from "./filter.js";

// What Job Radar remembers about each role across runs, keyed by roleKey (normalised
// title + company, so the same role from a different source or location is one role).
//
// "New" used to mean "not in the previous run's jobs.json". A source that failed for a
// single run (an Adzuna 503, a board timing out) made its roles vanish for that run,
// and the next run mailed them all again as new. Here "new" means never seen before,
// and a role that comes back after a real absence is reported as relisted instead.
export interface RoleRecord {
  first: string;     // YYYY-MM-DD first sighting
  last: string;      // YYYY-MM-DD latest sighting
  listings: number;  // separate listings: 1 + the times it came back after a gap
}
export type RoleState = Record<string, RoleRecord>;

// A role must be absent this long before its return counts as a relisting. Shorter
// gaps are a source flaking or a listing dropping off a results page for a day.
export const RELIST_GAP_DAYS = 14;
// Records not seen for this long are forgotten; a role returning after that is new.
export const ROLE_TTL_DAYS = 120;

const DAY = 86_400_000;
const day = (d: Date) => d.toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

export interface Sighting {
  isNew: boolean;
  relistedAfterDays?: number;
  first: string;
  listings: number;
}

// Record this run's roles. Returns the updated state and, per roleKey, how this
// sighting relates to the past. Pure: the caller loads and saves the state.
export function trackRoles(
  jobs: Job[], state: RoleState, now = new Date(),
): { state: RoleState; sightings: Map<string, Sighting> } {
  const today = day(now);
  const ttl = now.getTime() - ROLE_TTL_DAYS * DAY;
  const next: RoleState = {};
  for (const [k, r] of Object.entries(state))
    if (Date.parse(r.last) >= ttl) next[k] = { ...r };

  const sightings = new Map<string, Sighting>();
  for (const j of jobs) {
    const key = roleKey(j);
    if (sightings.has(key)) continue;          // one role, several rows (cross-posts)
    const r = next[key];
    if (!r) {
      next[key] = { first: today, last: today, listings: 1 };
      sightings.set(key, { isNew: true, first: today, listings: 1 });
      continue;
    }
    const gap = daysBetween(r.last, today);
    if (gap > RELIST_GAP_DAYS) {
      r.listings += 1;
      sightings.set(key, { isNew: false, relistedAfterDays: gap, first: r.first, listings: r.listings });
    } else {
      sightings.set(key, { isNew: false, first: r.first, listings: r.listings });
    }
    r.last = today;
  }
  return { state: next, sightings };
}

// One-off migration from data/seen-history.json, the repost tracker this replaces.
// Its dates were appended every RELIST_GAP_DAYS while a role stayed listed, so they
// give a reliable first sighting but not a listing count: listings restart at 1.
// Roles in the previous run's jobs.json were seen then, which sets `last`.
export function migrateSeenHistory(
  history: Record<string, string[]>, previous: Job[], previousRun?: string,
): RoleState {
  const out: RoleState = {};
  for (const [key, dates] of Object.entries(history)) {
    const valid = dates.filter((d) => !Number.isNaN(Date.parse(d))).sort();
    if (valid.length) out[key] = { first: valid[0], last: valid[valid.length - 1], listings: 1 };
  }
  const seen = previousRun ? previousRun.slice(0, 10) : undefined;
  for (const j of previous) {
    const key = roleKey(j);
    const r = out[key];
    const at = seen ?? j.lastSeenAt?.slice(0, 10);
    if (!at) continue;
    if (r) { if (at > r.last) r.last = at; }
    else out[key] = { first: at, last: at, listings: 1 };
  }
  return out;
}

// Carry-forward: last run's roles from origins that produced nothing reliable this run
// (errored, backing off, no key) stay listed for up to maxDays, tagged as carried, so
// a one-day outage doesn't empty the list. A role that is live again from any source
// is not carried twice.
export function carryForward<T extends Job>(
  previous: T[], live: Job[], unavailable: Set<string>, maxDays = 3, now = Date.now(),
): T[] {
  const liveIds = new Set(live.map((j) => j.id));
  const liveRoles = new Set(live.map(roleKey));
  const cutoff = now - maxDays * 86_400_000;
  return previous
    .filter((p) => p.origin && unavailable.has(p.origin) && !liveIds.has(p.id) && !liveRoles.has(roleKey(p)) &&
      p.lastSeenAt && Date.parse(p.lastSeenAt) >= cutoff)
    .map((p) => ({ ...p, carried: true, isNew: false, relistedAfterDays: undefined }));
}
