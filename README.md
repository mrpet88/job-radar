# Job Radar — prototype

Fetches career opportunities directly from job-board APIs (not LinkedIn scraping),
filters by your criteria, dedupes, flags roles it has **never seen before**, and
writes a static dashboard (`data/index.html`) + raw data (`data/jobs.json`).

## Why this approach
Most companies don't run their own job board — they rent an **ATS** (Greenhouse,
Lever, Ashby, Workday…), each of which exposes public job data. But those APIs
need a *per-company* identifier and there's no global cross-company search — so
Job Radar builds that company list itself:

**discover → remember → harvest**
1. **Discover** — two ways in, and they complement each other:
   - *Search* (costs credits): a web-search API runs
     `"<your keywords>" site:boards.greenhouse.io` and friends. Every hit is a live
     posting on *some* company's board — including obscure ones that never reach the
     classic sites. Good at finding companies you'd never have thought to name.
   - *Probe* (free): for companies you name in `probeCompanies`, guess the ATS slug
     from the name and ask each vendor directly. Good at pinning down a specific
     employer that search may take weeks to surface, or may never rank.
2. **Remember** — the board's `(vendor, token)` is parsed from the URL and saved to
   `data/boards.json`. This registry grows every run.
3. **Harvest** — each known board's full feed is pulled directly from the free ATS
   APIs (no key, no quota), then filtered to your criteria.

Over time you accumulate the per-company API map you'd never build by hand.

### Sources
- **Direct ATS** — Greenhouse, Lever, Ashby, Workday, plus the EU/NL-heavy vendors
  Recruitee, Workable, SmartRecruiters and Teamtailor (harvested from the registry).
- **SAP SuccessFactors** — big enterprises and public bodies, including EU agencies.
  Hand-seeded only; see below.
- **Discovery** — Brave Search or Google CSE finds new ATS boards (needs one free
  key), and slug probing finds named companies' boards for free.
- **Aggregators** (no key) — Arbeitnow, RemoteOK, Remotive, Jobicy; plus **Adzuna**
  (free dev key, 50+ countries incl. NL, salary), **Jooble** (free key) and
  **ReliefWeb** (UN/IGO/NGO roles; free, approved appname).

## Run locally
```bash
npm install
npm run build
npm start            # Arbeitnow works immediately, no key
open data/index.html
```

### Enable ATS discovery (the deep net)
Discovery needs one free search key. **Brave** is the default:
1. Sign up at https://brave.com/search/api/ and choose the **Web Search** plan
   ($5 / 1,000 requests) — *not* the "Answer"/grounding plan. Each plan includes
   **free $5 in credits every month** ≈ 1,000 searches/mo, which is enough here.
2. Export the key and run:
```bash
export BRAVE_API_KEY=xxxx
npm start                 # discovers boards → data/boards.json → harvests them
```
Only discovery spends credits; harvesting known boards is free. The full query list is
`leadKeywordGroups × atsDomains` plus the location-targeted queries — currently **180
searches**. Only `maxQueriesPerRun` (20) run per day, as a window that rotates through
the list (offset persisted in `data/discovery-state.json`), so the whole list is covered
about every **9 days** instead of the tail never running. At 20/day that's ~600/mo,
inside Brave's free credit. Set `JOB_RADAR_DISCOVER=false` to force a harvest-only run.

Prefer Google? Set `searchProvider = "google"` in `src/config.ts` and export
`GOOGLE_API_KEY` + `GOOGLE_CSE_CX` (Programmable Search, 100 queries/day free).
Without a key, discovery is skipped and only the aggregators run.
See [`docs/discovery-provider.md`](docs/discovery-provider.md) for why we're on Brave.

### Probe specific employers (free, no key)
Search discovery only finds companies that happen to rank for your keywords. If you
want a *particular* employer covered, add it to `probeCompanies` in `src/config.ts`:

```ts
export const probeCompanies: string[] = ["Adyen", "Mollie", "Picnic", /* … */];
```

Each run turns the name into up to four candidate slugs — the plain one, the same with
legal/geo suffixes stripped, and the de-hyphenated forms (`"Booking.com"` → `booking-com`,
`bookingcom`; `"Acme Holding B.V."` → `acme-holding-b-v`, `acme`, `acmeholdingbv`) — and
tries each against Greenhouse, Lever,
Ashby, Recruitee, Workable, SmartRecruiters and Teamtailor. A company resolves when a
vendor answers **with at least one job**, and the board then joins `data/boards.json`
and is harvested like any other. Workday isn't probed — it needs a tenant, data centre
*and* site, none of which follow from a company name.

Results are cached in `data/probe-state.json`: resolved companies are never re-probed,
and misses are retried after 30 days. So the cost is one sweep (~20s for 15 companies),
not a daily tax. Set `JOB_RADAR_PROBE=false` to skip it.

### Add a SuccessFactors employer (free, no key)
Large employers and public bodies — EU agencies, consultancies, multinationals — often
run SAP SuccessFactors, which none of the vendors above cover. It can't be found
automatically: every tenant sits on its own vanity domain, so there's no shared host
to search or slug to guess. Spot one by its job URLs, which look like
`https://<host>/job/<Title-Slug>/<numeric-id>/`, then add it to `seedBoards` in
`src/config.ts` with the host as `token`:

```ts
{ vendor: "successfactors", token: "careers.ema.europa.eu",
  name: "European Medicines Agency", location: "Amsterdam, Netherlands", firstSeen: "2026-10-08" },
{ vendor: "successfactors", token: "careers.capgemini.com",
  name: "Capgemini", locationSearch: "Netherlands", firstSeen: "2026-10-08" },
```

Tenants rarely show a location on their listings, so give one of:
- `location` — a single-site employer; every role gets it.
- `locationSearch` — a multinational; it filters server-side (Capgemini lists
  thousands of roles worldwide, ~80 in NL) and doubles as the location.

Each board is read through its listing pages; the full posting is fetched only for
titles that pass the keyword filter, so a big tenant costs a few requests, not
hundreds. Seed fields override the stored copy every run, so edits take effect
without touching `data/boards.json`.

### Enable Adzuna / Jooble / ReliefWeb (free, optional)
- Adzuna: register at https://developer.adzuna.com → `export ADZUNA_APP_ID=… ADZUNA_APP_KEY=…`
- Jooble: get a key at https://jooble.org/api/about → `export JOOBLE_API_KEY=…`
- ReliefWeb: request an appname at https://apidoc.reliefweb.int/parameters#appname
  (approved by hand, typically within days) → `export RELIEFWEB_APPNAME=…`. The
  public RSS feed isn't a keyless shortcut: it blocks scripted clients as bots.

## Change what you track
Edit `src/config.ts`:
- `criteria.keywordTiers` — weighted bands of keyword groups (`lead` / `adjacent` /
  `ic`). A job matches if ANY group in ANY tier matches, and a group matches only when
  ALL its terms do. The highest matched tier's weight becomes the job's score, which
  drives ranking; the tier name shows as a badge. Terms match **whole words in the
  title** (and tags), so inflections need their own group: `test` doesn't match
  "Testing", `engineer` doesn't match "Engineering". That gap once hid "Head of
  Testing" and every "Quality Engineering Specialist".
- `criteria.excludeKeywords`, `countries`, `remoteOnly`, `visaSponsorship`.
- `criteria.location` — geo filter: in-person/hybrid roles are kept only in
  `onsiteCountries`; remote roles only when the location names an onsite country, one
  of `remoteRegions` (Europe, EMEA, worldwide…), or no place at all. "Remote – US" is a
  residency requirement, so any other named place drops the role.
- `screening` — the AI screen (see below): model, batch size, and the `candidate` line.
- `criteria.maxAgeDays` — drop postings older than N days (undefined = no limit).
- `atsDomains` — which ATS domains discovery scans.
- `probeCompanies` — employers to probe for a board directly, no search key needed.
- `discovery.locationTerms` — extra location-targeted discovery (e.g. `["netherlands"]`
  adds one broad query per ATS domain to surface companies hiring there).
- `discovery.maxQueriesPerRun` — cap search-API usage per run.
- `demoteCompanies` — companies whose score is halved (feed-flooders and off-domain
  posters) so genuine hits still surface but sink.
- `seedBoards` — pin specific company boards to harvest directly (e.g. a Workday
  tenant like Honeywell), without waiting for discovery to find them. The only way
  in for SuccessFactors employers (see above).

## Scheduled + hosted (GitHub Actions)
1. Push this repo to GitHub.
2. Settings → Secrets → Actions: add `BRAVE_API_KEY` (for discovery) and optionally
   `ADZUNA_APP_ID`, `ADZUNA_APP_KEY`, `JOOBLE_API_KEY`, `RELIEFWEB_APPNAME`, plus the
   mail secrets below if you want the digest.
3. Settings → Pages → Source: GitHub Actions.
4. The workflow runs once daily (09:30 UTC), commits everything under `data/`, emails
   the new roles, and publishes the dashboard to your Pages URL. "NEW" detection works
   because `data/role-state.json` is committed each run — same for the board
   registry, probe results and screen verdicts.

## AI screen (optional)
Keyword matching can't tell a QA engineering manager from a backend one, and the
"must reside in the US" or "fluent Dutch required" line usually sits deep in the ad.
So after the filters, each role is read against your CV by Gemini
(`gemini-3.5-flash-lite` on the free tier by default), which gives one reason per
role: `fit`, `off-profile`, `too-junior`, `dutch-required` or `location-restricted`.
Anything but `fit` is dropped. The model sees the full ad text (up to 4,000 chars),
which is never stored or published.

- **Setup:** get a key at https://aistudio.google.com/apikey, then add repo secrets
  `GEMINI_API_KEY` and `JOB_RADAR_CV` (the CV pasted as plain text). Optionally set the
  repo *variable* `GEMINI_MODEL` to switch model. Locally: `export GEMINI_API_KEY=…`
  and put the CV in `cv.md` (gitignored).
- **Privacy:** this repo is public, so the CV only lives in the secret or the ignored
  `cv.md`. `data/screen-state.json` holds a reason code per job id and a hash, nothing
  derived from the CV. Note that on Gemini's **free tier Google may use prompts — the CV
  and the ads — to improve its products**, and humans may review them.
- **Cost:** verdicts are cached per job id, so only new roles cost calls (~5 a day). The
  first run, or any change to the CV or `screening.candidate`, re-judges everything.
- **Fails open:** if the key is missing, the quota runs out or the API is down, unjudged
  roles are kept and judged on a later run. `JOB_RADAR_SCREEN=false` skips it for one run.

## Email digest (optional)
Every run writes `digest.html` — the new roles in dashboard order (best-scoring
first, capped at 20) — and CI mails it to you. **No new roles → no file → no mail**,
so a quiet day is silent rather than an empty email.

Nothing is sent until you add the secrets. Gmail needs an **app password** (Google
Account → Security → 2-Step Verification → App passwords); your normal password won't
work over SMTP. Settings → Secrets → Actions:

| Secret | Value |
| --- | --- |
| `MAIL_USERNAME` | the Gmail address that sends (also the `From:`) |
| `MAIL_PASSWORD` | the 16-character app password |
| `MAIL_TO` | where the digest lands — can be the same address |

With `MAIL_USERNAME` unset the mail step is skipped and the run is unaffected. Sending
goes through [`dawidd6/action-send-mail`](https://github.com/dawidd6/action-send-mail)
over Gmail SMTP; the app password never leaves Actions secrets. To change how much the
email carries, edit `MAX_ROWS` in [`src/digest.ts`](src/digest.ts).

**Testing it** — waiting for a run to happen to find something is a poor way to learn
your SMTP settings are wrong. Actions → job-radar → *Run workflow* has a **force digest**
checkbox: it mails the current top 20 even on a quiet run, subject-prefixed `[test]` and
banner-marked so it can't be mistaken for real finds. Locally that's
`JOB_RADAR_DIGEST_FORCE=true npm start`, which writes `digest.html` for you to open —
local runs never send mail.

## How "new" detection works
Each job gets a stable id = `sha1(source|company|title|location)`, and each *role* a
key of normalised title + company, so the same role from Adzuna and from the
employer's board is one role. `data/role-state.json` keeps, per role, its first and
last sighting and how many separate listings it has had:

- **NEW**: never seen before (or not seen for 120 days). Only these lead the digest.
- **BACK**: seen before, absent for **more than 14 days**, listed again. These get their
  own digest section, and each return counts towards the `reposted ×N` badge.
- Anything else is still listed, or dropped off for a few days because a source
  hiccuped. It is never mailed again.

(Before this, "new" meant "not in the previous `jobs.json`", so a one-day Adzuna 503
re-mailed every Adzuna role the next day.)

## Failing sources and boards
- **Carry-forward.** Every job remembers its origin (a board, `adzuna:nl`, `arbeitnow`…).
  When an origin fails, is backing off or has no key, last run's roles from it stay on
  the dashboard for up to 3 days, tagged "kept from last run", instead of vanishing.
- **Board back-off.** A 404/410 twice in a row prunes and denylists a board. Any other
  failure (429, 5xx, timeout) says nothing about the board: it backs off for 1, 2, 4,
  then 7 days, and is only dropped after 10 straight failures and 30 days without a
  success. The run log breaks transient failures down by vendor and status.

## Aggregator roles vs the employer's own board
Aggregators (Adzuna especially) keep ads alive after the employer has closed them,
and Adzuna re-stamps their dates. Two checks catch that:

- **Employer board check.** When Job Radar also harvests the employer's own ATS board,
  an aggregator role found on it gets the employer's link (`on employer's board`), and
  one missing from it is flagged `not on employer's board — likely closed`. It is kept
  but sinks, and the digest lists it under "Probably closed" instead of as new. Workday
  boards capped at 100 postings and SuccessFactors can confirm a role but never rule
  one out.
- **Age by first sighting.** An aggregator role is dated by the older of its source
  date and the day Job Radar first saw it, so `maxAgeDays` applies even when the
  source re-dates the ad.

## Data files
| File | What it holds |
| --- | --- |
| `jobs.json` | The current matched set (also the carry-forward pool when a source fails) |
| `index.html` | The generated dashboard |
| `boards.json` | Registry of known company ATS boards |
| `dead.json` | Boards that 404'd, denylisted so discovery stops re-adding them (45-day TTL) |
| `discovery-state.json` | Where the rotating search-query window resumes |
| `probe-state.json` | Which `probeCompanies` resolved, and when each was last tried |
| `role-state.json` | First/last sighting and listing count per role: new, relisted and repost detection |
| `seen-history.json` | Legacy repost history, read once to seed `role-state.json` |
| `screen-state.json` | AI-screen verdict (reason code) per job id, plus the profile hash |

All are committed by CI each run — the history *is* the state.

`digest.html` is the one exception: it's written to the **repo root**, gitignored, and
consumed by the mail step in the same run. It's per-run output, not state.

## Roadmap (next phases)
- **Supabase**: replace the JSON files with Postgres for `first_seen` history,
  saved searches, and applied/dismissed state.
- **React dashboard**: full filtering UI on Vercel (Cortex stack), email/Slack
  alerts on new matches.
