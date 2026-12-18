import type { Job } from "./types.js";
import { normTitle } from "./filter.js";

// Aggregators (Adzuna above all) keep ads alive long after the employer closed them:
// their links run through reposting funnels, and Adzuna re-stamps `created`, so the
// age filter never fires. When Job Radar also harvests that employer's own ATS board,
// the board is the truth: a role on it gets the employer's link, and a role missing
// from it is flagged as probably closed.

// "ABN AMRO International Services B.V." → "abnamro", "Dropbox, Inc." → "dropbox".
const SUFFIX = /\b(b ?v|n ?v|inc|incorporated|ltd|limited|llc|plc|gmbh|ag|sa|sas|srl|bv|nv|co|corp|corporation|company|group|holding|holdings|international|services|nederland|netherlands|europe|the)\b/g;
export function normCompany(name: string): string {
  return name.toLowerCase()
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/\.(com|io|nl|eu|ai|co)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(SUFFIX, " ")
    .replace(/\s+/g, "");
}

// Words that say nothing about which role it is.
const STOP = new Set(["senior", "sr", "junior", "jr", "medior", "the", "and", "of", "for", "in", "a",
  "an", "to", "with", "m", "f", "d", "x", "w", "mwd", "fmd", "nl", "amsterdam", "rotterdam", "utrecht"]);
export const titleTokens = (t: string): Set<string> =>
  new Set(normTitle(t).split(" ").filter((w) => w && !STOP.has(w)));

// Same role, allowing for aggregators rewriting titles: either one title's words all
// appear in the other (at least two of them), or the two share most of their words.
export function sameRole(a: Set<string>, b: Set<string>): boolean {
  if (!a.size || !b.size) return false;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const w of small) if (big.has(w)) shared++;
  if (shared === small.size && small.size >= 2) return true;
  return shared / (a.size + b.size - shared) >= 0.6;
}

interface Posting { tokens: Set<string>; url: string }
export interface EmployerIndex {
  postings: Map<string, Posting[]>; // normCompany → every live posting on its boards
  complete: Set<string>;            // companies whose board gave its full list
}

export function emptyIndex(): EmployerIndex {
  return { postings: new Map(), complete: new Set() };
}

// Add one successfully harvested board. `complete` is false when the vendor's list may
// be cut short (Workday is read to 100 postings, SuccessFactors only returns titles
// that passed the keyword gate): those can confirm a role but never rule one out.
export function addBoard(index: EmployerIndex, jobs: Job[], aliases: string[], complete: boolean): void {
  const names = new Set([...aliases, ...jobs.map((j) => j.company)].map(normCompany).filter((n) => n.length >= 3));
  for (const n of names) {
    const list = index.postings.get(n) ?? [];
    for (const j of jobs) list.push({ tokens: titleTokens(j.title), url: j.url });
    index.postings.set(n, list);
    if (complete && jobs.length) index.complete.add(n);
  }
}

// Sources that relay other sites' ads rather than publish an employer's own.
const AGGREGATORS = new Set(["adzuna", "jooble", "arbeitnow", "remoteok", "remotive", "jobicy"]);
export const isAggregated = (j: Job) => AGGREGATORS.has(j.source);

// Check each aggregator role against the employer's own board, when we have it.
export function checkAgainstEmployers(jobs: Job[], index: EmployerIndex): Job[] {
  return jobs.map((j) => {
    if (!isAggregated(j)) return j;
    const company = normCompany(j.company);
    const postings = index.postings.get(company);
    if (!postings) return j;
    const tokens = titleTokens(j.title);
    const hit = postings.find((p) => sameRole(tokens, p.tokens));
    if (hit) return { ...j, url: hit.url, boardCheck: "on-employer-board" as const };
    if (index.complete.has(company)) return { ...j, boardCheck: "not-on-employer-board" as const };
    return j;
  });
}
