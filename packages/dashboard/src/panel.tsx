import { Loading } from "./loading.js";
import { useEffect, useId, useMemo, useRef, useState } from "preact/hooks";
import { api, download, geoCredit, viewParams, type Row, type Site, type View } from "./api.js";
import { count, countryName, duration, flag, hourLabel, percent, readablePath, weekdays } from "./format.js";
import type { RhythmCell } from "./api.js";
import { rich, t, tn, type Key } from "./i18n.js";
import { MapOverlay, WorldMap } from "./map.js";
import { EventProps } from "./eventprops.js";
import { JourneysSheet } from "./journeys.js";
import { Empty } from "./empty.js";
import { Icon, type IconName } from "./icons.js";
import { useDialogFocus } from "./focus.js";
import { openInTab, openingIn } from "./open.js";
import { CampaignLinkBuilder } from "./utm.js";

export interface Tab {
  /** The API dimension. */
  dimension: string;
  label: Key;
  /** What the right-hand column counts. */
  column?: "visitors" | "fetches" | "events";
  /** Clicking a row filters by it. */
  filterable?: boolean;
  /** An extra column, such as time on page. */
  extra?: { key: keyof Row; label: Key; format: (n: number) => string };
  /**
   * Colours for known values, by categorical slot. The tab then opens with
   * a bar showing the mix, and each row carries its colour.
   */
  colors?: Record<string, number>;
  /** Groups rows into a two-part mix, such as live fetches against crawls. */
  groups?: { of: (value: string) => Key; slots: Partial<Record<Key, number>>; notes?: Partial<Record<Key, Key>> };
}

interface Props {
  title: Key;
  tabs: Tab[];
  view: View;
  onFilter: (dimension: string, value: string) => void;
  wide?: boolean;
  /** Offer a world map of countries beside the list. */
  map?: boolean;
  /** The site the box reports on, for the campaign link builder's first address. */
  site?: Site;
}

const SHORT = 8;
const ALL = 1000;

/** A value as people should read it: countries named, channels and devices in the viewer's language. */
export function label(dimension: string, value: string): string {
  // A visit with no source or referrer came straight in, which the channels already call Direct.
  if (!value) return dimension === "source" || dimension === "referrer" ? t("channel.Direct") : t("common.none");
  if (dimension === "country") return `${flag(value)} ${countryName(value)}`.trim();
  if (dimension === "region") return `${flag(value.slice(0, 2))} ${value}`.trim();
  // A channel or device with no name of its own here, such as one an import brought in, reads as it came.
  if (dimension === "channel" || dimension === "device") {
    const key = `${dimension}.${value}`;
    const named = t(key as Key);
    return named === key ? value : named;
  }
  if (dimension === "page" || dimension === "entry" || dimension === "exit" || dimension === "ai_page" || dimension === "path") return readablePath(value);
  return value;
}

/** A row as people should read it: its value's label, and "(claimed)" on an AI agent whose address did not check out. */
export function rowLabel(dimension: string, row: Row): string {
  const text = label(dimension, row.value);
  return row.claimed ? t("ai.claimed", { name: text }) : text;
}

/** A row's identity in a list: an AI agent can be listed twice, verified and claimed, under one value. */
const rowKey = (row: Row): string => (row.claimed ? `${row.value}\u0000claimed` : row.value);

/** The colour slot a row's dot takes, for tabs that colour their rows. */
const slotOf = (tab: Tab, value: string): number | undefined => tab.colors?.[value] ?? (tab.groups ? tab.groups.slots[tab.groups.of(value)] : undefined);

// Slides a key's tip sideways, as it opens, to stay within the key's row (or the vitals sentence it ends):
// on a phone a key near the right edge would otherwise push its tip off the screen.
export function fitTip(event: Event) {
  const button = event.currentTarget as HTMLElement;
  const tip = button.querySelector<HTMLElement>(".hover-tip");
  const row = button.closest<HTMLElement>(".mix-key, .vitals-line");
  if (!tip || !row) return;
  const bounds = row.getBoundingClientRect();
  // No wider than the row, which on the narrowest phones is under the tip's usual 240px.
  tip.style.maxWidth = `${Math.min(240, bounds.width)}px`;
  button.style.setProperty("--tip-shift", "0px");
  const box = tip.getBoundingClientRect();
  let shift = Math.min(0, bounds.right - box.right);
  if (box.left + shift < bounds.left) shift = bounds.left - box.left;
  button.style.setProperty("--tip-shift", `${shift}px`);
}

function Mix({ parts }: { parts: Array<{ name: string; n: number; slot: number; note?: string }> }) {
  const id = useId();
  const total = parts.reduce((sum, p) => sum + p.n, 0);
  if (total === 0) return null;
  return (
    <div class="mix">
      <div class="mix-bar" role="img" aria-label={parts.map((p) => `${p.name} ${percent(p.n / total)}`).join(", ")}>
        {parts.map((p) => (
          <span class={`mix-part s${p.slot}`} style={{ flexGrow: String(p.n) }} title={`${p.name}: ${percent(p.n / total)}`} />
        ))}
      </div>
      <div class="mix-key">
        {parts.map((p, i) => (
          <span>
            <span class={`swatch s${p.slot}`} />
            {p.name}
            {p.note ? (
              <button type="button" class="mix-help has-tip" aria-label={p.name} aria-describedby={`${id}-${i}`} onPointerEnter={fitTip} onFocus={fitTip}>
                ?
                <span class="hover-tip" role="tooltip" id={`${id}-${i}`}>
                  {p.note}
                </span>
              </button>
            ) : null}
            <b>{percent(p.n / total)}</b>
          </span>
        ))}
      </div>
    </div>
  );
}

function Rows({ rows, tab, onFilter, onDetail }: { rows: Row[]; tab: Tab; onFilter: (dimension: string, value: string) => void; onDetail?: (value: string) => void }) {
  const column = tab.column ?? "visitors";
  const top = Math.max(1, ...rows.map((r) => Number(r[column] ?? 0)));
  return (
    <ol class="rows">
      {rows.map((row) => {
        const n = Number(row[column] ?? 0);
        const text = rowLabel(tab.dimension, row);
        const slot = slotOf(tab, row.value);
        const name = (
          <>
            {slot !== undefined ? <span class={`swatch s${slot}`} /> : null}
            <span class="name-text">{text}</span>
          </>
        );
        return (
          <li>
            <span class="bar" style={{ width: `${(n / top) * 100}%` }} />
            {tab.filterable ? (
              <button type="button" class="name" title={t("panel.filterBy", { name: text })} onClick={() => onFilter(tab.dimension, row.value)}>
                {name}
              </button>
            ) : (
              <span class="name">{name}</span>
            )}
            {tab.extra ? <span class="extra">{tab.extra.format(Number(row[tab.extra.key] ?? 0))}</span> : null}
            {onDetail ? (
              <button type="button" class="row-detail" title={t("props.open", { name: text })} aria-label={t("props.open", { name: text })} onClick={() => onDetail(row.value)}>
                <Icon name="list" />
              </button>
            ) : null}
            <span class="num">{count(n)}</span>
          </li>
        );
      })}
    </ol>
  );
}

function Columns({ tab }: { tab: Tab }) {
  return (
    <div class="cols">
      <span>{t(tab.label)}</span>
      {tab.extra ? <span class="extra">{t(tab.extra.label)}</span> : null}
      <span class="num-head">{t(`column.${tab.column ?? "visitors"}`)}</span>
    </div>
  );
}

/** A full list's column: its heading, the text each row shows, and the number it sorts by. */
type SheetColumn = { label: Key; value: (row: Row, total: number) => string; by: (row: Row) => number };

const VISIT_DIMENSIONS = new Set(["referrer", "source", "channel", "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "country", "region", "city", "browser", "browser_version", "os", "os_version", "device", "screen", "language"]);

/** The columns a full list shows: everything the API knows about that kind of row. */
function sheetColumns(tab: Tab): SheetColumn[] {
  const num = (key: keyof Row) => (row: Row) => Number(row[key] ?? 0);
  const n = (label: Key, key: keyof Row): SheetColumn => ({ label, value: (row) => count(num(key)(row)), by: num(key) });
  const share = (key: keyof Row): SheetColumn => ({ label: "column.share", value: (row, total) => (total ? percent(num(key)(row) / total) : ""), by: num(key) });
  const bounce: SheetColumn = { label: "column.bounce", value: (r) => percent(r.bounceRate ?? 0), by: num("bounceRate") };
  if (tab.column === "fetches") return [n("column.fetches", "fetches"), share("fetches")];
  if (tab.column === "events") return [n("column.visitors", "visitors"), n("column.events", "events"), share("events")];
  if (tab.dimension === "page") {
    return [
      n("column.visitors", "visitors"),
      n("column.pageviews", "pageviews"),
      { label: "column.time", value: (r) => (r.timeOnPage ? duration(r.timeOnPage) : ""), by: num("timeOnPage") },
      { label: "column.scroll", value: (r) => (r.scrollDepth ? `${r.scrollDepth}%` : ""), by: num("scrollDepth") },
    ];
  }
  if (tab.dimension === "hostname") return [n("column.visitors", "visitors"), n("column.pageviews", "pageviews")];
  if (tab.dimension === "entry" || tab.dimension === "exit") return [n("column.visitors", "visitors"), n("column.visits", "visits"), bounce];
  if (VISIT_DIMENSIONS.has(tab.dimension)) {
    return [
      n("column.visitors", "visitors"),
      n("column.visits", "visits"),
      n("column.pageviews", "pageviews"),
      bounce,
      { label: "column.duration", value: (r) => duration(r.visitDuration ?? 0), by: num("visitDuration") },
      share("visitors"),
    ];
  }
  return [n("column.visitors", "visitors")];
}

/** `ranks` gives each row its place in the whole list, by the box's own number, so a search keeps the places. */
function SheetTable({ rows, tab, ranks, onFilter }: { rows: Row[]; tab: Tab; ranks?: Map<string, number>; onFilter: (dimension: string, value: string) => void }) {
  const column = tab.column ?? "visitors";
  const columns = sheetColumns(tab);
  const total = rows.reduce((sum, r) => sum + Number(r[column] ?? 0), 0);
  const top = Math.max(1, ...rows.map((r) => Number(r[column] ?? 0)));
  // Any heading sorts by it, and again the other way: numbers start largest first, names from A. Until
  // one is chosen, rows keep the order they came in, most visitors first.
  const [sort, setSort] = useState<{ by: number; descending: boolean } | null>(null);
  const pick = (by: number) => setSort(sort?.by === by ? { by, descending: !sort.descending } : { by, descending: by >= 0 });
  const sorted = sort
    ? [...rows].sort((a, b) => {
        const order =
          sort.by < 0
            ? rowLabel(tab.dimension, a).localeCompare(rowLabel(tab.dimension, b), undefined, { numeric: true, sensitivity: "base" })
            : columns[sort.by]!.by(a) - columns[sort.by]!.by(b);
        return sort.descending ? -order : order;
      })
    : rows;
  const heading = (text: string, by: number, numeric: boolean, extra = "") => (
    <th class={numeric ? `numeric ${extra}`.trim() : undefined} aria-sort={sort?.by === by ? (sort.descending ? "descending" : "ascending") : undefined}>
      <button type="button" class={sort?.by === by ? "sort on" : "sort"} onClick={() => pick(by)}>
        {text}
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d={sort?.by === by && !sort.descending ? "M5 10l3-3 3 3" : "M5 6.5l3 3 3-3"} />
        </svg>
      </button>
    </th>
  );
  return (
    <table class={columns.length > 2 ? "sheet-table many" : "sheet-table"}>
      <thead>
        <tr>
          {heading(t(tab.label), -1, false)}
          {columns.map((c, i) => heading(t(c.label), i, true, i === 0 ? "lead" : i === columns.length - 1 && c.label === "column.share" ? "share" : ""))}
        </tr>
      </thead>
      <tbody>
        {sorted.map((row) => {
          const text = rowLabel(tab.dimension, row);
          const slot = slotOf(tab, row.value);
          return (
            <tr>
              <td class="sheet-name">
                {/* The bar starts after the rank, so a short one never reads as a pill around the number. */}
                <span class="bar" style={{ "--share": String(Number(row[column] ?? 0) / top) }} />
                {ranks?.has(rowKey(row)) ? <span class="sheet-rank">{ranks.get(rowKey(row))}</span> : null}
                {tab.filterable ? (
                  <button type="button" class="name" title={t("panel.filterBy", { name: text })} onClick={() => onFilter(tab.dimension, row.value)}>
                    {slot !== undefined ? <span class={`swatch s${slot}`} /> : null}
                    <span class="name-text">{text}</span>
                  </button>
                ) : (
                  <span class="name">
                    {slot !== undefined ? <span class={`swatch s${slot}`} /> : null}
                    <span class="name-text">{text}</span>
                  </span>
                )}
              </td>
              {columns.map((c, i) => (
                <td class={i === 0 ? "numeric lead" : i === columns.length - 1 && c.label === "column.share" ? "numeric share" : "numeric"}>{c.value(row, total)}</td>
              ))}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** Every row of a tab, searchable, over the page, with the box's other tabs a click away. */
function AllRows({ title, tabs, active, onTab, view, onFilter, onClose }: { title: Key; tabs: Tab[]; active: number; onTab: (i: number) => void; view: View; onFilter: (d: string, v: string) => void; onClose: () => void }) {
  const tab = tabs[active] ?? tabs[0]!;
  const dialog = useRef<HTMLDivElement>(null);
  useDialogFocus(dialog);
  const [rows, setRows] = useState<Row[] | null>(null);
  // Why the rows, or their download, could not be had: said, never shown as a list with nothing in it.
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let live = true;
    setRows(null);
    setError("");
    api
      .breakdown(view, tab.dimension, ALL)
      .then((r) => live && setRows(r.rows))
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [tab.dimension]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    document.body.classList.add("locked");
    search.current?.focus();
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.classList.remove("locked");
    };
  }, []);
  const needle = query.trim().toLowerCase();
  const shown = (rows ?? []).filter((r) => !needle || rowLabel(tab.dimension, r).toLowerCase().includes(needle));
  // Rows come most first, so a row's place in the answer is its rank.
  const ranks = useMemo(() => new Map((rows ?? []).map((r, i) => [rowKey(r), i + 1])), [rows]);
  return (
    <div class="scrim center" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div class={tabs.some((x) => sheetColumns(x).length > 3) ? "list-sheet rows-sheet wide" : "list-sheet rows-sheet"} role="dialog" aria-modal="true" aria-label={`${t(title)}: ${t(tab.label)}`} ref={dialog}>
        <header class="drawer-head">
          <h2>
            {t(title)} {tabs.length > 1 ? null : <span class="sheet-sub">{t(tab.label)}</span>}
          </h2>
          {tabs.length > 1 ? (
            <nav class="tabs sheet-tabs" aria-label={t("panel.views", { title: t(title) })}>
              {tabs.map((x, i) => (
                <button type="button" class={i === active ? "tab on" : "tab"} aria-pressed={i === active} onClick={() => i !== active && onTab(i)}>
                  {t(x.label)}
                </button>
              ))}
            </nav>
          ) : null}
          <button
            type="button"
            class="copy inline sheet-download"
            aria-label={t("export.csv")}
            title={t("export.csv")}
            onClick={() => {
              const params = viewParams(view);
              params.set("dimension", tab.dimension);
              params.set("limit", String(ALL));
              params.set("format", "csv");
              setError("");
              void download("breakdown", params).catch((e: Error) => setError(e.message));
            }}
          >
            <Icon name="upload" />
            <span class="sheet-download-label">{t("export.csv")}</span>
          </button>
          <button type="button" class="remove" aria-label={t("common.close")} onClick={onClose}>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </header>
        <div class="sheet-search">
          <input
            ref={search}
            class="value"
            type="search"
            placeholder={t("common.search")}
            aria-label={t("common.search")}
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          />
          <span class="sheet-tools">
            {query ? (
              <button type="button" class="sheet-clear" aria-label={t("common.clearAll")} onClick={() => {
                setQuery("");
                search.current?.focus();
              }}>
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                </svg>
              </button>
            ) : null}
            <span class="sheet-count">{rows ? (needle ? `${count(shown.length)} / ${count(rows.length)}` : count(rows.length)) : ""}</span>
          </span>
        </div>
        <div class="sheet-body">
          {error ? <p class="failure" role="alert">{error}</p> : null}
          {!rows && !error ? <Loading /> : null}
          {rows && shown.length === 0 ? (
            needle ? <Empty size="line" icon="list" title={t("empty.search", { q: needle })} /> : <Empty size="line" icon="chart" title={t("empty.mini")} />
          ) : null}
          {shown.length ? (
            <SheetTable
              key={tab.dimension}
              rows={shown}
              tab={tab}
              ranks={ranks}
              onFilter={(d, v) => {
                onFilter(d, v);
                onClose();
              }}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function Panel({ title, tabs, view, onFilter, wide, map, site }: Props) {
  /** The box's name in an `?open=` link, such as `panel:pages:all:entry` for every entry page. */
  const name = `panel:${title.replace(/^panel\./, "")}`;
  // What a link asks this box to open: "all:<dimension>", "map", "journeys", or "detail:<event>".
  const [start] = useState(() => openingIn(name) ?? "");
  const startTab = start.startsWith("all:") ? tabs.findIndex((x) => x.dimension === start.slice(4)) : -1;
  const [active, setActive] = useState(Math.max(0, startTab));
  const [showMap, setShowMap] = useState(false);
  const [fullMap, setFullMap] = useState(start === "map" && Boolean(map));
  const [journeysOpen, setJourneys] = useState(start === "journeys" && title === "panel.pages");
  const [building, setBuilding] = useState(start === "builder" && title === "panel.campaigns");
  const [showAll, setShowAll] = useState(startTab >= 0);
  /** The event whose properties are open, from the Events panel. */
  const [detail, setDetail] = useState<string | null>(null);
  // A linked event opens once the rows show it is one, so a mistyped name opens nothing.
  const [wantedDetail, setWantedDetail] = useState(start.startsWith("detail:") && tabs[0]?.dimension === "event" ? start.slice(7) : "");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState("");
  /** Set when a reload takes longer than 300 ms, to replace old rows with a loading placeholder. */
  const [slow, setSlow] = useState(false);
  const tab = tabs[active] ?? tabs[0]!;
  const column = tab.column ?? "visitors";

  useEffect(() => {
    let live = true;
    setError("");
    const timer = setTimeout(() => live && setSlow(true), 300);
    api
      .breakdown(view, tab.dimension, 50)
      .then((result) => {
        if (!live) return;
        setRows(result.rows);
        if (wantedDetail) {
          if (result.rows.some((r) => r.value === wantedDetail)) setDetail(wantedDetail);
          setWantedDetail("");
        }
      })
      .catch((e: Error) => {
        if (!live) return;
        // Rows from the view before would read as this one's.
        setRows(null);
        setError(e.message);
      })
      .finally(() => {
        clearTimeout(timer);
        if (live) setSlow(false);
      });
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [view, tab.dimension]);

  const all = rows ?? [];
  // A box with nothing to list says what would be here, without headings or tools that need rows.
  const empty = !error && rows !== null && all.length === 0;
  let mix: Array<{ name: string; n: number; slot: number; note?: string }> = [];
  if (tab.colors) {
    mix = all.filter((r) => tab.colors![r.value] !== undefined).map((r) => ({ name: label(tab.dimension, r.value), n: Number(r[column] ?? 0), slot: tab.colors![r.value]! }));
  } else if (tab.groups) {
    const sums = new Map<Key, number>();
    for (const r of all) sums.set(tab.groups.of(r.value), (sums.get(tab.groups.of(r.value)) ?? 0) + Number(r[column] ?? 0));
    mix = (Object.entries(tab.groups.slots) as Array<[Key, number]>).map(([key, slot]) => {
      const note = tab.groups!.notes?.[key];
      return { name: t(key), n: sums.get(key) ?? 0, slot, note: note ? t(note) : undefined };
    });
  }

  return (
    <section class={wide ? "panel wide" : "panel"} aria-busy={slow}>
      <header class="panel-head">
        <h2>{t(title)}</h2>
        <div class="head-tools">
          {tabs.length > 1 && !showMap ? (
            <nav class="tabs" aria-label={t("panel.views", { title: t(title) })}>
              {tabs.map((x, i) => (
                <button
                  type="button"
                  class={i === active ? "tab on" : "tab"}
                  aria-pressed={i === active}
                  onClick={() => {
                    if (i === active) return;
                    setActive(i);
                    setRows(null);
                  }}
                >
                  {t(x.label)}
                </button>
              ))}
            </nav>
          ) : null}
          {title === "panel.pages" && !empty ? (
            <button type="button" class="tool" title={t("journeys.open")} aria-label={t("journeys.open")} onClick={() => openInTab(`${name}:journeys`) || setJourneys(true)}>
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M2 3.5h3.5c2.5 0 2.5 4.5 5 4.5H14M2 12.5h3.5c2.5 0 2.5-4.5 5-4.5M11.5 5.5L14 8l-2.5 2.5" />
              </svg>
            </button>
          ) : null}
          {title === "panel.campaigns" ? (
            <button type="button" class="tool" title={t("utm.open")} aria-label={t("utm.open")} onClick={() => openInTab(`${name}:builder`) || setBuilding(true)}>
              <Icon name="share" />
            </button>
          ) : null}
          {map && !empty ? (
            <>
              <button type="button" class={showMap ? "tool on" : "tool"} aria-label={t(showMap ? "panel.showList" : "panel.showMap")} title={t(showMap ? "panel.showList" : "panel.showMap")} onClick={() => setShowMap(!showMap)}>
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M1.5 3.5l4-1.5 5 2 4-1.5v10l-4 1.5-5-2-4 1.5z M5.5 2v10 M10.5 4v10" />
                </svg>
              </button>
              <button type="button" class="tool" aria-label={t("panel.fullMap")} title={t("panel.fullMap")} onClick={() => openInTab(`${name}:map`) || setFullMap(true)}>
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" />
                </svg>
              </button>
            </>
          ) : null}
        </div>
      </header>
      {fullMap ? <MapOverlay view={view} onFilter={onFilter} onClose={() => setFullMap(false)} /> : null}
      {journeysOpen ? <JourneysSheet view={view} onClose={() => setJourneys(false)} /> : null}
      {building ? <CampaignLinkBuilder site={site} view={view} onClose={() => setBuilding(false)} /> : null}
      {detail ? <EventProps view={view} event={detail} onClose={() => setDetail(null)} /> : null}
      {showAll ? (
        <AllRows
          title={title}
          tabs={tabs}
          active={active}
          onTab={(i) => {
            setActive(i);
            setRows(null);
          }}
          view={view}
          onFilter={onFilter}
          onClose={() => setShowAll(false)}
        />
      ) : null}
      {slow && !error ? <Loading /> : empty ? (
        <Empty icon={EMPTY[title]?.icon ?? "chart"} title={t(EMPTY[title]?.title ?? "panel.empty")} hint={EMPTY[title] ? t(EMPTY[title]!.hint) : undefined}>{title === "panel.ai" ? <a class="empty-setup" href="https://runlight.sh/docs/ai/" target="_blank" rel="noopener noreferrer">{t("ai.setup")}<Icon name="external" /></a> : title === "panel.campaigns" ? <button type="button" class="empty-setup" onClick={() => openInTab(`${name}:builder`) || setBuilding(true)}>{t("utm.open")}<Icon name="share" /></button> : null}</Empty>
      ) : showMap ? (
        <WorldMap view={view} onFilter={onFilter} />
      ) : (
        <>
          {mix.length > 0 ? <Mix parts={mix} /> : null}
          <div class="table">
            <Columns tab={tab} />
            {error ? <p class="empty">{error}</p> : null}
            {!rows && !error ? <Loading /> : null}
            <Rows rows={all.slice(0, SHORT)} tab={tab} onFilter={onFilter} onDetail={tab.dimension === "event" ? (value) => openInTab(`${name}:detail:${value}`) || setDetail(value) : undefined} />
          </div>
          {all.length > SHORT ? (
            <button type="button" class="more" onClick={() => openInTab(`${name}:all:${tab.dimension}`) || setShowAll(true)}>
              <Icon name="expand" />
              {t("panel.more")}
            </button>
          ) : null}
        </>
      )}
      {/* DB-IP's free data asks for credit where its locations are shown. */}
      {map && geoCredit ? (
        <a class="geo-credit" href="https://db-ip.com" target="_blank" rel="noopener">
          {rich("panel.geoCredit", { name: <span>DB-IP</span> })}
        </a>
      ) : null}
    </section>
  );
}

/** Each box's empty state: its icon, and what would be listed there. */
const EMPTY: Partial<Record<Key, { icon: IconName; title: Key; hint: Key }>> = {
  "panel.pages": { icon: "page", title: "empty.pages.title", hint: "empty.pages.hint" },
  "panel.sources": { icon: "arrive", title: "empty.sources.title", hint: "empty.sources.hint" },
  "panel.locations": { icon: "globe", title: "empty.locations.title", hint: "empty.locations.hint" },
  "panel.ai": { icon: "robot", title: "empty.ai.title", hint: "empty.ai.hint" },
  "panel.devices": { icon: "monitor", title: "empty.devices.title", hint: "empty.devices.hint" },
  "panel.events": { icon: "bolt", title: "empty.events.title", hint: "empty.events.hint" },
  "panel.campaigns": { icon: "megaphone", title: "empty.campaigns.title", hint: "empty.campaigns.hint" },
};

const STEPS = 6;

/** Visits by weekday and hour, in the site's timezone. */
export function Rhythm({ view, wide }: { view: View; wide?: boolean }) {
  const [grid, setGrid] = useState<number[][] | null>(null);
  const [cells, setCells] = useState<RhythmCell[][]>([]);
  const [error, setError] = useState("");
  const [hover, setHover] = useState<{ d: number; h: number; x: number; y: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    setError("");
    setGrid(null);
    setHover(null);
    api
      .rhythm(view)
      .then((r) => {
        if (!live) return;
        setGrid(r.grid);
        setCells(r.cells ?? []);
      })
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [view]);

  const days = weekdays("short");
  const max = grid ? Math.max(0, ...grid.flat()) : 0;
  let busiest: [number, number] | null = null;
  if (grid && max > 0) {
    for (let d = 0; d < 7 && !busiest; d++) {
      const h = grid[d]!.indexOf(max);
      if (h >= 0) busiest = [d, h];
    }
  }

  const typical = grid ? grid.flat().reduce((a, b) => a + b, 0) / 168 : 0;
  const hovered = hover && grid ? { n: grid[hover.d]![hover.h]!, cell: cells[hover.d]?.[hover.h] } : null;

  return (
    <section class={wide ? "panel wide" : "panel"}>
      <header class="panel-head">
        <h2>{t("panel.rhythm")}</h2>
        {busiest ? <span class="aside">{t("rhythm.busiest", { when: `${days[busiest[0]]} ${hourLabel(busiest[1])}` })}</span> : null}
      </header>
      {error ? <p class="empty">{error}</p> : null}
      {!grid && !error ? (
        <div class="rhythm-loading" role="status" aria-label={t("common.loading")}>
          <div class="rhythm" aria-hidden="true">
            {days.map((day) => (
              <div class="rhythm-row">
                <span class="rhythm-day">{day}</span>
                {Array.from({ length: 24 }, () => <span class="cell" />)}
              </div>
            ))}
            <div class="rhythm-row hours">
              <span class="rhythm-day" />
              {Array.from({ length: 24 }, (_, h) => <span class="hour">{h % 6 === 0 ? hourLabel(h) : ""}</span>)}
            </div>
          </div>
        </div>
      ) : null}
      {grid && max === 0 ? <Empty icon="clock" title={t("empty.rhythm.title")} hint={t("empty.rhythm.hint")} /> : null}
      {grid && max > 0 ? (
        <div class="rhythm" role="table" aria-label={t("rhythm.table")} ref={box} onPointerLeave={() => setHover(null)}>
          {grid.map((row, d) => (
            <div class="rhythm-row" role="row">
              <span class="rhythm-day" role="rowheader">
                {days[d]}
              </span>
              {row.map((n, h) => (
                <span
                  role="cell"
                  aria-label={tn("rhythm.cell", n, { when: `${days[d]} ${hourLabel(h)}`, n: count(n) })}
                  class={`cell q${n === 0 || max === 0 ? 0 : Math.max(1, Math.ceil((n / max) * STEPS))}${hover?.d === d && hover.h === h ? " hot" : ""}`}
                  onPointerEnter={(e) => {
                    const r = box.current?.getBoundingClientRect();
                    const c = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    if (r) setHover({ d, h, x: c.left - r.left + c.width / 2, y: c.top - r.top });
                  }}
                />
              ))}
            </div>
          ))}
          <div class="rhythm-row hours" aria-hidden="true">
            <span class="rhythm-day" />
            {Array.from({ length: 24 }, (_, h) => (
              <span class="hour">{h % 6 === 0 ? hourLabel(h) : ""}</span>
            ))}
          </div>
          {hover && hovered ? (
            <div class={hover.x > (box.current?.clientWidth ?? 0) * 0.6 ? "rhythm-tip left" : "rhythm-tip"} style={{ left: `${hover.x}px`, top: `${hover.y}px` }}>
              <span class="tip-when">
                {days[hover.d]} {hourLabel(hover.h)}
              </span>
              {hovered.n && hovered.cell ? (
                <>
                  <span class="tip-row">
                    <span class="tip-label">{t("metric.visits")}</span>
                    <strong>{count(hovered.cell.visits)}</strong>
                  </span>
                  <span class="tip-row">
                    <span class="tip-label">{t("metric.visitors")}</span>
                    <strong>{count(hovered.cell.visitors)}</strong>
                  </span>
                  <span class="tip-row">
                    <span class="tip-label">{t("metric.pageviews")}</span>
                    <strong>{count(hovered.cell.pageviews)}</strong>
                  </span>
                  <span class="tip-row">
                    <span class="tip-label">{t("metric.bounceRate")}</span>
                    <strong>{percent(hovered.cell.bounceRate)}</strong>
                  </span>
                  {typical > 0 ? <span class="tip-note">{t("rhythm.typical", { x: (hovered.n / typical).toFixed(1) })}</span> : null}
                </>
              ) : (
                <span class="tip-note">{t("rhythm.quiet")}</span>
              )}
            </div>
          ) : null}
          <div class="rhythm-scale" aria-hidden="true">
            <span>{t("scale.fewer")}</span>
            {Array.from({ length: STEPS }, (_, i) => (
              <span class={`cell q${i + 1}`} />
            ))}
            <span>{t("scale.more")}</span>
          </div>
        </div>
      ) : null}
    </section>
  );
}

export const timeOnPage = { key: "timeOnPage" as const, label: "column.time" as const, format: (n: number) => (n ? duration(n) : "") };
export const bounce = { key: "bounceRate" as const, label: "column.bounce" as const, format: percent };
