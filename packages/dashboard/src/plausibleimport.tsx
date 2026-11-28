import { useEffect, useRef, useState } from "preact/hooks";
import { api, type ImportSummary, type Site } from "./api.js";
import { count } from "./format.js";
import { Icon } from "./icons.js";
import { currentLocale, t } from "./i18n.js";
import { dayBatches, readPlausible, type PlausibleExport } from "./plausible.js";
import { unzipText } from "./unzip.js";

const month = (key: string) => new Date(`${key}-01T12:00:00Z`).toLocaleDateString(currentLocale(), { month: "short", year: "numeric", timeZone: "UTC" });
const day = (key: string) => new Date(`${key}T12:00:00Z`).toLocaleDateString(currentLocale(), { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/**
 * Settings, Import, Visits, from Plausible: its export's daily totals, uploaded for review, then kept or
 * thrown away, and rolled back later with one click. Days Runlight already counts are left out.
 */
export function PlausibleVisits({ site }: { site: Site }) {
  const [imports, setImports] = useState<ImportSummary[] | null>(null);
  const [file, setFile] = useState<{ name: string; data: PlausibleExport } | null>(null);
  const [review, setReview] = useState<{ summary: ImportSummary; months: Array<{ month: string; visitors: number; visits: number; pageviews: number }>; skipped: number } | null>(null);
  const [busy, setBusy] = useState<"" | "reading" | "uploading" | "keeping" | "discarding">("");
  const [sent, setSent] = useState({ done: 0, total: 0 });
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const input = useRef<HTMLInputElement>(null);

  const load = async () => {
    const list = (await api.imports(site.id)).imports;
    setImports(list);
    // An import left in review, such as one uploaded before the page was closed, picks up where it was.
    const waiting = list.find((i) => i.state === "review");
    if (waiting && !review) setReview({ ...(await api.importDetail(site.id, waiting.id)), skipped: 0 });
  };
  useEffect(() => {
    setFile(null);
    setReview(null);
    setError("");
    void load().catch((e: Error) => setError(e.message));
  }, [site.id]);

  const choose = async (chosen: File[]) => {
    setFile(null);
    setError("");
    setNote("");
    setBusy("reading");
    try {
      const files = new Map<string, string>();
      for (const f of chosen) {
        if (/\.zip$/i.test(f.name)) for (const [name, text] of await unzipText(new Uint8Array(await f.arrayBuffer()))) files.set(name, text);
        else files.set(f.name, await f.text());
      }
      const data = readPlausible(files, site.hostnames);
      if (!data.rows.length) setError(t("plausible.empty"));
      else setFile({ name: chosen.length === 1 ? chosen[0]!.name : t("plausible.files", { n: chosen.length }), data });
    } catch (e) {
      setError(e instanceof Error && e.message === "Not a ZIP file" ? t("plausible.notZip") : e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  const upload = async () => {
    if (!file) return;
    setBusy("uploading");
    setError("");
    const parts = dayBatches(file.data.rows);
    setSent({ done: 0, total: file.data.rows.length });
    try {
      const { import: started } = await api.startImport(site.id, "plausible");
      let skipped = 0;
      let done = 0;
      for (const part of parts) {
        skipped += (await api.importRows(site.id, started.id, part)).skippedDays;
        done += part.length;
        setSent({ done, total: file.data.rows.length });
      }
      setFile(null);
      setReview({ ...(await api.importDetail(site.id, started.id)), skipped });
      setImports((await api.imports(site.id)).imports);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  const keep = async () => {
    if (!review) return;
    setBusy("keeping");
    try {
      await api.keepImport(site.id, review.summary.id);
      setNote(t("plausible.kept", { days: count(review.summary.days) }));
      setReview(null);
      setImports((await api.imports(site.id)).imports);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  const remove = async (summary: ImportSummary) => {
    setBusy("discarding");
    try {
      await api.deleteImport(site.id, summary.id);
      setNote(t(summary.state === "kept" ? "plausible.rolledBack" : "plausible.discarded", { days: count(summary.days) }));
      if (review?.summary.id === summary.id) setReview(null);
      setImports((await api.imports(site.id)).imports);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  const kept = (imports ?? []).filter((i) => i.state === "kept");
  const peak = Math.max(1, ...(review?.months ?? []).map((m) => m.visitors));
  return (
    <>
      <p class="field-hint">{t("plausible.help")}</p>
      {review ? (
        <div class="import-review">
          <p class="settings-text">
            <strong>{t("plausible.reviewTitle")}</strong>
          </p>
          {review.summary.days ? (
            <>
              <p class="settings-text">
                {t("plausible.reviewSummary", {
                  days: count(review.summary.days),
                  from: day(review.summary.from),
                  to: day(review.summary.to),
                  visitors: count(review.summary.visitors),
                  visits: count(review.summary.visits),
                  pageviews: count(review.summary.pageviews),
                })}
              </p>
              <ul class="import-months" aria-label={t("plausible.byMonth")}>
                {review.months.map((m) => (
                  <li>
                    <span class="import-month">{month(m.month)}</span>
                    <span class="import-bar" aria-hidden="true">
                      <span style={{ width: `${Math.max(1, (m.visitors / peak) * 100)}%` }} />
                    </span>
                    <span class="import-number">{count(m.visitors)}</span>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p class="settings-text">{t("plausible.nothing")}</p>
          )}
          {review.skipped ? <p class="field-hint">{t("plausible.skipped", { n: count(review.skipped) })}</p> : null}
          <p class="field-hint">{t("plausible.reviewNote")}</p>
          <div class="settings-actions start">
            {review.summary.days ? (
              <button type="button" class="solid" disabled={busy !== ""} onClick={() => void keep()}>
                <Icon name="check" />
                {t("plausible.keep")}
              </button>
            ) : null}
            <button type="button" class="ghost" disabled={busy !== ""} onClick={() => void remove(review.summary)}>
              <Icon name="x" />
              {t("plausible.discard")}
            </button>
          </div>
        </div>
      ) : (
        <div class="settings-actions start">
          <button type="button" class={file ? "ghost" : "solid"} disabled={busy !== ""} onClick={() => input.current?.click()}>
            <Icon name="upload" />
            {t(file ? "visits.csvOther" : "plausible.choose")}
          </button>
          {file ? (
            <button type="button" class="solid" disabled={busy !== ""} onClick={() => void upload()}>
              <Icon name="upload" />
              {t("plausible.upload")}
            </button>
          ) : null}
          <input
            ref={input}
            type="file"
            accept=".zip,.csv,application/zip,text/csv"
            multiple
            hidden
            onChange={(e) => {
              const chosen = Array.from((e.target as HTMLInputElement).files ?? []);
              if (chosen.length) void choose(chosen);
              (e.target as HTMLInputElement).value = "";
            }}
          />
        </div>
      )}
      {file && busy === "" ? (
        <p class="field-hint">{t("plausible.read", { name: file.name, days: count(file.data.days), from: day(file.data.from), to: day(file.data.to) })}</p>
      ) : null}
      {busy === "reading" ? <p class="field-hint" role="status">{t("plausible.reading")}</p> : null}
      {busy === "uploading" ? (
        <div class="import-progress" aria-live="polite">
          <div class="progress-bar">
            <span class="progress-fill" style={{ width: `${sent.total ? Math.round((sent.done / sent.total) * 100) : 0}%` }} />
          </div>
          <span class="field-hint">{t("plausible.uploading", { done: count(sent.done), total: count(sent.total) })}</span>
        </div>
      ) : null}
      {error ? <p class="settings-error">{error}</p> : null}
      {note ? (
        <p class="settings-ok-text" role="status">
          <Icon name="check" />
          {note}
        </p>
      ) : null}
      {kept.length ? (
        <div class="field-row">
          <span class="field-label">{t("plausible.past")}</span>
          <ul class="domain-list">
            {kept.map((i) => (
              <li class="domain-row">
                <div class="domain-main">
                  <span class="domain-name import-name">{t("plausible.pastRange", { from: day(i.from), to: day(i.to) })}</span>
                  <span class="domain-status">{t("plausible.pastTotals", { days: count(i.days), visitors: count(i.visitors) })}</span>
                </div>
                <div class="domain-actions">
                  <button type="button" class="copy inline danger" disabled={busy !== ""} onClick={() => void remove(i)}>
                    <Icon name="reset" />
                    {t("plausible.rollBack")}
                  </button>
                </div>
              </li>
            ))}
          </ul>
          <span class="field-hint">{t("plausible.rollBackHint")}</span>
        </div>
      ) : null}
    </>
  );
}
