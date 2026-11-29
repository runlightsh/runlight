//! Accounts on the web through the routes, on SQLite in memory: the cases from the PHP port's WebTest that the
//! accounts conformance scenarios leave out, such as the sign-in link a held-up account is emailed after the answer.

#![cfg(feature = "sqlite")]

use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use runlight::accounts::{AccountsWeb, AccountsWebOptions, FirstAccount, accounts_web, setup_code};
use runlight::http::{FetchError, FetchInit, Fetcher, Request, Response, SearchParams, Url};
use runlight::js::{self, Object, Value};
use runlight::{BoxFuture, Routes, RoutesOptions, Runlight, RunlightOptions, SiteOptions, TokenOption};

const NOW: i64 = 1_791_288_000_000;

/// A mail webhook that keeps what it was sent, or fails or never answers when told to.
#[derive(Default)]
struct Hook {
    sent: Mutex<Vec<Value>>,
    down: AtomicBool,
    hang: AtomicBool,
}

impl Fetcher for Hook {
    fn fetch<'a>(&'a self, _url: &'a str, init: FetchInit) -> BoxFuture<'a, Result<Response, FetchError>> {
        Box::pin(async move {
            if self.down.load(Ordering::SeqCst) {
                return Err(FetchError::Failed("fetch failed".into()));
            }
            if self.hang.load(Ordering::SeqCst) {
                std::future::pending::<()>().await;
            }
            let body = init.body.as_deref().map(runlight::http::utf8).unwrap_or_default();
            self.sent.lock().unwrap().push(js::parse(&body).unwrap());
            Ok(Response::new("", 200, Default::default()))
        })
    }
}

struct App {
    rl: Runlight,
    routes: Routes,
    now: Arc<AtomicI64>,
    hook: Arc<Hook>,
}

async fn app(mail: bool, origin: Option<&str>) -> App {
    let store = runlight_sqlx::connect(":memory:").await.unwrap();
    store.migrate().await.unwrap();
    let now = Arc::new(AtomicI64::new(NOW));
    let hook = Arc::new(Hook::default());
    let mut options = RunlightOptions::new(store);
    options.site = Some(SiteOptions { hostnames: Some(vec!["example.com".into()]), ..SiteOptions::default() });
    options.secret = Some("k".repeat(64));
    let clock = now.clone();
    options.now = Some(Arc::new(move || clock.load(Ordering::SeqCst)));
    options.fetcher = Some(hook.clone());
    if mail {
        let config = Object::new()
            .with("service", "webhook")
            .with("url", "https://hooks.example.net/mail")
            .with("from", "runlight@example.com");
        options.mail = Some(config);
    }
    let rl = Runlight::new(options).unwrap();
    let routes = rl
        .routes(RoutesOptions {
            token: TokenOption::Given("app-token".into()),
            accounts: true,
            origin: origin.map(str::to_string),
            ..RoutesOptions::default()
        })
        .unwrap();
    App { rl, routes, now, hook }
}

fn req(method: &str, path: &str) -> Request {
    Request::new(method, format!("https://example.com/runlight{path}"))
}

fn form(path: &str, fields: &[(&str, &str)]) -> Request {
    req("POST", path)
        .header("content-type", "application/x-www-form-urlencoded")
        .body(SearchParams::from_pairs(fields.iter().copied()).to_string())
}

fn json(cookie: &str, method: &str, path: &str, body: &Value) -> Request {
    req(method, path).header("cookie", cookie).header("content-type", "application/json").body(body.to_json())
}

fn cookie_of(response: &Response) -> String {
    response.headers.get_set_cookie().first().map(|c| c.split(';').next().unwrap().to_string()).unwrap_or_default()
}

impl App {
    async fn owner(&self) -> String {
        let made = self
            .routes
            .handle(form(
                "/setup",
                &[
                    ("code", "app-token"),
                    ("email", "jon@example.com"),
                    ("password", "a long password"),
                    ("again", "a long password"),
                ],
            ))
            .await;
        assert_eq!(made.status, 303);
        cookie_of(&made)
    }

    fn sent(&self) -> Vec<Value> {
        self.hook.sent.lock().unwrap().clone()
    }

    /// Fifty wrong passwords for the account, from five addresses so none is held up on its own.
    async fn hold_up(&self) {
        for i in 0..50 {
            let answer = self
                .routes
                .handle(
                    form("/login", &[("email", "jon@example.com"), ("password", "a wrong password")])
                        .header("x-forwarded-for", format!("203.0.113.{}", i / 10)),
                )
                .await;
            assert_eq!(answer.status, 401);
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_account_held_up_by_others_gets_a_sign_in_link_after_the_answer() {
    let app = app(true, Some("https://stats.example.com/somewhere")).await;
    app.owner().await;
    app.hold_up().await;
    let held = app
        .routes
        .handle(form(
            "/login",
            &[("email", "jon@example.com"), ("password", "a long password"), ("next", "/runlight/?a=1")],
        ))
        .await;
    assert_eq!(held.status, 429);
    assert!(held.text().contains("a link to sign in is on its way"));
    app.rl.idle().await;
    let sent = app.sent();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].get("subject").and_then(Value::as_str), Some("Sign in to Runlight"));
    assert_eq!(sent[0].get("to").and_then(Value::as_str), Some("jon@example.com"));
    assert_eq!(sent[0].get("from").and_then(Value::as_str), Some("runlight@example.com"));
    let text = js::str_or_empty(sent[0].get("text"));
    assert!(
        text.starts_with("Someone, most likely you, signed in to Runlight at stats.example.com with your password")
    );
    let link =
        text.split('\n').find(|l| l.starts_with("https://stats.example.com/runlight/login/link?ticket=")).unwrap();
    let link = Url::parse(link).unwrap();
    assert_eq!(link.search_params().get("next"), Some("/runlight/?a=1"));
    assert!(
        js::str_or_empty(sent[0].get("html"))
            .contains("<a href=\"https://stats.example.com/runlight/login/link?ticket=")
    );

    app.routes.handle(form("/login", &[("email", "jon@example.com"), ("password", "a long password")])).await;
    app.rl.idle().await;
    assert_eq!(app.sent().len(), 1, "at most one link a minute");
    let wrong =
        app.routes.handle(form("/login", &[("email", "jon@example.com"), ("password", "a wrong password")])).await;
    assert_eq!(wrong.status, 429, "a wrong password gets the same answer");
    assert_eq!(wrong.text(), held.text().replace(" value=\"/runlight/?a=1\"", " value=\"/runlight/\""));

    let path = format!("/login/link{}", link.search());
    let signed = app.routes.handle(req("GET", &path)).await;
    assert_eq!(signed.status, 303);
    assert_eq!(signed.headers.get("location").as_deref(), Some("/runlight/?a=1"));
    assert_eq!(app.routes.handle(req("GET", &path)).await.status, 410, "a link works once");

    // A browser that signed in before is not held up by others' failures.
    let device = signed.headers.get_set_cookie()[1].split(';').next().unwrap().to_string();
    let trusted = app
        .routes
        .handle(
            form("/login", &[("email", "jon@example.com"), ("password", "a long password")]).header("cookie", &device),
        )
        .await;
    assert_eq!(trusted.status, 303);
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_mail_service_or_a_known_address_a_held_up_account_waits() {
    for (mail, origin) in [(false, Some("https://stats.example.com")), (true, None)] {
        let app = app(mail, origin).await;
        app.owner().await;
        app.hold_up().await;
        let held =
            app.routes.handle(form("/login", &[("email", "jon@example.com"), ("password", "a long password")])).await;
        assert_eq!(held.status, 429);
        assert!(held.text().contains("Too many tries. Try again later."));
        app.rl.idle().await;
        assert!(app.sent().is_empty());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn ten_wrong_passwords_from_one_address_wait() {
    let app = app(false, None).await;
    app.owner().await;
    let at = |r: Request, ip: &str| r.header("x-forwarded-for", ip);
    for _ in 0..10 {
        let answer = app
            .routes
            .handle(at(form("/login", &[("email", "jon@example.com"), ("password", "nope nope nope")]), "203.0.113.9"))
            .await;
        assert_eq!(answer.status, 401);
    }
    let right = [("email", "jon@example.com"), ("password", "a long password")];
    assert_eq!(
        app.routes.handle(at(form("/login", &right), "203.0.113.9")).await.status,
        429,
        "even the right password waits"
    );
    assert_eq!(
        app.routes.handle(at(form("/login", &right), "203.0.113.10")).await.status,
        303,
        "another address is not held up"
    );
    app.now.fetch_add(15 * 60_000, Ordering::SeqCst);
    assert_eq!(app.routes.handle(at(form("/login", &right), "203.0.113.9")).await.status, 303, "fifteen minutes later");
}

#[tokio::test(flavor = "multi_thread")]
async fn invites_are_emailed_and_a_failed_email_says_why() {
    let app = app(true, None).await;
    let owner = app.owner().await;
    let made = app
        .routes
        .handle(json(
            &owner,
            "POST",
            "/api/people",
            &runlight::obj! { "allSites" => true, "email" => "ada@example.com", "role" => "member" },
        ))
        .await;
    assert_eq!(made.status, 201);
    let body = made.json_body().unwrap();
    assert_eq!(body.as_object().unwrap().keys().collect::<Vec<_>>(), ["invite", "link", "emailed"]);
    assert_eq!(body.get("emailed"), Some(&Value::Bool(true)));
    assert!(js::str_or_empty(body.get("link")).starts_with("https://example.com/runlight/invite?code="));
    let sent = app.sent();
    assert_eq!(sent[0].get("subject").and_then(Value::as_str), Some("jon@example.com invited you to Runlight"));

    app.hook.down.store(true, Ordering::SeqCst);
    let failed = app
        .routes
        .handle(json(
            &owner,
            "POST",
            "/api/people",
            &runlight::obj! { "allSites" => true, "email" => "bo@example.com", "role" => "viewer" },
        ))
        .await;
    let body = failed.json_body().unwrap();
    assert_eq!(
        body.as_object().unwrap().keys().collect::<Vec<_>>(),
        ["invite", "link", "emailed", "mailError", "mailCode", "mailParams"]
    );
    assert_eq!(body.get("emailed"), Some(&Value::Bool(false)));
    assert_eq!(body.get("mailCode").and_then(Value::as_str), Some("mail_unreachable"));
}

#[tokio::test(flavor = "multi_thread")]
async fn tokens_made_by_someone_go_when_they_do() {
    let app = app(false, None).await;
    let owner = app.owner().await;
    let made = app
        .routes
        .handle(json(
            &owner,
            "POST",
            "/api/people",
            &runlight::obj! { "allSites" => true, "email" => "ada@example.com", "role" => "member" },
        ))
        .await;
    let link = js::str_or_empty(made.json_body().unwrap().get("link"));
    let code = Url::parse(&link).unwrap().search_params().get("code").unwrap().to_string();
    let joined = app
        .routes
        .handle(form(
            "/invite",
            &[("code", &code), ("password", "ada's long password"), ("again", "ada's long password")],
        ))
        .await;
    let ada = cookie_of(&joined);
    let token = app.routes.handle(json(&ada, "POST", "/api/tokens", &runlight::obj! { "name" => "Ada's" })).await;
    assert_eq!(token.status, 201);
    assert_eq!(app.rl.store().tokens().await.unwrap().len(), 1);
    let people = app.routes.handle(req("GET", "/api/account").header("cookie", &ada)).await.json_body().unwrap();
    let ada_id = js::str_or_empty(people.at("account").get("id"));
    assert_eq!(
        app.rl.store().setting(&format!("token-by:{}", app.rl.store().tokens().await.unwrap()[0].id)).await.unwrap(),
        Some(ada_id.clone())
    );

    // Made a viewer, Ada's tokens go, and she makes no more.
    let viewer = app
        .routes
        .handle(json(&owner, "PATCH", &format!("/api/people/{ada_id}"), &runlight::obj! { "role" => "viewer" }))
        .await;
    assert_eq!(viewer.status, 200);
    assert!(app.rl.store().tokens().await.unwrap().is_empty());
    let refused = app.routes.handle(json(&ada, "POST", "/api/tokens", &runlight::obj! { "name" => "Again" })).await;
    assert_eq!(refused.status, 403);
    assert!(app.rl.store().tokens().await.unwrap().is_empty());

    // The app's own token makes tokens for nobody in particular.
    let by_app = app
        .routes
        .handle(
            req("POST", "/api/tokens")
                .header("authorization", "Bearer app-token")
                .header("content-type", "application/json")
                .body("{\"name\":\"App\"}"),
        )
        .await;
    assert_eq!(by_app.status, 201);
}

impl App {
    /// A new account with the role, signed in through its invite.
    async fn invited(&self, owner: &str, email: &str, role: &str) -> String {
        let made = self
            .routes
            .handle(json(
                owner,
                "POST",
                "/api/people",
                &runlight::obj! { "allSites" => true, "email" => email, "role" => role },
            ))
            .await;
        let link = js::str_or_empty(made.json_body().unwrap().get("link"));
        let code = Url::parse(&link).unwrap().search_params().get("code").unwrap().to_string();
        let joined = self
            .routes
            .handle(form("/invite", &[("code", &code), ("password", "a long password"), ("again", "a long password")]))
            .await;
        cookie_of(&joined)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn each_viewer_account_has_its_own_daily_questions() {
    let app = app(false, None).await;
    let owner = app.owner().await;
    let ada = app.invited(&owner, "ada@example.com", "viewer").await;
    let bob = app.invited(&owner, "bob@example.com", "viewer").await;
    let set = runlight::obj! { "provider" => "anthropic", "model" => "claude", "key" => "sk-test" };
    assert_eq!(app.routes.handle(json(&owner, "PUT", "/api/assistant", &set)).await.status, 200);
    let limit = runlight::obj! { "viewerDaily" => 1 };
    assert_eq!(app.routes.handle(json(&owner, "PUT", "/api/assistant/limits", &limit)).await.status, 200);
    let ask = runlight::obj! { "messages" => runlight::arr![runlight::obj! { "role" => "user", "content" => "Hi" }] };
    let code = |r: &Response| js::str_or_empty(r.json_body().ok().as_ref().and_then(|b| b.get("code")));
    let first = app.routes.handle(json(&ada, "POST", "/api/assistant/chat", &ask)).await;
    assert_ne!(first.status, 429);
    let again = app.routes.handle(json(&ada, "POST", "/api/assistant/chat", &ask)).await;
    assert_eq!((again.status, code(&again)), (429, "assistant_daily".to_string()));
    // Bob's questions are his own, not every viewer's.
    let other = app.routes.handle(json(&bob, "POST", "/api/assistant/chat", &ask)).await;
    assert_ne!(other.status, 429, "{}", code(&other));
}

#[tokio::test(flavor = "multi_thread")]
async fn questions_sent_at_once_count_once_each() {
    let app = app(false, None).await;
    let owner = app.owner().await;
    let ada = app.invited(&owner, "ada@example.com", "viewer").await;
    let bob = app.invited(&owner, "bob@example.com", "viewer").await;
    let set = runlight::obj! { "provider" => "anthropic", "model" => "claude", "key" => "sk-test" };
    assert_eq!(app.routes.handle(json(&owner, "PUT", "/api/assistant", &set)).await.status, 200);
    let limit = runlight::obj! { "viewerDaily" => 1 };
    assert_eq!(app.routes.handle(json(&owner, "PUT", "/api/assistant/limits", &limit)).await.status, 200);
    let ask = runlight::obj! { "messages" => runlight::arr![runlight::obj! { "role" => "user", "content" => "Hi" }] };
    // Ten questions from one viewer at once: one is let through, and the count is one.
    let burst = |who: &str, n: usize| {
        let runs: Vec<_> = (0..n)
            .map(|_| {
                let (routes, request) = (app.routes.clone(), json(who, "POST", "/api/assistant/chat", &ask));
                tokio::spawn(async move { routes.handle(request).await.status })
            })
            .collect();
        async move {
            let mut let_through = 0;
            for run in runs {
                let_through += usize::from(run.await.unwrap() != 429);
            }
            let_through
        }
    };
    assert_eq!(burst(&ada, 10).await, 1);
    let rows = app.rl.store().settings_starting_with("assistant-asked:").await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].1, "1");
    // Two viewers at once each have their own.
    let (first, second) = tokio::join!(burst(&ada, 3), burst(&bob, 3));
    assert_eq!((first, second), (0, 1));
    let counts: Vec<String> =
        app.rl.store().settings_starting_with("assistant-asked:").await.unwrap().into_iter().map(|r| r.1).collect();
    assert_eq!(counts, ["1", "1"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn questions_given_up_on_do_not_count_as_still_asking() {
    let app = app(false, None).await;
    let owner = app.owner().await;
    let set = runlight::obj! { "provider" => "anthropic", "model" => "claude", "key" => "sk-test" };
    assert_eq!(app.routes.handle(json(&owner, "PUT", "/api/assistant", &set)).await.status, 200);
    let ask = runlight::obj! { "messages" => runlight::arr![runlight::obj! { "role" => "user", "content" => "Hi" }] };
    // Two questions whose askers leave while the service is still thinking.
    app.hook.hang.store(true, Ordering::SeqCst);
    for _ in 0..2 {
        let asked = app.routes.handle(json(&owner, "POST", "/api/assistant/chat", &ask));
        assert!(tokio::time::timeout(std::time::Duration::from_millis(300), asked).await.is_err());
    }
    app.hook.hang.store(false, Ordering::SeqCst);
    let next = app.routes.handle(json(&owner, "POST", "/api/assistant/chat", &ask)).await;
    assert_ne!(next.status, 429, "{:?}", next.json_body().ok());
}

fn web(first: FirstAccount, rl: &Runlight) -> AccountsWeb {
    let clock = rl.clone();
    accounts_web(AccountsWebOptions {
        runlight: rl.clone(),
        secret: "k".repeat(64),
        base: "/runlight".into(),
        now: Arc::new(move || clock.now()),
        first_account: first,
        home: None,
        forgot: "https://runlight.sh/docs/configuration/#accounts".into(),
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn cookies_codes_and_where_a_sign_in_goes() {
    let app = app(false, None).await;
    let owner = app.owner().await;
    let web = web(FirstAccount::Code("printed".into()), &app.rl);
    assert!(web.signed_in(&req("GET", "/").header("cookie", format!("a=b; {owner} ; c=d=e"))).await.unwrap().is_some());
    assert!(
        web.signed_in(&req("GET", "/").header("cookie", "runlight_session=%E0%A4%A")).await.unwrap().is_none(),
        "a cookie that is not valid percent-encoding is nobody's session"
    );
    assert_eq!(
        app.routes.handle(req("GET", "/api/account").header("cookie", "runlight_session=%E0%A4%A")).await.status,
        401
    );

    let plain = Request::new("POST", "http://example.com/runlight/login")
        .header("content-type", "application/x-www-form-urlencoded")
        .body("email=jon%40example.com&password=a+long+password");
    let answer = app.routes.handle(plain).await;
    assert!(!answer.headers.get_set_cookie()[0].contains("Secure"), "Secure only over https");
    let proxied = Request::new("GET", "http://example.com/runlight/logout").header("x-forwarded-proto", "https");
    let out = app.routes.handle(proxied).await;
    assert_eq!(
        out.headers.get_set_cookie()[0],
        "runlight_session=; Path=/runlight; HttpOnly; SameSite=Lax; Max-Age=0; Secure"
    );

    for (given, safe) in [
        (Some("/runlight/?site=a#b"), "/runlight/?site=a#b"),
        (Some("//evil.example/"), "/runlight/"),
        (Some("/\t/evil.example"), "/runlight/"),
        (Some("/\\evil.example"), "/runlight/"),
        (Some("https://evil.example/"), "/runlight/"),
        (Some("/a/../b?x=1"), "/b?x=1"),
        (None, "/runlight/"),
    ] {
        assert_eq!(web.safe_next(given), safe, "{given:?}");
    }
    let code = setup_code();
    assert_eq!(code.len(), 12);
    assert!(code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_code_open_and_locked_setups() {
    let store = runlight_sqlx::connect(":memory:").await.unwrap();
    store.migrate().await.unwrap();
    let rl = Runlight::new(RunlightOptions::new(store)).unwrap();
    let printed = web(FirstAccount::Code("printed".into()), &rl);
    let get = |path: &str| req("GET", path);
    assert_eq!(printed.handle(&get("/setup"), "/setup").await.unwrap().unwrap().status, 403);
    let opened = printed.handle(&get("/setup?code=printed"), "/setup").await.unwrap().unwrap();
    assert_eq!(opened.status, 200);
    assert!(opened.text().contains("value=\"printed\""));
    assert_eq!(printed.handle(&get("/"), "/").await.unwrap().unwrap().status, 403);
    assert_eq!(printed.handle(&get("/login"), "/login").await.unwrap().unwrap().status, 403);
    let locked = web(FirstAccount::Locked, &rl);
    assert!(locked.handle(&get("/setup"), "/setup").await.unwrap().unwrap().text().contains("RUNLIGHT_TOKEN"));
    let open = web(FirstAccount::Open, &rl);
    assert_eq!(
        open.handle(&get("/"), "/").await.unwrap().unwrap().headers.get("location").as_deref(),
        Some("/runlight/setup")
    );
    assert!(open.handle(&get("/elsewhere"), "/elsewhere").await.unwrap().is_none());
}

impl App {
    /// A new account kept to one site, signed in through its invite.
    async fn invited_to(&self, owner: &str, email: &str, role: &str, site: &str) -> String {
        let made = self
            .routes
            .handle(json(
                owner,
                "POST",
                "/api/people",
                &runlight::obj! { "site" => site, "email" => email, "role" => role },
            ))
            .await;
        let link = js::str_or_empty(made.json_body().unwrap().get("link"));
        let code = Url::parse(&link).unwrap().search_params().get("code").unwrap().to_string();
        let joined = self
            .routes
            .handle(form("/invite", &[("code", &code), ("password", "a long password"), ("again", "a long password")]))
            .await;
        cookie_of(&joined)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_account_kept_to_one_site_sees_no_mail_fields_and_cannot_move_the_site() {
    let app = app(true, None).await;
    let owner = app.owner().await;
    let ada = app.invited_to(&owner, "ada@example.com", "member", "default").await;
    // The owner sees which service sends the reports and its settings; one site's account sees which, nothing more.
    let whole = app.routes.handle(req("GET", "/api/mail").header("cookie", &owner)).await.json_body().unwrap();
    assert!(whole.at("fields").as_object().is_some_and(|f| !f.is_empty()), "{}", whole.to_json());
    let kept = app.routes.handle(req("GET", "/api/mail").header("cookie", &ada)).await.json_body().unwrap();
    assert_eq!(kept.at("service"), whole.at("service"));
    assert_eq!(kept.at("fields"), &runlight::obj! {});
    assert_eq!(kept.at("saved"), &Value::Array(vec![]));

    // It may rename its site, never change where it lives.
    let moved = app
        .routes
        .handle(json(&ada, "PATCH", "/api/sites/default", &runlight::obj! { "hostnames" => "elsewhere.example" }))
        .await;
    assert_eq!(moved.status, 403);
    assert_eq!(moved.json_body().unwrap().at("code").as_str(), Some("site_domains"));
    let renamed =
        app.routes.handle(json(&ada, "PATCH", "/api/sites/default", &runlight::obj! { "name" => "Mine" })).await;
    assert_eq!(
        renamed.status,
        200,
        "{}",
        js::str_or_empty(renamed.json_body().ok().as_ref().and_then(|b| b.get("error")))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn deleting_a_site_removes_the_accounts_and_invitations_kept_to_it_and_no_one_else() {
    let store = runlight_sqlx::connect(":memory:").await.unwrap();
    let mut options = RunlightOptions::new(store);
    options.managed_sites = true;
    options.secret = Some("k".repeat(64));
    let rl = Runlight::new(options).unwrap();
    let routes = rl
        .routes(RoutesOptions {
            token: TokenOption::Given("app-token".into()),
            accounts: true,
            ..RoutesOptions::default()
        })
        .unwrap();
    let app = App { rl, routes, now: Arc::new(AtomicI64::new(NOW)), hook: Arc::default() };
    let owner = app.owner().await;
    for host in ["alpha.example.com", "beta.example.com"] {
        let made = app.routes.handle(json(&owner, "POST", "/api/sites", &runlight::obj! { "hostnames" => host })).await;
        assert_eq!(made.status, 201, "{host}");
    }
    app.invited_to(&owner, "ada@example.com", "member", "alpha.example.com").await;
    app.invited_to(&owner, "bob@example.com", "member", "beta.example.com").await;
    let pending = runlight::obj! { "site" => "alpha.example.com", "email" => "cy@example.com", "role" => "viewer" };
    assert_eq!(app.routes.handle(json(&owner, "POST", "/api/people", &pending)).await.status, 201);
    let emails = async || {
        let people = app.routes.handle(req("GET", "/api/people").header("cookie", &owner)).await.json_body().unwrap();
        let mut found: Vec<String> = ["people", "invites"]
            .iter()
            .flat_map(|k| people.at(k).as_array().cloned().unwrap_or_default())
            .map(|p| js::str_or_empty(p.get("email")))
            .collect();
        found.sort();
        found
    };
    assert_eq!(emails().await, ["ada@example.com", "bob@example.com", "cy@example.com", "jon@example.com"]);
    let gone = app
        .routes
        .handle(json(
            &owner,
            "DELETE",
            "/api/sites/alpha.example.com",
            &runlight::obj! { "password" => "a long password" },
        ))
        .await;
    assert_eq!(gone.status, 200, "{}", gone.json_body().unwrap().to_json());
    assert_eq!(emails().await, ["bob@example.com", "jon@example.com"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn two_setups_sent_at_once_with_the_code_make_one_owner() {
    let app = app(false, None).await;
    let setup = |email: &'static str| {
        let routes = app.routes.clone();
        tokio::spawn(async move {
            let fields = [
                ("code", "app-token"),
                ("email", email),
                ("password", "a long password"),
                ("again", "a long password"),
            ];
            routes.handle(form("/setup", &fields)).await.headers.get("location").unwrap_or_default()
        })
    };
    let runs = [setup("first@example.com"), setup("second@example.com"), setup("third@example.com")];
    let mut places = Vec::new();
    for run in runs {
        places.push(run.await.unwrap());
    }
    places.sort();
    assert_eq!(
        places,
        ["/runlight/", "/runlight/login", "/runlight/login"],
        "one signs in, the others are sent to sign in"
    );
    let accounts = runlight::accounts::Accounts::new(app.rl.store().clone(), "k".repeat(64));
    let roles: Vec<_> = accounts.list().await.unwrap().into_iter().map(|u| u.role).collect();
    assert_eq!(roles, [runlight::accounts::Role::Owner]);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_account_kept_to_one_site_adds_no_link_domain_under_another_sites_name() {
    let mut options = RunlightOptions::new(runlight_sqlx::connect(":memory:").await.unwrap());
    let site = |id: &str| SiteOptions {
        id: Some(id.into()),
        name: Some(id.into()),
        hostnames: Some(vec![format!("{id}.runlight-test.com")]),
        ..SiteOptions::default()
    };
    options.sites = Some(vec![site("alpha"), site("beta")]);
    options.secret = Some("k".repeat(64));
    let rl = Runlight::new(options).unwrap();
    let routes = rl
        .routes(RoutesOptions {
            token: TokenOption::Given("app-token".into()),
            accounts: true,
            origin: Some("https://dash.runlight-test.com".into()),
            ..RoutesOptions::default()
        })
        .unwrap();
    let app = App { rl, routes, now: Arc::new(AtomicI64::new(NOW)), hook: Arc::default() };
    let owner = app.owner().await;
    let member = app.invited_to(&owner, "member@example.com", "member", "alpha").await;
    let add = async |domain: &str| {
        let body = runlight::obj! { "domain" => domain };
        app.routes.handle(json(&member, "POST", "/api/link-domains?site=alpha", &body)).await
    };
    let refused = add("t.beta.runlight-test.com").await;
    assert_eq!(refused.status, 403);
    assert_eq!(refused.json_body().unwrap().at("code").as_str(), Some("domain_other_site"));
    assert_eq!(add("t.alpha.runlight-test.com").await.status, 201);
}
