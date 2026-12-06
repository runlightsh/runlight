import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { RefObject } from "preact";
import { api, type Site, type View, type VitalMetric, type VitalsReport } from "./api.js";
import { bucketLabel, count, countryName, exact, flag, readablePath } from "./format.js";
import { intlLocale, rich, t, tn, type Key } from "./i18n.js";
import { Sheet } from "./links.js";
import { smooth } from "./chart.js";
import { fitTip, label } from "./panel.js";
import { Empty } from "./empty.js";
import { Loading } from "./loading.js";

/**
 * Google's bands for each vital, as the server grades them: good at or under the first number, poor over the
 * second. Times in milliseconds, layout shift in thousandths.
 */
const BANDS: Record<VitalMetric, readonly [number, number]> = {
  lcp: [2500, 4000],
  inp: [200, 500],
  cls: [100, 250],
  fcp: [1800, 3000],
  ttfb: [800, 1800],
};

/** Under this many page loads, a vital's figures can swing a lot: the sheet says how few they rest on, and the verdict waits. */
const FEW = 50;

/** The three Google grades a page on first, then the two that explain a slow LCP. */
const ORDER: VitalMetric[] = ["lcp", "inp", "cls", "fcp", "ttfb"];
const CORE: VitalMetric[] = ["lcp", "inp", "cls"];

type Grade = "good" | "improve" | "poor";
type Pct = "p50" | "p75" | "p90";
type Summary = VitalsReport["metrics"][VitalMetric];
/** Which devices a report covers: Google grades phones and computers apart, so the box can too. */
type Devices = "" | "mobile" | "desktop";

export function grade(metric: VitalMetric, value: number): Grade {
  const [good, poor] = BANDS[metric];
  return value <= good ? "good" : value <= poor ? "improve" : "poor";
}

/** Number formats by language and digits, made once each: a chart draws hundreds of numbers. */
const formats = new Map<string, Intl.NumberFormat>();
function formatted(n: number, min: number, max: number): string {
  const key = `${intlLocale()}|${min}|${max}`;
  let f = formats.get(key);
  if (!f) formats.set(key, (f = new Intl.NumberFormat(intlLocale(), { minimumFractionDigits: min, maximumFractionDigits: max })));
  return f.format(n);
}

/**
 * A vital as people read it: "2.47 s", "147 ms", or a layout shift score such as "0.05", with its unit apart.
 * The units are the SI symbols, the same in every language the dashboard speaks.
 */
export function vitalParts(metric: VitalMetric, value: number): { value: string; unit: string } {
  const number = (n: number, digits: number) => formatted(n, digits, digits);
  if (metric === "cls") return { value: number(value / 1000, value < 10 ? 3 : 2), unit: "" };
  if (value >= 1000) return { value: number(value / 1000, 2), unit: "s" };
  return { value: number(value, 0), unit: "ms" };
}

function vitalText(metric: VitalMetric, value: number): string {
  const p = vitalParts(metric, value);
  return p.unit ? `${p.value} ${p.unit}` : p.value;
}

/** A threshold or axis value, shorter: "2.5 s" rather than "2.50 s". */
function tickText(metric: VitalMetric, value: number): string {
  if (metric === "cls") return formatted(value / 1000, 0, 2);
  if (value >= 1000) return `${formatted(value / 1000, 0, 1)} s`;
  return `${formatted(Math.round(value), 0, 0)} ms`;
}

function fraction(share: number, digits = 0): string {
  return new Intl.NumberFormat(intlLocale(), { style: "percent", maximumFractionDigits: digits }).format(share);
}

/** Items joined as a list is in the dashboard's language: "LCP and INP", "LCP et INP". */
function list(items: string[]): string {
  return new Intl.ListFormat(intlLocale(), { style: "long", type: "conjunction" }).format(items);
}

function Value({ metric, value, size }: { metric: VitalMetric; value: number | null; size?: "big" | "small" }) {
  if (value === null) return <span class={`vital-value${size ? ` ${size}` : ""} none`}>{t("vitals.none")}</span>;
  const p = vitalParts(metric, value);
  return (
    <span class={`vital-value${size ? ` ${size}` : ""}`}>
      {p.value}
      {p.unit ? <span class="vital-unit">{p.unit}</span> : null}
    </span>
  );
}

/** A vital's grade as a soft pill, in Google's colours. */
function GradePill({ metric, value }: { metric: VitalMetric; value: number | null }) {
  if (value === null) return null;
  const g = grade(metric, value);
  return <span class={`grade-pill ${g}`}>{t(`vitals.grade.${g}`)}</span>;
}

/** The change in a vital's p75 against the compared period, where lower is better. */
function VitalDelta({ now, before }: { now: number | null; before: number | null | undefined }) {
  if (now === null || before === null || before === undefined || before === 0) return null;
  const c = (now - before) / before;
  if (Math.abs(c) < 0.005) return <span class="delta flat">{t("delta.none")}</span>;
  return (
    <span class={`delta ${c < 0 ? "up" : "down"}`} title={t("delta.title")}>
      {`${c > 0 ? "↑" : "↓"} ${fraction(Math.abs(c), 1)}`}
    </span>
  );
}

/** Where a vital's scale ends: half again past the poor line, far enough to show a slow p90. */
const scaleEnd = (metric: VitalMetric) => BANDS[metric][1] * 1.5;
const along = (metric: VitalMetric, n: number) => `${Math.min(100, (n / scaleEnd(metric)) * 100).toFixed(2)}%`;

/**
 * Where a vital stands on Google's scale: the good, needs improvement, and poor ranges side by side, a bar from
 * the p50 to the p90, and a pin on the p75, which is what Google grades.
 */
function Scale({ metric, p50, p75, p90, small }: { metric: VitalMetric; p50?: number | null; p75: number | null; p90?: number | null; small?: boolean }) {
  const [good, poor] = BANDS[metric];
  const at = (n: number) => along(metric, n);
  return (
    <span class={small ? "scale small" : "scale"} aria-hidden="true">
      <span class="scale-track">
        <span class="zone good" style={{ width: at(good) }} />
        {/* Each range starts a pixel under the one before, so rounding never leaves a gap between them. */}
        <span class="zone improve" style={{ left: `calc(${at(good)} - 1px)`, width: `calc(${at(poor)} - ${at(good)} + 1px)` }} />
        <span class="zone poor" style={{ left: `calc(${at(poor)} - 1px)`, right: 0 }} />
        {p50 !== undefined && p90 !== undefined && p50 !== null && p90 !== null ? <span class="scale-range" style={{ left: at(p50), width: `calc(${at(p90)} - ${at(p50)})` }} /> : null}
        {p75 !== null ? <span class={`scale-pin ${grade(metric, p75)}`} style={{ left: at(p75) }} /> : null}
      </span>
      {small ? null : (
        <span class="scale-ticks">
          <span style={{ left: at(good) }}>{tickText(metric, good)}</span>
          <span style={{ left: at(poor) }}>{tickText(metric, poor)}</span>
        </span>
      )}
    </span>
  );
}

/**
 * A vital's p75 through the range as a soft area in the colour of its grade, with the good line drawn faintly
 * behind it, so the room left before it would slip shows at a glance.
 */
function TileTrend({ metric, values }: { metric: VitalMetric; values: Array<number | null> }) {
  const fade = `tile-fade${useId()}`;
  const known = values.filter((v): v is number => v !== null);
  if (known.length < 2) return <svg class="tile-trend" viewBox="0 0 120 36" aria-hidden="true" />;
  const [good] = BANDS[metric];
  const top = Math.max(good * 1.25, ...known) * 1.08;
  const x = (i: number) => (i / (values.length - 1)) * 120;
  const y = (v: number) => 34 - (v / top) * 32;
  const points = values.map((v, i) => (v === null ? null : ([x(i), y(v)] as const))).filter((p): p is readonly [number, number] => p !== null);
  const line = points.map(([px, py], i) => `${i ? "L" : "M"}${px.toFixed(1)} ${py.toFixed(1)}`).join("");
  const last = known[known.length - 1]!;
  const g = grade(metric, last);
  return (
    <svg class={`tile-trend ${g}`} viewBox="0 0 120 36" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id={fade} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" class="tile-fade-top" />
          <stop offset="1" class="tile-fade-bottom" />
        </linearGradient>
      </defs>
      <line class="tile-good" x1={0} x2={120} y1={y(good)} y2={y(good)} />
      <path class="tile-area" d={`${line}L${points[points.length - 1]![0].toFixed(1)} 36L${points[0]![0].toFixed(1)} 36Z`} style={{ fill: `url(#${fade})` }} />
      <path class="tile-line" d={line} />
    </svg>
  );
}

/** One vital as a tile: what it is, its p75 with its grade and change, and its path through the range. */
function VitalTile({ metric, v, onOpen }: { metric: VitalMetric; v: Summary; onOpen: () => void }) {
  const g = v.p75 === null ? "" : grade(metric, v.p75);
  return (
    <button
      type="button"
      class={`vital-tile ${g}${CORE.includes(metric) ? " core" : ""}`}
      onClick={onOpen}
      title={t(`vitals.name.${metric}`)}
      aria-label={v.p75 === null ? t(`vitals.name.${metric}`) : t("vitals.rowLabel", { name: t(`vitals.name.${metric}`), value: vitalText(metric, v.p75), grade: t(`vitals.grade.${g as Grade}`) })}
    >
      <span class="vital-tile-head">
        <b>{t(`vitals.short.${metric}`)}</b>
        <GradePill metric={metric} value={v.p75} />
      </span>
      <Value metric={metric} value={v.p75} />
      {v.n === 0 ? <span class="vital-tile-wait">{t(`vitals.wait.${metric}`)}</span> : null}
      <span class="vital-tile-foot">
        <VitalDelta now={v.p75} before={v.previous} />
        <TileTrend metric={metric} values={v.series.p75} />
      </span>
      {v.n ? (
        <span class="tile-split">
          <span class="tile-split-bar" aria-hidden="true">
            {(["good", "improve", "poor"] as Grade[]).map((g) => (v[g] > 0 ? <span class={`split ${g}`} style={{ width: `${v[g] * 100}%` }} /> : null))}
          </span>
          <span class="tile-split-share">{t("vitals.goodShare", { share: fraction(v.good) })}</span>
        </span>
      ) : null}
    </button>
  );
}

/**
 * Google's own verdict on a site: it passes when the p75 of LCP, INP, and CLS are all good. INP is left out when
 * nobody interacted; with no LCP or CLS measured there is no verdict.
 */
function Verdict({ data }: { data: VitalsReport }) {
  const id = useId();
  if (data.metrics.lcp.p75 === null || data.metrics.cls.p75 === null) return null;
  // A handful of page loads can pass or fail by chance, so the verdict waits for enough of them.
  const thin = data.metrics.lcp.n < FEW || data.metrics.cls.n < FEW;
  const failing = CORE.filter((m) => data.metrics[m].p75 !== null && grade(m, data.metrics[m].p75!) !== "good");
  const worst = failing.some((m) => grade(m, data.metrics[m].p75!) === "poor") ? "poor" : "improve";
  return (
    <button type="button" class={`verdict has-tip ${thin ? "thin" : failing.length ? worst : "good"}`} aria-describedby={id}>
      <svg viewBox="0 0 16 16" aria-hidden="true">
        {thin ? <path d="M8 4v4l2.5 1.5" /> : failing.length ? <path d="M8 4.5v4.2M8 11.3v.2" /> : <path d="M4.5 8.3l2.3 2.3 4.7-5" />}
      </svg>
      {thin ? t("vitals.verdictThin") : failing.length ? t("vitals.verdictFail", { names: list(failing.map((m) => t(`vitals.short.${m}`))) }) : t("vitals.verdictPass")}
      <span class="hover-tip" role="tooltip" id={id}>
        {t(thin ? "vitals.verdictThinNote" : "vitals.verdictNote")}
      </span>
    </button>
  );
}

function DeviceSwitch({ devices, onChange }: { devices: Devices; onChange: (d: Devices) => void }) {
  const options: Array<[Devices, string]> = [
    ["", t("vitals.allDevices")],
    ["mobile", label("device", "mobile")],
    ["desktop", label("device", "desktop")],
  ];
  return (
    <div class="segmented small" role="group" aria-label={t("vitals.devices")}>
      {options.map(([value, text]) => (
        <button type="button" aria-pressed={devices === value} class={devices === value ? "seg on" : "seg"} onClick={() => onChange(value)}>
          {text}
        </button>
      ))}
    </div>
  );
}

/**
 * Core Web Vitals: how fast the site feels to the people visiting it, measured in their browsers. Shown for a
 * site that measures them, or that did in the range.
 */
export function VitalsPanel({ view, site }: { view: View; site: Site }) {
  const [data, setData] = useState<VitalsReport | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<VitalMetric | null>(null);
  const [devices, setDevices] = useState<Devices>("");
  const [loading, setLoading] = useState(true);
  // Another site starts afresh, so nothing of the last one shows while the new one loads.
  useEffect(() => {
    setData(null);
    setDevices("");
    setOpen(null);
  }, [site.id]);
  // A site with vitals off asks for nothing. One connected to an install too old to say asks, and shows what it has.
  const off = site.vitals === false;
  // A device filter on the whole dashboard already picks the devices, so the switch steps aside for it.
  const filtered = view.filters.some((f) => f.dimension === "device");
  const scoped = useMemo<View>(
    () => (devices && !filtered ? { ...view, filters: [...view.filters, { dimension: "device", op: "is", value: devices }] } : view),
    [view, devices, filtered],
  );
  useEffect(() => {
    if (off) return;
    let live = true;
    setError("");
    setLoading(true);
    api
      .vitals(scoped)
      .then((r) => live && setData(r))
      .catch((e: Error) => live && setError(e.message))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [scoped, off]);
  if (off || (!site.vitals && !devices && (!data || data.loads === 0))) return null;
  const passed = data && data.passed.measured ? data.passed.passed / data.passed.measured : null;
  const before = data?.previousPassed?.measured ? data.previousPassed.passed / data.previousPassed.measured : null;
  return (
    <section class={loading && data ? "panel full vitals refreshing" : "panel full vitals"} aria-labelledby="vitals-title" aria-busy={loading}>
      <div class="panel-head">
        <h2 id="vitals-title">
          {t("vitals.title")}
          {data && data.loads ? <span class="aside">{tn("vitals.loads", data.loads, { n: count(data.loads) })}</span> : null}
        </h2>
        <div class="vitals-tools">
          {data && data.loads ? <Verdict data={data} /> : null}
          {filtered ? null : <DeviceSwitch devices={devices} onChange={setDevices} />}
        </div>
      </div>
      {error ? <p class="failure" role="alert">{error}</p> : null}
      {!data && !error ? <Loading /> : null}
      {data && data.loads === 0 ? <Empty icon="clock" title={t(devices ? "vitals.noneOnDevice" : "vitals.waitingTitle")} hint={devices ? undefined : t("vitals.waiting")} /> : null}
      {data && data.loads > 0 ? (
        <>
          {passed !== null ? (
            <p class="vitals-line">
              {/* One run of text, so on a phone the sentence wraps as words and its "?" stays at its end. */}
              <span class="vitals-sentence">
                {rich("vitals.headline", { share: <strong>{fraction(passed)}</strong> })}{" "}
                <button type="button" class="mix-help has-tip" aria-label={t("vitals.howPassed")} aria-describedby="vitals-passed-note" onPointerEnter={fitTip} onFocus={fitTip}>
                  ?
                  <span class="hover-tip" role="tooltip" id="vitals-passed-note">
                    {t("vitals.passedNote")}
                  </span>
                </button>
              </span>
              {before !== null ? (
                <span class={`vitals-was ${passed >= before ? "up" : "down"}`} title={t("delta.title")}>
                  {Math.abs(passed - before) < 0.005 ? t("delta.none") : `${passed > before ? "↑" : "↓"} ${tn("vitals.points", Math.abs(Math.round((passed - before) * 100)), { n: Math.abs(Math.round((passed - before) * 100)) })}`}
                </span>
              ) : null}
            </p>
          ) : null}
          <div class="vital-tiles">
            {ORDER.map((m) => (
              <VitalTile metric={m} v={data.metrics[m]} onOpen={() => setOpen(m)} />
            ))}
          </div>
        </>
      ) : null}
      {open && data ? (
        <VitalSheet metric={open} data={data} devices={filtered ? null : devices} onDevices={setDevices} onPick={setOpen} onClose={() => setOpen(null)} />
      ) : null}
    </section>
  );
}

/**
 * A vital's scale drawn large, as the top of its sheet: the ranges, the p50 to p90 bar, and the p75 pin named
 * above it, with the good and poor lines carried down through the bars of the spread under it.
 */
function BigScale({ metric, v }: { metric: VitalMetric; v: Summary }) {
  const [good, poor] = BANDS[metric];
  const at = (n: number) => along(metric, n);
  return (
    <div class="big-scale" aria-hidden="true">
      <div class="big-scale-marks">
        {v.p75 !== null ? (
          <span class="big-mark p75" style={{ left: at(v.p75) }}>
            <b>p75</b> {vitalText(metric, v.p75)}
          </span>
        ) : null}
      </div>
      <Scale metric={metric} p50={v.p50} p75={v.p75} p90={v.p90} />
      {/* So the bars below line up with the scale, the range lines run down through them. */}
      <span class="big-scale-lines">
        <span style={{ left: at(good) }} />
        <span style={{ left: at(poor) }} />
      </span>
    </div>
  );
}

/**
 * How far a vital's score is from the next grade: the room it has before it slips while it is good, and how far
 * over the line it is when it is not, which is how much it needs to come down.
 */
function headroom(metric: VitalMetric, value: number): string {
  const [good, poor] = BANDS[metric];
  const g = grade(metric, value);
  if (g === "good") return t("vitals.spare", { value: vitalText(metric, good - value) });
  return t(g === "improve" ? "vitals.overGood" : "vitals.overPoor", { value: vitalText(metric, value - (g === "improve" ? good : poor)) });
}

/**
 * The vitals in full. A scoreboard across the top picks one; below it, its score and what helps it, beside
 * its scale drawn large over how page loads spread; then its slowest pages and its path through the range.
 */
function VitalSheet({
  metric,
  data,
  devices,
  onDevices,
  onPick,
  onClose,
}: {
  metric: VitalMetric;
  data: VitalsReport;
  devices: Devices | null;
  onDevices: (d: Devices) => void;
  onPick: (m: VitalMetric) => void;
  onClose: () => void;
}) {
  const v = data.metrics[metric];
  const [picked, setBy] = useState<"pages" | "countries">("pages");
  const slowest = <T extends Record<VitalMetric, number | null>>(rows: T[]) => rows.filter((r) => r[metric] !== null).sort((a, b) => b[metric]! - a[metric]!);
  const pages = slowest(data.pages);
  const countries = slowest(data.countries ?? []);
  // Back to pages when there are no countries for this vital or these devices, as the switch is not shown then.
  const by = countries.length ? picked : "pages";
  return (
    <Sheet
      title={t("vitals.title")}
      sub={tn("vitals.loads", data.loads, { n: count(data.loads) })}
      action={devices === null ? undefined : <DeviceSwitch devices={devices} onChange={onDevices} />}
      wide
      extra="vital-sheet"
      onClose={onClose}
    >
      <div class="vital-sheet-body">
        <div class="scoreboard" role="group" aria-label={t("vitals.title")}>
          {ORDER.map((m) => {
            const value = data.metrics[m].p75;
            return (
              <button type="button" aria-pressed={m === metric} class={`score-tab${m === metric ? " on" : ""}${value === null ? "" : ` ${grade(m, value)}`}`} onClick={() => onPick(m)}>
                <span class="score-tab-name">
                  {value === null ? null : <span class="grade-dot" aria-hidden="true" />}
                  {t(`vitals.short.${m}`)}
                </span>
                <span class={value === null ? "score-tab-value none" : "score-tab-value"}>{value === null ? t("vitals.none") : vitalText(m, value)}</span>
              </button>
            );
          })}
        </div>

        <div class="vital-hero">
          <div class="vital-hero-figure">
            <h3 class="vital-hero-name">
              {t(`vitals.name.${metric}`)}
              <span>{t(`vitals.short.${metric}`)}</span>
            </h3>
            <span class="vital-hero-score">
              <Value metric={metric} value={v.p75} size="big" />
              <GradePill metric={metric} value={v.p75} />
            </span>
            <span class="vital-figure-foot">
              <span class="vital-stat-label">{t("vitals.scoreNote")}</span>
              <VitalDelta now={v.p75} before={v.previous} />
            </span>
            {v.p75 !== null ? <p class={`vital-says ${grade(metric, v.p75)}`}>{headroom(metric, v.p75)}</p> : null}
            {v.n > 0 && v.n < FEW ? <p class="vital-few">{tn("vitals.few", v.n, { n: exact(v.n) })}</p> : null}
            {v.n === 0 ? null : <dl class="vital-others">
              {(["p50", "p90"] as Pct[]).map((p) => (
                <div>
                  <dt>{p}</dt>
                  <dd>{v[p] === null ? t("vitals.none") : vitalText(metric, v[p]!)}</dd>
                </div>
              ))}
            </dl>}
          </div>
          {v.n === 0 ? (
            <div class="vital-hero-empty">
              <Empty icon="clock" title={t("vitals.noneYet", { name: t(`vitals.short.${metric}`) })} hint={t(`vitals.noneHint.${metric}`)} />
            </div>
          ) : (
            <div class="vital-hero-chart">
              <BigScale metric={metric} v={v} />
              <Histogram metric={metric} v={v} />
              <p class="vital-hero-split">
                {(["good", "improve", "poor"] as Grade[]).map((g) => (
                  <span class={g}>
                    <b>{fraction(v[g])}</b> {t(`vitals.grade.${g}`)}
                  </span>
                ))}
                <span class="vital-hero-n">{tn("vitals.loads", v.n, { n: exact(v.n) })}</span>
              </p>
            </div>
          )}
        </div>

        <div class="vital-notes">
          <div class="vital-note">
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <rect x="3" y="7" width="14" height="6" rx="1.5" />
              <path d="M6.5 7v2.5M10 7v3.5M13.5 7v2.5" />
            </svg>
            <div>
              <h4>{t("vitals.measures")}</h4>
              <p>{t(`vitals.what.${metric}`)}</p>
            </div>
          </div>
          <div class="vital-note helps">
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M7.5 14.5h5M8.3 17h3.4M10 3a5 5 0 0 0-2.9 9.1c.5.4.8.9.8 1.4h4.2c0-.5.3-1 .8-1.4A5 5 0 0 0 10 3z" />
            </svg>
            <div>
              <h4>{t("vitals.helps")}</h4>
              <p>{t(`vitals.help.${metric}`)}</p>
            </div>
          </div>
        </div>

        <section class="vital-section ruled">
          <div class="vital-section-head">
            <h3>{t(by === "pages" ? "vitals.slowPages" : "vitals.slowCountries")}</h3>
            <div class="vital-section-tools">
              <span class="aside">{t(by === "pages" ? "vitals.slowPagesNote" : "vitals.slowCountriesNote")}</span>
              {countries.length ? (
                <div class="segmented small" role="group" aria-label={t("vitals.slowBy")}>
                  {(["pages", "countries"] as const).map((b) => (
                    <button type="button" aria-pressed={by === b} class={by === b ? "seg on" : "seg"} onClick={() => setBy(b)}>
                      {t(b === "pages" ? "vitals.byPages" : "vitals.byCountries")}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
          {(by === "pages" ? pages : countries).length === 0 ? <Empty size="line" icon="clock" title={t("vitals.noRows")} /> : null}
          <ol class="vital-rows pages">
            {(by === "pages"
              ? pages.map((p) => ({ key: p.path, name: readablePath(p.path), title: p.path, loads: p.loads, value: p[metric] }))
              : countries.map((c) => ({ key: c.country, name: `${flag(c.country)} ${countryName(c.country)}`, title: countryName(c.country), loads: c.loads, value: c[metric] }))
            ).map((row) => (
              <li>
                <div class="vital-row static">
                  <span class="vital-name">
                    <b class="path" title={row.title}>{row.name}</b>
                    <span>{tn("vitals.pageLoads", row.loads, { n: count(row.loads) })}</span>
                  </span>
                  <Scale metric={metric} p75={row.value} small />
                  <span class="vital-figure">
                    <Value metric={metric} value={row.value} size="small" />
                    <GradePill metric={metric} value={row.value} />
                  </span>
                </div>
              </li>
            ))}
          </ol>
        </section>

        <section class="vital-section boxed">
            <div class="vital-section-head">
              <h3>{t("vitals.overTime")}</h3>
              <ul class="trend-key" aria-hidden="true">
                <li class="line">p75</li>
                <li class="band">{t("vitals.rangeKey")}</li>
              </ul>
            </div>
            <Trend metric={metric} v={v} starts={data.starts} interval={data.range.interval} timezone={data.range.timezone} />
        </section>
      </div>
    </Sheet>
  );
}

/** Watches an element's width, for charts drawn to fit it. */
function useWidth(initial: number): [RefObject<HTMLDivElement | null>, number] {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(initial);
  // Measured before the first paint, so the chart is drawn at its own width from the start, not at `initial`
  // and then again at the real width a frame later.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measured = el.getBoundingClientRect().width;
    if (measured) setWidth(Math.max(240, measured));
    const observer = new ResizeObserver(([entry]) => entry && setWidth(Math.max(240, entry.contentRect.width)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [box, width];
}

/**
 * How page loads spread across a vital's values: a bar for each step of the scale, coloured by the range it
 * falls in, with the p50, p75, and p90 marked above it. The last bar holds everything past the scale's end.
 */
function Histogram({ metric, v }: { metric: VitalMetric; v: Summary }) {
  const [box, width] = useWidth(800);
  const [hover, setHover] = useState<number | null>(null);
  const height = 130;
  const top = 6;
  const bottom = 2;
  const end = scaleEnd(metric);
  const bins = v.bins;
  const most = Math.max(1, ...bins.map((b) => b.n));
  const total = bins.reduce((sum, b) => sum + b.n, 0);
  const gap = 3;
  const w = width / bins.length;
  const x = (value: number) => Math.min(width, (value / end) * width);
  const y = (n: number) => top + (height - top - bottom) * (1 - n / most);
  const from = (i: number) => (i === 0 ? 0 : bins[i - 1]!.to);
  return (
    <div class="histogram" ref={box} onPointerLeave={() => setHover(null)}>
      <svg width={width} height={height} role="img" aria-label={t("vitals.histLabel", { name: t(`vitals.name.${metric}`) })}>
        {bins.map((b, i) => (
          <rect
            class={`bin ${grade(metric, b.to)}${hover === i ? " on" : ""}`}
            x={i * w + gap / 2}
            y={y(b.n)}
            width={Math.max(1, w - gap)}
            height={Math.max(b.n ? 2 : 0, height - bottom - y(b.n))}
            rx={3}
            onPointerEnter={() => setHover(i)}
          />
        ))}
        <line class="gridline base" x1={0} x2={width} y1={height - bottom} y2={height - bottom} />
        {v.p75 !== null ? <line class="hist-p75" x1={x(v.p75)} x2={x(v.p75)} y1={top} y2={height - bottom} /> : null}
      </svg>
      {hover !== null && bins[hover] ? (
        <div class={hover > bins.length * 0.6 ? "tip left" : "tip"} style={{ left: `${(hover + 0.5) * w}px`, top: "8px" }}>
          <span class="tip-when">
            {hover === bins.length - 1
              ? t("vitals.andOver", { value: vitalText(metric, from(hover)) })
              : t("vitals.binRange", { from: vitalText(metric, from(hover)), to: vitalText(metric, bins[hover]!.to) })}
          </span>
          <span class="tip-row">
            <span class="tip-label">{tn("vitals.pageLoads", bins[hover]!.n, { n: exact(bins[hover]!.n) })}</span>
            <b>{total ? fraction(bins[hover]!.n / total) : ""}</b>
          </span>
          <span class={`tip-grade ${grade(metric, bins[hover]!.to)}`}>
            <span class="grade-dot" aria-hidden="true" />
            {t(`vitals.grade.${grade(metric, bins[hover]!.to)}`)}
          </span>
        </div>
      ) : null}
    </div>
  );
}


/**
 * A vital through the range: its p75 as a smooth line in the colour of its grade, over a soft band from the p50
 * to the p90, with the good and poor lines across it and the latest value at its end.
 */
function Trend({ metric, v, starts, interval, timezone }: { metric: VitalMetric; v: Summary; starts: number[]; interval: string; timezone: string }) {
  const fade = `trend-fade${useId()}`;
  const [box, width] = useWidth(720);
  const [hover, setHover] = useState<number | null>(null);
  const height = 250;
  const pad = { top: 16, right: 64, bottom: 30 };
  const values = v.series.p75;
  const [good, poor] = BANDS[metric];
  const known = [...values, ...v.series.p90].filter((n): n is number => n !== null);
  // A round top a little past the poor line or the slowest p90, whichever is higher.
  const raw = Math.max(poor * 1.15, ...known) * 1.06;
  const step = metric === "cls" ? 50 : raw > 4000 ? 1000 : raw > 1500 ? 500 : 100;
  const top = Math.ceil(raw / step) * step;
  const left = 12 + Math.max(...[top, good, poor].map((n) => tickText(metric, n).length)) * 6.5;
  const w = Math.max(10, width - left - pad.right);
  const h = height - pad.top - pad.bottom;
  const x = (i: number) => left + (values.length <= 1 ? w / 2 : (i / (values.length - 1)) * w);
  const y = (n: number) => pad.top + h - (Math.min(n, top) / top) * h;
  // The buckets with all three percentiles, in runs of neighbours: the line and band break over a bucket with
  // nothing measured, rather than draw straight across it as if it had been.
  const at = values.map((_, i) => i).filter((i) => values[i] !== null && v.series.p50[i] !== null && v.series.p90[i] !== null);
  const runs: number[][] = [];
  for (const i of at) {
    const run = runs[runs.length - 1];
    if (run && run[run.length - 1] === i - 1) run.push(i);
    else runs.push([i]);
  }
  // A run of one is a dot's worth of line, drawn as a short flat stroke so it shows.
  const path = (run: number[], of: Array<number | null>) => (run.length > 1 ? smooth(run.map(x), run.map((i) => y(of[i]!))) : `M${x(run[0]!) - 2},${y(of[run[0]!]!)}L${x(run[0]!) + 2},${y(of[run[0]!]!)}`);
  const line = runs.map((run) => path(run, values)).join("");
  const band = runs
    .filter((run) => run.length > 1)
    .map((run) => `${path(run, v.series.p90)}${smooth([...run].reverse().map(x), [...run].reverse().map((i) => y(v.series.p50[i]!))).replace(/^M/, "L")}Z`)
    .join("");
  const last = at.length ? at[at.length - 1]! : null;
  const g = last === null ? "good" : grade(metric, values[last]!);
  // About one date for every 110 pixels, always the first and the last.
  const every = Math.max(1, Math.ceil(values.length / Math.max(2, Math.floor(w / 110))));
  const dates = values.map((_, i) => i).filter((i) => i % every === 0 && values.length - 1 - i >= every / 2);
  if (values.length > 1) dates.push(values.length - 1);
  // Gridlines on round steps, at most five, leaving out any that would crowd the good and poor lines.
  const steps = metric === "cls" ? [25, 50, 100, 200, 500] : [100, 200, 250, 500, 1000, 2000, 5000, 10_000];
  const gridStep = steps.find((n) => top / n <= 5) ?? steps[steps.length - 1]!;
  const grid = Array.from({ length: Math.floor(top / gridStep) }, (_, i) => (i + 1) * gridStep).filter((n) => Math.abs(n - good) > top * 0.1 && Math.abs(n - poor) > top * 0.1);
  const pick = (clientX: number) => {
    const rect = box.current?.getBoundingClientRect();
    if (!rect || values.length === 0) return;
    const i = Math.round(((clientX - rect.left - left) / w) * (values.length - 1));
    setHover(Math.max(0, Math.min(values.length - 1, i)));
  };
  if (at.length < 2) return <Empty size="line" icon="clock" title={t("vitals.noTrend")} />;
  return (
    <div class={`vital-trend ${g}`} ref={box} onPointerMove={(e) => pick(e.clientX)} onPointerLeave={() => setHover(null)}>
      <svg width={width} height={height} role="img" aria-label={t("vitals.chartLabel", { name: t(`vitals.name.${metric}`) })}>
        <defs>
          <linearGradient id={fade} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" class="trend-fade-top" />
            <stop offset="1" class="trend-fade-bottom" />
          </linearGradient>
        </defs>
        {grid.map((n) => (
          <>
            <line class="gridline" x1={left} x2={left + w} y1={y(n)} y2={y(n)} />
            <text class="axis" x={left - 10} y={y(n) + 4} text-anchor="end">
              {tickText(metric, n)}
            </text>
          </>
        ))}
        <line class="gridline base" x1={left} x2={left + w} y1={y(0)} y2={y(0)} />
        <text class="axis" x={left - 10} y={y(0) + 4} text-anchor="end">
          0
        </text>
        {(["good", "poor"] as const).map((band) => {
          const n = band === "good" ? good : poor;
          return (
            <g class={`trend-line-${band}`}>
              <line x1={left} x2={left + w} y1={y(n)} y2={y(n)} />
              <text class="axis" x={left - 10} y={y(n) + 4} text-anchor="end">
                {tickText(metric, n)}
              </text>
            </g>
          );
        })}
        {band ? <path class="trend-band" d={band} style={{ fill: `url(#${fade})` }} /> : null}
        {line ? <path class="trend-p75" d={line} /> : null}
        {last !== null ? (
          <>
            <circle class="trend-end" cx={x(last)} cy={y(values[last]!)} r={4} />
            {hover === null ? (
              <text class="trend-end-label" x={x(last) + 10} y={y(values[last]!) + 4}>
                {vitalText(metric, values[last]!)}
              </text>
            ) : null}
          </>
        ) : null}
        {dates.map((i) =>
          starts[i] !== undefined ? (
            <text class="axis" x={x(i)} y={height - 8} text-anchor={i === 0 ? "start" : i === values.length - 1 ? "end" : "middle"}>
              {bucketLabel(starts[i]!, interval, timezone)}
            </text>
          ) : null,
        )}
        {hover !== null && values[hover] !== null && values[hover] !== undefined ? (
          <>
            <line class="cursor" x1={x(hover)} x2={x(hover)} y1={pad.top} y2={pad.top + h} />
            {(["p90", "p50"] as Pct[]).map((p) => (v.series[p][hover] !== null ? <circle class="trend-dot faint" cx={x(hover)} cy={y(v.series[p][hover]!)} r={3} /> : null))}
            <circle class={`trend-dot ${grade(metric, values[hover]!)}`} cx={x(hover)} cy={y(values[hover]!)} r={5} />
          </>
        ) : null}
      </svg>
      {hover !== null && starts[hover] !== undefined ? (
        <div class={x(hover) > width * 0.55 ? "tip left" : "tip"} style={{ left: `${x(hover)}px` }}>
          <span class="tip-when">{bucketLabel(starts[hover]!, interval, timezone)}</span>
          {(["p90", "p75", "p50"] as Pct[]).map((p) => (
            <span class={p === "p75" ? "tip-row strong" : "tip-row"}>
              <span class="tip-label">{p}</span>
              <b>{v.series[p][hover] === null || v.series[p][hover] === undefined ? t("vitals.none") : vitalText(metric, v.series[p][hover]!)}</b>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
