import { useEffect, useState } from "preact/hooks";
import { api, shared, type Conversion, type ConversionPath, type Goal, type View } from "./api.js";
import { Callout } from "./callout.js";
import { count, day, duration, hourRange, money, readablePath } from "./format.js";
import { t, tn } from "./i18n.js";
import { Icon } from "./icons.js";
import { Empty } from "./empty.js";
import { Loading } from "./loading.js";
import { Sheet } from "./links.js";
import { label } from "./panel.js";

/** Where a visit came from, in a few words: its source, and its campaign when it had one. */
function cameFrom(v: { source: string; channel: string; utmCampaign?: string }): string {
  const source = label("source", v.source);
  const channel = label("channel", v.channel);
  const parts = [source];
  if (channel && channel !== source && v.channel) parts.push(channel);
  if (v.utmCampaign) parts.push(t("paths.campaign", { name: v.utmCampaign }));
  return parts.join(" · ");
}

/**
 * A goal's newest conversions, each opening the way that visit got there. Never on a share link or inside a
 * CMS, as each is one person's day; an install too old to answer leaves the list out.
 */
export function ConversionList({ view, goal, timezone, onCloseAll }: { view: View; goal: Goal; timezone: string; /** Closes the goal's sheet too. */ onCloseAll: () => void }) {
  const [rows, setRows] = useState<Conversion[] | null>(null);
  const [limit, setLimit] = useState(0);
  const [gone, setGone] = useState(false);
  const [open, setOpen] = useState<Conversion | null>(null);
  useEffect(() => {
    if (shared) return;
    let live = true;
    setRows(null);
    api
      .conversions(view, goal.id)
      .then((r) => {
        if (!live) return;
        setRows(r.conversions);
        setLimit(r.limit);
      })
      .catch(() => live && setGone(true));
    return () => {
      live = false;
    };
  }, [view, goal.id]);
  if (shared || gone) return null;
  const valued = goal.valueMode !== "none";
  return (
    <section class="conv">
      <h3 class="mini-title">{t("paths.latest")}</h3>
      <p class="field-hint">{t("paths.latestHint")}</p>
      {!rows ? <Loading /> : null}
      {rows && rows.length === 0 ? <Empty size="line" icon="target" title={t("paths.none")} /> : null}
      {rows && rows.length ? (
        <ol class="conv-list">
          {rows.map((r) => (
            <li>
              <button type="button" class="conv-row" onClick={() => setOpen(r)}>
                <span class="conv-when">{hourRange(r.hour, timezone)}</span>
                <span class="conv-from">
                  <Icon name="arrive" />
                  <span>{cameFrom(r)}</span>
                </span>
                <span class="conv-where">{readablePath(r.path)}</span>
                {valued ? <span class="conv-value">{money(r.value, goal.currency)}</span> : null}
                <span class="conv-go" aria-hidden="true">
                  <Icon name="next" />
                </span>
              </button>
            </li>
          ))}
        </ol>
      ) : null}
      {rows && limit && rows.length >= limit ? <p class="field-hint conv-more">{t("paths.newestOnly", { n: count(limit) })}</p> : null}
      {open ? <PathSheet view={view} goal={goal} conversion={open} timezone={timezone} onBack={() => setOpen(null)} onClose={onCloseAll} /> : null}
    </section>
  );
}

/** The pause between two visits, said on the dashed line that joins them. */
function cameBack(ms: number): string {
  return ms < 60_000 ? t("paths.cameBackSoon") : t("paths.cameBack", { time: duration(ms) });
}

type Step = ConversionPath["visits"][number]["steps"][number];

/** One page or event on the line, with how far into its visit it came. */
function StepRow({ step, start, goal }: { step: Step; start: number; goal: Goal }) {
  const valued = goal.valueMode !== "none";
  return (
    <li class={step.conversion ? "path-step done" : step.kind === "event" ? "path-step event" : "path-step"}>
      <span class="path-what">
        {step.kind === "page" ? <span class="path-page">{readablePath(step.value) || "/"}</span> : null}
        {step.kind === "event" && !step.conversion ? <span class="path-event">{step.value}</span> : null}
        {step.conversion ? (
          <span class="path-goal">
            {goal.name}
            {valued && step.amount ? <strong>{money(step.amount, goal.currency)}</strong> : null}
          </span>
        ) : null}
      </span>
      <span class="path-at">{duration(step.after - start)}</span>
    </li>
  );
}

/** The way one conversion's visit got there, after that person's earlier visits that day. */
function PathSheet({ view, goal, conversion, timezone, onBack, onClose }: { view: View; goal: Goal; conversion: Conversion; timezone: string; onBack: () => void; onClose: () => void }) {
  const [path, setPath] = useState<ConversionPath | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api.conversionPath(view, goal.id, conversion.session).then(setPath).catch((e: Error) => setError(e.message));
  }, [view, goal.id, conversion.session]);
  const valued = goal.valueMode !== "none";
  const visits = path?.visits ?? [];
  const steps = visits.flatMap((v) => v.steps);
  const last = visits[visits.length - 1];
  // The last step is the conversion this path leads to, shown as its own card at the end of the line.
  const end = last?.steps[last.steps.length - 1];
  const pages = steps.filter((s) => s.kind === "page").length + visits.reduce((n, v) => n + v.skipped, 0);
  const worth = steps.reduce((n, s) => n + (s.conversion ? s.amount ?? 0 : 0), 0);
  const converted = steps.filter((s) => s.conversion).length;
  // Events along the way, leaving out the conversions themselves, which the end card shows.
  const events = steps.filter((s) => s.kind === "event" && !s.conversion).length;
  return (
    <Sheet title={t("paths.title", { goal: goal.name })} sub={hourRange(conversion.hour, timezone)} extra="path-sheet" onClose={onClose} onBack={onBack} backLabel={t("paths.back", { goal: goal.name })}>
      <div class="sheet-body">
        {error ? <p class="failure">{error}</p> : null}
        {!path && !error ? <Loading /> : null}
        {path && end ? (
          <>
            <dl class="goal-stats path-stats">
              <div>
                <dt>{t("paths.visits")}</dt>
                <dd>{count(visits.length)}</dd>
                <dd class="goal-stat-foot">{t("paths.firstFrom", { source: label("source", visits[0]!.source) })}</dd>
              </div>
              <div>
                <dt>{t("paths.pages")}</dt>
                <dd>{count(pages)}</dd>
                {events ? <dd class="goal-stat-foot">{tn("paths.andEvents", events)}</dd> : null}
              </div>
              <div>
                <dt>{t("paths.timeTo")}</dt>
                <dd>{end.after < 1000 ? t("paths.underSecond") : duration(end.after)}</dd>
                <dd class="goal-stat-foot">{visits.length > 1 ? t("paths.acrossVisits", { n: count(visits.length) }) : t("paths.inOneVisit")}</dd>
              </div>
              {valued ? (
                <div>
                  <dt>{t("goals.revenue")}</dt>
                  <dd>{money(worth, goal.currency)}</dd>
                  {converted > 1 ? <dd class="goal-stat-foot">{tn("paths.fromConversions", converted)}</dd> : null}
                </div>
              ) : null}
            </dl>
            <p class="path-note">
              <Icon name="clock" />
              <span>
                <strong>{t("paths.noteTitle")}</strong> {t("paths.note", { day: day(path.day) })}
                {visits.length >= path.limit ? ` ${t("paths.capped", { n: path.limit })}` : ""}
              </span>
            </p>
            <ol class="path">
              {visits.map((v, i) => {
                const shown = i === visits.length - 1 ? v.steps.slice(0, -1) : v.steps;
                return (
                  <>
                    {i > 0 ? <li class="path-break">{cameBack(v.after - visits[i - 1]!.after - lastStepAfter(visits[i - 1]!))}</li> : null}
                    <li class="path-visit">
                      <span class="path-node" aria-hidden="true">
                        <Icon name="arrive" />
                      </span>
                      <div class="path-visit-head">
                        <strong>{cameFrom(v)}</strong>
                        <span>
                          {[t("paths.visit", { n: i + 1 }), v.referrerHost && v.referrerHost !== v.source ? v.referrerHost : "", v.device ? label("device", v.device) : "", v.browser, v.country ? label("country", v.country) : ""]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </div>
                      {shown.length || v.skipped ? (
                        <ol class="path-steps">
                          {shown.map((s, j) => (
                            <>
                              {v.skipped && j === v.skippedAt ? <li class="path-step gap">{tn("paths.skipped", v.skipped)}</li> : null}
                              <StepRow step={s} start={v.after} goal={goal} />
                            </>
                          ))}
                        </ol>
                      ) : null}
                    </li>
                  </>
                );
              })}
              <li class="path-end">
                <span class="path-node" aria-hidden="true">
                  <Icon name="target" />
                </span>
                <div class="path-end-card">
                  <div>
                    <strong>{goal.name}</strong>
                    {/* Where it happened and how far into the visit, leaving out a time of nothing, as when the conversion was the visit's first step. */}
                    {(() => {
                      const into = end.after - last!.after >= 1000 ? t("paths.into", { time: duration(end.after - last!.after) }) : "";
                      const where = end.kind === "page" ? <code>{readablePath(end.value) || "/"}</code> : null;
                      return where || into ? (
                        <span>
                          {where}
                          {where && into ? " · " : ""}
                          {into}
                        </span>
                      ) : null;
                    })()}
                  </div>
                  {valued ? <em>{money(end.amount ?? 0, goal.currency)}</em> : null}
                </div>
              </li>
            </ol>
          </>
        ) : null}
      </div>
    </Sheet>
  );
}

/** How long a visit went on, to its last step shown: the pause before the next starts after it. */
function lastStepAfter(v: ConversionPath["visits"][number]): number {
  const step = v.steps[v.steps.length - 1];
  return step ? step.after - v.after : 0;
}
