// Builds plugins/navigation/data/cities.tsv from the GeoNames dumps (CC BY 4.0, https://www.geonames.org/).
//
//   https://download.geonames.org/export/dump/cities15000.zip       (unzip to cities15000.txt)
//   https://download.geonames.org/export/dump/admin1CodesASCII.txt
//   https://download.geonames.org/export/dump/alternateNamesV2.zip  (unzip to alternateNamesV2.txt, ~200 MB zipped)
//
//   node scripts/navigation-cities.mjs cities15000.txt admin1CodesASCII.txt alternateNamesV2.txt plugins/navigation/data/cities.tsv
//
// Keeps populated places of 100,000 people or more, with their state or province and up to a dozen
// Latin-script names in the most used languages ("Cologne" and "Köln", "Munich" and "München"), so
// common city pairs need no geocoder. One line per city: geonameid, name, latitude, longitude, country
// code, state, population, other names separated by "|".
import { createReadStream, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [citiesFile, admin1File, alternatesFile, outFile] = process.argv.slice(2);
if (!citiesFile || !admin1File || !alternatesFile || !outFile) {
  console.error("usage: node scripts/navigation-cities.mjs cities15000.txt admin1CodesASCII.txt alternateNamesV2.txt out.tsv");
  process.exit(1);
}

const MIN_POPULATION = 100_000;
const MAX_NAMES = 12;
// Historical, abandoned and destroyed places.
const SKIP_CODES = new Set(["PPLH", "PPLQ", "PPLW", "PPLCH"]);
// Languages whose names people are likely to type here, most likely first. "" is a name with no language,
// usually the local one.
const LANGUAGES = ["en", "", "de", "fr", "it", "es", "pt", "nl", "pl", "sv", "da", "nb", "no", "fi", "cs", "sk", "ro", "hu", "tr", "id", "ca", "hr", "sl", "et", "lv", "lt"];
const LATIN = /^[\p{Script=Latin}][\p{Script=Latin}\p{M} .'’-]*$/u;

const fold = (text) =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/['’.]/g, "")
    .replace(/[-\s]+/g, " ")
    .trim();
const clean = (text) => text.replace(/[\t\n|]/g, " ").trim();

const admin1 = new Map(
  readFileSync(admin1File, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t"))
    .map(([code, name]) => [code, name]),
);

const cities = new Map();
for (const line of readFileSync(citiesFile, "utf8").split("\n")) {
  const f = line.split("\t");
  if (f.length < 19) continue;
  const [id, name, ascii, , lat, lon, featureClass, featureCode, cc, , adminCode] = f;
  const population = Number(f[14]);
  if (featureClass !== "P" || SKIP_CODES.has(featureCode) || !(population >= MIN_POPULATION)) continue;
  cities.set(id, { id, name: clean(name), ascii: clean(ascii), lat, lon, cc, state: admin1.get(`${cc}.${adminCode}`) ?? "", population, names: [] });
}

const lines = createInterface({ input: createReadStream(alternatesFile, "utf8"), crlfDelay: Infinity });
for await (const line of lines) {
  const [, id, lang, name, preferred, , colloquial, historic] = line.split("\t");
  const city = cities.get(id);
  if (!city || colloquial === "1" || historic === "1") continue;
  const rank = LANGUAGES.indexOf(lang ?? "");
  const text = clean(name ?? "");
  if (rank < 0 || !text || text.length > 40 || !LATIN.test(text)) continue;
  city.names.push({ text, rank: rank * 2 - (preferred === "1" ? 1 : 0) });
}

const rows = [...cities.values()]
  .sort((a, b) => b.population - a.population)
  .map((city) => {
    const seen = new Set([fold(city.name)]);
    const names = [];
    for (const { text } of [{ text: city.ascii }, ...city.names.sort((a, b) => a.rank - b.rank)]) {
      const key = fold(text);
      if (key.length < 3 || seen.has(key)) continue;
      seen.add(key);
      names.push(text);
      if (names.length >= MAX_NAMES) break;
    }
    return [city.id, city.name, Number(city.lat).toFixed(4), Number(city.lon).toFixed(4), city.cc, clean(city.state), city.population, names.join("|")];
  });
const header = "# Cities of 100,000 people or more, from GeoNames (https://www.geonames.org/), CC BY 4.0. Built by scripts/navigation-cities.mjs.\n";
writeFileSync(outFile, header + rows.map((row) => row.join("\t")).join("\n") + "\n");
console.log(`${rows.length} cities`);
