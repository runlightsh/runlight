import { useEffect, useRef, useState } from "preact/hooks";
import { api, type Row, type View } from "./api.js";
import { count, countryName, flag, percent } from "./format.js";
import { t, tn } from "./i18n.js";
import { useDialogFocus } from "./focus.js";

export interface World {
  w: number;
  h: number;
  shapes: Array<{ id: string; d: string }>;
  /** Where each country's dot goes on the live map, by country code. Missing from a map built before 0.7. */
  centres?: Record<string, [number, number]>;
}

/** Where the live map puts a place (see scripts/world.mjs places()), on the same projection as the World. */
export interface Places {
  /** By country code, then placeKey; where two places share a name, the biggest. */
  cities: Record<string, Record<string, [number, number]>>;
  /** Places that share a name with another in their country, by ISO 3166-2 region code, then placeKey. */
  regionCities: Record<string, Record<string, [number, number]>>;
  /** The middle of each state and province, by ISO 3166-2 code ("CA-ON"), as a visit's region is kept. */
  regions: Record<string, [number, number]>;
}

const placesUrl = document.getElementById("app")?.dataset.places ?? "";
let placesLoading: Promise<Places> | null = null;

/** The places are fetched once, the first time the live map opens; an install older than 0.7 has none. */
export function loadPlaces(): Promise<Places> {
  const none: Places = { cities: {}, regionCities: {}, regions: {} };
  if (!placesUrl) return Promise.resolve(none);
  placesLoading ??= fetch(placesUrl).then((r) => (r.ok ? (r.json() as Promise<Places>) : none));
  placesLoading.catch(() => (placesLoading = null));
  return placesLoading;
}

/** A key's own value in a lookup table, never one an object inherits, such as a city named "constructor". */
export function own<T>(table: Record<string, T> | undefined, key: string): T | undefined {
  return table && Object.hasOwn(table, key) ? table[key] : undefined;
}

/** A place's name as the map's cities are keyed: as scripts/world.mjs's placeKey makes it. */
export function placeKey(name: string): string {
  return name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

const worldUrl = document.getElementById("app")?.dataset.world ?? "";
let loading: Promise<World> | null = null;

/** The shapes are fetched once, the first time any map opens. */
export function loadWorld(): Promise<World> {
  loading ??= fetch(worldUrl).then((r) => {
    if (!r.ok) throw new Error(t("map.failed"));
    return r.json() as Promise<World>;
  });
  loading.catch(() => (loading = null));
  return loading;
}

const STEPS = 6;

interface Props {
  view: View;
  onFilter: (dimension: string, value: string) => void;
  large?: boolean;
  /** A country to outline, as when its row in a list beside the map is under the pointer. */
  highlight?: string | null;
  /** Told which country the pointer is over on the map, or null once it leaves. */
  onHover?: (id: string | null) => void;
}

export function WorldMap({ view, onFilter, large, highlight, onHover }: Props) {
  const [world, setWorld] = useState<World | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState("");
  const [hover, setHover] = useState<{ id: string; x: number; y: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    loadWorld().then(setWorld).catch((e: Error) => setError(e.message));
  }, []);

  useEffect(() => {
    let live = true;
    api
      .breakdown(view, "country", 300)
      .then((r) => live && setRows(r.rows))
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [view]);

  const visitors = new Map(rows.map((r) => [r.value, r.visitors]));
  const max = Math.max(0, ...rows.map((r) => r.visitors));
  // Square root, so a handful of big countries do not wash out the rest.
  const step = (n: number) => (n <= 0 || max === 0 ? 0 : Math.max(1, Math.ceil(Math.sqrt(n / max) * STEPS)));

  if (error) return <p class="empty">{error}</p>;
  if (!world) return <div class={large ? "map large" : "map"} />;

  const hovered = hover ? { id: hover.id, n: visitors.get(hover.id) ?? 0 } : null;

  return (
    <div class={large ? "map large" : "map"} ref={box}>
      <svg
        viewBox={`0 0 ${world.w} ${world.h}`}
        role="img"
        aria-label={t("map.label", {
          top: rows
            .slice(0, 5)
            .map((r) => `${countryName(r.value)} ${count(r.visitors)}`)
            .join(", "),
        })}
        onPointerLeave={() => {
          setHover(null);
          onHover?.(null);
        }}
      >
        {world.shapes.map((s) => {
          const n = visitors.get(s.id) ?? 0;
          return (
            <path
              d={s.d}
              class={`land q${step(n)}${s.id && (hover?.id === s.id || highlight === s.id) ? " hot" : ""}${s.id && n ? " has" : ""}`}
              onPointerMove={(e) => {
                const rect = box.current?.getBoundingClientRect();
                if (!rect || !s.id) return;
                if (hover?.id !== s.id) onHover?.(s.id);
                setHover({ id: s.id, x: e.clientX - rect.left, y: e.clientY - rect.top });
              }}
              onClick={() => s.id && n && onFilter("country", s.id)}
            />
          );
        })}
      </svg>
      {hovered && hovered.id ? (
        <div class="map-tip" style={{ left: `${hover!.x}px`, top: `${hover!.y}px` }}>
          <strong>
            {flag(hovered.id)} {countryName(hovered.id)}
          </strong>
          <span>{hovered.n ? tn("map.visitors", hovered.n, { n: count(hovered.n) }) : t("map.none")}</span>
        </div>
      ) : null}
      <div class="map-scale" aria-hidden="true">
        <span>{t("scale.fewer")}</span>
        {Array.from({ length: STEPS }, (_, i) => (
          <span class={`cell q${i + 1}`} />
        ))}
        <span>{t("scale.more")}</span>
      </div>
    </div>
  );
}

/** The map large, over the page, with the country list beside it. */
export function MapOverlay({ view, onFilter, onClose }: Props & { onClose: () => void }) {
  const [rows, setRows] = useState<Row[]>([]);
  const dialog = useRef<HTMLDivElement>(null);
  useDialogFocus(dialog);
  useEffect(() => {
    api.breakdown(view, "country", 30).then((r) => setRows(r.rows)).catch(() => setRows([]));
  }, [view]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    document.body.classList.add("locked");
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.classList.remove("locked");
    };
  }, []);
  const total = rows.reduce((sum, r) => sum + r.visitors, 0);
  const top = Math.max(1, ...rows.map((r) => r.visitors));
  /** The country in focus, from the map or the list, outlined on the map and lit in the list. */
  const [focus, setFocus] = useState<string | null>(null);
  return (
    <div class="scrim center" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div class="map-sheet" role="dialog" aria-modal="true" aria-label={t("map.title")} ref={dialog}>
        <header class="drawer-head">
          <h2>
            {t("map.title")}
            {total ? <span class="sheet-sub">{tn("map.visitors", total, { n: count(total) })}</span> : null}
          </h2>
          <button type="button" class="remove" aria-label={t("common.close")} onClick={onClose}>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </header>
        <div class="map-sheet-body">
          <div class="map-stage">
            <WorldMap
              view={view}
              large
              highlight={focus}
              onHover={setFocus}
              onFilter={(d, v) => {
                onFilter(d, v);
                onClose();
              }}
            />
          </div>
          <div class="map-side">
            <p class="map-list-head">
              {t("tab.countries")}
              <span>{rows.length ? count(rows.length) : ""}</span>
            </p>
            <ol class="map-list">
              {rows.map((r, i) => (
                <li>
                  <button
                    type="button"
                    class={focus === r.value ? "on" : undefined}
                    onPointerEnter={() => setFocus(r.value)}
                    onPointerLeave={() => setFocus(null)}
                    onFocus={() => setFocus(r.value)}
                    onBlur={() => setFocus(null)}
                    onClick={() => {
                      onFilter("country", r.value);
                      onClose();
                    }}
                  >
                    <span class="map-list-rank">{i + 1}</span>
                    <span class="map-list-name">
                      {flag(r.value)} {countryName(r.value)}
                    </span>
                    <span class="map-list-share">{total ? percent(r.visitors / total) : ""}</span>
                    <b>{count(r.visitors)}</b>
                    <span class="map-list-bar" aria-hidden="true">
                      <i style={{ width: `${(r.visitors / top) * 100}%` }} />
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          </div>
        </div>
      </div>
    </div>
  );
}
