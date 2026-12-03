// Writes data/cities.json, the places the live map can put a dot on, from two Natural Earth 1:10m files
// (public domain), downloaded by hand:
//
//   curl -LO https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_populated_places_simple.geojson
//   curl -LO https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_admin_1_states_provinces.geojson
//   node scripts/cities.mjs ne_10m_populated_places_simple.geojson ne_10m_admin_1_states_provinces.geojson
//
// Every populated place with its state or province where Natural Earth names one, and the label point of
// every state and province, by the ISO 3166-2 code a visit's region is kept in. A visitor in a town not on
// the list gets a dot in the middle of their state or province, and only one whose region is unknown too
// gets the middle of their country. Positions are longitude and latitude to two decimals, about a kilometre.
import countries from "i18n-iso-countries";
import { readFileSync, writeFileSync } from "node:fs";
import { placeKey } from "./world.mjs";

const [placesFile, regionsFile] = process.argv.slice(2);
const read = (file) => JSON.parse(readFileSync(file, "utf8")).features.map((f) => f.properties);
const round = (n) => Math.round(n * 100) / 100;
// Natural Earth names a few places with a long dash, which this repository spells as a hyphen.
const longDash = new RegExp("[\\u2013\\u2014]", "g");

// Each state's or province's code by its country and name, so a place can carry its own, and two places that
// share a name, such as Portland in Maine and in Oregon, can be told apart.
const regionRows = read(regionsFile);
const regionCode = new Map();
for (const r of regionRows) {
  if (!/^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(r.iso_3166_2 ?? "")) continue;
  for (const name of [r.name, r.name_en, r.gn_name, r.woe_name].filter(Boolean)) {
    regionCode.set(`${r.iso_3166_2.slice(0, 2)}|${placeKey(String(name))}`, r.iso_3166_2);
  }
}

const places = [];
for (const p of read(placesFile)) {
  // Natural Earth leaves the two-letter code out for a few countries (France, Norway); the three-letter one is there.
  const code = /^[A-Z]{2}$/.test(p.iso_a2) ? p.iso_a2 : countries.alpha3ToAlpha2(p.adm0_a3) ?? "";
  if (!code) continue;
  const region = p.adm1name ? regionCode.get(`${code}|${placeKey(String(p.adm1name))}`) ?? "" : "";
  places.push([code, String(p.name).replace(longDash, "-"), round(p.longitude), round(p.latitude), p.pop_max ?? 0, region]);
}
// The biggest first, so where two places in a country share a name, the country's dot goes to the bigger one.
places.sort((a, b) => b[4] - a[4] || a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));

const regions = [];
for (const r of regionRows) {
  if (!/^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(r.iso_3166_2 ?? "") || !Number.isFinite(r.latitude)) continue;
  regions.push([r.iso_3166_2, round(r.longitude), round(r.latitude)]);
}
regions.sort((a, b) => a[0].localeCompare(b[0]));

const out = {
  source: "Natural Earth 1:10m populated places and admin-1 states and provinces (public domain). Written by scripts/cities.mjs.",
  places: places.map(([code, name, lon, lat, , region]) => [code, name, lon, lat, region]),
  regions,
};
writeFileSync(new URL("../data/cities.json", import.meta.url), `${JSON.stringify(out).replace(/\],\[/g, "],\n[")}\n`);
console.log(`cities: ${places.length} places, ${places.filter((p) => p[5]).length} with their region, ${regions.length} regions`);
