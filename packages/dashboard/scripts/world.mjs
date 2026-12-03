// The world map's shapes, projected once at build time so the dashboard
// ships plain SVG paths keyed by country code and needs no map library.
// Natural Earth 1:110m (public domain) through world-atlas, Equal Earth.
import { geoEqualEarth, geoPath } from "d3-geo";
import countries from "i18n-iso-countries";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { feature } from "topojson-client";

const require = createRequire(import.meta.url);
/**
 * A place's name as the live map looks it up: without accents, in lower case, with anything but letters and
 * digits as single spaces, so "São Paulo" from one lookup and "Sao Paulo" from another find the same dot.
 * The dashboard's map.tsx does the same.
 */
export function placeKey(name) {
  return name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export const WIDTH = 960;
export const HEIGHT = 470;

/** The land, without Antarctica, which takes a fifth of the map and gets no visitors, and the projection that fits it. */
function projected() {
  const topo = require("world-atlas/countries-110m.json");
  const land = feature(topo, topo.objects.countries);
  land.features = land.features.filter((f) => f.id !== "010");
  return { land, projection: geoEqualEarth().fitExtent([[4, 4], [WIDTH - 4, HEIGHT - 4]], land) };
}

export function world() {
  const { land, projection } = projected();
  const path = geoPath(projection).digits(1);
  const shapes = land.features
    .map((f) => ({ id: f.id ? countries.numericToAlpha2(f.id) ?? "" : "", d: path(f) ?? "" }))
    .filter((s) => s.d);
  // Where each country's dot goes on the live map: the middle of its largest piece of land, so France's
  // sits in France rather than out at sea between it and French Guiana.
  const centres = {};
  for (const f of land.features) {
    const id = f.id ? countries.numericToAlpha2(f.id) : "";
    if (!id) continue;
    const parts = f.geometry.type === "MultiPolygon" ? f.geometry.coordinates.map((c) => ({ type: "Polygon", coordinates: c })) : [f.geometry];
    const largest = parts.reduce((a, b) => (path.area(b) > path.area(a) ? b : a));
    const [x, y] = path.centroid(largest);
    if (Number.isFinite(x) && Number.isFinite(y)) centres[id] = [Math.round(x * 10) / 10, Math.round(y * 10) / 10];
  }
  return JSON.stringify({ w: WIDTH, h: HEIGHT, shapes, centres });
}

/**
 * Where the live map puts a place, on the same projection as world(), to the nearest pixel, kept apart so
 * the countries map does not load it. `cities` by country and placeKey; where a country has two places of a
 * name, the biggest keeps it there and each is also under its state or province in `regionCities`, so
 * Portland in Maine and in Oregon get their own dots. `regions` holds the middle of each state and province,
 * by its ISO 3166-2 code, for a visitor in a town the list does not have.
 */
export function places() {
  const { projection } = projected();
  const { places: list, regions: middles } = JSON.parse(readFileSync(new URL("../data/cities.json", import.meta.url), "utf8"));
  const pixel = (lon, lat) => {
    const at = projection([lon, lat]);
    return at && Number.isFinite(at[0]) ? [Math.round(at[0]), Math.round(at[1])] : null;
  };
  const named = new Map();
  for (const [code, name] of list) named.set(`${code}|${placeKey(name)}`, (named.get(`${code}|${placeKey(name)}`) ?? 0) + 1);
  const cities = {};
  const regionCities = {};
  for (const [code, name, lon, lat, region] of list) {
    const at = pixel(lon, lat);
    if (!at) continue;
    const key = placeKey(name);
    cities[code] ??= {};
    cities[code][key] ??= at;
    if (region && named.get(`${code}|${key}`) > 1) {
      regionCities[region] ??= {};
      regionCities[region][key] ??= at;
    }
  }
  const regions = {};
  for (const [code, lon, lat] of middles) {
    const at = pixel(lon, lat);
    if (at) regions[code] = at;
  }
  return JSON.stringify({ cities, regionCities, regions });
}
