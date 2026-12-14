import { Loading } from "./loading.js";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { api, type JourneyAnswer, type View } from "./api.js";
import { count, percent, readablePath } from "./format.js";
import { t, tn } from "./i18n.js";
import { Icon } from "./icons.js";
import { Sheet } from "./links.js";
import { Empty } from "./empty.js";

/** The step counts the API takes. */
const STEPS = [2, 3, 4, 5, 6, 7, 8];
/** Three steps by default: enough to see where visits go after they land, and few enough to read at a glance. */
const DEFAULT_STEPS = 3;
/** How many whole paths the list shows. */
const PATHS = 10;

type Pick = { step: number; value: string } | null;

/** Where each page box sits, to draw the flows between them. */
type Boxes = Map<string, { x1: number; x2: number; y: number }>;
const boxKey = (step: number, value: string) => `${step}\u0000${value}`;

/** Journeys: the paths visits take through the site, a column per step with the flows between them, then the commonest whole paths. */
export function JourneysSheet({ view, onClose }: { view: View; onClose: () => void }) {
  const [steps, setSteps] = useState(DEFAULT_STEPS);
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [through, setThrough] = useState<Pick>(null);
  /** The page under the pointer, whose flows light up. */
  const [hover, setHover] = useState<Pick>(null);
  const [answer, setAnswer] = useState<JourneyAnswer | null>(null);
  const [pages, setPages] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [boxes, setBoxes] = useState<Boxes>(new Map());
  const grid = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void api
      .breakdown(view, "page", 100)
      .then((r) => setPages(r.rows.map((row) => row.value)))
      .catch(() => {});
  }, [view]);
  useEffect(() => {
    // Only the newest answer draws, so a slow older one cannot land under newer controls.
    let live = true;
    setError("");
    api
      .journeys(view, { steps, start, end, through })
      .then((a) => live && setAnswer(a))
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [view, steps, start, end, through]);

  // Measure the boxes once drawn, so the flows can join them.
  useLayoutEffect(() => {
    const root = grid.current;
    if (!root || !answer) return;
    const measure = () => {
      const origin = root.getBoundingClientRect();
      const next: Boxes = new Map();
      for (const el of root.querySelectorAll<HTMLElement>("[data-box]")) {
        const r = el.getBoundingClientRect();
        next.set(el.dataset.box!, { x1: r.left - origin.left, x2: r.right - origin.left, y: r.top - origin.top + r.height / 2 });
      }
      setBoxes(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [answer]);

  const columns = answer?.columns ?? [];
  const links = answer?.links ?? [];
  const most = Math.max(1, ...links.map((l) => l.visits));
  const first = columns[0]?.visits ?? 0;
  const label = (value: string) => (value ? readablePath(value) : t("journeys.other"));
  const pick = (step: number, value: string) => setThrough(through && through.step === step && through.value === value ? null : value ? { step, value } : null);

  // The page in focus, hovered or followed, and the pages one step either side that it joins.
  const focus = hover ?? through;
  const touches = (l: { step: number; from: string; to: string }) => Boolean(focus && ((l.step === focus.step && l.from === focus.value) || (l.step + 1 === focus.step && l.to === focus.value)));
  const joined = useMemo(() => {
    const keys = new Set<string>();
    if (!focus) return keys;
    keys.add(boxKey(focus.step, focus.value));
    for (const l of links) {
      if (l.step === focus.step && l.from === focus.value) keys.add(boxKey(l.step + 1, l.to));
      if (l.step + 1 === focus.step && l.to === focus.value) keys.add(boxKey(l.step, l.from));
    }
    return keys;
  }, [focus?.step, focus?.value, links]);

  const paths = (answer?.paths ?? []).slice(0, PATHS);
  const pathsVisits = paths.reduce((n, p) => n + p.visits, 0);
  const topPath = Math.max(1, ...paths.map((p) => p.visits));

  return (
    <Sheet title={t("journeys.title")} sub={answer && answer.visits ? t("journeys.visits", { n: count(answer.visits) }) : undefined} wide extra="journeys-sheet" onClose={onClose}>
      <div class="journey-bar">
        <div class="journey-pick">
          <span class="journey-pick-label" id="journey-steps">
            {t("journeys.steps")}
          </span>
          <div class="segmented small" role="group" aria-labelledby="journey-steps">
            {STEPS.map((n) => (
              <button
                type="button"
                aria-pressed={steps === n}
                aria-label={t("journeys.stepCount", { n })}
                class={steps === n ? "seg on" : "seg"}
                onClick={() => {
                  setSteps(n);
                  // A followed step past the new last one would match nothing.
                  if (through && through.step >= n) setThrough(null);
                }}
              >
                {n}
              </button>
            ))}
          </div>
        </div>
        <label class="journey-pick grow">
          <span class="journey-pick-label">{t("journeys.start")}</span>
          <select
            class="value"
            value={start}
            onChange={(e) => {
              setStart((e.target as HTMLSelectElement).value);
              // A new start page makes new paths, so the old follow no longer fits.
              setThrough(null);
            }}
          >
            <option value="">{t("journeys.anyPage")}</option>
            {pages.map((p) => (
              <option value={p}>{p}</option>
            ))}
          </select>
        </label>
        <label class="journey-pick grow">
          <span class="journey-pick-label">{t("journeys.end")}</span>
          <select class="value" value={end} onChange={(e) => setEnd((e.target as HTMLSelectElement).value)}>
            <option value="">{t("journeys.anyPage")}</option>
            {pages.map((p) => (
              <option value={p}>{p}</option>
            ))}
          </select>
        </label>
      </div>
      <div class="sheet-body journeys">
        <p class="journey-intro">{t("journeys.intro")}</p>
        {through ? (
          <p class="journey-following">
            <span>{t("journeys.following", { page: readablePath(through.value), step: through.step + 1 })}</span>
            <button type="button" class="copy inline" onClick={() => setThrough(null)}>
              <Icon name="x" />
              {t("common.clearAll")}
            </button>
          </p>
        ) : null}
        {answer?.sampled ? <p class="field-hint">{t("journeys.sampled", { n: count(answer.sampled) })}</p> : null}
        {error ? <p class="settings-error">{error}</p> : null}
        {!answer ? (
          <Loading />
        ) : answer.visits === 0 ? (
          <Empty icon="arrive" title={t("journeys.emptyTitle")} hint={t("journeys.none")} />
        ) : (
          <>
            <div class="journey-scroll">
              <div
                class={`journey-grid${focus ? " focused" : ""}`}
                ref={grid}
                style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(${columns.length > 4 ? 170 : 200}px, 1fr))` }}
                onPointerLeave={() => setHover(null)}
              >
                <svg class="journey-links" aria-hidden="true">
                  {links.map((l) => {
                    const a = boxes.get(boxKey(l.step, l.from));
                    const b = boxes.get(boxKey(l.step + 1, l.to));
                    if (!a || !b) return null;
                    const mid = (a.x2 + b.x1) / 2;
                    return (
                      <path
                        class={touches(l) ? "lit" : ""}
                        d={`M${a.x2},${a.y} C${mid},${a.y} ${mid},${b.y} ${b.x1},${b.y}`}
                        style={{ strokeWidth: Math.max(1.5, (l.visits / most) * 14) }}
                      />
                    );
                  })}
                </svg>
                {columns.map((column, step) => {
                  const top = Math.max(1, ...column.items.map((i) => i.visits));
                  return (
                    <div class="journey-column">
                      <p class="journey-step">
                        <span class="journey-step-n">{step + 1}</span>
                        <span class="journey-step-name">{t("journeys.step", { n: step + 1 })}</span>
                        <span class="journey-step-visits">
                          {count(column.visits)}
                          {step > 0 && first ? <span class="journey-share">{percent(column.visits / first)}</span> : null}
                        </span>
                      </p>
                      {column.items.map((item) => {
                        const key = boxKey(step, item.value);
                        const on = Boolean(through && through.step === step && through.value === item.value);
                        const dim = Boolean(focus && !joined.has(key));
                        return (
                          <button
                            type="button"
                            data-box={key}
                            class={`journey-page${!item.value ? " other" : ""}${on ? " on" : ""}${dim ? " dim" : ""}`}
                            title={item.value ? `${item.value}\n${t("journeys.follow", { page: readablePath(item.value) })}` : undefined}
                            disabled={!item.value}
                            onPointerEnter={() => item.value && setHover({ step, value: item.value })}
                            onFocus={() => item.value && setHover({ step, value: item.value })}
                            onBlur={() => setHover(null)}
                            onClick={() => pick(step, item.value)}
                          >
                            <span class="journey-fill" style={{ width: `${(item.visits / top) * 100}%` }} />
                            <span class="journey-name">{label(item.value)}</span>
                            <span class="journey-count">
                              {count(item.visits)}
                              <span class="journey-share">{percent(item.visits / column.visits)}</span>
                            </span>
                          </button>
                        );
                      })}
                      {column.left ? (
                        <p class="journey-left">
                          <Icon name="leave" />
                          {tn("journeys.left", column.left, { n: count(column.left) })}
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
            {paths.length ? (
              <section class="journey-paths">
                <header class="journey-paths-head">
                  <h3>{t("journeys.paths")}</h3>
                  <span class="field-hint">{t("journeys.pathsNote", { share: percent(pathsVisits / answer.visits) })}</span>
                </header>
                <ol class="journey-path-list">
                  {paths.map((p, i) => (
                    <li class="journey-path">
                      <span class="journey-path-fill" style={{ width: `${(p.visits / topPath) * 100}%` }} />
                      <span class="journey-path-rank">{i + 1}</span>
                      <span class="journey-path-pages">
                        {p.pages.map((page, step) => (
                          <>
                            {step ? <Icon name="next" /> : null}
                            <button
                              type="button"
                              class={`journey-chip${through && through.step === step && through.value === page ? " on" : ""}`}
                              title={`${page}\n${t("journeys.follow", { page: readablePath(page) })}`}
                              onClick={() => pick(step, page)}
                            >
                              {readablePath(page)}
                            </button>
                          </>
                        ))}
                        {/* Shorter than the steps shown, the visit ended here; with an end page chosen, paths stop there instead. */}
                        {!end && p.pages.length < columns.length ? (
                          <span class="journey-path-end" title={t("journeys.ended")}>
                            <Icon name="leave" />
                            <span class="visually-hidden">{t("journeys.ended")}</span>
                          </span>
                        ) : null}
                      </span>
                      <span class="journey-path-count">
                        {count(p.visits)}
                        <span class="journey-share">{percent(p.visits / answer.visits)}</span>
                      </span>
                    </li>
                  ))}
                </ol>
              </section>
            ) : null}
          </>
        )}
      </div>
    </Sheet>
  );
}
