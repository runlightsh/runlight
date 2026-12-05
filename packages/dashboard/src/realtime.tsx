import { Loading } from "./loading.js";
import { useEffect, useState } from "preact/hooks";
import { api, shared, type Realtime } from "./api.js";
import { count, countryName, exact, flag } from "./format.js";
import { intlLocale, rich, t, tn, type Key } from "./i18n.js";
import { Sheet } from "./links.js";
import { label } from "./panel.js";
import { Empty } from "./empty.js";
import { loadPlaces, loadWorld, own, placeKey, type Places, type World } from "./map.js";
import { memo } from "preact/compat";

const REFRESH_MS = 10_000;

function ago(ts: number): string {
  const seconds = Math.round((ts - Date.now()) / 1000);
  const f = new Intl.RelativeTimeFormat(intlLocale(), { numeric: "auto", style: "short" });
  return Math.abs(seconds) < 60 ? f.format(Math.min(0, seconds), "second") : f.format(Math.round(seconds / 60), "minute");
}

function clock(ts: number): string {
  return new Intl.DateTimeFormat(intlLocale(), { hour: "numeric", minute: "2-digit" }).format(ts);
}

/** Pageviews in each of the last 30 minutes, with the hovered minute named above. */
function Minutes({ minutes }: { minutes: number[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const top = Math.max(1, ...minutes);
  const total = minutes.reduce((a, b) => a + b, 0);
  // The last bar is the minute in progress.
  const start = Math.floor(Date.now() / 60_000) * 60_000 - (minutes.length - 1) * 60_000;
  return (
    <section class="minutes">
      <div class="minute-bars" onPointerLeave={() => setHover(null)}>
        {minutes.map((n, i) => (
          <span class={`${hover === i ? "minute on" : "minute"}${i === minutes.length - 1 ? " last" : ""}`} onPointerEnter={() => setHover(i)}>
            <span class={n ? "minute-bar" : "minute-bar zero"} style={{ height: `${n ? Math.max(8, (n / top) * 100) : 0}%` }} />
          </span>
        ))}
      </div>
      <div class="minute-axis">
        <span>
          {hover === null
            ? tn("live.total", total, { n: exact(total) })
            : tn("live.minute", minutes[hover] ?? 0, { n: exact(minutes[hover] ?? 0), time: clock(start + hover * 60_000) })}
        </span>
        <span>{t("live.nowLabel")}</span>
      </div>
    </section>
  );
}

type Tab = "sources" | "pages" | "countries" | "devices";

const TABS: Array<{ id: Tab; key: Key; dimension: string; empty: Key }> = [
  { id: "sources", key: "live.sources", dimension: "source", empty: "live.noSources" },
  { id: "pages", key: "live.pages", dimension: "path", empty: "live.noPages" },
  { id: "countries", key: "live.countries", dimension: "country", empty: "live.noCountries" },
  { id: "devices", key: "live.devices", dimension: "device", empty: "live.noDevices" },
];

/** Who is here now, by source, page, country, or device, one at a time. */
function Now({ data }: { data: Realtime }) {
  const tabs = TABS.filter((tab) => tab.id !== "devices" || data.devices !== undefined);
  const [tab, setTab] = useState<Tab>("sources");
  const current = tabs.find((x) => x.id === tab) ?? tabs[0]!;
  const rows = (current.id === "devices" ? data.devices : data[current.id]) ?? [];
  const top = Math.max(1, ...rows.map((r) => r.visitors));
  const name = (value: string) =>
    current.dimension === "country" ? `${flag(value)} ${countryName(value)}` : current.dimension === "source" && !value ? t("channel.Direct") : label(current.dimension, value);
  return (
    <section class="live-now">
      <div class="segmented" role="group" aria-label={t("live.breakdown")}>
        {tabs.map((x) => (
          <button type="button" aria-pressed={x.id === current.id} class={x.id === current.id ? "seg on" : "seg"} onClick={() => setTab(x.id)}>
            {t(x.key)}
          </button>
        ))}
      </div>
      {rows.length === 0 ? <Empty size="line" icon="monitor" title={t(current.empty)} /> : null}
      <ol class="rows live-rows">
        {rows.map((r) => (
          <li>
            <span class="bar" style={{ width: `${(r.visitors / top) * 100}%` }} />
            <span class="name">
              <span class="name-text">{name(r.value)}</span>
            </span>
            <span class="num">{count(r.visitors)}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** "Safari on mobile", or just the device when the browser is not known. */
function browserOn(browser: string | undefined, device: string): string {
  if (!device) return browser ?? "";
  if (!browser) return label("device", device);
  return device === "desktop" || device === "mobile" || device === "tablet" ? t(`live.on.${device}`, { browser }) : list([browser, label("device", device)]);
}

/** Items joined as a list is in the dashboard's language. */
function list(items: string[]): string {
  return new Intl.ListFormat(intlLocale(), { style: "narrow", type: "unit" }).format(items);
}

/** The latest pageviews and events, newest first. Choosing one points to its place on the map. */
function Feed({ recent, focus, onFocus }: { recent: Realtime["recent"]; focus: number | null; onFocus: (i: number | null) => void }) {
  return (
    <section class="feed">
      <h3>{t("live.feed")}</h3>
      {recent.length === 0 ? <Empty size="line" icon="clock" title={t("live.quiet")} /> : null}
      <ol>
        {recent.map((r, i) => {
          // The country by name: a code alone can read as something else, as CA reads as California.
          const place = [r.city, r.country ? countryName(r.country) : ""].filter(Boolean).join(", ");
          const meta = [place, r.source || t("channel.Direct"), browserOn(r.browser, r.device)].filter(Boolean);
          const event = r.kind === "event";
          return (
            <li>
              <button type="button" class={focus === i ? "feed-item on" : "feed-item"} aria-pressed={focus === i} disabled={!r.country} onClick={() => onFocus(focus === i ? null : i)}>
                <span class="feed-flag" aria-hidden="true">
                  {r.country ? flag(r.country) : "·"}
                </span>
                <span class="feed-main">
                  <span class="feed-what">
                    {event ? <span class="feed-event">{r.name}</span> : null}
                    <span class="feed-path">{event ? rich("live.onPage", { path: r.path || "/" }) : r.path || "/"}</span>
                  </span>
                  <span class="feed-meta">{meta.join(" · ")}</span>
                </span>
                <span class="feed-time">{ago(r.ts)}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/**
 * One dot on the live map: a city, the middle of a state or province for towns the map does not have, or the
 * middle of a country when the region is not known either. `cities` names the towns it stands for.
 */
interface Dot {
  key: string;
  country: string;
  cities: Set<string>;
  x: number;
  y: number;
  n: number;
}

/**
 * Where a place goes on the map: its city's dot when the map has the city (under its region where the country
 * has two of that name), else the middle of its state or province, else the middle of its country. Every
 * town the map lacks in one region shares the region's dot, so its size counts them all.
 */
function place(world: World, places: Places, country: string, region: string, city: string): { key: string; at: [number, number] } | null {
  const key = city ? placeKey(city) : "";
  const spot = key ? own(own(places.regionCities, region), key) ?? own(own(places.cities, country), key) : undefined;
  if (spot) return { key: `${country}|${region}|${key}`, at: spot };
  const middle = region ? own(places.regions, region) : undefined;
  if (middle) return { key: `${country}|${region}`, at: middle };
  const centre = own(world.centres, country);
  return centre ? { key: country, at: centre } : null;
}

/** The land, drawn once for each set of countries with someone in them, not again on every hover. */
const Land = memo(function Land({ world, here }: { world: World; here: string }) {
  const on = new Set(here.split(","));
  return (
    <>
      {world.shapes.map((s) => (
        <path d={s.d} class={on.has(s.id) ? "live-land on" : "live-land"} />
      ))}
    </>
  );
});

/**
 * The world with a dot where people are now, sized by how many, and a fainter one where someone was in the last
 * half hour. The place of a chosen feed row is ringed and named. A share link sends no cities, so it shows countries.
 */
function LiveMap({ data, focus }: { data: Realtime; focus: { country: string; city: string } | null }) {
  const [maps, setMaps] = useState<{ world: World; places: Places } | null>(null);
  const [failed, setFailed] = useState(false);
  const [hover, setHover] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    Promise.all([loadWorld(), loadPlaces()])
      .then(([world, places]) => live && setMaps({ world, places }))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, []);
  if (failed) return <div class="live-map failed"><Empty size="line" icon="clock" title={t("map.failed")} /></div>;
  if (!maps) return <div class="live-map" />;
  const { world, places } = maps;
  const dots = new Map<string, Dot>();
  const add = (into: Map<string, Dot>, country: string, region: string, city: string, n: number) => {
    const p = place(world, places, country, region, city);
    if (!p) return;
    const dot = into.get(p.key) ?? { key: p.key, country, cities: new Set<string>(), x: p.at[0], y: p.at[1], n: 0 };
    if (city) dot.cities.add(city);
    dot.n += n;
    into.set(p.key, dot);
  };
  if (data.cities) for (const c of data.cities) add(dots, c.country, c.region, c.city, c.visitors);
  else for (const c of data.countries) add(dots, c.value, "", "", c.visitors);
  // The feed does not carry a visit's region, so its rows take the one the live counts give their town.
  const regionOf = new Map((data.cities ?? []).map((c) => [`${c.country}|${c.city}`, c.region]));
  const lately = new Map<string, Dot>();
  for (const r of data.recent) {
    const region = regionOf.get(`${r.country}|${r.city}`) ?? "";
    const p = r.country ? place(world, places, r.country, region, r.city) : null;
    if (p && !dots.has(p.key)) add(lately, r.country, region, r.city, 0);
  }
  const top = Math.max(1, ...[...dots.values()].map((d) => d.n));
  const focused = focus ? place(world, places, focus.country, regionOf.get(`${focus.country}|${focus.city}`) ?? "", focus.city) : null;
  const named = hover
    ? dots.get(hover) ?? lately.get(hover) ?? null
    : focused
      ? dots.get(focused.key) ?? lately.get(focused.key) ?? { key: focused.key, country: focus!.country, cities: new Set([focus!.city].filter(Boolean)), x: focused.at[0], y: focused.at[1], n: 0 }
      : null;
  // A dot for one town names it; one for several towns in a region names them, up to three, and the country.
  const towns = named ? [...named.cities] : [];
  const title = named ? (towns.length ? `${list(towns.slice(0, 3))}${towns.length > 3 ? "…" : ""}, ${countryName(named.country)}` : countryName(named.country)) : "";
  return (
    <div class="live-map">
      <svg viewBox={`0 0 ${world.w} ${world.h}`} role="img" aria-label={t("live.mapLabel", { places: list(data.countries.map((c) => `${countryName(c.value)} ${count(c.visitors)}`)) || t("live.mapEmpty") })}>
        <Land world={world} here={data.countries.map((c) => c.value).sort().join(",")} />
        {[...lately.values()].map((d) => (
          <circle class="live-dot past" cx={d.x} cy={d.y} r={2.6} onPointerEnter={() => setHover(d.key)} onPointerLeave={() => setHover(null)} />
        ))}
        {[...dots.values()]
          .sort((a, b) => b.n - a.n)
          .map((d) => {
            const r = 3.2 + Math.sqrt(d.n / top) * 5.5;
            return (
              <g class="live-dot-group" onPointerEnter={() => setHover(d.key)} onPointerLeave={() => setHover(null)}>
                <circle class="live-pulse" cx={d.x} cy={d.y} r={r} />
                <circle class="live-dot" cx={d.x} cy={d.y} r={r} />
              </g>
            );
          })}
        {focused ? <circle class="live-ring" cx={focused.at[0]} cy={focused.at[1]} r={12} /> : null}
      </svg>
      {named ? (
        <div class="live-map-tip" style={{ left: `${(named.x / world.w) * 100}%`, top: `${(named.y / world.h) * 100}%` }}>
          <strong>
            {flag(named.country)} {title}
          </strong>
          <span>{named.n ? tn("map.visitors", named.n, { n: count(named.n) }) : t("live.lately")}</span>
        </div>
      ) : null}
    </div>
  );
}

/** What is happening on the site right now, refreshed while open. */
export function RealtimeModal({ site, initialData, onClose }: { site: string; initialData?: Realtime; onClose: () => void }) {
  const [data, setData] = useState<Realtime | null>(initialData ?? null);
  const [error, setError] = useState("");
  const [focus, setFocus] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      api
        .realtime(site)
        .then((r) => {
          if (!live) return;
          setData(r);
          setError("");
        })
        .catch((e: Error) => live && setError(e.message));
    void load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [site]);
  // A refresh moves the feed along, so the chosen row is let go rather than pointing at another visit.
  useEffect(() => setFocus(null), [data?.recent[0]?.ts]);
  const quiet = data ? data.visitors === 0 && data.recent.length === 0 && data.minutes.every((n) => n === 0) : false;
  return (
    <Sheet title={t("live.title")} sub={t("live.sub")} wide extra="live-sheet" onClose={onClose}>
      <div class="live-body">
        {error ? <p class="failure" role="alert">{error}</p> : null}
        {data ? (
          quiet ? (
            <div class="live-empty">
              <Empty icon="clock" title={t("live.quietTitle")} hint={t("live.nobody")} />
            </div>
          ) : (
            <div class="live-layout">
              <div class="live-side">
                <div class="live-count">
                  <div>
                    <p class="live-kicker">
                      <span class={data.visitors > 0 ? "beat on" : "beat"} aria-hidden="true" />
                      {t("live.kicker")}
                    </p>
                    <p class="live-caption">{t("live.nowHint")}</p>
                  </div>
                  <p class="live-number">
                    <span aria-hidden="true">{exact(data.visitors)}</span>
                    <span class="visually-hidden">{tn("live.now", data.visitors, { n: exact(data.visitors) })}</span>
                  </p>
                </div>
                <Minutes minutes={data.minutes} />
                <Now data={data} />
              </div>
              <div class="live-main">
                <LiveMap data={data} focus={focus === null || !data.recent[focus]?.country ? null : { country: data.recent[focus]!.country, city: data.recent[focus]!.city }} />
                {/* A share link or an embed gets no feed of single visits, so it shows none rather than a quiet one. */}
                {shared ? null : <Feed recent={data.recent} focus={focus} onFocus={setFocus} />}
              </div>
            </div>
          )
        ) : !error ? (
          <Loading chart />
        ) : null}
      </div>
    </Sheet>
  );
}
