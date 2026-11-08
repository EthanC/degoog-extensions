// Builds plugins/navigation/data/airports.tsv from OurAirports (public domain, https://ourairports.com/data/).
//
//   https://davidmegginson.github.io/ourairports-data/airports.csv
//   https://davidmegginson.github.io/ourairports-data/regions.csv
//
//   node scripts/navigation-airports.mjs airports.csv regions.csv plugins/navigation/data/airports.tsv
//
// Keeps large and medium airports with scheduled passenger service and an IATA code, so "Chicago to LAX"
// finds the airport without a geocoder and three capital letters that no such airport has ("ABC to XYZ")
// are not read as one. One line per airport: IATA code, name, latitude, longitude, country code, state or
// province, city.
import { readFileSync, writeFileSync } from "node:fs";

const [airportsFile, regionsFile, outFile] = process.argv.slice(2);
if (!airportsFile || !regionsFile || !outFile) {
  console.error("usage: node scripts/navigation-airports.mjs airports.csv regions.csv out.tsv");
  process.exit(1);
}

const TYPES = new Set(["large_airport", "medium_airport"]);

/** Rows of a CSV file with quoted fields, as objects keyed by the header. */
const readCsv = (file) => {
  const parse = (line) => {
    const fields = [];
    let field = "";
    let quoted = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (quoted) {
        if (ch !== '"') field += ch;
        else if (line[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else if (ch === '"') quoted = true;
      else if (ch === ",") {
        fields.push(field);
        field = "";
      } else field += ch;
    }
    fields.push(field);
    return fields;
  };
  const [head, ...lines] = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
  const keys = parse(head);
  return lines.map((line) => Object.fromEntries(parse(line).map((value, i) => [keys[i], value])));
};

const clean = (text) => String(text ?? "").replace(/[\t\n|]/g, " ").replace(/\s+/g, " ").trim();

const regions = new Map(
  readCsv(regionsFile)
    .filter((region) => !/unassigned/i.test(region.name))
    // "Madrid (community)" is shown as "Madrid".
    .map((region) => [region.code, clean(region.name).replace(/\s*\([^)]*\)$/, "")]),
);

const airports = new Map();
for (const row of readCsv(airportsFile)) {
  const code = row.iata_code;
  if (!/^[A-Z]{3}$/.test(code) || row.scheduled_service !== "yes" || !TYPES.has(row.type)) continue;
  const lat = Number(row.latitude_deg);
  const lon = Number(row.longitude_deg);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
  // A code used twice keeps the larger airport.
  const known = airports.get(code);
  if (known && known.type === "large_airport") continue;
  airports.set(code, { code, type: row.type, name: clean(row.name), lat, lon, cc: row.iso_country, state: regions.get(row.iso_region) ?? "", city: clean(row.municipality) });
}

const rows = [...airports.values()]
  .sort((a, b) => a.code.localeCompare(b.code))
  .map((a) => [a.code, a.name, a.lat.toFixed(4), a.lon.toFixed(4), a.cc, a.state, a.city]);
const header = "# Airports with scheduled service, from OurAirports (https://ourairports.com/data/), public domain. Built by scripts/navigation-airports.mjs.\n";
writeFileSync(outFile, header + rows.map((row) => row.join("\t")).join("\n") + "\n");
console.log(`${rows.length} airports`);
