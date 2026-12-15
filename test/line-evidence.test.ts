import { expect, test } from "bun:test";
import { createJobFitAnalyzer } from "../src/job-fit-analysis.ts";
import { lineTerms } from "../src/requirement-vocabulary.ts";
import type { Job } from "../src/types.ts";

const job = (description: string): Job => ({
  id: "greenhouse:acme:1", company: "Acme", title: "Data Engineer", location: "Bengaluru, India", remote: false, workMode: "onsite",
  eligibleCountries: ["IN"], excludedCountries: [], eligibleRegions: [], eligibilityConfidence: "explicit", url: "https://example.test/1", description,
});
const analyze = (description: string, resume: string) => createJobFitAnalyzer({ getJob: async () => job(description) }).analyze({ jobId: "greenhouse:acme:1", resume: { content: resume, format: "text" } });

test("a tool named only in an experience bullet is evidence, the same as a Skills entry", async () => {
  const result = await analyze("Hands-on experience with Kafka and Python is required.", "Experience\nData Engineer, Acme\n- Built streaming pipelines on Kafka with Python, processing 2M events a day\nSkills\nSQL");
  expect(result.supported.map((item) => item.requirement).sort()).toEqual(["Kafka", "Python"]);
  expect(result.unsupported).toEqual([]);
});

test("everyday words that are also tool names are not evidence inside a sentence", () => {
  for (const line of ["Helped the team react to incidents within minutes", "Ran workshops to spark interest in testing", "Measured angular velocity on the test rig",
    "Improved airflow in the plant's cooling line", "Planned the go live with the client", "Rebalanced each node of the delivery network"]) {
    expect([...lineTerms(line)]).toEqual([]);
  }
  expect([...lineTerms("Built the dashboard in React and moved jobs to PySpark")].sort()).toEqual(["react", "spark"]);
  expect([...lineTerms("Wrote services in Go and Node.js")].sort()).toEqual(["go", "golang", "node.js"]); // Go and Golang are one language
  expect([...lineTerms("Wrote JavaScript for the admin pages")]).toEqual(["javascript"]); // not Java
  expect([...lineTerms("Tuned queries on PostgreSQL")].sort()).toEqual(["postgresql", "sql"]);
});

test("a bullet's prose never proves a requirement the way a word match would", async () => {
  const result = await analyze("Strong React and Spark are required.", "Experience\nSupport Lead, Acme\n- Helped the team react to incidents and spark interest in on-call training");
  expect(result.supported).toEqual([]);
  expect(result.unsupported.sort()).toEqual(["React", "Spark"]);
});

test("one proven alternative answers an and/or clause, but a term the job also requires alone stays required", async () => {
  const description = "Requirements\n- Hands-on experience with Docker and/or Kubernetes\n- Experience with orchestration tools such as Airbyte, Airflow or Databricks Workflows\n- Hands-on experience with Databricks";
  const result = await analyze(description, "Skills\nDocker, Airflow");
  expect(result.supported.map((item) => item.requirement).sort()).toEqual(["Airflow", "Docker"]);
  expect(result.unsupported).toEqual(["Databricks"]);
});

test("an and/or clause with neither alternative proven keeps both as gaps", async () => {
  const result = await analyze("Requirements\n- Hands-on experience with Docker and/or Kubernetes", "Skills\nExcel");
  expect(result.unsupported.sort()).toEqual(["Docker", "Kubernetes"]);
});

test("a 'must have' sentence with alternatives is one requirement, met by either", async () => {
  const met = await analyze("Candidates must have Docker or Kubernetes.", "Skills\nDocker");
  expect(met.unsupported).toEqual([]);
  const unmet = await analyze("Candidates must have Docker or Kubernetes.", "Skills\nExcel");
  expect(unmet.unsupported.join(" | ")).not.toContain("/or");
  expect(unmet.unsupported.sort()).toEqual(["Docker", "Kubernetes"]);
});

test("a run-on ad does not pull the next sentence into an or-list", async () => {
  const result = await analyze("Fluency and specialization with modern languages such as Java, C# or Python Experience in building products using microservices architectural patterns is required", "Skills\nPython");
  expect(result.unsupported).toContain("Microservices");
  expect(result.unsupported).not.toContain("Java"); // "Java, C# or Python": Python answers it
});

test("a role posted months ago can still be analysed: age is not a reason to refuse the job asked about", async () => {
  const old = { ...job("Python is required."), updatedAt: new Date(Date.now() - 120 * 86_400_000).toISOString() };
  const result = await createJobFitAnalyzer({ getJob: async () => old }).analyze({ jobId: old.id, resume: { content: "Skills\nPython", format: "text" } });
  expect(result.supported.map((item) => item.requirement)).toEqual(["Python"]);
  expect(result.screeningRisks.join(" ")).not.toContain("posted");
});

test("an explicit age window on an older role still analyses it, and records the age as a risk", async () => {
  const old = { ...job("Python is required."), updatedAt: new Date(Date.now() - 120 * 86_400_000).toISOString() };
  const result = await createJobFitAnalyzer({ getJob: async () => old }).analyze({ jobId: old.id, resume: { content: "Skills\nPython", format: "text" }, intent: { maxAgeDays: 14 } });
  expect(result.supported.map((item) => item.requirement)).toEqual(["Python"]);
  expect(result.screeningRisks).toContain("Job was posted longer ago than the requested window (14 days)");
});

test("a chained 'A and/or B or C' list keeps every member's alternatives", async () => {
  const result = await analyze("Requirements\n- Hands-on experience with Docker and/or Kubernetes or Terraform", "Skills\nDocker");
  expect(result.unsupported).toEqual([]);
});

test("'Go live' at the start of a bullet is not Go or Golang; 'this spring' is not Spring", () => {
  expect([...lineTerms("Go live of the billing migration was on time")]).toEqual([]);
  expect([...lineTerms("Launched the new onboarding flow this spring")]).toEqual([]);
  expect([...lineTerms("Built REST services with Spring and Go")].sort()).toEqual(["go", "golang", "rest apis", "spring"]);
});

test("Flask or Django is related evidence for FastAPI, never proof of it", async () => {
  const result = await analyze("Hands-on experience with FastAPI is required.", "Experience\nBackend Engineer, Acme\n- Built the payments API in Flask");
  expect(result.supported).toEqual([]);
  expect(result.partiallySupported.map((item) => item.requirement)).toEqual(["FastAPI"]);
  expect(result.unsupported).toEqual([]);
  const claims = result.assessment.reasons.map((reason) => reason.claim);
  expect(claims).toContain("FastAPI is not on the resume; related backend programming evidence supports it in part");
  expect(claims.join(" ")).not.toContain("FastAPI is supported");
});

test("a CI system named in a bullet is CI/CD evidence by relation; with none named, CI/CD stays a gap", async () => {
  const related = await analyze("Experience with CI/CD is required.", "Experience\nEngineer, Acme\n- Wrote unit tests and set up CI on GitHub Actions");
  expect(related.partiallySupported.map((item) => item.requirement)).toEqual(["CI/CD"]);
  const none = await analyze("Experience with CI/CD is required.", "Experience\nEngineer, Acme\n- Wrote unit tests for the billing service");
  expect(none.unsupported).toEqual(["CI/CD"]);
});

test("REST APIs need the capitalised name; Flask is never lab glassware", () => {
  expect([...lineTerms("Designed RESTful backend APIs for partners")]).toEqual(["rest apis"]);
  expect([...lineTerms("Moved the rest of our services to the new cluster")]).toEqual([]);
  expect([...lineTerms("Prepared standards in a volumetric flask")]).toEqual([]);
  expect([...lineTerms("Served the model behind Flask and FastAPI")].sort()).toEqual(["fastapi", "flask"]);
});
