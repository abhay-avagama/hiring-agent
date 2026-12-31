import { CASCADE_MINIMUM, CASCADE_WINDOWS, type Company, type Job, type JobAge, type JobSummary, type SearchQuery, type SearchWindow } from "./types.ts";
import { decodeEntities, providerSpec, type JsonGet } from "./providers.ts";
import { matchesSearchTerms, searchHaystack, searchTerms } from "./text-match.ts";
import { extractSkills } from "./skills.ts";
import { crawlSite, sitePostingsToJobs } from "./jobposting-site.ts";
import { classifyJob, isEligibleForCountry, normalizeLocation } from "./locations.ts";
import { experienceMatches, normalizeJobExperience } from "./experience.ts";
import { jobFacets } from "./job-facets.ts";

type Fetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** Every request to an employer's board says who is asking; a header the caller set wins. Some terms (Uber's) allow crawlers that identify themselves. */
export const CRAWLER_USER_AGENT = "OpeningsBot/1.0 (+https://jobopenings.now)";
export function identified(fetcher: Fetch): Fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers);
    if (!headers.has("user-agent")) headers.set("user-agent", CRAWLER_USER_AGENT);
    return fetcher(input, { ...init, headers });
  };
}

export interface Catalog {
  search(query: SearchQuery): Promise<JobSummary[]>;
  get(id: string): Promise<Job | null>;
}

interface CatalogOptions {
  companies: Company[];
  fetch?: Fetch;
  cacheTtlMs?: number;
}

interface GreenhouseJob {
  id: number;
  title: string;
  location: { name: string };
  absolute_url: string;
  first_published?: string;
  updated_at?: string;
  content?: string;
}

interface LeverJob {
  id: string;
  text: string;
  hostedUrl: string;
  categories?: { location?: string };
  descriptionPlain?: string;
  /** The requirements and responsibilities, which Lever keeps apart from the opening paragraph. */
  lists?: Array<{ text?: string; content?: string }>;
  additionalPlain?: string;
  workplaceType?: string;
  createdAt?: number;
}

interface AshbyJob {
  id: string;
  title: string;
  location?: string;
  isRemote?: boolean;
  jobUrl: string;
  descriptionPlain?: string;
  publishedAt?: string;
}

interface WorkdayJob {
  title: string;
  externalPath: string;
  locationsText?: string;
  postedOn?: string;
  bulletFields?: string[];
}

interface RecruiteeJob {
  guid: string;
  title: string;
  city?: string;
  state_name?: string;
  country_code?: string;
  remote?: boolean;
  hybrid?: boolean;
  on_site?: boolean;
  careers_url: string;
  updated_at?: string;
  published_at?: string;
  description?: string;
  requirements?: string;
  translations?: Record<string, { description?: string; requirements?: string; title?: string }>;
}

export function createCatalog(options: CatalogOptions): Catalog {
  const fetcher = options.fetch ?? globalThis.fetch;
  const cache = new Map<string, { expiresAt: number; jobs: Promise<Job[]> }>();

  async function fetchJobs(company: Company): Promise<Job[]> {
    const cached = cache.get(company.slug);
    if (cached && cached.expiresAt > Date.now()) return cached.jobs;
    const jobs = fetchSourceJobs(company, fetcher);
    cache.set(company.slug, { expiresAt: Date.now() + (options.cacheTtlMs ?? 5 * 60_000), jobs });
    try {
      return await jobs;
    } catch (error) {
      cache.delete(company.slug);
      throw error;
    }
  }

  return {
    async search(query) {
      const jobs = (await Promise.all(options.companies.map((company) => fetchJobs(company).catch(() => [])))).flat();

      return searchJobs(jobs, query);
    },
    async get(id) {
      const [ats, slug] = id.split(":", 3);
      const company = options.companies.find((candidate) => candidate.ats === ats && candidate.slug === slug);
      if (!company) return null;
      let job = (await fetchJobs(company)).find((candidate) => candidate.id === id) ?? null;
      if (job && !job.description.trim()) job = { ...job, description: await fetchJobDescription(company, job, fetcher) };
      if (job && !job.description.trim()) throw new Error(`Full description unavailable for job: ${id}`);
      return job ? normalizeJobExperience(job) : null;
    },
  };
}

export const DEFAULT_MAX_AGE_DAYS = 30;
export type SearchResult = JobSummary[] & { window?: SearchWindow; pagination?: { offset: number; limit: number; total: number; nextOffset: number | null } };

/** One window: dated jobs inside it; 0 means everything including undated. */
export function withinWindow(job: Pick<Job, "updatedAt">, days: number, now: number): boolean {
  if (days <= 0) return true;
  const time = postedTime(job);
  return time > 0 && time >= now - days * 86_400_000;
}

/** Keyword search newest first. Without maxAgeDays it walks 7, 14, 30, then everything until CASCADE_MINIMUM results appear; the window used rides on the result. */
export function searchJobs(jobs: Job[], query: SearchQuery, now: number = Date.now()): SearchResult {
  const result = searchOnce(jobs, query, now);
  // Without words to anchor it, dropping a filter would answer "jobs in Berlin" with every job anywhere.
  if ((result.pagination?.total ?? 0) > 0 || (query.offset ?? 0) > 0 || !searchTerms(query.query).length) return result;
  // Nothing at any age. Stacked filters were the commonest cause in real searches (a title, India, Pune and
  // remote together), so drop remote first, then the location, and say so rather than return an empty page.
  // ponytail: two fixed steps; a query-term ladder (drop "senior", "founding") is the next rung if this falls short.
  const relaxed: Array<"remote" | "location"> = [];
  let looser = { ...query };
  for (const filter of ["remote", "location"] as const) {
    if (looser[filter] === undefined) continue;
    const { [filter]: _dropped, ...rest } = looser; looser = rest; relaxed.push(filter);
    const retry = searchOnce(jobs, looser, now, [...relaxed]);
    if ((retry.pagination?.total ?? 0) > 0) return retry;
  }
  return result;
}

/**
 * Newest first, but an employer's first two matches come before anyone's third: a broad search for "engineer"
 * in India filled its first page with one employer posting in bulk. Within an employer, and when only one employer
 * matches, the order is untouched.
 */
const PER_EMPLOYER_RUN = 2;
function mixEmployers(jobs: Job[]): Job[] {
  const seen = new Map<string, number>();
  return jobs.map((job, index) => { const nth = seen.get(job.company) ?? 0; seen.set(job.company, nth + 1); return { job, index, run: Math.floor(nth / PER_EMPLOYER_RUN) }; })
    .sort((left, right) => left.run - right.run || left.index - right.index).map(({ job }) => job);
}

function searchOnce(jobs: Job[], query: SearchQuery, now: number, relaxed?: Array<"remote" | "location">): SearchResult {
  const matched = jobs.filter((job) => matches(job, query)).map(normalizeJobExperience).filter((job) => {
    if (query.experienceYears === undefined) return true;
    const experience = job.experience;
    return experience ? experienceMatches(experience, query.experienceYears) : query.includeUnknownExperience === true;
  });
  const run = (days: number) => matched.filter((job) => withinWindow(job, days, now)).sort((left, right) => postedTime(right) - postedTime(left) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const steps: SearchWindow["steps"] = [];
  let found: Job[] = [];
  for (const days of query.maxAgeDays !== undefined ? [query.maxAgeDays] : CASCADE_WINDOWS) {
    found = run(days);
    steps.push({ days, results: found.length });
    if (found.length >= CASCADE_MINIMUM) break;
  }
  // A role named in the title outranks one that only mentions the words in its description: "product manager"
  // once led with a collections associate whose advert happened to say both words.
  const terms = searchTerms(query.query);
  if (terms.length) {
    const named = found.filter((job) => matchesSearchTerms(haystackOf(job).title, terms));
    found = named.length === found.length ? mixEmployers(found) : [...mixEmployers(named), ...mixEmployers(found.filter((job) => !named.includes(job)))];
  } else found = mixEmployers(found);
  const offset = query.offset ?? 0, limit = query.limit ?? 50;
  const result = found.slice(offset, offset + limit).map((job) => toSummary(job, now)) as SearchResult;
  Object.defineProperty(result, "pagination", { value: { offset, limit, total: found.length, nextOffset: offset + limit < found.length ? offset + limit : null }, enumerable: false });
  Object.defineProperty(result, "window", { value: { daysUsed: steps[steps.length - 1]!.days, widened: steps.length > 1, steps, ...(relaxed ? { relaxed } : {}) } satisfies SearchWindow, enumerable: false });
  return result;
}

/** Age label from the posting date: new (≤7d), older (≤30d), stale, or undated. */
export function jobAge(job: Pick<Job, "updatedAt">, now: number = Date.now()): { postedDaysAgo?: number; age: JobAge } {
  const time = postedTime(job);
  if (time <= 0) return { age: "undated" };
  const postedDaysAgo = Math.max(0, Math.floor((now - time) / 86_400_000));
  return { postedDaysAgo, age: postedDaysAgo <= 7 ? "new" : postedDaysAgo <= 30 ? "older" : "stale" };
}

/** Posting time in ms for sorting; undated jobs sort last. */
export function postedTime(job: Pick<Job, "updatedAt">): number {
  const time = job.updatedAt ? Date.parse(job.updatedAt) : Number.NaN;
  return Number.isFinite(time) ? time : 0;
}

export interface FetchJobsObserver {
  onBackoff?(event: { status: number; delayMs: number }): void;
  workdayPageDelayMs?: number;
  /** Countries to fetch with Workday's country facet after a capped crawl, so roles beyond the 2,000-posting cap are not lost. */
  workdayCountries?: string[];
  pacingNow?: () => number;
  pacingSleep?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
}
export async function fetchSourceJobs(company: Company, rawFetcher: Fetch = globalThis.fetch, signal?: AbortSignal, observer?: FetchJobsObserver): Promise<Job[]> {
  const fetcher = identified(rawFetcher);
  if (company.ats === "workday") return fetchWorkdayJobs(company, fetcher, signal, observer);
  if (company.ats === "jobposting") {
    if (!company.companyDomain) throw new Error(`${company.name} company site source has no company domain`);
    const site = await crawlSite({ companyName: company.name, companyDomain: company.companyDomain, careerUrl: company.token }, { maxPages: 60, delayMs: 300, signal });
    return sitePostingsToJobs(company, site.postings);
  }
  const spec = providerSpec(company.ats);
  if (spec) {
    const get = jsonGetter(fetcher, company.name, signal, observer);
    const records = spec.fetchAll ? await spec.fetchAll(company.token, get) : spec.jobsFromBody(await get(spec.endpoint(company.token), spec.bodyFormat ?? "json"));
    if (!records) throw new Error(`${company.name} job board returned an invalid payload`);
    return records.map((record) => spec.normalize(company, record));
  }
  const url = company.ats === "greenhouse"
    ? `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(company.token)}/jobs?content=true`
    : company.ats === "lever"
      ? `https://api.lever.co/v0/postings/${encodeURIComponent(company.token)}?mode=json`
      : company.ats === "ashby"
        ? `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(company.token)}`
        : `https://${encodeURIComponent(company.token)}.recruitee.com/api/offers`;
  const response = await fetchWithRetry(fetcher, url, signal ? { signal } : undefined, company.name, observer);
  if (!response.ok) { await response.body?.cancel().catch(() => undefined); throw new Error(`${company.name} job board returned HTTP ${response.status}`); }
  const body = await response.json();
  return company.ats === "greenhouse"
    ? (body as { jobs: GreenhouseJob[] }).jobs.map((job) => normalizeGreenhouse(company, job))
    : company.ats === "lever"
      ? (body as LeverJob[]).map((job) => normalizeLever(company, job))
      : company.ats === "ashby"
        ? (body as { jobs: AshbyJob[] }).jobs.map((job) => normalizeAshby(company, job))
        : (body as { offers: RecruiteeJob[] }).offers.map((job) => normalizeRecruitee(company, job));
}

const WORKDAY_LISTING_CAP = 2000;
/** Country names as Workday tenants spell them in their facet lists. */
const WORKDAY_COUNTRY_NAMES: Record<string, string[]> = { IN: ["india"], US: ["united states of america", "united states", "usa"] };
/** Countries whose multi-location postings ("2 Locations") are labelled from the tenant's own country filter, not only on capped tenants. */
const WORKDAY_LABEL_COUNTRIES = new Set(["IN"]);
function workdayJobKey(job: WorkdayJob): string {
  // Bullets are tenant-defined display fields (e.g. "Regular"), not a requisition contract.
  // Preserve existing requisition IDs only when the posting URL corroborates them.
  const tail = job.externalPath.split("/").at(-1) ?? "";
  const suffix = tail.includes("_") ? tail.slice(tail.lastIndexOf("_") + 1) : "";
  const bullet = job.bulletFields?.[0]?.trim();
  if (bullet && /\d/.test(bullet) && (suffix === bullet || (suffix.startsWith(`${bullet}-`) && /^\d+$/.test(suffix.slice(bullet.length + 1))))) return bullet;
  return suffix && /^[a-z0-9.-]+$/i.test(suffix) && /\d/.test(suffix) ? suffix : job.externalPath;
}

export interface WorkdayCountryFacet { parameter: string; id: string; count: number }
/**
 * The tenant's own country filter, read from the facets of an unfiltered listing. Tenants name the parameter
 * differently (locationCountry, Location_Country, custom fields), and a tenant that does not recognise a parameter
 * silently returns everything, so the name must come from the tenant, never from a constant.
 */
export function workdayCountryFacets(facets: unknown): Map<string, WorkdayCountryFacet> {
  const found = new Map<string, WorkdayCountryFacet>();
  const walk = (node: unknown, parameter?: string) => {
    if (Array.isArray(node)) { for (const child of node) walk(child, parameter); return; }
    if (typeof node !== "object" || node === null) return;
    const record = node as Record<string, unknown>;
    const own = typeof record.facetParameter === "string" ? record.facetParameter : parameter;
    if (own && /country/i.test(own) && typeof record.descriptor === "string" && typeof record.id === "string" && typeof record.count === "number") {
      const name = record.descriptor.trim().toLowerCase();
      for (const [code, names] of Object.entries(WORKDAY_COUNTRY_NAMES)) if (names.includes(name) && !found.has(code)) found.set(code, { parameter: own, id: record.id, count: record.count });
    }
    for (const value of Object.values(record)) if (typeof value === "object" && value !== null) walk(value, own);
  };
  walk(facets);
  return found;
}

// Page 0's total is a snapshot, and a 12-18k tenant takes minutes to page: roles closed meanwhile leave the end
// a few short (CVS Health 18420 of 18423, Lowe's 12477 of 12478 on 17 Dec), and an exact check quarantined both.
// 0.2% of the total, rounded down; a short page far from the end still throws.
export function workdayAllowedShortfall(expected: number): number {
  return Math.floor(expected * 0.002); // 0 under 500 jobs: a small board pages in seconds and stays exact
}

async function fetchWorkdayJobs(company: Company, fetcher: Fetch, signal?: AbortSignal, observer?: FetchJobsObserver): Promise<Job[]> {
  const source = parseWorkdayToken(company.token);
  const endpoint = `https://${source.host}/wday/cxs/${encodeURIComponent(source.tenant)}/${encodeURIComponent(source.site)}/jobs`;
  const limit = 20;
  const pageDelayMs = Math.max(0, Math.trunc(observer?.workdayPageDelayMs ?? 0));
  const pacingNow = observer?.pacingNow ?? Date.now;
  const pacingSleep = observer?.pacingSleep ?? abortableDelay;
  let previousPageStart: number | undefined;
  let pageGate = Promise.resolve();
  async function pacePageStart() {
    if (!pageDelayMs) return;
    let release!: () => void;
    const previous = pageGate;
    pageGate = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      const remaining = previousPageStart === undefined ? 0 : previousPageStart + pageDelayMs - pacingNow();
      if (remaining > 0) await pacingSleep(remaining, signal);
      previousPageStart = pacingNow();
    } finally { release(); }
  }
  async function page(offset: number, appliedFacets: Record<string, string[]> = {}): Promise<{ total: number; jobs: WorkdayJob[]; facets?: unknown; unusable?: number }> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await pacePageStart();
      const response = await fetcher(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ appliedFacets, limit, offset, searchText: "" }), signal });
      if (response.ok) {
        const body = await response.json() as { total?: unknown; jobPostings?: unknown; facets?: unknown };
        if (!Number.isInteger(body.total) || !Array.isArray(body.jobPostings)) throw new Error(`${company.name} Workday source returned an invalid payload`);
        // Workday began returning postings with no externalPath on 13 October, and every one of them threw
        // inside workdayJobKey, taking the whole tenant down with it: 48 sources failed in an afternoon. A
        // posting with no path cannot produce an apply link, so it is of no use here either way — but it is
        // dropped loudly, because a provider quietly shedding postings is how a source empties itself.
        const postings = (body.jobPostings as WorkdayJob[]).filter((job) => typeof job?.externalPath === "string" && job.externalPath.length > 0);
        if (postings.length < body.jobPostings.length) {
          console.error(`${company.name} Workday source: skipped ${body.jobPostings.length - postings.length} posting(s) with no externalPath`);
        }
        return { total: body.total as number, jobs: postings, facets: body.facets,
                 unusable: (body.jobPostings as unknown[]).length - postings.length };
      }
      if (!isTransientStatus(response.status) || attempt === 2) { await response.body?.cancel().catch(() => undefined); throw new Error(`${company.name} job board returned HTTP ${response.status}`); }
      const delayMs = retryDelayMs(response, attempt);
      observer?.onBackoff?.({ status: response.status, delayMs });
      await response.body?.cancel().catch(() => undefined);
      await abortableDelay(delayMs, signal);
    }
    throw new Error(`${company.name} Workday source exhausted retries`);
  }
  const first = await page(0);
  if (first.total < first.jobs.length || first.total > 100_000) throw new Error(`${company.name} Workday source reported an invalid total`);
  const offsets = Array.from({ length: Math.ceil(first.total / limit) - 1 }, (_, index) => (index + 1) * limit);
  const pages = new Array<WorkdayJob[]>(offsets.length);
  const pageUnusable: number[] = [];
  let cursor = 0;
  async function worker() {
    while (cursor < offsets.length) {
      const index = cursor++;
      const offset = offsets[index]!;
      const result = await page(offset);
      if (result.jobs.length === 0 && first.total - offset > workdayAllowedShortfall(first.total)) throw new Error(`${company.name} Workday source truncated at offset ${offset} of ${first.total}`);
      pages[index] = result.jobs;
      pageUnusable[index] = result.unusable ?? 0;
    }
  }
  const workerCount = pageDelayMs > 0 ? 1 : Math.min(4, offsets.length);
  await Promise.all(Array.from({ length: workerCount }, worker));
  // Postings Workday sent without a path were never usable, so they are not evidence of a truncated read.
  // The check still fires for a genuinely short page, which is what stops a partial crawl emptying a tenant.
  const unusable = (first.unusable ?? 0) + pages.reduce((sum, _, index) => sum + (pageUnusable[index] ?? 0), 0);
  const expected = first.total - unusable;
  const jobs = [first.jobs, ...pages].flat().slice(0, expected);
  if (expected - jobs.length > workdayAllowedShortfall(expected)) throw new Error(`${company.name} Workday source returned ${jobs.length} of ${expected} jobs`);
  if (jobs.length < expected) console.error(`${company.name} Workday source returned ${jobs.length} of ${expected} jobs, within tolerance`);
  // Two reasons to run a country pass with the tenant's own filter: past 2,000 postings the unfiltered listing stops,
  // and multi-location postings read "2 Locations" there, so their countries are invisible without the filter.
  const countryFacets = workdayCountryFacets(first.facets);
  const seen = new Set(jobs.map((job) => workdayJobKey(job)));
  const countryKeys = new Map<string, Set<string>>();
  const normalizedFirst = jobs.map((job) => normalizeWorkday(company, source, job));
  for (const code of (observer?.workdayCountries ?? []).map((value) => value.toUpperCase())) {
    const facet = countryFacets.get(code);
    if (!facet || facet.count === 0) continue;
    const detected = normalizedFirst.filter((job) => job.eligibleCountries.includes(code)).length;
    const capped = first.total >= WORKDAY_LISTING_CAP;
    const unlabelled = WORKDAY_LABEL_COUNTRIES.has(code) && facet.count > detected;
    if (!capped && !unlabelled) continue;
    const applied = { [facet.parameter]: [facet.id] };
    // Best effort: some tenants reject a filter with HTTP 400. The unfiltered listing is still a valid crawl.
    try {
      const head = await page(0, applied);
      // A tenant that ignores the filter returns its whole listing; a total above the facet count means the filter did not apply.
      if (head.total > facet.count + 5) continue;
      const pages = [head.jobs];
      for (let offset = limit; offset < Math.min(head.total, WORKDAY_LISTING_CAP); offset += limit) pages.push((await page(offset, applied)).jobs);
      const keys = countryKeys.get(code) ?? new Set<string>();
      for (const job of pages.flat()) {
        const key = workdayJobKey(job);
        keys.add(key);
        if (!seen.has(key)) { seen.add(key); jobs.push(job); }
      }
      countryKeys.set(code, keys);
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  return jobs.map((job) => {
    const normalized = normalizeWorkday(company, source, job);
    const key = workdayJobKey(job);
    const add = [...countryKeys].filter(([code, keys]) => keys.has(key) && !normalized.eligibleCountries.includes(code)).map(([code]) => code);
    return add.length ? { ...normalized, eligibleCountries: [...normalized.eligibleCountries, ...add].sort(), excludedCountries: normalized.excludedCountries.filter((code) => !add.includes(code)), eligibilityConfidence: "explicit" as const } : normalized;
  });
}

/** JSON fetch with the catalog's retry and backoff, shaped for the table-driven providers. */
function jsonGetter(fetcher: Fetch, companyName: string, signal?: AbortSignal, observer?: FetchJobsObserver): JsonGet {
  return async (url, format = "json", init) => {
    const response = await fetchWithRetry(fetcher, url, { ...(init ?? {}), ...(signal ? { signal } : {}) }, companyName, observer);
    if (!response.ok) { await response.body?.cancel().catch(() => undefined); throw new Error(`${companyName} job board returned HTTP ${response.status}`); }
    return format === "text" ? response.text() : response.json();
  };
}

async function fetchWithRetry(fetcher: Fetch, input: string | URL, init: RequestInit | undefined, companyName: string, observer?: FetchJobsObserver): Promise<Response> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetcher(input, init);
    if (response.ok || !isTransientStatus(response.status)) return response;
    if (attempt === 2) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`${companyName} job board returned HTTP ${response.status}`);
    }
    const delayMs = retryDelayMs(response, attempt);
    observer?.onBackoff?.({ status: response.status, delayMs });
    await response.body?.cancel().catch(() => undefined);
    await abortableDelay(delayMs, init?.signal ?? undefined);
  }
  throw new Error(`${companyName} job source exhausted retries`);
}

export function isTransientStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504 || status === 520;
}

export function retryDelayMs(response: Response, attempt: number): number {
  // Never sooner than our own backoff: Workable answers 429 with a Retry-After that reads as zero, and taking it at
  // its word re-sent every request at once (1,824 throttles, 0s of backoff, 185 boards lost on 8 Dec).
  const floor = (response.status === 429 ? 2_000 : 500) * 2 ** attempt;
  const value = response.headers.get("retry-after");
  if (value !== null) {
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(30_000, Math.max(floor, seconds * 1_000));
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.min(30_000, Math.max(floor, date - Date.now()));
  }
  return floor;
}

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (!ms) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeWorkday(company: Company, source: ReturnType<typeof parseWorkdayToken>, job: WorkdayJob): Job {
  const location = job.locationsText ?? "Unspecified";
  const requisition = workdayJobKey(job);
  return classifyJob({
    id: `workday:${company.slug}:${requisition}`,
    company: company.name,
    title: job.title,
    location,
    remote: /remote/i.test(location),
    workMode: /remote/i.test(location) ? "remote" : "unknown",
    eligibleCountries: [], excludedCountries: [], eligibleRegions: [], eligibilityConfidence: "unknown",
    url: `https://${source.host}${workdaySitePath(source)}${job.externalPath}`,
    ...(workdayPostedAt(job.postedOn) ? { updatedAt: workdayPostedAt(job.postedOn) } : {}),
    description: "",
  });
}

/** Workday lists only a relative label ("Posted Today", "Posted 3 Days Ago", "Posted 30+ Days Ago"); turn it into an approximate posting date. */
export function workdayPostedAt(label: string | undefined, now: number = Date.now()): string | undefined {
  const text = label?.trim().toLowerCase() ?? "";
  let days: number | undefined;
  if (/\btoday\b/.test(text)) days = 0;
  else if (/\byesterday\b/.test(text)) days = 1;
  else { const match = /(\d+)\+?\s*days?\s*ago/.exec(text); if (match) days = Number(match[1]) + (text.includes("+") ? 1 : 0); }
  if (days === undefined) return undefined;
  return new Date(now - days * 86_400_000).toISOString().slice(0, 10);
}

/** The full description for a job whose listing carried none (Workday and providers with a detail endpoint); "" when there is no detail source. */
export async function fetchJobDescription(company: Company, job: Job, rawFetcher: Fetch): Promise<string> {
  const fetcher = identified(rawFetcher);
  if (company.ats === "workday") return fetchWorkdayDescription(company, job.url, fetcher);
  const spec = providerSpec(company.ats);
  return spec?.detail ? spec.detail(company, job, jsonGetter(fetcher, company.name)) : "";
}

async function fetchWorkdayDescription(company: Company, jobUrl: string, fetcher: Fetch): Promise<string> {
  const source = parseWorkdayToken(company.token);
  const path = new URL(jobUrl).pathname.replace(new RegExp(`^${escapeRegExp(workdaySitePath(source))}`), "");
  const response = await fetcher(`https://${source.host}/wday/cxs/${encodeURIComponent(source.tenant)}/${encodeURIComponent(source.site)}${path}`);
  if (!response.ok) throw new Error(`${company.name} job detail returned HTTP ${response.status}`);
  const body = await response.json() as { jobPostingInfo?: { jobDescription?: unknown } };
  if (typeof body.jobPostingInfo?.jobDescription !== "string") throw new Error(`${company.name} job detail returned an invalid payload`);
  return stripHtml(body.jobPostingInfo.jobDescription);
}

/** Shared myworkdaysite.com hosts serve a tenant's site under /recruiting/<tenant>/; the bare site path answers 500 there. */
function workdaySitePath(source: { host: string; tenant: string; site: string }): string {
  return source.host.endsWith(".myworkdaysite.com") ? `/en-US/recruiting/${source.tenant}/${source.site}` : `/en-US/${source.site}`;
}

function parseWorkdayToken(token: string): { host: string; tenant: string; site: string } {
  const [host, tenant, site, ...rest] = token.split("/");
  if (!host || !tenant || !site || rest.length) throw new Error(`Invalid Workday source token: ${token}`);
  return { host, tenant, site };
}

function escapeRegExp(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

function normalizeAshby(company: Company, job: AshbyJob): Job {
  const location = job.location ?? "Unspecified";
  return classifyJob({
    id: `ashby:${company.slug}:${job.id}`,
    company: company.name,
    title: job.title,
    location,
    remote: job.isRemote ?? /remote/i.test(location),
    workMode: job.isRemote ? "remote" : "unknown",
    eligibleCountries: [],
    excludedCountries: [],
    eligibleRegions: [],
    eligibilityConfidence: "unknown",
    url: job.jobUrl,
    updatedAt: job.publishedAt,
    description: job.descriptionPlain ?? "",
  });
}

/**
 * Lever splits an advert across three fields and a board may fill any of them. Reading only the opening
 * paragraph left more than half of Lever's roles with no description at all: one aggregator alone publishes
 * 4,076 postings whose `descriptionPlain` is empty and whose requirements sit entirely in `lists`. Those
 * requirements are also where the skills a candidate searches for are written, so this is the part that counts.
 */
function leverDescription(job: LeverJob): string {
  const sections = [job.descriptionPlain ?? ""];
  for (const list of job.lists ?? []) sections.push([list.text ?? "", stripHtml(list.content ?? "")].filter(Boolean).join("\n"));
  sections.push(job.additionalPlain ?? "");
  return sections.map((section) => section.trim()).filter(Boolean).join("\n\n");
}

function normalizeLever(company: Company, job: LeverJob): Job {
  const location = job.categories?.location ?? "Unspecified";
  return classifyJob({
    id: `lever:${company.slug}:${job.id}`,
    company: company.name,
    title: job.text,
    location,
    remote: job.workplaceType === "remote" || /remote/i.test(location),
    workMode: job.workplaceType === "remote" ? "remote" : job.workplaceType === "hybrid" ? "hybrid" : job.workplaceType === "onsite" ? "onsite" : "unknown",
    eligibleCountries: [],
    excludedCountries: [],
    eligibleRegions: [],
    eligibilityConfidence: "unknown",
    url: job.hostedUrl,
    updatedAt: job.createdAt ? new Date(job.createdAt).toISOString() : undefined,
    description: leverDescription(job),
  });
}

/**
 * Greenhouse's own job URL when the feed links to the employer's careers site ("stripe.com/jobs/search?gh_jid=…").
 * The aggregator keeps only links on the provider's host, so 162 boards (Stripe, Airbnb, Databricks, Coinbase…) never
 * reached search (found 30 Dec 2026). Greenhouse redirects this URL to the employer's posting, so the candidate lands
 * where they would have.
 */
function greenhouseUrl(company: Company, job: GreenhouseJob): string {
  // An http:// Greenhouse link (Vox Media's) is upgraded: the aggregator keeps https links only.
  try { const url = new URL(job.absolute_url); if (/(^|\.)greenhouse\.io$/i.test(url.hostname)) { url.protocol = "https:"; return url.toString(); } } catch { /* fall through */ }
  return `https://job-boards.greenhouse.io/${encodeURIComponent(company.token)}/jobs/${job.id}`;
}

function normalizeGreenhouse(company: Company, job: GreenhouseJob): Job {
  const location = job.location?.name ?? "Unspecified";
  return classifyJob({
    id: `greenhouse:${company.slug}:${job.id}`,
    company: company.name,
    title: job.title,
    location,
    remote: /remote/i.test(location),
    workMode: "unknown",
    eligibleCountries: [],
    excludedCountries: [],
    eligibleRegions: [],
    eligibilityConfidence: "unknown",
    url: greenhouseUrl(company, job),
    updatedAt: job.first_published ?? job.updated_at,
    description: stripHtml(job.content ?? ""),
  });
}

function normalizeRecruitee(company: Company, job: RecruiteeJob): Job {
  const location = [job.city, job.state_name, job.country_code?.toUpperCase()].filter(Boolean).join(", ") || "Unspecified";
  const translation = job.translations?.en ?? Object.values(job.translations ?? {})[0];
  const description = [translation?.description ?? job.description, translation?.requirements ?? job.requirements].filter(Boolean).map((value) => stripHtml(value!)).join("\n\n");
  const updatedAt = job.published_at ?? job.updated_at;
  return classifyJob({
    id: `recruitee:${company.slug}:${job.guid}`,
    company: company.name,
    title: translation?.title ?? job.title,
    location,
    remote: job.remote === true,
    workMode: job.remote ? "remote" : job.hybrid ? "hybrid" : job.on_site ? "onsite" : "unknown",
    eligibleCountries: [], excludedCountries: [], eligibleRegions: [], eligibilityConfidence: "unknown",
    url: job.careers_url,
    ...(updatedAt ? { updatedAt: new Date(updatedAt).toISOString() } : {}),
    description,
  });
}

/**
 * Each job's searchable text, built once and kept for as long as the job object lives. Every search used to
 * rebuild it for all ~330k jobs in the hosted index, about a second a query before synonyms made it dearer.
 * ponytail: keyed on the object, so a rebuilt snapshot simply starts a fresh cache and the old one is collected.
 */
const HAYSTACKS = new WeakMap<Job, { all: string; title: string }>();
function haystackOf(job: Job): { all: string; title: string } {
  let cached = HAYSTACKS.get(job);
  if (!cached) {
    cached = { all: searchHaystack(`${job.title} ${job.company} ${job.skills ?? extractSkills(job.description)}`), title: searchHaystack(`${job.title} ${job.company}`) };
    HAYSTACKS.set(job, cached);
  }
  return cached;
}

function matches(job: Job, query: SearchQuery): boolean {
  const terms = searchTerms(query.query);
  const location = query.location ? normalizeLocation(query.location) : undefined;
  // Whole tokens only: a substring match once made "ios" find "Axio Biosolutions".
  // A skill stated only in the description is what most searches are for, so the description's vocabulary
  // terms join the title and employer. The hosted index sends them precomputed; a local crawl reads them here.
  return (terms.length === 0 || matchesSearchTerms(haystackOf(job).all, terms))
    && (!location || normalizeLocation(job.location).includes(location))
    && (!query.country || isEligibleForCountry(job, query.country))
    && (query.remote === undefined || job.remote === query.remote);
}

function toSummary(job: Job, now: number = Date.now()): JobSummary {
  const { description: _description, ...summary } = job;
  return { ...summary, ...jobAge(job, now), ...jobFacets(job) };
}

function stripHtml(value: string): string {
  return value
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&[#a-z0-9]+;/gi, (entity) => decodeEntities(entity))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
