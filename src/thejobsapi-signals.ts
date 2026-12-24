import { atomicJson } from "./atomic-file.ts";
import type { ResolverSignal } from "./employer-resolver.ts";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Page = { jobs: { id: number; organization?: string | null }[]; sample?: { size: number } };

/** One US page for employer discovery. Keep names and counts only, never postings. */
export async function collectTheJobsApiSignals(mode: "sample" | "account", outputPath: string, options: { apiKey?: string; title?: string; limit?: number; fetcher?: Fetch } = {}) {
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("--limit must be an integer from 1 to 100");
  const url = new URL(mode === "sample" ? "https://api.thejobsapi.com/v1/demo/jobs" : "https://api.thejobsapi.com/v1/jobs");
  url.searchParams.set("limit", String(limit));
  if (options.title) url.searchParams.set("title", options.title);
  const headers: Record<string, string> = {};
  if (mode === "account") {
    const key = options.apiKey?.trim();
    if (!key) throw new Error("account mode requires THEJOBSAPI_KEY in the environment");
    headers.Authorization = `Bearer ${key}`;
    url.searchParams.set("country", "US");
  }
  const response = await (options.fetcher ?? globalThis.fetch)(url.href, { headers, redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`The Jobs API returned HTTP ${response.status}`);
  const page = await response.json() as Page;
  if (!Array.isArray(page.jobs)) throw new Error("The Jobs API returned no jobs array");
  const byName = new Map<string, ResolverSignal>();
  const seen = new Set<number>();
  for (const job of page.jobs) {
    const companyName = job.organization?.trim().replace(/\s+/g, " ");
    if (!companyName || !job.id || seen.has(job.id)) continue;
    seen.add(job.id);
    const name = companyName.toLowerCase();
    const employer = byName.get(name) ?? { companyName, jobs: 0 };
    employer.jobs += 1;
    byName.set(name, employer);
  }
  const employers = [...byName.values()].sort((a, b) => b.jobs - a.jobs || a.companyName.localeCompare(b.companyName));
  const report = { generatedAt: new Date().toISOString(), country: "us", mode, sampleSize: page.sample?.size, hits: 1, jobsSeen: seen.size, employers };
  await atomicJson(outputPath, report);
  return report;
}
