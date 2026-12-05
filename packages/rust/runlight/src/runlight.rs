//! The Runlight: sites, the tracker's hits, short links, AI agent fetches,
//! and the scheduled upkeep (runlight.ts).

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use crate::agentcheck::{AGENT_RANGES, RangeList, RangeLists, check_agent, download_range_list, read_stored_list};
use crate::assistant::locale_compare;
use crate::error::Error;
use crate::geo::{SharedGeo, locate};
use crate::hash::{new_id, random_salt, visitor_hash};
use crate::http::{FetchInit, Headers, Request, Response, SharedFetcher, Url, default_fetcher};
use crate::js::{self, Object, Value};
use crate::limit::{RateLimit, Turns};
use crate::mail::Message;
use crate::mail::transports::{SERVICES, Service};
use crate::payload::{MAX_BODY, Payload, parse_payload};
use crate::re::{js_re, test};
use crate::safefetch::{Lookup, public_address};
use crate::sources::{Page, attribute, decode_uri_component, parse_page, strip_www};
use crate::store::{EVENT_TAIL_MS, EventRow, SessionRow, SiteOverrides, SiteRow, SqlStore, VitalsRow};
use crate::time::{add_days, is_timezone, local_date, start_of};
use crate::ua::{ClientHints, ai_agent, is_bot, parse_client};
use crate::{BoxError, BoxFuture};

/// A path on every link domain that answers when the domain reaches this Runlight.
pub const LINK_DOMAIN_CHECK: &str = "/.well-known/runlight-link-domain";
/// Raised whenever what a rolled-up day holds changes.
const ROLLUP_VERSION: &str = "3";
/// Days of rollups built per site in one scheduled check.
const ROLLUP_BATCH: usize = 10;
/// The most a connected install's list of sites may weigh; a real one is a few kilobytes.
pub(crate) const REMOTE_MAX_BYTES: usize = 2 * 1024 * 1024;
/// The most an answer from a connected install may weigh when the request names no limit: enough for its largest export.
pub(crate) const INSTALL_MAX_BYTES: usize = 100 * 1024 * 1024;
/// On a database that caps statements per request (Cloudflare D1), fewer days a check.
const METERED_ROLLUP_BATCH: usize = 4;
const ROLLUP_DELAY_MS: i64 = 2 * 3_600_000;
/// The longest a tracker hit waits for the tables while another process creates or upgrades them.
const TRACKER_WAIT: std::time::Duration = std::time::Duration::from_secs(10);
/// The longest a request waits to learn the link domains from a database that is slow to answer.
const LINK_DOMAINS_WAIT: std::time::Duration = std::time::Duration::from_secs(3);
/// How long the link domains are left unread after the database failed to give them.
const LINK_DOMAINS_RETRY: std::time::Duration = std::time::Duration::from_secs(5);
/// The choices for how long a site keeps its visits.
pub const RETENTION_MONTHS: [i64; 5] = [6, 12, 24, 36, 60];
/// Thirty minutes without a request ends a session.
pub const SESSION_IDLE_MS: i64 = 30 * 60 * 1000;

/// A site as code gives it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SiteOptions {
    /// Stable id, stored with every row. Default "default".
    pub id: Option<String>,
    /// Its name.
    pub name: Option<String>,
    /// Hostnames that belong to this site. With one site, empty means any hostname.
    pub hostnames: Option<Vec<String>>,
    /// IANA timezone for reports. Default "UTC".
    pub timezone: Option<String>,
}

/// Where the client's address is read from.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum TrustProxy {
    /// The last X-Forwarded-For entry, then X-Real-IP, then CF-Connecting-IP, from any address. Left unset,
    /// trust_proxy reads these too, but only from this computer or a private network.
    #[default]
    On,
    /// Only the connection's address.
    Off,
    /// Only this header: `x-forwarded-for`, `x-real-ip`, or `cf-connecting-ip`.
    Header(String),
}

/// A clock in epoch milliseconds.
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// Sends one message through the app's own mailer. A [`MailError`](crate::mail::MailError) it gives back,
/// or a [`crate::Error::Mail`], passes through as it is; any other error becomes one coded `mail_app_failed`.
pub type AppSend = Arc<dyn Fn(Message) -> BoxFuture<'static, Result<(), BoxError>> + Send + Sync>;

/// A mailer of the app's own, such as a CMS's, that sends each message itself.
#[derive(Clone)]
pub struct AppMailer {
    /// Sends one message, already addressed from `from` and `from_name`.
    pub send: AppSend,
    /// The address messages come from.
    pub from: String,
    /// The name they come from; `None` or empty for none.
    pub from_name: Option<String>,
    /// What the dashboard calls it, such as "WordPress (WP Mail SMTP)".
    pub via: String,
}

impl std::fmt::Debug for AppMailer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppMailer")
            .field("from", &self.from)
            .field("from_name", &self.from_name)
            .field("via", &self.via)
            .finish_non_exhaustive()
    }
}

/// How a Runlight is made.
#[derive(Clone)]
pub struct RunlightOptions {
    /// Where everything is kept.
    pub store: SqlStore,
    /// The site this install counts. Ignored when `sites` is given.
    pub site: Option<SiteOptions>,
    /// Several sites in one install, told apart by hostname.
    pub sites: Option<Vec<SiteOptions>>,
    /// Sites are added, changed, and deleted in the dashboard and kept in the database.
    pub managed_sites: bool,
    /// Looks up a location for an IP when the platform sends no location headers.
    pub geo: Option<SharedGeo>,
    /// Where the client's address is read from. `None`, the default, reads the headers [`TrustProxy::On`] reads,
    /// but only on a connection from this computer or a private network, where proxies and load balancers
    /// connect from, so a client that reaches the app straight from the internet cannot choose its own address.
    /// [`TrustProxy::On`] reads them from anywhere, for a CDN that connects from public addresses.
    pub trust_proxy: Option<TrustProxy>,
    /// Where short links on the app's own domain live. Default "/go".
    pub link_path: Option<String>,
    /// The mail service for email reports, invites, and sign-in links, in code, as the SDK's MailSettings
    /// object. The dashboard shows it and cannot change it.
    pub mail: Option<Object>,
    /// Or a mailer of the app's own, such as a CMS's, in place of `mail`: giving both is refused. It is a
    /// default: a service saved in the dashboard takes its place, and removing that service goes back to
    /// it. Without either, the service is set up in Settings.
    pub app_mailer: Option<AppMailer>,
    /// The ids of the mail services Settings offers and saves, such as every service but "smtp" in an app
    /// that cannot keep connections of its own open. `None` is the default, every service. A service saved
    /// earlier that is not in the list counts as none, so the app's mailer, if there is one, sends instead.
    pub mail_services: Option<Vec<String>>,
    /// Encrypts the keys kept in the database. Default RUNLIGHT_SECRET, then RUNLIGHT_TOKEN.
    pub secret: Option<String>,
    /// Tracker requests allowed per visitor address per minute. `None` is the default, 120; zero,
    /// a negative number, or NaN turns the limit off.
    pub rate_limit: Option<f64>,
    /// The clock, for tests.
    pub now: Option<Clock>,
    /// Everything that calls another server goes through this.
    pub fetcher: Option<SharedFetcher>,
    /// Lets a connected install be at http://localhost or http://127.0.0.1, for trying a hub and an app
    /// on one machine. Default false: otherwise anyone who can add a site could have this server ask
    /// services on its own machine, so other installs must be public https addresses.
    pub local_installs: bool,
    /// Downloads the address lists AI companies publish, at most once a day during the scheduled check,
    /// so requests that name an agent are checked against current addresses. Default false: the lists
    /// that came with this version are used, and Runlight makes no requests of its own for them.
    pub update_agent_ranges: bool,
    /// Stands in for DNS where an install's or a service's address is checked before it is fetched, for
    /// tests.
    pub lookup: Option<Lookup>,
}

impl RunlightOptions {
    /// Options with a store and the defaults.
    pub fn new(store: SqlStore) -> RunlightOptions {
        RunlightOptions {
            store,
            site: None,
            sites: None,
            managed_sites: false,
            geo: None,
            trust_proxy: None,
            link_path: None,
            mail: None,
            app_mailer: None,
            mail_services: None,
            secret: None,
            rate_limit: None,
            now: None,
            fetcher: None,
            local_installs: false,
            update_agent_ranges: false,
            lookup: None,
        }
    }
}

/// Another Runlight install a site is read from: its address, its token there, and its own id for the site.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Remote {
    /// Its address.
    pub url: String,
    /// The token it gave.
    pub token: String,
    /// Its own id for the site.
    pub site: String,
    /// The site's hostnames there.
    pub hostnames: Vec<String>,
    /// `manage` when the token may change the site's settings there.
    pub scope: Option<String>,
}

impl Remote {
    fn to_value(&self) -> Value {
        let mut o = Object::new();
        o.set("url", self.url.clone());
        o.set("token", self.token.clone());
        o.set("site", self.site.clone());
        o.set("hostnames", Value::Array(self.hostnames.iter().map(|h| Value::from(h.as_str())).collect()));
        if let Some(scope) = &self.scope {
            o.set("scope", scope.clone());
        }
        Value::Object(o)
    }

    fn from_value(v: &Value) -> Remote {
        Remote {
            url: js::str_or_empty(v.get("url")),
            token: js::str_or_empty(v.get("token")),
            site: js::str_or_empty(v.get("site")),
            hostnames: v
                .get("hostnames")
                .and_then(Value::as_array)
                .map(|a| a.iter().map(js::js_string).collect())
                .unwrap_or_default(),
            scope: v.get("scope").and_then(Value::as_str).map(str::to_string),
        }
    }
}

/// What a connected install last said about its site.
#[derive(Clone, Debug, PartialEq)]
pub struct RemoteInfo {
    /// Its last visit.
    pub last_seen: Option<f64>,
    /// How long it keeps visits: `None` while it cannot be reached (undefined), `Some(None)` for forever.
    pub retention_months: Option<Option<f64>>,
    /// Whether it drops hits that ask not to be tracked: `None` when it does not say.
    pub privacy_signals: Option<bool>,
    /// Whether it measures Core Web Vitals: `None` when it does not say.
    pub vitals: Option<bool>,
    /// `ok`, `refused`, or `unreachable`.
    pub connection: &'static str,
}

/// Whether a request carries Do Not Track or Global Privacy Control, the browser's ask not to be tracked.
pub fn asks_not_to_track(request: &Request) -> bool {
    ["sec-gpc", "dnt"].iter().any(|name| request.headers.get(name).is_some_and(|v| js::trim(&v) == "1"))
}

/// An environment variable, trimmed, or `None` when it is empty.
pub fn env_value(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| js::trim(&v).to_string()).filter(|v| !v.is_empty())
}

/// The shortest a secret or token can be without being worth guessing.
pub const SHORTEST_SECRET: usize = 32;
static WARNED_SECRET: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static WARNED_TOKEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// What is said when the secret or the token is short enough to guess, or None when it is long enough or not set.
/// It names the length, never the value.
fn short_warning(name: &str, value: Option<&str>) -> Option<String> {
    let length = js::len16(value.filter(|v| !v.is_empty())?);
    if length >= SHORTEST_SECRET {
        return None;
    }
    let does = if name == "secret" {
        "It signs every session and encrypts the saved mail and assistant keys"
    } else {
        "Anyone who guesses it has the whole API"
    };
    Some(format!(
        "Runlight: the {name} is only {length} characters long. {does}. Use {SHORTEST_SECRET} or more random characters, such as the output of: openssl rand -hex 32"
    ))
}

/// Says once, for each of the secret and the token, when one is short enough to guess. Runlight still runs, since
/// refusing would stop an install that ran before this was checked. `name` is "secret" or "token".
pub(crate) fn warn_if_short(name: &str, value: Option<&str>) {
    let Some(warning) = short_warning(name, value) else { return };
    let warned = if name == "secret" { &WARNED_SECRET } else { &WARNED_TOKEN };
    if !warned.swap(true, std::sync::atomic::Ordering::Relaxed) {
        eprintln!("{warning}");
    }
}

/// The longest an address is read, in UTF-16 units.
pub const EMAIL_MAX: usize = 320;

/// What passes for an email address: something@somewhere.tld, with no spaces, quotes, or angle brackets.
pub fn is_email(text: &str) -> bool {
    // No real address is longer, and nothing longer is read by the pattern.
    js::len16(text) <= EMAIL_MAX
        && crate::re::uni_re!(r#"^[^@<>"]+@[^@<>"]+\.[^@<>"]+$"#).is_match(text)
        && !text.chars().any(js::is_space)
}

fn site_row(options: &SiteOptions, index: usize) -> Result<SiteRow, String> {
    let timezone = options.timezone.clone().unwrap_or_else(|| "UTC".into());
    if !is_timezone(&timezone) {
        return Err(format!("Runlight: unknown timezone \"{timezone}\""));
    }
    let id = options.id.clone().unwrap_or_else(|| if index == 0 { "default".into() } else { String::new() });
    if id.is_empty() || !test(js_re!(r"(?i)^[a-z0-9][a-z0-9._-]{0,63}$"), &id) {
        return Err(format!("Runlight: site id \"{id}\" must be letters, digits, dots, dashes, or underscores"));
    }
    let hostnames = options.hostnames.clone().unwrap_or_default();
    Ok(SiteRow {
        id,
        name: options.name.clone().unwrap_or_else(|| hostnames.first().cloned().unwrap_or_else(|| "My site".into())),
        hostnames: hostnames.iter().map(|h| strip_www(h)).collect(),
        timezone,
    })
}

#[derive(Default)]
struct State {
    configured: Vec<SiteRow>,
    overrides: HashMap<String, SiteOverrides>,
    remotes: Vec<(String, Remote)>,
    remote_seen: HashMap<String, (i64, RemoteInfo)>,
    link_domains: Option<(i64, HashSet<String>)>,
    /// Each site's privacy signals setting as tracker hits read it, and when it was read.
    signals: HashMap<String, (i64, bool)>,
    /// Each site's Core Web Vitals setting as vitals hits read it, and when it was read.
    vitals: HashMap<String, (i64, bool)>,
    /// When the link domains last could not be read, after which they are not asked for again for a while.
    link_domains_failed: Option<std::time::Instant>,
    salts: HashMap<String, (String, String, Option<String>)>,
    optimized_at: i64,
    /// When statistics were last checked for staleness, which reports do at most hourly.
    freshened_at: i64,
}

/// How far recording a hit got: its visit, and which of its writes went in. A hit tried again after a write
/// failed skips the ones before it, so a visit's counts never take the same hit twice.
#[derive(Default)]
struct Progress {
    session: Option<(String, String)>,
    touched: bool,
    engaged: bool,
}

pub(crate) struct Inner {
    pub(crate) store: SqlStore,
    pub(crate) managed_sites: bool,
    geo: Option<SharedGeo>,
    trust_proxy: TrustProxy,
    /// True when trust_proxy was left at its default, which believes forwarding headers only from a private address.
    trust_private: bool,
    /// True until a public address has sent forwarding headers that the default did not believe, and been warned about once.
    warn_direct: AtomicBool,
    /// Whether, with trust_proxy left at its default, a request that comes with no address of its connection has
    /// its forwarding headers believed: on a hosting platform, whose proxy is the only way in, and outside
    /// production. A production server of its own could be reached straight from the internet.
    trust_unaddressed: bool,
    warn_unaddressed: AtomicBool,
    /// AI agent fetches allowed per address per minute, ten times the tracker's limit, since a crawler reads fast.
    fetch_limit: Option<RateLimit>,
    direct_warnings: AtomicU32,
    limit: Option<RateLimit>,
    clock: Clock,
    pub(crate) link_path: String,
    pub(crate) mail_in_code: Option<Object>,
    pub(crate) app_mailer: Option<AppMailer>,
    /// The mail services Settings offers, in SERVICES order: `None` for every one.
    pub(crate) mail_services: Option<Vec<&'static Service>>,
    pub(crate) secret: Option<String>,
    pub(crate) fetcher: SharedFetcher,
    local_installs: bool,
    update_agent_ranges: bool,
    /// The agents' address lists in use: downloaded ones from the database when there are any, else those
    /// that came with this version.
    agent_ranges: Mutex<Arc<RangeLists>>,
    lookup: Option<Lookup>,
    state: Mutex<State>,
    ready: tokio::sync::Mutex<bool>,
    /// Set once init() has finished, so a tracker hit after that does not wait for it.
    initialized: AtomicBool,
    /// The init() tracker hits are waiting on while it runs, so however many arrive they share one.
    starting: Mutex<Option<Starting>>,
    /// Held by the one request reading the link domains.
    link_domains_turn: tokio::sync::Mutex<()>,
    checking: tokio::sync::Mutex<()>,
    turns: Turns,
    pruning: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    prune_turn: Arc<tokio::sync::Mutex<()>>,
    pub(crate) route_bases: Mutex<Vec<String>>,
}

/// How an init() run for tracker hits ended, once it has: `None` while it is still running.
type Starting = tokio::sync::watch::Receiver<Option<Result<(), Error>>>;

/// Privacy friendly web analytics that lives inside your app. A cheap handle to clone.
#[derive(Clone)]
pub struct Runlight(pub(crate) Arc<Inner>);

impl Runlight {
    /// A Runlight over a store. Refuses a site whose timezone or id is not one, several sites without
    /// hostnames, and two sites with one id.
    pub fn new(options: RunlightOptions) -> Result<Runlight, String> {
        let configured: Vec<SiteOptions> = if options.managed_sites {
            vec![]
        } else {
            match &options.sites {
                Some(sites) if !sites.is_empty() => sites.clone(),
                _ => vec![options.site.clone().unwrap_or_default()],
            }
        };
        let configured = configured.iter().enumerate().map(|(i, s)| site_row(s, i)).collect::<Result<Vec<_>, _>>()?;
        if configured.len() > 1 && configured.iter().any(|s| s.hostnames.is_empty()) {
            return Err("Runlight: with several sites, give each one its hostnames".into());
        }
        let ids: HashSet<&str> = configured.iter().map(|s| s.id.as_str()).collect();
        if ids.len() != configured.len() {
            return Err("Runlight: two sites share an id".into());
        }
        // The SDK's mail option is one or the other, so both at once is a mistake.
        if options.mail.is_some() && options.app_mailer.is_some() {
            return Err("Runlight: pass mail or app_mailer, not both".into());
        }
        let app_mailer = options.app_mailer.map(|mut app| {
            app.from_name = app.from_name.filter(|n| !n.is_empty());
            app
        });
        if app_mailer.as_ref().is_some_and(|app| !is_email(&app.from)) {
            return Err("Runlight: the app's mailer needs a from address, like reports@example.com".into());
        }
        let mail_in_code = options.mail;
        if let Some(id) = options.mail_services.iter().flatten().find(|id| !SERVICES.iter().any(|s| s.id == *id)) {
            return Err(format!("Runlight: mail_services names \"{id}\", which is not a mail service"));
        }
        let mail_services = options
            .mail_services
            .as_ref()
            .map(|offered| SERVICES.iter().filter(|s| offered.iter().any(|id| id == s.id)).collect());
        let per_minute = options.rate_limit.unwrap_or(120.0);
        // Zero, or anything that is not a positive number, means no limit, never a limit of nothing.
        let limit = (per_minute > 0.0).then(|| RateLimit::new(per_minute));
        let fetch_limit = limit.is_some().then(|| RateLimit::new(per_minute * 10.0));
        let trust_unaddressed = env_value("NODE_ENV").as_deref() != Some("production") || hosting_platform();
        let clock: Clock = options.now.clone().unwrap_or_else(|| {
            Arc::new(|| {
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
            })
        });
        let link_path = format!("/{}", options.link_path.as_deref().unwrap_or("/go").trim_matches('/'));
        let secret =
            options.secret.clone().or_else(|| env_value("RUNLIGHT_SECRET")).or_else(|| env_value("RUNLIGHT_TOKEN"));
        warn_if_short("secret", secret.as_deref());
        Ok(Runlight(Arc::new(Inner {
            store: options.store,
            managed_sites: options.managed_sites,
            geo: options.geo,
            trust_private: options.trust_proxy.is_none(),
            warn_direct: AtomicBool::new(options.trust_proxy.is_none()),
            trust_unaddressed,
            warn_unaddressed: AtomicBool::new(options.trust_proxy.is_none() && !trust_unaddressed),
            fetch_limit,
            direct_warnings: AtomicU32::new(0),
            trust_proxy: options.trust_proxy.unwrap_or_default(),
            limit,
            clock,
            link_path,
            mail_in_code,
            app_mailer,
            mail_services,
            secret,
            fetcher: options.fetcher.unwrap_or_else(default_fetcher),
            local_installs: options.local_installs,
            update_agent_ranges: options.update_agent_ranges,
            agent_ranges: Mutex::new(AGENT_RANGES.lists.clone()),
            lookup: options.lookup,
            state: Mutex::new(State { configured, ..State::default() }),
            ready: tokio::sync::Mutex::new(false),
            initialized: AtomicBool::new(false),
            starting: Mutex::new(None),
            link_domains_turn: tokio::sync::Mutex::new(()),
            checking: tokio::sync::Mutex::new(()),
            turns: Turns::default(),
            pruning: Mutex::new(Vec::new()),
            prune_turn: Arc::new(tokio::sync::Mutex::new(())),
            route_bases: Mutex::new(Vec::new()),
        })))
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The app's own mailer, used while no service is saved in the dashboard.
    pub fn app_mailer(&self) -> Option<&AppMailer> {
        self.0.app_mailer.as_ref()
    }

    /// The mail services Settings offers and saves, in their usual order: every one, unless
    /// `mail_services` names fewer.
    pub fn mail_services(&self) -> Vec<&'static Service> {
        self.0.mail_services.clone().unwrap_or_else(|| SERVICES.iter().collect())
    }

    /// The store.
    pub fn store(&self) -> &SqlStore {
        &self.0.store
    }

    /// The clock's time, in epoch milliseconds.
    pub fn now(&self) -> i64 {
        (self.0.clock)()
    }

    /// The fetcher everything that calls out goes through.
    pub fn fetcher(&self) -> &SharedFetcher {
        &self.0.fetcher
    }

    /// Whether a connected install may be on this machine, at http://localhost or http://127.0.0.1.
    pub fn local_installs(&self) -> bool {
        self.0.local_installs
    }

    /// What stands in for DNS, when the options gave one.
    pub(crate) fn lookup(&self) -> Option<&Lookup> {
        self.0.lookup.as_ref()
    }

    /// A request to another install, through the fetcher, only to a public address (or this machine,
    /// with `local_installs`), and with no redirect followed.
    pub(crate) async fn fetch_install(
        &self,
        url: &str,
        mut init: FetchInit,
    ) -> Result<Response, crate::http::FetchError> {
        // No install streams an answer into memory without end: past the most one may weigh, the fetch fails.
        init.max_bytes.get_or_insert(INSTALL_MAX_BYTES);
        crate::safefetch::install_fetch(&*self.0.fetcher, url, init, self.0.local_installs, self.lookup()).await
    }

    /// Whether sites are managed in the dashboard.
    pub fn managed_sites(&self) -> bool {
        self.0.managed_sites
    }

    /// The secret the keys in the database are sealed with, if any.
    pub fn secret(&self) -> Option<&str> {
        self.0.secret.as_deref()
    }

    /// Where links on the app's own domain are served, such as "/go".
    pub fn link_path(&self) -> &str {
        &self.0.link_path
    }

    /// Gathers planner statistics again if the events have outgrown them, at most once an hour, so an app
    /// that never runs the scheduled check still reads its reports with statistics that fit its data.
    pub async fn freshen_statistics(&self) {
        {
            let mut state = self.state();
            if self.now() - state.freshened_at < 3_600_000 {
                return;
            }
            state.freshened_at = self.now();
        }
        self.0.store.optimize(true).await;
    }

    /// Creates tables and records the configured sites. Runs once.
    pub async fn init(&self) -> Result<(), Error> {
        let mut ready = self.0.ready.lock().await;
        if *ready {
            return Ok(());
        }
        let store = &self.0.store;
        store.migrate().await?;
        // A database that never had its statistics gathered gets them now, before any report is read.
        store.optimize(true).await;
        if self.0.managed_sites {
            let sites = store.sites().await?;
            self.state().configured = sites;
            self.load_remotes().await?;
        }
        let configured = self.state().configured.clone();
        for site in &configured {
            store.upsert_site(site, self.now()).await?;
        }
        let overrides = store.site_overrides().await?;
        self.state().overrides = overrides;
        // A process starting with a timezone set in code is the newest word on it: if the code changed it,
        // the days built in the old one are cleared here, once, and never by a process still running.
        for site in self.sites() {
            if self.is_remote(&site.id) {
                continue;
            }
            let stored = store.setting(&format!("rollup-zone:{}", site.id)).await?;
            let zone = stored.and_then(|s| js::parse(&s).ok()).map(|v| js::str_or_empty(v.get("zone")));
            match zone {
                None => {
                    let value = obj_zone(&site.timezone, 0);
                    store.set_setting(&format!("rollup-zone:{}", site.id), Some(&value)).await?;
                }
                Some(zone) if zone != site.timezone => {
                    self.zone_changed(&site.id, &site.timezone).await?;
                }
                _ => {}
            }
        }
        *ready = true;
        self.0.initialized.store(true, Ordering::Release);
        Ok(())
    }

    /// Whether init() finished within `wait`; false while it is still waiting, such as on another process
    /// creating the tables, and it then goes on for later requests. Its errors are given back.
    async fn ready_within(&self, wait: std::time::Duration) -> Result<bool, Error> {
        if self.0.initialized.load(Ordering::Acquire) {
            return Ok(true);
        }
        // Run on its own, so giving up the wait does not stop it part way, and one run for every hit that
        // arrives meanwhile: while another process holds the tables for minutes, hits each starting their own
        // would queue up behind it without end.
        let mut running = {
            let mut starting = self.0.starting.lock().unwrap_or_else(|e| e.into_inner());
            match &*starting {
                Some(running) => running.clone(),
                None => {
                    let (done, running) = tokio::sync::watch::channel(None);
                    *starting = Some(running.clone());
                    let rl = self.clone();
                    tokio::spawn(async move {
                        let result = rl.init().await;
                        // Forgotten before it is told, so a run that failed is tried again by the next hit.
                        *rl.0.starting.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        let _ = done.send(Some(result));
                    });
                    running
                }
            }
        };
        match tokio::time::timeout(wait, running.wait_for(Option::is_some)).await {
            Ok(Ok(done)) => done.clone().unwrap_or(Ok(())).map(|()| true),
            Ok(Err(stopped)) => Err(Error::Other(format!("Runlight: {stopped}"))),
            Err(_) => Ok(false),
        }
    }

    /// The sites, with any settings changed in the dashboard applied.
    pub fn sites(&self) -> Vec<SiteRow> {
        let state = self.state();
        state
            .configured
            .iter()
            .map(|site| {
                let mut site = site.clone();
                if let Some(o) = state.overrides.get(&site.id) {
                    if let Some(Value::String(name)) = o.get("name") {
                        site.name = name.clone();
                    }
                    if let Some(Value::String(tz)) = o.get("timezone") {
                        site.timezone = tz.clone();
                    }
                }
                site
            })
            .collect()
    }

    /// The configured sites, without dashboard changes.
    pub(crate) fn configured(&self) -> Vec<SiteRow> {
        self.state().configured.clone()
    }

    /// Checks a list of hostnames for a managed site: at least one, each a domain, none taken.
    fn hostnames_for(&self, input: Option<&Value>, except: Option<&str>) -> Result<Vec<String>, Error> {
        let list: Vec<String> = match input {
            Some(Value::Array(a)) => a.iter().map(js::js_string).collect(),
            other => {
                let text = js::str_or_empty(other);
                crate::re::uni_re!(r"[\t\n\x{0B}\f\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF},]+")
                    .split(&text)
                    .map(str::to_string)
                    .collect()
            }
        };
        let mut hostnames: Vec<String> = Vec::new();
        for h in list {
            let h = js::trim(&h).to_string();
            let h = crate::re::replace_first(js_re!(r"^https?://"), &h, "");
            let h = crate::re::replace_first(js_re!(r"[/:][\s\S]*$"), &h, "");
            let h = strip_www(&h);
            if !h.is_empty() && !hostnames.contains(&h) {
                hostnames.push(h);
            }
        }
        if hostnames.is_empty() {
            return Err(Error::settings("Add the site's domain, like example.com", "site_domain_needed", &[]));
        }
        let configured = self.configured();
        for host in &hostnames {
            if !is_domain(host) && host != "localhost" {
                return Err(Error::settings(
                    format!("\"{host}\" is not a domain name"),
                    "site_domain_invalid",
                    &[("host", host)],
                ));
            }
            if let Some(owner) = configured.iter().find(|s| Some(s.id.as_str()) != except && s.hostnames.contains(host))
            {
                return Err(Error::settings(
                    format!("{host} already belongs to {}", owner.name),
                    "site_domain_taken",
                    &[("host", host), ("site", &owner.name)],
                ));
            }
        }
        Ok(hostnames)
    }

    async fn load_remotes(&self) -> Result<(), Error> {
        let mut remotes = Vec::new();
        for (key, value) in self.0.store.settings_starting_with("remote:").await? {
            if let Some(opened) = crate::mail::secret::unseal(&value, self.0.secret.as_deref())
                && let Ok(v) = js::parse(&opened)
            {
                remotes.push((key["remote:".len()..].to_string(), Remote::from_value(&v)));
            }
        }
        self.state().remotes = remotes;
        Ok(())
    }

    /// Whether a site is counted by another install.
    pub fn is_remote(&self, id: &str) -> bool {
        self.state().remotes.iter().any(|(k, _)| k == id)
    }

    /// The install a site is read from, when it is counted elsewhere.
    pub fn remote(&self, id: &str) -> Option<Remote> {
        self.state().remotes.iter().find(|(k, _)| k == id).map(|(_, r)| r.clone())
    }

    /// When a connected install's site last had a visit, asked at most once a minute.
    pub async fn remote_last_seen(&self, id: &str) -> Option<f64> {
        self.remote_info(id).await.and_then(|i| i.last_seen)
    }

    /// What a connected install says about its site, asked at most once a minute.
    pub async fn remote_info(&self, id: &str) -> Option<RemoteInfo> {
        let remote = self.remote(id)?;
        let cached = self.state().remote_seen.get(id).cloned();
        if let Some((at, info)) = &cached
            && self.now() - at < 60_000
        {
            return Some(info.clone());
        }
        let mut info = RemoteInfo {
            last_seen: cached.as_ref().and_then(|c| c.1.last_seen),
            retention_months: None,
            privacy_signals: None,
            vitals: None,
            connection: "unreachable",
        };
        let init = FetchInit::default()
            .header("authorization", format!("Bearer {}", remote.token))
            .timeout(8000)
            .max_bytes(REMOTE_MAX_BYTES);
        if let Ok(answer) = self.fetch_install(&format!("{}/api/sites", remote.url), init).await {
            if answer.status == 401 || answer.status == 403 {
                info.connection = "refused";
            }
            if let Ok(body) = answer.json_body()
                && let Some(there) = body.get("sites").and_then(Value::as_array).and_then(|a| {
                    a.iter().find(|s| {
                        js::str_or_empty(s.get("id")) == remote.site && s.get("id").is_some_and(Value::is_string)
                    })
                })
            {
                info = RemoteInfo {
                    last_seen: there.get("lastSeen").and_then(Value::as_f64),
                    retention_months: Some(there.get("retentionMonths").and_then(Value::as_f64)),
                    privacy_signals: there.get("privacySignals").map(|v| *v == Value::Bool(true)),
                    vitals: there.get("vitals").map(|v| *v == Value::Bool(true)),
                    connection: "ok",
                };
            }
        }
        self.state().remote_seen.insert(id.to_string(), (self.now(), info.clone()));
        Some(info)
    }

    /// Forgets what a connected install said, after a change made through it.
    pub fn forget_remote_info(&self, id: &str) {
        self.state().remote_seen.remove(id);
    }

    /// Asks a connected install to delete the token this server holds for it. A failure leaves it listed there.
    async fn revoke_remote_token(&self, remote: &Remote) {
        let init =
            FetchInit::method("DELETE").header("authorization", format!("Bearer {}", remote.token)).timeout(5000);
        let _ = self.fetch_install(&format!("{}/api/token", remote.url), init).await;
    }

    async fn seal(&self, value: &str) -> String {
        crate::mail::secret::seal(value, self.0.secret.as_deref())
    }

    /// Connects a site counted by another Runlight (an app's own install) so this server shows it too.
    async fn add_remote_site(&self, input: &Value, name: Option<&Value>) -> Result<SiteRow, Error> {
        let url = js::trim(&js::str_or_empty(input.get("url"))).trim_end_matches('/').to_string();
        if !crate::safefetch::install_address(&url, self.0.local_installs) {
            return Err(Error::settings(
                "Enter the install's address, like https://example.com/runlight",
                "connect_url",
                &[],
            ));
        }
        let token = js::trim(&js::str_or_empty(input.get("token"))).to_string();
        if token.is_empty() {
            return Err(Error::settings("Enter an API token from that install", "install_token", &[]));
        }
        let auth = format!("Bearer {token}");
        let answer = match self
            .fetch_install(
                &format!("{url}/api/sites"),
                FetchInit::default().header("authorization", &auth).timeout(10_000).max_bytes(REMOTE_MAX_BYTES),
            )
            .await
        {
            Ok(a) => a,
            Err(crate::http::FetchError::TooLong(_)) => Response::status(200),
            Err(_) => {
                let host = Url::parse(&url).map(|u| u.host()).unwrap_or_default();
                return Err(Error::settings(format!("Could not reach {url}"), "unreachable", &[("host", &host)]));
            }
        };
        if answer.status == 401 || answer.status == 403 {
            return Err(Error::settings("That install refused the token", "install_refused", &[]));
        }
        let body = answer.json_body().ok();
        let sites: Vec<Value> =
            body.as_ref().and_then(|b| b.get("sites")).and_then(Value::as_array).cloned().unwrap_or_default();
        if !answer.ok() || sites.is_empty() {
            return Err(Error::settings(
                format!("{url} did not answer like a Runlight install"),
                "connect_not_runlight",
                &[("url", &url)],
            ));
        }
        // What the token may do there; an install from before manage tokens has no /api/token and reads only.
        let mut scope = "read".to_string();
        let mut token_site = String::new();
        if let Ok(about) = self
            .fetch_install(
                &format!("{url}/api/token"),
                FetchInit::default().header("authorization", &auth).timeout(10_000).max_bytes(REMOTE_MAX_BYTES),
            )
            .await
            && about.ok()
            && let Ok(info) = about.json_body()
        {
            if info.get("scope").and_then(Value::as_str) == Some("manage") {
                scope = "manage".into();
            }
            token_site = js::str_or_empty(info.get("site"));
        }
        let wanted = if token_site.is_empty() { input.get("site").cloned() } else { Some(Value::String(token_site)) };
        let there = sites.iter().find(|s| match (&wanted, s.get("id")) {
            (Some(w), Some(id)) => w == id,
            (None, None) => true,
            _ => false,
        });
        let there = there.unwrap_or(&sites[0]).clone();
        // Checked before anything is saved: a site there has an id and a name, as text.
        let named = matches!(there.get("id"), Some(Value::String(id)) if !id.is_empty() && js::len16(id) <= 64)
            && there.get("name").is_some_and(Value::is_string);
        if !named {
            return Err(Error::settings(
                format!("{url} did not answer like a Runlight install"),
                "connect_not_runlight",
                &[("url", &url)],
            ));
        }
        // An install's answer is read as given: a site without a list of hostnames has none.
        let hostnames: Vec<String> = there
            .get("hostnames")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|h| h.as_str().filter(|h| !h.is_empty()).map(str::to_string)).collect())
            .unwrap_or_default();
        let there_id = js::str_or_empty(there.get("id"));
        // Connecting the same site again (to allow changes, or with a new token) updates it in place.
        let known: Vec<(String, Remote)> = self.state().remotes.clone();
        for (existing, k) in known {
            if k.url == url && k.site == there_id {
                let updated = Remote {
                    token: token.clone(),
                    scope: Some(scope.clone()),
                    hostnames: hostnames.clone(),
                    ..k.clone()
                };
                if k.token != token {
                    self.revoke_remote_token(&k).await;
                }
                let sealed = self.seal(&updated.to_value().to_json()).await;
                self.0.store.set_setting(&format!("remote:{existing}"), Some(&sealed)).await?;
                {
                    let mut state = self.state();
                    if let Some(slot) = state.remotes.iter_mut().find(|(id, _)| *id == existing) {
                        slot.1 = updated;
                    }
                    state.remote_seen.remove(&existing);
                }
                return self.site(Some(&existing)).ok_or_else(|| Error::Range("Unknown site".into()));
            }
        }
        let host_source =
            hostnames.first().cloned().unwrap_or_else(|| Url::parse(&url).map(|u| u.host()).unwrap_or_default());
        let host = crate::re::replace_all(js_re!(r"(?i)[^a-z0-9._-]"), &host_source, "-");
        let host = crate::re::replace_first(js_re!(r"(?i)^[^a-z0-9]+"), &host, "").to_lowercase();
        let host = if host.is_empty() { "site".to_string() } else { host };
        let stem = js::head16(&host, 56);
        let mut id = stem.clone();
        let mut n = 2;
        while self.configured().iter().any(|s| s.id == id) {
            id = format!("{stem}-{n}");
            n += 1;
        }
        let given = js::head16(js::trim(&js::str_or_empty(name)), 80);
        let theirs = js::head16(js::trim(&js::str_or_empty(there.get("name"))), 80);
        let site_name = if !given.is_empty() {
            given
        } else if !theirs.is_empty() {
            theirs
        } else {
            host.clone()
        };
        let tz = js::str_or_empty(there.get("timezone"));
        // No hostnames: tracker hits never land on a site that is counted elsewhere.
        let site = SiteRow {
            id: id.clone(),
            name: site_name,
            hostnames: vec![],
            timezone: if is_timezone(&tz) { tz } else { "UTC".into() },
        };
        let remote = Remote { url, token, site: there_id, hostnames, scope: Some(scope) };
        self.0.store.upsert_site(&site, self.now()).await?;
        let sealed = self.seal(&remote.to_value().to_json()).await;
        self.0.store.set_setting(&format!("remote:{id}"), Some(&sealed)).await?;
        let mut state = self.state();
        state.remotes.push((id, remote));
        state.configured.push(site.clone());
        state.configured.sort_by(|a, b| locale_compare(&a.name, &b.name));
        Ok(site)
    }

    /// Adds a site, when sites are managed in the dashboard: one counted here, or one connected from another install.
    pub async fn add_site(&self, input: &Value) -> Result<SiteRow, Error> {
        self.init().await?;
        if !self.0.managed_sites {
            return Err(Error::settings("Sites are set in code", "sites_in_code", &[]));
        }
        if let Some(remote) = input.get("remote")
            && js::truthy(remote)
            && (remote.is_object() || remote.is_array())
        {
            return self.add_remote_site(remote, input.get("name")).await;
        }
        let hostnames = self.hostnames_for(input.get("hostnames"), None)?;
        let given = js::trim(&js::str_or_empty(input.get("name"))).to_string();
        let name = if given.is_empty() { hostnames[0].clone() } else { given };
        if js::len16(&name) > 80 {
            return Err(Error::settings("A site name is 1 to 80 characters", "site_name", &[]));
        }
        let timezone = input.get("timezone").filter(|v| !v.is_null()).map_or_else(|| "UTC".to_string(), js::js_string);
        if !is_timezone(&timezone) {
            return Err(Error::settings(
                format!("Unknown timezone \"{timezone}\""),
                "unknown_timezone",
                &[("timezone", &timezone)],
            ));
        }
        let stem = js::head16(&crate::re::replace_all(js_re!(r"[^a-z0-9._-]"), &hostnames[0], "-"), 56);
        let mut id = stem.clone();
        let mut n = 2;
        while self.configured().iter().any(|s| s.id == id) {
            id = format!("{stem}-{n}");
            n += 1;
        }
        let site = SiteRow { id, name, hostnames, timezone };
        self.0.store.upsert_site(&site, self.now()).await?;
        let mut state = self.state();
        state.configured.push(site.clone());
        state.configured.sort_by(|a, b| locale_compare(&a.name, &b.name));
        Ok(site)
    }

    /// Deletes a site and everything recorded for it, when sites are managed in the dashboard.
    pub async fn delete_site(&self, id: &str) -> Result<(), Error> {
        self.init().await?;
        if !self.0.managed_sites {
            return Err(Error::settings("Sites are set in code", "sites_in_code", &[]));
        }
        if !self.configured().iter().any(|s| s.id == id) {
            return Err(Error::settings("Unknown site", "unknown_site", &[]));
        }
        let store = &self.0.store;
        store.delete_site(id).await?;
        for key in ["retention", "signals", "vitals", "observe-key", "rollup-zone", "orphans-swept"] {
            store.set_setting(&format!("{key}:{id}"), None).await?;
        }
        // A site made again with the same id starts its Umami import from the beginning.
        for (key, _) in store.settings_starting_with(&format!("import:umami-visits:{id}:")).await? {
            store.set_setting(&key, None).await?;
        }
        // A connected install keeps its own data; only the connection goes, and its token there with it.
        if let Some(remote) = self.remote(id) {
            self.revoke_remote_token(&remote).await;
            self.state().remotes.retain(|(k, _)| k != id);
            store.set_setting(&format!("remote:{id}"), None).await?;
        }
        let mut state = self.state();
        state.configured.retain(|s| s.id != id);
        state.overrides.remove(id);
        state.signals.remove(id);
        state.vitals.remove(id);
        Ok(())
    }

    /// Changes a site's name, timezone, retention, or (when managed) hostnames from the dashboard. Every
    /// field is checked before anything changes, and pruning starts only once the change is saved.
    pub async fn update_site(&self, id: &str, patch: &Value) -> Result<SiteRow, Error> {
        self.init().await?;
        let Some(current) = self.configured().into_iter().find(|s| s.id == id) else {
            return Err(Error::settings("Unknown site", "unknown_site", &[]));
        };
        let name_of = |v: &Value| -> Result<String, Error> {
            let name = js::trim(&js::js_string(v)).to_string();
            if name.is_empty() || js::len16(&name) > 80 {
                return Err(Error::settings("A site name is 1 to 80 characters", "site_name", &[]));
            }
            Ok(name)
        };
        let zone_of = |v: &Value| -> Result<String, Error> {
            let tz = js::js_string(v);
            if !is_timezone(&tz) {
                return Err(Error::settings(
                    format!("Unknown timezone \"{tz}\""),
                    "unknown_timezone",
                    &[("timezone", &tz)],
                ));
            }
            Ok(tz)
        };
        let name = patch.get("name").map(name_of).transpose()?;
        let timezone = patch.get("timezone").map(zone_of).transpose()?;
        let hostnames = match patch.get("hostnames") {
            Some(hostnames) if self.0.managed_sites && !self.is_remote(id) => {
                Some(self.hostnames_for(Some(hostnames), Some(id))?)
            }
            _ => None,
        };
        let retention = match patch.get("retentionMonths") {
            Some(r) => {
                let months = if r.is_null() { None } else { Some(js::js_number(r)) };
                let months = months.map(|n| if n.fract() == 0.0 { n as i64 } else { -1 });
                self.check_retention(id, months)?;
                Some(months)
            }
            None => None,
        };
        let signals = match patch.get("privacySignals") {
            Some(on) => Some(self.check_privacy_signals(id, on)?),
            None => None,
        };
        let vitals = match patch.get("vitals") {
            Some(on) => Some(self.check_vitals(id, on)?),
            None => None,
        };
        if let Some(tz) = &timezone
            && Some(tz.clone()) != self.site(Some(id)).map(|s| s.timezone)
        {
            self.zone_changed(id, tz).await?;
        }
        if self.0.managed_sites {
            let mut next = current.clone();
            if let Some(name) = name {
                next.name = name;
            }
            if let Some(tz) = timezone {
                next.timezone = tz;
            }
            if let Some(hostnames) = hostnames {
                next.hostnames = hostnames;
            }
            self.0.store.upsert_site(&next, self.now()).await?;
            let mut state = self.state();
            if let Some(slot) = state.configured.iter_mut().find(|s| s.id == id) {
                *slot = next;
            }
        } else {
            let mut next = self.state().overrides.get(id).cloned().unwrap_or_default();
            if let Some(name) = name {
                next.set("name", name);
            }
            if let Some(tz) = timezone {
                next.set("timezone", tz);
            }
            self.0.store.set_site_overrides(id, &next).await?;
            self.state().overrides.insert(id.to_string(), next);
        }
        if let Some(months) = retention {
            self.set_retention(id, months).await?;
        }
        if let Some(on) = signals {
            self.set_privacy_signals(id, on).await?;
        }
        if let Some(on) = vitals {
            self.set_vitals(id, on).await?;
        }
        self.site(Some(id)).ok_or_else(|| Error::Range("Unknown site".into()))
    }

    /// Whether a site measures Core Web Vitals. Off unless it is turned on: its tracker then has the code that
    /// measures them built in, which makes it a little larger (see the build's trackerVitalsBytes).
    pub async fn vitals(&self, site: &str) -> Result<bool, Error> {
        Ok(self.0.store.setting(&format!("vitals:{site}")).await?.as_deref() == Some("1"))
    }

    fn check_vitals(&self, site: &str, on: &Value) -> Result<bool, Error> {
        if self.site(Some(site)).is_none() || self.is_remote(site) {
            return Err(Error::settings("Unknown site", "unknown_site", &[]));
        }
        on.as_bool().ok_or_else(|| Error::settings("vitals is true or false", "vitals_bad", &[]))
    }

    /// Turns a site's Core Web Vitals on or off.
    pub async fn set_vitals(&self, site: &str, on: bool) -> Result<(), Error> {
        self.check_vitals(site, &Value::Bool(on))?;
        self.0.store.set_setting(&format!("vitals:{site}"), on.then_some("1")).await?;
        self.state().vitals.remove(site);
        Ok(())
    }

    /// The setting as vitals hits read it, kept for half a minute so each costs no query.
    async fn measures_vitals(&self, site: &str) -> Result<bool, Error> {
        let now = self.now();
        if let Some((at, on)) = self.state().vitals.get(site)
            && now - at < 30_000
        {
            return Ok(*on);
        }
        let on = self.vitals(site).await?;
        self.state().vitals.insert(site.to_string(), (now, on));
        Ok(on)
    }

    /// Whether a site drops hits from browsers that ask not to be tracked, with Do Not Track (`DNT: 1`) or
    /// Global Privacy Control (`Sec-GPC: 1`). Off unless it is turned on; the tracker's data-dnt stands down
    /// in such a browser before it sends anything, and this catches every other hit.
    pub async fn privacy_signals(&self, site: &str) -> Result<bool, Error> {
        Ok(self.0.store.setting(&format!("signals:{site}")).await?.as_deref() == Some("1"))
    }

    fn check_privacy_signals(&self, site: &str, on: &Value) -> Result<bool, Error> {
        if self.site(Some(site)).is_none() || self.is_remote(site) {
            return Err(Error::settings("Unknown site", "unknown_site", &[]));
        }
        on.as_bool().ok_or_else(|| Error::settings("privacySignals is true or false", "privacy_signals_bad", &[]))
    }

    /// Turns a site's privacy signals setting on or off.
    pub async fn set_privacy_signals(&self, site: &str, on: bool) -> Result<(), Error> {
        self.check_privacy_signals(site, &Value::Bool(on))?;
        self.0.store.set_setting(&format!("signals:{site}"), on.then_some("1")).await?;
        self.state().signals.remove(site);
        Ok(())
    }

    /// The setting as tracker hits read it, kept for half a minute so a hit asking not to be tracked costs no query.
    async fn honours_signals(&self, site: &str) -> Result<bool, Error> {
        let now = self.now();
        if let Some((at, on)) = self.state().signals.get(site)
            && now - at < 30_000
        {
            return Ok(*on);
        }
        let on = self.privacy_signals(site).await?;
        self.state().signals.insert(site.to_string(), (now, on));
        Ok(on)
    }

    /// How many months of visits a site keeps, or `None` to keep everything (the default).
    pub async fn retention(&self, site: &str) -> Result<Option<i64>, Error> {
        let value = self.0.store.setting(&format!("retention:{site}")).await?;
        let n = value.map_or(0.0, |v| js::text_number(&v));
        Ok(RETENTION_MONTHS.iter().find(|m| **m as f64 == n).copied())
    }

    /// Sets how many months of visits a site keeps; the deleting runs after the answer.
    pub async fn set_retention(&self, site: &str, months: Option<i64>) -> Result<(), Error> {
        self.check_retention(site, months)?;
        self.0.store.set_setting(&format!("retention:{site}"), months.map(|m| m.to_string()).as_deref()).await?;
        // Deleting a long history takes a while, so it runs in pieces after the answer, with tracking going on between them.
        self.prune_later(Some(site.to_string()));
        Ok(())
    }

    fn check_retention(&self, site: &str, months: Option<i64>) -> Result<(), Error> {
        if self.site(Some(site)).is_none() || self.is_remote(site) {
            return Err(Error::settings("Unknown site", "unknown_site", &[]));
        }
        if let Some(m) = months
            && !RETENTION_MONTHS.contains(&m)
        {
            return Err(Error::settings(
                "Keep visits for 6, 12, 24, 36, 60 months, or forever",
                "retention_bad",
                &[("months", "6, 12, 24, 36, 60")],
            ));
        }
        Ok(())
    }

    fn prune_later(&self, only: Option<String>) {
        let rl = self.clone();
        let turn = self.0.prune_turn.clone();
        let handle = tokio::spawn(async move {
            let _turn = turn.lock().await;
            if let Err(error) = rl.apply_retention(only.as_deref()).await {
                eprintln!("Runlight: could not apply retention {error}");
            }
        });
        self.0.pruning.lock().unwrap_or_else(|e| e.into_inner()).push(handle);
    }

    /// Runs work after the answer, such as an email that must not slow a sign-in down. `idle()` waits for it.
    pub fn later<F>(&self, work: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let handle = tokio::spawn(work);
        self.0.pruning.lock().unwrap_or_else(|e| e.into_inner()).push(handle);
    }

    /// Waits for retention work still running; the scheduled check and tests wait for it.
    pub async fn idle(&self) {
        loop {
            let handles: Vec<_> = std::mem::take(&mut *self.0.pruning.lock().unwrap_or_else(|e| e.into_inner()));
            if handles.is_empty() {
                return;
            }
            for h in handles {
                let _ = h.await;
            }
        }
    }

    /// Days are the site's local days, so a new timezone clears the built ones.
    async fn zone_changed(&self, id: &str, timezone: &str) -> Result<i64, Error> {
        let since = self.now();
        self.0.store.clear_rollups(id, None, None).await?;
        self.0.store.set_setting(&format!("rollup-zone:{id}"), Some(&obj_zone(timezone, since))).await?;
        Ok(since)
    }

    /// Since when a site's days may be built: 0 for always, or when its timezone last changed. `None`
    /// when this process holds a different timezone than the one on record.
    async fn rollup_since(&self, site: &SiteRow) -> Result<Option<i64>, Error> {
        let key = format!("rollup-zone:{}", site.id);
        let Some(stored) = self.0.store.setting(&key).await? else {
            self.0.store.set_setting(&key, Some(&obj_zone(&site.timezone, 0))).await?;
            return Ok(Some(0));
        };
        let zone = js::parse(&stored).unwrap_or(Value::Null);
        Ok((js::str_or_empty(zone.get("zone")) == site.timezone).then(|| js::to_i64(js::opt_number(zone.get("since")))))
    }

    /// Adds up each site's finished days, so long ranges read a row a day instead of every visit.
    pub async fn build_rollups(&self) -> Result<usize, Error> {
        let store = &self.0.store;
        // Days rolled up by an earlier way of counting are cleared once, and built again below.
        if store.setting("rollup-version").await?.as_deref() != Some(ROLLUP_VERSION) {
            for site in self.sites() {
                store.clear_rollups(&site.id, None, None).await?;
            }
            store.set_setting("rollup-version", Some(ROLLUP_VERSION)).await?;
        }
        let mut built = 0;
        let now = self.now();
        for site in self.sites() {
            if self.is_remote(&site.id) {
                continue;
            }
            let Some(first) = store.first_seen(&site.id).await? else { continue };
            let cutoff = self.retention_cutoff(&site.id).await?.unwrap_or(0);
            let Some(since) = self.rollup_since(&site).await? else { continue };
            let done = store.rollup_days(&site.id).await?;
            let today = local_date(now, &site.timezone);
            let batch = if store.db().metered() { METERED_ROLLUP_BATCH } else { ROLLUP_BATCH };
            let oldest = local_date(first.max(cutoff), &site.timezone);
            let mut made = 0;
            // Newest first, so recent ranges speed up before a long history is done.
            let mut day = add_days(&today, -1);
            while day >= oldest && made < batch {
                if !done.contains(&day) {
                    let start = start_of(&day, &site.timezone, 0);
                    let end = start_of(&add_days(&day, 1), &site.timezone, 0);
                    if start < since {
                        break;
                    }
                    if !(now < end + ROLLUP_DELAY_MS || start < cutoff) {
                        match store.build_rollup_day(&site.id, &day, start, end).await {
                            Ok(()) => made += 1,
                            // Another process building the same day at once loses nothing: the day is there either way.
                            Err(error) => {
                                if !store.rollup_days(&site.id).await?.contains(&day) {
                                    eprintln!("Runlight: could not add up {day} for {} {error}", site.id);
                                }
                            }
                        }
                        tokio::task::yield_now().await;
                    }
                }
                day = add_days(&day, -1);
            }
            built += made;
        }
        Ok(built)
    }

    /// The oldest moment a site keeps visits from, or `None` when it keeps everything.
    pub async fn retention_cutoff(&self, site: &str) -> Result<Option<i64>, Error> {
        let Some(months) = self.retention(site).await? else { return Ok(None) };
        Ok(Some(minus_months(self.now(), months)))
    }

    /// Deletes visits older than each site's retention allows. Cheap when there is nothing to delete.
    async fn apply_retention(&self, only: Option<&str>) -> Result<(), Error> {
        let store = &self.0.store;
        for site in self.sites() {
            if only.is_some_and(|o| o != site.id) || self.is_remote(&site.id) {
                continue;
            }
            let Some(cutoff) = self.retention_cutoff(&site.id).await? else { continue };
            store.drop_before(&site.id, cutoff).await?;
            // Earlier versions let an event join its visit days late, so retention could leave such an event
            // behind once its visit was gone. They are swept once.
            let key = format!("orphans-swept:{}", site.id);
            if store.setting(&key).await?.is_none_or(|v| v.is_empty()) {
                store.drop_orphans(&site.id, cutoff, self.now()).await?;
                store.set_setting(&key, Some("1")).await?;
            }
        }
        Ok(())
    }

    /// A site by id, or the first site when no id is given.
    pub fn site(&self, id: Option<&str>) -> Option<SiteRow> {
        let sites = self.sites();
        match id.filter(|i| !i.is_empty()) {
            None => sites.into_iter().next(),
            Some(id) => sites.into_iter().find(|s| s.id == id),
        }
    }

    /// The site a page belongs to, or `None` if it belongs to none.
    pub fn site_for(&self, hostname: &str, id: Option<&str>) -> Option<SiteRow> {
        let host = strip_www(hostname);
        let id = id.filter(|i| !i.is_empty());
        // A site counted by another install never takes hits here.
        let remotes: Vec<String> = self.state().remotes.iter().map(|(k, _)| k.clone()).collect();
        let sites = self.sites();
        if !remotes.is_empty() {
            let local: Vec<SiteRow> = sites.into_iter().filter(|s| !remotes.contains(&s.id)).collect();
            if let Some(id) = id
                && remotes.iter().any(|r| r == id)
            {
                return None;
            }
            return site_among(&local, &host, id);
        }
        site_among(&sites, &host, id)
    }

    /// A test from a developer's own machine while a site is being set up.
    async fn setup_site(&self, hostname: &str, id: Option<&str>) -> Result<Option<SiteRow>, Error> {
        let lower = hostname.to_lowercase();
        let host = lower.trim_start_matches('[').trim_end_matches(']');
        let host = {
            // `replace(/^\[|\]$/g, "")`: one bracket at each end at most.
            let mut h = lower.as_str();
            if let Some(rest) = h.strip_prefix('[') {
                h = rest;
            }
            if let Some(rest) = h.strip_suffix(']') {
                h = rest;
            }
            let _ = host;
            h.to_string()
        };
        if !(host == "localhost"
            || host == "127.0.0.1"
            || host == "::1"
            || test(js_re!(r"\.(localhost|local|test)$"), &host))
        {
            return Ok(None);
        }
        let site = match id.filter(|i| !i.is_empty()) {
            Some(id) => self.site(Some(id)),
            None => {
                let sites = self.sites();
                if sites.len() == 1 { sites.into_iter().next() } else { None }
            }
        };
        let Some(site) = site else { return Ok(None) };
        if self.is_remote(&site.id) {
            return Ok(None);
        }
        Ok(self.0.store.last_seen(&site.id).await?.is_none().then_some(site))
    }

    /// The visitor's address, for the daily visitor hash and the rate limit.
    pub fn client_ip(&self, request: &Request) -> String {
        if !self.trusts(request) {
            return request.remote_address.clone();
        }
        let h = &request.headers;
        let last = |name: &str| -> Option<String> {
            let value = h.get(name)?;
            value.split(',').map(|x| js::trim(x).to_string()).rfind(|x| !x.is_empty())
        };
        let forwarded = match &self.0.trust_proxy {
            TrustProxy::Off => None,
            TrustProxy::On => {
                last("x-forwarded-for").or_else(|| h.get("x-real-ip")).or_else(|| h.get("cf-connecting-ip"))
            }
            TrustProxy::Header(name) if name == "x-forwarded-for" => last("x-forwarded-for"),
            TrustProxy::Header(name) => h.get(name),
        };
        if let Some(f) = forwarded
            && !js::trim(&f).is_empty()
        {
            return bare_address(js::trim(&f));
        }
        request.remote_address.clone()
    }

    /// Whether a request's forwarding headers count. Left at its default, trust_proxy believes them only on a
    /// connection from this computer or a private network, or one whose address the app did not pass on (a
    /// hosting platform's function), since a client reaching the server straight from the internet could write
    /// them itself. With no address passed on, they count on a hosting platform and outside production.
    fn trusts(&self, request: &Request) -> bool {
        if self.0.trust_proxy == TrustProxy::Off {
            return false;
        }
        if !self.0.trust_private {
            return true;
        }
        let h = &request.headers;
        if request.remote_address.is_empty() {
            if self.0.trust_unaddressed {
                return true;
            }
            // Said once: nothing says where this request came from, so it could have come straight from the internet.
            if self.0.warn_unaddressed.load(Ordering::Relaxed)
                && (h.has("x-forwarded-for") || h.has("x-real-ip") || h.has("cf-connecting-ip"))
                && self.0.warn_unaddressed.swap(false, Ordering::Relaxed)
            {
                eprintln!(
                    "Runlight: a request came with forwarding headers and no connection address, so the headers are not believed: in production, a client that reaches this server straight from the internet could write them itself and choose its own address. Behind a proxy of your own (nginx, Caddy, a load balancer), set trust_proxy to Some(TrustProxy::On) or to the header it sets, or pass the connection's address as the request's remote_address. Until then every visitor with the same browser counts as one."
                );
            }
            return false;
        }
        if !public_address(&request.remote_address) {
            return true;
        }
        // Said once: a CDN that connects from public addresses needs trust_proxy set, or its visitors all look alike.
        if self.0.warn_direct.load(Ordering::Relaxed)
            && (h.has("x-forwarded-for") || h.has("x-real-ip") || h.has("cf-connecting-ip"))
            && self.0.warn_direct.swap(false, Ordering::Relaxed)
        {
            self.0.direct_warnings.fetch_add(1, Ordering::Relaxed);
            eprintln!(
                "Runlight: a request came from a public address with forwarding headers, which are not believed by default, since a client could write them itself and choose its own address. Behind a CDN that connects from public addresses, such as Cloudflare in front of this server, set trust_proxy to the header it sets (Some(TrustProxy::Header(\"cf-connecting-ip\".into()))) or to Some(TrustProxy::On)."
            );
        }
        false
    }

    /// How many times the warning about forwarding headers from a public address went unbelieved was given, for tests.
    #[doc(hidden)]
    pub fn direct_warnings(&self) -> u32 {
        self.0.direct_warnings.load(Ordering::Relaxed)
    }

    /// The day and yesterday's salt kept in memory for a timezone, for tests.
    #[doc(hidden)]
    pub fn cached_salts(&self, timezone: &str) -> Option<(String, Option<String>)> {
        self.state().salts.get(timezone).map(|(day, _, yesterday)| (day.clone(), yesterday.clone()))
    }

    /// Today's salt in a site's timezone and, if it still exists, yesterday's.
    async fn current_salts(&self, now: i64, timezone: &str) -> Result<(String, Option<String>), Error> {
        let day = local_date(now, timezone);
        if let Some((d, today, yesterday)) = self.state().salts.get(timezone).cloned()
            && d == day
        {
            return Ok((today, yesterday));
        }
        let today = self.0.store.salt(&day, &random_salt()).await?;
        let yesterday = self.0.store.salt_if_exists(&add_days(&day, -1)).await?;
        // Kept before old salts go, so dropping yesterday's from the store drops it from here too.
        self.state().salts.insert(timezone.to_string(), (day, today.clone(), yesterday.clone()));
        if let Err(error) = self.drop_old_salts(now).await {
            self.state().salts.remove(timezone);
            return Err(error);
        }
        // What is cached now, without yesterday's when that went.
        Ok(self.state().salts.get(timezone).map(|(_, t, y)| (t.clone(), y.clone())).unwrap_or((today, yesterday)))
    }

    /// Deletes every salt no visit can still use. A day's salt counts visitors while it is that day in a
    /// site's timezone, and after midnight only while a visit that began that day there is still going, since
    /// it carries on under the visitor it began with. So a salt lasts its day and the visits that run past it.
    async fn drop_old_salts(&self, now: i64) -> Result<(), Error> {
        let mut zones: Vec<(String, Vec<String>)> = Vec::new();
        for site in self.sites() {
            match zones.iter_mut().find(|(z, _)| *z == site.timezone) {
                Some((_, ids)) => ids.push(site.id),
                None => zones.push((site.timezone, vec![site.id])),
            }
        }
        if zones.is_empty() {
            return Ok(());
        }
        let mut needed: Vec<String> = Vec::new();
        for (timezone, sites) in &zones {
            let today = local_date(now, timezone);
            if !needed.contains(&today) {
                needed.push(today.clone());
            }
            let yesterday = add_days(&today, -1);
            let open = self
                .0
                .store
                .visit_open(
                    sites,
                    start_of(&yesterday, timezone, 0),
                    start_of(&today, timezone, 0),
                    now - SESSION_IDLE_MS,
                )
                .await?;
            if open {
                if !needed.contains(&yesterday) {
                    needed.push(yesterday);
                }
            } else if let Some(cached) = self.state().salts.get_mut(timezone)
                && cached.0 == today
            {
                // Nor is it kept here: no visit is left for it to find.
                cached.2 = None;
            }
        }
        self.0.store.drop_salts_except(&needed).await?;
        Ok(())
    }

    /// The host a proxy says the request was for, read only when proxy headers are trusted.
    pub(crate) fn forwarded_host(&self, request: &Request) -> Option<String> {
        if self.trusts(request) { request.headers.get("x-forwarded-host") } else { None }
    }

    /// Handles one tracker request. Always `Ok`: bad input is dropped quietly, and a hit the store could not
    /// take is logged, since analytics must never break the app it counts for. (It answers a `Result` only
    /// because it always has.)
    pub async fn collect(&self, request: &Request) -> Result<(), Error> {
        if let Err(error) = self.take(request).await {
            eprintln!("Runlight: could not record an event {error}");
        }
        Ok(())
    }

    async fn take(&self, request: &Request) -> Result<(), Error> {
        let length = request.headers.get("content-length").map_or(0.0, |l| js::text_number(&l));
        if length > MAX_BODY as f64 {
            return Ok(());
        }
        // Read no more than a tracker hit can be, whatever the length header says.
        if request.body.len() > MAX_BODY {
            return Ok(());
        }
        let text = request.text();
        let Some(payload) = parse_payload(&text) else { return Ok(()) };
        let ua = request.headers.get("user-agent").unwrap_or_default();
        if ai_agent(&ua).is_some() || is_bot(&ua) {
            return Ok(());
        }
        if let Some(limit) = &self.0.limit
            && !limit.allow(&self.client_ip(request), self.now())
        {
            return Ok(());
        }
        // While another process creates or upgrades the tables (an index on a big table takes a while), a hit
        // waits a moment at most and is then dropped, rather than holding its request until that is done.
        if !self.ready_within(TRACKER_WAIT).await? {
            return Ok(());
        }
        // A database too busy to take the hit right now gets it a little later, at the time it arrived.
        let now = self.now();
        let mut attempt = 1;
        let mut done = Progress::default();
        loop {
            match self.record(&payload, request, now, &mut done).await {
                Err(error) if attempt < 3 && busy(&error) => {
                    tokio::time::sleep(std::time::Duration::from_millis(500 * attempt)).await;
                    attempt += 1;
                }
                other => return other,
            }
        }
    }

    async fn record(&self, payload: &Payload, request: &Request, now: i64, done: &mut Progress) -> Result<(), Error> {
        // Managed sites load from the database in init(), so it must come first.
        self.init().await?;
        let hostname = payload.url.hostname();
        let site = match self.site_for(&hostname, Some(&payload.site)) {
            Some(s) => s,
            None => match self.setup_site(&hostname, Some(&payload.site)).await? {
                Some(s) => s,
                None => return Ok(()),
            },
        };
        // A browser that asks not to be tracked, on a site that honours it, is dropped like a bot.
        if asks_not_to_track(request) && self.honours_signals(&site.id).await? {
            return Ok(());
        }
        if payload.kind == "engagement" {
            return self.engagement(&site, payload, now, done).await;
        }
        if payload.kind == "vitals" {
            return self.record_vitals(&site, payload, now).await;
        }
        let store = &self.0.store;
        let page = parse_page(&payload.url);
        let mut session: Option<(String, String)> = done.session.clone();
        let mut reopen = true;
        if payload.kind == "event"
            && !payload.pageview_id.is_empty()
            && let Some(pageview) = store.pageview(&site.id, &payload.pageview_id).await?
            && now - pageview.started_at < EVENT_TAIL_MS
        {
            // An event joins its page's visit unless that visit began longer ago than reports look for its rows.
            session.get_or_insert_with(|| (pageview.session.clone(), pageview.visitor.clone()));
            // A visit idle past the 30 minutes stays ended: the event counts in it without reopening it.
            reopen = now - pageview.last_at <= SESSION_IDLE_MS;
            if now - pageview.started_at > 3_600_000 {
                store.touched_old_visit(&site.id, pageview.started_at, now - ROLLUP_DELAY_MS + 3_600_000).await?;
            }
        }
        let (id, visitor) = match session {
            Some(s) => s,
            None => {
                let screen = match (payload.screen_width, payload.screen_height) {
                    (Some(w), Some(h)) if w != 0 && h != 0 => format!("{w}x{h}"),
                    _ => String::new(),
                };
                self.session_for(
                    &site,
                    request,
                    &page,
                    &payload.referrer,
                    now,
                    payload.screen_width.map(|w| w as f64),
                    &screen,
                    &payload.language,
                )
                .await?
            }
        };
        done.session = Some((id.clone(), visitor.clone()));
        if !done.touched {
            store.touch_session(&id, now, payload.kind, &page.path, reopen).await?;
            done.touched = true;
        }
        store
            .insert_event(&EventRow {
                site: site.id.clone(),
                ts: now,
                kind: payload.kind.into(),
                visitor,
                session: id,
                pageview: payload.pageview_id.clone(),
                path: page.path.clone(),
                hostname: page.hostname.clone(),
                title: if payload.kind == "pageview" { payload.title.clone() } else { String::new() },
                name: if payload.kind == "event" { payload.name.clone() } else { String::new() },
                props: payload.props.clone(),
                engaged_ms: 0,
                scroll: None,
                link: String::new(),
            })
            .await?;
        Ok(())
    }

    /// The visitor's open session on a site, or a new one attributed to this request. Shared by
    /// tracker hits and short link clicks. Gives its id and visitor.
    #[allow(clippy::too_many_arguments)]
    async fn session_for(
        &self,
        site: &SiteRow,
        request: &Request,
        page: &Page,
        referrer: &str,
        now: i64,
        screen_width: Option<f64>,
        screen: &str,
        language: &str,
    ) -> Result<(String, String), Error> {
        let ua = request.headers.get("user-agent").unwrap_or_default();
        let ip = self.client_ip(request);
        let (today_salt, yesterday_salt) = self.current_salts(now, &site.timezone).await?;
        let today = visitor_hash(&today_salt, &site.id, &ip, &ua);
        let mut candidates = vec![today.clone()];
        if let Some(y) = yesterday_salt {
            candidates.push(visitor_hash(&y, &site.id, &ip, &ua));
        }
        // One visitor's requests often arrive together (a pageview and the event right after it). Taking
        // turns per visitor means only the first opens a session and the rest find it.
        let _turn = self.0.turns.take(&format!("{}:{today}", site.id)).await;
        async {
            let store = &self.0.store;
            if let Some(open) = store.open_session(&site.id, &candidates, now - SESSION_IDLE_MS).await? {
                return Ok(open);
            }
            let id = new_id();
            let attribution = attribute(page, referrer, &site.hostnames);
            let parsed = parse_client(
                &ua,
                &ClientHints {
                    brands: request.headers.get("sec-ch-ua"),
                    mobile: request.headers.get("sec-ch-ua-mobile"),
                    platform: request.headers.get("sec-ch-ua-platform"),
                },
                screen_width,
            );
            let location = locate(&request.headers, &ip, self.0.geo.as_ref(), self.trusts(request)).await;
            store
                .insert_session(&SessionRow {
                    id: id.clone(),
                    site: site.id.clone(),
                    visitor: today.clone(),
                    started_at: now,
                    hostname: page.hostname.clone(),
                    referrer_host: attribution.referrer_host,
                    referrer_path: attribution.referrer_path,
                    source: attribution.source,
                    channel: attribution.channel.into(),
                    utm_source: page.utm.source.clone(),
                    utm_medium: page.utm.medium.clone(),
                    utm_campaign: page.utm.campaign.clone(),
                    utm_term: page.utm.term.clone(),
                    utm_content: page.utm.content.clone(),
                    country: location.country,
                    region: location.region,
                    city: location.city,
                    browser: parsed.browser,
                    browser_version: parsed.browser_version,
                    os: parsed.os,
                    os_version: parsed.os_version,
                    device: parsed.device.into(),
                    screen: screen.into(),
                    language: language.into(),
                })
                .await?;
            // Another process may have opened this visitor's visit at the same moment: both go on with the earlier.
            Ok::<(String, String), Error>(
                store.settle_open_session(&site.id, &candidates, now - SESSION_IDLE_MS, (id, today.clone())).await?,
            )
        }
        .await
    }

    /// The link domains, read at most every 30 seconds.
    ///
    /// Middleware asks this for every request the app gets, so a database that is down must not hold them all
    /// up: one request at a time does the reading, for a few seconds at most, and after a failure the domains
    /// last read stand (none, when there were none), and the database is left alone for a few seconds more.
    async fn link_domain_set(&self) -> Result<HashSet<String>, Error> {
        let now = self.now();
        let known = {
            let state = self.state();
            if let Some((at, domains)) = &state.link_domains
                && now - at < 30_000
            {
                return Ok(domains.clone());
            }
            let known = state.link_domains.as_ref().map(|(_, domains)| domains.clone());
            if state.link_domains_failed.is_some_and(|at| at.elapsed() < LINK_DOMAINS_RETRY) {
                return Ok(known.unwrap_or_default());
            }
            known
        };
        // While one request reads them, the others go on with what was last read, when anything was.
        let _turn = match (self.0.link_domains_turn.try_lock(), &known) {
            (Ok(turn), _) => turn,
            (Err(_), Some(known)) => return Ok(known.clone()),
            (Err(_), None) => {
                let turn = self.0.link_domains_turn.lock().await;
                let state = self.state();
                if let Some((_, domains)) = &state.link_domains {
                    return Ok(domains.clone());
                }
                if state.link_domains_failed.is_some_and(|at| at.elapsed() < LINK_DOMAINS_RETRY) {
                    return Ok(HashSet::new());
                }
                drop(state);
                turn
            }
        };
        let read = async {
            if !self.ready_within(LINK_DOMAINS_WAIT).await? {
                return Err(Error::Other("Runlight: the database took too long to answer for the link domains".into()));
            }
            match tokio::time::timeout(LINK_DOMAINS_WAIT, self.0.store.link_domains()).await {
                Ok(rows) => Ok(rows?.into_iter().map(|(d, _)| d).collect::<HashSet<String>>()),
                Err(_) => {
                    Err(Error::Other("Runlight: the database took too long to answer for the link domains".into()))
                }
            }
        };
        match read.await {
            Ok(domains) => {
                let mut state = self.state();
                state.link_domains = Some((now, domains.clone()));
                state.link_domains_failed = None;
                Ok(domains)
            }
            Err(error) => {
                self.state().link_domains_failed = Some(std::time::Instant::now());
                eprintln!("Runlight: could not read the link domains {error}");
                Ok(known.unwrap_or_default())
            }
        }
    }

    /// Clears the cached link domains after one is added or removed.
    pub fn forget_link_domains(&self) {
        let mut state = self.state();
        state.link_domains = None;
        state.link_domains_failed = None;
    }

    /// Handles `{link_path}/{slug}` on the app's own domain.
    pub async fn link_response(&self, request: &Request) -> Result<Response, Error> {
        let path = request.parsed_url().pathname();
        let prefix = format!("{}/", self.0.link_path);
        let slug = match path.strip_prefix(&prefix) {
            // A slug with broken escapes is one no link has.
            Some(rest) => decode_uri_component(rest).unwrap_or_default(),
            None => String::new(),
        };
        let found =
            if !slug.is_empty() && !slug.contains('/') { self.redirect(request, &slug, "").await? } else { None };
        Ok(found.unwrap_or_else(not_found))
    }

    /// For middleware: when a request arrives on a link domain added in Settings (such as
    /// t.example.com), answers `/{slug}` there with the redirect, and anything else with a 404. `None`
    /// for every other host, so the app carries on as normal, and for the dashboard's own paths.
    pub async fn link_domain_response(&self, request: &Request) -> Result<Option<Response>, Error> {
        let url = request.parsed_url();
        // A forwarded host only counts behind a proxy that sets it; otherwise any client could pick one.
        let given = self.forwarded_host(request).or_else(|| request.headers.get("host")).unwrap_or_else(|| url.host());
        let first = js::trim(given.split(',').next().unwrap_or("")).to_string();
        let host = strip_www(first.split(':').next().unwrap_or(""));
        if !self.link_domain_set().await?.contains(&host) {
            return Ok(None);
        }
        let pathname = url.pathname();
        // Lets the dashboard confirm that requests to this domain reach Runlight.
        if pathname == LINK_DOMAIN_CHECK {
            return Ok(Some(Response::new(
                crate::obj! { "runlight" => true, "domain" => host }.to_json(),
                200,
                Headers::new().with("content-type", "application/json").with("cache-control", "no-store"),
            )));
        }
        let bases = {
            let b = self.0.route_bases.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if b.is_empty() { vec!["/runlight".to_string()] } else { b }
        };
        for base in bases {
            if base != "/" && (pathname == base || pathname.starts_with(&format!("{base}/"))) {
                return Ok(None);
            }
        }
        let slug = decode_uri_component(&pathname[1.min(pathname.len())..]).unwrap_or_default();
        let found =
            if !slug.is_empty() && !slug.contains('/') { self.redirect(request, &slug, &host).await? } else { None };
        Ok(Some(found.unwrap_or_else(not_found)))
    }

    /// Answers a request for a short link: a redirect to its destination, with the click recorded like
    /// a visit but kept out of visitor and pageview counts. `None` when no link fits.
    pub async fn redirect(&self, request: &Request, slug: &str, domain: &str) -> Result<Option<Response>, Error> {
        self.init().await?;
        let url = request.parsed_url();
        let given = self.forwarded_host(request).or_else(|| request.headers.get("host")).unwrap_or_else(|| url.host());
        let host = strip_www(given.split(':').next().unwrap_or(""));
        let Some(link) = self.0.store.link_by_slug(slug).await? else { return Ok(None) };
        // The app's own link path answers for every link; a link domain answers only for its own links.
        if !domain.is_empty() && link.domain != domain {
            return Ok(None);
        }
        let site = self.site(Some(&link.site)).or_else(|| self.sites().into_iter().next());
        let ua = request.headers.get("user-agent").unwrap_or_default();
        if let Some(site) = site
            && ai_agent(&ua).is_none()
            && !is_bot(&ua)
            && request.method == "GET"
            // Past the tracker's limit for one address a click still redirects, and is not counted.
            && self.0.limit.as_ref().is_none_or(|limit| limit.allow(&self.client_ip(request), self.now()))
        {
            let recorded = async {
                let now = self.now();
                let accept = request.headers.get("accept-language").unwrap_or_default();
                let first = accept.split(',').next().unwrap_or("").split(';').next().unwrap_or("");
                let language = js::head16(js::trim(first), 35);
                let referer = request.headers.get("referer").unwrap_or_default();
                let (id, visitor) =
                    self.session_for(&site, request, &parse_page(&url), &referer, now, None, "", &language).await?;
                let pathname = url.pathname();
                self.0.store.touch_session(&id, now, "click", &pathname, true).await?;
                self.0
                    .store
                    .insert_event(&EventRow {
                        site: site.id.clone(),
                        ts: now,
                        kind: "click".into(),
                        visitor,
                        session: id,
                        pageview: String::new(),
                        path: js::head16(&pathname, 1000),
                        hostname: host.clone(),
                        title: String::new(),
                        name: link.slug.clone(),
                        props: None,
                        engaged_ms: 0,
                        scroll: None,
                        link: link.id.clone(),
                    })
                    .await?;
                Ok::<(), Error>(())
            }
            .await;
            // A failed count must never break the redirect.
            if let Err(error) = recorded {
                eprintln!("Runlight: could not record a link click {error}");
            }
        }
        Ok(Some(Response::new(
            Vec::new(),
            302,
            Headers::new()
                .with("location", &link.url)
                .with("cache-control", "no-store")
                .with("referrer-policy", "no-referrer-when-downgrade"),
        )))
    }

    async fn engagement(&self, site: &SiteRow, payload: &Payload, now: i64, done: &mut Progress) -> Result<(), Error> {
        if payload.engaged_ms <= 0 {
            return Ok(());
        }
        let store = &self.0.store;
        let Some(pageview) = store.pageview(&site.id, &payload.pageview_id).await? else { return Ok(()) };
        // Reports look for a visit's rows only so long after it began, so later time on it is let go.
        if now - pageview.started_at >= EVENT_TAIL_MS {
            return Ok(());
        }
        if !done.engaged {
            store.add_engagement(&pageview.session, payload.engaged_ms).await?;
            done.engaged = true;
        }
        // Only a visit that began more than an hour ago can belong to a day that is already added up.
        if now - pageview.started_at > 3_600_000 {
            store.touched_old_visit(&site.id, pageview.started_at, now - ROLLUP_DELAY_MS + 3_600_000).await?;
        }
        store
            .insert_event(&EventRow {
                site: site.id.clone(),
                ts: now,
                kind: "engagement".into(),
                visitor: pageview.visitor,
                session: pageview.session,
                pageview: payload.pageview_id.clone(),
                path: pageview.path,
                hostname: pageview.hostname,
                title: String::new(),
                name: String::new(),
                props: None,
                engaged_ms: payload.engaged_ms,
                scroll: payload.scroll,
                link: String::new(),
            })
            .await?;
        Ok(())
    }

    /// Records a page's Core Web Vitals, on a site that measures them, against the pageview they were measured on.
    /// One that names no pageview Runlight recorded, or one from a visit too old for reports to look at, is let go.
    async fn record_vitals(&self, site: &SiteRow, payload: &Payload, now: i64) -> Result<(), Error> {
        let Some(vitals) = payload.vitals else { return Ok(()) };
        if !self.measures_vitals(&site.id).await? {
            return Ok(());
        }
        let store = &self.0.store;
        let Some(pageview) = store.pageview(&site.id, &payload.pageview_id).await? else { return Ok(()) };
        if now - pageview.started_at >= EVENT_TAIL_MS {
            return Ok(());
        }
        // At the page load's own time, however late the report came, so a page load counts on the day it happened.
        store
            .insert_vitals(&VitalsRow {
                site: site.id.clone(),
                ts: pageview.ts,
                session: pageview.session,
                pageview: payload.pageview_id.clone(),
                path: pageview.path,
                vitals,
            })
            .await?;
        Ok(())
    }

    /// Records a request from a known AI agent. Call it from middleware for every page request; it
    /// ignores everything else and never fails. `at` is when a log reader saw the page served.
    ///
    /// The request's address (its remote address, or a trusted proxy header, as for tracker hits) is
    /// checked against the list the agent's company publishes and then dropped: only "verified",
    /// "mismatch", or "" is kept with the fetch.
    pub async fn observe(&self, request: &Request, at: Option<f64>) -> bool {
        self.observe_with(request, at, None).await
    }

    /// [`Runlight::observe`] for a fetch a log reader or plugin reports, with the address the agent's
    /// request came from (`agent_ip`), which is checked in place of the request's own and then dropped.
    pub async fn observe_with(&self, request: &Request, at: Option<f64>, agent_ip: Option<&str>) -> bool {
        self.observe_as(request, at, agent_ip, None).await
    }

    /// [`Runlight::observe_with`] with the user agent as text (`user_agent`), which stands in for the
    /// request's header when given: a log reader gives it this way, since a logged one may not be fit for a
    /// header.
    pub async fn observe_as(
        &self,
        request: &Request,
        at: Option<f64>,
        agent_ip: Option<&str>,
        user_agent: Option<&str>,
    ) -> bool {
        match self.observe_inner(request, at, agent_ip, user_agent).await {
            Ok(done) => done,
            Err(error) => {
                // Analytics must never break the page it watches, but a failure should still be seen.
                eprintln!("Runlight: could not record an AI agent fetch {error}");
                false
            }
        }
    }

    async fn observe_inner(
        &self,
        request: &Request,
        at: Option<f64>,
        agent_ip: Option<&str>,
        user_agent: Option<&str>,
    ) -> Result<bool, Error> {
        if request.method != "GET" {
            return Ok(false);
        }
        let ua = match user_agent {
            Some(ua) => ua.to_string(),
            None => request.headers.get("user-agent").unwrap_or_default(),
        };
        let Some(agent) = ai_agent(&ua) else { return Ok(false) };
        let Some(url) = Url::parse(&request.url) else { return Err(Error::Other("TypeError: Invalid URL".into())) };
        // Pages, not their assets.
        let pathname = url.pathname();
        if let Some(ext) = crate::re::group(js_re!(r"(?i)\.([a-z0-9]+)$"), &pathname, 1)
            && !["html", "htm", "md", "txt", "php"].contains(&ext.to_lowercase().as_str())
        {
            return Ok(false);
        }
        let given =
            self.forwarded_host(request).or_else(|| request.headers.get("host")).unwrap_or_else(|| url.hostname());
        // The first name a proxy gives, without its port.
        let host = js::trim(given.split(',').next().unwrap_or("")).split(':').next().unwrap_or("").to_string();
        self.init().await?;
        let Some(site) = self.site_for(&host, None) else { return Ok(false) };
        // A fetch seen as it happens is limited per address, as tracker hits are; a log reader's report is not.
        if agent_ip.is_none()
            && let Some(limit) = &self.0.fetch_limit
            && !limit.allow(&self.client_ip(request), self.now())
        {
            return Ok(false);
        }
        // A log reader sends when the page was served. Older than a week is dropped; ahead of now counts as now.
        let now = self.now();
        if let Some(at) = at
            && at.is_finite()
            && at < (now - 7 * 86_400_000) as f64
        {
            return Ok(false);
        }
        let ts = match at {
            Some(at) if at.is_finite() && at <= now as f64 => at.floor() as i64,
            _ => now,
        };
        let mut props = Object::new();
        props.set("company", agent.company);
        props.set("kind", agent.kind);
        // A fetch keeps the result of the address check in title: "verified", "mismatch", or "" when
        // there was nothing to check against. The address itself is not kept.
        let ip = match agent_ip {
            Some(ip) => ip.to_string(),
            None => self.client_ip(request),
        };
        let lists = self.0.agent_ranges.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let title = check_agent(agent, &ip, &lists).to_string();
        self.0
            .store
            .insert_event(&EventRow {
                site: site.id,
                ts,
                kind: "fetch".into(),
                visitor: String::new(),
                session: String::new(),
                pageview: String::new(),
                path: js::head16(&pathname, 1000),
                hostname: strip_www(&host),
                title,
                name: agent.name.into(),
                props: Some(props),
                engaged_ms: 0,
                scroll: None,
                link: String::new(),
            })
            .await?;
        Ok(true)
    }

    /// Scheduled upkeep, safe to run every minute: salts, retention, rollups, and the email reports
    /// that are due. Also rereads sites and their dashboard settings, so a change made by another
    /// process sharing the database shows up here too.
    pub async fn check(&self) -> Result<Value, Error> {
        // A check still running when the next is due is waited for, never run twice at once.
        let _turn = self.0.checking.lock().await;
        self.init().await?;
        let store = &self.0.store;
        if self.0.managed_sites {
            let sites = store.sites().await?;
            self.state().configured = sites;
            self.load_remotes().await?;
        }
        // A name or timezone changed in the dashboard by another process reaches this one too.
        let overrides = store.site_overrides().await?;
        {
            let mut state = self.state();
            state.overrides = overrides;
        }
        self.refresh_agent_ranges().await;
        self.state().salts.clear();
        let mut zones: Vec<String> = Vec::new();
        for site in self.sites() {
            if !zones.contains(&site.timezone) {
                zones.push(site.timezone);
            }
        }
        for zone in zones {
            self.current_salts(self.now(), &zone).await?;
        }
        self.drop_old_salts(self.now()).await?;
        self.idle().await;
        {
            let _turn = self.0.prune_turn.lock().await;
            self.apply_retention(None).await?;
        }
        let due = {
            let mut state = self.state();
            let due = self.now() - state.optimized_at >= 86_400_000;
            if due {
                state.optimized_at = self.now();
            }
            due
        };
        if due {
            store.optimize(false).await;
        } else {
            // Between the daily runs, a large import or a busy first day still gets statistics that fit it.
            store.optimize(true).await;
        }
        self.build_rollups().await?;
        let reports = self.send_reports().await?;
        Ok(crate::obj! { "ok" => true, "reports" => crate::obj! { "sent" => reports.0, "failed" => reports.1 } })
    }
}

impl Runlight {
    /// Uses the agents' address lists downloaded by any process sharing this database, and downloads them
    /// again when update_agent_ranges is on and the last try was a day ago or more. A list that cannot be
    /// fetched or read keeps the copy it replaces; a failed day is not retried until the next day.
    async fn refresh_agent_ranges(&self) {
        if let Err(error) = self.refresh_agent_ranges_inner().await {
            eprintln!("Runlight: could not update the AI agents' address lists {error}");
        }
    }

    async fn refresh_agent_ranges_inner(&self) -> Result<(), Error> {
        let store = &self.0.store;
        let stored = store.setting("agent-ranges").await?;
        // What was saved: when, the lists that still read as lists, in their saved order, and when each was
        // downloaded (`fetched`; a copy saved before that was kept has only `at`, for all of them).
        let mut saved: Option<(f64, Object, Object)> = None;
        if let Some(stored) = stored.filter(|s| !s.is_empty())
            && let Ok(parsed) = js::parse(&stored)
            && !parsed.is_null()
        {
            let at = js::opt_number(parsed.get("at"));
            let at = if at.is_nan() { 0.0 } else { at };
            let mut lists = Object::new();
            let mut fetched = Object::new();
            let entries: Vec<(String, Value)> = match parsed.get("lists") {
                Some(Value::Object(o)) => o.iter().map(|(k, v)| (k.to_string(), v.clone())).collect(),
                Some(Value::Array(a)) => a.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect(),
                _ => Vec::new(),
            };
            let kept = parsed.get("fetched").filter(|f| js::truthy(f));
            for (url, list) in entries {
                let Some(prefixes) = read_stored_list(&list) else { continue };
                lists.set(url.clone(), Value::Array(prefixes.into_iter().map(Value::from).collect()));
                let when = kept.and_then(|f| f.get(&url)).map_or(f64::NAN, js::js_number);
                let when = if when.is_nan() || when == 0.0 { if kept.is_some() { 0.0 } else { at } } else { when };
                fetched.set(url, when);
            }
            saved = Some((at, lists, fetched));
        }
        let now = self.now();
        if self.0.update_agent_ranges
            && saved.as_ref().is_none_or(|(at, _, _)| now as f64 - at >= AGENT_RANGES_EVERY_MS)
        {
            let (mut lists, mut fetched) = saved.map(|(_, lists, fetched)| (lists, fetched)).unwrap_or_default();
            for url in &AGENT_RANGES.urls {
                if let Some(fresh) = download_range_list(&*self.0.fetcher, url, 15_000).await {
                    lists.set(url.clone(), Value::Array(fresh.into_iter().map(Value::from).collect()));
                    fetched.set(url.clone(), self.now());
                }
            }
            let now = self.now();
            store
                .set_setting(
                    "agent-ranges",
                    Some(
                        &crate::obj! { "at" => now, "lists" => lists.clone(), "fetched" => fetched.clone() }.to_json(),
                    ),
                )
                .await?;
            saved = Some((now as f64, lists, fetched));
        }
        // A downloaded list stands in for the one that came with this version only while it is the newer of the two.
        let shipped = crate::importers::http::date_parse(&AGENT_RANGES.fetched_at);
        let shipped = if shipped.is_nan() { 0.0 } else { shipped };
        let mut in_use: RangeLists = (*AGENT_RANGES.lists).clone();
        if let Some((_, lists, fetched)) = saved {
            for (url, list) in lists.iter() {
                if js::opt_number(fetched.get(url)) >= shipped {
                    let prefixes = list.as_array().map(|a| a.iter().map(js::js_string).collect()).unwrap_or_default();
                    in_use.insert(url.to_string(), Arc::new(RangeList::new(prefixes)));
                }
            }
        }
        *self.0.agent_ranges.lock().unwrap_or_else(|e| e.into_inner()) = Arc::new(in_use);
        Ok(())
    }
}

/// How often the scheduled check downloads the agents' address lists, when update_agent_ranges is on.
const AGENT_RANGES_EVERY_MS: f64 = 86_400_000.0;

fn obj_zone(zone: &str, since: i64) -> String {
    crate::obj! { "zone" => zone, "since" => since }.to_json()
}

fn site_among(sites: &[SiteRow], host: &str, id: Option<&str>) -> Option<SiteRow> {
    if let Some(id) = id {
        let site = sites.iter().find(|s| s.id == id)?;
        return (site.hostnames.is_empty() || site.hostnames.iter().any(|h| h == host)).then(|| site.clone());
    }
    if sites.len() == 1 {
        let only = &sites[0];
        return (only.hostnames.is_empty() || only.hostnames.iter().any(|h| h == host)).then(|| only.clone());
    }
    sites.iter().find(|s| s.hostnames.iter().any(|h| h == host)).cloned()
}

/// A domain name, such as go.example.com.
pub fn is_domain(host: &str) -> bool {
    let len = host.chars().count();
    (1..=253).contains(&len) && test(js_re!(r"^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$"), host)
}

/// `new Date(now)` moved `months` back with `setUTCMonth`, which lets the day overflow into the next month.
fn minus_months(now: i64, months: i64) -> i64 {
    let days = now.div_euclid(86_400_000);
    let rest = now.rem_euclid(86_400_000);
    let (y, m, d) = js::civil_from_days(days);
    // Six months before August 31st is February 28th (or 29th), not March 2nd: the day is kept within its month.
    let last = js::date_utc(y, m - 1 - months + 1, 0, 0, 0, 0, 0).div_euclid(86_400_000);
    let (_, _, last_day) = js::civil_from_days(last);
    js::date_utc(y, m - 1 - months, d.min(last_day), 0, 0, 0, 0) + rest
}

/// A forwarded address without its port: "203.0.113.7:51234" (as Azure App Service sends) and
/// "[2001:db8::1]:443" are the address alone.
fn bare_address(value: &str) -> String {
    if let Some(inside) = crate::re::group(js_re!(r"^\[([^\]]*)\](?::\d+)?$"), value, 1) {
        return inside;
    }
    if test(js_re!(r"^\d{1,3}(?:\.\d{1,3}){3}:\d+$"), value) {
        return value[..value.rfind(':').unwrap_or(value.len())].to_string();
    }
    value.to_string()
}

/// Whether this runs on a hosting platform that puts its own proxy in front of every request, so forwarding
/// headers are its own.
fn hosting_platform() -> bool {
    [
        "VERCEL",
        "NETLIFY",
        "CF_PAGES",
        "AWS_LAMBDA_FUNCTION_NAME",
        "K_SERVICE",
        "WEBSITE_SITE_NAME",
        "FLY_APP_NAME",
        "RENDER",
        "RAILWAY_ENVIRONMENT",
        "DENO_DEPLOYMENT_ID",
        "DYNO",
    ]
    .iter()
    .any(|name| env_value(name).is_some())
}

fn not_found() -> Response {
    Response::new("Not found", 404, Headers::new().with("content-type", "text/plain; charset=utf-8"))
}

/// True for a database that could not take a statement just now and may a moment later.
fn busy(error: &Error) -> bool {
    test(
        js_re!(
            r"(?i)timeout exceeded when trying to connect|connection timeout|no MySQL connection was free|SQLITE_BUSY|database is locked"
        ),
        error.message(),
    )
}

#[cfg(test)]
mod tests {
    use super::short_warning;

    #[test]
    fn a_secret_or_token_short_enough_to_guess_is_warned_about_by_its_length_alone() {
        assert_eq!(short_warning("secret", Some(&"s".repeat(32))), None, "32 characters is long enough");
        assert_eq!(short_warning("token", None), None);
        assert_eq!(short_warning("token", Some("")), None);
        let secret = short_warning("secret", Some(&"s".repeat(31))).unwrap();
        assert!(secret.contains("the secret is only 31 characters long"), "{secret}");
        let token = short_warning("token", Some("short")).unwrap();
        assert!(token.contains("the token is only 5 characters long"), "{token}");
        for line in [&secret, &token] {
            assert!(line.contains("openssl rand -hex 32"));
            assert!(!line.contains("short") && !line.contains(&"s".repeat(31)), "never the value itself");
        }
    }
}
