//! Sign in with Runlight, as the apps for iPhone and Mac use it, and manage tokens for every site, on SQLite in
//! memory: an app's sign-in acts as the owner where there are no accounts, and as the person who allowed it where
//! there are, for as long as that person's sessions would last.

#![cfg(feature = "sqlite")]

use runlight::http::{Request, Response, SearchParams, Url};
use runlight::js::{self, Object, Value};
use runlight::routes::Access;
use runlight::store::SiteRow;
use runlight::{Routes, RoutesOptions, Runlight, RunlightOptions, TokenOption, obj};

/// Where a native app is sent back to: its own scheme, named for a domain it owns, as RFC 8252 describes.
const APP: &str = "sh.runlight.mac:/oauth";
const PASSWORD: &str = "a long password";

fn req(method: &str, path: &str) -> Request {
    Request::new(method, format!("https://example.com{path}"))
}

/// A request as whoever `auth` is: a header's name and value, a cookie or a bearer.
fn with(request: Request, auth: &(String, String)) -> Request {
    request.header(&auth.0, &auth.1)
}

fn form(path: &str, fields: &[(&str, &str)]) -> Request {
    req("POST", path)
        .header("content-type", "application/x-www-form-urlencoded")
        .body(SearchParams::from_pairs(fields.iter().copied()).to_string())
}

fn cookie_of(response: &Response) -> (String, String) {
    let cookie =
        response.headers.get_set_cookie().first().map(|c| c.split(';').next().unwrap().to_string()).unwrap_or_default();
    assert!(!cookie.is_empty(), "a session: {} {}", response.status, response.text());
    ("cookie".into(), cookie)
}

fn bearer(token: &str) -> (String, String) {
    ("authorization".into(), format!("Bearer {token}"))
}

/// A request with a JSON body, or none, as whoever `auth` is.
async fn call(routes: &Routes, auth: &(String, String), method: &str, path: &str, body: Option<Value>) -> Response {
    let mut request = with(req(method, &format!("/runlight{path}")), auth).header("content-type", "application/json");
    if let Some(body) = body {
        request = request.body(body.to_json());
    }
    routes.handle(request).await
}

/// What Sign in with Runlight gave the app: its token, the consent page, and its scope.
struct SignedIn {
    token: String,
    consent: String,
    scope: String,
}

/// Signs an app in with Sign in with Runlight, as the iPhone app does, by whoever `auth` is.
async fn sign_in_app(routes: &Routes, auth: &(String, String)) -> SignedIn {
    let registered =
        routes
            .handle(req("POST", "/runlight/oauth/register").header("content-type", "application/json").body(
                obj! { "client_name" => "Runlight for iPhone", "redirect_uris" => runlight::arr![APP] }.to_json(),
            ))
            .await;
    assert_eq!(registered.status, 201, "a native app's own scheme can be registered: {}", registered.text());
    let client_id = js::str_or_empty(registered.json_body().unwrap().get("client_id"));
    let verifier = runlight::hash::random_id(32);
    let challenge = runlight::oauth::s256(&verifier);
    let params = SearchParams::from_pairs([
        ("response_type", "code"),
        ("client_id", client_id.as_str()),
        ("redirect_uri", APP),
        ("scope", "account"),
        ("state", "s"),
        ("code_challenge", challenge.as_str()),
        ("code_challenge_method", "S256"),
    ])
    .to_string();
    let page = routes.handle(with(req("GET", &format!("/runlight/oauth/authorize?{params}")), auth)).await;
    assert_eq!(page.status, 200, "the consent page: {}", page.text());
    let consent = page.text();
    let mut body = format!("{params}&decision=allow");
    if let Some((_, rest)) = consent.split_once("name=\"csrf\" value=\"") {
        let csrf = rest.split('"').next().unwrap_or_default();
        body.push_str(&format!("&{}", SearchParams::from_pairs([("csrf", csrf)])));
    }
    let allow = routes
        .handle(
            with(req("POST", "/runlight/oauth/authorize"), auth)
                .header("origin", "https://example.com")
                .header("content-type", "application/x-www-form-urlencoded")
                .body(body),
        )
        .await;
    let back = allow.headers.get("location").unwrap_or_default();
    assert!(back.starts_with(&format!("{APP}?")), "sent back to the app, not {back}: {}", allow.text());
    let code = Url::parse(&back).unwrap().search_params().get("code").unwrap().to_string();
    let swapped = routes
        .handle(form(
            "/runlight/oauth/token",
            &[
                ("grant_type", "authorization_code"),
                ("code", &code),
                ("client_id", &client_id),
                ("redirect_uri", APP),
                ("code_verifier", &verifier),
            ],
        ))
        .await;
    let answer = swapped.json_body().unwrap();
    SignedIn {
        token: js::str_or_empty(answer.get("access_token")),
        consent,
        scope: js::str_or_empty(answer.get("scope")),
    }
}

async fn runlight_on_sqlite(secret: Option<String>) -> Runlight {
    let store = runlight_sqlx::connect(":memory:").await.unwrap();
    store.migrate().await.unwrap();
    let mut options = RunlightOptions::new(store);
    options.managed_sites = true;
    options.secret = secret;
    Runlight::new(options).unwrap()
}

async fn add_site(rl: &Runlight, name: &str, host: &str) -> SiteRow {
    rl.add_site(&obj! { "name" => name, "hostnames" => runlight::arr![host] }).await.unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn an_app_signed_in_where_there_are_no_accounts_acts_as_the_owner_and_signs_itself_out() {
    let rl = runlight_on_sqlite(None).await;
    let routes =
        rl.routes(RoutesOptions { token: TokenOption::Given("secret".into()), ..RoutesOptions::default() }).unwrap();
    let site = add_site(&rl, "Blog", "blog.example").await;
    let SignedIn { token, consent, scope } = sign_in_app(&routes, &bearer("secret")).await;
    assert_eq!(scope, "account");
    assert!(
        consent.contains("Runlight for iPhone</strong> wants to sign in to this Runlight as its owner"),
        "{consent}"
    );
    assert!(
        consent.contains("sends you back to <strong>sh.runlight.mac</strong>"),
        "the page names the app it goes back to"
    );

    let app = bearer(&token);
    assert_eq!(
        call(&routes, &app, "GET", "/api/token", None).await.text(),
        r#"{"scope":"account","site":"","role":"owner"}"#
    );
    let renamed =
        call(&routes, &app, "PATCH", &format!("/api/sites/{}", site.id), Some(obj! { "name" => "The blog" })).await;
    assert_eq!(renamed.status, 200, "it changes what the owner can");
    let made = call(&routes, &app, "POST", "/api/tokens", Some(obj! { "name" => "A script", "site" => "" })).await;
    assert_eq!(made.status, 201, "including making tokens");
    assert_eq!(rl.site(Some(&site.id)).unwrap().name, "The blog");
    let listed = call(&routes, &bearer("secret"), "GET", "/api/tokens", None).await.json_body().unwrap();
    let shown = match listed.get("tokens") {
        Some(Value::Array(tokens)) => tokens.iter().any(|t| {
            t.get("scope").and_then(Value::as_str) == Some("account")
                && t.get("name").and_then(Value::as_str) == Some("Runlight for iPhone (OAuth)")
        }),
        _ => false,
    };
    assert!(shown, "it shows in Settings, MCP & API");

    assert_eq!(call(&routes, &app, "DELETE", "/api/token", None).await.status, 200);
    assert_eq!(call(&routes, &app, "GET", "/api/token", None).await.status, 401, "signed out");
    let again =
        call(&routes, &app, "PATCH", &format!("/api/sites/{}", site.id), Some(obj! { "name" => "Again" })).await;
    assert_eq!(again.status, 401);
}

/// An install with accounts and two sites, Alpha and Beta, its owner signed in.
struct Accounts {
    rl: Runlight,
    routes: Routes,
    owner: (String, String),
    alpha: SiteRow,
    beta: SiteRow,
}

async fn accounts() -> Accounts {
    let rl = runlight_on_sqlite(Some("k".repeat(64))).await;
    let routes = rl
        .routes(RoutesOptions {
            token: TokenOption::Given("app-token".into()),
            accounts: true,
            ..RoutesOptions::default()
        })
        .unwrap();
    let alpha = add_site(&rl, "Alpha", "alpha.example").await;
    let beta = add_site(&rl, "Beta", "beta.example").await;
    let set_up = routes
        .handle(form(
            "/runlight/setup",
            &[("code", "app-token"), ("email", "owner@example.com"), ("password", PASSWORD), ("again", PASSWORD)],
        ))
        .await;
    let owner = cookie_of(&set_up);
    Accounts { rl, routes, owner, alpha, beta }
}

impl Accounts {
    /// Someone invited with a role, to every site or to one, and signed in.
    async fn join(&self, email: &str, role: &str, site: Option<&str>) -> (String, String) {
        let ask = match site {
            Some(site) => Object::new().with("site", site),
            None => Object::new().with("allSites", true),
        };
        let ask = Value::Object(ask.with("email", email).with("role", role));
        let invited = call(&self.routes, &self.owner, "POST", "/api/people", Some(ask)).await;
        let link = js::str_or_empty(invited.json_body().unwrap().get("link"));
        let code = Url::parse(&link).unwrap().search_params().get("code").unwrap().to_string();
        let joined = self
            .routes
            .handle(form("/runlight/invite", &[("code", &code), ("password", PASSWORD), ("again", PASSWORD)]))
            .await;
        cookie_of(&joined)
    }

    async fn status(&self, auth: &(String, String), method: &str, path: &str, body: Option<Value>) -> u16 {
        call(&self.routes, auth, method, path, body).await.status
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_app_signed_in_to_an_account_does_what_that_person_can_and_goes_when_their_sessions_end() {
    let a = accounts().await;
    let (alpha, beta) = (a.alpha.id.clone(), a.beta.id.clone());
    let viewer = a.join("vi@example.com", "viewer", None).await;
    let member = a.join("mo@example.com", "member", None).await;
    let kept = a.join("al@example.com", "member", Some(&alpha)).await;
    let owner_app = bearer(&sign_in_app(&a.routes, &a.owner).await.token);
    let viewer_app = bearer(&sign_in_app(&a.routes, &viewer).await.token);
    let member_app = bearer(&sign_in_app(&a.routes, &member).await.token);
    let kept_app = bearer(&sign_in_app(&a.routes, &kept).await.token);

    assert_eq!(
        call(&a.routes, &owner_app, "GET", "/api/token", None).await.text(),
        r#"{"scope":"account","site":"","role":"owner","email":"owner@example.com"}"#
    );
    assert_eq!(
        call(&a.routes, &kept_app, "GET", "/api/token", None).await.text(),
        format!(r#"{{"scope":"account","site":"{alpha}","role":"member","email":"al@example.com"}}"#)
    );

    // The owner's app does what the owner does, install-wide settings too.
    assert_eq!(a.status(&owner_app, "GET", "/api/people", None).await, 200);
    assert_eq!(
        a.status(&owner_app, "PATCH", &format!("/api/sites/{beta}"), Some(obj! { "name" => "Beta two" })).await,
        200
    );
    // A viewer's app reads every site and changes nothing.
    assert_eq!(a.status(&viewer_app, "GET", &format!("/api/stats?site={beta}&period=today"), None).await, 200);
    assert_eq!(
        a.status(&viewer_app, "PATCH", &format!("/api/sites/{beta}"), Some(obj! { "name" => "Nope" })).await,
        403
    );
    // A member's app changes sites but not the install-wide controls.
    let goal = obj! { "name" => "Signup", "kind" => "event", "match" => "Signup" };
    assert_eq!(a.status(&member_app, "POST", &format!("/api/goals?site={beta}"), Some(goal)).await, 201);
    assert_eq!(a.status(&member_app, "GET", "/api/people", None).await, 403);
    // An account kept to one site keeps its app to that site.
    assert_eq!(a.status(&kept_app, "GET", &format!("/api/stats?site={alpha}&period=today"), None).await, 200);
    assert_eq!(a.status(&kept_app, "GET", &format!("/api/stats?site={beta}&period=today"), None).await, 404);

    // Made a viewer: the app stays signed in, and now only reads.
    let account = call(&a.routes, &member, "GET", "/api/account", None).await.json_body().unwrap();
    let member_id = js::str_or_empty(account.at("account").get("id"));
    assert_eq!(
        a.status(&a.owner, "PATCH", &format!("/api/people/{member_id}"), Some(obj! { "role" => "viewer" })).await,
        200
    );
    assert_eq!(a.status(&member_app, "GET", "/api/token", None).await, 200);
    let again = obj! { "name" => "Again", "kind" => "event", "match" => "x" };
    assert_eq!(a.status(&member_app, "POST", &format!("/api/goals?site={beta}"), Some(again)).await, 403);

    // A new password ends every sign-in, the app's too, as it does every other browser's.
    let changed = obj! { "current" => PASSWORD, "next" => "another long password" };
    assert_eq!(a.status(&viewer, "POST", "/api/account/password", Some(changed)).await, 200);
    assert_eq!(a.status(&viewer_app, "GET", "/api/token", None).await, 401);
    assert_eq!(a.status(&viewer_app, "GET", &format!("/api/stats?site={beta}&period=today"), None).await, 401);

    // Removed: gone.
    assert_eq!(a.status(&a.owner, "DELETE", &format!("/api/people/{member_id}"), None).await, 200);
    assert_eq!(a.status(&member_app, "GET", "/api/token", None).await, 401);
    // The owner's app is untouched by all of that.
    assert_eq!(a.status(&owner_app, "GET", "/api/token", None).await, 200);

    // No pasted token can be an app's sign-in.
    let sneaky = obj! { "name" => "Sneaky", "site" => "", "scope" => "account" };
    let made = call(&a.routes, &a.owner, "POST", "/api/tokens", Some(sneaky)).await.json_body().unwrap();
    assert_eq!(made.at("token").get("scope").and_then(Value::as_str), Some("read"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_manage_token_for_every_site_changes_any_sites_settings_and_only_the_owner_or_an_admin_makes_one() {
    let a = accounts().await;
    let (alpha, beta) = (a.alpha.id.clone(), a.beta.id.clone());
    let member = a.join("mo@example.com", "member", None).await;

    let everything = obj! { "name" => "Everything", "site" => "", "scope" => "manage" };
    let refused = call(&a.routes, &member, "POST", "/api/tokens", Some(everything.clone())).await;
    assert_eq!(refused.status, 403);
    assert_eq!(refused.json_body().unwrap().get("code").and_then(Value::as_str), Some("token_all_sites"));
    let one = obj! { "name" => "One", "site" => alpha.as_str(), "scope" => "manage" };
    assert_eq!(a.status(&member, "POST", "/api/tokens", Some(one)).await, 201, "a member still makes one for a site");

    let made = call(&a.routes, &a.owner, "POST", "/api/tokens", Some(everything)).await.json_body().unwrap();
    assert_eq!(made.at("token").get("scope").and_then(Value::as_str), Some("manage"));
    assert_eq!(made.at("token").get("site").and_then(Value::as_str), Some(""));
    let every = bearer(&js::str_or_empty(made.get("secret")));
    assert_eq!(call(&a.routes, &every, "GET", "/api/token", None).await.text(), r#"{"scope":"manage","site":""}"#);
    assert_eq!(
        a.status(&every, "PATCH", &format!("/api/sites/{alpha}"), Some(obj! { "name" => "Alpha two" })).await,
        200
    );
    assert_eq!(
        a.status(&every, "PATCH", &format!("/api/sites/{beta}"), Some(obj! { "name" => "Beta two" })).await,
        200
    );
    let goal = obj! { "name" => "Signup", "kind" => "event", "match" => "Signup" };
    assert_eq!(a.status(&every, "POST", &format!("/api/goals?site={beta}"), Some(goal)).await, 201);
    let read = a.status(&every, "GET", &format!("/api/stats?site={alpha}&period=today"), None).await;
    assert_eq!(read, 200, "it reads every site");
    assert_eq!(a.status(&every, "PATCH", "/api/sites/missing", Some(obj! { "name" => "x" })).await, 404);
    let moved =
        a.status(&every, "PATCH", &format!("/api/sites/{alpha}"), Some(obj! { "hostnames" => "evil.example" })).await;
    assert_eq!(moved, 403, "never moves a site");
    assert_eq!(a.status(&every, "DELETE", &format!("/api/sites/{alpha}"), None).await, 403, "never deletes one");
    let more = obj! { "name" => "More", "site" => "" };
    assert_eq!(a.status(&every, "POST", "/api/tokens", Some(more)).await, 403, "never makes tokens");
    assert_ne!(a.status(&every, "GET", "/api/people", None).await, 200, "never sees people");
    assert_eq!(a.rl.site(Some(&alpha)).unwrap().name, "Alpha two");
}

#[tokio::test(flavor = "multi_thread")]
async fn inside_a_host_app_with_no_accounts_only_the_owner_can_sign_an_app_in_since_its_sign_in_acts_as_the_owner() {
    // As in a CMS: the host's own check says who may read and who owns it.
    let rl = runlight_on_sqlite(None).await;
    let authorize: runlight::routes::Authorize = std::sync::Arc::new(|request: &Request| {
        let access = match request.headers.get("cookie").as_deref() {
            Some("owner") => Access::Full,
            Some("viewer") => Access::Read,
            _ => Access::Denied,
        };
        Box::pin(async move { access })
    });
    let routes = rl
        .routes(RoutesOptions {
            sign_in: Some("/login".into()),
            authorize: Some(authorize),
            ..RoutesOptions::default()
        })
        .unwrap();
    add_site(&rl, "Blog", "blog.example").await;
    let registered =
        routes
            .handle(req("POST", "/runlight/oauth/register").header("content-type", "application/json").body(
                obj! { "client_name" => "Runlight for iPhone", "redirect_uris" => runlight::arr![APP] }.to_json(),
            ))
            .await;
    let client_id = js::str_or_empty(registered.json_body().unwrap().get("client_id"));
    let challenge = "a".repeat(43);
    let params = SearchParams::from_pairs([
        ("response_type", "code"),
        ("client_id", client_id.as_str()),
        ("redirect_uri", APP),
        ("scope", "account"),
        ("code_challenge", challenge.as_str()),
        ("code_challenge_method", "S256"),
    ])
    .to_string();

    let viewer =
        routes.handle(req("GET", &format!("/runlight/oauth/authorize?{params}")).header("cookie", "viewer")).await;
    assert_eq!(viewer.status, 403, "a viewer cannot hand an app the owner's rights");
    let forced = routes
        .handle(
            req("POST", "/runlight/oauth/authorize")
                .header("cookie", "viewer")
                .header("origin", "https://example.com")
                .header("content-type", "application/x-www-form-urlencoded")
                .body(format!("{params}&decision=allow")),
        )
        .await;
    assert_eq!(forced.status, 403, "nor by posting the consent form itself");
    assert_eq!(forced.headers.get("location"), None);

    let owner =
        routes.handle(req("GET", &format!("/runlight/oauth/authorize?{params}")).header("cookie", "owner")).await;
    assert_eq!(owner.status, 200);
    let page = owner.text();
    assert!(
        page.contains("wants to sign in to this Runlight as its owner"),
        "the owner is told it acts as the owner: {page}"
    );
    assert!(
        !page.contains("Changing your password"),
        "and promised nothing about passwords, which the host keeps: {page}"
    );
}
