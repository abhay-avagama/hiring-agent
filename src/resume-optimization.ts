import type { ResumeInput } from "./candidate-profile.ts";
import type { AnalyzeJobFitResult } from "./job-fit-analysis.ts";
import { assertKnownKeys, isRecord } from "./intent-validation.ts";
import type { CandidateFact } from "./candidate-profile.ts";
import { detectRequirementTerms, isRequirementTerm, lineTerms, matchesExactSkillEvidence } from "./requirement-vocabulary.ts";
import type { Job } from "./types.ts";

export type ResumeOptimizationOutput = "suggestions" | "unified_diff" | "revised_markdown";
export interface OptimizeResumeInput { jobId: string; resume: ResumeInput; output: ResumeOptimizationOutput }
/** One CV line worth rewording for this job. The host model writes the new wording; we only say what it may use. */
export interface ResumeSuggestion {
  factId: string;
  /** The CV line as the parser read it (bullet marker removed). */
  before: string;
  /** Job terms this line itself evidences, as the job names them. The only job wording the rewrite may borrow. */
  mirror: string[];
  /** Job terms this line is close to but does not prove: emphasise the line, never claim these. */
  related: string[];
  /** Numbers and names in the line that the rewrite must keep. */
  keep: string[];
  jobQuote: string;
}
export interface ResumeTerm { term: string; status: "supported" | "adjacent" | "missing"; cvEvidence?: string; jobQuote: string }
export interface OptimizeResumeResult {
  job: Pick<Job, "id" | "title" | "company" | "url">;
  output: ResumeOptimizationOutput;
  suggestions: ResumeSuggestion[];
  terms: ResumeTerm[];
  /** Adjacent and missing terms: what the CV cannot honestly claim, so the rewrite must never add them. */
  gaps: string[];
  instructions: string;
  originalOverwritten: false;
}
export interface ResumeOptimizerOptions { analyzeJobFit(input: unknown): Promise<AnalyzeJobFitResult> }

export class ResumeOptimizationError extends Error {
  constructor(readonly code: "invalid_resume_optimization_input", message: string, readonly field?: string) { super(message); }
}

interface Term { display: string; job: RegExp; evidence: RegExp[] }
const word = (value: string, flags = "i") => new RegExp(`(?<![A-Za-z0-9+#])${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9+#])`, flags);
// Terms the shared vocabulary lacks. Optimizer-only for now, so fit and recommendation scores do not move.
// ponytail: hand list, tech-heavy; promote into requirement-vocabulary.ts with a recommend_jobs score diff.
const EXTRA_TERMS: Term[] = [
  { display: "FastAPI", job: word("fastapi"), evidence: [word("fastapi")] },
  // Case-sensitive and not "volumetric flask": lab and pharma postings use the word for glassware.
  { display: "Flask", job: /(?<!Volumetric |volumetric |conical |Conical )\bFlask\b/, evidence: [/\bFlask\b/] },
  { display: "Django", job: word("django"), evidence: [word("django")] },
  { display: "GitLab", job: word("gitlab"), evidence: [word("gitlab")] },
  { display: "GitHub Actions", job: word("github actions"), evidence: [word("github actions")] },
  { display: "SonarQube", job: word("sonarqube"), evidence: [word("sonarqube")] },
  { display: "REST APIs", job: /\bREST(?:ful)?\b(?:\s+[A-Za-z]+){0,2}?\s+(?:APIs?|services)\b/i, evidence: [/\bREST(?:ful)?\b(?:\s+[A-Za-z]+){0,2}?\s+(?:APIs?|services)\b/i] },
];
/** A close neighbour the CV may have instead: worth emphasising, never worth claiming. */
const ADJACENT: Record<string, string[]> = {
  FastAPI: ["Flask", "Django"], "CI/CD": ["GitHub Actions", "GitLab CI", "Jenkins", "CircleCI"],
  Kubernetes: ["Docker"], AWS: ["Azure", "GCP"], Azure: ["AWS", "GCP"], GCP: ["AWS", "Azure"],
};
const LINE_KINDS = new Set(["experience_statement", "outcome", "project", "project_statement"]);

export function createResumeOptimizer(options: ResumeOptimizerOptions) {
  return {
    async optimize(value: unknown): Promise<OptimizeResumeResult> {
      const input = validateInput(value);
      const analysis = await options.analyzeJobFit({ jobId: input.jobId, resume: input.resume });
      const { job, profile } = analysis;
      const jobText = `${job.title}\n${job.description ?? ""}`;
      const terms = jobTerms(jobText);
      const lines = profile.facts.filter((fact) => LINE_KINDS.has(fact.kind));
      // A skill entry counts only when it is short: a long "skill" is prose, and may be text planted to look like one.
      const skills = profile.facts.filter((fact) => fact.kind === "skill" && fact.value.split(/\s+/).length <= 4);
      const evidenced = (term: Term, fact: CandidateFact) => evidences(term, fact);
      const status: ResumeTerm[] = terms.map((term) => {
        const jobQuote = quote(jobText, term.job);
        const proof = [...lines, ...skills].find((fact) => evidenced(term, fact));
        if (proof) return { term: term.display, status: "supported", cvEvidence: proof.value, jobQuote };
        const near = (ADJACENT[term.display] ?? []).map((name) => evidenceTerm(name)).flatMap((neighbour) => [...lines, ...skills].filter((fact) => evidenced(neighbour, fact)).slice(0, 1));
        return near.length ? { term: term.display, status: "adjacent", cvEvidence: near[0]!.value, jobQuote } : { term: term.display, status: "missing", jobQuote };
      });
      const byName = new Map(terms.map((term) => [term.display, term]));
      const suggestions: ResumeSuggestion[] = [];
      for (const line of lines) {
        const mirror = status.filter((item) => item.status === "supported" && evidenced(byName.get(item.term)!, line)).map((item) => item.term);
        const related = status.filter((item) => item.status === "adjacent" && (ADJACENT[item.term] ?? []).some((name) => evidenced(evidenceTerm(name), line))).map((item) => item.term);
        if (!mirror.length && !related.length) continue;
        const first = byName.get(mirror[0] ?? related[0]!)!;
        suggestions.push({ factId: line.id, before: line.value, mirror, related, keep: keepers(line.value), jobQuote: quote(jobText, first.job) });
      }
      return {
        job: { id: job.id, title: job.title, company: job.company, url: job.url },
        output: input.output,
        suggestions,
        terms: status,
        gaps: status.filter((item) => item.status !== "supported").map((item) => item.term),
        instructions: instructionsFor(input.output),
        originalOverwritten: false,
      };
    },
  };
}

function jobTerms(jobText: string): Term[] {
  const extra = EXTRA_TERMS.filter((term) => term.job.test(jobText));
  const shared = detectRequirementTerms(jobText)
    .filter((display) => display !== "RESTful services" || !extra.some((term) => term.display === "REST APIs"))
    .filter((display) => !extra.some((term) => term.display.toLowerCase() === display.toLowerCase()))
    .map((display) => evidenceTerm(display));
  return [...shared, ...extra];
}

function evidenceTerm(display: string): Term {
  const extra = EXTRA_TERMS.find((term) => term.display === display);
  if (extra) return extra;
  // "Go" is an ordinary English word; only the capitalised name counts.
  const flags = display === "Go" ? "" : "i";
  return { display, job: word(display, flags), evidence: [word(display, flags)] };
}

/**
 * Whether a resume fact proves a term. Vocabulary terms go through the shared reader that fit and recommendations
 * use (prose guards, aliases), so the tools agree about a line; the optimizer-only terms keep their own patterns
 * until they join the vocabulary.
 */
function evidences(term: Term, fact: CandidateFact): boolean {
  if (!EXTRA_TERMS.includes(term) && isRequirementTerm(term.display)) {
    const name = term.display.toLocaleLowerCase();
    return fact.kind === "skill" ? matchesExactSkillEvidence(term.display, fact.value) || lineTerms(fact.value).has(name) : lineTerms(fact.value).has(name);
  }
  return term.evidence.some((pattern) => pattern.test(fact.value));
}

/** The job sentence that names the term, short enough to quote. */
function quote(text: string, pattern: RegExp): string {
  const sentence = text.split(/(?<=[.!?])\s+|\n+/).find((part) => pattern.test(part)) ?? "";
  return sentence.length > 200 ? `${sentence.slice(0, 197).trimEnd()}...` : sentence.trim();
}

/** Figures and proper names a rewrite must not lose: "30%", "2,000", "Acme", "AWS Lambda". */
function keepers(line: string): string[] {
  const numbers = line.match(/[₹$€£]?\d[\d,.]*\s?(?:%|x\b|\+|k\b|K\b|M\b|cr\b|lakh\b|crore\b)?/g) ?? [];
  const names = line.split(/\s+/).slice(1).map((token) => token.replace(/^[("']+|[),.;:'"]+$/g, "")).filter((token) => /[A-Z]/.test(token) && token.length > 1);
  return [...new Set([...numbers.map((value) => value.trim()), ...names])];
}

function instructionsFor(output: ResumeOptimizationOutput): string {
  const base = "Rewrite each suggestion's `before` line for this job. Lead with the job's own wording from `mirror` where the line already proves it, keep every item in `keep` exactly, and keep the line true: never add a term from `gaps`, a tool, a number or a responsibility the line does not state. For `related` terms, sharpen the line's own evidence (for example the framework it names) without claiming the related term. Then suggest reordering the skills list to lead with the `supported` terms, in the job's order. Close with the `adjacent` and `missing` terms as talking points for the cover note or interview, each with the CV evidence it can lean on, never as CV lines.";
  if (output === "unified_diff") return `${base} Show the result as a unified diff of the candidate's resume: each changed line as - before / + after.`;
  if (output === "revised_markdown") return `${base} Show the whole revised resume in Markdown with these lines changed and everything else exactly as the candidate sent it.`;
  return `${base} Show each change as Before -> After with one short reason.`;
}

function validateInput(value: unknown): OptimizeResumeInput {
  if (!isRecord(value)) throw invalid("input", "Resume optimization input must be an object");
  assertKnownKeys(value, ["jobId", "resume", "output"], "input", invalid);
  if (typeof value.jobId !== "string" || !value.jobId.trim()) throw invalid("jobId", "jobId must be a non-empty string");
  if (!isRecord(value.resume)) throw invalid("resume", "Resume input must be an object");
  assertKnownKeys(value.resume, ["content", "format"], "resume", invalid);
  if (!(["suggestions", "unified_diff", "revised_markdown"] as unknown[]).includes(value.output)) throw invalid("output", "output must be suggestions, unified_diff, or revised_markdown");
  return { jobId: value.jobId, resume: value.resume as unknown as ResumeInput, output: value.output as ResumeOptimizationOutput };
}

function invalid(field: string, message: string): ResumeOptimizationError {
  return new ResumeOptimizationError("invalid_resume_optimization_input", message, field);
}
