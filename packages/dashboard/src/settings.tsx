import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { accounts, api, base, signOut, cms, download, install, type ApiToken, type Person, type Site, type View } from "./api.js";
import { Secret } from "./secret.js";
import { People } from "./account.js";
import { AssistantSettings } from "./assistant.js";
import { forgetChats } from "./assistant-action.js";
import { ignoreHolds } from "./ignore.js";
import { EmailReports, EmailService } from "./email.js";
import { Funnels } from "./funnels.js";
import { Goals } from "./goals.js";
import { LANGUAGES, currentLocale, errorText, intlLocale, rich, t, type Key } from "./i18n.js";
import { Icon } from "./icons.js";
import { Chevron, useFlyout } from "./picker.js";
import { ImportLinks } from "./importer.js";
import { ImportVisits } from "./visitsimport.js";
import { domainPrompt, installPrompt, scriptPrompt } from "./prompts.js";
import { DeleteButton } from "./links.js";
import { Sharing } from "./sharing.js";
import { Tokens } from "./tokens.js";
import { setTheme, themeChoice, type ThemeChoice } from "./theme.js";
import { useDialogFocus } from "./focus.js";
import { day } from "./format.js";

export type Section = "general" | "install" | "vitals" | "goals" | "funnels" | "email" | "mail" | "sharing" | "api" | "links" | "import" | "people" | "data" | "assistant";
const SECTIONS: Array<[Section, Key]> = [
  ["general", "settings.general"],
  ["install", "settings.install"],
  ["vitals", "settings.vitals"],
  ["goals", "settings.goals"],
  ["funnels", "settings.funnels"],
  ["mail", "settings.mail"],
  ["email", "settings.email"],
  ["sharing", "settings.sharing"],
  ["api", "settings.api"],
  ["links", "settings.links"],
  ["import", "settings.import"],
  ["data", "settings.data"],
  ["assistant", "settings.assistant"],
];

/** Whether a name from a link is one of the sections, so a mistyped one opens nothing. */
export const isSection = (name: string): name is Section => name === "people" || SECTIONS.some(([id]) => id === name);

function SettingsSignOut({ menu = false }: { menu?: boolean }) {
  return signOut ? <div class="settings-sign-out-row"><a class="settings-sign-out" role={menu ? "menuitem" : undefined} href={signOut} onClick={(e) => { if (!window.confirm(t("app.signOutConfirm"))) e.preventDefault(); else forgetChats(); }}><Icon name="signOut" />{t("app.signOut")}</a></div> : null;
}

/** On a phone the tabs give way to the section's name as a menu of every section. */
function SectionMenu({ sections, section, site, onPick }: { sections: Array<[Section, Key]>; section: Section; site: string; onPick: (id: Section) => void }) {
  const { open, setOpen, root } = useFlyout();
  return (
    <div class="section-menu" ref={root}>
      <button type="button" class="section-button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{t(sections.find(([id]) => id === section)![1])}</span>
        <Chevron />
      </button>
      {open ? (
        <div class="site-flyout section-flyout" role="menu" aria-label={t("settings.title")}>
          <p class="section-flyout-site">{site}</p>
          {sections.map(([id, label]) => (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={id === section}
              class={id === section ? "site-option on" : "site-option"}
              onClick={() => {
                setOpen(false);
                onPick(id);
              }}
            >
              <span class="site-option-text">
                <span class="site-option-name">{t(label)}</span>
              </span>
              {id === section ? <Icon name="check" /> : null}
            </button>
          ))}
          <SettingsSignOut menu />
        </div>
      ) : null}
    </div>
  );
}

function timezones(): string[] {
  try {
    return (Intl as unknown as { supportedValuesOf(key: string): string[] }).supportedValuesOf("timeZone");
  } catch {
    return ["UTC"];
  }
}

function ago(ms: number): string {
  const seconds = Math.round((ms - Date.now()) / 1000);
  const f = new Intl.RelativeTimeFormat(intlLocale(), { numeric: "auto" });
  const abs = Math.abs(seconds);
  if (abs < 60) return f.format(seconds, "second");
  if (abs < 3600) return f.format(Math.round(seconds / 60), "minute");
  if (abs < 86_400) return f.format(Math.round(seconds / 3600), "hour");
  return f.format(Math.round(seconds / 86_400), "day");
}

export function Copy({ text, label, class: extra, iconOnly }: { text: string; label?: string; class?: string; iconOnly?: boolean }) {
  const [done, setDone] = useState(false);
  // Icon only, beside a value: the word comes as its name and its tooltip instead.
  if (iconOnly) {
    const word = done ? t("install.copied") : t("install.copy");
    return (
      <button
        type="button"
        class={done ? "copy-icon done" : "copy-icon"}
        title={word}
        aria-label={word}
        onClick={() => {
          navigator.clipboard
            ?.writeText(text)
            .then(() => {
              setDone(true);
              setTimeout(() => setDone(false), 1600);
            })
            .catch(() => {});
        }}
      >
        <Icon name={done ? "check" : "copy"} />
      </button>
    );
  }
  return (
    <button
      type="button"
      class={extra ? `copy ${extra}` : "copy"}
      onClick={() => {
        navigator.clipboard
          ?.writeText(text)
          .then(() => {
            setDone(true);
            setTimeout(() => setDone(false), 1600);
          })
          .catch(() => {});
      }}
    >
      <Icon name={done ? "check" : label ? "sparkle" : "copy"} />
      {done ? t("install.copied") : (label ?? t("install.copy"))}
    </button>
  );
}

export function Code({ children }: { children: string }) {
  return (
    <div class="code">
      {/* Focusable, so a keyboard can scroll a long line sideways. */}
      <pre tabIndex={0}>
        <code>{children}</code>
      </pre>
      <Copy text={children} />
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ComponentChildren }) {
  return (
    <label class="field-row">
      <span class="field-label">{label}</span>
      {children}
      {hint ? <span class="field-hint">{hint}</span> : null}
    </label>
  );
}

function General({ site, admin, requirePassword, onSaved, onLanguage, onDeleted }: { site: Site; admin: boolean; requirePassword: boolean; onSaved: (site: Site) => void; onLanguage: (code: string) => void; onDeleted: (id: string) => void }) {
  const [name, setName] = useState(site.name);
  const [hostnames, setHostnames] = useState(site.hostnames.join(", "));
  const [timezone, setTimezone] = useState(site.timezone);
  const [state, setState] = useState<"idle" | "saving" | "saved">("idle");
  const [error, setError] = useState("");
  const [theme, setThemeChoice] = useState<ThemeChoice>(themeChoice());
  const zones = timezones();
  // Where a site lives is for an admin to change; an account kept to the site may rename it only.
  const hostsChanged = install.managed && admin && hostnames.split(/[\s,]+/).filter(Boolean).join(",") !== site.hostnames.join(",");
  const changed = name.trim() !== site.name || timezone !== site.timezone || hostsChanged;

  const save = (e: Event) => {
    e.preventDefault();
    setState("saving");
    setError("");
    api
      .updateSite(site.id, { name: name.trim(), timezone, ...(hostsChanged ? { hostnames } : {}) })
      .then((r) => {
        onSaved(r.site);
        setState("saved");
      })
      .catch((err: Error) => {
        setError(err.message);
        setState("idle");
      });
  };

  return (
    <>
      {site.remote ? <RemoteCallout site={site} /> : null}
      <form class="settings-group" onSubmit={save}>
        <Field label={t("settings.siteName")}>
          <input class="value" type="text" maxLength={80} value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
        </Field>
        {install.managed && !site.remote && admin ? (
          <Field label={t("sites.domains")} hint={t("sites.domainsHint")}>
            <input class="value" type="text" value={hostnames} onInput={(e) => setHostnames((e.target as HTMLInputElement).value)} />
          </Field>
        ) : null}
        {/* A connected site's days follow its install's timezone, which only a manage token can change. */}
        {site.remote && !site.manage ? null : (
          <Field label={t("settings.timezone")} hint={t("settings.timezoneHint")}>
            <select class="value" value={timezone} onChange={(e) => setTimezone((e.target as HTMLSelectElement).value)}>
              {(zones.includes(timezone) ? zones : [timezone, ...zones]).map((z) => (
                <option value={z}>{z.replace(/_/g, " ")}</option>
              ))}
            </select>
          </Field>
        )}
        <div class="settings-actions">
          {error ? <span class="settings-error">{error}</span> : null}
          {state === "saved" && !changed ? <span class="settings-ok">{t("settings.saved")}</span> : null}
          <button type="submit" class="solid" disabled={!changed || state === "saving" || !name.trim()}>
            <Icon name="save" />
            {t(state === "saving" ? "settings.saving" : "settings.save")}
          </button>
        </div>
      </form>
      <div class="settings-group">
        <Field label={t("settings.language")} hint={t("settings.languageHint")}>
          <select class="value" value={currentLocale()} onChange={(e) => onLanguage((e.target as HTMLSelectElement).value)}>
            {LANGUAGES.map(([code, label]) => (
              <option value={code}>{label}</option>
            ))}
          </select>
        </Field>
        <div class="field-row">
          <span class="field-label">{t("settings.theme")}</span>
          <div class="ops" role="radiogroup" aria-label={t("settings.theme")}>
            {(["system", "light", "dark"] as const).map((choice) => (
              <button
                type="button"
                role="radio"
                aria-checked={theme === choice}
                class={theme === choice ? "op on" : "op"}
                onClick={() => {
                  setTheme(choice);
                  setThemeChoice(choice);
                }}
              >
                {t(choice === "system" ? "settings.themeSystem" : choice === "light" ? "settings.themeLight" : "settings.themeDark")}
              </button>
            ))}
          </div>
          <span class="field-hint">{t("settings.languageHint")}</span>
        </div>
      </div>
      <OwnVisits site={site} />
      {install.managed && admin ? (
        <div class="settings-group">
          <div class="field-row">
            <span class="field-label">{t(site.remote ? "sites.disconnect" : "sites.delete")}</span>
            <span class="field-hint">{t(site.remote ? "sites.disconnectHint" : "sites.deleteHint")}</span>
            <div>
              <DeleteSite site={site} requirePassword={requirePassword} onDeleted={onDeleted} />
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

function DeleteSite({ site, requirePassword, onDeleted }: { site: Site; requirePassword: boolean; onDeleted: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const label = t(site.remote ? "sites.disconnectButton" : "sites.delete");
  if (!open) return <button type="button" class="copy inline danger" onClick={() => setOpen(true)}><Icon name={site.remote ? "unlink" : "trash"} />{label}</button>;
  const submit = async (event: Event) => {
    event.preventDefault();
    if (busy || !confirmed || (requirePassword && !password)) return;
    setBusy(true);
    setError("");
    try {
      await api.deleteSite(site.id, requirePassword ? password : undefined);
      onDeleted(site.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPassword("");
      setBusy(false);
    }
  };
  return <form class="settings-group" onSubmit={submit}>
    <p class="settings-text">{t(site.remote ? "sites.disconnectName" : "app.confirmDelete", { name: site.name })}</p>
    {requirePassword ? <label class="field-row">
      <span class="field-label">{t("twofa.password")}</span>
      <Secret class="value" autoComplete="current-password" required value={password} disabled={busy} onInput={(event) => setPassword((event.target as HTMLInputElement).value)} />
    </label> : null}
    <label class="invite-scope"><input type="checkbox" required checked={confirmed} disabled={busy} onChange={(event) => setConfirmed((event.target as HTMLInputElement).checked)} />{t(site.remote ? "sites.confirmDisconnect" : "sites.deleteAcknowledge")}</label>
    {error ? <p class="settings-error" role="alert">{error}</p> : null}
    <div class="settings-actions start">
      <button class="solid danger" type="submit" disabled={busy || !confirmed || (requirePassword && !password)}><Icon name={site.remote ? "unlink" : "trash"} />{t(busy ? "sites.deleting" : site.remote ? "sites.disconnectButton" : "sites.delete")}</button>
      <button class="ghost" type="button" disabled={busy} onClick={() => { setOpen(false); setPassword(""); setConfirmed(false); setError(""); }}>{t("common.cancel")}</button>
    </div>
  </form>;
}

const RETENTION = [6, 12, 24, 36, 60];

/**
 * Whether the site drops visits from browsers that ask not to be tracked, with Do Not Track or Global
 * Privacy Control. Saved as soon as it changes.
 */
function PrivacySignals({ site, onSaved }: { site: Site; onSaved: (site: Site) => void }) {
  // A connected install that could not be reached, or is older, does not say; it is left alone then.
  const unknown = site.privacySignals === undefined;
  const [on, setOn] = useState(site.privacySignals === true);
  const [state, setState] = useState<"idle" | "saving" | "saved">("idle");
  const [error, setError] = useState("");
  const change = (next: boolean) => {
    setOn(next);
    setState("saving");
    setError("");
    api
      .updateSite(site.id, { privacySignals: next })
      .then((r) => {
        onSaved({ ...site, ...r.site, privacySignals: next });
        setState("saved");
      })
      .catch((err: Error) => {
        setOn(!next);
        setError(err.message);
        setState("idle");
      });
  };
  return (
    <div class="settings-group">
      <div class="field-row">
        <span class="field-label">{t("data.signals")}</span>
        <span class="field-hint">{rich("data.signalsHint", { attr: <code>data-dnt</code> })}</span>
      </div>
      {/* The same card as Core Web Vitals' switch, with a real checkbox underneath. */}
      <label class={`toggle-card${on ? " on" : ""}${unknown || state === "saving" ? " busy" : ""}`}>
        <input class="visually-hidden" type="checkbox" checked={on} disabled={unknown || state === "saving"} onChange={(e) => change(e.currentTarget.checked)} />
        <span class="toggle-mark" aria-hidden="true">
          <Icon name="check" />
        </span>
        <span class="toggle-text">
          <strong>{t("data.signalsOn")}</strong>
        </span>
      </label>
      {unknown && site.remote ? <p class="settings-warning">{t("data.unreachable", { url: site.remote })}</p> : null}
      <div class="settings-actions">
        {error ? <span class="settings-error">{error}</span> : null}
        {state === "saved" ? <span class="settings-ok">{t("settings.saved")}</span> : null}
      </div>
    </div>
  );
}

/** Runlight's docs in the dashboard's language: English at the root of runlight.sh, the others under their code. */
function docsUrl(): string {
  const lang = currentLocale();
  return lang === "en" || !LANGUAGES.some(([code]) => code === lang) ? "https://runlight.sh/docs/" : `https://runlight.sh/${lang}/docs/`;
}

/** Kilobytes, to one decimal, in the dashboard's language. */
function kilobytes(bytes: number): string {
  return new Intl.NumberFormat(intlLocale(), { style: "unit", unit: "kilobyte", maximumFractionDigits: 1, minimumFractionDigits: 1 }).format(bytes / 1024);
}

/**
 * Whether the site measures Core Web Vitals. Its tracker then has the code that measures them built in, so
 * the setting says how much larger that makes it. Saved as soon as it changes.
 */
function VitalsSetting({ site, onSaved }: { site: Site; onSaved: (site: Site) => void }) {
  // A connected install that could not be reached, or is older, does not say; it is left alone then.
  const unknown = site.vitals === undefined;
  const [on, setOn] = useState(site.vitals === true);
  const [state, setState] = useState<"idle" | "saving" | "saved">("idle");
  const [error, setError] = useState("");
  const sizes = install.tracker;
  const change = (next: boolean) => {
    setOn(next);
    setState("saving");
    setError("");
    api
      .updateSite(site.id, { vitals: next })
      .then((r) => {
        onSaved({ ...site, ...r.site, vitals: next });
        setState("saved");
      })
      .catch((err: Error) => {
        setOn(!next);
        setError(err.message);
        setState("idle");
      });
  };
  return (
    <div class="settings-group">
      <p class="settings-text">{t("vitals.settingHint")}</p>
      {/* The switch as a card: a round mark that fills with a check when on, the size it costs beneath its name.
          A real checkbox underneath, so keys and screen readers work as they do on any checkbox. */}
      <label class={`toggle-card${on ? " on" : ""}${unknown || state === "saving" ? " busy" : ""}`}>
        <input class="visually-hidden" type="checkbox" checked={on} disabled={unknown || state === "saving"} onChange={(e) => change(e.currentTarget.checked)} />
        <span class="toggle-mark" aria-hidden="true">
          <Icon name="check" />
        </span>
        <span class="toggle-text">
          <strong>{t("vitals.settingOn")}</strong>
          {sizes ? <span>{t("vitals.settingSize", { extra: kilobytes(sizes.vitalsBytes - sizes.bytes), plain: kilobytes(sizes.bytes), vitals: kilobytes(sizes.vitalsBytes) })}</span> : null}
        </span>
      </label>
      {unknown && site.remote ? <p class="settings-warning">{t("data.unreachable", { url: site.remote })}</p> : null}
      <div class="settings-actions">
        {error ? <span class="settings-error">{error}</span> : null}
        {state === "saved" ? <span class="settings-ok">{t(on ? "vitals.settingSavedOn" : "settings.saved")}</span> : null}
      </div>
    </div>
  );
}

/** How long the site keeps its visits, and a download of everything it has. */
function Data({ site, onSaved }: { site: Site; onSaved: (site: Site) => void }) {
  const kept = site.retentionMonths ?? null;
  // A connected install that could not be reached sends no retention, rather than a wrong one.
  const unknown = Boolean(site.remote) && site.retentionMonths === undefined;
  const [months, setMonths] = useState<number | null>(kept);
  const [state, setState] = useState<"idle" | "saving" | "saved">("idle");
  const [error, setError] = useState("");
  const label = (n: number) => (n % 12 === 0 ? t("data.years", { n: n / 12 }) : t("data.months", { n }));
  // Saving a shorter time deletes at once, so say from when before it happens.
  const cutoff = months === null || (kept !== null && months >= kept) ? null : (() => {
    const d = new Date();
    d.setMonth(d.getMonth() - months);
    return d.toLocaleDateString(intlLocale(), { day: "numeric", month: "long", year: "numeric" });
  })();

  const save = (e: Event) => {
    e.preventDefault();
    setState("saving");
    setError("");
    api
      .updateSite(site.id, { retentionMonths: months })
      .then((r) => {
        onSaved({ ...site, ...r.site, retentionMonths: months });
        setState("saved");
      })
      .catch((err: Error) => {
        setError(err.message);
        setState("idle");
      });
  };

  return (
    <>
      <form class="settings-group" onSubmit={save}>
        <Field label={t("data.retention")} hint={t("data.retentionHint")}>
          <select class="value" disabled={unknown} value={months === null ? "" : String(months)} onChange={(e) => {
            const v = (e.target as HTMLSelectElement).value;
            setMonths(v ? Number(v) : null);
            setState("idle");
          }}>
            <option value="">{t("data.forever")}</option>
            {RETENTION.map((n) => (
              <option value={String(n)}>{label(n)}</option>
            ))}
          </select>
        </Field>
        {unknown ? <p class="settings-warning">{t("data.unreachable", { url: site.remote! })}</p> : null}
        {cutoff ? <p class="settings-warning">{t("data.deletesBefore", { date: cutoff })}</p> : null}
        <div class="settings-actions">
          {error ? <span class="settings-error">{error}</span> : null}
          {state === "saved" && months === kept ? <span class="settings-ok">{t("settings.saved")}</span> : null}
          <button type="submit" class="solid" disabled={months === kept || state === "saving"}>
            <Icon name="save" />
            {t(state === "saving" ? "settings.saving" : "settings.save")}
          </button>
        </div>
      </form>
      <PrivacySignals site={site} onSaved={onSaved} />
      <div class="settings-group">
        <div class="field-row">
          <span class="field-label">{t("data.export")}</span>
          <span class="field-hint">{t("data.exportHint")}</span>
          <div>
            <button type="button" class="ghost" onClick={() => void download("export", new URLSearchParams({ site: site.id, period: "all" })).catch((err: Error) => setError(err.message))}>
              <Icon name="download" />
              {t("data.download")}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

/** Read once as the page loads, before the dashboard rewrites its address: back from connecting a site. */
const JUST_CONNECTED = new URLSearchParams(location.search).get("connected") === "1";

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** Where a connected site is counted, and either that its settings change from here or a way to allow it. */
function RemoteCallout({ site }: { site: Site }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const allow = () => {
    setError("");
    setBusy(true);
    api
      .connect(site.remote!, site.remoteSite)
      .then((r) => location.assign(r.authorize))
      .catch((err: Error) => {
        setError(err.message);
        setBusy(false);
      });
  };
  return (
    <div class="remote-callout">
      {JUST_CONNECTED ? (
        <p class="settings-ok-text" role="status">
          <Icon name="check" />
          {t("sites.connected", { host: hostOf(site.remote!) })}
        </p>
      ) : null}
      <div class="prompt-row">
        <span class="callout-icon" aria-hidden="true">
          <Icon name="external" />
        </span>
        <span class="callout-text settings-text">
          <strong>{t("sites.remoteTitle")}</strong>
          {t(site.manage ? "sites.remoteManaged" : "sites.remoteNote", { url: site.remote! })}
        </span>
        {site.connection === "refused" ? (
          // The way back when the install has deleted this server's token, offered only then.
          <button type="button" class="box-button solid" disabled={busy} title={t("sites.reconnectHint")} onClick={allow}>
            <Icon name="key" />
            {t("sites.reconnect")}
          </button>
        ) : site.manage ? (
          <a class="box-button" href={site.remote} target="_blank" rel="noopener">
            <Icon name="external" />
            {t("sites.openRemote")}
          </a>
        ) : (
          <button type="button" class="box-button solid" disabled={busy} onClick={allow}>
            <Icon name="key" />
            {t("sites.allowChanges")}
          </button>
        )}
      </div>
      {site.connection === "refused" && !JUST_CONNECTED ? <p class="settings-error">{t("sites.refused", { host: hostOf(site.remote!) })}</p> : null}
      {error ? <p class="settings-error">{error}</p> : null}
    </div>
  );
}

/** One of the plugin's settings, under the label the plugin gives it, with a hint below. */
function PluginSetting({ label, hint, children }: { label: string; hint: string; children: ComponentChildren }) {
  return (
    <div class="field-row">
      <span class="field-label">{label}</span>
      <span class="field-hint">{hint}</span>
      {children}
    </div>
  );
}

/**
 * What the WordPress, Drupal, and Craft plugins ask for, each under the label their settings use: the address,
 * the site id, the key that reports AI agents reading the site's pages, and the key that shows its dashboard in
 * the CMS's admin pages (an API token that only gets tickets for this site's read-only view, shown once).
 */
function PluginSettings({ site }: { site: Site }) {
  const [agentsKey, setAgentsKey] = useState("");
  const [dashboardKey, setDashboardKey] = useState("");
  const [madeId, setMadeId] = useState("");
  const [dashboardKeys, setDashboardKeys] = useState<ApiToken[]>([]);
  const [making, setMaking] = useState(false);
  const [error, setError] = useState("");
  const loadKeys = () => api.tokens().then((r) => setDashboardKeys(r.tokens.filter((token) => token.site === site.id && token.scope === "embed")));
  useEffect(() => {
    void loadKeys().catch((e: Error) => setError(e.message));
    api
      .observeKey(site.id)
      .then((r) => setAgentsKey(r.key))
      .catch((e: Error) => setError(e.message));
  }, [site.id]);
  const replace = () =>
    api
      .newObserveKey(site.id)
      .then((r) => setAgentsKey(r.key))
      .catch((e: Error) => setError(e.message));
  const make = () => {
    setMaking(true);
    return api
      .createToken(t("plugin.dashboardKeyName"), site.id, "embed")
      .then((r) => {
        setError("");
        setDashboardKey(r.secret);
        setMadeId(r.token.id);
        return loadKeys();
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setMaking(false));
  };
  const revoke = (id: string) => {
    setError("");
    void api.deleteToken(id).then(() => {
      if (madeId === id) {
        setMadeId("");
        setDashboardKey("");
      }
      return loadKeys();
    }).catch((e: Error) => setError(e.message));
  };
  return (
    <div class="settings-group">
      <p class="settings-text">
        <strong>{t("plugin.title")}</strong>
      </p>
      <p class="settings-text">{t("plugin.intro")}</p>
      <PluginSetting label={t("plugin.address")} hint={t("plugin.addressHint")}>
        <Code>{`${location.origin}${base}`}</Code>
      </PluginSetting>
      <PluginSetting label={t("plugin.site")} hint={t("plugin.siteHint")}>
        <Code>{site.id}</Code>
        <p class="field-hint plugin-keys-note">{t("plugin.keysHint")}</p>
      </PluginSetting>
      <div class="plugin-keys">
        <PluginSetting label={t("plugin.agentsKey")} hint={t("plugin.agentsKeyHint")}>
          {agentsKey ? <Code>{agentsKey}</Code> : null}
          <div class="settings-actions start">
            <button type="button" class="ghost" onClick={() => void replace()}>
              <Icon name="refresh" />
              {t("plugin.replace")}
            </button>
          </div>
        </PluginSetting>
        <PluginSetting label={t("plugin.dashboardKey")} hint={t("plugin.dashboardKeyHint")}>
          {dashboardKey ? (
            <>
              <p class="settings-text">{t("tokens.once")}</p>
              <Code>{dashboardKey}</Code>
            </>
          ) : null}
          {dashboardKeys.length ? (
            <ul class="domain-list share-list">
              {dashboardKeys.map((token) => (
                <li key={token.id}>
                  <div class="domain-main">
                    <span class="share-name">{token.name}</span>
                    <span class="share-meta">{`rl_…${token.hint}`} · {t("links.createdOn", { date: day(new Date(token.createdAt).toISOString().slice(0, 10)) })}</span>
                  </div>
                  <div class="domain-actions">
                    <DeleteButton name={token.name} label={t("plugin.revoke")} onDelete={() => revoke(token.id)} />
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
          <div class="settings-actions start">
            <button type="button" class="ghost" disabled={making} onClick={() => void make()}>
              <Icon name="key" />
              {t(dashboardKeys.length ? "plugin.another" : "plugin.make")}
            </button>
          </div>
        </PluginSetting>
      </div>
      {error ? <span class="settings-error">{error}</span> : null}
    </div>
  );
}

/** Settings, Import: visit history from Umami, or short links from any of several services. */
function Import({ site }: { site: Site }) {
  const [kind, setKind] = useState<"visits" | "links">("visits");
  return (
    <>
      <div class="ops import-kind" role="radiogroup" aria-label={t("settings.import")}>
        {(["visits", "links"] as const).map((k) => (
          <button type="button" role="radio" aria-checked={kind === k} class={kind === k ? "op on" : "op"} onClick={() => setKind(k)}>
            {t(k === "visits" ? "visits.tab" : "visits.linksTab")}
          </button>
        ))}
      </div>
      {kind === "visits" ? <ImportVisits site={site} /> : <ImportLinks site={site} />}
    </>
  );
}

/** Settings, General: leaving out your own visits, in this browser or, for a site on another domain, from a link on it. */
function OwnVisits({ site }: { site: Site }) {
  const [ignored, setIgnored] = useState(() => {
    try {
      // "1" is what this switch keeps, with no end; the site's ?runlight=ignore link keeps the time, good for a year.
      return ignoreHolds(localStorage.getItem("runlight_ignore"), Date.now());
    } catch {
      return false;
    }
  });
  const host = site.hostnames[0];
  const ignoreLink = host ? `https://${host}/?runlight=ignore` : "";
  const toggle = () => {
    try {
      if (ignored) localStorage.removeItem("runlight_ignore");
      else localStorage.setItem("runlight_ignore", "1");
      setIgnored(!ignored);
    } catch {}
  };
  return (
    <div class="settings-group">
      <div class="field-row">
        <span class="field-label">{t("install.ignore")}</span>
        {install.managed ? null : (
          <>
            <span class="settings-text">{t(ignored ? "install.ignored" : "install.counted")}</span>
            <div>
              <button type="button" class="ghost" onClick={toggle}>
                <Icon name={ignored ? "refresh" : "x"} />
                {t(ignored ? "install.trackButton" : "install.ignoreButton")}
              </button>
            </div>
          </>
        )}
        {ignoreLink ? (
          <span class={install.managed ? "settings-text" : "field-hint"}>
            {/* The server's dashboard is never on the site's own domain, so the setting has to be made there. */}
            {rich(install.managed ? "install.ignoreServer" : "install.ignoreElsewhere", {
              link: (
                <a href={ignoreLink} target="_blank" rel="noopener">
                  {ignoreLink}
                </a>
              ),
            })}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/** The site's own domain without a leading www, which a domain for its script sits under. */
function bareHost(site: Site): string {
  return (site.hostnames[0] ?? "").replace(/^www\./, "");
}

/** A link domain under one of the site's own hostnames, the one its script is best loaded from. */
function ownDomain(site: Site, domains: string[]): string {
  const hosts = site.hostnames.map((h) => h.replace(/^www\./, ""));
  return domains.find((d) => hosts.some((h) => d === h || d.endsWith(`.${h}`))) ?? "";
}

/**
 * A domain of the site's own to load the script from, added before the script is, so the script is
 * added once. Once added it is picked, and the install steps show its record and check.
 */
function OwnDomain({ site, onAdded }: { site: Site; onAdded: (domain: string) => void }) {
  const host = bareHost(site);
  const suggestion = host ? `stats.${host}` : "";
  const [draft, setDraft] = useState(suggestion);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => setDraft(suggestion), [site.id]);
  const add = (e: Event) => {
    e.preventDefault();
    setError("");
    setBusy(true);
    api
      .addLinkDomain(site.id, draft.trim())
      .then((r) => onAdded(r.domain))
      .catch((err: Error) => setError(err.message))
      .finally(() => setBusy(false));
  };
  return (
    <div class="own-domain-box">
      <span class="callout-text settings-text">
        <strong>{t("install.ownTitle")}</strong>
        {t("install.ownHelp", { example: suggestion || "stats.example.com" })}
      </span>
      <form class="domain-add" onSubmit={add}>
        <input class="value" type="text" aria-label={t("install.ownTitle")} placeholder={suggestion || "stats.example.com"} value={draft} onInput={(e) => setDraft((e.target as HTMLInputElement).value)} />
        <button type="submit" class="solid" disabled={busy || !draft.trim()}>
          <Icon name="globe" />
          {t("links.addDomain")}
        </button>
      </form>
      {error ? <span class="settings-error">{error}</span> : null}
    </div>
  );
}

export function Install({ site, sites, canAddDomain = false }: { site: Site; sites: Site[]; canAddDomain?: boolean }) {
  // The site's link domains reach Runlight too, so the script can load from one on the site's own domain.
  const [domains, setDomains] = useState<string[]>([]);
  // Whether each domain reaches Runlight yet; a domain is missing while it is checked.
  const [verified, setVerified] = useState<Record<string, boolean>>({});
  // The domain picked to load from, or null until one is, when a verified one of the site's own is used.
  const [chosen, setChosen] = useState<string | null>(null);
  // A domain added here, whose steps and check stay in view until it works and after.
  const [added, setAdded] = useState("");
  const [domainError, setDomainError] = useState("");
  const live = useRef(site.id);
  const checkDomain = (domain: string) =>
    api
      .checkLinkDomain(site.id, domain)
      .then((r) => r.working)
      .catch(() => false)
      .then((working) => {
        if (live.current === site.id) setVerified((v) => ({ ...v, [domain]: working }));
      });
  useEffect(() => {
    live.current = site.id;
    setDomains([]);
    setVerified({});
    setChosen(null);
    setAdded("");
    setDomainError("");
    if (cms || site.remote) return;
    api
      .linkDomains(site.id)
      .then((r) => {
        if (live.current !== site.id) return;
        setDomains(r.domains);
        for (const d of r.domains) void checkDomain(d);
      })
      .catch(() => {});
  }, [site.id]);
  // Only a domain that reaches Runlight is offered to load from, since the script would not load from
  // any other. Until one is picked, a verified domain under the site's own name is.
  const usable = domains.filter((d) => verified[d]);
  const from = chosen !== null ? (usable.includes(chosen) ? chosen : "") : ownDomain(site, usable) || (usable.includes(added) ? added : "");
  // The domain being set up for the script: the site's own, or the one just added here.
  const mine = ownDomain(site, domains) || added;
  const setup = mine && (verified[mine] === false || mine === added) ? mine : "";
  const origin = from ? `https://${from}` : location.origin;
  // The standalone server always names the site, since its script serves many.
  const several = sites.length > 1 || install.managed;
  // The standalone server's script names its site, so it carries only that site's click rules.
  const src = `${origin}${base}/s.js${install.managed ? `?site=${encodeURIComponent(site.id)}` : ""}`;
  const script = `<script defer src="${src}"${several ? ` data-site="${site.id}"` : ""}></script>`;
  const host = site.hostnames[0];

  return (
    <>
      <p class={site.lastSeen ? "status receiving" : "status"}>
        <span class={site.lastSeen ? "beat on" : "beat"} aria-hidden="true" />
        {site.lastSeen ? t("install.live", { when: ago(site.lastSeen) }) : t("install.none")}
      </p>
      {cms ? (
        <p class="settings-text">{t("install.cms", { cms })}</p>
      ) : (
        <div class="prompt-row">
          <span class="callout-icon" aria-hidden="true">
            <Icon name="sparkle" />
          </span>
          <span class="callout-text settings-text">
            <strong>{t("prompt.title")}</strong>
            {t("prompt.installHint")}
          </span>
          <Copy class="prompt-button" label={t("prompt.copy")} text={install.managed ? scriptPrompt({ script, host }) : installPrompt({ origin: location.origin, base, site: several ? site.id : undefined })} />
        </div>
      )}
      <div class="settings-group">
        {cms ? null : (
          <>
            {mine || !canAddDomain || site.remote ? null : (
              <OwnDomain
                site={site}
                onAdded={(domain) => {
                  setDomains((all) => [...all, domain]);
                  setAdded(domain);
                  void checkDomain(domain);
                }}
              />
            )}
            {setup ? (
              <div class="own-domain-setup">
                <ul class="domain-list own-domain">
                  <DomainRow
                    site={site.id}
                    domain={setup}
                    fallbackHost={location.hostname}
                    onChecked={(working) => setVerified((v) => ({ ...v, [setup]: working }))}
                    onRemove={() =>
                      api
                        .removeLinkDomain(site.id, setup)
                        .then(() => {
                          // A mistyped domain goes, and the box to add one comes back.
                          setDomains((all) => all.filter((d) => d !== setup));
                          setAdded("");
                          if (chosen === setup) setChosen(null);
                        })
                        .catch((err: Error) => setDomainError(err.message))
                    }
                  />
                </ul>
                {domainError ? <span class="settings-error">{domainError}</span> : null}
                <p class="field-hint">{t(verified[setup] ? "install.ownReady" : "install.ownPending", { domain: setup })}</p>
              </div>
            ) : null}
            <p class="settings-text">{rich("install.script", { tag: <code>{"</head>"}</code> })}</p>
            {usable.length ? (
              <Field label={t("install.from")} hint={t("install.fromHint")}>
                <select class="value" value={from} onChange={(e) => setChosen((e.target as HTMLSelectElement).value)}>
                  <option value="">{location.host}</option>
                  {usable.map((d) => (
                    <option value={d}>{d}</option>
                  ))}
                </select>
              </Field>
            ) : null}
            <Code>{script}</Code>
          </>
        )}
        <p class="settings-text">{t("install.events")}</p>
        <Code>{`<button data-runlight="Signup" data-runlight-plan="pro">Sign up</button>`}</Code>
        <p class="settings-text">{t("install.eventsJs")}</p>
        <Code>{`runlight("Newsletter signup", { source: "footer" })`}</Code>
        {install.managed || cms ? null : (
          <>
            <p class="settings-text">{t("install.agents")}</p>
            <Code>{`// proxy.ts, in Next.js 16 and later
import { rl } from "@/lib/runlight";
export function proxy(request: Request) {
  void rl.observe(request);
}`}</Code>
            <Code>{`// middleware.ts, in Next.js 15 and earlier
import { rl } from "@/lib/runlight";
export async function middleware(request: Request) {
  void rl.observe(request);
}
// From Next.js 15.5, so it can reach a SQLite or Postgres store; before that, middleware only runs on the edge.
export const config = { runtime: "nodejs" };`}</Code>
          </>
        )}
      </div>
      {cms ? null : <PluginSettings site={site} />}
    </>
  );
}

function useDomainCheck(site: string, domain: string) {
  const [state, setState] = useState<{ working: boolean; reason: string; target?: { host: string; addresses: string[] } } | null>(null);
  const check = () => {
    setState(null);
    api
      .checkLinkDomain(site, domain)
      // The reason in the dashboard's own words when the check gives a code.
      .then((r) => setState({ working: r.working, reason: (r.code && errorText(r.code, r.params)) || r.reason, target: r.target }))
      .catch((e: Error) => setState({ working: false, reason: e.message }));
  };
  useEffect(check, [domain]);
  return { state, check };
}

/** Second-level suffixes under which a domain's name is three labels long, such as example.co.uk. */
const TWO_PART_SUFFIXES = new Set(["co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "com.au", "net.au", "org.au", "co.nz", "org.nz", "com.br", "co.jp", "co.za", "com.mx", "com.tr", "co.in", "com.sg", "com.hk", "co.il", "com.ar", "com.cn", "co.kr"]);

/** The DNS name a record for a domain takes at its provider: "@" for the domain itself, else the part before it. */
function recordName(domain: string): string {
  const labels = domain.split(".");
  const base = TWO_PART_SUFFIXES.has(labels.slice(-2).join(".")) ? 3 : 2;
  return labels.length <= base ? "@" : labels.slice(0, labels.length - base).join(".");
}

/** The DNS record to add, then HTTPS, then a check, for one domain, with each value ready to copy. */
function DomainSetup({ domain, target, onCheck }: { domain: string; target: { host: string; addresses: string[] }; onCheck: () => void }) {
  const name = recordName(domain);
  const apex = name === "@";
  // A dashboard reached by its address or as localhost has no public name yet; the record still shows
  // what it will be, with a word that it works once there is one.
  const local = /^[\d.]+$/.test(target.host) || target.host.includes(":") || target.host === "localhost" || target.host.endsWith(".localhost");
  // A subdomain takes a CNAME. A bare domain takes A records to the server's public addresses, or an
  // ALIAS to its name where they are not known.
  const records = !apex
    ? [{ type: "CNAME", value: target.host }]
    : target.addresses.length
      ? target.addresses.map((ip) => ({ type: ip.includes(":") ? "AAAA" : "A", value: ip }))
      : [{ type: "ALIAS", value: target.host }];
  return (
    <div class="domain-setup">
      {records.map((r) => (
        <div class="dns-record">
          <span class="dns-field">
            <span class="dns-label">{t("links.recordType")}</span>
            <code>{r.type}</code>
          </span>
          <span class="dns-field">
            <span class="dns-label">{t("links.recordName")}</span>
            <span class="dns-value">
              <code>{name}</code>
              <Copy iconOnly text={name} />
            </span>
          </span>
          <span class="dns-field grow">
            <span class="dns-label">{t("links.recordValue")}</span>
            <span class="dns-value">
              <code>{r.value}</code>
              <Copy iconOnly text={r.value} />
            </span>
          </span>
        </div>
      ))}
      <ol class="setup-steps">
        <li>{t(records[0]!.type === "ALIAS" ? "links.doDnsAlias" : "links.doDns")}</li>
        <li>{t("links.doHttps", { domain })}</li>
        <li>{t("links.doCheck")}</li>
      </ol>
      {local ? <p class="field-hint">{t("links.localNote", { host: target.host })}</p> : null}
      <div class="setup-actions">
        <button type="button" class="copy inline" onClick={onCheck}>
          <Icon name="refresh" />
          {t("links.recheck")}
        </button>
        <a class="copy inline" href="https://runlight.sh/docs/links/#custom-domains" target="_blank" rel="noopener">
          <Icon name="external" />
          {t("links.guide")}
        </a>
      </div>
    </div>
  );
}

/** One domain: its name and status on the left, its actions side by side on the right, and how to set it up. */
function DomainRow({ site, domain, fallbackHost, onRemove, onChecked }: { site: string; domain: string; fallbackHost: string; onRemove?: () => void; onChecked?: (working: boolean) => void }) {
  const { state, check } = useDomainCheck(site, domain);
  useEffect(() => {
    if (state) onChecked?.(state.working);
  }, [state]);
  // An install from before checks said where to point gives no target; its own name stands in.
  const target = state ? (state.target ?? { host: fallbackHost, addresses: [] }) : null;
  // The steps open by themselves for a domain that does not reach Runlight yet, and on demand once it does.
  const [open, setOpen] = useState<boolean | null>(null);
  const showing = open ?? (state !== null && !state.working);
  return (
    <li class="domain-row">
      <div class="domain-main">
        <span class="domain-name">{domain}</span>
        <span class={!state ? "domain-status" : state.working ? "domain-status ok" : "domain-status bad"}>
          {state ? <span class={state.working ? "beat on" : "beat off"} aria-hidden="true" /> : null}
          {!state ? t("links.checking") : state.working ? t("links.working") : t("links.notWorking", { reason: state.reason })}
        </span>
      </div>
      <div class="domain-actions">
        {target ? (
          <button type="button" class={showing ? "copy inline on" : "copy inline"} aria-expanded={showing} onClick={() => setOpen(!showing)}>
            <Icon name="list" />
            {t("links.setup")}
          </button>
        ) : null}
        {onRemove ? (
          <button type="button" class="copy inline danger" onClick={onRemove}>
            <Icon name="trash" />
            {t("links.removeDomain")}
          </button>
        ) : null}
      </div>
      {showing && target ? <DomainSetup domain={domain} target={target} onCheck={check} /> : null}
    </li>
  );
}

/** Custom domains for short links, such as t.example.com, with the steps to set one up. */
function LinkDomains({ site }: { site: Site }) {
  // A connected site's links are answered by its own install, so its domains point there.
  const home = site.remote ? new URL(site.remote) : null;
  const hostname = home ? home.hostname : location.hostname;
  const host = home ? home.host : location.host;
  const [domains, setDomains] = useState<string[] | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const load = () => api.linkDomains(site.id).then((r) => setDomains(r.domains)).catch((e: Error) => setError(e.message));
  useEffect(() => {
    void load();
  }, [site.id]);
  const add = (e: Event) => {
    e.preventDefault();
    setError("");
    api
      .addLinkDomain(site.id, draft)
      .then(() => {
        setDraft("");
        return load();
      })
      .catch((err: Error) => setError(err.message));
  };
  return (
    <div class="settings-group">
      <div class="field-row">
        <span class="field-label">{t("links.domains")}</span>
        <span class="settings-text">{t("links.domainsHelp")}</span>
      </div>
      <div class="prompt-row">
        <span class="callout-icon" aria-hidden="true">
          <Icon name="sparkle" />
        </span>
        <span class="callout-text settings-text">
          <strong>{t("prompt.title")}</strong>
          {t("prompt.domainHint")}
        </span>
        <Copy
          class="prompt-button"
          label={t("prompt.copy")}
          text={domainPrompt({ domain: draft.trim() || domains?.[0] || "t.example.com", host: hostname, origin: home ? home.origin : location.origin, base: home ? home.pathname.replace(/\/$/, "") : base, linkPath: "/go" })}
        />
      </div>
      <ol class="steps">
        <li>{rich("links.step1", { host: <code>{hostname}</code> })}</li>
        <li>{t("links.step2")}</li>
        <li>{t("links.step3")}</li>
      </ol>
      <ul class="domain-list">
        <li>
          <span class="domain-name">{t("links.ownDomain", { prefix: `${host}/go` })}</span>
        </li>
        {(domains ?? []).map((d) => (
          <DomainRow
            site={site.id}
            domain={d}
            fallbackHost={hostname}
            onRemove={() =>
              api
                .removeLinkDomain(site.id, d)
                .then(load)
                .catch((err: Error) => setError(err.message))
            }
          />
        ))}
      </ul>
      <p class="field-hint domain-note">{t("links.removeNote", { fallback: `${host}/go` })}</p>
      <form class="domain-add" onSubmit={add}>
        <input class="value" type="text" placeholder={t("links.domainPlaceholder")} value={draft} onInput={(e) => setDraft((e.target as HTMLInputElement).value)} />
        <button type="submit" class="solid" disabled={!draft.trim()}>
          <Icon name="globe" />
          {t("links.addDomain")}
        </button>
      </form>
      {error ? <span class="settings-error">{error}</span> : null}
    </div>
  );
}

export function SettingsModal({ site, sites, view, start, onClose, onSaved, onLanguage, onDeleted, onDemoted, me, onSite }: {
  site: Site;
  view: View;
  start?: Section;
  sites: Site[];
  onSite: (id: string, section: Section) => void;
  onClose: () => void;
  onSaved: (site: Site) => void;
  onLanguage: (code: string) => void;
  onDeleted: (id: string) => void;
  /** You changed your own role in People, to this one. */
  onDemoted: (role: Person["role"]) => void;
  /** Who is signed in, on the standalone server; the owner and admins also manage People there. */
  me?: Person | null;
}) {
  // Without accounts (an app's own install) whoever signs in has full access. A member changes everything but
  // people, the mail service, the assistant's settings, and deleting a site.
  const admin = accounts ? me?.role === "owner" || me?.role === "admin" : true;
  // A connected site is managed on its own install; here it has a name, a timezone, and a way to disconnect.
  // A connected site is counted on its own install. With a manage token its site settings change here and are saved there;
  // install-wide things (people, tokens, imports, sharing) stay with that install.
  // People are this server's, whichever site is open, so they show for a connected site too.
  const own: Array<[Section, Key]> = site.remote
    ? site.manage
      ? SECTIONS.filter(([id]) => ["general", "vitals", "goals", "funnels", "mail", "email", "sharing", "links", "data", "assistant"].includes(id))
      : [["general", "settings.general"], ["assistant", "settings.assistant"]]
    : SECTIONS;
  const sections: Array<[Section, Key]> = me && admin ? [...own, ["people", "settings.people"]] : own;
  // A section this site does not have (a link from elsewhere, say) opens General instead.
  const [section, setSection] = useState<Section>(start && sections.some(([id]) => id === start) ? start : "general");
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocus(panel);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    document.body.classList.add("locked");
    panel.current?.querySelector<HTMLElement>(".settings-nav button")?.focus();
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.classList.remove("locked");
    };
  }, []);

  return (
    <div class="scrim center" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div class="settings" role="dialog" aria-modal="true" aria-labelledby="settings-title" ref={panel}>
        <header class="settings-toolbar">
          <h2 id="settings-title">{t("settings.title")}</h2>
          {sites.length > 1 ? <select class="value settings-site-picker" aria-label={t("app.site")} value={site.id} onChange={(e) => onSite(e.currentTarget.value, section)}>
            {sites.map((s) => <option value={s.id}>{s.name}</option>)}
          </select> : null}
          <button type="button" class="remove" aria-label={t("common.close")} onClick={onClose}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg></button>
        </header>
        <nav class="settings-nav" aria-label={t("settings.title")}>
          {sections.map(([id, label]) => (
            <button type="button" class={section === id ? "settings-tab on" : "settings-tab"} aria-current={section === id ? "page" : undefined} onClick={() => setSection(id)}>
              {t(label)}
            </button>
          ))}
          {/* The docs on runlight.sh, in the dashboard's language, in a tab of their own. */}
          <a class="settings-tab settings-docs" href={docsUrl()} target="_blank" rel="noopener">
            {t("settings.docs")}
            <Icon name="external" />
          </a>
          <SettingsSignOut />
        </nav>
        <div class="settings-body">
          <header class="settings-head">
            <h3>{t(sections.find(([id]) => id === section)![1])}</h3>
            <SectionMenu sections={sections} section={section} site={site.name} onPick={setSection} />
          </header>
          <div class="settings-content">
            {section === "general" ? (
              <General site={site} admin={admin} requirePassword={Boolean(me)} onSaved={onSaved} onLanguage={onLanguage} onDeleted={onDeleted} />
            ) : section === "install" ? (
              <Install site={site} sites={sites} canAddDomain />
            ) : section === "vitals" ? (
              <VitalsSetting site={site} onSaved={onSaved} />
            ) : section === "goals" ? (
              <Goals site={site} view={view} />
            ) : section === "funnels" ? (
              <Funnels site={site} view={view} />
            ) : section === "email" ? (
              <EmailReports site={site} onSetUp={() => setSection("mail")} />
            ) : section === "mail" ? (
              <EmailService site={site} admin={admin} />
            ) : section === "sharing" ? (
              <Sharing site={site} />
            ) : section === "people" && me ? (
              <People me={me} site={site} multiSite={install.managed || sites.length > 1} onDemoted={onDemoted} />
            ) : section === "api" ? (
              <Tokens site={site} sites={sites} admin={admin} />
            ) : section === "links" ? (
              <LinkDomains site={site} />
            ) : section === "data" ? (
              <Data site={site} onSaved={onSaved} />
            ) : section === "assistant" ? (
              <AssistantSettings owner={admin} />
            ) : (
              <Import site={site} />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
