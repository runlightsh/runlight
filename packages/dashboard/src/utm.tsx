import { useEffect, useId, useState } from "preact/hooks";
import { api, type Site, type View } from "./api.js";
import { t } from "./i18n.js";
import { Sheet } from "./links.js";
import { Code } from "./settings.js";
import { TAGS, campaignLink, type Tag } from "./utm-link.js";

/**
 * A form that adds UTM tags to a link, from the Campaigns box: the link updates as it is filled in and
 * copies with a click. Sources, mediums, and campaigns the site has seen in the last year are offered
 * as it is typed, so a campaign keeps one spelling.
 */
export function CampaignLinkBuilder({ site, view, onClose }: { site: Site | undefined; view: View; onClose: () => void }) {
  const host = site?.hostnames[0];
  const [page, setPage] = useState(host ? `https://${host}/` : "");
  const [tags, setTags] = useState<Partial<Record<Tag, string>>>({});
  const [known, setKnown] = useState<Record<string, string[]>>({});
  const id = useId();
  useEffect(() => {
    let live = true;
    const year: View = { ...view, period: "12mo", from: "", to: "", filters: [], compare: "off", compareFrom: "", compareTo: "" };
    for (const { known: dimension } of TAGS) {
      if (!dimension) continue;
      api
        .breakdown(year, dimension, 50)
        .then((r) => live && setKnown((all) => ({ ...all, [dimension]: r.rows.map((row) => row.value).filter(Boolean) })))
        .catch(() => {});
    }
    return () => {
      live = false;
    };
  }, [view.site]);
  const link = campaignLink(page, tags);
  const missing = !campaignLink(page, {}) ? t("utm.needPage") : !tags.source?.trim() ? t("utm.needSource") : "";
  return (
    <Sheet title={t("utm.title")} onClose={onClose}>
      <form class="sheet-body link-form utm-form" onSubmit={(e) => e.preventDefault()}>
        <p class="settings-text">{t("utm.intro")}</p>
        <label class="field-row">
          <span class="field-label">{t("utm.page")}</span>
          <input class="value" type="url" inputMode="url" autoFocus placeholder="https://example.com/pricing" value={page} onInput={(e) => setPage((e.target as HTMLInputElement).value)} />
        </label>
        {TAGS.map(({ key, label, hint, example, known: dimension }) => (
          <label class="field-row">
            <span class="field-label">{t(label)}</span>
            <input
              class="value"
              type="text"
              autoComplete="off"
              spellcheck={false}
              placeholder={example}
              list={dimension && known[dimension]?.length ? `${id}-${key}` : undefined}
              value={tags[key] ?? ""}
              onInput={(e) => setTags((all) => ({ ...all, [key]: (e.target as HTMLInputElement).value }))}
            />
            {dimension && known[dimension]?.length ? (
              <datalist id={`${id}-${key}`}>
                {known[dimension]!.map((value) => (
                  <option value={value} />
                ))}
              </datalist>
            ) : null}
            <span class="field-hint">{t(hint)}</span>
          </label>
        ))}
        <div class="field-row utm-result">
          <span class="field-label">{t("utm.result")}</span>
          {missing ? <p class="field-hint" role="status">{missing}</p> : <Code>{link}</Code>}
          <span class="field-hint">{t("utm.case")}</span>
        </div>
      </form>
    </Sheet>
  );
}
