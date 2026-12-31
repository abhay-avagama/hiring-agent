import { describe, expect, test } from "bun:test";
import { createCatalog, fetchSourceJobs } from "../src/catalog.ts";
import type { Company } from "../src/types.ts";

describe("job catalog", () => {
  test("searches Recruitee's public structured offer feed", async () => {
    const requested: string[] = [];
    const catalog = createCatalog({
      companies: [{ slug: "acme", name: "Acme", ats: "recruitee", token: "acme" }],
      fetch: async (input) => {
        requested.push(String(input));
        return Response.json({ offers: [{
          guid: "r-1", title: "Backend Engineer", city: "Bengaluru", state_name: "Karnataka", country_code: "IN",
          remote: false, hybrid: true, careers_url: "https://acme.test/o/backend-engineer",
          updated_at: "2026-08-20 12:00:00 UTC", description: "<p>Build APIs.</p>", requirements: "<p>Java is required.</p>",
        }] });
      },
    });

    expect(await catalog.search({ country: "IN", maxAgeDays: 0 })).toEqual([expect.objectContaining({
      id: "recruitee:acme:r-1", title: "Backend Engineer", location: "Bengaluru, Karnataka, IN",
      workMode: "hybrid", eligibleCountries: ["IN"], url: "https://acme.test/o/backend-engineer",
    })]);
    expect(requested).toEqual(["https://acme.recruitee.com/api/offers"]);
    expect(await catalog.get("recruitee:acme:r-1")).toEqual(expect.objectContaining({ description: "Build APIs.\n\nJava is required." }));
  });

  test("paginates Workday JSON and loads a description on get", async () => {
    const requests: Array<{ url: string; body?: unknown }> = [];
    const catalog = createCatalog({
      companies: [{ slug: "mastercard", name: "Mastercard", ats: "workday", token: "mastercard.wd1.myworkdayjobs.com/mastercard/CorporateCareers" }],
      fetch: async (input, init) => {
        const url = String(input);
        requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (url.endsWith("/jobs")) {
          const offset = (requests.at(-1)?.body as { offset: number }).offset;
          return Response.json({ total: 21, jobPostings: offset === 0
            ? Array.from({ length: 20 }, (_, index) => ({ title: `Engineer ${index}`, externalPath: `/job/Pune-India/Engineer-${index}_R-${index}`, locationsText: "Pune, India", postedOn: "Posted Today", bulletFields: [`R-${index}`] }))
            : [{ title: "Backend Engineer", externalPath: "/job/Pune-India/Backend-Engineer_R-20", locationsText: "Pune, India", postedOn: "Posted Yesterday", bulletFields: ["R-20"] }],
            ...(offset === 0 ? {} : { total: 0 }),
          });
        }
        return Response.json({ jobPostingInfo: { jobDescription: "<p>Build payment systems.</p>" } });
      },
    });

    expect(await catalog.search({ query: "backend", maxAgeDays: 0 })).toEqual([expect.objectContaining({ id: "workday:mastercard:R-20", eligibleCountries: ["IN"] })]);
    expect(requests.filter((request) => request.url.endsWith("/jobs")).map((request) => request.body)).toEqual([
      expect.objectContaining({ offset: 0, limit: 20 }), expect.objectContaining({ offset: 20, limit: 20 }),
    ]);
    expect(await catalog.get("workday:mastercard:R-20")).toEqual(expect.objectContaining({ description: "Build payment systems." }));
  });

  test("retries transient Workday page throttling", async () => {
    let requests = 0;
    const catalog = createCatalog({
      companies: [{ slug: "acme", name: "Acme", ats: "workday", token: "acme.wd1.myworkdayjobs.com/acme/External" }],
      fetch: async () => {
        requests += 1;
        if (requests === 1) return new Response("throttled", { status: 429, headers: { "retry-after": "0" } });
        return Response.json({ total: 1, jobPostings: [{ title: "Engineer", externalPath: "/job/Engineer_R-1", locationsText: "Pune, India", bulletFields: ["R-1"] }] });
      },
    });

    expect(await catalog.search({ country: "IN", maxAgeDays: 0 })).toHaveLength(1);
    expect(requests).toBe(2);
  });

  test("a shared myworkdaysite.com host links each job under /recruiting/<tenant>/, the only path it serves", async () => {
    const fetcher = async () => Response.json({ total: 1, jobPostings: [{ title: "Analyst", externalPath: "/job/Bengaluru-India/Analyst_R-1", locationsText: "Bengaluru, India", bulletFields: ["R-1"] }] });
    const [shared] = await fetchSourceJobs({ slug: "wf", name: "Wells Fargo", ats: "workday", token: "wd1.myworkdaysite.com/wf/WellsFargoJobs" }, fetcher as never);
    expect(shared?.url).toBe("https://wd1.myworkdaysite.com/en-US/recruiting/wf/WellsFargoJobs/job/Bengaluru-India/Analyst_R-1");
    const [own] = await fetchSourceJobs({ slug: "acme", name: "Acme", ats: "workday", token: "acme.wd1.myworkdayjobs.com/acme/External" }, fetcher as never);
    expect(own?.url).toBe("https://acme.wd1.myworkdayjobs.com/en-US/External/job/Bengaluru-India/Analyst_R-1");
  });

  test("paces concurrent Workday pagination requests", async () => {
    let clock = 0;
    const starts: number[] = [];
    const sleeps: number[] = [];
    let active = 0;
    let maxActive = 0;
    const company = { slug: "acme", name: "Acme", ats: "workday" as const, token: "acme.wd1.myworkdayjobs.com/acme/External" };
    await fetchSourceJobs(company, async (_input, init) => {
      starts.push(clock);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      active -= 1;
      const offset = (JSON.parse(String(init?.body)) as { offset: number }).offset;
      return Response.json({
        total: 81,
        jobPostings: Array.from({ length: offset === 80 ? 1 : 20 }, (_, index) => ({
          title: `Engineer ${offset + index}`,
          externalPath: `/job/Engineer-${offset + index}_R-${offset + index}`,
          locationsText: "Pune, India",
          bulletFields: [`R-${offset + index}`],
        })),
      });
    }, undefined, {
      onBackoff: () => undefined,
      workdayPageDelayMs: 100,
      pacingNow: () => clock,
      pacingSleep: async (delayMs) => { sleeps.push(delayMs); clock += delayMs; },
    });

    expect(starts[0]).toBe(0);
    expect(sleeps).toEqual([100, 100, 100, 100]);
    expect(maxActive).toBe(1);
  });

  test("retries transient Greenhouse, Lever, and Ashby failures with the shared backoff policy", async () => {
    for (const ats of ["greenhouse", "lever", "ashby"] as const) {
      let requests = 0;
      let cancelled = false;
      const catalog = createCatalog({
        companies: [{ slug: "acme", name: "Acme", ats, token: "acme" }],
        fetch: async () => {
          requests += 1;
          if (requests === 1) return new Response(new ReadableStream({ cancel: () => { cancelled = true; } }), { status: 503, headers: { "retry-after": "0" } });
          if (ats === "lever") return Response.json([{ id: "1", text: "Engineer", hostedUrl: "https://jobs.lever.co/acme/1", categories: { location: "Pune, India" } }]);
          if (ats === "ashby") return Response.json({ jobs: [{ id: "1", title: "Engineer", location: "Pune, India", jobUrl: "https://jobs.ashbyhq.com/acme/1" }] });
          return Response.json({ jobs: [{ id: 1, title: "Engineer", location: { name: "Pune, India" }, absolute_url: "https://example.test/1" }] });
        },
      });

      expect(await catalog.search({ country: "IN", maxAgeDays: 0 })).toHaveLength(1);
      expect(requests).toBe(2);
      expect(cancelled).toBeTrue();
    }
  });

  test("caps numeric and HTTP-date Retry-After delays", async () => {
    for (const retryAfter of ["31536000", "Wed, 21 Oct 2099 07:28:00 GMT"]) {
      const delays: number[] = [];
      const controller = new AbortController();
      controller.abort(new Error("stop after observing policy"));
      await expect(fetchSourceJobs(
        { slug: "acme", name: "Acme", ats: "greenhouse", token: "acme" },
        async () => new Response("busy", { status: 429, headers: { "retry-after": retryAfter } }),
        controller.signal,
        { onBackoff: ({ delayMs }) => delays.push(delayMs) },
      )).rejects.toThrow("stop after observing policy");
      expect(delays).toEqual([30_000]);
    }
  });

  test("a Retry-After of zero on a 429 still waits our own backoff", async () => {
    const delays: number[] = [];
    const controller = new AbortController();
    controller.abort(new Error("stop after observing policy"));
    await expect(fetchSourceJobs(
      { slug: "acme", name: "Acme", ats: "workable", token: "acme" },
      async () => new Response("busy", { status: 429, headers: { "retry-after": "0" } }),
      controller.signal,
      { onBackoff: ({ delayMs }) => delays.push(delayMs) },
    )).rejects.toThrow("stop after observing policy");
    expect(delays).toEqual([2_000]);
  });

  test("disposes every response when transient failures exhaust retries", async () => {
    let cancelled = 0;
    const catalog = createCatalog({
      companies: [{ slug: "acme", name: "Acme", ats: "lever", token: "acme" }],
      fetch: async () => new Response(new ReadableStream({ cancel: () => { cancelled += 1; } }), { status: 503, headers: { "retry-after": "0" } }),
    });
    expect(await catalog.search({ maxAgeDays: 0 })).toEqual([]);
    expect(cancelled).toBe(3);
  });
  test("searches Greenhouse jobs through the public catalog interface", async () => {
    const catalog = createCatalog({
      companies: [{ slug: "acme", name: "Acme", ats: "greenhouse", token: "acme" }],
      fetch: async () => Response.json({
        jobs: [{ id: 42, title: "Senior Platform Engineer", location: { name: "Remote - US" }, absolute_url: "https://acme.test/jobs/42", updated_at: "2026-08-01T00:00:00Z", content: "Build reliable distributed systems" }],
      }),
    });

    const jobs = await catalog.search({ query: "platform", remote: true, maxAgeDays: 0 });

    expect(jobs).toEqual([expect.objectContaining({
      id: "greenhouse:acme:42",
      company: "Acme",
      title: "Senior Platform Engineer",
      location: "Remote - US",
    })]);
  });

  test("normalizes Lever jobs and filters by location", async () => {
    const catalog = createCatalog({
      companies: [{ slug: "beta", name: "Beta Labs", ats: "lever", token: "beta" }],
      fetch: async () => Response.json([{
        id: "abc", text: "Product Designer", hostedUrl: "https://jobs.lever.co/beta/abc",
        categories: { location: "London, UK" }, descriptionPlain: "Design useful things",
        workplaceType: "hybrid", createdAt: 1_786_000_000_000,
      }]),
    });

    expect(await catalog.search({ location: "london", maxAgeDays: 0 })).toEqual([expect.objectContaining({
      id: "lever:beta:abc", company: "Beta Labs", title: "Product Designer", remote: false,
    })]);
    expect(await catalog.search({ location: "berlin", maxAgeDays: 0 })).toEqual([]);
  });

  test("searches Ashby with its public GET board protocol", async () => {
    let request: [string, RequestInit?] | undefined;
    const catalog = createCatalog({
      companies: [{ slug: "gamma", name: "Gamma", ats: "ashby", token: "gamma" }],
      fetch: async (input, init) => {
        request = [String(input), init];
        return Response.json({ jobs: [{
          id: "job-7", title: "Data Engineer", location: "New York, NY", isRemote: true,
          jobUrl: "https://jobs.ashbyhq.com/gamma/job-7", descriptionPlain: "Own data pipelines",
          publishedAt: "2026-08-02T00:00:00Z",
        }] });
      },
    });

    expect(await catalog.search({ query: "data", remote: true, maxAgeDays: 0 })).toEqual([
      expect.objectContaining({ id: "ashby:gamma:job-7", remote: true }),
    ]);
    // A plain GET: no method, no body, only the crawler's user agent.
    expect(request?.[0]).toBe("https://api.ashbyhq.com/posting-api/job-board/gamma");
    expect(request?.[1]?.method).toBeUndefined();
    expect(request?.[1]?.body).toBeUndefined();
    expect([...new Headers(request?.[1]?.headers).keys()]).toEqual(["user-agent"]);
  });

  test("gets a full job by stable id and rejects unknown ids", async () => {
    let calls = 0;
    const catalog = createCatalog({
      companies: [{ slug: "acme", name: "Acme", ats: "greenhouse", token: "acme" }],
      fetch: async () => {
        calls += 1;
        return Response.json({ jobs: [{
          id: 42, title: "Engineer", location: { name: "Remote" },
          absolute_url: "https://acme.test/42", content: "<p>Build &amp; ship.</p>",
        }] });
      },
    });

    expect(await catalog.get("greenhouse:acme:42")).toEqual(expect.objectContaining({
      // An employer-site link becomes Greenhouse's own URL, which redirects there: the aggregator keeps only provider-host links.
      description: "Build & ship.", url: "https://job-boards.greenhouse.io/acme/jobs/42",
    }));
    expect(await catalog.get("lever:missing:nope")).toBeNull();
    expect(calls).toBe(1);
  });

  test("keeps healthy boards searchable when another board is unavailable", async () => {
    const catalog = createCatalog({
      companies: [
        { slug: "down", name: "Down Inc", ats: "lever", token: "down" },
        { slug: "up", name: "Up Inc", ats: "lever", token: "up" },
      ],
      fetch: async (input) => {
        if (String(input).includes("/down?")) throw new Error("network unavailable");
        return Response.json([{ id: "1", text: "Engineer", hostedUrl: "https://up.test/1", categories: { location: "Remote" } }]);
      },
    });

    expect(await catalog.search({ query: "engineer" })).toHaveLength(1);
  });

  test("search returns summaries without full descriptions", async () => {
    const catalog = createCatalog({
      companies: [{ slug: "acme", name: "Acme", ats: "lever", token: "acme" }],
      fetch: async () => Response.json([{ id: "1", text: "Senior Data Engineer", hostedUrl: "https://acme.test/1", categories: { location: "Remote" }, descriptionPlain: "A very long description" }]),
    });

    const [job] = await catalog.search({ query: "engineer data" });
    expect(job).not.toHaveProperty("description");
  });

  test("matches common Indian city name variants", async () => {
    const catalog = createCatalog({
      companies: [{ slug: "acme", name: "Acme", ats: "greenhouse", token: "acme" }],
      fetch: async () => Response.json({ jobs: [{
        id: 1, title: "Backend Engineer", location: { name: "Bengaluru, Karnataka, India" },
        absolute_url: "https://acme.test/1", content: "Build systems",
      }] }),
    });

    expect(await catalog.search({ location: "Bangalore" })).toHaveLength(1);
  });

  test("filters India roles even when the ATS omits the country name", async () => {
    const catalog = createCatalog({
      companies: [{ slug: "acme", name: "Acme", ats: "lever", token: "acme" }],
      fetch: async () => Response.json([
        { id: "in", text: "Developer", hostedUrl: "https://acme.test/in", categories: { location: "Hyderabad" }, descriptionPlain: "Build" },
        { id: "apac", text: "Developer", hostedUrl: "https://acme.test/apac", categories: { location: "Remote - APAC" }, workplaceType: "remote", descriptionPlain: "Build across Asia" },
        { id: "state", text: "Developer", hostedUrl: "https://acme.test/state", categories: { location: "Karnataka" }, descriptionPlain: "Build" },
        { id: "foreign", text: "Developer", hostedUrl: "https://acme.test/foreign", categories: { location: "New York, US" }, descriptionPlain: "Collaborate with our India office" },
        { id: "excluded", text: "Developer", hostedUrl: "https://acme.test/excluded", categories: { location: "Remote - Global" }, workplaceType: "remote", descriptionPlain: "This role is not available in India or Asia" },
        { id: "excluded-location", text: "Developer", hostedUrl: "https://acme.test/excluded-location", categories: { location: "Remote - APAC (excluding India)" }, workplaceType: "remote", descriptionPlain: "Build" },
        { id: "us", text: "Developer", hostedUrl: "https://acme.test/us", categories: { location: "New York, US" }, descriptionPlain: "Build" },
      ]),
    });

    expect(await catalog.search({ country: "IN", maxAgeDays: 0 })).toEqual([
      expect.objectContaining({ id: "lever:acme:apac" }),
      expect.objectContaining({ id: "lever:acme:in" }),
      expect.objectContaining({ id: "lever:acme:state" }),
    ]);
  });

  test("maps regional remote eligibility to countries beyond India", async () => {
    const catalog = createCatalog({
      companies: [{ slug: "acme", name: "Acme", ats: "lever", token: "acme" }],
      fetch: async () => Response.json([
        { id: "apac", text: "Engineer", hostedUrl: "https://acme.test/apac", categories: { location: "Remote - APAC" }, workplaceType: "remote", descriptionPlain: "Build" },
        { id: "emea", text: "Engineer", hostedUrl: "https://acme.test/emea", categories: { location: "Remote - EMEA" }, workplaceType: "remote", descriptionPlain: "Build" },
      ]),
    });

    expect((await catalog.search({ country: "JP" })).map((job) => job.id)).toEqual(["lever:acme:apac"]);
    expect((await catalog.search({ country: "DE" })).map((job) => job.id)).toEqual(["lever:acme:emea"]);
  });

  test("uses bounded eligibility language without treating generic global prose as worldwide", async () => {
    const catalog = createCatalog({
      companies: [{ slug: "acme", name: "Acme", ats: "lever", token: "acme" }],
      fetch: async () => Response.json([
        { id: "germany", text: "Engineer", hostedUrl: "https://acme.test/germany", categories: { location: "Remote" }, workplaceType: "remote", descriptionPlain: "Open to candidates in Germany." },
        { id: "us", text: "Engineer", hostedUrl: "https://acme.test/us", categories: { location: "Remote - US" }, workplaceType: "remote", descriptionPlain: "Our remote engineering team collaborates with global customers." },
        { id: "usa", text: "Engineer", hostedUrl: "https://acme.test/usa", categories: { location: "Remote - U.S.A." }, workplaceType: "remote", descriptionPlain: "Build" },
        { id: "georgia", text: "Engineer", hostedUrl: "https://acme.test/georgia", categories: { location: "Atlanta, Georgia" }, descriptionPlain: "Build" },
        { id: "country-georgia", text: "Engineer", hostedUrl: "https://acme.test/country-georgia", categories: { location: "Tbilisi, Georgia" }, descriptionPlain: "Build" },
        { id: "batumi", text: "Engineer", hostedUrl: "https://acme.test/batumi", categories: { location: "Batumi, Georgia" }, descriptionPlain: "Build" },
        { id: "remote-georgia", text: "Engineer", hostedUrl: "https://acme.test/remote-georgia", categories: { location: "Remote" }, workplaceType: "remote", descriptionPlain: "Open to candidates in Georgia." },
        { id: "lowercase-de", text: "Engineer", hostedUrl: "https://acme.test/lowercase-de", categories: { location: "Berlin, de" }, descriptionPlain: "Build" },
        { id: "generic-global", text: "Engineer", hostedUrl: "https://acme.test/generic-global", categories: { location: "Remote - United States" }, workplaceType: "remote", descriptionPlain: "Successful candidates collaborate with global customers." },
      ]),
    });

    expect((await catalog.search({ country: "DE" })).map((job) => job.id)).toEqual(["lever:acme:germany", "lever:acme:lowercase-de"]);
    expect((await catalog.search({ country: "IN", maxAgeDays: 0 })).map((job) => job.id)).toEqual([]);
    // "Atlanta, Georgia" is the US state, read through the Atlanta metro; it never counts for Georgia the country (next line).
    expect((await catalog.search({ country: "US" })).map((job) => job.id)).toEqual(["lever:acme:generic-global", "lever:acme:georgia", "lever:acme:us", "lever:acme:usa"]);
    expect((await catalog.search({ country: "GE" })).map((job) => job.id)).toEqual(["lever:acme:batumi", "lever:acme:country-georgia", "lever:acme:remote-georgia"]);
  });
});

test("Workday relative posting labels become approximate dates and search filters by age newest first", async () => {
  const { workdayPostedAt, searchJobs } = await import("../src/catalog.ts");
  const now = Date.parse("2026-09-08T12:00:00Z");
  expect(workdayPostedAt("Posted Today", now)).toBe("2026-09-08");
  expect(workdayPostedAt("Posted Yesterday", now)).toBe("2026-09-07");
  expect(workdayPostedAt("Posted 3 Days Ago", now)).toBe("2026-09-05");
  expect(workdayPostedAt("Posted 30+ Days Ago", now)).toBe("2026-08-08");
  expect(workdayPostedAt(undefined, now)).toBeUndefined();
  const base = { company: "Acme", location: "Pune, India", remote: false, workMode: "unknown" as const, eligibleCountries: ["IN"], excludedCountries: [], eligibleRegions: [], eligibilityConfidence: "explicit" as const, url: "https://example.test", description: "" };
  const jobs = [
    { ...base, id: "a", title: "Old Engineer", updatedAt: "2026-07-01" },
    { ...base, id: "b", title: "Undated Engineer" },
    { ...base, id: "c", title: "New Engineer", updatedAt: "2026-09-07" },
    { ...base, id: "d", title: "Recent Engineer", updatedAt: "2026-08-20" },
  ];
  const cascade = searchJobs(jobs, { query: "engineer" }, now); // fewer than 5 at every step: 7, 14, 30, then everything
  expect(cascade.map((job) => job.id)).toEqual(["c", "d", "a", "b"]);
  expect(cascade.window).toEqual({ daysUsed: 0, widened: true, steps: [{ days: 7, results: 1 }, { days: 14, results: 1 }, { days: 30, results: 2 }, { days: 0, results: 4 }] });
  expect(cascade.map((job) => job.age)).toEqual(["new", "older", "stale", "undated"]);
  expect(cascade[0]?.postedDaysAgo).toBe(1);
  expect(searchJobs(jobs, { query: "engineer", maxAgeDays: 30 }, now).map((job) => job.id)).toEqual(["c", "d"]); // explicit: one window, undated dropped
  expect(searchJobs(jobs, { query: "engineer", maxAgeDays: 30 }, now).window?.widened).toBe(false);
  expect(searchJobs(jobs, { query: "engineer", maxAgeDays: 0 }, now).map((job) => job.id)).toEqual(["c", "d", "a", "b"]); // 0: everything
  const plenty = Array.from({ length: 6 }, (_, index) => ({ ...base, id: `p${index}`, title: "Fresh Engineer", updatedAt: "2026-09-06" }));
  expect(searchJobs([...jobs, ...plenty], { query: "engineer" }, now).window).toEqual({ daysUsed: 7, widened: false, steps: [{ days: 7, results: 7 }] });
});

test("search_jobs matches whole tokens, so a term never matches inside a longer word", async () => {
  const { searchJobs } = await import("../src/catalog.ts");
  const job = (id: string, title: string, company: string) => ({
    id, company, title, location: "Mumbai, India", remote: false, workMode: "onsite" as const,
    eligibleCountries: ["IN"], excludedCountries: [], eligibleRegions: [], eligibilityConfidence: "explicit" as const,
    url: `https://job-boards.greenhouse.io/acme/jobs/${id}`, description: "", updatedAt: new Date().toISOString().slice(0, 10),
  });
  const all = [job("1", "Regional Sales Manager", "Axio Biosolutions"), job("2", "Senior iOS Engineer", "Swiggy")];
  expect(searchJobs(all, { query: "ios", maxAgeDays: 0 }).map((row) => row.id)).toEqual(["2"]);
  expect(searchJobs(all, { query: "sales", maxAgeDays: 0 }).map((row) => row.id)).toEqual(["1"]);
});

/** Lever spreads an advert over three fields; a board filling only some of them still has a full advert. */
test("a Lever advert is read from all of its parts, not just the opening paragraph", async () => {
  const posting = {
    id: "1", text: "Backend Engineer", hostedUrl: "https://jobs.lever.co/acme/1",
    categories: { location: "Bengaluru, India" }, createdAt: Date.parse("2026-09-01"),
    descriptionPlain: "", // the shape that lost 4,021 postings at one board
    lists: [{ text: "Requirements:", content: "<ul><li>Five years of Kubernetes</li><li>Terraform</li></ul>" }],
    additionalPlain: "We interview in two rounds.",
  };
  const fetcher = async () => new Response(JSON.stringify([posting]), { headers: { "content-type": "application/json" } });
  const lever: Company = { slug: "acme", name: "Acme", ats: "lever", token: "acme" };
  const [job] = await fetchSourceJobs(lever, fetcher as never);
  expect(job!.description).toContain("Requirements:");
  expect(job!.description).toContain("Five years of Kubernetes");
  expect(job!.description).toContain("We interview in two rounds.");
  expect(job!.description).not.toContain("<li>");
});

test("a Workday posting with no externalPath is skipped, not fatal to the whole tenant", async () => {
  // Workday began returning postings with no externalPath on 13 October 2026. Every one threw inside
  // workdayJobKey and took its whole tenant with it: 48 sources failed in a single afternoon, each reporting
  // "undefined is not an object (evaluating 'job.externalPath.split')".
  const company: Company = { slug: "globex", name: "Globex", ats: "workday", token: "globex.wd1.myworkdayjobs.com/globex/External" };
  const payload = {
    total: 3,
    jobPostings: [
      { title: "Engineer", externalPath: "/job/Bengaluru/Engineer_R-1", locationsText: "Bengaluru", postedOn: "Posted Today" },
      { title: "Pathless", locationsText: "Bengaluru", postedOn: "Posted Today" },
      { title: "Analyst", externalPath: "/job/Pune/Analyst_R-2", locationsText: "Pune", postedOn: "Posted Today" },
    ],
  };
  const jobs = await fetchSourceJobs(company, (async () => Response.json(payload)) as unknown as typeof fetch);
  expect(jobs.map((job) => job.title).sort()).toEqual(["Analyst", "Engineer"]);
  for (const job of jobs) expect(job.url).toContain("myworkdayjobs.com");
});

test("a big Workday tenant that closes a few roles mid-crawl is read, while a real truncation still fails", async () => {
  const company: Company = { slug: "globex", name: "Globex", ats: "workday", token: "globex.wd1.myworkdayjobs.com/globex/External" };
  // `total` is what page 0 claims; `served` is how many postings exist by the time later pages are read.
  const board = (total: number, served: number, emptyFrom = Infinity) => (async (_url: string, init: RequestInit) => {
    const { offset, limit } = JSON.parse(String(init.body)) as { offset: number; limit: number };
    const end = offset >= emptyFrom ? offset : Math.min(offset + limit, served);
    const jobPostings = Array.from({ length: Math.max(0, end - offset) }, (_, i) => ({ title: "Engineer", externalPath: `/job/Pune/Engineer_R-${offset + i}`, locationsText: "Pune", postedOn: "Posted Today" }));
    return Response.json({ total, jobPostings });
  }) as unknown as typeof fetch;
  expect((await fetchSourceJobs(company, board(18_423, 18_420))).length).toBe(18_420); // CVS: last page empty
  expect((await fetchSourceJobs(company, board(12_478, 12_477))).length).toBe(12_477); // Lowe's: one short
  await expect(fetchSourceJobs(company, board(1_000, 990))).rejects.toThrow("returned 990 of 1000 jobs");
  await expect(fetchSourceJobs(company, board(18_423, 18_423, 20))).rejects.toThrow("truncated at offset 20 of 18423");
  await expect(fetchSourceJobs(company, board(5, 4))).rejects.toThrow("returned 4 of 5 jobs");
});

test("board requests carry the crawler's user agent unless the caller set one", async () => {
  const { identified, CRAWLER_USER_AGENT } = await import("../src/catalog.ts");
  const seen: (string | null)[] = [];
  const f = identified(async (_u, init) => { seen.push(new Headers(init?.headers).get("user-agent")); return new Response("{}"); });
  await f("https://x.test/a");
  await f("https://x.test/b", { headers: { accept: "application/json" } });
  await f("https://x.test/c", { headers: { "User-Agent": "custom" } });
  expect(seen).toEqual([CRAWLER_USER_AGENT, CRAWLER_USER_AGENT, "custom"]);
});

test("a Greenhouse-hosted job URL is kept as the feed gives it (30 Dec 2026)", async () => {
  const catalog = createCatalog({
    companies: [{ slug: "acme", name: "Acme", ats: "greenhouse", token: "acme" }],
    fetch: async () => Response.json({ jobs: [{ id: 7, title: "Engineer", location: { name: "Remote" }, absolute_url: "https://job-boards.greenhouse.io/acme/jobs/7?gh_src=x", content: "Build." }] }),
  });
  expect((await catalog.get("greenhouse:acme:7"))?.url).toBe("https://job-boards.greenhouse.io/acme/jobs/7?gh_src=x");
  const plain = createCatalog({
    companies: [{ slug: "vox", name: "Vox", ats: "greenhouse", token: "vox" }],
    fetch: async () => Response.json({ jobs: [{ id: 8, title: "Editor", location: { name: "Remote" }, absolute_url: "http://boards.greenhouse.io/vox/jobs/8?gh_jid=8", content: "Edit." }] }),
  });
  expect((await plain.get("greenhouse:vox:8"))?.url).toBe("https://boards.greenhouse.io/vox/jobs/8?gh_jid=8");
});
