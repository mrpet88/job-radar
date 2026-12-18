import fs from "node:fs/promises";
import path from "node:path";
import type { Board } from "./types.js";
import type { ProbeState } from "./probe.js";
import type { RoleState } from "./roles.js";
import type { ScreenState } from "./screen.js";

const DATA_DIR = path.resolve("data");
const STORE = path.join(DATA_DIR, "boards.json");
const DEAD = path.join(DATA_DIR, "dead.json");
const STATE = path.join(DATA_DIR, "discovery-state.json");
const PROBE = path.join(DATA_DIR, "probe-state.json");
const HISTORY = path.join(DATA_DIR, "seen-history.json");   // legacy, read once to migrate
const ROLES = path.join(DATA_DIR, "role-state.json");
const SCREEN = path.join(DATA_DIR, "screen-state.json");

export const boardKey = (b: Pick<Board, "vendor" | "token" | "site">) =>
  `${b.vendor}:${b.token.toLowerCase()}:${(b.site ?? "").toLowerCase()}`;

export async function loadBoards(): Promise<Board[]> {
  try {
    return JSON.parse(await fs.readFile(STORE, "utf8")) as Board[];
  } catch { return []; }
}

export async function saveBoards(boards: Board[]): Promise<void> {
  boards.sort((a, b) => a.vendor.localeCompare(b.vendor) || a.token.localeCompare(b.token));
  await fs.writeFile(STORE, JSON.stringify(boards, null, 2));
}

// Denylist of boards that returned 404/410 (gone). Maps boardKey → ISO date they
// died, so we can stop re-discovering them but retry again after a TTL in case a
// company revives its board.
export type DeadList = Record<string, string>;

export async function loadDead(): Promise<DeadList> {
  try {
    return JSON.parse(await fs.readFile(DEAD, "utf8")) as DeadList;
  } catch { return {}; }
}

export async function saveDead(dead: DeadList): Promise<void> {
  await fs.writeFile(DEAD, JSON.stringify(dead, null, 2));
}

// Rotating discovery window: only maxQueriesPerRun queries run per day, so we
// persist where the window ended and resume there next run. This walks the whole
// (lead-tier) query list over several days instead of forever re-running the head.
export async function loadDiscoveryOffset(): Promise<number> {
  try {
    const { offset } = JSON.parse(await fs.readFile(STATE, "utf8")) as { offset?: number };
    return Number.isFinite(offset) ? Math.max(0, Math.floor(offset as number)) : 0;
  } catch { return 0; }
}

export async function saveDiscoveryOffset(offset: number): Promise<void> {
  await fs.writeFile(STATE, JSON.stringify({ offset }, null, 2));
}

// Per-company slug-probing state: which config.probeCompanies resolved to a
// board, and when each was last attempted (so misses are retried on a TTL rather
// than every run). See src/probe.ts.
export async function loadProbeState(): Promise<ProbeState> {
  try {
    return JSON.parse(await fs.readFile(PROBE, "utf8")) as ProbeState;
  } catch { return {}; }
}

export async function saveProbeState(state: ProbeState): Promise<void> {
  const sorted = Object.fromEntries(Object.entries(state).sort(([a], [b]) => a.localeCompare(b)));
  await fs.writeFile(PROBE, JSON.stringify(sorted, null, 2));
}

// Legacy repost tracker (roleKey → sighting dates). Only read to seed role-state.json
// on the first run after the switch; see migrateSeenHistory() in src/roles.ts.
export type SeenHistory = Record<string, string[]>;
export async function loadSeenHistory(): Promise<SeenHistory> {
  try {
    return JSON.parse(await fs.readFile(HISTORY, "utf8")) as SeenHistory;
  } catch { return {}; }
}

// Per-role first/last sighting and listing count. See src/roles.ts.
// Undefined when the file doesn't exist yet, so the caller knows to migrate.
export async function loadRoleState(): Promise<RoleState | undefined> {
  try {
    return JSON.parse(await fs.readFile(ROLES, "utf8")) as RoleState;
  } catch { return undefined; }
}

export async function saveRoleState(state: RoleState): Promise<void> {
  const sorted = Object.fromEntries(Object.entries(state).sort(([a], [b]) => a.localeCompare(b)));
  await fs.writeFile(ROLES, JSON.stringify(sorted, null, 2));
}

// Cached AI-screen verdicts per job id. See screen() in src/screen.ts.
export async function loadScreenState(): Promise<ScreenState> {
  try {
    return JSON.parse(await fs.readFile(SCREEN, "utf8")) as ScreenState;
  } catch { return { profile: "", verdicts: {} }; }
}

export async function saveScreenState(state: ScreenState): Promise<void> {
  await fs.writeFile(SCREEN, JSON.stringify(state, null, 2));
}

// Drop denylist entries older than ttlDays so revived boards can be re-found.
export function pruneExpiredDead(dead: DeadList, ttlDays = 45): DeadList {
  const cutoff = Date.now() - ttlDays * 86_400_000;
  const out: DeadList = {};
  for (const [k, iso] of Object.entries(dead)) {
    const t = Date.parse(iso);
    if (Number.isNaN(t) || t >= cutoff) out[k] = iso;
  }
  return out;
}

// Merge freshly discovered boards into the registry. Returns the merged list and
// the boards that are new this run (for logging). Existing entries are preserved.
// Candidates on the (non-expired) denylist are skipped.
export function mergeBoards(
  existing: Board[],
  candidates: Omit<Board, "firstSeen">[],
  dead: DeadList = {},
): { merged: Board[]; added: Board[] } {
  const now = new Date().toISOString();
  const byKey = new Map(existing.map((b) => [boardKey(b), b]));
  const added: Board[] = [];
  for (const c of candidates) {
    const k = boardKey(c);
    if (byKey.has(k) || dead[k]) continue;
    const b: Board = { ...c, firstSeen: now };
    byKey.set(k, b);
    added.push(b);
  }
  return { merged: [...byKey.values()], added };
}

// ── Harvest failure policy ──
// A board can fail two ways. 404/410 means it's gone: two strikes in a row and it's
// pruned and denylisted. Anything else (429, 5xx, timeouts, network) says nothing
// about the board, so it is never pruned for that alone: it backs off instead and
// is only dropped once it has failed for weeks with no success at all.
const DAY = 86_400_000;
export const GONE_STRIKES = 2;
export const BACKOFF_AFTER = 3;          // consecutive failures before back-off starts
export const ABANDON_AFTER = 10;         // …and before a never-recovering board is dropped
export const ABANDON_IF_NO_OK_DAYS = 30;

// Days to wait before the next try: 1, 2, 4, then 7 at most.
export const backoffDays = (fails: number) =>
  fails < BACKOFF_AFTER ? 0 : Math.min(2 ** (fails - BACKOFF_AFTER), 7);

export function shouldSkip(b: Board, now = Date.now()): boolean {
  const wait = backoffDays(b.fails ?? 0);
  if (!wait || !b.lastTry) return false;
  // Runs drift by a few hours, so allow some slack rather than skip a whole extra day.
  return now - Date.parse(b.lastTry) < wait * DAY - 3 * 3_600_000;
}

export function pruneReason(b: Board, gone: boolean, now = Date.now()): "gone" | "abandoned" | undefined {
  const fails = b.fails ?? 0;
  if (gone && fails >= GONE_STRIKES) return "gone";
  const lastOk = b.lastOk ? Date.parse(b.lastOk) : 0;
  if (fails >= ABANDON_AFTER && now - lastOk > ABANDON_IF_NO_OK_DAYS * DAY) return "abandoned";
  return undefined;
}
