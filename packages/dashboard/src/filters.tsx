import { useEffect, useRef, useState } from "preact/hooks";
import { api, viewParams, type Filter, type Row, type View } from "./api.js";
import { count } from "./format.js";
import { t, tn, type Key } from "./i18n.js";
import { label } from "./panel.js";
import { Icon } from "./icons.js";
import { useDialogFocus } from "./focus.js";

export const FIELDS: Array<{ group: Key; fields: string[] }> = [
  { group: "group.pages", fields: ["page", "entry", "exit", "hostname"] },
  { group: "group.sources", fields: ["channel", "source", "referrer", "utm_campaign", "utm_source", "utm_medium", "utm_content", "utm_term"] },
  { group: "group.location", fields: ["country", "region", "city"] },
  { group: "group.device", fields: ["device", "browser", "browser_version", "os", "os_version", "screen", "language"] },
  { group: "group.behaviour", fields: ["event"] },
];

export const fieldName = (dimension: string): string => t(`field.${dimension}` as Key);

/** The most filters the API applies at once. */
export const MAX_FILTERS = 6;

const OPS: Filter["op"][] = ["is", "not", "contains"];
export const opName = (op: Filter["op"]): string => t(`filter.${op}`);

interface Draft extends Filter {
  id: number;
}

let nextId = 1;

function Clause({ draft, view, first, onChange, onRemove }: {
  draft: Draft;
  view: View;
  first: boolean;
  onChange: (d: Draft) => void;
  onRemove: () => void;
}) {
  const [suggestions, setSuggestions] = useState<Array<Pick<Row, "value"> & Partial<Row>>>([]);
  const [loading, setLoading] = useState(false);
  const scoped = { ...view, filters: view.filters.filter((f) => f.dimension !== draft.dimension) };
  const scopeKey = viewParams(scoped).toString();
  useEffect(() => {
    let live = true;
    setSuggestions([]);
    setLoading(true);
    // Suggest from the current view, minus any filter on this same field.
    (draft.dimension === "hostname" ? api.hostnameSuggestions(scoped) : api.breakdown(scoped, draft.dimension, 12))
      .then((r) => live && setSuggestions(r.rows))
      .catch(() => live && setSuggestions([]))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [draft.dimension, scopeKey]);

  return (
    <div class="clause">
      <span class="joiner">{t(first ? "filter.where" : "filter.and")}</span>
      <div class="clause-body">
        <div class="clause-line">
          <select
            class="value"
            aria-label={t("filter.field")}
            value={draft.dimension}
            onChange={(e) => onChange({ ...draft, dimension: (e.target as HTMLSelectElement).value, value: "" })}
          >
            {FIELDS.map((g) => (
              <optgroup label={t(g.group)}>
                {g.fields.map((value) => (
                  <option value={value}>{fieldName(value)}</option>
                ))}
              </optgroup>
            ))}
          </select>
          <div class="ops" role="radiogroup" aria-label={t("filter.match")}>
            {OPS.map((op) => (
              <button type="button" role="radio" aria-checked={draft.op === op} class={draft.op === op ? "op on" : "op"} onClick={() => onChange({ ...draft, op })}>
                {opName(op)}
              </button>
            ))}
          </div>
          <button type="button" class="remove" aria-label={t("filter.removeCondition")} onClick={onRemove}>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>
        <input
          class="value"
          type="text"
          aria-label={t("filter.value")}
          placeholder={t(draft.op === "contains" ? "filter.placeholderContains" : "filter.placeholder")}
          value={draft.value}
          onInput={(e) => onChange({ ...draft, value: (e.target as HTMLInputElement).value })}
        />
        {loading ? <p class="field-hint suggestions-loading" role="status"><span class="chart-spinner" aria-hidden="true" /><span>{t("common.loading")}</span></p> : null}
        {suggestions.length ? (
          <div class="suggestions">
            {suggestions.map((s) => (
              <button type="button" class={s.value === draft.value ? "suggestion on" : "suggestion"} onClick={() => onChange({ ...draft, value: s.value })}>
                {label(draft.dimension, s.value)}
                {draft.dimension !== "hostname" ? <span>{count(Number(s.visitors || s.events || 0))}</span> : null}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function FilterDrawer({ view, onApply, onClose }: { view: View; onApply: (filters: Filter[]) => void; onClose: () => void }) {
  const [drafts, setDrafts] = useState<Draft[]>(() =>
    view.filters.length ? view.filters.map((f) => ({ ...f, id: nextId++ })) : [{ dimension: "page", op: "is", value: "", id: nextId++ }],
  );
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocus(panel);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    document.body.classList.add("locked");
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.classList.remove("locked");
    };
  }, []);

  const ready = drafts.filter((d) => d.value.trim() !== "");
  const apply = (e: Event) => {
    e.preventDefault();
    onApply(ready.map(({ dimension, op, value }) => ({ dimension, op, value: value.trim() })));
    onClose();
  };

  return (
    <div class="scrim" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div class="drawer" role="dialog" aria-modal="true" aria-labelledby="filter-title" ref={panel}>
        {/* A form, so Enter in a value applies the filters. */}
        <form class="drawer-form" onSubmit={apply}>
          <header class="drawer-head">
            <h2 id="filter-title">{t("filter.title")}</h2>
            <button type="button" class="remove" aria-label={t("common.close")} onClick={onClose}>
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          </header>
          <div class="drawer-body">
            {drafts.map((d, i) => (
              <Clause
                key={d.id}
                draft={d}
                view={view}
                first={i === 0}
                onChange={(next) => setDrafts((current) => current.map((x) => (x.id === d.id ? next : x)))}
                onRemove={() => setDrafts(drafts.filter((x) => x.id !== d.id))}
              />
            ))}
            {drafts.length < MAX_FILTERS ? (
              <button type="button" class="add" onClick={() => setDrafts([...drafts, { dimension: "country", op: "is", value: "", id: nextId++ }])}>
                <Icon name="plus" />
                {t("filter.add").replace(/^\+\s*/, "")}
              </button>
            ) : (
              <p class="drawer-note">{t("filter.max", { max: MAX_FILTERS })}</p>
            )}
            <p class="drawer-note">{t("filter.note")}</p>
          </div>
          <footer class="drawer-foot">
            <button type="button" class="ghost" onClick={() => setDrafts([])}>
              <Icon name="x" />
              {t("common.clearAll")}
            </button>
            <span class="grow" />
            <button type="button" class="ghost" onClick={onClose}>
              {t("common.cancel")}
            </button>
            <button type="submit" class="solid">
              <Icon name="check" />
              {ready.length ? tn("filter.apply", ready.length) : t("filter.everything")}
            </button>
          </footer>
        </form>
      </div>
    </div>
  );
}

/** The filters in force, each with its own remove button, and a way to clear them all when there are several. */
export function FilterChips({ filters, onChange }: { filters: Filter[]; onChange: (filters: Filter[]) => void }) {
  return (
    <>
      {filters.map((f) => (
        <span class="filter">
          <span class="filter-dim">{fieldName(f.dimension)}</span>
          {opName(f.op)} <strong>{label(f.dimension, f.value)}</strong>
          <button type="button" aria-label={t("filter.remove")} onClick={() => onChange(filters.filter((x) => x !== f))}>
            <Icon name="x" />
          </button>
        </span>
      ))}
      {filters.length > 1 ? (
        <button type="button" class="clear" onClick={() => onChange([])}>
          <Icon name="x" />
          {t("common.clearAll")}
        </button>
      ) : null}
    </>
  );
}
