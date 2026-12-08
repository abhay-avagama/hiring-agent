import { classifyJob } from "./locations.ts";
import { asRecords, isRecord, plainText, str, type JsonGet, type ProviderSpec } from "./providers.ts";
import type { Company, Job } from "./types.ts";

/**
 * Employer portals: large Indian employers whose own careers site loads its listing from a public JSON endpoint
 * that needs no login and that robots.txt does not disallow. Same technique as the ATS adapters, one employer or
 * platform per entry. Only public job fields are read; anything else in a payload is never stored.
 */
type Rec = Record<string, unknown>;
const DAY = 86_400_000;
const job = (company: Company, id: string, fields: { title: string; location: string; url: string; updatedAt?: string; description: string; remote?: boolean }): Job => classifyJob({
  id: `${company.ats}:${company.slug}:${id}`, company: company.name, title: fields.title, location: fields.location || "Unspecified",
  remote: fields.remote === true, workMode: fields.remote ? "remote" : "unknown",
  eligibleCountries: [], excludedCountries: [], eligibleRegions: [], eligibilityConfidence: "unknown",
  url: fields.url, ...(fields.updatedAt ? { updatedAt: fields.updatedAt } : {}), description: fields.description,
});
const titleCase = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
const iso = (time: number) => new Date(time).toISOString();

/** "Posted within last 24 hours", "Posted 3 days ago", "Posted 1 month ago", "Posted more than 1 month ago". */
export function accenturePostedAt(label: string, now = Date.now()): string | undefined {
  const text = label.toLowerCase();
  if (/24 hours|today/.test(text)) return iso(now);
  const days = /(\d+)\s*days?/.exec(text); if (days) return iso(now - Number(days[1]) * DAY);
  const weeks = /(\d+)\s*weeks?/.exec(text); if (weeks) return iso(now - Number(weeks[1]) * 7 * DAY);
  if (/more than 1 month/.test(text)) return iso(now - 45 * DAY);
  if (/1 month/.test(text)) return iso(now - 30 * DAY);
  return undefined;
}

/** JobPosting description from an employer's job page, for the full text on demand. */
async function jsonLdDescription(url: string, get: JsonGet): Promise<string> {
  const html = String(await get(url, "text"));
  for (const match of html.matchAll(/<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const value = JSON.parse(match[1]!.trim()) as unknown;
      for (const node of Array.isArray(value) ? value : [value]) if (isRecord(node) && String(node["@type"]).toLowerCase() === "jobposting" && typeof node.description === "string") return plainText(node.description);
    } catch { /* not JSON */ }
  }
  return "";
}

const ACCENTURE_SITES: Record<string, string> = { "in-en": "India", "us-en": "United States" };
const ACCENTURE_FIELDS = ["requisitionId", "title", "location", "feedCity", "country", "jobDetailUrl", "postedDateText", "staticExtractiveSummary", "mustHaveSkills", "goodToHaveSkills", "yearsOfExperience", "qualificationShort", "remoteType"];
const accenture: ProviderSpec = {
  ats: "accenture", label: "Accenture careers", hosts: ["accenture.com"], crawlPatterns: [],
  resolve(url) { const site = /^\/(in-en|us-en)\/careers/i.exec(url.pathname)?.[1]?.toLowerCase(); return /(^|\.)accenture\.com$/i.test(url.hostname) && site ? site : null; },
  canonicalUrl: (token) => `https://www.accenture.com/${token}/careers/jobsearch`,
  endpoint: () => "https://www.accenture.com/api/accenture/elastic/findjobs",
  jobsFromBody: (body) => (isRecord(body) ? asRecords(body.data) : null),
  providerName: () => "Accenture",
  payloadVersion: () => "accenture-findjobs:v1",
  /** Newest first, 100 a page; stops once a page is older than 30 days, which keeps the crawl to the roles people act on. */
  async fetchAll(token, get) {
    const records: Rec[] = [];
    for (let start = 0; start < 40_000; start += 100) {
      const form = new FormData();
      for (const [key, value] of Object.entries({ startIndex: String(start), maxResultSize: "100", jobKeyword: "", jobCountry: ACCENTURE_SITES[token] ?? "India", jobLanguage: "en", countrySite: token, sortBy: "1", searchType: "vectorSearch", enableQueryBoost: "true", minScore: "0.6", totalHits: "true", jobFilters: "[]" })) form.append(key, value);
      const page = accenture.jobsFromBody(await get(accenture.endpoint(token), "json", { method: "POST", body: form })) ?? [];
      // Rows carry full descriptions and internal fields (about 25 KB each); keep only the public fields normalize reads.
      records.push(...page.map((row) => Object.fromEntries(ACCENTURE_FIELDS.map((key) => [key, row[key]]))));
      const last = str(page[page.length - 1]?.postedDateText).toLowerCase();
      if (page.length < 100 || /month/.test(last)) break;
    }
    return records;
  },
  normalize(company, record) {
    const places = Array.isArray(record.location) ? record.location.map(str).filter(Boolean) : [];
    const country = str(record.country) || ACCENTURE_SITES[company.token] || "India";
    const location = (places.length ? places : [str(record.feedCity)]).filter(Boolean).map((place) => `${place}, ${country}`).join("; ") || country;
    const skills = [str(record.mustHaveSkills) && `Must have skills: ${str(record.mustHaveSkills)}`, str(record.goodToHaveSkills) && `Good to have skills: ${str(record.goodToHaveSkills)}`].filter(Boolean).join("\n");
    const description = [plainText(str(record.staticExtractiveSummary)), skills, str(record.yearsOfExperience), str(record.qualificationShort) && `Educational qualification: ${str(record.qualificationShort)}`].filter(Boolean).join("\n\n").slice(0, 2_000);
    return job(company, str(record.requisitionId), {
      title: str(record.title), location, url: str(record.jobDetailUrl).replace("{0}", company.token),
      updatedAt: accenturePostedAt(str(record.postedDateText)), description, remote: /remote/i.test(str(record.remoteType)),
    });
  },
  detail: (_company, current, get) => jsonLdDescription(current.url, get),
};

const infosys: ProviderSpec = {
  ats: "infosys", label: "Infosys careers", hosts: ["infosys.com", "infosysapps.com", "infosysbpm.com"], crawlPatterns: [],
  resolve(url) { return /intapgateway\.infosysapps\.com$/i.test(url.hostname) ? url.searchParams.get("sourceId") : null; },
  canonicalUrl: () => "https://career.infosys.com/joblist",
  endpoint: (token) => `https://intapgateway.infosysapps.com/careersci/search/intapjbsrch/getCareerSearchJobs?sourceId=${encodeURIComponent(token)}&searchText=ALL`,
  jobsFromBody: (body) => asRecords(body),
  providerName: (jobs) => str(jobs[0]?.company),
  payloadVersion: () => "infosys-careersearch:v1",
  normalize(company, record) {
    const created = Date.parse(`${str(record.createdOn)}+05:30`); // the gateway returns India time without a zone
    const description = ["rolesResponsibilities", "technicalRequirement", "additionalResponsibility", "preferredSkills", "educationalRequirement"].map((key) => plainText(str(record[key]))).filter(Boolean).join("\n\n").slice(0, 6_000);
    return job(company, str(record.postingId), {
      title: str(record.postingTitle), location: `${titleCase(str(record.location))}, ${str(record.country) || "India"}`,
      url: `https://career.infosys.com/jobdesc?jobReferenceCode=${encodeURIComponent(str(record.referenceCode))}&sourceId=${encodeURIComponent(str(record.sourceId))}`,
      ...(Number.isFinite(created) ? { updatedAt: iso(created) } : {}), description,
    });
  },
};

const capgemini: ProviderSpec = {
  ats: "capgemini", label: "Capgemini careers", hosts: ["capgemini.com"], crawlPatterns: [],
  resolve(url) { const site = /^\/(in-en|us-en)\//i.exec(url.pathname)?.[1]?.toLowerCase(); return /(^|\.)capgemini\.com$/i.test(url.hostname) && site ? site : null; },
  canonicalUrl: (token) => `https://www.capgemini.com/${token}/careers/join-capgemini/job-search/`,
  endpoint: (token) => `https://cg-jobstream-api.azurewebsites.net/api/job-search?page=1&size=1000&country_code=${encodeURIComponent(token)}`,
  jobsFromBody: (body) => (isRecord(body) ? asRecords(body.data) : null),
  providerName: () => "Capgemini",
  payloadVersion: () => "capgemini-jobstream:v1",
  // Capgemini's feed carries a last-updated time, not a posting date; it is the best date the employer publishes.
  normalize(company, record) {
    const ref = str(record.ref); const source = str(record.source).toLowerCase();
    return job(company, str(record.id), {
      title: str(record.title), location: `${str(record.location)}, ${str(record.country_name) || "India"}`,
      url: `https://www.capgemini.com/${company.token}/jobs/${encodeURIComponent(ref)}+${encodeURIComponent(source)}`,
      updatedAt: str(record.updated_at) || undefined, description: plainText(str(record.description_stripped) || str(record.description)).slice(0, 6_000),
    });
  },
};

/** Amazon's public job search (amazon.jobs/en/search.json; robots.txt disallows only /internal). Token is the ISO-3 country code. */
const amazon: ProviderSpec = {
  ats: "amazon", label: "Amazon jobs", hosts: ["amazon.jobs"], crawlPatterns: [],
  resolve(url) { return /(^|\.)amazon\.jobs$/i.test(url.hostname) ? (url.searchParams.get("normalized_country_code[]") ?? null) : null; },
  canonicalUrl: (token) => `https://www.amazon.jobs/en/search?normalized_country_code%5B%5D=${encodeURIComponent(token)}`,
  endpoint: (token) => `https://www.amazon.jobs/en/search.json?normalized_country_code%5B%5D=${encodeURIComponent(token)}&result_limit=100&sort=recent&offset=0`,
  jobsFromBody: (body) => (isRecord(body) ? asRecords(body.jobs) : null),
  providerName: () => "Amazon",
  payloadVersion: () => "amazon-jobs-search:v1",
  async fetchAll(token, get) {
    const records: Rec[] = [];
    for (let offset = 0; offset < 10_000; offset += 100) {
      const reply = await get(`https://www.amazon.jobs/en/search.json?normalized_country_code%5B%5D=${encodeURIComponent(token)}&result_limit=100&sort=recent&offset=${offset}`);
      const page = amazon.jobsFromBody(reply) ?? [];
      records.push(...page.map((row) => Object.fromEntries(AMAZON_FIELDS.map((key) => [key, row[key]]))));
      const total = isRecord(reply) ? Number(reply.hits) : 0;
      if (page.length < 100 || records.length >= total) break;
    }
    return records;
  },
  normalize(company, record) {
    const posted = Date.parse(`${str(record.posted_date)} 00:00:00 UTC`);
    const description = [plainText(str(record.description_short)), str(record.basic_qualifications) && `Basic qualifications:\n${plainText(str(record.basic_qualifications))}`, str(record.preferred_qualifications) && `Preferred qualifications:\n${plainText(str(record.preferred_qualifications))}`].filter(Boolean).join("\n\n").slice(0, 3_000);
    const country = str(record.country_code) === "IND" ? "India" : str(record.country_code) === "USA" ? "United States" : str(record.country_code);
    return job(company, str(record.id_icims) || str(record.id), {
      title: str(record.title), location: [str(record.city), str(record.state), country].filter(Boolean).join(", "),
      url: `https://www.amazon.jobs${str(record.job_path)}`, ...(Number.isFinite(posted) ? { updatedAt: iso(posted) } : {}), description,
    });
  },
};
const AMAZON_FIELDS = ["id", "id_icims", "title", "city", "state", "country_code", "posted_date", "job_path", "description_short", "basic_qualifications", "preferred_qualifications"];

/**
 * SAP SuccessFactors career sites (Wipro, EY, TE). Their robots.txt bars /services/, where the RSS feed and the search
 * API live, so the listing comes from /sitemap.xml: every open role in one request. Token is the site host.
 * ponytail: the sitemap has no posting date (every lastmod is the rebuild day), and title and city come from the URL
 * slug, so punctuation is lost ("Executive Finance Procurement L1"). The job page has the exact text if it matters.
 */
const SF_CITY_PREFIX = new Set(["new", "san", "santa", "los", "las", "st", "saint", "fort", "salt", "el", "la", "le", "des", "grand", "palo", "baton", "little", "north", "south", "east", "west", "port", "mount", "kuala", "sao", "são", "rio", "buenos", "hong", "abu", "tel", "ho", "navi", "greater"]);
const SF_COUNTRIES: Record<string, string> = { IND: "India", USA: "United States" };
export function successFactorsRow(loc: string): Rec | null {
  const match = /\/job\/([^/]+)\/(\d+)\/?$/.exec(loc);
  if (!match) return null;
  let slug = match[1]!; try { slug = decodeURIComponent(slug); } catch { /* keep the raw slug */ }
  const words = slug.split("-").filter(Boolean);
  // The slug is "City-Title-State-Postcode": postcode parts are digits; then one state or country code.
  let end = words.length;
  while (end > 2 && /^\d+$/.test(words[end - 1]!)) end -= 1;
  const code = end > 2 && /^[A-Z]{2,3}$/.test(words[end - 1]!) ? words[--end]! : "";
  // City is one word, or two when the first is a common prefix (New York, Navi Mumbai).
  const cityWords = end > 3 && SF_CITY_PREFIX.has(words[0]!.toLowerCase()) ? 2 : 1;
  const city = words.slice(0, cityWords).join(" ").replace(/,$/, "").replace(/^_$/, "");
  const title = words.slice(cityWords, end).join(" ").replace(/_/g, ".");
  return { id: match[2]!, title, location: [city, SF_COUNTRIES[code] ?? code].filter(Boolean).join(", "), url: loc };
}
const successfactors: ProviderSpec = {
  ats: "successfactors", label: "SAP SuccessFactors", hosts: [], crawlPatterns: [],
  resolve: () => null, // employer-owned hosts: entries are added by hand, after a terms check
  canonicalUrl: (token) => `https://${token}/search/`,
  endpoint: (token) => `https://${token}/sitemap.xml`,
  bodyFormat: "text",
  jobsFromBody: (body) => (typeof body === "string" && /<urlset/i.test(body) ? [...body.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, loc]) => successFactorsRow(loc!.replace(/&amp;/g, "&"))).filter((row): row is Rec => row !== null) : null),
  providerName: () => "",
  payloadVersion: () => "successfactors-sitemap:v1",
  normalize: (company, row) => job(company, str(row.id), { title: str(row.title), location: str(row.location), url: str(row.url), description: "" }),
};

/**
 * Eightfold career sites (Microsoft, Qualcomm, Worley, Ascendion). robots.txt on these hosts allows /api/pcsx, the
 * search the site itself calls. Token is "host|domain". It pages ten at a time, so only India and the US are read.
 */
const EIGHTFOLD_COUNTRIES = ["India", "United States"];
const eightfoldPaceMs = () => Number(process.env.EIGHTFOLD_PACE_MS ?? 1_500); // tests set 0
const COUNTRY_CODES: Record<string, string> = { IN: "India", US: "United States" };
const eightfoldSearch = (token: string, location: string, start: number) => { const [host, domain] = token.split("|"); return `https://${host}/api/pcsx/search?domain=${encodeURIComponent(domain ?? "")}&query=&location=${encodeURIComponent(location)}&start=${start}&num=10`; };
const eightfold: ProviderSpec = {
  ats: "eightfold", label: "Eightfold", hosts: ["eightfold.ai"], crawlPatterns: [],
  resolve: () => null, // employer-owned hosts: entries are added by hand, after a terms check
  canonicalUrl: (token) => `https://${token.split("|")[0]}/careers?domain=${token.split("|")[1] ?? ""}`,
  endpoint: (token) => eightfoldSearch(token, "India", 0),
  jobsFromBody: (body) => (isRecord(body) && isRecord(body.data) ? asRecords(body.data.positions) : null),
  providerName: () => "",
  payloadVersion: () => "eightfold-pcsx:v1",
  async fetchAll(token, get) {
    const seen = new Map<string, Rec>();
    let first = true;
    for (const location of EIGHTFOLD_COUNTRIES) for (let start = 0; start < 3_000; start += 10) {
      // Eightfold answers 429 to a quick run of pages from one address; a steady pace keeps every page.
      if (!first) await new Promise((resolve) => setTimeout(resolve, eightfoldPaceMs()));
      first = false;
      const body = await get(eightfoldSearch(token, location, start));
      const page = eightfold.jobsFromBody(body) ?? [];
      for (const row of page) seen.set(str(row.id), row);
      const total = isRecord(body) && isRecord(body.data) ? Number(body.data.count) : 0;
      if (page.length < 10 || start + 10 >= total) break;
    }
    return [...seen.values()];
  },
  normalize(company, row) {
    const places = Array.isArray(row.locations) ? row.locations.map(String) : [];
    const countries = (Array.isArray(row.standardizedLocations) ? row.standardizedLocations.map(String) : []).map((code) => COUNTRY_CODES[code] ?? "").filter(Boolean);
    const text = places.join("; ");
    // Eightfold gives the country as a code apart from the label; append it when the label does not name it.
    const location = [text, ...countries.filter((name) => !text.includes(name))].filter(Boolean).join(", ");
    const posted = Number(row.postedTs);
    return job(company, str(row.id), {
      title: str(row.name), location, url: `https://${company.token.split("|")[0]}${str(row.positionUrl)}`,
      ...(posted > 0 ? { updatedAt: iso(posted * 1000) } : {}), description: "", remote: /remote/i.test(str(row.workLocationOption)),
    });
  },
};

export const PORTALS: ProviderSpec[] = [accenture, infosys, capgemini, amazon, successfactors, eightfold];
