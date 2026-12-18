import type { Job } from "../types.js";
import { bodyFields } from "../util/http.js";
import { hashId } from "../util/id.js";

interface AdzunaJob {
  id: string; title: string; location?: { display_name?: string };
  company?: { display_name?: string }; redirect_url: string;
  salary_min?: number; salary_max?: number; created?: string;
  description?: string; category?: { label?: string };
}

export async function fetchAdzuna(opts: {
  appId: string; appKey: string; countries: string[]; what: string; maxPages: number;
}): Promise<{ jobs: Job[]; failed: string[] }> {
  const out: Job[] = [];
  // Countries whose result set came back incomplete. The caller keeps last run's
  // roles for these instead of treating every missing role as gone.
  const failed: string[] = [];
  for (const country of opts.countries) {
    for (let page = 1; page <= opts.maxPages; page++) {
      const u = new URL(`https://api.adzuna.com/v1/api/jobs/${country}/search/${page}`);
      u.searchParams.set("app_id", opts.appId);
      u.searchParams.set("app_key", opts.appKey);
      u.searchParams.set("results_per_page", "50");
      if (opts.what) u.searchParams.set("what_or", opts.what); // OR across terms
      u.searchParams.set("content-type", "application/json");
      let res: Response;
      try { res = await fetch(u, { signal: AbortSignal.timeout(20000) }); }
      catch (e) { console.warn(`[adzuna:${country}] page ${page} ${(e as Error).message}`); failed.push(country); break; }
      if (!res.ok) { console.warn(`[adzuna:${country}] page ${page} HTTP ${res.status}`); failed.push(country); break; }
      const json = (await res.json()) as { results: AdzunaJob[] };
      if (!json.results?.length) break;
      for (const j of json.results) {
        const loc = j.location?.display_name ?? "";
        out.push({
          id: hashId(["adzuna", j.company?.display_name ?? "", j.title, loc]),
          source: "adzuna",
          origin: `adzuna:${country}`,
          title: j.title,
          company: j.company?.display_name ?? "Unknown",
          location: loc,
          remote: /remote|thuiswerk|homeoffice/i.test(`${j.title} ${loc} ${j.description ?? ""}`),
          url: j.redirect_url,
          salaryMin: j.salary_min,
          salaryMax: j.salary_max,
          currency: country === "gb" ? "GBP" : "EUR",
          tags: j.category?.label ? [j.category.label] : [],
          postedAt: j.created,
          ...bodyFields((j.description ?? "").replace(/<[^>]+>/g, "")),
        });
      }
    }
  }
  console.log(`[adzuna] fetched ${out.length} jobs` + (failed.length ? ` (incomplete: ${failed.join(", ")})` : ""));
  return { jobs: out, failed };
}
