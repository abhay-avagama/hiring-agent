import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCatalogData, toCompanies } from "../src/index.ts";

const shipped = { acme: { name: "Acme", ats: "greenhouse", token: "acme" }, beta: { name: "Beta", ats: "ashby", token: "beta" } };

test("OPENINGS_CATALOG: a complete runtime file is used, so an admitted board is crawlable without a release", async () => {
  const dir = await mkdtemp(join(tmpdir(), "catalog-"));
  const path = join(dir, "catalog.json");
  await writeFile(path, JSON.stringify({ ...shipped, gamma: { name: "Gamma", ats: "lever", token: "gamma", cohorts: ["IN"] } }));
  const data = loadCatalogData(path, shipped);
  expect(Object.keys(data).sort()).toEqual(["acme", "beta", "gamma"]);
  expect(toCompanies(data).find((company) => company.slug === "gamma")).toEqual(expect.objectContaining({ ats: "lever", token: "gamma", cohorts: ["IN"] }));
});

test("OPENINGS_CATALOG: malformed entries are dropped, and a bad, missing or stale file falls back to the shipped catalog", async () => {
  const dir = await mkdtemp(join(tmpdir(), "catalog-"));
  const withBad = join(dir, "bad-entry.json");
  await writeFile(withBad, JSON.stringify({ ...shipped, gamma: { name: "Gamma", ats: "lever", token: "gamma" }, nope: { name: "Nope", ats: "myspace", token: "x" }, empty: { ats: "greenhouse", token: "y" } }));
  expect(Object.keys(loadCatalogData(withBad, shipped)).sort()).toEqual(["acme", "beta", "gamma"]);

  const stale = join(dir, "stale.json");
  await writeFile(stale, JSON.stringify({ acme: shipped.acme }));
  expect(loadCatalogData(stale, shipped) as unknown).toBe(shipped);

  const broken = join(dir, "broken.json");
  await writeFile(broken, "{ half a file");
  expect(loadCatalogData(broken, shipped) as unknown).toBe(shipped);
  expect(loadCatalogData(join(dir, "missing.json"), shipped) as unknown).toBe(shipped);
  await writeFile(broken, "[1, 2]");
  expect(loadCatalogData(broken, shipped) as unknown).toBe(shipped);
  expect(loadCatalogData(undefined, shipped) as unknown).toBe(shipped);
});
