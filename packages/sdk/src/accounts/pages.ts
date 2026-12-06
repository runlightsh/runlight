/**
 * The account pages: sign in, the code step, invites, and first-run setup. Everything else is the dashboard.
 * Each takes the base path the routes answer under: "" on the standalone server, and "/runlight" in an app.
 */
import { RUNLIGHT_ICON } from "../brand.js";
import { translator } from "../messages.js";

const esc = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The Runlight mark, for the sign-in pages and the consent page an app's sign-in shows. */
export const MARK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" class="mark" aria-hidden="true"><defs><clipPath id="rlm-b"><rect x="100" y="100" width="824" height="824" rx="185"/></clipPath><linearGradient id="rlm-t" x1="0" y1="100" x2="0" y2="924" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#2e2e33"/><stop offset="1" stop-color="#111113"/></linearGradient><radialGradient id="rlm-s" cx="709.6" cy="322.4" r="439.4" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#22c55e" stop-opacity=".38"/><stop offset="1" stop-color="#22c55e" stop-opacity="0"/></radialGradient><linearGradient id="rlm-rim" x1="0" y1="100" x2="0" y2="924" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#fff" stop-opacity=".28"/><stop offset=".5" stop-color="#fff" stop-opacity=".02"/></linearGradient><linearGradient id="rlm-r" x1="0" y1="5.6" x2="0" y2="26" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#d4d4d8"/></linearGradient><radialGradient id="rlm-l" cx="23.6" cy="8.4" r="2.6" fx="22.69" fy="7.36" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#86efac"/><stop offset=".55" stop-color="#22c55e"/><stop offset="1" stop-color="#16a34a"/></radialGradient><filter id="rlm-d" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy=".23" stdDeviation=".27" flood-color="#000" flood-opacity=".45"/></filter><filter id="rlm-g" x="-200%" y="-200%" width="500%" height="500%"><feGaussianBlur stdDeviation="1.15"/></filter><mask id="rlm-n" maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024"><rect width="1024" height="1024" fill="#fff"/><circle cx="23.6" cy="8.4" r="3.432" fill="#000" transform="translate(96 104) scale(26)"/></mask></defs><g clip-path="url(#rlm-b)"><rect x="100" y="100" width="824" height="824" fill="url(#rlm-t)"/><rect x="100" y="100" width="824" height="824" fill="url(#rlm-s)"/><rect x="101.5" y="101.5" width="821" height="821" rx="184" fill="none" stroke="url(#rlm-rim)" stroke-width="3"/></g><g mask="url(#rlm-n)"><g transform="translate(96 104) scale(26)" filter="url(#rlm-d)"><path d="M11 23V9h6.2a4.3 4.3 0 0 1 0 8.6H11M17 17.6l5 5.4" fill="none" stroke="url(#rlm-r)" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/></g></g><g transform="translate(96 104) scale(26)"><circle cx="23.6" cy="8.4" r="2.6" fill="#4ade80" fill-opacity=".9" filter="url(#rlm-g)"/><circle cx="23.6" cy="8.4" r="2.6" fill="url(#rlm-l)"/></g></svg>`;

// Light until someone picks otherwise, as in the dashboard, which shares the choice through localStorage.
const DARK = `color-scheme: dark; --page: #09090b; --card: #141417; --ink: #fafafa; --muted: #a1a1aa; --line: #27272a; --field: #0c0c0e; --bad: #f87171;`;

export const AUTH_CSS = `:root { color-scheme: light; --page: #f4f4f5; --card: #fff; --ink: #111827; --muted: #6b7280; --line: #e5e7eb; --field: #fff; --bad: #b91c1c; }
:root[data-theme="dark"] { ${DARK} }
@media (prefers-color-scheme: dark) { :root[data-theme="system"] { ${DARK} } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px 16px; background: var(--page); color: var(--ink); font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; -webkit-text-size-adjust: 100%; }
main { width: min(400px, 100%); padding: 28px; border: 1px solid var(--line); border-radius: 14px; background: var(--card); }
.brand { display: flex; align-items: center; gap: 9px; margin: 0 0 22px; color: var(--ink); font-weight: 700; font-size: 16px; }
.mark { width: 27px; height: 27px; }
h1 { margin: 0 0 6px; font-size: 21px; }
p { margin: 0 0 18px; color: var(--muted); }
label { display: block; margin: 0 0 14px; font-size: 13px; font-weight: 600; }
input { display: block; width: 100%; height: 40px; margin-top: 6px; padding: 0 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--field); color: var(--ink); font: inherit; }
input:focus { outline: 2px solid #2a78d6; outline-offset: -1px; }
main button { width: 100%; height: 40px; margin-top: 6px; border: 0; border-radius: 8px; background: var(--ink); color: var(--card); font: inherit; font-weight: 600; cursor: pointer; }
.error { margin: 0 0 14px; color: var(--bad); font-size: 14px; }
.hint { margin: 16px 0 0; font-size: 13px; }
.hint a { color: var(--ink); }
.theme { position: fixed; right: 16px; bottom: 16px; display: grid; place-items: center; width: 34px; height: 34px; padding: 0; border: 1px solid var(--line); border-radius: 8px; background: var(--card); color: var(--muted); cursor: pointer; }
.theme:hover { color: var(--ink); }
.theme svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
.theme svg:not(.on) { display: none; }
.strength { display: flex; align-items: center; gap: 10px; margin-top: 8px; font-size: 12px; color: var(--muted); }
.strength[hidden] { display: none; }
.strength-bar { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; width: 120px; }
.strength-bar span { height: 4px; border-radius: 2px; background: var(--line); }
.strength[data-score="0"] .strength-label, .strength[data-score="1"] .strength-label { color: var(--bad); }
.strength[data-score="1"] .on { background: var(--bad); }
.strength[data-score="2"] .on { background: #b7791f; }
.strength[data-score="3"] .on, .strength[data-score="4"] .on { background: #22a065; }
.secret { position: relative; display: block; margin-top: 6px; }
.secret input { margin-top: 0; padding-right: 44px; }
.eye { position: absolute; top: 50%; right: 5px; display: grid; place-items: center; width: 32px; height: 30px; margin: 0; padding: 0; border: 0; border-radius: 6px; background: none; color: var(--muted); transform: translateY(-50%); cursor: pointer; }
main .eye { width: 32px; height: 30px; margin: 0; background: none; color: var(--muted); }
.eye:hover, .eye[aria-pressed="true"] { color: var(--ink); }
.eye svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
@media (pointer: coarse) { input { font-size: 16px; } }`;

/**
 * Applies the saved theme before the page paints, then runs the switch and Cmd+Shift+D (Ctrl+Shift+D), with its
 * words in a language the dashboard speaks. English is served as auth.js, the others as auth.js?lang=fr and so on.
 */
export function authJs(lang = "en"): string {
  const { t, lang: code } = translator(lang);
  const q = (key: string) => JSON.stringify(t(key));
  const theme = code === "en" ? `"Theme: " + c` : `c === "dark" ? ${q("auth.themeDark")} : ${q("auth.themeLight")}`;
  return `(() => {
  const COMMON = ["password", "passw0rd", "123456", "qwerty", "azerty", "letmein", "welcome", "admin", "runlight", "iloveyou", "abc123", "monkey", "dragon", "football", "baseball", "sunshine", "princess", "shadow", "master"];
  function strength(password, avoid = []) {
    if (password.length < 10) return 0;
    let pool = 0;
    if (/[a-z]/.test(password)) pool += 26;
    if (/[A-Z]/.test(password)) pool += 26;
    if (/[0-9]/.test(password)) pool += 10;
    if (/[^A-Za-z0-9]/.test(password)) pool += 33;
    // Each character only counts once it adds something new: a pattern repeating ("abab", "Aa1!Aa1!",
    // "aaaa") adds nothing, and a doubled letter or a run like "abc" adds little.
    let effective = 0;
    for (let i = 0; i < password.length; i++) {
      const c = password.charCodeAt(i);
      const prev = password.charCodeAt(i - 1);
      let pattern = false;
      for (let k = 1; k <= 4 && !pattern; k++) pattern = i - 1 - k >= 0 && password[i] === password[i - k] && password[i - 1] === password[i - 1 - k];
      const repeat = i > 0 && c === prev;
      const run = i > 1 && c - prev === prev - password.charCodeAt(i - 2) && Math.abs(c - prev) === 1;
      effective += pattern ? 0 : repeat || run ? 0.25 : 1;
    }
    let bits = effective * Math.log2(Math.max(pool, 10));
    const lower = password.toLowerCase();
    for (const word of [...COMMON, ...avoid.map((a) => a.toLowerCase()).filter((a) => a.length >= 3)]) {
      // Every time it appears, so "jonjonjon" costs three times.
      bits -= (lower.split(word).length - 1) * word.length * 3;
    }
    if (bits < 40) return 1;
    if (bits < 60) return 2;
    if (bits < 80) return 3;
    return 4;
  }
  const KEY = "runlight_theme";
  const root = document.documentElement;
  const read = () => { try { const v = localStorage.getItem(KEY); return v === "dark" || v === "system" ? v : "light"; } catch { return "light"; } };
  const dark = () => { const c = read(); return c === "system" ? matchMedia("(prefers-color-scheme: dark)").matches : c === "dark"; };
  const show = () => {
    const c = read();
    root.dataset.theme = c;
    const button = document.querySelector(".theme");
    if (!button) return;
    for (const icon of button.querySelectorAll("svg")) icon.classList.toggle("on", icon.dataset.choice === c);
    button.title = c === "system" ? ${q("auth.themeSystem")} : ${theme};
  };
  const set = (c) => { try { localStorage.setItem(KEY, c); } catch {} show(); };
  show();
  const EYE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8zM8 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z"/></svg>';
  const SHUT = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 8s2.4-4.5 6.5-4.5c1 0 1.9.3 2.7.7M14.5 8s-2.4 4.5-6.5 4.5c-1 0-1.9-.3-2.7-.7M6.6 6.6a2 2 0 0 0 2.8 2.8M2.5 2.5l11 11"/></svg>';
  document.addEventListener("DOMContentLoaded", () => {
    // An eye button in each password field, to show what was typed.
    for (const input of document.querySelectorAll('input[type="password"]')) {
      const wrap = document.createElement("span");
      wrap.className = "secret";
      input.replaceWith(wrap);
      wrap.append(input);
      const eye = document.createElement("button");
      eye.type = "button";
      eye.className = "eye";
      const set = (shown) => {
        input.type = shown ? "text" : "password";
        eye.setAttribute("aria-pressed", String(shown));
        eye.setAttribute("aria-label", shown ? ${q("auth.hidePassword")} : ${q("auth.showPassword")});
        eye.title = shown ? ${q("auth.hidePassword")} : ${q("auth.showPassword")};
        eye.innerHTML = shown ? SHUT : EYE;
      };
      set(false);
      eye.addEventListener("click", () => set(input.type === "password"));
      wrap.append(eye);
    }
    const password = document.querySelector('input[name="password"][autocomplete="new-password"]');
    if (password) {
      const meter = document.createElement("span");
      meter.className = "strength";
      meter.id = "password-strength";
      meter.setAttribute("aria-live", "polite");
      meter.innerHTML = '<span class="strength-bar" aria-hidden="true"><span></span><span></span><span></span><span></span></span><span class="strength-label"></span>';
      password.closest(".secret").after(meter);
      password.setAttribute("aria-describedby", meter.id);
      const email = document.querySelector('input[name="email"]');
      const update = () => {
        const address = email?.value || "";
        const score = strength(password.value, [address, address.split("@")[0]]);
        meter.hidden = !password.value;
        meter.dataset.score = String(score);
        meter.querySelector(".strength-label").textContent = [${[0, 1, 2, 3, 4].map((n) => q(`account.strength${n}`)).join(", ")}][score];
        meter.querySelectorAll(".strength-bar span").forEach((bar, i) => bar.classList.toggle("on", score > i));
      };
      password.addEventListener("input", update);
      password.addEventListener("change", update);
      email?.addEventListener("input", update);
      window.addEventListener("pageshow", update);
      update();
    }
    show();
    document.querySelector(".theme")?.addEventListener("click", () => set({ light: "dark", dark: "system", system: "light" }[read()]));
  });
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "d") { e.preventDefault(); set(dark() ? "light" : "dark"); }
  });
})();`;
}

export const AUTH_JS = authJs();

const THEME_ICONS = `<svg data-choice="light" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1"/></svg><svg data-choice="dark" viewBox="0 0 16 16" aria-hidden="true"><path d="M13.5 9.5A5.5 5.5 0 0 1 6.5 2.5a5.5 5.5 0 1 0 7 7z"/></svg><svg data-choice="system" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="8.5" rx="1.5"/><path d="M5.5 14h5M8 11.5V14"/></svg>`;

function page(base: string, lang: string, title: string, body: string): string {
  const { t, lang: code } = translator(lang);
  return `<!doctype html>
<html lang="${code}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)} | Runlight</title>
<link rel="icon" href="${RUNLIGHT_ICON}">
<link rel="stylesheet" href="${esc(base)}/auth.css">
<script src="${esc(base)}/auth.js${code === "en" ? "" : `?lang=${code}`}"></script>
</head>
<body>
<main>
<p class="brand">${MARK}Runlight</p>
${body}
</main>
<button type="button" class="theme" aria-label="${esc(t("auth.switchTheme"))}">${THEME_ICONS}</button>
</body>
</html>
`;
}

export function loginPage(base: string, opts: { error?: string; email?: string; next?: string; forgot: string }, lang = "en"): string {
  const { t, html } = translator(lang);
  return page(
    base,
    lang,
    t("auth.signIn"),
    `<h1>${html("auth.signIn")}</h1>
<p>${html("auth.signInIntro")}</p>
${opts.error ? `<p class="error" role="alert">${esc(opts.error)}</p>` : ""}
<form method="post" action="${esc(base)}/login">
<input type="hidden" name="next" value="${esc(opts.next ?? `${base}/`)}">
<label>${html("auth.email")}<input type="email" name="email" autocomplete="username" required autofocus value="${esc(opts.email ?? "")}"></label>
<label>${html("auth.password")}<input type="password" name="password" autocomplete="current-password" required></label>
<button type="submit">${html("auth.signIn")}</button>
</form>
<p class="hint">${html("auth.forgot", { link: `<a href="${esc(opts.forgot)}" target="_blank" rel="noopener">${html("auth.forgotLink")}</a>` })}</p>`,
  );
}

/** The second step of signing in, for an account with two-factor on. */
export function codePage(base: string, opts: { pending: string; next: string; error?: string }, lang = "en"): string {
  const { t, html } = translator(lang);
  return page(
    base,
    lang,
    t("auth.codeTitle"),
    `<h1>${html("auth.codeTitle")}</h1>
<p>${html("auth.codeIntro")}</p>
${opts.error ? `<p class="error" role="alert">${esc(opts.error)}</p>` : ""}
<form method="post" action="${esc(base)}/login/code">
<input type="hidden" name="pending" value="${esc(opts.pending)}">
<input type="hidden" name="next" value="${esc(opts.next)}">
<label>${html("auth.code")}<input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="12" required autofocus></label>
<button type="submit">${html("auth.signIn")}</button>
</form>
<p class="hint">${html("auth.codeHint")}</p>`,
  );
}

/** What someone invited with a role can do, after "as". */
export function roleText(role: string, site?: string, lang = "en"): string {
  const { t } = translator(lang);
  if (site !== undefined) return role === "viewer" ? t("auth.roleViewerSite", { site }) : t("auth.roleMemberSite", { site });
  if (role === "viewer") return t("auth.roleViewer");
  if (role === "member") return t("auth.roleMember");
  return t("auth.roleAdmin");
}

/** Where an invited person chooses a password and joins. */
export function invitePage(base: string, opts: { code: string; email: string; role: string; host: string; site?: string; error?: string }, lang = "en"): string {
  const { t, html } = translator(lang);
  return page(
    base,
    lang,
    t("auth.joinTitle"),
    `<h1>${html("auth.joinTitle")}</h1>
<p>${html("auth.joinIntro", { host: esc(opts.host), role: esc(roleText(opts.role, opts.site, lang)) })}</p>
${opts.error ? `<p class="error" role="alert">${esc(opts.error)}</p>` : ""}
<form method="post" action="${esc(base)}/invite">
<input type="hidden" name="code" value="${esc(opts.code)}">
<label>${html("auth.email")}<input type="email" value="${esc(opts.email)}" disabled></label>
<label>${html("auth.password")}<input type="password" name="password" autocomplete="new-password" minlength="10" required autofocus></label>
<label>${html("auth.passwordAgain")}<input type="password" name="again" autocomplete="new-password" minlength="10" required></label>
<button type="submit">${html("auth.join")}</button>
</form>
<p class="hint">${html("auth.passwordHint")}</p>`,
  );
}

export function inviteGonePage(base: string, lang = "en"): string {
  const { t, html } = translator(lang);
  return page(
    base,
    lang,
    t("auth.inviteGoneTitle"),
    `<h1>${html("auth.inviteGoneTitle")}</h1>
<p>${html("auth.inviteGone")}</p>`,
  );
}

export function setupPage(base: string, opts: { code: string; error?: string; email?: string; askCode?: boolean }, lang = "en"): string {
  const { t, html } = translator(lang);
  return page(
    base,
    lang,
    t("auth.setupTitle"),
    `<h1>${html("auth.setupTitle")}</h1>
<p>${html("auth.setupIntro")}</p>
${opts.error ? `<p class="error" role="alert">${esc(opts.error)}</p>` : ""}
<form method="post" action="${esc(base)}/setup">
${opts.askCode ? `<label>${html("auth.setupToken")}<input type="password" name="code" autocomplete="off" required value="${esc(opts.code)}"></label>` : `<input type="hidden" name="code" value="${esc(opts.code)}">`}
<label>${html("auth.email")}<input type="email" name="email" autocomplete="username" required autofocus value="${esc(opts.email ?? "")}"></label>
<label>${html("auth.password")}<input type="password" name="password" autocomplete="new-password" minlength="10" required></label>
<label>${html("auth.passwordAgain")}<input type="password" name="again" autocomplete="new-password" minlength="10" required></label>
<button type="submit">${html("auth.createAccount")}</button>
</form>
<p class="hint">${html("auth.passwordHint")}</p>`,
  );
}

/** For a server with no account yet, which prints a setup link with a one-time code in its log. */
export function setupLockedPage(base: string, lang = "en"): string {
  const { t, html } = translator(lang);
  return page(
    base,
    lang,
    t("auth.finishTitle"),
    `<h1>${html("auth.finishTitle")}</h1>
<p>${html("auth.setupLocked")}</p>`,
  );
}

/** For an app with accounts on but nothing to prove the first account with. */
export function setupNeedsTokenPage(base: string, lang = "en"): string {
  const { t, html } = translator(lang);
  return page(
    base,
    lang,
    t("auth.finishTitle"),
    `<h1>${html("auth.finishTitle")}</h1>
<p>${html("auth.setupNeedsToken")}</p>`,
  );
}
