import { readFile } from "node:fs/promises";
import { atomicJson } from "./atomic-file.ts";
import { stampReport, type ReportMeta } from "./report-meta.ts";
import { mergeEnrichmentLeads, type EnrichmentLead } from "./enrichment-registry.ts";
import { PROVIDERS } from "./providers.ts";
import { resolveSource } from "./source-verification.ts";
import type { Ats } from "./types.ts";
import { assertArtifactFile } from "./artifact-path.ts";

type Fetch = (input: string | URL, init?: RequestInit) => Promise<Response>;
interface Options {
  /** Backoff between index retries. Only set in tests, where real seconds are dead time. */
  retryDelayMs?: number;
  /** Pause between page reads; the public index sheds load with 504s. Only lowered in tests. */
  pageDelayMs?: number;
  /** Pages read per pattern when walking the whole index (the default). Beyond it the pattern is reported truncated. */
  maxPages?: number;
  /** Set it and each pattern is one request capped at this many records instead of a full page walk (bounded Recruitee runs). */
  indexRecordLimit?: number;
  country?: string; fetch?: Fetch; indexUrl?: string; registryPath?: string; provider?: Ats; sampleTokenLimit?: number; excludeTokens?: string[] }
interface Lead { sourceUrl: string; ats: string; token: string; discoveredFrom: { channel: "dataset"; reference: string } }
interface Collection { id?: unknown; "cdx-api"?: unknown }

export interface CommonCrawlDiscoveryReport extends ReportMeta {
  country?: string;
  provider?: Ats;
  index: string;
  indexRecordsExamined: number;
  sampleTokenLimit?: number;
  sampleShortfall: number;
  urlsSeen: number;
  sourcesFound: number;
  alreadyKnown: number;
  unresolved: number;
  rejected: number;
  truncated: boolean;
  truncatedPatterns: string[];
  /** Patterns the index had no captures for, so a later run can tell an empty region from a missing one. */
  emptyPatterns: string[];
  /** Patterns the index refused, with the status it gave. Reported rather than thrown, so one bad pattern cannot discard the sweep. */
  failedPatterns: Array<{ pattern: string; status: number }>;
  candidatesPath: string;
  reportPath: string;
  registryPath?: string;
  registryAdded: number;
  registryBytes?: number;
  registryLockHeldMs?: number;
  availableLeads: Lead[];
  leads: Lead[];
  rejections: Array<{ value: string; reason: string }>;
}

const providerPatterns: Record<Ats, string[]> = {
  greenhouse: ["job-boards.greenhouse.io/*", "boards.greenhouse.io/*"], lever: ["jobs.lever.co/*"], ashby: ["jobs.ashbyhq.com/*"], workday: ["*.myworkdayjobs.com/*"], recruitee: ["*.recruitee.com/*"],
  ...Object.fromEntries(PROVIDERS.map((spec) => [spec.ats, spec.crawlPatterns])) as Record<"smartrecruiters" | "workable" | "breezy" | "freshteam" | "keka" | "zohorecruit" | "oraclecloud" | "accenture" | "infosys" | "capgemini" | "amazon" | "successfactors" | "eightfold", string[]>,
  jobposting: [], // company sites are found by probing seeds, never by URL pattern
};
const patterns = Object.values(providerPatterns).flat();
export function commonCrawlPatterns(provider: Ats): readonly string[] { return providerPatterns[provider]; }
const recordsPerPattern = 10_000;
const defaultMaxPages = 25;

type PatternRead = { lines: string[]; truncated: boolean; empty?: true; failedStatus?: number };

export async function discoverCommonCrawlSources(candidatesPath: string, reportPath: string, options: Options = {}): Promise<CommonCrawlDiscoveryReport> {
  if (options.provider === "recruitee") await assertArtifactFile(reportPath);
  const country = options.country?.toUpperCase();
  if (country && !/^[A-Z]{2}$/.test(country)) throw new Error("country must be a two-letter code");
  const bounded = options.indexRecordLimit !== undefined;
  const indexRecordLimit = options.indexRecordLimit ?? recordsPerPattern;
  const maxPages = options.maxPages ?? defaultMaxPages;
  if (!Number.isInteger(maxPages) || maxPages < 1) throw new Error("maxPages must be a positive integer");
  if (!Number.isInteger(indexRecordLimit) || indexRecordLimit < 1 || indexRecordLimit > recordsPerPattern) throw new Error(`indexRecordLimit must be an integer from 1 to ${recordsPerPattern}`);
  const sampleTokenLimit = options.sampleTokenLimit;
  if (sampleTokenLimit !== undefined && (!Number.isInteger(sampleTokenLimit) || sampleTokenLimit < 1 || sampleTokenLimit > indexRecordLimit)) throw new Error("sampleTokenLimit must be a positive integer no greater than indexRecordLimit");
  if (options.provider === "recruitee" && (indexRecordLimit > 2_000 || sampleTokenLimit === undefined || sampleTokenLimit > 60 || options.registryPath)) throw new Error("Bounded Recruitee discovery requires at most 2,000 records, at most 60 sampled tokens, and report-only output");
  const fetcher = options.fetch ?? globalThis.fetch;
  const index = options.indexUrl ?? await latestIndex(fetcher);
  const existing = await readExistingKeys(candidatesPath);
  const found = new Map<string, ReturnType<typeof resolveSource>>();
  const seenUrls = new Set<string>();
  const rejections: Array<{ value: string; reason: string }> = [];
  const truncatedPatterns: string[] = [];
  const emptyPatterns: string[] = [];
  const failedPatterns: Array<{ pattern: string; status: number }> = [];
  let indexRecordsExamined = 0;

  for (const pattern of options.provider ? providerPatterns[options.provider] : patterns) {
    const read = await readPattern(fetcher, index, pattern, bounded ? indexRecordLimit : undefined, maxPages, options.retryDelayMs ?? 5_000, options.pageDelayMs ?? 1_500);
    if (read.empty) { emptyPatterns.push(pattern); continue; }
    // A refused pattern, or a page that failed partway, is reported and the sweep goes on. Throwing there discarded
    // every pattern that had already answered; the pages already read are kept.
    if (read.failedStatus !== undefined) failedPatterns.push({ pattern, status: read.failedStatus });
    if (read.truncated) truncatedPatterns.push(pattern);
    const lines = read.lines;
    indexRecordsExamined += lines.length;
    for (const line of lines) {
      let value: unknown;
      try { value = JSON.parse(line); } catch { rejections.push({ value: line, reason: "invalid_index_record" }); continue; }
      if (!isRecord(value) || typeof value.url !== "string") { rejections.push({ value: line, reason: "missing_url" }); continue; }
      seenUrls.add(value.url);
      const source = resolveSource(value.url);
      if (!source) { rejections.push({ value: value.url, reason: "unsupported_source" }); continue; }
      found.set(`${source.ats}:${source.token.toLowerCase()}`, source);
    }
  }

  // Every pattern refused is a broken sweep, not an empty one, and must not be reported as a quiet zero.
  const attempted = options.provider ? providerPatterns[options.provider] : patterns;
  if (failedPatterns.length === attempted.length && attempted.length > 0 && indexRecordsExamined === 0) {
    throw new Error(`Common Crawl index refused every pattern: ${failedPatterns.map((f) => `${f.pattern} HTTP ${f.status}`).join(", ")}`);
  }

  const availableLeads: Lead[] = [];
  const excludedTokens = new Set((options.excludeTokens ?? []).map((token) => token.toLowerCase()));
  let alreadyKnown = 0;
  for (const [key, source] of [...found].sort(([a], [b]) => a.localeCompare(b))) {
    if (!source) continue;
    if (existing.has(key)) { alreadyKnown++; continue; }
    if (excludedTokens.has(source.token.toLowerCase())) continue;
    availableLeads.push({
      sourceUrl: source.canonicalSourceUrl, ats: source.ats, token: source.token,
      discoveredFrom: { channel: "dataset", reference: index },
    });
  }
  const leads = sampleTokenLimit === undefined ? availableLeads : availableLeads.slice(0, sampleTokenLimit);
  const registryLeads: EnrichmentLead[] = leads.map((lead) => ({
      sourceKey: `${lead.ats}:${lead.token.toLowerCase()}`, sourceUrl: lead.sourceUrl, ats: lead.ats as Ats, token: lead.token,
      discoveredFrom: [lead.discoveredFrom], companyMatches: [], identityEvidence: [], attempts: [],
    }));
  const registry = options.registryPath ? await mergeEnrichmentLeads(options.registryPath, registryLeads) : { added: 0, bytes: undefined, lockHeldMs: undefined };
  const report: CommonCrawlDiscoveryReport = stampReport("common-crawl-discovery:1", 1, {
    country, provider: options.provider, index, indexRecordsExamined, sampleTokenLimit, sampleShortfall: sampleTokenLimit === undefined ? 0 : Math.max(0, sampleTokenLimit - leads.length), urlsSeen: seenUrls.size, sourcesFound: found.size, alreadyKnown, unresolved: leads.length, rejected: rejections.length,
    truncated: truncatedPatterns.length > 0, truncatedPatterns, emptyPatterns, failedPatterns,
    candidatesPath, reportPath, registryPath: options.registryPath, registryAdded: registry.added, registryBytes: registry.bytes, registryLockHeldMs: registry.lockHeldMs, availableLeads, leads, rejections,
  });
  await atomicJson(reportPath, report);
  return report;
}

/**
 * One pattern's index records. A capped read is one request (the index stops at the cap, and a capped answer is
 * truncated). Otherwise the index says how many pages the pattern spans and each is read in turn: a single
 * capped request saw only the first 10,000 records, which cut Ashby and Workday off part-way (Aug 2026 sweep).
 */
async function readPattern(fetcher: Fetch, index: string, pattern: string, limit: number | undefined, maxPages: number, retryDelayMs: number, pageDelayMs: number): Promise<PatternRead> {
  const ask = async (params: Record<string, string>) => {
    const query = new URL(index);
    query.searchParams.set("url", pattern);
    query.searchParams.set("output", "json");
    for (const [key, value] of Object.entries(params)) query.searchParams.set(key, value);
    let response = await fetcher(query);
    for (let attempt = 1; !response.ok && response.status >= 500 && attempt <= 3; attempt += 1) { // the index server sheds load with 502s; back off and retry
      await response.body?.cancel().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, attempt * retryDelayMs));
      response = await fetcher(query);
    }
    if (!response.ok) await response.body?.cancel().catch(() => undefined);
    return response;
  };
  const records = { filter: "status:200", collapse: "urlkey", fl: "url" };
  const linesOf = async (response: Response) => (await response.text()).split(/\r?\n/).filter(Boolean);

  if (limit !== undefined) {
    const response = await ask({ ...records, limit: String(limit) });
    // The index answers 404 when a pattern matched nothing at all. That is an empty region, not a broken run.
    if (response.status === 404) return { lines: [], truncated: false, empty: true };
    if (!response.ok) return { lines: [], truncated: false, failedStatus: response.status };
    const lines = (await linesOf(response)).slice(0, limit);
    return { lines, truncated: lines.length >= limit };
  }

  const count = await ask({ showNumPages: "true" });
  if (count.status === 404) return { lines: [], truncated: false, empty: true };
  if (!count.ok) return { lines: [], truncated: false, failedStatus: count.status };
  const value: unknown = await count.json().catch(() => undefined);
  const pages = isRecord(value) ? value.pages : undefined;
  if (typeof pages !== "number" || !Number.isInteger(pages) || pages < 0) return { lines: [], truncated: false, failedStatus: count.status };
  if (pages === 0) return { lines: [], truncated: false, empty: true };
  const lines: string[] = [];
  for (let page = 0; page < Math.min(pages, maxPages); page += 1) {
    if (page > 0) await new Promise((resolve) => setTimeout(resolve, pageDelayMs));
    const response = await ask({ ...records, page: String(page) });
    if (response.status === 404) continue; // collapse and filter can leave a page with nothing
    if (!response.ok) return { lines, truncated: pages > maxPages, failedStatus: response.status };
    lines.push(...await linesOf(response));
  }
  return { lines, truncated: pages > maxPages };
}

async function latestIndex(fetcher: Fetch): Promise<string> {
  const response = await fetcher("https://index.commoncrawl.org/collinfo.json");
  if (!response.ok) throw new Error(`Common Crawl collection list returned HTTP ${response.status}`);
  const value: unknown = await response.json();
  if (!Array.isArray(value)) throw new Error("Common Crawl collection list is invalid");
  const collection = value.find((entry): entry is Collection => isRecord(entry) && typeof entry["cdx-api"] === "string");
  if (!collection || typeof collection["cdx-api"] !== "string") throw new Error("Common Crawl collection list contains no queryable index");
  return collection["cdx-api"];
}

async function readExistingKeys(path: string): Promise<Set<string>> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!Array.isArray(value)) throw new Error("Candidate file must contain an array");
    return new Set(value.flatMap((candidate) => isRecord(candidate) && typeof candidate.sourceUrl === "string" ? [resolveSource(candidate.sourceUrl)] : [])
      .filter((source): source is NonNullable<ReturnType<typeof resolveSource>> => Boolean(source))
      .map((source) => `${source.ats}:${source.token.toLowerCase()}`));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return new Set();
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
