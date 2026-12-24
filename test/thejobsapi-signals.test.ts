import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectTheJobsApiSignals } from "../src/thejobsapi-signals.ts";

test("sample signals deduplicate jobs and store only employer counts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openings-sample-"));
  const output = join(directory, "signals.json");
  try {
    const report = await collectTheJobsApiSignals("sample", output, {
      apiKey: "unused", title: "data engineer", limit: 4,
      fetcher: async (url, init) => {
        expect(url).toBe("https://api.thejobsapi.com/v1/demo/jobs?limit=4&title=data+engineer");
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        return Response.json({ sample: { size: 500 }, jobs: [
          { id: 1, organization: " Example Co ", description_text: "private" },
          { id: 1, organization: "Example Co" }, { id: 2, organization: "example  co" }, { id: 3, organization: null },
        ] });
      },
    });
    expect(report.sampleSize).toBe(500);
    expect(report.jobsSeen).toBe(2);
    expect(report.employers).toEqual([{ companyName: "Example Co", jobs: 2 }]);
    expect(await readFile(output, "utf8")).not.toContain("private");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("account requires credentials and a valid page limit and never retries on quota errors", async () => {
  let calls = 0;
  const fetcher = async (url: string, init?: RequestInit) => {
    calls++;
    expect(url).toBe("https://api.thejobsapi.com/v1/jobs?limit=50&country=US");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
    expect(init?.redirect).toBe("error");
    return new Response("private", { status: 429 });
  };
  await expect(collectTheJobsApiSignals("account", "unused", { fetcher })).rejects.toThrow("THEJOBSAPI_KEY");
  await expect(collectTheJobsApiSignals("account", "unused", { fetcher, apiKey: "test-key", limit: 101 })).rejects.toThrow("--limit");
  await expect(collectTheJobsApiSignals("account", "unused", { fetcher, apiKey: "test-key" })).rejects.toThrow("HTTP 429");
  expect(calls).toBe(1);
});
