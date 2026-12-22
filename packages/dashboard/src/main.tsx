import { Loading } from "./loading.js";
import { Avatar } from "./site-avatar.js";
import { Fragment, render } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ApiError, accounts, api, base, cms, download, embedLive, embedOrigin, forgetReports, install, onEmbedExpired, share, shared, viewParams, type Person, type Realtime, signIn, signOut, type Filter, type Point, type Range, type Site, type Stats, type View } from "./api.js";
import { Chart, asSeries } from "./chart.js";
import { change, day, exact, todayIn } from "./format.js";
import { FilterChips, FilterDrawer, MAX_FILTERS } from "./filters.js";
import { Icon } from "./icons.js";
import { LANGUAGES, currentLocale, hasKey, initialLocale, rich, setLocale, t, tn, type Key } from "./i18n.js";
import { MAX_CHARTED, METRICS, metric, metricHint, metricLabel, type MetricKey } from "./metrics.js";
import { LinksPanel, Sheet } from "./links.js";
import { AddSiteForm, AllSites, FirstSite, SiteMenu } from "./sites.js";
import { inOrder, saveOrder, savedOrder } from "./site-order.js";
import { AccountSheet } from "./account.js";
import { AssistantDrawer } from "./assistant.js";
import { forgetChats } from "./assistant-action.js";
import { Panel, Rhythm, bounce, timeOnPage, type Tab } from "./panel.js";
import { ComparePicker, DEFAULT_PERIOD, PERIODS, Picker, rangeText, whenText, type CompareMode } from "./picker.js";
import { RealtimeModal } from "./realtime.js";
import { ConversionsPanel } from "./goals.js";
import { Install, SettingsModal, isSection, type Section } from "./settings.js";
import { fitFrame, openInTab, opening, openingIn, viewportTop } from "./open.js";
import { applyTheme, isDark, onThemeChange, setTheme, themeChoice, type ThemeChoice } from "./theme.js";
import { AI_AGENTS } from "../../sdk/src/data/agents.js";
import { VitalsPanel } from "./vitals.js";
import "./style.css";

/** A fresh dashboard compares with nothing; the cards show changes once a comparison is picked. */
const DEFAULT_COMPARE: CompareMode = "off";

/** A real calendar date as YYYY-MM-DD, or "" for anything else, so a mistyped link falls back to the default range. */
function dateParam(value: string | null): string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return "";
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : "";
}

function readView(): View {
  const q = new URLSearchParams(location.search);
  const filters: Filter[] = [];
  for (const raw of q.getAll("filter")) {
    const [dimension, op, ...rest] = raw.split(":");
    if (dimension && (op === "is" || op === "not" || op === "contains")) filters.push({ dimension, op, value: rest.join(":") });
  }
  const compare = (["previous", "year", "custom", "off"].includes(q.get("compare") ?? "") ? q.get("compare") : DEFAULT_COMPARE) as CompareMode;
  const compareFrom = dateParam(q.get("compare_from"));
  const compareTo = dateParam(q.get("compare_to"));
  const from = dateParam(q.get("from"));
  const to = dateParam(q.get("to"));
  return {
    site: q.get("site") ?? "",
    period: q.get("period") === "custom" && !(from && to) ? DEFAULT_PERIOD : (q.get("period") ?? DEFAULT_PERIOD),
    ...(from && to ? { from, to } : { from: "", to: "" }),
    filters,
    compare: q.get("period") === "all" ? "off" : compare === "custom" && !(compareFrom && compareTo) ? DEFAULT_COMPARE : compare,
    compareFrom,
    compareTo,
  };
}

function readCharted(): MetricKey[] {
  const keys = (new URLSearchParams(location.search).get("chart") ?? "").split(",").filter((k) => metric(k)) as MetricKey[];
  return keys.length ? keys.slice(0, MAX_CHARTED) : ["visitors"];
}

function writeUrl(view: View, charted: MetricKey[]) {
  // Inside a CMS the frame keeps the address it was opened at, so reloading it says its ticket was used.
  if (embedOrigin) return;
  const q = new URLSearchParams();
  if (view.site) q.set("site", view.site);
  if (view.from && view.to) {
    q.set("from", view.from);
    q.set("to", view.to);
  } else if (view.period !== DEFAULT_PERIOD) {
    q.set("period", view.period);
  }
  for (const f of view.filters) q.append("filter", `${f.dimension}:${f.op}:${f.value}`);
  if (view.compare !== DEFAULT_COMPARE) q.set("compare", view.compare);
  if (view.compare === "custom") {
    q.set("compare_from", view.compareFrom);
    q.set("compare_to", view.compareTo);
  }
  if (charted.join(",") !== "visitors") q.set("chart", charted.join(","));
  const search = q.toString();
  history.replaceState(null, "", search ? `?${search}` : location.pathname);
}

const isPeriod = (p: string) => (PERIODS as readonly string[]).includes(p);

function Delta({ now, before, lowerIsBetter, compared }: { now: number; before: number | undefined; lowerIsBetter?: boolean; compared?: boolean }) {
  const c = change(now, before);
  // A compared period with no visits at all has nothing to compare with. One that had visits but none
  // of this has no percentage, so the card says it rose from zero.
  if (c === null && before === 0 && compared) {
    if (!now) return <span class="delta flat" title={t("delta.title")}>{t("delta.none")}</span>;
    return <span class={`delta ${lowerIsBetter ? "down" : "up"}`} title={t("delta.title")}>{`↑ ${t("delta.fromNone")}`}</span>;
  }
  if (c === null) return <span class="delta" />;
  const flat = Math.abs(c) < 0.005;
  const good = lowerIsBetter ? c < 0 : c > 0;
  return (
    <span class={`delta ${flat ? "flat" : good ? "up" : "down"}`} title={t("delta.title")}>
      {flat ? t("delta.none") : `${c > 0 ? "↑" : "↓"} ${Math.abs(Math.round(c * 100))}%`}
    </span>
  );
}

/** A metric's shape through the range, faint along the bottom of its card. */
function MetricSpark({ values }: { values: number[] }) {
  const top = Math.max(...values);
  const bottom = Math.min(...values);
  const span = top - bottom || 1;
  const step = 100 / Math.max(1, values.length - 1);
  const line = values.map((v, i) => `${i ? "L" : "M"}${(i * step).toFixed(2)} ${(30 - ((v - bottom) / span) * 26).toFixed(2)}`).join("");
  return (
    <svg class="metric-spark" viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true">
      <path class="metric-spark-area" d={`${line}L100 32L0 32Z`} />
      <path class="metric-spark-line" d={line} />
    </svg>
  );
}

/** The live count. Before a site's first visit there is nothing to watch, so it is plain text, not a button. */
function Live({ site, ready }: { site: string; ready: boolean }) {
  const [data, setData] = useState<Realtime | null>(null);
  const n = data?.visitors ?? null;
  useEffect(() => {
    let live = true;
    const load = () => api.realtime(site).then((r) => live && setData(r)).catch(() => {});
    load();
    const timer = setInterval(load, 30_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [site]);
  const [open, setOpen] = useState(() => opening("live"));
  if (n === null) return <span class="live" role="status" aria-label={t("common.loading")}><span class="live-placeholder" aria-hidden="true" /></span>;
  if (!ready) {
    return (
      <span class="live">
        <span class="beat" aria-hidden="true" />
        {tn("app.live", n, { n: exact(n) })}
      </span>
    );
  }
  return (
    <>
      <button type="button" class="live" title={t("app.live.title")} onClick={() => openInTab("live") || setOpen(true)}>
        <span class={n > 0 ? "beat on" : "beat"} aria-hidden="true" />
        {tn("app.live", n, { n: exact(n) })}
      </button>
      {open ? <RealtimeModal site={site} initialData={data ?? undefined} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function Headline({ view, stats, previous, compare }: { view: View; stats: Stats; previous?: Stats; compare?: { from: string; to: string } }) {
  const period = isPeriod(view.period) ? view.period : DEFAULT_PERIOD;
  const when = whenText(view);
  const against =
    view.compare === "off" || !compare
      ? ""
      : view.compare === "year"
        ? t("headline.lastYear")
        : view.compare === "custom"
          ? rangeText(compare.from, compare.to)
          : view.from
            ? t("before.range")
            : t(`before.${period}` as Key);
  const c = change(stats.visitors, previous?.visitors);
  const parts = {
    who: <strong>{tn("headline.who", stats.visitors, { n: exact(stats.visitors) })}</strong>,
    verb: tn(view.filters.length ? "headline.matched" : "headline.visited", stats.visitors),
    when,
    against,
    change:
      c === null ? "" : <span class={c > 0 ? "up" : "down"}>{t(c > 0 ? "headline.more" : "headline.fewer", { pct: Math.abs(Math.round(c * 100)) })}</span>,
  };
  // Nobody in the compared range (a site younger than a year, say) leaves nothing to compare with, so the
  // sentence just says how many came.
  const key: Key = c === null || !against ? "headline.plain" : Math.abs(c) < 0.005 ? "headline.same" : c > 0 ? "headline.up" : "headline.down";
  return <p class="headline">{rich(key, parts)}</p>;
}

function App() {
  const [, setLanguage] = useState(currentLocale());
  const [sites, setSites] = useState<Site[] | null>(null);
  // The order sites were dragged into in All sites, in this browser; the menu and the first site follow it.
  const [order, setOrder] = useState<string[]>(savedOrder);
  const ordered = useMemo(() => (sites ? inOrder(sites, order) : null), [sites, order]);
  // The site shown when the address names none: the first in that order when the page loaded, so
  // moving a site to the top does not change the site on screen.
  const [firstId, setFirstId] = useState("");
  const [view, setView] = useState<View>(readView);
  // Comparison choices do not change the current-range panels or funnel counts.
  const panelView = useMemo<View>(() => ({ ...view, compare: "off", compareFrom: "", compareTo: "" }), [view.site, view.period, view.from, view.to, view.filters]);
  const [charted, setCharted] = useState<MetricKey[]>(readCharted);
  const [stats, setStats] = useState<{ range: Range; compare?: { from: string; to: string }; stats: Stats; previous?: Stats } | null>(null);
  const [points, setPoints] = useState<Point[]>([]);
  const [previousPoints, setPreviousPoints] = useState<Point[] | undefined>(undefined);
  // Coming back from connecting another Runlight: its settings open, or what went wrong shows.
  const [failure, setFailure] = useState("");
  // Kept apart from failure, which the first good load clears, so it stays until it is closed: why connecting
  // another Runlight failed, or that the owner just made themselves a viewer. A failed connection comes back
  // as a code, shown in the dashboard's own words, so a link can never put its text on screen.
  const [notice, setNotice] = useState<{ text?: string; key?: Key; error: boolean } | null>(() => {
    const code = new URLSearchParams(location.search).get("connect_error");
    // Only a code with words of its own is shown as itself; anything else reads as "failed".
    return code === null ? null : { key: (/^[a-z]+$/.test(code) && hasKey(`sites.connectError.${code}`) ? `sites.connectError.${code}` : "sites.connectError.failed") as Key, error: true };
  });
  // While older visits are still being copied into ClickHouse, the start of the oldest copied so far.
  const [moving, setMoving] = useState<number | null>(null);
  const [filtering, setFiltering] = useState(false);
  // Once the headline numbers have scrolled away, the filters follow in a bar along the top.
  const numbers = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(false);
  const [asking, setAsking] = useState(() => opening("assistant"));
  // Coming back from connecting another Runlight, the server's redirect asks for settings with ?settings=general.
  const [settingsOpen, setSettingsOpen] = useState<Section | null>(() => {
    const section = openingIn("settings");
    return section !== null ? (isSection(section) ? section : null) : new URLSearchParams(location.search).get("settings") === "general" ? "general" : null;
  });
  const openSettings = (section: Section) => openInTab(`settings:${section}`) || setSettingsOpen(section);
  const [addingSite, setAddingSite] = useState(false);
  /** Who is signed in, on the standalone server. */
  const [me, setMe] = useState<Person | null>(null);
  const [accountOpen, setAccountOpen] = useState(false);
  const [allOpen, setAllOpen] = useState(false);
  // Who is signed in, read again whenever Account or Settings closes, so a role or two-factor change shows at once.
  const refreshMe = () => {
    if (accounts) api.account().then((r) => setMe(r.account)).catch(() => {});
  };
  useEffect(refreshMe, []);
  /** The install's version, beside Powered by Runlight; a shared dashboard does not tell it. */
  const [version, setVersion] = useState("");
  useEffect(() => {
    if (!shared) api.about().then((r) => setVersion(r.version)).catch(() => {});
  }, []);
  // Without accounts (an app's own install) whoever signs in owns it; with them, only once the account says so.
  // The owner and admins set up the assistant; members and viewers use it.
  const isOwner = accounts ? me?.role === "owner" || me?.role === "admin" : true;
  /** A shared dashboard, the dashboard inside a CMS, and a viewer see the numbers and change nothing. */
  const readOnly = shared || me?.role === "viewer";
  // Settings open only for someone who may change things, and with accounts only once the account says who that
  // is, so a link that asks for them (?open=settings:people) shows a share's visitor or a viewer nothing.
  const canSet = !readOnly && (!accounts || me !== null);
  // Inside a CMS, a session that runs out shows a way to reload the admin page in place of the numbers.
  const [expired, setExpired] = useState(false);
  useEffect(() => onEmbedExpired(() => setExpired(true)), []);

  const fail = (e: Error) => {
    // A session that ended takes this tab's chats with it, so whoever signs in next does not read them.
    if (e instanceof ApiError && e.status === 401) forgetChats();
    setFailure(e instanceof ApiError && e.status === 401 ? "signed-out" : share && e instanceof ApiError && e.status === 404 ? t("share.gone") : e.message);
  };

  useEffect(() => {
    // Check setup before heavy reports run, so opening the assistant needs no loading screen.
    if (!shared) void api.assistant().catch(() => {});
    api
      .sites()
      .then((r) => {
        // Start the live count before mounting panels that request expensive reports.
        const first = inOrder(r.sites, savedOrder())[0];
        const selected = r.sites.find((s) => s.id === view.site) ?? first;
        if (selected) void api.realtime(selected.id).catch(() => {});
        setFirstId(first?.id ?? "");
        setSites(r.sites);
        setMoving(r.moving?.through ?? null);
        // A ?site= that names no site, such as one deleted since the link was made, gives way to the first.
        setView((v) => (v.site && !r.sites.some((s) => s.id === v.site) ? { ...v, site: first?.id ?? "" } : v));
      })
      .catch(fail);
  }, []);

  // The copy moves back a day at a time; its banner follows it, and goes once it is done.
  useEffect(() => {
    if (moving === null) return;
    const timer = setInterval(() => {
      api
        .sites()
        .then((r) => setMoving(r.moving?.through ?? null))
        .catch(() => {});
    }, 60_000);
    return () => clearInterval(timer);
  }, [moving === null]);

  useEffect(() => {
    writeUrl(view, charted);
  }, [view, charted]);

  // Show loading placeholders when a refresh takes longer than 300 ms.
  const [slow, setSlow] = useState(false);
  // The view's numbers failed to load: the cards and chart stand empty under the error, rather than loading.
  const [failed, setFailed] = useState(false);
  // On the standalone server the sites come first, so a server with none yet asks for nothing that would fail.
  const noSites = install.managed && !sites?.length;
  useEffect(() => {
    if (noSites) return;
    let live = true;
    const timer = setTimeout(() => live && setSlow(true), 300);
    setFailed(false);
    Promise.all([api.stats(view), api.series(view)])
      .then(([s, series]) => {
        if (!live) return;
        setFailure("");
        setStats(s);
        setPoints(series.points);
        setPreviousPoints(series.previous);
      })
      .catch((e: Error) => {
        if (!live) return;
        // The numbers on screen were for the view before; only the error shows now, not them under the new view.
        setStats(null);
        setPoints([]);
        setPreviousPoints(undefined);
        setFailed(true);
        fail(e);
      })
      .finally(() => {
        clearTimeout(timer);
        if (live) setSlow(false);
      });
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [view, noSites]);

  const update = useCallback((patch: Partial<View>) => setView((v) => ({ ...v, ...patch })), []);
  useEffect(() => {
    if (!view.filters.length) return setPinned(false);
    let queued = false;
    const check = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        const box = numbers.current?.getBoundingClientRect();
        // Hidden while waiting for the first visit, the numbers have no height and never count as passed.
        setPinned(Boolean(box && box.height && box.bottom < viewportTop()));
      });
    };
    check();
    window.addEventListener("scroll", check, { passive: true });
    window.addEventListener("resize", check);
    // Framed in a CMS, the frame never scrolls; the admin page says which slice of it is on screen instead.
    window.addEventListener("runlight:viewport", check);
    return () => {
      window.removeEventListener("scroll", check);
      window.removeEventListener("resize", check);
      window.removeEventListener("runlight:viewport", check);
    };
  }, [view.filters.length]);

  const addFilter = useCallback(
    (dimension: string, value: string) =>
      // Past the most the API applies at once, the oldest filter makes way.
      setView((v) => ({ ...v, filters: [...v.filters.filter((f) => f.dimension !== dimension), { dimension, op: "is" as const, value }].slice(-MAX_FILTERS) })),
    [],
  );
  const toggleMetric = (key: MetricKey) =>
    setCharted((current) => {
      if (current.includes(key)) return current.length > 1 ? current.filter((k) => k !== key) : current;
      const next = [...current, key];
      return next.length > MAX_CHARTED ? next.slice(next.length - MAX_CHARTED) : next;
    });
  const isDefault =
    !view.from && view.period === DEFAULT_PERIOD && !view.filters.length && view.compare === DEFAULT_COMPARE && charted.join(",") === "visitors";
  // The URL follows the view without adding history, except on a reset, so Back brings the old view back.
  useEffect(() => {
    const restore = () => {
      setView(readView());
      setCharted(readCharted());
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);
  /** Back to the start: the default range and comparison, no filters, visitors charted. */
  const reset = () => {
    if (!isDefault) history.pushState(null, "", location.href);
    setView((v) => ({ site: v.site, period: DEFAULT_PERIOD, from: "", to: "", filters: [], compare: DEFAULT_COMPARE, compareFrom: "", compareTo: "" }));
    setCharted(["visitors"]);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  const changeLanguage = (code: string) => {
    setLocale(code, true)
      .then(() => setLanguage(code))
      .catch((e: Error) => setFailure(e.message));
  };

  const site = sites?.find((s) => s.id === view.site) ?? sites?.find((s) => s.id === firstId) ?? ordered?.[0];

  // A site with no visits yet shows the install steps, and checks every few seconds for its first visit.
  // A connected site is counted by its own install, so it never waits here for setup.
  // Inside a CMS that adds the script itself, the dashboard shows its zeros rather than the steps to add it.
  const waiting = Boolean(site && site.lastSeen == null && !shared && !site.remote && !cms);
  /** Counted by another install: its numbers show here and nothing about it can be changed. */
  // A connected site whose install only lets this server read it.
  const elsewhere = Boolean(site?.remote && !site.manage);
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => {
      api
        .sites()
        .then((r) => {
          setSites(r.sites);
          if (r.sites.find((x) => x.id === site?.id)?.lastSeen != null) {
            forgetReports();
            setView((v) => ({ ...v, filters: [...v.filters] }));
          }
        })
        .catch(() => {});
    }, 5000);
    return () => clearInterval(timer);
  }, [waiting, site?.id]);
  const panels = useMemo(layout, []);
  const today = todayIn(site?.timezone ?? "UTC");

  if (expired) return <Expired />;
  if (failure === "signed-out") {
    return (
      <main class="signed-out">
        <h1>Runlight</h1>
        {signIn ? (
          // The standalone server has a sign-in page, and comes back to this same view afterwards.
          <p>{rich("app.sessionEnded", { link: <a href={`${signIn}?next=${encodeURIComponent(location.pathname + location.search)}`}>{t("app.signInAgain")}</a> })}</p>
        ) : (
          <p>{rich("app.signedOut", { token: <code>?token=</code>, env: <code>RUNLIGHT_TOKEN</code> })}</p>
        )}
      </main>
    );
  }

  const added = (s: Site) => {
    setSites((all) => [...(all ?? []), s].sort((a, b) => a.name.localeCompare(b.name)));
    setAddingSite(false);
    setView((v) => ({ ...v, site: s.id, filters: [] }));
  };
  // A standalone server with no sites yet asks for the first one.
  if (sites && sites.length === 0 && install.managed) return <FirstSite onAdded={added} />;
  if (noSites) return <main aria-busy="true" />;

  const shownMetrics = METRICS.filter((m) => charted.includes(m.key));
  const filterIcon = (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 3.5h11M4.5 8h7M6.5 12.5h3" />
    </svg>
  );

  return (
    <main>
      <header class="hero">
        <div class="hero-top">
          <div class="identity">
            <button type="button" class="home" title={t("app.home")} onClick={reset}>
              {site ? <Avatar site={site} /> : <span class="avatar letter" />}
            </button>
            <div class="identity-text">
              {sites && (sites.length > 1 || (install.managed && !readOnly)) ? (
                <SiteMenu
                  sites={ordered ?? sites}
                  current={site}
                  canAdd={install.managed && !readOnly}
                  onPick={(id) => update({ site: id, filters: [] })}
                  onAdd={() => setAddingSite(true)}
                  onAll={() => setAllOpen(true)}
                />
              ) : (
                <h1>
                  <button type="button" class="home" title={t("app.home")} onClick={reset}>
                    {site?.name ?? "Runlight"}
                  </button>
                </h1>
              )}
              {site ? <Live key={site.id} site={site.id} ready={site.lastSeen != null} /> : null}
            </div>
            {site && !readOnly ? (
              <button type="button" class="gear" aria-label={t("settings.open")} title={t("settings.open")} onClick={() => openSettings("general")}>
                <svg viewBox="0 0 20 20" aria-hidden="true">
                  <circle cx="10" cy="10" r="2.6" />
                  <path d="M10 1.8l1.3 2.3 2.6-.6.8 2.5 2.5.8-.6 2.6 2.3 1.3-2.3 1.3.6 2.6-2.5.8-.8 2.5-2.6-.6L10 18.2l-1.3-2.3-2.6.6-.8-2.5-2.5-.8.6-2.6L1.8 10l2.3-1.3-.6-2.6 2.5-.8.8-2.5 2.6.6z" />
                </svg>
              </button>
            ) : null}
          </div>
          <div class="actions" hidden={waiting}>
            {isDefault ? null : (
              <button type="button" class="reset-button" onClick={reset} title={t("view.resetHint")}>
                <Icon name="reset" />
                {t("view.reset")}
              </button>
            )}
            {site && !shared ? (
              <button type="button" class="filter-button assistant-button" aria-label={t("assistant.open")} title={t("assistant.open")} onClick={() => openInTab("assistant") || setAsking(true)}>
                <Icon name="robot" />
              </button>
            ) : null}
            {/* Filters open in place even framed in a CMS, since they change the view in that frame. */}
            <button type="button" class={view.filters.length ? "filter-button on" : "filter-button"} onClick={() => setFiltering(true)}>
              {filterIcon}
              {t("filter.button")}
              {view.filters.length ? <span class="count">{view.filters.length}</span> : null}
            </button>
            <Picker
              period={view.period}
              from={view.from}
              to={view.to}
              today={today}
              onPeriod={(period) => update(period === "all" ? { period, from: "", to: "", compare: "off", compareFrom: "", compareTo: "" } : { period, from: "", to: "" })}
              onRange={(from, to) => update({ from, to })}
            />
            <ComparePicker
              mode={view.compare}
              from={view.compareFrom}
              to={view.compareTo}
              today={today}
              allTime={view.period === "all" && !view.from}
              onChange={(compare, compareFrom = "", compareTo = "") => update({ compare, compareFrom, compareTo })}
            />
          </div>
        </div>
        {waiting || failed ? null : stats && !slow ? <Headline view={view} stats={stats.stats} previous={stats.previous} compare={stats.compare} /> : <p class="headline" role="status" aria-label={t("common.loading")}><span class="headline-placeholder" aria-hidden="true" /></p>}
        {view.filters.length ? (
          <div class="filters">
            <FilterChips filters={view.filters} onChange={(filters) => update({ filters })} />
          </div>
        ) : null}
      </header>

      {notice ? (
        <p class={notice.error ? "failure dismissable" : "failure dismissable notice"} role="alert">
          {notice.key ? t(notice.key) : notice.text}
          <button type="button" class="remove" aria-label={t("common.close")} title={t("common.close")} onClick={() => setNotice(null)}>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </p>
      ) : null}
      {moving !== null ? (
        <p class="failure notice" role="status">
          {/* The first whole day in the site's own time: the day the copy has reached is in part. */}
          {t("app.moving", { day: day(todayIn(site?.timezone ?? "UTC", new Date(moving + 86_400_000 - 1))) })}
        </p>
      ) : null}
      {failure ? <p class="failure">{failure}</p> : null}
      {settingsOpen && site && sites && canSet ? (
        <SettingsModal
          key={site.id}
          site={site}
          sites={sites}
          view={view}
          onSite={(id, section) => { setSettingsOpen(section); update({ site: id, filters: [] }); }}
          start={settingsOpen}
          onClose={() => {
            setSettingsOpen(null);
            // Goals may have changed; the board reads them again.
            setView((v) => ({ ...v, filters: [...v.filters] }));
            refreshMe();
          }}
          onSaved={(saved) => {
            setSites((all) => (all ?? []).map((x) => (x.id === saved.id ? { ...x, ...saved } : x)));
            // A new timezone moves every day boundary, so reload the numbers.
            setView((v) => ({ ...v, filters: [...v.filters] }));
          }}
          onLanguage={changeLanguage}
          onDemoted={(role) => {
            // Handing over ownership leaves you an admin, who still has every setting.
            if (role !== "admin") {
              setSettingsOpen(null);
              setNotice({ text: t(role === "member" ? "people.demotedMember" : "people.demoted"), error: false });
            }
            refreshMe();
          }}
          me={me}
          onDeleted={(id) => {
            setSettingsOpen(null);
            const rest = (sites ?? []).filter((x) => x.id !== id);
            setSites(rest);
            setView((v) => ({ ...v, site: rest[0]?.id ?? "", filters: [] }));
          }}
        />
      ) : null}
      {allOpen && ordered ? (
        <AllSites
          sites={ordered}
          view={view}
          onReorder={(ids) => {
            saveOrder(ids);
            setOrder(ids);
          }}
          onClose={() => setAllOpen(false)}
          onAdd={install.managed && !readOnly ? () => {
            setAllOpen(false);
            setAddingSite(true);
          } : undefined}
          onPick={(id) => {
            setAllOpen(false);
            update({ site: id, filters: [] });
          }}
        />
      ) : null}
      {accountOpen && me ? (
        <AccountSheet
          me={me}
          onClose={() => {
            setAccountOpen(false);
            refreshMe();
          }}
        />
      ) : null}
      {addingSite ? (
        <Sheet title={t("sites.addTitle")} onClose={() => setAddingSite(false)}>
          <AddSiteForm onAdded={added} onCancel={() => setAddingSite(false)} />
        </Sheet>
      ) : null}
      {filtering ? <FilterDrawer view={view} onApply={(filters) => update({ filters })} onClose={() => setFiltering(false)} /> : null}
      {asking && site && !shared ? (
        <AssistantDrawer
          site={site}
          view={view}
          who={me?.id ?? ""}
          owner={isOwner}
          canWrite={!readOnly && !site.remote}
          canInvite={accounts && (me?.role === "owner" || me?.role === "admin")}
          onSetup={() => {
            setAsking(false);
            openSettings("assistant");
          }}
          onClose={() => {
            setAsking(false);
            setView((v) => ({ ...v, filters: [...v.filters] }));
          }}
        />
      ) : null}

      {waiting && site && sites ? (
        <section class="welcome">
          <h2>{t("welcome.title", { name: site.name })}</h2>
          <p class="welcome-lead" role="status">
            <span class="beat wait" aria-hidden="true" />
            <span><strong>{t("welcome.waiting")}</strong><span>{t("welcome.waitingHint")}</span></span>
          </p>
          <div class="welcome-steps">
            <Install site={site} sites={sites} canAddDomain={!readOnly} />
          </div>
        </section>
      ) : null}

      {view.filters.length && pinned && !waiting ? (
        <div class="filter-bar">
          <div class="filter-bar-inner">
            <button type="button" class="filter-button on" onClick={() => setFiltering(true)}>
              {filterIcon}
              {t("filter.button")}
              <span class="count">{view.filters.length}</span>
            </button>
            <div class="filter-bar-chips">
              <FilterChips filters={view.filters} onChange={(filters) => update({ filters })} />
            </div>
          </div>
        </div>
      ) : null}

      <section class="overview" hidden={waiting} aria-busy={slow}>
        <div class="metrics" ref={numbers}>
          {METRICS.map((m) => {
            const on = charted.includes(m.key);
            const value = stats?.stats[m.key];
            return (
              <button type="button" class={`metric s${m.slot}${on ? " on" : ""}`} aria-pressed={on} onClick={() => toggleMetric(m.key)} title={metricHint(m)}>
                <span class="metric-label">
                  <span class={`swatch s${m.slot}`} />
                  {metricLabel(m)}
                </span>
                <span class="metric-value">{failed ? "\u00a0" : !stats || slow ? <span class="metric-placeholder" aria-label={t("common.loading")} /> : value === undefined ? " " : m.format(value)}</span>
                <span class="metric-foot">
                  {stats && !slow ? <Delta now={stats.stats[m.key]} before={stats.previous?.[m.key]} lowerIsBetter={m.lowerIsBetter} compared={Boolean(stats.previous?.visits)} /> : null}
                </span>
                {stats && !slow && points.length > 1 ? <MetricSpark values={points.map((p) => (p as unknown as Record<string, number>)[m.key] ?? 0)} /> : null}
              </button>
            );
          })}
        </div>
        {stats && !slow ? (
          <Chart
            points={points as unknown as Array<{ start: number } & Record<string, number>>}
            previous={previousPoints as unknown as Array<{ start: number } & Record<string, number>> | undefined}
            metrics={shownMetrics.map(asSeries)}
            interval={stats.range.interval}
            timezone={stats.range.timezone}
            live={stats.range.to >= todayIn(stats.range.timezone)}
          />
        ) : failed ? (
          <div class="chart" />
        ) : (
          <div class="chart chart-loading"><Loading chart /></div>
        )}
      </section>

      <div class="board" hidden={waiting}>
        {panels.map((panel, i) =>
          panel.title === "panel.rhythm" ? (
            <Rhythm view={panelView} wide={panel.wide} />
          ) : (
            <Fragment key={i}>
              <Panel title={panel.title} tabs={panel.tabs} view={panelView} onFilter={addFilter} wide={panel.wide} map={panel.title === "panel.locations"} site={site} />
              {/* Core Web Vitals take a row of their own, after the devices they were measured on. */}
              {panel.title === "panel.devices" && site ? <VitalsPanel view={view} site={site} /> : null}
            </Fragment>
          ),
        )}
        {/* The last row, Links wide and Conversions narrow, so the zigzag of the rows above carries on. A viewer
            reads the links without changing them, and a share never shows them. */}
        {site && !shared && !elsewhere ? <LinksPanel view={panelView} site={site.id} readOnly={readOnly} /> : null}
        {site ? <ConversionsPanel view={view} funnelView={panelView} readOnly={readOnly || elsewhere} alone={shared || elsewhere} onAdd={(section) => openSettings(section)} /> : null}
      </div>

      <footer class="foot">
        <a href="https://runlight.sh" class="powered" target="_blank" rel="noopener">
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" class="powered-mark" aria-hidden="true">
            <defs>
              <clipPath id="rlp-b">
                <rect x="100" y="100" width="824" height="824" rx="185" />
              </clipPath>
              <linearGradient id="rlp-t" x1="0" y1="100" x2="0" y2="924" gradientUnits="userSpaceOnUse">
                <stop offset="0" stop-color="#2e2e33" />
                <stop offset="1" stop-color="#111113" />
              </linearGradient>
              <radialGradient id="rlp-s" cx="709.6" cy="322.4" r="439.4" gradientUnits="userSpaceOnUse">
                <stop offset="0" stop-color="#22c55e" stop-opacity=".38" />
                <stop offset="1" stop-color="#22c55e" stop-opacity="0" />
              </radialGradient>
              <linearGradient id="rlp-rim" x1="0" y1="100" x2="0" y2="924" gradientUnits="userSpaceOnUse">
                <stop offset="0" stop-color="#fff" stop-opacity=".28" />
                <stop offset=".5" stop-color="#fff" stop-opacity=".02" />
              </linearGradient>
              <linearGradient id="rlp-r" x1="0" y1="5.6" x2="0" y2="26" gradientUnits="userSpaceOnUse">
                <stop offset="0" stop-color="#fff" />
                <stop offset="1" stop-color="#d4d4d8" />
              </linearGradient>
              <radialGradient id="rlp-l" cx="23.6" cy="8.4" r="2.6" fx="22.69" fy="7.36" gradientUnits="userSpaceOnUse">
                <stop offset="0" stop-color="#86efac" />
                <stop offset=".55" stop-color="#22c55e" />
                <stop offset="1" stop-color="#16a34a" />
              </radialGradient>
              <filter id="rlp-d" x="-20%" y="-20%" width="140%" height="140%">
                <feDropShadow dx="0" dy=".23" stdDeviation=".27" flood-color="#000" flood-opacity=".45" />
              </filter>
              <filter id="rlp-g" x="-200%" y="-200%" width="500%" height="500%">
                <feGaussianBlur stdDeviation="1.15" />
              </filter>
              <mask id="rlp-n" maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">
                <rect width="1024" height="1024" fill="#fff" />
                <circle cx="23.6" cy="8.4" r="3.432" fill="#000" transform="translate(96 104) scale(26)" />
              </mask>
            </defs>
            <g clip-path="url(#rlp-b)">
              <rect x="100" y="100" width="824" height="824" fill="url(#rlp-t)" />
              <rect x="100" y="100" width="824" height="824" fill="url(#rlp-s)" />
              <rect x="101.5" y="101.5" width="821" height="821" rx="184" fill="none" stroke="url(#rlp-rim)" stroke-width="3" />
            </g>
            <g mask="url(#rlp-n)">
              <g transform="translate(96 104) scale(26)" filter="url(#rlp-d)">
                <path d="M11 23V9h6.2a4.3 4.3 0 0 1 0 8.6H11M17 17.6l5 5.4" fill="none" stroke="url(#rlp-r)" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" />
              </g>
            </g>
            <g transform="translate(96 104) scale(26)">
              <circle cx="23.6" cy="8.4" r="2.6" fill="#4ade80" fill-opacity=".9" filter="url(#rlp-g)" />
              <circle cx="23.6" cy="8.4" r="2.6" fill="url(#rlp-l)" />
            </g>
          </svg>
          {rich("foot.powered", { name: <span>Runlight</span> })}
        </a>
        {version ? <span class="powered-version">v{version}</span> : null}
        <span class="foot-range">{stats ? `${rangeText(stats.range.from, stats.range.to)} · ${stats.range.timezone}` : ""}</span>
        <label class="language">
          <span class="visually-hidden">{t("foot.language")}</span>
          <select value={currentLocale()} onChange={(e) => changeLanguage((e.target as HTMLSelectElement).value)}>
            {LANGUAGES.map(([code, name]) => (
              <option value={code}>{name}</option>
            ))}
          </select>
        </label>
        <Theme />
        {site && !readOnly ? (
          <button type="button" class="sign-out" onClick={() => openSettings("general")}>
            {t("settings.open")}
          </button>
        ) : null}
        <ExportButton view={view} />
        {me ? (
          <button type="button" class="sign-out" onClick={() => setAccountOpen(true)}>
            {t("account.title")}
          </button>
        ) : null}
        {signOut ? (
          <a class="sign-out" href={signOut} onClick={() => forgetChats()}>
            {t("app.signOut")}
          </a>
        ) : null}
      </footer>
    </main>
  );
}

const CHANNEL_COLORS: Record<string, number> = {
  "Organic Search": 1,
  Social: 2,
  Direct: 3,
  Email: 4,
  Referral: 5,
  "Paid Search": 6,
  AI: 7,
  Campaign: 8,
};
const DEVICE_COLORS: Record<string, number> = { desktop: 1, mobile: 2, tablet: 3 };
const LIVE_AGENTS = new Set(AI_AGENTS.filter((a) => a.kind === "live").map((a) => a.name));

function layout(): Array<{ title: Key; tabs: Tab[]; wide?: boolean }> {
  const f = { filterable: true };
  // Wide and narrow alternate row by row, so the board reads as a zigzag.
  return [
    {
      title: "panel.pages",
      wide: true,
      tabs: [
        { dimension: "page", label: "tab.top", ...f, extra: timeOnPage },
        { dimension: "entry", label: "tab.entry", ...f, extra: bounce },
        { dimension: "exit", label: "tab.exit", ...f },
      ],
    },
    {
      title: "panel.sources",
      tabs: [
        { dimension: "channel", label: "tab.channels", ...f, colors: CHANNEL_COLORS },
        { dimension: "source", label: "tab.sources", ...f },
        { dimension: "referrer", label: "tab.referrers", ...f },
      ],
    },
    {
      title: "panel.locations",
      tabs: [
        { dimension: "country", label: "tab.countries", ...f },
        { dimension: "region", label: "tab.regions", ...f },
        { dimension: "city", label: "tab.cities", ...f },
      ],
    },
    { title: "panel.rhythm", wide: true, tabs: [] },
    {
      title: "panel.ai",
      wide: true,
      tabs: [
        { dimension: "ai_agent", label: "tab.agents", column: "fetches", groups: { of: (v) => (LIVE_AGENTS.has(v) ? "ai.live" : "ai.crawl"), slots: { "ai.live": 3, "ai.crawl": 1 }, notes: { "ai.live": "ai.live.note", "ai.crawl": "ai.crawl.note" } } },
        { dimension: "ai_page", label: "tab.pages", column: "fetches" },
      ],
    },
    {
      title: "panel.devices",
      tabs: [
        { dimension: "device", label: "tab.device", ...f, colors: DEVICE_COLORS },
        { dimension: "browser", label: "tab.browser", ...f },
        { dimension: "os", label: "tab.os", ...f },
        { dimension: "screen", label: "tab.screen", ...f },
        { dimension: "language", label: "tab.language", ...f },
      ],
    },
    {
      title: "panel.events",
      tabs: [{ dimension: "event", label: "tab.event", column: "events", ...f }],
    },
    {
      title: "panel.campaigns",
      wide: true,
      tabs: [
        { dimension: "utm_campaign", label: "tab.campaign", ...f },
        { dimension: "utm_source", label: "tab.source", ...f },
        { dimension: "utm_medium", label: "tab.medium", ...f },
        { dimension: "utm_content", label: "tab.content", ...f },
        { dimension: "utm_term", label: "tab.term", ...f },
      ],
    },
  ];
}

/**
 * Export, in the footer. The whole ZIP is fetched before it is saved, which takes a while on a busy site, so
 * the button says it is working meanwhile, and a failure shows beside it rather than at the top of the page.
 */
function ExportButton({ view }: { view: View }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => setError(""), 12_000);
    return () => clearTimeout(timer);
  }, [error]);
  const start = () => {
    setBusy(true);
    setError("");
    void download("export", viewParams(view))
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  };
  return (
    <span class="export">
      {error ? (
        <span class="foot-error" role="alert">
          {error}
        </span>
      ) : null}
      <button type="button" class={busy ? "sign-out exporting" : "sign-out"} title={t("export.title")} disabled={busy} aria-busy={busy} onClick={start}>
        {/* Both words laid over each other, so the footer does not shift when the button changes its label. */}
        <span class="swap">
          <span aria-hidden={busy ? "true" : undefined}>{t("export.zip")}</span>
          <span aria-hidden={busy ? undefined : "true"}>{t("export.working")}</span>
        </span>
      </button>
    </span>
  );
}

/**
 * The dashboard inside a CMS once its session has run out, or when its ticket was used already: the admin page
 * gets a new ticket when it loads again, so the button asks it to.
 */
function Expired() {
  return (
    <main class="signed-out">
      <h1>{t("embed.expiredTitle")}</h1>
      <p>{t("embed.expired")}</p>
      <button type="button" class="solid" onClick={() => parent.postMessage({ type: "runlight:reload" }, embedOrigin)}>
        <Icon name="refresh" />
        {t("embed.reload")}
      </button>
    </main>
  );
}

const CYCLE: ThemeChoice[] = ["light", "dark", "system"];
const themeName = (choice: ThemeChoice): string => t(choice === "light" ? "theme.light" : choice === "dark" ? "theme.dark" : "theme.system");

/** Cycles light, dark, and the device's setting; the icon shows the current one. */
function Theme() {
  const [, rerender] = useState(0);
  useEffect(() => onThemeChange(() => rerender((n) => n + 1)), []);
  const choice = themeChoice();
  const next = CYCLE[(CYCLE.indexOf(choice) + 1) % CYCLE.length]!;
  // Cmd+Shift+D on a Mac, Ctrl+Shift+D elsewhere, flips light and dark.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        setTheme(isDark() ? "light" : "dark");
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const label = t("theme.cycle", { current: themeName(choice), next: themeName(next) });
  return (
    <button
      type="button"
      class="theme"
      aria-label={label}
      aria-keyshortcuts={mac ? "Meta+Shift+D" : "Control+Shift+D"}
      title={`${label} (${mac ? "\u2318\u21e7D" : "Ctrl+Shift+D"})`}
      onClick={() => setTheme(next)}
    >
      {choice === "light" ? (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="10" cy="10" r="3.6" />
          <path d="M10 1.8v2.2M10 16v2.2M1.8 10H4M16 10h2.2M4.2 4.2l1.6 1.6M14.2 14.2l1.6 1.6M4.2 15.8l1.6-1.6M14.2 5.8l1.6-1.6" />
        </svg>
      ) : choice === "dark" ? (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M16.5 12.6A7 7 0 0 1 7.4 3.5a7 7 0 1 0 9.1 9.1z" />
        </svg>
      ) : (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <rect x="2.5" y="3.5" width="15" height="10" rx="1.6" />
          <path d="M7 17h6M10 13.5V17" />
        </svg>
      )}
    </button>
  );
}

applyTheme();
fitFrame();
const root = document.getElementById("app")!;
setLocale(initialLocale())
  .catch(() => setLocale("en"))
  .finally(() => render(embedOrigin && !embedLive ? <Expired /> : <App />, root));
