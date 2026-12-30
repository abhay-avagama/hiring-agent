import { expect, test } from "bun:test";
import { classifyJob } from "../src/locations.ts";
import type { Job } from "../src/types.ts";

const job = (location: string, description = ""): Job => ({
  id: "greenhouse:acme:1", company: "Acme", title: "Engineer", location, remote: false, workMode: "unknown",
  eligibleCountries: [], excludedCountries: [], eligibleRegions: [], eligibilityConfidence: "unknown", url: "https://example.test/1", description,
});

test("country codes are current ISO countries only, with UK folded into GB", () => {
  expect(classifyJob(job("Freiburg, Germany")).eligibleCountries).toEqual(["DE"]);
  expect(classifyJob(job("London, UK")).eligibleCountries).toEqual(["GB"]);
  expect(classifyJob(job("UK - London")).eligibleCountries).toEqual(["GB"]);
  expect(classifyJob(job("United Kingdom - London")).eligibleCountries).toEqual(["GB"]);
  expect(classifyJob(job("Bengaluru, India")).eligibleCountries).toEqual(["IN"]);
  expect(classifyJob(job("Remote - US")).eligibleCountries).toEqual(["US"]);
});

test("US state codes in City, ST locations are states, not countries", () => {
  expect(classifyJob(job("INDIANAPOLIS, IN")).eligibleCountries).toEqual(["US"]);
  expect(classifyJob(job("Gary, IN")).eligibleCountries).toEqual(["US"]);
  expect(classifyJob(job("San Francisco, CA")).eligibleCountries).toEqual(["US"]);
  expect(classifyJob(job("Wilmington, DE 19801")).eligibleCountries).toEqual(["US"]);
  expect(classifyJob(job("Denver, CO, United States")).eligibleCountries).toEqual(["US"]);
  expect(classifyJob(job("Bengaluru, IN")).eligibleCountries).toEqual(["IN"]);
  expect(classifyJob(job("Pune, Maharashtra, IN")).eligibleCountries).toEqual(["IN"]);
  expect(classifyJob(job("Berlin, Germany")).eligibleCountries).toEqual(["DE"]);
  expect(classifyJob(job("Toronto, ON, Canada")).eligibleCountries).toEqual(["CA"]);
  expect(classifyJob(job("Remote - IN")).eligibleCountries).toEqual(["IN"]);
  expect(classifyJob(job("IN-INDIANAPOLIS, 220 VIRGINIA AVE")).eligibleCountries).toEqual(["US"]);
  expect(classifyJob(job("CA-Los Angeles")).eligibleCountries).toEqual(["US"]);
  expect(classifyJob(job("IN-Bengaluru")).eligibleCountries).toEqual(["IN"]);
  expect(classifyJob(job("IN - Indianapolis")).eligibleCountries).toEqual(["US"]);
  expect(classifyJob(job("IN - Pune")).eligibleCountries).toEqual(["IN"]);
  expect(classifyJob(job("IN-Maharashtra-Pune-7th-Floor")).eligibleCountries).toEqual(["IN"]);
});

test("City, Region, XX with a foreign region is that country, not a US state (28 Dec 2026)", () => {
  const cases: Array<[string, string]> = [
    ["Bad Segeberg, Brandenburg, DE", "DE"], ["Hamburg, Hamburg, DE", "DE"], ["Köln, Nordrhein-Westfalen, DE", "DE"], ["Stuttgart, Baden-Württemberg, DE", "DE"],
    ["Toronto, Ontario, CA", "CA"], ["Montréal, Québec, CA", "CA"], ["Moncton, Nouveau Brunswick, CA", "CA"],
    ["Bogotá, Bogotá D.C., CO", "CO"], ["Medellín, Antioquia, CO", "CO"], ["Jakarta, Jakarta, ID", "ID"],
    ["Wilmington, DE", "US"], ["Newark, New Castle, DE", "US"], ["Concord, Charlotte, NC", "US"], ["San Jose, CA", "US"],
    ["Austin, TX, US", "US"], ["Dover, Delaware, US", "US"], ["Indianapolis, IN", "US"], ["Pune, Maharashtra, IN", "IN"],
  ];
  for (const [location, country] of cases) expect([location, classifyJob(job(location)).eligibleCountries]).toEqual([location, [country]]);
});

test("Indian state codes beside a named India are states, not countries", () => {
  for (const location of ["Hyderabad, TG, India", "Bengaluru, KA, India", "Mumbai, MH, India", "Panaji, GA, India"]) {
    expect(classifyJob(job(location)).eligibleCountries).toEqual(["IN"]);
  }
  expect(classifyJob(job("Lomé, TG")).eligibleCountries).toEqual(["TG"]);
});

test("Workday's US-STATE-CITY shape is the United States, not India", () => {
  // "US-IN-FT WAYNE" is Fort Wayne, Indiana. The leading "US" was read as the state code, which is not one, so
  // the state was never seen and a bare "IN" further along the string filed the role under India.
  for (const location of ["US-IN-FT WAYNE-150A ~ 1010 Production Rd ~ BLDG 150A", "US-IN-Crane",
                          "US-IN-Fort Wayne", "US - CA - San Jose", "US-DE-Wilmington", "US-GA-Atlanta"]) {
    const countries = classifyJob(job(location)).eligibleCountries;
    expect(countries).toContain("US");
    expect(countries).not.toContain("IN");
  }
});

test("genuinely Indian locations are still India", () => {
  for (const location of ["Bengaluru, Karnataka, India", "Hyderabad, TG, India", "Pune, Mahārāshtra, IN",
                          "IN - Bangalore", "Noida, UP, IN", "Chennai, IN"]) {
    expect(classifyJob(job(location)).eligibleCountries).toContain("IN");
  }
});

test("US places written without a country or state code are the United States", () => {
  for (const location of ["San Francisco", "New York City", "Greater Seattle Area", "Springfield, Massachusetts", "Austin, Texas",
                          "Albuquerque, New Mexico", "Newark, New Jersey", "Seattle, Washington", "Boston", "Palo Alto"]) {
    expect(classifyJob(job(location)).eligibleCountries).toEqual(["US"]);
  }
  // A named country still wins, and shared or foreign names stay what they were.
  expect(classifyJob(job("Mexico City, Mexico")).eligibleCountries).toEqual(["MX"]);
  expect(classifyJob(job("Tbilisi, Georgia")).eligibleCountries).toEqual(["GE"]);
  expect(classifyJob(job("San Jose, Costa Rica")).eligibleCountries).toEqual(["CR"]);
  expect(classifyJob(job("London")).eligibleCountries).toEqual([]);
  expect(classifyJob(job("Bengaluru")).eligibleCountries).toEqual(["IN"]);
  expect(classifyJob(job("Indiana")).eligibleCountries).toEqual(["US"]);
  expect(classifyJob(job("Toronto, Ontario")).eligibleCountries).toEqual([]);
  expect(classifyJob(job("Jersey City, NJ")).eligibleCountries).toEqual(["US"]);
  expect(classifyJob(job("Saint Helier, Jersey")).eligibleCountries).toEqual(["JE"]);
});

test("a two-letter code inside a hyphenated place name is not a country", () => {
  // "Barrow-In-Furness" was filed under India; the same shape would put other towns under DE, IT or AT.
  for (const [location, country] of [["Barrow-In-Furness, Cumbria, United Kingdom", "IN"], ["Saint-Martin-De-Ré, France", "DE"],
                                     ["Villa-It-Sur-Mer, Spain", "IT"], ["Pont-At-Aven, France", "AT"]] as const) {
    expect(classifyJob(job(location)).eligibleCountries).not.toContain(country);
  }
  expect(classifyJob(job("Barrow-In-Furness, Cumbria, United Kingdom")).eligibleCountries).toEqual(["GB"]);
  for (const location of ["IN - Pune", "Pune-IN", "IN-Pune", "Pune, IN"]) expect(classifyJob(job(location)).eligibleCountries).toContain("IN");
  expect(classifyJob(job("Berlin-DE")).eligibleCountries).toContain("DE");
});

test("a (m/w/d) title is German-speaking: Munich, DE is Germany, an Austrian or Swiss read stays (28 Dec 2026)", () => {
  const titled = (title: string, location: string) => classifyJob({ ...job(location), title }).eligibleCountries;
  expect(titled("Serviceberater (m/w/d)", "Munich, DE")).toEqual(["DE"]);
  expect(titled("Werkstudent (w/m/d)", "Hamburg, DE")).toEqual(["DE"]);
  expect(titled("Projektleiter (m/w/d)", "Wien, Austria")).toEqual(["AT"]);
  expect(titled("Entwickler (m/w/d)", "Zürich, Switzerland")).toEqual(["CH"]);
  expect(titled("Engineer (m/f/d)", "Indianapolis, IN")).toEqual(["DE"]); // a bare code under a DACH title is not the US
  expect(titled("Engineer (m/w/d)", "Remote, United States")).toEqual(["US"]); // a named country is kept
  expect(titled("Engineer", "Wilmington, DE")).toEqual(["US"]); // no marker: Delaware as before
});

test("a bare US beside remote, HQ or a state code is the United States; a US highway is not (30 Dec 2026)", () => {
  for (const location of ["US Remote", "Remote US", "US Based - Remote", "US-Based", "US (Remote)", "Virtual US", "Remote in US", "US Telecommuter",
                          "US Anywhere", "US CA Remote", "US TX Remote", "US FL JAX 347", "Hoboken US HQ", "US Headquarters", "Remote (US Timezones)",
                          "US Territory Field based", "U.S. Remote", "USA Remote"]) {
    expect([location, classifyJob(job(location)).eligibleCountries]).toEqual([location, ["US"]]);
  }
  for (const location of ["US Hwy 27", "US Highway 60", "US 60", "Join us remotely", "Remote", "Remote - Outside of US"]) {
    expect([location, classifyJob(job(location)).eligibleCountries]).toEqual([location, []]);
  }
  expect(classifyJob(job("Plano, TX: US Hwy 75/E 15th St. (Collin Creek)")).eligibleCountries).not.toContain("IN");
  expect(classifyJob(job("Remote, India")).eligibleCountries).toEqual(["IN"]); // a named country still wins
});
