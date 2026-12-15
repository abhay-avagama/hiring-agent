export type TransferabilityKind = "backend_programming" | "frontend_programming" | "data_engineering" | "cloud_infrastructure" | "delivery_tooling";

interface RequirementDefinition {
  canonical: string;
  display: string;
  aliases?: string[];
  evidence: "exact_skill" | "fact_phrase";
  matching?: { caseSensitive?: boolean; excludedPhrases?: string[]; excludedPatterns?: string[]; patterns?: string[] };
}

interface TransferabilityEdge {
  target: string;
  sources: string[];
  via: TransferabilityKind;
  rationale: string;
}

const requirementDefinitions: RequirementDefinition[] = [
  ...exactSkills([["java", "Java"]]),
  exactSkill("go", "Go", undefined, { caseSensitive: true, excludedPhrases: ["go-to-market", "go-live", "go live", "on-the-go"] }),
  ...exactSkills([
    ["golang", "Golang"], ["python", "Python"], ["ruby", "Ruby"], ["node.js", "Node.js"],
    ["postgresql", "PostgreSQL"], ["sql", "SQL"], ["javascript", "JavaScript"], ["typescript", "TypeScript"],
    ["vue", "Vue"], ["angular", "Angular"], ["spark", "Spark"], ["hadoop", "Hadoop"], ["dbt", "dbt"], ["airflow", "Airflow"],
    ["snowflake", "Snowflake"], ["aws", "AWS"], ["azure", "Azure"], ["gcp", "GCP"], ["kubernetes", "Kubernetes"],
    ["docker", "Docker"], ["terraform", "Terraform"], ["kafka", "Kafka"], ["databricks", "Databricks"], ["redis", "Redis"],
    ["mongodb", "MongoDB"], ["linux", "Linux"], ["nosql", "NoSQL"], ["c++", "C++"], ["machine learning", "Machine learning"],
    ["jenkins", "Jenkins"], ["spring boot", "Spring Boot"],
    ["fastapi", "FastAPI"], ["django", "Django"], ["gitlab", "GitLab"], ["github actions", "GitHub Actions"], ["sonarqube", "SonarQube"],
    ["circleci", "CircleCI"],
  ]),
  // Case-sensitive, and never lab glassware: pharma and lab postings say "volumetric flask".
  exactSkill("flask", "Flask", undefined, { caseSensitive: true, excludedPhrases: ["volumetric flask", "conical flask", "erlenmeyer flask"] }),
  // REST only in capitals ("the rest of our services" is not an API), up to two words before APIs or services
  // ("RESTful backend APIs"). Never a bare "rest".
  exactSkill("rest apis", "REST APIs", ["rest api", "restful api", "restful apis", "restful services", "rest services", "restful web services"], {
    patterns: [String.raw`\b(?:REST|RESTful|Restful)(?:\s+[A-Za-z]+){0,2}?\s+(?:APIs?|[Ss]ervices)\b`],
  }),
  exactSkill("react", "React", ["react.js", "reactjs"]),
  exactSkill("spring", "Spring", undefined, {
    excludedPatterns: [String.raw`\bspring(?:\s*[/,&-]\s*(?:fall|summer|winter))*\s+(?:semester\s+)?(?:19|20)\d{2}\b`],
  }),
  exactSkill("ci/cd", "CI/CD", ["continuous integration and continuous delivery", "continuous integration/continuous delivery"]),
  exactSkill("llm", "LLM", ["large language model", "large language models"]),
  phrase("financial products", "Financial products"),
  phrase("data warehouses", "Data warehouses", ["data warehouse"]),
  phrase("etl pipelines", "ETL pipelines", ["etl pipeline"]),
  phrase("high-volume messaging", "High-volume messaging"),
  phrase("streaming platforms", "Streaming platforms", ["streaming platform"]),
  phrase("transaction processing", "Transaction processing", ["transaction-processing"]),
  phrase("microservices", "Microservices"),
];

// Every edge needs a durable rationale and public-behavior tests. Partial credit only: the requirement is still not
// claimed, and the fit says which skill it rests on.
const transferabilityEdges: TransferabilityEdge[] = [
  { target: "fastapi", sources: ["flask", "django"], via: "backend_programming", rationale: "Python web frameworks with the same request/routing/ORM model; a Flask or Django engineer ramps on FastAPI in days." },
  { target: "ci/cd", sources: ["github actions", "gitlab", "jenkins", "circleci"], via: "delivery_tooling", rationale: "Each is a CI/CD system: building pipelines in one is CI/CD experience under a product name." },
];

const definitionsByCanonical = new Map(requirementDefinitions.map((definition) => [definition.canonical, definition]));

export function detectRequirementTerms(value: string): string[] {
  const occurrences = requirementDefinitions.flatMap((definition) => matchingTerms(definition).flatMap((term) => findOccurrences(value, term, definition)));
  const accepted: typeof occurrences = [];
  for (const occurrence of occurrences.sort((left, right) => right.length - left.length || left.start - right.start)) {
    if (!accepted.some((candidate) => occurrence.start < candidate.end && occurrence.end > candidate.start)) accepted.push(occurrence);
  }
  const matched = new Set(accepted.map((occurrence) => occurrence.definition.canonical));
  return requirementDefinitions.filter((definition) => matched.has(definition.canonical)).map((definition) => definition.display);
}

/**
 * A resume skill that is the same thing as the requirement under another name, or plainly contains it. Evidence only:
 * these never widen what is detected in a job description ("go" there needs its case-sensitive guard).
 */
const EVIDENCE_ALIASES: Record<string, string[]> = {
  go: ["golang"], golang: ["go"], postgresql: ["postgres"], spark: ["pyspark", "spark sql"], kubernetes: ["k8s"], "node.js": ["nodejs", "node"],
  sql: ["postgresql", "postgres", "mysql", "plsql", "pl/sql", "t-sql", "sql server", "oracle sql"],
  "ci/cd": ["cicd", "ci / cd"],
};

export function matchesExactSkillEvidence(requirement: string, skill: string): boolean {
  const definition = definitionsByCanonical.get(requirement.toLocaleLowerCase());
  if (definition?.evidence !== "exact_skill") return false;
  const names = [definition.canonical, definition.display, ...(definition.aliases ?? []), ...(EVIDENCE_ALIASES[definition.canonical] ?? [])].map((value) => value.toLocaleLowerCase());
  const normalized = skillCore(skill);
  if (names.includes(normalized)) return true;
  // "Apache Airflow", "AWS (S3, IAM)", "basic Terraform", "AWS Glue": the term as a whole word inside the skill.
  // Not for Go, whose short name sits inside ordinary phrases ("go-to-market").
  return definition.canonical !== "go" && names.some((name) => new RegExp(`(?:^|[\\s/])${escapeRegex(name)}(?:$|[\\s/])`).test(normalized));
}

// Words that are also everyday English ("react to incidents", "spark interest", "angular velocity", plant
// airflow, "this spring"). In a CV sentence only the capitalised name counts; a job's requirement clause keeps the usual rule.
const PROSE_NAMES: Record<string, RegExp> = { react: /(?<![A-Za-z0-9])React(?:\.js|JS)?(?![A-Za-z0-9])/, spark: /(?<![A-Za-z0-9])(?:Spark|PySpark|pyspark)(?![A-Za-z0-9])/, angular: /(?<![A-Za-z0-9])Angular(?:JS)?(?![A-Za-z0-9])/, airflow: /(?<![A-Za-z0-9])Airflow(?![A-Za-z0-9])/, spring: /(?<![A-Za-z0-9])Spring(?![A-Za-z0-9])/ };
// "each node", "a node in the graph": the bare word is never evidence for Node.js inside a sentence.
const PROSE_SKIPPED_ALIASES = new Set(["node"]);
const lineCache = new Map<string, Set<string>>();

/**
 * The requirement terms a CV sentence itself evidences, lowercased display names. The same detector, guards and
 * longest-match rule as the job side, plus the evidence aliases (PostgreSQL for SQL, PySpark for Spark). One reader
 * for fit, recommendations and CV tailoring, so the tools cannot disagree about a line.
 */
export function lineTerms(line: string): Set<string> {
  const hit = lineCache.get(line);
  if (hit) return hit;
  const found = new Set(detectRequirementTerms(line).map((display) => display.toLocaleLowerCase())
    .filter((term) => !PROSE_NAMES[term] || PROSE_NAMES[term].test(line)));
  for (const [canonical, aliases] of Object.entries(EVIDENCE_ALIASES)) {
    if (found.has(canonical) || !definitionsByCanonical.has(canonical)) continue;
    const display = definitionsByCanonical.get(canonical)!.display.toLocaleLowerCase();
    // "go" goes through the detector above (its go-live/go-to-market masks), never a raw pattern.
    if (aliases.some((alias) => !PROSE_SKIPPED_ALIASES.has(alias) && (alias === "go" ? found.has("go") : new RegExp(`(?<![a-z0-9+#])${escapeRegex(alias)}(?![a-z0-9+#])`, "i").test(line)))) found.add(display);
  }
  // ponytail: unbounded-looking cache, cleared at 20k lines; one recommend call reads one profile's lines.
  if (lineCache.size > 20_000) lineCache.clear();
  lineCache.set(line, found);
  return found;
}

/** Whether a name is one of the shared vocabulary's requirement terms. */
export function isRequirementTerm(name: string): boolean { return definitionsByCanonical.has(name.toLocaleLowerCase()); }

export function requiresExactSkillEvidence(requirement: string): boolean {
  return definitionsByCanonical.get(requirement.toLocaleLowerCase())?.evidence === "exact_skill";
}

/** Related evidence for a requirement through an edge: a skill entry or a CV line naming a source, read by the shared matcher. */
export function findTransferability(requirement: string, facts: Array<{ id: string; value: string; kind?: string }>): { via: TransferabilityKind; factIds: string[] } | undefined {
  const edge = transferabilityEdges.find((candidate) => candidate.target === requirement.toLocaleLowerCase());
  if (!edge) return undefined;
  const evidences = (fact: { value: string; kind?: string }, source: string) => ((fact.kind === undefined || fact.kind === "skill") && matchesExactSkillEvidence(source, fact.value)) || lineTerms(fact.value).has(source);
  const matched = facts.filter((fact) => edge.sources.some((source) => evidences(fact, source)));
  return matched.length ? { via: edge.via, factIds: matched.map((fact) => fact.id) } : undefined;
}

function exactSkills(values: Array<[canonical: string, display: string]>): RequirementDefinition[] {
  return values.map(([canonical, display]) => ({ canonical, display, evidence: "exact_skill" }));
}

function exactSkill(canonical: string, display: string, aliases?: string[], matching?: RequirementDefinition["matching"]): RequirementDefinition {
  return { canonical, display, aliases, evidence: "exact_skill", matching };
}

function phrase(canonical: string, display: string, aliases?: string[]): RequirementDefinition {
  return { canonical, display, aliases, evidence: "fact_phrase" };
}

/** Stands in for a definition's own patterns in the term list, so they go through the same masks and longest match. */
const PATTERN_TERM = "\u0000pattern";
function matchingTerms(definition: RequirementDefinition): string[] {
  if (definition.matching?.patterns) return [...matchingTermsPlain(definition), PATTERN_TERM];
  return matchingTermsPlain(definition);
}
function matchingTermsPlain(definition: RequirementDefinition): string[] {
  const base = definition.matching?.caseSensitive ? [definition.display, ...(definition.aliases ?? [])] : [definition.canonical, ...(definition.aliases ?? [])];
  return [...new Set(base.flatMap((term) => [term, term.replace(/-/gu, " "), term.replace(/ /gu, "-")]))];
}

function findOccurrences(value: string, term: string, definition: RequirementDefinition): Array<{ definition: RequirementDefinition; start: number; end: number; length: number }> {
  let searchable = value;
  for (const excluded of definition.matching?.excludedPhrases ?? []) searchable = maskMatches(searchable, new RegExp(escapeRegex(excluded), "giu"));
  for (const pattern of definition.matching?.excludedPatterns ?? []) searchable = maskMatches(searchable, new RegExp(pattern, "giu"));
  if (term === PATTERN_TERM) {
    return (definition.matching?.patterns ?? []).flatMap((pattern) => [...searchable.matchAll(new RegExp(pattern, "gu"))].map((match) => ({ definition, start: match.index, end: match.index + match[0].length, length: match[0].length })));
  }
  const escaped = escapeRegex(term);
  const flags = definition.matching?.caseSensitive ? "gu" : "giu";
  const matches = searchable.matchAll(new RegExp(`(^|[^a-z0-9+#])(${escaped})(?=$|[^a-z0-9+#])`, flags));
  return [...matches].map((match) => {
    const start = match.index + match[1]!.length;
    const end = start + match[2]!.length;
    return { definition, start, end, length: end - start };
  });
}

function escapeRegex(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"); }
function maskMatches(value: string, pattern: RegExp): string { return value.replace(pattern, (match) => " ".repeat(match.length)); }

/** A resume skill without its bracketed detail, stray brackets left by comma splitting, or a level word in front. */
function skillCore(skill: string): string {
  return skill.toLocaleLowerCase().replace(/\([^)]*\)?|\)/g, " ").replace(/^\s*(?:basic|advanced|intermediate|strong|working knowledge of|familiar with|apache)\s+/, "").replace(/\s+/g, " ").trim();
}
