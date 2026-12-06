# frozen_string_literal: true

module Runlight
  module Accounts
    # The account pages: sign in, the code step, invites, and first-run setup. Everything else is the dashboard.
    # Each takes the base path the routes answer under: "" on the standalone server, and "/runlight" in an app.
    module Pages
      MARK = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" class="mark" aria-hidden="true"><defs>' \
             '<clipPath id="rlm-b"><rect x="100" y="100" width="824" height="824" rx="185"/></clipPath>' \
             '<linearGradient id="rlm-t" x1="0" y1="100" x2="0" y2="924" gradientUnits="userSpaceOnUse">' \
             '<stop offset="0" stop-color="#2e2e33"/><stop offset="1" stop-color="#111113"/></linearGradient>' \
             '<radialGradient id="rlm-s" cx="709.6" cy="322.4" r="439.4" gradientUnits="userSpaceOnUse">' \
             '<stop offset="0" stop-color="#22c55e" stop-opacity=".38"/>' \
             '<stop offset="1" stop-color="#22c55e" stop-opacity="0"/></radialGradient>' \
             '<linearGradient id="rlm-rim" x1="0" y1="100" x2="0" y2="924" gradientUnits="userSpaceOnUse">' \
             '<stop offset="0" stop-color="#fff" stop-opacity=".28"/>' \
             '<stop offset=".5" stop-color="#fff" stop-opacity=".02"/></linearGradient>' \
             '<linearGradient id="rlm-r" x1="0" y1="5.6" x2="0" y2="26" gradientUnits="userSpaceOnUse">' \
             '<stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#d4d4d8"/></linearGradient>' \
             '<radialGradient id="rlm-l" cx="23.6" cy="8.4" r="2.6" fx="22.69" fy="7.36" gradientUnits="userSpaceOnUse">' \
             '<stop offset="0" stop-color="#86efac"/><stop offset=".55" stop-color="#22c55e"/>' \
             '<stop offset="1" stop-color="#16a34a"/></radialGradient>' \
             '<filter id="rlm-d" x="-20%" y="-20%" width="140%" height="140%">' \
             '<feDropShadow dx="0" dy=".23" stdDeviation=".27" flood-color="#000" flood-opacity=".45"/></filter>' \
             '<filter id="rlm-g" x="-200%" y="-200%" width="500%" height="500%"><feGaussianBlur stdDeviation="1.15"/>' \
             '</filter><mask id="rlm-n" maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">' \
             '<rect width="1024" height="1024" fill="#fff"/>' \
             '<circle cx="23.6" cy="8.4" r="3.432" fill="#000" transform="translate(96 104) scale(26)"/></mask></defs>' \
             '<g clip-path="url(#rlm-b)"><rect x="100" y="100" width="824" height="824" fill="url(#rlm-t)"/>' \
             '<rect x="100" y="100" width="824" height="824" fill="url(#rlm-s)"/>' \
             '<rect x="101.5" y="101.5" width="821" height="821" rx="184" fill="none" stroke="url(#rlm-rim)" stroke-width="3"/>' \
             '</g><g mask="url(#rlm-n)"><g transform="translate(96 104) scale(26)" filter="url(#rlm-d)">' \
             '<path d="M11 23V9h6.2a4.3 4.3 0 0 1 0 8.6H11M17 17.6l5 5.4" fill="none" stroke="url(#rlm-r)" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>' \
             '</g></g><g transform="translate(96 104) scale(26)">' \
             '<circle cx="23.6" cy="8.4" r="2.6" fill="#4ade80" fill-opacity=".9" filter="url(#rlm-g)"/>' \
             '<circle cx="23.6" cy="8.4" r="2.6" fill="url(#rlm-l)"/></g></svg>'

      # Light until someone picks otherwise, as in the dashboard, which shares the choice through localStorage.
      DARK = "color-scheme: dark; --page: #09090b; --card: #141417; --ink: #fafafa; --muted: #a1a1aa; --line: #27272a; --field: #0c0c0e; --bad: #f87171;"
      private_constant :MARK, :DARK

      AUTH_CSS = <<~CSS.chomp
        :root { color-scheme: light; --page: #f4f4f5; --card: #fff; --ink: #111827; --muted: #6b7280; --line: #e5e7eb; --field: #fff; --bad: #b91c1c; }
        :root[data-theme="dark"] { #{DARK} }
        @media (prefers-color-scheme: dark) { :root[data-theme="system"] { #{DARK} } }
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
        @media (pointer: coarse) { input { font-size: 16px; } }
      CSS

      # Applies the saved theme before the page paints, then runs the switch and Cmd+Shift+D (Ctrl+Shift+D).
      AUTH_JS_SOURCE = <<~'JS'.chomp
        (() => {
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
            button.title = c === "system" ? "Theme: device setting" : "Theme: " + c;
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
                eye.setAttribute("aria-label", shown ? "Hide password" : "Show password");
                eye.title = shown ? "Hide password" : "Show password";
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
                meter.querySelector(".strength-label").textContent = ["Too short", "Weak", "Fair", "Good", "Strong"][score];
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
        })();
      JS

      THEME_ICONS = '<svg data-choice="light" viewBox="0 0 16 16" aria-hidden="true">' \
                    '<circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1"/></svg>' \
                    '<svg data-choice="dark" viewBox="0 0 16 16" aria-hidden="true"><path d="M13.5 9.5A5.5 5.5 0 0 1 6.5 2.5a5.5 5.5 0 1 0 7 7z"/></svg>' \
                    '<svg data-choice="system" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="8.5" rx="1.5"/><path d="M5.5 14h5M8 11.5V14"/></svg>'
      private_constant :THEME_ICONS, :AUTH_JS_SOURCE

      ESCAPES = { "&" => "&amp;", "<" => "&lt;", ">" => "&gt;", '"' => "&quot;", "'" => "&#39;" }.freeze
      private_constant :ESCAPES

      module_function

      def esc(value)
        value.to_s.gsub(/[&<>"']/, ESCAPES)
      end

      # The Runlight mark for the tab, as the TypeScript's RUNLIGHT_ICON, from the shared assets.
      def icon
        Version.build["icon"].to_s
      end

      # The script, with its words in a language the dashboard speaks. English is served as auth.js, the others as
      # auth.js?lang=fr and so on.
      def auth_js(lang = "en")
        translator = Messages.translator(lang)
        t = translator["t"]
        q = ->(key) { Json.encode(t.call(key)) }
        theme = translator["lang"] == "en" ? '"Theme: " + c' : "c === \"dark\" ? #{q.call("auth.themeDark")} : #{q.call("auth.themeLight")}"
        strength = (0..4).map { |n| q.call("account.strength#{n}") }.join(", ")
        AUTH_JS_SOURCE
          .sub('button.title = c === "system" ? "Theme: device setting" : "Theme: " + c;',
               "button.title = c === \"system\" ? #{q.call("auth.themeSystem")} : #{theme};")
          .sub('eye.setAttribute("aria-label", shown ? "Hide password" : "Show password");',
               "eye.setAttribute(\"aria-label\", shown ? #{q.call("auth.hidePassword")} : #{q.call("auth.showPassword")});")
          .sub('eye.title = shown ? "Hide password" : "Show password";',
               "eye.title = shown ? #{q.call("auth.hidePassword")} : #{q.call("auth.showPassword")};")
          .sub('["Too short", "Weak", "Fair", "Good", "Strong"][score]', "[#{strength}][score]")
      end

      def page(base, lang, title, body)
        b = esc(base)
        translator = Messages.translator(lang)
        code = translator["lang"]
        <<~HTML
          <!doctype html>
          <html lang="#{code}">
          <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <meta name="robots" content="noindex">
          <title>#{esc(title)} | Runlight</title>
          <link rel="icon" href="#{icon}">
          <link rel="stylesheet" href="#{b}/auth.css">
          <script src="#{b}/auth.js#{code == "en" ? "" : "?lang=#{code}"}"></script>
          </head>
          <body>
          <main>
          <p class="brand">#{MARK}Runlight</p>
          #{body}
          </main>
          <button type="button" class="theme" aria-label="#{esc(translator["t"].call("auth.switchTheme"))}">#{THEME_ICONS}</button>
          </body>
          </html>
        HTML
      end

      def error(error)
        error.nil? || error == "" ? "" : "<p class=\"error\" role=\"alert\">#{esc(error)}</p>"
      end

      # opts: "error", "email", "next" (all optional), and "forgot".
      def login_page(base, opts, lang = "en")
        b = esc(base)
        translator = Messages.translator(lang)
        t = translator["t"]
        h = translator["html"]
        link = "<a href=\"#{esc(opts["forgot"])}\" target=\"_blank\" rel=\"noopener\">#{h.call("auth.forgotLink")}</a>"
        page(base, lang, t.call("auth.signIn"), <<~HTML.chomp)
          <h1>#{h.call("auth.signIn")}</h1>
          <p>#{h.call("auth.signInIntro")}</p>
          #{error(opts["error"])}
          <form method="post" action="#{b}/login">
          <input type="hidden" name="next" value="#{esc(opts["next"] || "#{base}/")}">
          <label>#{h.call("auth.email")}<input type="email" name="email" autocomplete="username" required autofocus value="#{esc(opts["email"] || "")}"></label>
          <label>#{h.call("auth.password")}<input type="password" name="password" autocomplete="current-password" required></label>
          <button type="submit">#{h.call("auth.signIn")}</button>
          </form>
          <p class="hint">#{h.call("auth.forgot", { "link" => link })}</p>
        HTML
      end

      # The second step of signing in, for an account with two-factor on. opts: "pending", "next", and "error".
      def code_page(base, opts, lang = "en")
        b = esc(base)
        translator = Messages.translator(lang)
        h = translator["html"]
        page(base, lang, translator["t"].call("auth.codeTitle"), <<~HTML.chomp)
          <h1>#{h.call("auth.codeTitle")}</h1>
          <p>#{h.call("auth.codeIntro")}</p>
          #{error(opts["error"])}
          <form method="post" action="#{b}/login/code">
          <input type="hidden" name="pending" value="#{esc(opts["pending"])}">
          <input type="hidden" name="next" value="#{esc(opts["next"])}">
          <label>#{h.call("auth.code")}<input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="12" required autofocus></label>
          <button type="submit">#{h.call("auth.signIn")}</button>
          </form>
          <p class="hint">#{h.call("auth.codeHint")}</p>
        HTML
      end

      # What someone invited with a role can do, after "as".
      def role_text(role, site = nil, lang = "en")
        t = Messages.translator(lang)["t"]
        return t.call(role == "viewer" ? "auth.roleViewerSite" : "auth.roleMemberSite", { "site" => site }) unless site.nil?
        return t.call("auth.roleViewer") if role == "viewer"
        return t.call("auth.roleMember") if role == "member"

        t.call("auth.roleAdmin")
      end

      # Where an invited person chooses a password and joins. opts: "code", "email", "role", "host", and "error".
      def invite_page(base, opts, lang = "en")
        b = esc(base)
        translator = Messages.translator(lang)
        h = translator["html"]
        page(base, lang, translator["t"].call("auth.joinTitle"), <<~HTML.chomp)
          <h1>#{h.call("auth.joinTitle")}</h1>
          <p>#{h.call("auth.joinIntro", { "host" => esc(opts["host"]), "role" => esc(role_text(opts["role"], opts["site"], lang)) })}</p>
          #{error(opts["error"])}
          <form method="post" action="#{b}/invite">
          <input type="hidden" name="code" value="#{esc(opts["code"])}">
          <label>#{h.call("auth.email")}<input type="email" value="#{esc(opts["email"])}" disabled></label>
          <label>#{h.call("auth.password")}<input type="password" name="password" autocomplete="new-password" minlength="10" required autofocus></label>
          <label>#{h.call("auth.passwordAgain")}<input type="password" name="again" autocomplete="new-password" minlength="10" required></label>
          <button type="submit">#{h.call("auth.join")}</button>
          </form>
          <p class="hint">#{h.call("auth.passwordHint")}</p>
        HTML
      end

      def invite_gone_page(base, lang = "en")
        translator = Messages.translator(lang)
        h = translator["html"]
        page(base, lang, translator["t"].call("auth.inviteGoneTitle"), <<~HTML.chomp)
          <h1>#{h.call("auth.inviteGoneTitle")}</h1>
          <p>#{h.call("auth.inviteGone")}</p>
        HTML
      end

      # opts: "code", and optionally "error", "email", and "askCode".
      def setup_page(base, opts, lang = "en")
        b = esc(base)
        translator = Messages.translator(lang)
        h = translator["html"]
        code = esc(opts["code"])
        field = if Js.truthy?(opts["askCode"])
                  "<label>#{h.call("auth.setupToken")}<input type=\"password\" name=\"code\" autocomplete=\"off\" required value=\"#{code}\"></label>"
                else
                  "<input type=\"hidden\" name=\"code\" value=\"#{code}\">"
                end
        page(base, lang, translator["t"].call("auth.setupTitle"), <<~HTML.chomp)
          <h1>#{h.call("auth.setupTitle")}</h1>
          <p>#{h.call("auth.setupIntro")}</p>
          #{error(opts["error"])}
          <form method="post" action="#{b}/setup">
          #{field}
          <label>#{h.call("auth.email")}<input type="email" name="email" autocomplete="username" required autofocus value="#{esc(opts["email"] || "")}"></label>
          <label>#{h.call("auth.password")}<input type="password" name="password" autocomplete="new-password" minlength="10" required></label>
          <label>#{h.call("auth.passwordAgain")}<input type="password" name="again" autocomplete="new-password" minlength="10" required></label>
          <button type="submit">#{h.call("auth.createAccount")}</button>
          </form>
          <p class="hint">#{h.call("auth.passwordHint")}</p>
        HTML
      end

      # For a server with no account yet, which prints a setup link with a one-time code in its log. `file` says the
      # standalone server keeps it in setup.txt in its data folder instead.
      def setup_locked_page(base, file = false, lang = "en")
        translator = Messages.translator(lang)
        h = translator["html"]
        text = file ? h.call("auth.setupLockedFile", { "command" => "<code>runlight setup</code>" }) : h.call("auth.setupLocked")
        page(base, lang, translator["t"].call("auth.finishTitle"), <<~HTML.chomp)
          <h1>#{h.call("auth.finishTitle")}</h1>
          <p>#{text}</p>
        HTML
      end

      # For an app with accounts on but nothing to prove the first account with.
      def setup_needs_token_page(base, lang = "en")
        translator = Messages.translator(lang)
        h = translator["html"]
        page(base, lang, translator["t"].call("auth.finishTitle"), <<~HTML.chomp)
          <h1>#{h.call("auth.finishTitle")}</h1>
          <p>#{h.call("auth.setupNeedsToken")}</p>
        HTML
      end

      private_class_method :esc, :icon, :page, :error
      AUTH_JS = auth_js("en")
    end
  end
end
