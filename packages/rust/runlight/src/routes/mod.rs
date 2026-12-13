//! The dashboard, its HTTP API, the tracker endpoint, and the pages around
//! them (routes.ts), framework-free: `Routes::handle(Request) -> Response`.

mod api;
pub(crate) mod glue;
mod parts;
mod wired;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use crate::assets::{
    self, BUILD_INFO, DASHBOARD_CSS, DASHBOARD_JS, PICK_RELAY, PICKER, PLACES_JSON, TRACKER, TRACKER_VITALS, WORLD_JSON,
};
use crate::goals::{CodedError, click_rules};
use crate::hash::{hmac, random_id, sha256};
use crate::http::{Headers, Request, Response, Url};
use crate::js::{self, Value};
use crate::re::{js_re, test};
use crate::runlight::{Runlight, env_value};
use crate::store::{TablesBusyError, TokenRow};
use crate::{BoxFuture, obj};

pub use glue::RoutesExtras;

/// What a check of the app's own says a request may do.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    /// Full access.
    Full,
    /// Everything but the install-wide controls.
    Member,
    /// Read every site's stats and change nothing.
    Read,
    /// Refused.
    Denied,
}

/// The token routes() checks.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum TokenOption {
    /// RUNLIGHT_TOKEN, the default.
    #[default]
    FromEnv,
    /// Open everywhere, for example behind the app's own auth middleware (the SDK's `null`).
    Open,
    /// This token; empty means none.
    Given(String),
}

/// Checks a request the app's own way.
pub type Authorize = Arc<dyn Fn(&Request) -> BoxFuture<'static, Access> + Send + Sync>;

/// Gives the token the dashboard and the OAuth consent form send back.
pub type Csrf = Arc<dyn Fn() -> String + Send + Sync>;

/// How routes() is set up. The option names are the SDK's.
#[derive(Clone, Default)]
pub struct RoutesOptions {
    /// Where the routes are mounted. Default "/runlight".
    pub base_path: Option<String>,
    /// Required to read stats.
    pub token: TokenOption,
    /// The app's own check instead of a token.
    pub authorize: Option<Authorize>,
    /// Also accepted as a bearer token on POST /api/check. `None` reads CRON_SECRET.
    pub cron_secret: Option<String>,
    /// Lets another site report AI agent fetches to POST /api/observe. `None` reads RUNLIGHT_OBSERVE_KEY.
    pub observe_key: Option<String>,
    /// A link to sign out, shown in the dashboard's footer.
    pub sign_out: Option<String>,
    /// Where to sign in.
    pub sign_in: Option<String>,
    /// Sign-in accounts for the dashboard.
    pub accounts: bool,
    /// Credits DB-IP in the dashboard's footer.
    pub geo_credit: bool,
    /// The CMS that adds the script to every page, such as "WordPress", when Runlight runs inside one. The
    /// dashboard then says so in place of the steps to add the script, and pages of the same origin, the CMS's
    /// own admin, may show the whole dashboard in a frame. The WordPress, Drupal, and Craft plugins set it.
    pub cms: Option<String>,
    /// A token the dashboard sends back with every change it makes, in an x-runlight-csrf header, and the OAuth
    /// consent form in a csrf field, for an `authorize` that checks where a change comes from, as a CMS checks its
    /// own forms. Asked for each time the dashboard or the form is shown. The WordPress plugin gives a nonce.
    pub csrf: Option<Csrf>,
    /// The address people open the app at, such as https://example.com.
    pub origin: Option<String>,
    /// What the standalone server adds: more names the dashboard is reached at, and its accounts' hooks.
    pub extras: RoutesExtras,
}

pub(crate) const COOKIE: &str = "runlight_token";
/// API tokens start with this, so they are told apart from the main token.
pub(crate) const TOKEN_PREFIX: &str = "rl_";
/// The header a shared dashboard sends its share id in.
pub(crate) const SHARE_HEADER: &str = "x-runlight-share";
/// The header an embedded dashboard sends its session in.
pub(crate) const EMBED_HEADER: &str = "x-runlight-embed";
/// How long an embed ticket works: long enough for the admin page to load its frame, never to be kept.
const EMBED_TICKET_MS: i64 = 5 * 60_000;
/// How long an embedded dashboard reads before the admin page has to be loaded again for a new ticket.
const EMBED_SESSION_MS: i64 = 60 * 60_000;
/// Where the tracker's click rules go; the script ships with this string in their place.
const RULES_PLACEHOLDER: &str = "\"__RUNLIGHT_RULES__\"";
/// Where the picker's one allowed receiver goes.
const PICK_TARGET_PLACEHOLDER: &str = "\"__RUNLIGHT_PICK_TARGET__\"";
/// Where the hostnames of the site its ticket names go, as JSON inside a string.
const PICK_HOSTS_PLACEHOLDER: &str = "\"__RUNLIGHT_PICK_HOSTS__\"";
/// Where the relay page the picker sends its choice to goes, the return address its ticket names.
const PICK_RETURN_PLACEHOLDER: &str = "\"__RUNLIGHT_PICK_RETURN__\"";
/// Where the nonce the dashboard made for this pick goes, which the relay page hands back to it.
const PICK_NONCE_PLACEHOLDER: &str = "\"__RUNLIGHT_PICK_NONCE__\"";
/// How long a picker ticket works.
const PICK_TICKET_MS: i64 = 30 * 60_000;
pub(crate) const DASHBOARD_CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// HTML's special characters escaped.
pub(crate) fn escape_html(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

fn escape_attr(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '&' | '"' | '<' | '>' => out.push_str(&format!("&#{};", c as u32)),
            _ => out.push(c),
        }
    }
    out
}

/// The discovery documents OAuth clients read.
pub(crate) fn is_oauth_document(path: &str) -> bool {
    path.starts_with("/.well-known/oauth-") || path.starts_with("/.well-known/openid-configuration")
}

pub(crate) fn is_development() -> bool {
    env_value("NODE_ENV").as_deref() == Some("development")
}

/// A JSON answer, never cached or sniffed.
pub(crate) fn json(body: &Value, status: u16, extra: &[(&str, &str)]) -> Response {
    let mut headers = Headers::new()
        .with("content-type", "application/json; charset=utf-8")
        .with("cache-control", "no-store")
        .with("x-content-type-options", "nosniff");
    for (k, v) in extra {
        headers.set(k, v);
    }
    Response::new(js::stringify(body), status, headers)
}

/// An error the dashboard can show in its own language: `code` names it and `params` fill its
/// placeholders, while `error` stays the English message.
pub(crate) fn coded(error: &str, code: &str, status: u16, params: Option<&[(&str, &str)]>) -> Response {
    coded_with(error, code, status, params, &[])
}

/// As coded(), with more headers. Public for the tests that replay the TypeScript's answers.
#[doc(hidden)]
pub fn coded_with(
    error: &str,
    code: &str,
    status: u16,
    params: Option<&[(&str, &str)]>,
    extra: &[(&str, &str)],
) -> Response {
    let mut o = js::Object::new();
    o.set("error", error);
    o.set("code", code);
    if let Some(params) = params {
        let mut p = js::Object::new();
        for (k, v) in params {
            p.set(*k, *v);
        }
        o.set("params", p);
    }
    json(&Value::Object(o), status, extra)
}

/// A coded error's own code and params as an answer.
pub(crate) fn coded_error(error: &CodedError, status: u16) -> Response {
    let mut o = js::Object::new();
    o.set("error", error.message.clone());
    o.set("code", error.code.clone());
    o.set("params", error.params_value());
    json(&Value::Object(o), status, &[])
}

/// A refusal from a check elsewhere, with its own code and params.
pub(crate) fn refused(error: &CodedError, status: u16) -> Response {
    coded_error(error, status)
}

/// A refusal whose error carries no code: `fallback` with its English words as `detail`.
pub(crate) fn refused_plain(message: &str, fallback: &str, status: u16) -> Response {
    coded(message, fallback, status, Some(&[("detail", message)]))
}

/// Whether a request's body is JSON by its media type.
pub(crate) fn is_json(request: &Request) -> bool {
    js::trim(request.headers.get("content-type").unwrap_or_default().split(';').next().unwrap_or("")).to_lowercase()
        == "application/json"
}

/// A Host or X-Forwarded-Host value as a bare name: lowercase, with no port, no final dot, and no www.
pub fn host_name(value: &str) -> String {
    let first = js::trim(value.split(',').next().unwrap_or("")).to_lowercase();
    let name = if first.starts_with('[') {
        match first.find(']') {
            Some(i) => first[..=i].to_string(),
            None => String::new(),
        }
    } else {
        crate::re::replace_first(js_re!(r":\d*$"), &first, "")
    };
    let name = name.trim_end_matches('.');
    name.strip_prefix("www.").unwrap_or(name).to_string()
}

/// Whether a domain name is one kept for private networks or tests, or has an IPv4 address inside it.
pub(crate) fn private_name(domain: &str) -> bool {
    if test(js_re!(r"(^|\.)\d{1,3}(\.\d{1,3}){3}(\.|$)"), domain) {
        return true;
    }
    test(
        js_re!(
            r"\.(internal|intranet|private|local|localhost|localdomain|lan|home|corp|home\.arpa|arpa|test|invalid|example)$"
        ),
        domain,
    )
}

/// A plain page in a visitor's language, for unsubscribing, for a share link that is gone, and for the picker's relay
/// page, which alone runs a script: one file from this server, never inline.
pub(crate) fn small_page(lang: &str, body: &str, status: u16, script: &str) -> Response {
    let tag =
        if script.is_empty() { String::new() } else { format!("<script src=\"{}\"></script>", escape_html(script)) };
    Response::new(
        format!(
            "<!doctype html><html lang=\"{lang}\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex\"><title>Runlight</title>
<style>body{{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f4f5;font:16px/1.5 -apple-system,BlinkMacSystemFont,\"Segoe UI\",Helvetica,Arial,sans-serif;color:#111827}}main{{max-width:420px;margin:24px;padding:32px;background:#fff;border:1px solid #e5e7eb;border-radius:14px}}h1{{font-size:20px;margin:0 0 12px}}p{{margin:0 0 20px;color:#4b5563}}button{{height:40px;padding:0 18px;border:0;border-radius:8px;background:#111827;color:#fff;font:inherit;font-weight:600;cursor:pointer}}</style></head><body><main>{body}</main>{tag}</body></html>"
        ),
        status,
        Headers::new()
            .with("content-type", "text/html; charset=utf-8")
            .with("cache-control", "no-store")
            .with(
                "content-security-policy",
                if script.is_empty() {
                    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"
                } else {
                    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
                },
            )
            .with("referrer-policy", "no-referrer"),
    )
}

pub(crate) use crate::messages::accepted_language;

/// A file to save, never shown in the browser or kept in a shared cache.
pub(crate) fn download(name: &str, body: Vec<u8>, kind: &str) -> Response {
    let safe = crate::re::replace_all(js_re!(r"[^A-Za-z0-9._-]"), name, "-");
    Response::new(
        body,
        200,
        Headers::new()
            .with("content-type", kind)
            .with("content-disposition", format!("attachment; filename=\"{safe}\""))
            .with("cache-control", "private, no-store"),
    )
}

/// Compares two strings in time that does not depend on where they differ, as UTF-16 units.
pub(crate) fn constant_time_equal(a: &str, b: &str) -> bool {
    let (a, b): (Vec<u16>, Vec<u16>) = (a.encode_utf16().collect(), b.encode_utf16().collect());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(&b).fold(0u16, |d, (x, y)| d | (x ^ y)) == 0
}

pub(crate) fn cookie_value(token: &str) -> String {
    sha256(&format!("runlight-cookie:{token}"))
}

pub(crate) fn read_cookie(request: &Request, name: &str) -> String {
    for part in request.headers.get("cookie").unwrap_or_default().split(';') {
        let mut pieces = js::trim(part).split('=');
        if pieces.next() == Some(name) {
            return pieces.collect::<Vec<_>>().join("=");
        }
    }
    String::new()
}

pub(crate) fn bearer(request: &Request) -> String {
    let header = request.headers.get("authorization").unwrap_or_default();
    if header.to_lowercase().starts_with("bearer ") {
        js::trim(&js::slice16(&header, 7, i64::MAX)).to_string()
    } else {
        String::new()
    }
}

fn normalise_base(path: &str) -> String {
    let trimmed = format!("/{}", path.trim_matches('/'));
    if trimmed == "/" { String::new() } else { trimmed }
}

fn locale_urls(base: &str) -> String {
    let mut o = js::Object::new();
    for (code, _) in assets::locales() {
        o.set(code.clone(), format!("{base}/assets/locale.{code}.{}.json", BUILD_INFO.locales_hash));
    }
    o.to_json()
}

/// The dashboard inside a CMS's admin pages: its session (empty once its ticket was used or ran out) and the admin
/// origin that frames it.
struct Embedded<'a> {
    session: &'a str,
    origin: &'a str,
}

#[allow(clippy::too_many_arguments)]
fn dashboard_page(
    base: &str,
    share: &str,
    sign_out: &str,
    geo_credit: bool,
    accounts: bool,
    sign_in: &str,
    embed: Option<Embedded<'_>>,
    cms: &str,
    csrf: &str,
) -> String {
    let b = escape_attr(base);
    let hash = &BUILD_INFO.dashboard_hash;
    let mut attrs = String::new();
    if !share.is_empty() {
        attrs.push_str(&format!(" data-share=\"{}\"", escape_attr(share)));
    }
    if !sign_out.is_empty() {
        attrs.push_str(&format!(" data-sign-out=\"{}\"", escape_attr(sign_out)));
    }
    if !sign_in.is_empty() {
        attrs.push_str(&format!(" data-sign-in=\"{}\"", escape_attr(sign_in)));
    }
    if geo_credit {
        attrs.push_str(" data-geo-credit=\"\"");
    }
    if accounts {
        attrs.push_str(" data-accounts=\"\"");
    }
    if !cms.is_empty() {
        attrs.push_str(&format!(" data-cms=\"{}\"", escape_attr(cms)));
    }
    if !csrf.is_empty() {
        attrs.push_str(&format!(" data-csrf=\"{}\"", escape_attr(csrf)));
    }
    if let Some(embed) = embed {
        attrs.push_str(&format!(
            " data-embed=\"{}\" data-embed-origin=\"{}\"",
            escape_attr(embed.session),
            escape_attr(embed.origin)
        ));
    }
    format!(
        "<!doctype html>
<html lang=\"en\">
<head>
<meta charset=\"utf-8\">
<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">
<meta name=\"robots\" content=\"noindex\">
<title>Runlight</title>
<link rel=\"icon\" href=\"{}\">
<link rel=\"stylesheet\" href=\"{b}/assets/app.{hash}.css\">
</head>
<body>
<div id=\"app\" data-base=\"{b}\"{attrs} data-world=\"{b}/assets/world.{}.json\" data-places=\"{b}/assets/places.{}.json\" data-locales=\"{}\"></div>
<script type=\"module\" src=\"{b}/assets/app.{hash}.js\"></script>
</body>
</html>
",
        crate::brand::RUNLIGHT_ICON,
        BUILD_INFO.world_hash,
        BUILD_INFO.places_hash,
        escape_attr(&locale_urls(base))
    )
}

/// What a manage token, held by a Runlight hub, may read and change.
pub fn manage_path(method: &str, path: &str) -> bool {
    if path.starts_with("/api/links/import") {
        return false;
    }
    if test(js_re!(r"^/api/(links|link-domains|reports|goals|funnels|shares)(/|$)"), path) {
        return true;
    }
    if path == "/api/pick" {
        return method == "POST";
    }
    if path == "/api/mail" {
        return method == "GET";
    }
    if test(js_re!(r"^/api/sites/[^/]+$"), path) {
        return method == "PATCH";
    }
    false
}

/// What a share, or the dashboard inside a CMS, can read: one site's reports, nothing that changes anything.
pub(crate) fn shared_path(path: &str) -> bool {
    matches!(
        path,
        "/api/sites"
            | "/api/icon"
            | "/api/realtime"
            | "/api/stats"
            | "/api/series"
            | "/api/rhythm"
            | "/api/breakdown"
            | "/api/goals"
            | "/api/event-props"
            | "/api/export"
            | "/api/funnels"
            | "/api/journeys"
            | "/api/vitals"
    ) || test(js_re!(r"^/api/goals/[a-f0-9]{24}$"), path)
}

/// A goal's conversions one at a time, and the way each visit got there. Each is one person's day on the site,
/// so a share link or a dashboard embedded in a CMS never reads them, as neither reads the live feed; everyone
/// who may read the site's reports otherwise can.
pub(crate) fn conversions_path(path: &str) -> bool {
    test(js_re!(r"^/api/goals/[a-f0-9]{24}/conversions(/[A-Za-z0-9_-]{1,100})?$"), path)
}

/// What a signed-in reader kept to one site, or an API token, may read.
pub(crate) fn read_path(path: &str) -> bool {
    shared_path(path) || conversions_path(path)
}

/// Who a request is, worked out once per request: a manage token's row, and whether it is a member.
#[derive(Default)]
pub(crate) struct Call {
    pub(crate) managed: Mutex<Option<TokenRow>>,
    pub(crate) member: std::sync::atomic::AtomicBool,
}

impl Call {
    pub(crate) fn managed(&self) -> Option<TokenRow> {
        self.managed.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
    pub(crate) fn is_managed(&self) -> bool {
        self.managed().is_some()
    }
    pub(crate) fn is_member(&self) -> bool {
        self.member.load(std::sync::atomic::Ordering::Relaxed)
    }
}

/// What a reader of stats is: the owner, an API token (or a read-only sign-in, as a token with no id), or nobody.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Reader {
    Owner,
    Token(TokenRow),
    No,
    Unconfigured,
}

/// What can_read answers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CanRead {
    Yes,
    No,
    Unconfigured,
    Read,
}

pub(crate) struct Tracker {
    body: String,
    etag: String,
    at: i64,
}

pub(crate) struct Inner {
    pub(crate) runlight: Runlight,
    pub(crate) base: String,
    pub(crate) token: Option<String>,
    pub(crate) open: bool,
    pub(crate) cron_secret: Option<String>,
    pub(crate) observe_key: Option<String>,
    pub(crate) origin: Option<String>,
    pub(crate) options: RoutesOptions,
    pub(crate) web: Option<glue::Web>,
    pub(crate) sign_in: Option<String>,
    pub(crate) sign_out: Option<String>,
    warned: std::sync::atomic::AtomicBool,
    pub(crate) sample_sent: Mutex<HashMap<String, i64>>,
    pub(crate) mail_sent: MailHour,
    pub(crate) asked: Mutex<HashMap<String, (Vec<i64>, i64)>>,
    trackers: Mutex<HashMap<String, Tracker>>,
}

/// The most test emails and samples a site sends in an hour, and test emails the install sends, whoever asks.
pub(crate) const MAIL_PER_HOUR: usize = 20;
const HOUR_MS: i64 = 3_600_000;

/// When each site's test emails and samples of the last hour went out, and the install's test emails, which
/// belong to no site. A member can add a site's reports and send each a sample, so the minute between samples
/// alone would still let them send without end.
#[derive(Default)]
pub(crate) struct MailHour(Mutex<HashMap<String, Vec<i64>>>);

impl MailHour {
    /// Takes one of the mails a key may send in an hour, or false when they are used up.
    pub(crate) fn take(&self, key: &str, now: i64) -> bool {
        let mut all = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let sent = all.entry(key.to_string()).or_default();
        sent.retain(|at| now - at < HOUR_MS);
        if sent.len() >= MAIL_PER_HOUR {
            return false;
        }
        sent.push(now);
        true
    }

    /// Gives back the mail taken at `at`, for one that did not go out.
    pub(crate) fn release(&self, key: &str, at: i64) {
        let mut all = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(sent) = all.get_mut(key)
            && let Some(i) = sent.iter().position(|t| *t == at)
        {
            sent.remove(i);
        }
    }
}

/// The answer once the hour's test emails and samples are used up.
pub(crate) fn mail_hourly() -> Response {
    let count = MAIL_PER_HOUR.to_string();
    coded(
        &format!("{MAIL_PER_HOUR} test emails and samples went out in the last hour. Try again later."),
        "mail_hourly",
        429,
        Some(&[("count", &count)]),
    )
}

/// The routes: one handler for every request under the base path.
#[derive(Clone)]
pub struct Routes(pub(crate) Arc<Inner>);

impl Runlight {
    /// The dashboard, its API, the tracker endpoint, and the pages around them.
    pub fn routes(&self, options: RoutesOptions) -> Result<Routes, String> {
        Routes::new(self.clone(), options)
    }
}

impl Routes {
    /// Routes over a Runlight. Refuses an origin that is not a URL.
    pub fn new(runlight: Runlight, options: RoutesOptions) -> Result<Routes, String> {
        let base = normalise_base(options.base_path.as_deref().unwrap_or("/runlight"));
        let (token, open) = match &options.token {
            TokenOption::FromEnv => (env_value("RUNLIGHT_TOKEN"), false),
            TokenOption::Open => (None, true),
            TokenOption::Given(t) => (Some(t.clone()), false),
        };
        let cron_secret = match &options.cron_secret {
            None => env_value("CRON_SECRET"),
            Some(s) => Some(s.clone()),
        }
        .filter(|s| !s.is_empty());
        let observe_key = match &options.observe_key {
            None => env_value("RUNLIGHT_OBSERVE_KEY"),
            Some(s) => Some(s.clone()),
        }
        .filter(|s| !s.is_empty());
        let origin = match &options.origin {
            Some(o) if !o.is_empty() => {
                Some(Url::parse(o).ok_or_else(|| "TypeError: Invalid URL".to_string())?.origin())
            }
            _ => None,
        };
        // A link domain leaves these paths to the app, so the dashboard stays reachable on every name.
        {
            let mut bases = runlight.0.route_bases.lock().unwrap_or_else(|e| e.into_inner());
            let b = if base.is_empty() { "/".to_string() } else { base.clone() };
            if !bases.contains(&b) {
                bases.push(b);
            }
        }
        crate::runlight::warn_if_short("token", token.as_deref());
        let token_set = token.as_deref().is_some_and(|t| !t.is_empty());
        // An app left open on purpose (token: null) is treated like development here.
        let open_setup = open || (!token_set && is_development());
        let account_secret = runlight.secret().map(str::to_string).or_else(|| open_setup.then(|| random_id(32)));
        let web = if options.accounts {
            account_secret.map(|secret| {
                glue::web(
                    &runlight,
                    &secret,
                    &base,
                    token.as_deref().filter(|t| !t.is_empty()),
                    open_setup,
                    options.origin.as_deref(),
                )
            })
        } else {
            None
        };
        let sign_in = options.sign_in.clone().or_else(|| web.as_ref().map(|_| format!("{base}/login")));
        let sign_out = options.sign_out.clone().or_else(|| web.as_ref().map(|_| format!("{base}/logout")));
        Ok(Routes(Arc::new(Inner {
            runlight,
            base,
            token,
            open,
            cron_secret,
            observe_key,
            origin,
            options,
            web,
            sign_in,
            sign_out,
            warned: std::sync::atomic::AtomicBool::new(false),
            sample_sent: Mutex::new(HashMap::new()),
            mail_sent: MailHour::default(),
            asked: Mutex::new(HashMap::new()),
            trackers: Mutex::new(HashMap::new()),
        })))
    }

    /// Where the routes are mounted, such as "/runlight", or "" at the root.
    pub fn base_path(&self) -> &str {
        &self.0.base
    }

    /// The token in use, if any.
    pub fn token(&self) -> Option<&str> {
        self.0.token.as_deref().filter(|t| !t.is_empty())
    }

    pub(crate) fn rl(&self) -> &Runlight {
        &self.0.runlight
    }

    /// A hub's manage token and an account kept to one site reach one site's settings and nothing of the
    /// install's, so neither is taken at its word about where this app lives: the Host of a request is the
    /// caller's to choose.
    pub(crate) async fn restricted(&self, request: &Request, call: &Call) -> Result<bool, crate::Error> {
        Ok(call.is_managed() || self.session_scope(request).await?.is_some_and(|user| user.site.is_some()))
    }

    /// Whether this request acts as the owner.
    pub(crate) async fn session_scope(&self, request: &Request) -> Result<Option<crate::accounts::User>, crate::Error> {
        if let Some(web) = &self.0.web {
            return web.signed_in(request).await;
        }
        Ok(None)
    }

    pub(crate) async fn can_read(&self, request: &Request, call: &Call) -> CanRead {
        if call.is_managed() {
            return CanRead::Yes;
        }
        let inner = &self.0;
        // An app signed in where there are no accounts was allowed by the owner, so it acts as the owner.
        if inner.web.is_none() {
            match self.app_token(request).await {
                Err(_) => return CanRead::No,
                Ok(Some(app)) => {
                    let now = self.rl().now();
                    if app.last_used_at.is_none_or(|l| now - l > 60_000)
                        && self.rl().store().touch_token(&app.id, now).await.is_err()
                    {
                        return CanRead::No;
                    }
                    return CanRead::Yes;
                }
                Ok(None) => {}
            }
        }
        if inner.options.authorize.is_some() || inner.web.is_some() {
            // A script's bearer token still has full access beside the sign-ins.
            let given = bearer(request);
            if inner.options.authorize.is_none()
                && let Some(token) = self.token()
                && !given.is_empty()
                && constant_time_equal(&given, token)
            {
                return CanRead::Yes;
            }
            match self.session_scope(request).await {
                Err(_) => return CanRead::No,
                // By the path under the base alone: a query may well name a page whose path has /oauth/ in it.
                Ok(Some(user))
                    if user.site.is_some()
                        && request
                            .parsed_url()
                            .pathname()
                            .strip_prefix(inner.base.as_str())
                            .is_some_and(|path| path.starts_with("/oauth/")) =>
                {
                    return CanRead::No;
                }
                _ => {}
            }
            let answer = match &inner.options.authorize {
                Some(authorize) => authorize(request).await,
                None => glue::web_access(inner.web.as_ref().expect("accounts"), request).await,
            };
            // A member changes things like an owner, apart from the few controls admin_only() names.
            if answer == Access::Member {
                call.member.store(true, std::sync::atomic::Ordering::Relaxed);
            }
            return match answer {
                Access::Read => CanRead::Read,
                Access::Full | Access::Member => CanRead::Yes,
                Access::Denied => CanRead::No,
            };
        }
        if inner.open {
            return CanRead::Yes;
        }
        let Some(token) = self.token() else {
            // Fails closed: only a process that says it is in development runs open.
            if !is_development() {
                return CanRead::Unconfigured;
            }
            if !inner.warned.swap(true, std::sync::atomic::Ordering::Relaxed) {
                eprintln!(
                    "Runlight: no RUNLIGHT_TOKEN set, so the dashboard is open because NODE_ENV is development. Anywhere else it answers 503 until a token is set."
                );
            }
            return CanRead::Yes;
        };
        let given = bearer(request);
        if !given.is_empty() && constant_time_equal(&given, token) {
            return CanRead::Yes;
        }
        let cookie = read_cookie(request, COOKIE);
        if !cookie.is_empty() && constant_time_equal(&cookie, &cookie_value(token)) {
            CanRead::Yes
        } else {
            CanRead::No
        }
    }

    /// An API token from the bearer header: read-only, and maybe limited to one site. An app's sign-in (the
    /// account scope) is not one: it acts as a person, so it is answered as a sign-in (app_token).
    pub(crate) async fn api_token(&self, request: &Request) -> Result<Option<TokenRow>, crate::Error> {
        let given = bearer(request);
        if !given.starts_with(TOKEN_PREFIX) {
            return Ok(None);
        }
        self.rl().init().await?;
        let store = self.rl().store();
        let Some(row) = store.token_by_hash(&sha256(&given)).await?.filter(|row| row.scope != "account") else {
            return Ok(None);
        };
        let now = self.rl().now();
        // At most once a minute, so a busy assistant does not write on every call.
        if row.last_used_at.is_none_or(|l| now - l > 60_000) {
            store.touch_token(&row.id, now).await?;
        }
        Ok(Some(row))
    }

    /// An app's sign-in from the bearer header: a token Sign in with Runlight made, which acts as the account that
    /// allowed it. Where there are accounts, the account side answers who that is; where there are none, only the
    /// owner could allow it, so it acts as the owner.
    pub(crate) async fn app_token(&self, request: &Request) -> Result<Option<TokenRow>, crate::Error> {
        let given = bearer(request);
        if !given.starts_with(TOKEN_PREFIX) {
            return Ok(None);
        }
        self.rl().init().await?;
        Ok(self.rl().store().token_by_hash(&sha256(&given)).await?.filter(|row| row.scope == "account"))
    }

    /// Who may read stats: the owner, an API token or a read-only sign-in, or nobody.
    pub(crate) async fn reader(&self, request: &Request, call: &Call) -> Result<Reader, crate::Error> {
        if let Some(token) = self.api_token(request).await? {
            // A key for the dashboard inside a CMS gets tickets and reads nothing itself.
            return Ok(if token.scope == "embed" { Reader::No } else { Reader::Token(token) });
        }
        let access = self.can_read(request, call).await;
        if self.0.options.authorize.is_some() || self.0.web.is_some() {
            // A read-only sign-in reads like an API token for every site.
            return Ok(match access {
                CanRead::Read => Reader::Token(TokenRow {
                    id: String::new(),
                    name: String::new(),
                    site: String::new(),
                    scope: "read".into(),
                    hash: String::new(),
                    hint: String::new(),
                    created_at: 0,
                    last_used_at: None,
                }),
                CanRead::Yes => Reader::Owner,
                _ => Reader::No,
            });
        }
        Ok(match access {
            CanRead::Yes => Reader::Owner,
            CanRead::Unconfigured => Reader::Unconfigured,
            _ => Reader::No,
        })
    }

    pub(crate) fn denied(&self, result: CanRead) -> Response {
        match result {
            CanRead::Read => coded("Only an owner can change this", "owner_only", 403, None),
            CanRead::Unconfigured => coded(
                "Set RUNLIGHT_TOKEN, or pass token or authorize to routes(). Without one, Runlight only runs open when NODE_ENV is development.",
                "token_unset",
                503,
                None,
            ),
            _ => coded("Unauthorized", "unauthorized", 401, None),
        }
    }

    pub(crate) fn denied_reader(&self, reader: &Reader) -> Response {
        self.denied(if *reader == Reader::Unconfigured { CanRead::Unconfigured } else { CanRead::No })
    }

    /// The key picker tickets are signed with, made on first use and kept in the database.
    async fn pick_key(&self) -> Result<String, crate::Error> {
        self.rl().init().await?;
        // Written only if no other request wrote one first, so nothing signed with a key that lost goes stale.
        Ok(self.rl().store().setting_or_add("pick-key", || random_id(32)).await?)
    }

    /// A ticket that lets the picker, on `site`'s pages, send its choice to `origin`, the dashboard that asked, for half
    /// an hour. With a return address and a nonce it sends it there, to the relay page, which hands it to the dashboard
    /// tab that made the nonce; without them, as an older dashboard asks, to the tab that opened the site.
    pub(crate) async fn pick_ticket(
        &self,
        origin: &str,
        site: &str,
        back: Option<(&str, &str)>,
    ) -> Result<String, crate::Error> {
        let mut payload = format!(
            "{}.{}.{}",
            self.rl().now() + PICK_TICKET_MS,
            crate::hash::hex(site.as_bytes()),
            crate::hash::hex(origin.as_bytes())
        );
        if let Some((url, nonce)) = back {
            payload.push_str(&format!(".{}.{nonce}", crate::hash::hex(url.as_bytes())));
        }
        let sig = hmac(&self.pick_key().await?, &payload);
        Ok(format!("{payload}.{sig}"))
    }

    /// What a picker ticket names, or `None` when it is not one this install signed or has run out.
    async fn pick_target(&self, ticket: &str) -> Result<Option<PickTarget>, crate::Error> {
        let re = js_re!(
            r"^(\d+)\.([a-f0-9]{2,512})\.([a-f0-9]{2,512})(?:\.([a-f0-9]{2,2048})\.([a-f0-9]{32}))?\.([a-f0-9]{64})$"
        );
        let Some(caps) = re.captures(ticket.as_bytes()) else { return Ok(None) };
        let part = |i: usize| caps.get(i).map(|m| String::from_utf8_lossy(m.as_bytes()).into_owned());
        if js::text_number(&part(1).unwrap_or_default()) < self.rl().now() as f64 {
            return Ok(None);
        }
        let signed = &ticket[..ticket.rfind('.').unwrap_or(0)];
        if !constant_time_equal(&part(6).unwrap_or_default(), &hmac(&self.pick_key().await?, signed)) {
            return Ok(None);
        }
        let origin = unhex(&part(3).unwrap_or_default());
        if !test(js_re!(r"^https?://[^/?#\s]+$"), &origin) {
            return Ok(None);
        }
        let site = unhex(&part(2).unwrap_or_default());
        let Some(url) = part(4).map(|u| unhex(&u)) else { return Ok(Some(PickTarget { origin, site, back: None })) };
        if !is_pick_return(&url, &origin) {
            return Ok(None);
        }
        Ok(Some(PickTarget { origin, site, back: Some((url, part(5).unwrap_or_default())) }))
    }

    /// The key embed tickets and sessions are signed with, made on first use and kept in the database for every process.
    async fn embed_key(&self) -> Result<String, crate::Error> {
        self.rl().init().await?;
        // Written only if no other request wrote one first, so nothing signed with a key that lost goes stale.
        Ok(self.rl().store().setting_or_add("embed-key", || random_id(32)).await?)
    }

    /// An embed token that still exists, for a site that still does.
    pub(crate) async fn embed_token(&self, id: &str) -> Result<Option<TokenRow>, crate::Error> {
        let tokens = self.rl().store().tokens().await?;
        Ok(tokens
            .into_iter()
            .find(|t| t.id == id)
            .filter(|t| t.scope == "embed" && self.rl().site(Some(&t.site)).is_some()))
    }

    /// A ticket for one load of the embedded dashboard, signed with when it runs out, a nonce, and the admin origin
    /// that may frame it. The nonce is kept, with the token it was made for, until the ticket is used.
    pub(crate) async fn embed_ticket(&self, origin: &str, token: &str) -> Result<(String, i64), crate::Error> {
        let store = self.rl().store();
        let now = self.rl().now();
        // Tickets nobody used are cleared as new ones are made.
        for (key, value) in store.settings_starting_with("embed-ticket:").await? {
            if js::text_number(value.split('.').next().unwrap_or("")) < now as f64 {
                store.set_setting(&key, None).await?;
            }
        }
        let expires_at = now + EMBED_TICKET_MS;
        let nonce = random_id(16);
        store.set_setting(&format!("embed-ticket:{nonce}"), Some(&format!("{expires_at}.{token}"))).await?;
        let payload = format!("{expires_at}.{nonce}.{}", crate::hash::hex(origin.as_bytes()));
        let sig = hmac(&self.embed_key().await?, &format!("ticket.{payload}"));
        Ok((format!("{payload}.{sig}"), expires_at))
    }

    /// What a ticket this install signed names: always its origin, and its token only the first time it is used
    /// before it runs out. `None` for anything else.
    async fn redeem_embed(&self, ticket: &str) -> Result<Option<(String, Option<TokenRow>)>, crate::Error> {
        let re = js_re!(r"^(\d{1,15})\.([a-f0-9]{32})\.([a-f0-9]{2,512})\.([a-f0-9]{64})$");
        let Some(caps) = re.captures(ticket.as_bytes()) else { return Ok(None) };
        let part = |i: usize| String::from_utf8_lossy(caps.get(i).map_or(&[][..], |m| m.as_bytes())).into_owned();
        let expected = hmac(&self.embed_key().await?, &format!("ticket.{}.{}.{}", part(1), part(2), part(3)));
        if !constant_time_equal(&part(4), &expected) {
            return Ok(None);
        }
        let origin = unhex(&part(3));
        if !test(js_re!(r"^https?://[^/?#\s]+$"), &origin) || origin.chars().any(js::is_space) {
            return Ok(None);
        }
        // A ticket works once: it is gone before anything else is checked.
        let kept = self.rl().store().take_setting(&format!("embed-ticket:{}", part(2))).await?;
        let token = match kept.filter(|k| !k.is_empty()) {
            Some(kept) if js::text_number(&part(1)) >= self.rl().now() as f64 => {
                self.embed_token(kept.split('.').nth(1).unwrap_or("")).await?
            }
            _ => None,
        };
        Ok(Some((origin, token)))
    }

    /// A session for an embedded dashboard, which its page sends with every read, signed with when it runs out
    /// and its token.
    async fn embed_session(&self, token: &str) -> Result<String, crate::Error> {
        let payload = format!("{}.{token}", self.rl().now() + EMBED_SESSION_MS);
        let sig = hmac(&self.embed_key().await?, &format!("session.{payload}"));
        Ok(format!("{payload}.{sig}"))
    }

    /// The embed token a session this install signed was made for, while it lasts and the token still exists.
    pub(crate) async fn embed_reader(&self, session: &str) -> Result<Option<TokenRow>, crate::Error> {
        let re = js_re!(r"^(\d{1,15})\.([a-f0-9]{24})\.([a-f0-9]{64})$");
        let Some(caps) = re.captures(session.as_bytes()) else { return Ok(None) };
        let part = |i: usize| String::from_utf8_lossy(caps.get(i).map_or(&[][..], |m| m.as_bytes())).into_owned();
        if js::text_number(&part(1)) < self.rl().now() as f64 {
            return Ok(None);
        }
        let expected = hmac(&self.embed_key().await?, &format!("session.{}.{}", part(1), part(2)));
        if !constant_time_equal(&part(3), &expected) {
            return Ok(None);
        }
        self.embed_token(&part(2)).await
    }

    /// The tracker with click rules inside, rebuilt when goals change.
    async fn tracker_script(&self, site_id: Option<String>) -> Result<(String, String), crate::Error> {
        let key = site_id.clone().unwrap_or_default();
        let now = self.rl().now();
        if let Some(t) = self.0.trackers.lock().unwrap_or_else(|e| e.into_inner()).get(&key)
            && now - t.at < 60_000
        {
            return Ok((t.body.clone(), t.etag.clone()));
        }
        self.rl().init().await?;
        let sites = match &site_id {
            Some(id) => self.rl().sites().into_iter().filter(|s| &s.id == id).collect(),
            None if self.rl().managed_sites() => vec![],
            None => self.rl().sites(),
        };
        let rules = click_rules(&sites, &self.rl().store().goals(None).await?).to_json();
        // With Core Web Vitals on, the build that measures them. A script for every site of an app's own install
        // has them when any of its sites does, and the others' vitals are let go when they come in.
        let mut vitals = false;
        for site in &sites {
            if self.rl().vitals(&site.id).await? {
                vitals = true;
                break;
            }
        }
        let body = if vitals { TRACKER_VITALS } else { TRACKER }.replacen(RULES_PLACEHOLDER, &rules, 1);
        let hash = if vitals { &BUILD_INFO.tracker_vitals_hash } else { &BUILD_INFO.tracker_hash };
        let etag = format!("\"{hash}-{}\"", &sha256(&rules)[..8]);
        // One entry per site at most; a query naming no real site gets the empty script without filling the map.
        if site_id.is_none() || !sites.is_empty() {
            self.0
                .trackers
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(key, Tracker { body: body.clone(), etag: etag.clone(), at: self.rl().now() });
        }
        Ok((body, etag))
    }

    pub(crate) fn forget_trackers(&self) {
        self.0.trackers.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }

    /// Answers one request.
    pub async fn handle(&self, request: Request) -> Response {
        let Some(url) = Url::parse(&request.url) else { return coded("Internal error", "internal", 500, None) };
        let base = self.0.base.clone();
        let pathname = url.pathname();
        // OAuth clients look for these at the site's root; an app routes them here when it wants OAuth.
        if !base.is_empty() && is_oauth_document(&pathname) {
            return match glue::oauth_response(self, &request, &pathname, &url).await {
                Ok(Some(answer)) => answer,
                Ok(None) => coded("Not found", "not_found", 404, None),
                Err(error) => internal(error),
            };
        }
        if !base.is_empty() && pathname != base && !pathname.starts_with(&format!("{base}/")) {
            return coded("Not found", "not_found", 404, None);
        }
        let path = {
            let rest = &pathname[base.len().min(pathname.len())..];
            if rest.is_empty() { "/".to_string() } else { rest.to_string() }
        };
        match self.route(&request, &path, url).await {
            Ok(response) => response,
            Err(error) => internal(error),
        }
    }

    async fn route(&self, request: &Request, path: &str, mut url: Url) -> Result<Response, crate::Error> {
        let call = Call::default();
        let method = request.method.as_str();
        // The mark for emails, open to anyone: whoever opens a report or an invite is not signed in here.
        if path == "/logo.png" && method == "GET" {
            return Ok(Response::new(
                assets::LOGO_PNG.as_slice(),
                200,
                Headers::new().with("content-type", "image/png").with("cache-control", "public, max-age=86400"),
            ));
        }
        // Checked before any route, so a connected site's pass-through to its install is held to it too.
        if admin_only(path, method) && self.can_read(request, &call).await == CanRead::Yes && call.is_member() {
            return Ok(coded("Only an owner or admin can change this", "admin_only", 403, None));
        }
        // Sign-in, setup, invites, and the Account and People APIs.
        if let Some(web) = &self.0.web
            && let Some(answered) = glue::web_handle(web, request, path).await?
        {
            return Ok(answered);
        }
        // HEAD is answered as GET is, with no body, for monitors and link checkers that ask before fetching.
        if path == "/s.js" && (method == "GET" || method == "HEAD") {
            let (body, etag) = self.tracker_script(url.search_params().get("site").map(str::to_string)).await?;
            let headers = Headers::new()
                .with("content-type", "application/javascript; charset=utf-8")
                // Short, so a new click goal reaches visitors within minutes; the etag makes rechecks cheap.
                .with("cache-control", "public, max-age=300")
                .with("etag", &etag);
            if request.headers.get("if-none-match").as_deref() == Some(etag.as_str()) {
                return Ok(Response::new(Vec::new(), 304, headers));
            }
            return Ok(Response::new(if method == "HEAD" { String::new() } else { body }, 200, headers));
        }
        if path == "/pick.js" && method == "GET" {
            // The picker sends what it picked only to the dashboard its ticket names.
            let target = self.pick_target(url.search_params().get("runlight_ticket").unwrap_or("")).await?;
            if target.is_some() {
                self.rl().init().await?;
            }
            let hosts: Option<Vec<String>> = match &target {
                Some(t) => self.rl().site(Some(&t.site)).map(|s| s.hostnames),
                None => Some(vec![]),
            };
            let named = if hosts.is_some() { target.as_ref() } else { None };
            let back = named.and_then(|t| t.back.as_ref());
            let hosts_json =
                js::quote(&Value::Array(hosts.unwrap_or_default().into_iter().map(Value::from).collect()).to_json());
            let script = PICKER
                .replacen(PICK_TARGET_PLACEHOLDER, &js::quote(named.map_or("", |t| t.origin.as_str())), 1)
                .replacen(PICK_HOSTS_PLACEHOLDER, &hosts_json, 1)
                .replacen(PICK_RETURN_PLACEHOLDER, &js::quote(back.map_or("", |b| b.0.as_str())), 1)
                .replacen(PICK_NONCE_PLACEHOLDER, &js::quote(back.map_or("", |b| b.1.as_str())), 1);
            return Ok(Response::new(
                script,
                200,
                Headers::new()
                    .with("content-type", "application/javascript; charset=utf-8")
                    .with("cache-control", "no-store"),
            ));
        }
        // The relay page the picker opens with its choice in the fragment, which never reaches a server. Its
        // script hands the choice to the dashboard tab on this origin that started the pick, and nothing else.
        if path == "/pick-return" && method == "GET" {
            let (t, lang) = glue::translator(&accepted_language(request));
            return Ok(small_page(
                &lang,
                &format!(
                    "<div id=\"done\" hidden><h1>{}</h1><p>{}</p></div><div id=\"gone\" hidden><h1>{}</h1><p>{}</p></div>",
                    escape_html(&t("pick.doneTitle", &[])),
                    escape_html(&t("pick.done", &[])),
                    escape_html(&t("pick.goneTitle", &[])),
                    escape_html(&t("pick.gone", &[]))
                ),
                200,
                &format!("{}/pick-return.js", self.0.base),
            ));
        }
        if path == "/pick-return.js" && method == "GET" {
            return Ok(Response::new(
                PICK_RELAY,
                200,
                Headers::new()
                    .with("content-type", "application/javascript; charset=utf-8")
                    .with("cache-control", "no-store"),
            ));
        }
        if path == format!("/assets/world.{}.json", BUILD_INFO.world_hash) && method == "GET" {
            return Ok(Response::new(
                WORLD_JSON,
                200,
                Headers::new()
                    .with("content-type", "application/json; charset=utf-8")
                    .with("cache-control", "public, max-age=31536000, immutable"),
            ));
        }
        if path == format!("/assets/places.{}.json", BUILD_INFO.places_hash) && method == "GET" {
            return Ok(Response::new(
                PLACES_JSON,
                200,
                Headers::new()
                    .with("content-type", "application/json; charset=utf-8")
                    .with("cache-control", "public, max-age=31536000, immutable"),
            ));
        }
        if let Some(caps) = js_re!(r"^/assets/locale\.([a-z]{2,3})\.([a-f0-9]+)\.json$").captures(path.as_bytes()) {
            let code = String::from_utf8_lossy(&caps[1]).into_owned();
            let hash = String::from_utf8_lossy(&caps[2]).into_owned();
            if hash == BUILD_INFO.locales_hash
                && method == "GET"
                && let Some((_, text)) = assets::locales().find(|(k, _)| *k == code)
            {
                return Ok(Response::new(
                    text.clone(),
                    200,
                    Headers::new()
                        .with("content-type", "application/json; charset=utf-8")
                        .with("cache-control", "public, max-age=31536000, immutable"),
                ));
            }
        }
        if path.starts_with("/assets/app.") && method == "GET" {
            let hash = &BUILD_INFO.dashboard_hash;
            let asset = if path == format!("/assets/app.{hash}.js") {
                DASHBOARD_JS
            } else if path == format!("/assets/app.{hash}.css") {
                DASHBOARD_CSS
            } else {
                return Ok(coded("Not found", "not_found", 404, None));
            };
            return Ok(Response::new(
                asset,
                200,
                Headers::new()
                    .with(
                        "content-type",
                        if path.ends_with(".js") {
                            "application/javascript; charset=utf-8"
                        } else {
                            "text/css; charset=utf-8"
                        },
                    )
                    .with("cache-control", "public, max-age=31536000, immutable"),
            ));
        }
        if path == "/e" {
            if method == "OPTIONS" {
                return Ok(Response::new(
                    Vec::new(),
                    204,
                    Headers::new()
                        .with("access-control-allow-origin", "*")
                        .with("access-control-allow-methods", "POST")
                        .with("access-control-max-age", "86400"),
                ));
            }
            if method != "POST" {
                return Ok(coded(
                    "Method not allowed. The tracker sends visits here with POST; a GET usually means a firewall or proxy replaced the request with its own error page.",
                    "method_not_allowed",
                    405,
                    None,
                ));
            }
            // It logs what it could not record, and never fails.
            let _ = self.rl().collect(request).await;
            // The same answer whatever happened, so the endpoint reveals nothing.
            return Ok(Response::new(Vec::new(), 202, Headers::new().with("access-control-allow-origin", "*")));
        }
        if path == "/api" || path.starts_with("/api/") {
            return self.api(request, path, &mut url, &call).await;
        }
        if (path.starts_with("/oauth/") || is_oauth_document(path))
            && let Some(answer) = glue::oauth_response(self, request, path, &url).await?
        {
            return Ok(answer);
        }
        if path == "/mcp" {
            // No server-sent stream and no sessions: every message is one POST.
            if method != "POST" {
                return Ok(coded_with("Method not allowed", "method_not_allowed", 405, None, &[("allow", "POST")]));
            }
            let reader = self.reader(request, &call).await?;
            if matches!(reader, Reader::No | Reader::Unconfigured) {
                let mut refused = self.denied_reader(&reader);
                // Points an OAuth client at the metadata that starts the sign-in.
                refused.headers.set(
                    "www-authenticate",
                    &format!(
                        "Bearer realm=\"runlight\", resource_metadata=\"{}\", scope=\"{}\"",
                        glue::resource_metadata_url(&url.origin(), &self.0.base),
                        crate::oauth::MCP_SCOPE
                    ),
                );
                return Ok(refused);
            }
            return glue::mcp_response(self, request, &url).await;
        }
        if let Some(token) = crate::re::group(js_re!(r"^/unsubscribe/([^/]+)/?$"), path, 1)
            && (method == "GET" || method == "POST")
        {
            return self.unsubscribe_page(request, &token).await;
        }
        // The dashboard inside a CMS's admin pages, opened with a ticket its plugin just got. Only the admin origin
        // the ticket names may frame it. A ticket used already or run out opens it with no session, so it says it
        // has expired and offers to reload the admin page; anything else is refused and never framed.
        if path == "/embed" && method == "GET" {
            self.rl().init().await?;
            let Some((origin, token)) = self.redeem_embed(url.search_params().get("ticket").unwrap_or("")).await?
            else {
                let lang = accepted_language(request);
                let (t, lang) = glue::translator(&lang);
                return Ok(small_page(
                    &lang,
                    &format!(
                        "<h1>{}</h1><p>{}</p>",
                        escape_html(&t("embed.goneTitle", &[])),
                        escape_html(&t("embed.gone", &[]))
                    ),
                    404,
                    "",
                ));
            };
            let session = match &token {
                Some(token) => self.embed_session(&token.id).await?,
                None => String::new(),
            };
            let page = dashboard_page(
                &self.0.base,
                "",
                "",
                self.0.options.geo_credit,
                false,
                "",
                Some(Embedded { session: &session, origin: &origin }),
                "",
                "",
            );
            return Ok(Response::new(
                page,
                if session.is_empty() { 410 } else { 200 },
                Headers::new()
                    .with("content-type", "text/html; charset=utf-8")
                    .with("cache-control", "no-store")
                    .with(
                        "content-security-policy",
                        DASHBOARD_CSP.replacen("frame-ancestors 'none'", &format!("frame-ancestors {origin}"), 1),
                    )
                    .with("referrer-policy", "no-referrer")
                    .with("x-robots-tag", "noindex"),
            ));
        }
        if let Some(id) = crate::re::group(js_re!(r"^/share/([^/]+)/?$"), path, 1)
            && method == "GET"
        {
            self.rl().init().await?;
            let share =
                if test(js_re!(r"^[a-f0-9]{32}$"), &id) { self.rl().store().share_by_id(&id).await? } else { None };
            let Some(share) = share else {
                let lang = accepted_language(request);
                let (t, lang) = glue::translator(&lang);
                return Ok(small_page(
                    &lang,
                    &format!(
                        "<h1>{}</h1><p>{}</p>",
                        escape_html(&t("share.goneTitle", &[])),
                        escape_html(&t("share.gone", &[]))
                    ),
                    404,
                    "",
                ));
            };
            return Ok(Response::new(
                dashboard_page(&self.0.base, &share.id, "", self.0.options.geo_credit, false, "", None, "", ""),
                200,
                Headers::new()
                    .with("content-type", "text/html; charset=utf-8")
                    .with("cache-control", "no-store")
                    .with("content-security-policy", DASHBOARD_CSP)
                    .with("x-frame-options", "DENY")
                    // The share id is the key; never send it on to another site.
                    .with("referrer-policy", "no-referrer")
                    .with("x-robots-tag", "noindex"),
            ));
        }
        if (path == "/" || path.is_empty()) && method == "GET" {
            let mut params = url.search_params();
            if let Some(given) = params.get("token").map(str::to_string)
                && !given.is_empty()
                && let Some(token) = self.token()
                && constant_time_equal(&given, token)
            {
                params.delete("token");
                url.set_search_params(&params);
                let secure = if url.protocol() == "https:" { "; Secure" } else { "" };
                let base = if self.0.base.is_empty() { "/" } else { self.0.base.as_str() };
                return Ok(Response::new(
                    Vec::new(),
                    303,
                    Headers::new().with("location", format!("{}{}", url.pathname(), url.search())).with(
                        "set-cookie",
                        format!(
                            "{COOKIE}={}; Path={base}; HttpOnly; SameSite=Lax; Max-Age=2592000{secure}",
                            cookie_value(token)
                        ),
                    ),
                ));
            }
            // The page itself holds no data; the API it calls checks access.
            // Inside a CMS, its admin, on this same origin, shows the whole dashboard in a frame; nothing else may.
            let cms = self.0.options.cms.as_deref().unwrap_or("");
            let framed = !cms.is_empty();
            return Ok(Response::new(
                dashboard_page(
                    &self.0.base,
                    "",
                    self.0.sign_out.as_deref().unwrap_or(""),
                    self.0.options.geo_credit,
                    self.0.web.is_some(),
                    self.0.sign_in.as_deref().unwrap_or(""),
                    None,
                    cms,
                    &self.0.options.csrf.as_ref().map_or_else(String::new, |csrf| csrf()),
                ),
                200,
                Headers::new()
                    .with("content-type", "text/html; charset=utf-8")
                    .with("cache-control", "no-store")
                    .with(
                        "content-security-policy",
                        if framed {
                            DASHBOARD_CSP.replacen("frame-ancestors 'none'", "frame-ancestors 'self'", 1)
                        } else {
                            DASHBOARD_CSP.to_string()
                        },
                    )
                    .with("x-frame-options", if framed { "SAMEORIGIN" } else { "DENY" })
                    .with("referrer-policy", "same-origin"),
            ));
        }
        Ok(coded("Not found", "not_found", 404, None))
    }
}

/// The controls a member cannot change: the mail service and its keys, the assistant's settings, a site's agents key,
/// and deleting a site.
fn admin_only(path: &str, method: &str) -> bool {
    (path == "/api/mail" && (method == "PUT" || method == "DELETE"))
        || (path == "/api/assistant" && (method == "PUT" || method == "DELETE"))
        || (path == "/api/assistant/limits" && method == "PUT")
        || (path == "/api/assistant/models" && method == "POST")
        || (path == "/api/observe-key/new" && method == "POST")
        || (test(js_re!(r"^/api/sites/[^/]+$"), path) && method == "DELETE")
}

fn internal(error: crate::Error) -> Response {
    // Another process is building the tables, such as an index after an upgrade: worth asking again soon.
    if let crate::Error::Db(db) = &error
        && TablesBusyError::of(db).is_some()
    {
        return coded_with(
            "Runlight is creating or upgrading its tables. Try again in a minute.",
            "tables_busy",
            503,
            None,
            &[("retry-after", "30")],
        );
    }
    eprintln!("Runlight: {error}");
    coded("Internal error", "internal", 500, None)
}

/// What a picker ticket names: the dashboard's origin, the site, and, for a newer dashboard, the relay page on that
/// origin and the nonce its tab listens for.
struct PickTarget {
    origin: String,
    site: String,
    back: Option<(String, String)>,
}

/// Whether `url` is the relay page on the dashboard's `origin`: its address with /pick-return on the end.
pub(crate) fn is_pick_return(url: &str, origin: &str) -> bool {
    test(js_re!(r"^https?://[^/?#\s]+(/[^?#\s]*)?/pick-return$"), url)
        && !url.chars().any(js::is_space)
        && url.starts_with(&format!("{origin}/"))
}

fn unhex(text: &str) -> String {
    let bytes: Vec<u8> =
        (0..text.len() / 2).filter_map(|i| u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).ok()).collect();
    crate::http::utf8(&bytes)
}

/// A JSON body as an object, or the answer refusing it.
pub(crate) fn read_json(request: &Request) -> Result<js::Object, Response> {
    // A form posted from another site cannot carry this content type without CORS.
    if !is_json(request) {
        return Err(coded("Send JSON", "send_json", 415, None));
    }
    match request.json() {
        Ok(Value::Object(o)) => Ok(o),
        _ => Err(coded("Send a JSON object", "send_object", 400, None)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dashboard_names_the_cms_only_when_set() {
        let plain = dashboard_page("/rl", "", "", false, true, "", None, "", "");
        assert!(!plain.contains("data-cms"));
        let page = dashboard_page("/rl", "", "", false, true, "", None, "Word\"Press", "");
        assert!(page.contains(" data-accounts=\"\" data-cms=\"Word&#34;Press\" data-world="));
    }
}
