import type { Job } from "./types.ts";

const INDIA_PLACES = [
  "india", "bharat",
  "andhra pradesh", "arunachal pradesh", "assam", "bihar", "chhattisgarh", "goa", "gujarat",
  "haryana", "himachal pradesh", "jharkhand", "karnataka", "kerala", "madhya pradesh", "maharashtra",
  "manipur", "meghalaya", "mizoram", "nagaland", "odisha", "orissa", "punjab", "rajasthan", "sikkim",
  "tamil nadu", "telangana", "tripura", "uttar pradesh", "uttarakhand", "west bengal",
  "andaman", "chandigarh", "dadra", "daman", "delhi", "jammu", "kashmir", "ladakh", "lakshadweep", "puducherry",
  "bengaluru", "bangalore", "hyderabad", "pune", "chennai", "mumbai", "gurugram", "gurgaon", "noida",
  "kolkata", "ahmedabad", "kochi", "cochin", "jaipur", "coimbatore", "indore", "thiruvananthapuram",
  "mysuru", "mysore", "bhubaneswar", "lucknow", "nagpur", "visakhapatnam", "vizag", "vadodara", "surat",
];

const INDIA_PATTERN = new RegExp(`\\b(${INDIA_PLACES.map(escapeRegExp).join("|")})\\b`, "i");
const INDIA_INCLUSIVE_REGION_PATTERN = /\b(apac|asia|asia[ -]pacific|worldwide|anywhere|global)\b/i;
const INDIA_EXCLUSION_PATTERN = /\b(not available|unavailable|excluding|except|cannot hire|can't hire|unable to hire|do not hire|does not hire)\b.{0,80}\b(india|apac|asia)\b|\b(india|apac|asia)\b.{0,40}\b(excluded|not eligible|not supported)\b/i;
const INDIA_ELIGIBILITY_PATTERN = /\b(remote (?:in|from)|available (?:in|to)|open to|hiring (?:in|from)|candidates? (?:in|from)|applicants? (?:in|from)|based in)\b.{0,80}\b(india|apac|asia)\b|\bwork (?:in|from)\s+(?:anywhere\s+in\s+)?(?:india|apac|asia)\b|\b(india|apac|asia)\b.{0,40}\b(remote|candidates?|applicants?|eligible|hiring)\b/i;

export function normalizeLocation(value: string): string {
  const aliases: Record<string, string> = {
    bangalore: "bengaluru",
    gurgaon: "gurugram",
    bombay: "mumbai",
    calcutta: "kolkata",
    madras: "chennai",
    mysore: "mysuru",
    orissa: "odisha",
  };
  return value.trim().toLocaleLowerCase().replace(/\b(bangalore|gurgaon|bombay|calcutta|madras|mysore|orissa)\b/g, (name) => aliases[name] ?? name);
}

export function isExplicitlyIndiaEligible(job: Job): boolean {
  if (job.remote && INDIA_EXCLUSION_PATTERN.test(`${job.location}\n${job.description}`)) return false;
  if (INDIA_PATTERN.test(job.location)) return true;
  if (!job.remote) return false;
  return INDIA_INCLUSIVE_REGION_PATTERN.test(job.location) || INDIA_ELIGIBILITY_PATTERN.test(job.description);
}

const DACH = new Set(["DE", "AT", "CH"]);
const DACH_TITLE = /\((?:[mwfdx]\s*[\/|,]\s*){1,3}[mwfdx]\)|\(gn\)|\(all genders?\)/i;
const NAMED_US_OR_INDIA = /\b(united states|usa|india)\b/i;

export function classifyJob(job: Job): Job {
  const workMode = inferWorkMode(job.location, job.workMode);
  const evidence = `${job.location}\n${job.description}`;
  const excludedCountries = detectExcludedCountries(evidence);
  let eligibleCountries = detectCountries(job.location);
  // "(m/w/d)" titles are German-language law (Germany, Austria, Switzerland): "Munich, DE" with one is Germany, not
  // Delaware (753 live roles, 28 Dec 2026). A DACH country already read stays; a US or India read from a bare code goes.
  if (DACH_TITLE.test(job.title) && eligibleCountries.some((code) => code === "US" || code === "IN") && !NAMED_US_OR_INDIA.test(job.location)) {
    eligibleCountries = eligibleCountries.filter((code) => code !== "US" && code !== "IN");
    if (!eligibleCountries.some((code) => DACH.has(code))) eligibleCountries.push("DE");
  }
  if (workMode === "remote") eligibleCountries.push(...detectEligibleCountries(job.description));
  const uniqueEligibleCountries = [...new Set(eligibleCountries)].filter((code) => !excludedCountries.includes(code));
  const eligibleRegions = workMode === "remote" ? detectRegions(job.location, job.description) : [];
  const withMode = { ...job, remote: workMode === "remote", workMode };
  const indiaLocation = INDIA_PATTERN.test(job.location);
  const indiaDescription = workMode === "remote" && INDIA_ELIGIBILITY_PATTERN.test(job.description);
  if ((indiaLocation || indiaDescription) && !excludedCountries.includes("IN") && !uniqueEligibleCountries.includes("IN")) uniqueEligibleCountries.push("IN");
  return {
    ...withMode,
    eligibleCountries: uniqueEligibleCountries.sort(),
    excludedCountries,
    eligibleRegions,
    eligibilityConfidence: uniqueEligibleCountries.length > 0 ? "explicit" : eligibleRegions.length > 0 ? "inferred" : "unknown",
  };
}

export function isEligibleForCountry(job: Job, country: string): boolean {
  const code = country.toUpperCase();
  if (job.excludedCountries.includes(code)) return false;
  if (job.eligibleCountries.includes(code)) return true;
  if (job.eligibleRegions.includes("worldwide")) return true;
  return job.eligibleRegions.some((region) => regionIncludes(region, code));
}

function detectExcludedCountries(value: string): string[] {
  const excluded: string[] = [];
  for (const rule of countryRules()) {
    if (rule.exclusion.test(value)) excluded.push(rule.code);
  }
  return excluded.sort();
}

function inferWorkMode(location: string, supplied: Job["workMode"]): Job["workMode"] {
  if (supplied !== "unknown") return supplied;
  if (/\bremote\b/i.test(location)) return "remote";
  if (/\bhybrid\b/i.test(location)) return "hybrid";
  if (/\b(on[ -]?site|office[ -]?based)\b/i.test(location)) return "onsite";
  return "unknown";
}

function detectRegions(location: string, description: string): string[] {
  const regions: Array<[string, RegExp]> = [
    ["worldwide", /\b(worldwide|anywhere|global)\b/i],
    ["APAC", /\b(APAC|Asia[ -]Pacific)\b/i],
    ["Asia", /\bAsia\b/i],
    ["EMEA", /\bEMEA\b/i],
    ["LATAM", /\b(LATAM|Latin America)\b/i],
  ];
  const fromLocation = regions.filter(([, pattern]) => pattern.test(location)).map(([name]) => name);
  const eligibilityPhrase = /\b(open to|hiring (?:in|from|across)|(?:candidates?|applicants?) (?:in|from|across)|eligible (?:in|for|across)|work from|available (?:in|to))\b.{0,60}\b(worldwide|anywhere|global|APAC|Asia[ -]Pacific|Asia|EMEA|LATAM|Latin America)\b/gi;
  const fromDescription: string[] = [];
  for (const match of description.matchAll(eligibilityPhrase)) {
    const value = match[2] ?? "";
    const region = regions.find(([, pattern]) => pattern.test(value))?.[0];
    if (region) fromDescription.push(region);
  }
  return [...new Set([...fromLocation, ...fromDescription])];
}

/** US state and district postal codes. Many collide with ISO country codes (IN, CA, DE, CO, GA, ID, IL, LA, MA, MD, MO, MT, NE, PA, SC, SD, TN, VA). */
const US_STATE_CODES = new Set(["AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "FL", "GA", "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY", "DC"]);
const US_CITY_STATE = /,\s*([A-Z]{2})(?=\s*(?:$|,|\d{5}|\(|\/|-))/g;
/** Workday's "ST-CITY, street" and "ST - City" shapes, e.g. "IN-INDIANAPOLIS, 220 VIRGINIA AVE" or "IN - Indianapolis". */
const US_STATE_PREFIX = /^([A-Z]{2})\s*-\s*(?=[A-Za-z])/;
/**
 * Workday also writes the country in front of the state: "US-IN-FT WAYNE-150A ~ 1010 Production Rd".
 * US_STATE_PREFIX reads the leading "US" as the state, finds it is not one, and gives up, so Fort Wayne
 * was filed under India on the strength of a bare "IN" further along the string.
 */
const US_COUNTRY_STATE_PREFIX = /^US\s*-\s*([A-Z]{2})\s*-\s*(?=[A-Za-z0-9])/;

/**
 * US places written without a country or a two-letter state: "Springfield, Massachusetts", "San Francisco", "New York
 * City". About 44,000 live roles (Dec 2026) carried no country at all because of this, so no US search could find them.
 * Georgia is left out (a country too); the metros are ones no other country shares a name with (San Jose is
 * Costa Rica's capital, Birmingham and Cambridge are British).
 */
const US_STATE_NAMES = /\b(Jersey City|Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming)\b/g;
const US_METROS = /\b(San Francisco|SF Bay Area|Bay Area|Silicon Valley|New York City|NYC|Brooklyn|Manhattan|Boston|Seattle|Chicago|Los Angeles|San Diego|Palo Alto|Mountain View|Sunnyvale|Menlo Park|Redwood City|Santa Clara|Cupertino|Austin|Denver|Atlanta|Philadelphia|Pittsburgh|Miami|Dallas|Houston|Phoenix|Salt Lake City|Nashville|Raleigh|Minneapolis|Detroit)\b/i;

/**
 * First-level regions of countries whose ISO code is also a US state code, for "City, Region, XX" strings. "Hamburg,
 * Hamburg, DE" and "Toronto, Ontario, CA" were filed under the US (Delaware, California): about 3,900 live roles,
 * 28 Dec 2026. US three-part strings put a city or county in the middle ("Concord, Charlotte, NC"), never these.
 * ponytail: the four codes with volume; add Israel (IL), Morocco (MA) and the rest when they show up in live data.
 */
const FOREIGN_REGIONS: Record<string, Set<string>> = Object.fromEntries(Object.entries({
  DE: "baden-wurttemberg|bayern|bavaria|berlin|brandenburg|bremen|hamburg|hessen|hesse|mecklenburg-vorpommern|mecklenburg-western pomerania|niedersachsen|lower saxony|nordrhein-westfalen|north rhine-westphalia|rheinland-pfalz|rhineland-palatinate|saarland|sachsen|saxony|sachsen-anhalt|saxony-anhalt|schleswig-holstein|thuringen|thuringia",
  CA: "ontario|quebec|british columbia|colombie-britannique|alberta|manitoba|saskatchewan|nova scotia|nouvelle-ecosse|new brunswick|nouveau-brunswick|nouveau brunswick|newfoundland and labrador|terre-neuve-et-labrador|prince edward island|ile-du-prince-edouard|northwest territories|yukon|nunavut",
  CO: "antioquia|distrito capital de bogota|bogota d.c.|bogota dc|bogota|cundinamarca|valle del cauca|atlantico|santander|norte de santander|bolivar|risaralda|caldas|quindio|tolima|huila|boyaca|narino|cordoba|magdalena|cauca|meta|cesar|sucre|la guajira|casanare",
  ID: "jakarta|dki jakarta|jakarta raya|jawa barat|west java|jawa tengah|central java|jawa timur|east java|banten|bali|yogyakarta|di yogyakarta|sumatera utara|north sumatra|riau|kepulauan riau|riau islands|kalimantan timur|east kalimantan|sulawesi selatan|south sulawesi",
}).map(([code, names]) => [code, new Set(names.split("|"))]));
const REGION_THEN_CODE = /,\s*([^,]+?)\s*,\s*([A-Z]{2})\s*$/;
function foreignRegionCountry(location: string): string | undefined {
  const match = REGION_THEN_CODE.exec(location);
  if (!match) return undefined;
  const region = match[1]!.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  return FOREIGN_REGIONS[match[2]!]?.has(region) ? match[2] : undefined;
}

function detectCountries(location: string): string[] {
  const foreign = foreignRegionCountry(location);
  if (foreign) return [foreign];
  const byName: string[] = [];
  const byCode: string[] = [];
  // "New Mexico", "New Jersey" and Jersey City are American, not Mexico and Jersey: country names are read with them taken out.
  const withoutStates = location.replace(US_STATE_NAMES, " ");
  const namesUsState = withoutStates !== location;
  for (const rule of countryRules()) {
    if (rule.location.test(withoutStates)) byName.push(rule.code);
    else if (rule.codeLocation.test(location)) byCode.push(rule.code);
  }
  // "Indianapolis, IN" is Indiana, not India: a bare code in the US "City, ST" position is a state unless a country name
  // or a known Indian place says otherwise.
  // Case matters: "Berlin, de" is a lowercase country code, "Gary, IN" is a state.
  const prefix = US_COUNTRY_STATE_PREFIX.exec(location)?.[1] ?? US_STATE_PREFIX.exec(location)?.[1];
  const stateCodes = [...[...location.matchAll(US_CITY_STATE)].map((match) => match[1]!), ...(prefix ? [prefix] : [])].filter((code) => US_STATE_CODES.has(code));
  if (stateCodes.length && byName.length === 0 && !INDIA_PATTERN.test(location)) {
    return [...new Set(["US", ...byCode.filter((code) => !US_STATE_CODES.has(code))])];
  }
  if (byName.includes("US")) return [...new Set([...byName, ...byCode.filter((code) => !US_STATE_CODES.has(code))])];
  // "Hyderabad, TG, India": a bare code next to a named India is an Indian state (TG Telangana, KA Karnataka), not Togo or Kazakhstan.
  if (byName.includes("IN") || INDIA_PATTERN.test(location)) return [...new Set([...byName, ...byCode.filter((code) => !INDIA_STATE_CODES.has(code))])];
  if (byName.length === 0 && byCode.length === 0 && (namesUsState || US_METROS.test(location))) return ["US"];
  // "US Remote", "Remote US", "US Based - Remote", "US TX Remote": a bare US token beside a remote/HQ word or a state
  // code is the country; 2,519 live roles like these had none (30 Dec). "US Hwy 27" and "US 60" are roads, not this.
  const unroaded = location.replace(US_ROAD, " ");
  if (byName.length === 0 && byCode.length === 0 && US_TOKEN.test(unroaded) && !/\boutside\s+(?:of\s+)?(?:the\s+)?U\.?S\b/i.test(unroaded)
      && (US_TOKEN_CONTEXT.test(unroaded) || [...unroaded.matchAll(/\b([A-Z]{2})\b/g)].some((match) => match[1] !== "US" && US_STATE_CODES.has(match[1]!)))) return ["US"];
  return [...new Set([...byName, ...byCode])];
}

// Case-sensitive: "us" is a word. A road ("US Hwy 27", "US-95") is taken out first.
const US_TOKEN = /(?<![A-Za-z.])(?:US|U\.S\.(?:A\.?)?|USA)(?![A-Za-z])(?!\s*-?\s*\d)/;
const US_ROAD = /\bU\.?S\.?\s*(?:hwy|highway|route|rte|rt)\b\.?/gi;
const US_TOKEN_CONTEXT = /\b(?:remote|virtual|telecommut\w*|anywhere|hq|headquarters|based|nationwide|territory|field|timezones?)\b/i;

const INDIA_STATE_CODES = new Set(["AP", "AR", "AS", "BR", "CG", "CT", "GA", "GJ", "HR", "HP", "JH", "KA", "KL", "MP", "MH", "MN", "ML", "MZ", "NL", "OD", "OR", "PB", "RJ", "SK", "TN", "TG", "TS", "TR", "UP", "UK", "UT", "WB", "AN", "CH", "DN", "DD", "DL", "JK", "LA", "LD", "PY"]);

function detectEligibleCountries(description: string): string[] {
  const matches: string[] = [];
  for (const rule of countryRules()) {
    if (rule.eligibility.test(description)) matches.push(rule.code);
  }
  if (descriptionEligibilityPattern("\\bGeorgia\\b").test(description)) matches.push("GE");
  return matches;
}

/** Codes the CLDR region table resolves to a name but that are not current ISO 3166-1 countries: deprecated aliases (DD = Germany, UK = United Kingdom) and non-country groupings. */
const NON_COUNTRY_CODES = new Set(["AC", "AN", "BU", "CP", "CS", "CT", "DD", "DG", "DY", "EA", "EU", "EZ", "FQ", "FX", "HV", "IC", "JT", "MI", "NH", "NQ", "NT", "PC", "PU", "PZ", "QO", "RH", "SU", "TA", "TP", "UK", "UN", "VD", "WK", "XA", "XB", "XK", "YD", "YU", "ZR", "ZZ"]);

let cachedCountryNames: Array<[string, string]> | undefined;
function countryNames(): Array<[string, string]> {
  if (cachedCountryNames) return cachedCountryNames;
  const display = new Intl.DisplayNames(["en"], { type: "region" });
  const names: Array<[string, string]> = [];
  for (let first = 65; first <= 90; first += 1) {
    for (let second = 65; second <= 90; second += 1) {
      const code = String.fromCharCode(first, second);
      if (NON_COUNTRY_CODES.has(code)) continue;
      const name = display.of(code);
      if (name && name !== code && !name.startsWith("Unknown Region")) names.push([code, name]);
    }
  }
  cachedCountryNames = names;
  return names;
}

let cachedCountryMatchers: Array<[string, string]> | undefined;
function countryMatchers(): Array<[string, string]> {
  if (cachedCountryMatchers) return cachedCountryMatchers;
  const aliases: Record<string, string[]> = { US: ["United States", "USA", "U\\.S\\.A\\.?", "U\\.S\\.?"], GB: ["United Kingdom", "UK", "U\\.K\\.?"], AE: ["United Arab Emirates", "UAE"] };
  cachedCountryMatchers = countryNames().map(([code, name]) => {
    if (code === "GE") return [code, "(?:\\b(?:Tbilisi|Batumi|Kutaisi|Rustavi|Gori|Zugdidi),?\\s+Georgia\\b|^Georgia$|\\bGeorgia,?\\s+(?:Country|Europe)\\b)"];
    const names = [name, ...(aliases[code] ?? [])];
    return [code, names.length ? `\\b(?:${names.map(escapeRegExpUnlessPattern).join("|")})\\b` : "(?!)"];
  });
  return cachedCountryMatchers;
}

interface CountryRule { code: string; location: RegExp; codeLocation: RegExp; exclusion: RegExp; eligibility: RegExp }
/** "Work in tandem with our India team" describes colleagues, not an applicant's work location. */
function descriptionEligibilityPattern(country: string): RegExp {
  return new RegExp(`\\b(open to|hiring|candidates?|applicants?|eligible|remote (?:in|from)|based in|available (?:in|to))\\b.{0,80}(?:${country})|\\bwork (?:in|from)\\s+(?:anywhere\\s+in\\s+)?(?:${country})`, "i");
}
let cachedCountryRules: CountryRule[] | undefined;
function countryRules(): CountryRule[] {
  if (cachedCountryRules) return cachedCountryRules;
  cachedCountryRules = countryMatchers().map(([code, country]) => { const codeAlt = code === "GB" ? "GB|UK" : code; return {
    code,
    location: new RegExp(country, "i"),
    // A code glued between two hyphenated words is part of a place name, not a country: Barrow-In-Furness is not
    // India, Saint-Martin-De-Ré not Germany. "IN - Pune", "Pune-IN" and "IN-Pune" still read as codes.
    codeLocation: new RegExp(`(?:^|[,(/-]\\s*)(?!(?<=\\p{L}-)(?:${codeAlt})-\\p{L})(?:${codeAlt})(?=\\s*(?:$|[,)/-]))`, "iu"),
    exclusion: new RegExp(`\\b(not available|unavailable|excluding|except|cannot hire|can't hire|unable to hire|do not hire|does not hire)\\b.{0,80}(?:${country})|(?:${country}).{0,40}\\b(excluded|not eligible|not supported)\\b`, "i"),
    eligibility: descriptionEligibilityPattern(country),
  }; });
  return cachedCountryRules;
}

function regionIncludes(region: string, code: string): boolean {
  if (region === "worldwide") return true;
  const groups: Record<string, string> = {
    APAC: "AU BN CN FJ HK ID IN JP KH KR LA MM MN MO MY NP NZ PH PK SG TH TW VN",
    Asia: "AE AF AM AZ BD BH BN BT CN CY GE HK ID IL IN IQ IR JO JP KG KH KP KR KW KZ LA LB LK MM MN MO MV MY NP OM PH PK PS QA SA SG SY TH TJ TL TM TR TW UZ VN YE",
    EMEA: "AD AE AF AL AM AO AT AZ BA BE BF BG BH BI BJ BW BY CD CF CG CH CI CM CV CY CZ DE DJ DK DZ EE EG ER ES ET FI FR GA GB GE GH GM GN GQ GR GW HR HU IE IL IQ IR IS IT JO KE KG KM KW KZ LB LI LR LS LT LU LV LY MA MC MD ME MG MK ML MR MT MU MW MZ NA NE NG NL NO OM PL PS PT QA RO RS RU RW SA SC SD SE SI SK SL SM SN SO SS ST SY SZ TD TG TJ TM TN TR TZ UA UG UZ VA YE ZA ZM ZW",
    LATAM: "AR BO BR BZ CL CO CR CU DO EC GT GY HN HT MX NI PA PE PR PY SR SV UY VE",
  };
  return (` ${groups[region] ?? ""} `).includes(` ${code} `);
}

function escapeRegExpUnlessPattern(value: string): string {
  return value.includes("\\") ? value : escapeRegExp(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
