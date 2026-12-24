import { readFileSync } from "node:fs";
import companyData from "../data/companies.json";
import { createCatalog } from "./catalog.ts";
import { ALL_PROVIDERS, type Ats, type Company } from "./types.ts";

type CatalogEntry = (typeof companyData)[keyof typeof companyData];

/**
 * The catalog the crawler, search and the aggregator see. Normally the one shipped in this package; with
 * OPENINGS_CATALOG set, a complete runtime file (shipped boards plus the ones the nightly gate admitted), so a
 * verified board is crawled the next morning instead of waiting for a release. Data checks only, never a network
 * call, never a crash: a file that is unreadable, malformed or smaller than the shipped catalog (stale) is ignored.
 */
export function loadCatalogData(path = process.env.OPENINGS_CATALOG, bundled: Record<string, unknown> = companyData): Record<string, CatalogEntry> {
  if (!path) return bundled as Record<string, CatalogEntry>;
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, "utf8")); } catch (error) {
    console.error(`OPENINGS_CATALOG ${path} unreadable, using the shipped catalog: ${error instanceof Error ? error.message : error}`);
    return bundled as Record<string, CatalogEntry>;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    console.error(`OPENINGS_CATALOG ${path} is not a catalog object, using the shipped catalog`);
    return bundled as Record<string, CatalogEntry>;
  }
  const known = new Set<string>(ALL_PROVIDERS);
  const valid: Record<string, CatalogEntry> = {};
  let dropped = 0;
  for (const [slug, value] of Object.entries(parsed as Record<string, unknown>)) {
    const entry = value as Record<string, unknown> | null;
    if (entry && typeof entry.name === "string" && entry.name && typeof entry.token === "string" && entry.token && typeof entry.ats === "string" && known.has(entry.ats)) valid[slug] = entry as unknown as CatalogEntry;
    else dropped += 1;
  }
  if (dropped) console.error(`OPENINGS_CATALOG ${path}: dropped ${dropped} malformed entr${dropped === 1 ? "y" : "ies"}`);
  if (Object.keys(valid).length < Object.keys(bundled).length) {
    console.error(`OPENINGS_CATALOG ${path} has ${Object.keys(valid).length} boards, fewer than the ${Object.keys(bundled).length} shipped: stale, using the shipped catalog`);
    return bundled as Record<string, CatalogEntry>;
  }
  return valid;
}

/** Catalog entries keyed by slug, as Company records. The aggregator uses it to reload OPENINGS_CATALOG. */
export function toCompanies(data: Record<string, CatalogEntry>): Company[] {
  return Object.entries(data).map(([slug, value]) => ({
  slug,
  name: value.name,
  ats: value.ats as Ats,
  token: value.token,
  cohorts: "cohorts" in value ? value.cohorts as string[] : undefined,
  companyDomain: "companyDomain" in value ? value.companyDomain as string : undefined,
  sourceUrl: "sourceUrl" in value ? value.sourceUrl as string : undefined,
  discoveredFrom: "discoveredFrom" in value ? value.discoveredFrom as Company["discoveredFrom"] : undefined,
  verification: "verification" in value ? value.verification as Company["verification"] : undefined,
  domainEvidence: "domainEvidence" in value ? value.domainEvidence as Company["domainEvidence"] : undefined,
  }));
}

export const companies: Company[] = toCompanies(loadCatalogData());

export const catalog = createCatalog({ companies });
export { createCatalog, searchJobs } from "./catalog.ts";
export { EXPERIENCE_VERSION, experienceLabel, experienceMatches, normalizeJobExperience, statedExperience, titleExperience, type Experience } from "./experience.ts";
export { matchesSearchTerms, QUERY_TYPOS, searchHaystack, searchTerms, searchTokens } from "./text-match.ts";
export { extractSkills, skillNames } from "./skills.ts";
export { indiaPlaces, jobFacets, JOB_ROLES, roleFamily, seniority, SENIORITIES, type JobFacets, type JobRole, type Seniority } from "./job-facets.ts";
export type { Catalog } from "./catalog.ts";
export type { Ats, Company, CrawlReport, Job, JobPartition, JobSnapshot, JobSummary, SearchQuery } from "./types.ts";
export { createCrawlReporter, fetchSeedSnapshot, resolveAggregatorUrl } from "./crawl-reporting.ts";
export type { CrawlReportPayload } from "./crawl-reporting.ts";
export { parseCandidateProfile, ResumeInputError, validateCandidateProfileEvidence } from "./candidate-profile.ts";
export type { CandidateFact, CandidateFactKind, CandidateInference, CandidateProfile, EvidenceSpan, EvidenceValidationResult, NormalizedResume, ResumeFormat, ResumeInput } from "./candidate-profile.ts";
export { matchJobs } from "./job-matching.ts";
export type { CandidateIntent, FilteredJob, JobMatch, JobMatchingResult, RoleFamily, RoleFamilyExpansion, SupportedRequirement, TitleExpansion, TransferableRequirement } from "./job-matching.ts";
export { createJobRecommender, RecommendationError } from "./job-recommendations.ts";
export type { JobRecommenderOptions, RecommendJobsInput, RecommendJobsResult, RecommendationRefreshInput, RecommendationRefreshResult, RefreshPolicy } from "./job-recommendations.ts";
export { createJobFitAnalyzer, JobFitAnalysisError } from "./job-fit-analysis.ts";
export type { AnalyzeJobFitInput, AnalyzeJobFitResult, JobFitAnalyzerOptions, JobFitAssessment, JobFitReason, PartiallySupportedRequirement } from "./job-fit-analysis.ts";
export { createResumeOptimizer, ResumeOptimizationError } from "./resume-optimization.ts";
export type { EmployerSignals, InterviewPreparerOptions, PrepareInterviewInput, PrepareInterviewResult, RelatedRole } from "./interview-preparation.ts";
export { createInterviewPreparer, InterviewPreparationError } from "./interview-preparation.ts";
export type { OptimizeResumeInput, OptimizeResumeResult, ResumeOptimizationOutput, ResumeOptimizerOptions, ResumeSuggestion } from "./resume-optimization.ts";
export { createSelectedJobLookup } from "./selected-job-lookup.ts";
export type { SelectedJobLookupOptions } from "./selected-job-lookup.ts";
export { createJobCoverageReader, projectJobCoverage } from "./job-coverage.ts";
export type { CountryJobCoverage, JobCoverageSummary } from "./job-coverage.ts";
export { createHostedRuntime } from "./runtime.ts";
export type { SnapshotStore } from "./crawler.ts";
export { createToolHandler, SCOPES, scopeForTool, type Scope } from "./tools.ts";
export { describeWatchProfile, matchWatch, toWatchProfile, type WatchableJob, type WatchMatch, type WatchProfile } from "./watch-profile.ts";
export { createMcpHandler, FLOW_INSTRUCTIONS } from "./mcp.ts";
export type { UpdateNotice } from "./update-check.ts";
export { VERSION } from "./version.ts";
export { usageEventFor } from "./usage.ts";
export type { UsageEvent } from "./usage.ts";
