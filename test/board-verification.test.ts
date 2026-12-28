import { expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exclusionReason, humanize, looksLikeTestBoard, verifyBoards } from "../src/board-verification.ts";
import type { Ats } from "../src/types.ts";

const lead = (ats: Ats, token: string, url: string, extra: Record<string, unknown> = {}) => ({
  sourceKey: `${ats}:${token.toLowerCase()}`, sourceUrl: url, ats, token, discoveredFrom: [{ channel: "dataset", reference: "common-crawl" }], companyMatches: [], identityEvidence: [], attempts: [], ...extra,
});

test("board-verified tier admits live boards on provider identity, skips known and failed ones, and records attempts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boards-"));
  const registry = join(dir, "leads.json"); const catalog = join(dir, "companies.json");
  await writeFile(registry, JSON.stringify({ version: 1, updatedAt: "2026-09-01T00:00:00.000Z", leads: [
    lead("greenhouse", "acme", "https://job-boards.greenhouse.io/acme"),
    lead("ashby", "beta-labs", "https://jobs.ashbyhq.com/beta-labs"),
    lead("lever", "empty", "https://jobs.lever.co/empty"),
    lead("recruitee", "gone", "https://gone.recruitee.com"),
    lead("greenhouse", "known", "https://job-boards.greenhouse.io/known"),
    lead("workday", "globex.wd1.myworkdayjobs.com/globex/External", "https://globex.wd1.myworkdayjobs.com/en-US/External"),
    lead("ashby", "cooling", "https://jobs.ashbyhq.com/cooling", { attempts: [{ attemptedAt: "2026-09-05T00:00:00.000Z", outcome: "permanent_failure", category: "empty_board" }] }),
  ] }));
  await writeFile(catalog, JSON.stringify({ known: { name: "Known", ats: "greenhouse", token: "known", companyDomain: "known.test", sourceUrl: "https://job-boards.greenhouse.io/known", discoveredFrom: { channel: "dataset", reference: "x" }, verification: { observedCompanyName: "Known", identityEvidence: "provider_company_name", contentType: "application/json", payloadVersion: "greenhouse-job-board:v1", jobCount: 1, checkedAt: "2026-09-01T00:00:00.000Z", canonicalSourceUrl: "https://job-boards.greenhouse.io/known" } } }));
  const calls: string[] = [];
  const report = await verifyBoards(registry, catalog, {
    now: () => new Date("2026-09-07T00:00:00.000Z"),
    fetch: async (input) => {
      const url = String(input); calls.push(url);
      if (url.includes("boards/acme")) return Response.json({ jobs: [{ id: 1, title: "Engineer", company_name: "Acme Inc" }, { id: 2, title: "Designer", company_name: "Acme Inc" }] });
      if (url.includes("beta-labs")) return Response.json({ apiVersion: "1", jobs: [{ id: "a", title: "Engineer" }] });
      if (url.includes("postings/empty")) return Response.json([]);
      if (url.includes("gone.recruitee")) return new Response("nope", { status: 404 });
      if (url.includes("myworkdayjobs")) return Response.json({ total: 250, jobPostings: [{ title: "Engineer", externalPath: "/job/x" }] });
      return new Response("unexpected", { status: 500 });
    },
  });
  expect(report.verified).toBe(3);
  expect(report.added).toEqual(["acme", "beta-labs", "globex"]);
  expect(report.skipped).toEqual({ inCatalog: 1, coolingDown: 1, unsupported: 0, deferred: 0, excluded: 0 });
  expect(report.rejected.map((entry) => [entry.sourceKey, entry.reason])).toEqual([["lever:empty", "empty_board"], ["recruitee:gone", "invalid_payload"]]);
  expect(calls.some((url) => url.includes("known") || url.includes("cooling"))).toBe(false);

  const written = JSON.parse(await readFile(catalog, "utf8")) as Record<string, { name: string; companyDomain?: string; verification: { identityEvidence: string } }>;
  expect(Object.keys(written)).toEqual(["acme", "beta-labs", "globex", "known"]);
  expect(written.globex?.name).toBe("Globex");
  expect(written.globex?.verification.identityEvidence).toBe("provider_board");
  expect(written.acme?.name).toBe("Acme Inc");
  expect(written["beta-labs"]?.name).toBe("Beta Labs");
  expect(written.acme?.companyDomain).toBeUndefined();
  expect(written.acme?.verification.identityEvidence).toBe("provider_board");
  expect(written.known?.companyDomain).toBe("known.test");

  const leads = (JSON.parse(await readFile(registry, "utf8")) as { leads: Array<{ sourceKey: string; promotedAt?: string; attempts: Array<{ outcome: string }> }> }).leads;
  expect(leads.find((entry) => entry.sourceKey === "greenhouse:acme")?.promotedAt).toBe("2026-09-07T00:00:00.000Z");
  expect(leads.find((entry) => entry.sourceKey === "lever:empty")?.attempts.map((attempt) => attempt.outcome)).toEqual(["permanent_failure"]);

  const again = await verifyBoards(registry, catalog, { now: () => new Date("2026-09-07T01:00:00.000Z"), fetch: async () => new Response(null, { status: 500 }) });
  expect(again.selected).toBe(0);
  expect(again.skipped.inCatalog).toBe(4);
  expect(again.skipped.coolingDown).toBe(3);
});

test("humanize turns a board token into a display name", () => {
  expect(humanize("beta-labs")).toBe("Beta Labs");
  expect(humanize("acme")).toBe("Acme");
});

test("Keka routing UUIDs do not make genuine tenant names look like test boards", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boards-keka-"));
  const registry = join(dir, "leads.json"); const catalog = join(dir, "companies.json");
  const uuid = "12345678-1234-4234-8234-123456789abc";
  await writeFile(registry, JSON.stringify({ version: 1, updatedAt: "2026-09-16T00:00:00Z", leads: [
    lead("keka", `acme/${uuid}`, `https://acme.keka.com/careers/api/embedjobs/default/active/${uuid}`),
    lead("keka", `test123456789/${uuid}`, `https://test123456789.keka.com/careers/api/embedjobs/default/active/${uuid}`),
  ] }));
  const calls: string[] = [];
  const report = await verifyBoards(registry, catalog, { fetch: async (input) => {
    calls.push(String(input));
    return Response.json(String(input).includes("careerportalinfo") ? { name: "Acme" } : [{ id: "one", title: "Engineer" }]);
  } });
  expect(report.selected).toBe(1);
  expect(report.verified).toBe(1);
  expect(report.skipped.unsupported).toBe(1);
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every((url) => url.includes("acme.keka.com"))).toBe(true);
});

test("random-looking board tokens are treated as test boards, short brand tokens are not", () => {
  for (const token of ["12jlkfsk", "1456754456yhgbhfg", "5364856uhdfnvbkldfnbhrpkdfgbdvtyhro"]) expect(looksLikeTestBoard(token)).toBe(true);
  for (const token of ["2k", "8vc", "bvnk", "540", "103644278", "beta-labs", "1password", "84-51"]) expect(looksLikeTestBoard(token)).toBe(false);
});

test("an excluded source is never admitted, however it is rediscovered", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boards-excluded-"));
  const registry = join(dir, "leads.json"); const catalog = join(dir, "companies.json");
  // A staffing firm and a company already crawled on another ATS. Both were removed by hand once; without this
  // guard the next verification run puts them straight back, which is how two employers excluded on terms
  // grounds quietly returned before.
  await writeFile(registry, JSON.stringify({ version: 1, updatedAt: "2026-10-07T00:00:00.000Z", leads: [
    lead("workable", "pearltalent", "https://apply.workable.com/pearltalent/"),
    lead("workable", "entaingroup", "https://apply.workable.com/entaingroup/"),
    lead("workable", "live-one", "https://apply.workable.com/live-one/"),
  ] }));
  await writeFile(catalog, JSON.stringify({}));
  const report = await verifyBoards(registry, catalog, {
    now: () => new Date("2026-10-07T00:00:00.000Z"),
    fetch: async (input) => {
      // Every board answers with real roles, so only the exclusion can keep one out.
      return Response.json({ name: "Live One", jobs: [{ id: "1", title: "Engineer" }] });
    },
  });
  expect(report.skipped.excluded).toBe(2);
  expect(report.added).toEqual(["live-one"]);
  const written = JSON.parse(await readFile(catalog, "utf8"));
  expect(Object.keys(written)).toEqual(["live-one"]);
});

test("every excluded entry states why it is excluded", async () => {
  const data = JSON.parse(await readFile(new URL("../data/excluded.json", import.meta.url), "utf8"));
  expect(data.entries.length).toBeGreaterThan(0);
  for (const entry of data.entries) {
    expect(typeof entry.ats).toBe("string");
    expect(entry.token.length).toBeGreaterThan(0);
    expect(["terms", "staffing", "duplicate", "internal"]).toContain(entry.reason);
  }
  expect(exclusionReason("oraclecloud", "ejwl.fa.us2.oraclecloud.com/CX")).toBe("terms");
  expect(exclusionReason("workable", "a-company-we-happily-crawl")).toBeUndefined();
});

test("the shipped catalog holds no excluded board, and sources verify refuses one", async () => {
  // 0.1.66 shipped EXL and Marriott, both excluded on terms: they came in through sources verify and a hand entry.
  const catalog = JSON.parse(await readFile(new URL("../data/companies.json", import.meta.url), "utf8")) as Record<string, { ats: Ats; token: string }>;
  const inCatalog = Object.entries(catalog).filter(([, source]) => exclusionReason(source.ats, source.token)).map(([slug]) => slug);
  expect(inCatalog).toEqual([]);
  const { verifyCandidates } = await import("../src/source-verification.ts");
  const result = await verifyCandidates([{ companyName: "EXL", companyDomain: "exlservice.com", sourceUrl: "https://fa-ewjt-saasfaprod1.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_2/requisitions", discoveredFrom: { channel: "career_page", reference: "https://www.exlservice.com/careers" } }], { fetch: async () => { throw new Error("must not be fetched"); } } as never);
  expect(result.rejected.map((entry) => entry.reason)).toEqual(["excluded"]);
});

test("--require-country keeps a board only when one of its jobs is eligible there, and cools the rest down", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boards-country-"));
  const registry = join(dir, "leads.json"); const catalog = join(dir, "companies.json");
  await writeFile(registry, JSON.stringify({ version: 1, updatedAt: "2026-12-01T00:00:00.000Z", leads: [
    lead("greenhouse", "punehq", "https://job-boards.greenhouse.io/punehq"),
    lead("greenhouse", "nyshop", "https://job-boards.greenhouse.io/nyshop"),
    lead("greenhouse", "berlinonly", "https://job-boards.greenhouse.io/berlinonly"),
  ] }));
  await writeFile(catalog, "{}");
  const job = (id: number, location: string) => ({ id, title: "Engineer", company_name: "Co", location: { name: location }, absolute_url: `https://job-boards.greenhouse.io/x/jobs/${id}`, updated_at: "2026-12-01T00:00:00Z", content: "Build things." });
  const fetch = async (input: string | URL) => {
    const url = String(input);
    if (url.includes("punehq")) return Response.json({ jobs: [job(1, "Pune, Maharashtra, India")] });
    if (url.includes("nyshop")) return Response.json({ jobs: [job(2, "New York, NY, United States")] });
    if (url.includes("berlinonly")) return Response.json({ jobs: [job(3, "Berlin, Germany")] });
    return new Response("unexpected", { status: 500 });
  };
  const report = await verifyBoards(registry, catalog, { now: () => new Date("2026-12-18T00:00:00.000Z"), fetch, requireCountries: ["IN", "US"] });
  expect(report.added).toEqual(["nyshop", "punehq"]);
  expect(report.rejected.map((entry) => [entry.sourceKey, entry.reason])).toEqual([["greenhouse:berlinonly", "no_country_jobs"]]);
  const written = JSON.parse(await readFile(catalog, "utf8")) as Record<string, { cohorts?: string[] }>;
  expect(written.punehq?.cohorts).toEqual(["IN"]);
  expect(written.nyshop?.cohorts).toBeUndefined();
  // The rejected board waits out the cooldown instead of being crawled again the next night.
  const again = await verifyBoards(registry, catalog, { now: () => new Date("2026-12-19T00:00:00.000Z"), fetch, requireCountries: ["IN", "US"] });
  expect(again.selected).toBe(0);
  expect(again.skipped.coolingDown).toBe(1);
});

test("an id is never a name: hex runs with a digit are caught, real words are not", async () => {
  const { looksLikeIdName } = await import("../src/board-verification.ts");
  for (const name of ["10Decoders 8A08095F 29Fa 4856 Ac19 F693Dcf00Ad1", "Deaa6ad2 D184 436b B69e 17f761da1d94", "Acme 4cd2b1aa"]) expect(looksLikeIdName(name)).toBe(true);
  for (const name of ["Deadbeef Labs", "Accenture", "1Password", "Fynd", "84.51", "Group Bayport", "Cafebabe"]) expect(looksLikeIdName(name)).toBe(false);
});

test("the shipped catalog has no board named by an id", async () => {
  const { looksLikeIdName } = await import("../src/board-verification.ts");
  const catalog = await Bun.file(new URL("../data/companies.json", import.meta.url)).json() as Record<string, { name: string }>;
  expect(Object.entries(catalog).filter(([, entry]) => looksLikeIdName(entry.name)).map(([slug]) => slug)).toEqual([]);
});

test("employees-only and private boards are never admitted: an outside candidate cannot apply (28 Dec 2026)", async () => {
  const { looksInternal } = await import("../src/board-verification.ts");
  for (const [name, token] of [["Coupang Internal", "coupanginternal"], ["Home Chef (Internal Employees)", "homechefinternalemployees"], ["Internal Job Board", "internaljobsatlush"],
    ["SanMar-Internal", "sanmaremployeeopenings"], ["Vital Farms - Current Crew Members", "vitalfarmsinternalcrew"], ["Private Job Board", "privatejobs"], ["Campus Private Job Board", "private_board"],
    ["Spgi", "spgi.wd5.myworkdayjobs.com/spgi/SPGI_Internal"], ["Denver", "denver.wd1.myworkdayjobs.com/denver/Internal-Postings"]]) expect([name, looksInternal(name!, token!)]).toEqual([name, true]);
  for (const [name, token] of [["Internal Medicine Associates", "internalmedicineassociates"], ["Sony Music", "sonymusicentertainment"], ["PrivatePay", "privatepay"], ["Stripe", "stripe"],
    ["S&P Global", "spgi.wd5.myworkdayjobs.com/spgi/SPGI_Careers"]]) expect([name, looksInternal(name!, token!)]).toEqual([name, false]);
});
