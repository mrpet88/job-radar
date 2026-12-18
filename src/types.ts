// One normalized shape every source maps into.
export type Vendor =
  | "greenhouse" | "lever" | "ashby" | "workday"
  // EU/NL-heavy vendors: Recruitee (NL), Workable, SmartRecruiters, Teamtailor.
  | "recruitee" | "workable" | "smartrecruiters" | "teamtailor"
  // SAP SuccessFactors: large enterprises and public bodies (EU agencies). Vanity
  // domains, so it can't be discovered or probed — boards come from seedBoards.
  | "successfactors"
  | "web";

export interface Job {
  id: string;            // stable hash: source+company+title+location
  source: string;        // 'adzuna' | 'arbeitnow' | 'greenhouse' | ...
  vendor?: Vendor;       // set for ATS/discovery-sourced jobs
  title: string;
  company: string;
  location: string;
  remote: boolean;
  url: string;
  salaryMin?: number;
  salaryMax?: number;
  currency?: string;
  tags: string[];
  postedAt?: string;     // ISO date when known
  description?: string;  // short snippet
  details?: string;      // full body text for the AI screen; never stored or rendered
  tier?: string;         // scoring tier name once matched: "lead" | "adjacent" | "ic"
  score?: number;        // tier weight, after promotion/demotion adjustments
  otherLocations?: number; // cross-posting collapse: N further locations folded in
  languageRequirement?: string; // detected language demand (e.g. "C2", "native Dutch")
  repostCount?: number;  // separate listings of this role seen (>=2); annotation only
  origin?: string;       // what produced it: a boardKey, "adzuna:nl", "arbeitnow"… (carry-forward)
  lastSeenAt?: string;   // ISO time a source last actually returned it
  firstSeenAt?: string;  // YYYY-MM-DD this role was first seen by Job Radar (role-state)
  isNew?: boolean;       // first sighting ever (within the role-state TTL)
  relistedAfterDays?: number; // seen before, then absent this many days, now back
  carried?: boolean;     // not fetched this run: its source failed, so last run's copy is shown
  boardCheck?: "on-employer-board" | "not-on-employer-board"; // aggregator role vs the employer's own ATS
}

// A company career board we know how to harvest directly.
// `site`/`dc` are only meaningful for Workday tenants; `location`/`locationSearch`
// only for SuccessFactors ones.
export interface Board {
  vendor: Exclude<Vendor, "web">;
  token: string;         // greenhouse token / lever slug / ashby name / workday tenant / successfactors host
  site?: string;         // workday site (e.g. "External")
  dc?: string;           // workday data center (e.g. "wd1")
  location?: string;     // successfactors: location for every role (tenants rarely expose one)
  locationSearch?: string; // successfactors: server-side location filter (e.g. "Netherlands")
  name?: string;         // display name once resolved
  firstSeen: string;     // ISO date the board entered the registry
  lastOk?: string;       // ISO date of last successful harvest
  fails?: number;        // consecutive harvest failures (reset to 0 on success)
  lastTry?: string;      // ISO date of the last harvest attempt (drives back-off)
}

// Location policy: in-person and hybrid roles are restricted to onsiteCountries;
// remote roles are kept only when open to someone living there.
export interface LocationPolicy {
  onsiteCountries: string[]; // in-person/hybrid kept only if location matches one
  remoteRegions: string[];   // remote kept if location names one of these (or onsite, or nothing)
}

// A weighted band of keyword groups. Matching semantics are unchanged from the
// old flat `keywordsAny`: a job matches a tier if ANY of its groups fully match,
// and a group matches only when ALL its terms appear. The `weight` drives scoring
// and ranking (higher = more on-target), and `tier` names the band for display.
export interface KeywordTier {
  tier: string;        // "lead" | "adjacent" | "ic"
  weight: number;      // score contributed by a match in this tier
  groups: string[][];  // e.g. [["qa","lead"], ["test","manager"]]
}

export interface SearchCriteria {
  // Weighted keyword tiers. A job matches if ANY group in ANY tier fully matches
  // (within a group, ALL terms required). The highest matched tier weight becomes
  // the job's score; the tier name is shown as a badge.
  keywordTiers: KeywordTier[];
  excludeKeywords: string[];   // drop if any of these appear
  countries: string[];         // adzuna country codes: ['nl','gb','de']
  remoteOnly: boolean;
  visaSponsorship?: boolean;   // arbeitnow only
  location?: LocationPolicy;   // geo filter applied to every source
  maxAgeDays?: number;         // drop postings older than this (undefined = no limit)
}
