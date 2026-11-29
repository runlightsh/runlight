//! The app's own mailer, as mail.test.ts tests it: it sends the test email and the reports until a service
//! saved in the dashboard takes its place, and removing that service goes back to it.

#![cfg(feature = "sqlite")]

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use runlight::http::{FetchError, FetchInit, Fetcher, Request, Response};
use runlight::js::Value;
use runlight::mail::Message;
use runlight::{AppMailer, BoxFuture, Routes, RoutesOptions, Runlight, RunlightOptions, SiteOptions, TokenOption, obj};

const NOW: i64 = 1_791_201_600_000;

/// A mail service's API that counts what it is asked to send.
#[derive(Default)]
struct Capture {
    calls: Mutex<Vec<String>>,
}

impl Fetcher for Capture {
    fn fetch<'a>(&'a self, url: &'a str, _init: FetchInit) -> BoxFuture<'a, Result<Response, FetchError>> {
        Box::pin(async move {
            self.calls.lock().unwrap().push(url.to_string());
            Ok(Response::new(r#"{"id":"x"}"#, 200, Default::default()))
        })
    }
}

fn call(method: &str, path: &str, body: Option<Value>) -> Request {
    let request = Request::new(method, format!("https://stats.example.com/runlight{path}"))
        .header("authorization", "Bearer t")
        .header("content-type", "application/json");
    match body {
        Some(b) => request.body(b.to_json()),
        None => request,
    }
}

async fn answer(routes: &Routes, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
    let response = routes.handle(call(method, path, body)).await;
    (response.status, response.json_body().unwrap_or(Value::Null))
}

fn routes(rl: &Runlight) -> Routes {
    rl.routes(RoutesOptions { token: TokenOption::Given("t".into()), ..RoutesOptions::default() }).unwrap()
}

#[tokio::test]
async fn the_apps_own_mailer_sends_until_a_service_saved_in_the_dashboard_takes_its_place() {
    let now = Arc::new(AtomicI64::new(NOW));
    let sent: Arc<Mutex<Vec<Message>>> = Arc::default();
    let fail: Arc<Mutex<String>> = Arc::default();
    let capture = Arc::new(Capture::default());
    let mut options = RunlightOptions::new(runlight_sqlx::connect(":memory:").await.unwrap());
    options.site = Some(SiteOptions {
        name: Some("Example".into()),
        hostnames: Some(vec!["example.com".into()]),
        ..SiteOptions::default()
    });
    let clock = now.clone();
    options.now = Some(Arc::new(move || clock.load(Ordering::SeqCst)));
    options.fetcher = Some(capture.clone());
    let (into, failing) = (sent.clone(), fail.clone());
    options.app_mailer = Some(AppMailer {
        from: "site@example.com".into(),
        from_name: Some("Example".into()),
        via: "WordPress (WP Mail SMTP)".into(),
        send: Arc::new(move |m| {
            let (into, failing) = (into.clone(), failing.clone());
            Box::pin(async move {
                let fail = failing.lock().unwrap().clone();
                if !fail.is_empty() {
                    return Err(fail.into());
                }
                into.lock().unwrap().push(m);
                Ok(())
            })
        }),
    });
    let rl = Runlight::new(options).unwrap();
    let routes = routes(&rl);
    let app = obj! {
        "via" => "WordPress (WP Mail SMTP)", "from" => "site@example.com", "fromName" => "Example", "replaced" => false,
    };

    let (_, view) = answer(&routes, "GET", "/api/mail", None).await;
    let keys: Vec<&str> = view.as_object().unwrap().keys().collect();
    assert_eq!(keys, ["source", "service", "from", "fromName", "fields", "saved", "encrypted", "services", "app"]);
    assert_eq!(
        ["source", "service", "from", "fromName", "fields", "saved", "app"].map(|k| view.at(k).clone()),
        [
            Value::from("app"),
            Value::from(""),
            Value::from("site@example.com"),
            Value::from("Example"),
            obj! {},
            Value::Array(vec![]),
            app.clone(),
        ]
    );

    let test = || Some(obj! { "to" => "jon@example.com" });
    assert_eq!(answer(&routes, "POST", "/api/mail/test", test()).await.0, 200);
    {
        let sent = sent.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(
            (sent[0].to.as_str(), sent[0].from.as_str(), sent[0].from_name.as_deref()),
            ("jon@example.com", "site@example.com", Some("Example"))
        );
        assert!(sent[0].text.contains("WordPress (WP Mail SMTP)"), "the test names the app's mailer");
    }

    // Reports go through it too, with the unsubscribe headers.
    let report = Some(obj! { "email" => "jon@example.com", "frequency" => "weekly" });
    assert_eq!(answer(&routes, "POST", "/api/reports", report).await.0, 201);
    now.fetch_add(7 * 86_400_000, Ordering::SeqCst);
    assert_eq!(rl.send_reports().await.unwrap(), (1, 0));
    {
        let sent = sent.lock().unwrap();
        let header = |name: &str| sent[1].headers.iter().find(|h| h.0 == name).map(|h| h.1.clone()).unwrap();
        let unsubscribe = header("List-Unsubscribe");
        let token = unsubscribe
            .strip_prefix("<https://stats.example.com/runlight/unsubscribe/")
            .and_then(|t| t.strip_suffix('>'))
            .unwrap();
        assert!(token.len() == 32 && token.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
        assert_eq!(header("List-Unsubscribe-Post"), "List-Unsubscribe=One-Click");
    }

    // A failure comes back as a mail error naming the mailer.
    *fail.lock().unwrap() = "SMTP connect() failed".into();
    assert_eq!(
        answer(&routes, "POST", "/api/mail/test", test()).await,
        (
            400,
            obj! {
                "error" => "WordPress (WP Mail SMTP) could not send it: SMTP connect() failed",
                "code" => "mail_app_failed",
                "params" => obj! { "via" => "WordPress (WP Mail SMTP)", "detail" => "SMTP connect() failed" },
            }
        )
    );
    fail.lock().unwrap().clear();

    // A service saved in the dashboard takes its place.
    let resend = Some(obj! { "service" => "resend", "apiKey" => "re_live_key", "from" => "reports@example.com" });
    assert_eq!(answer(&routes, "PUT", "/api/mail", resend).await.0, 200);
    let (_, replaced) = answer(&routes, "GET", "/api/mail", None).await;
    let mut app_replaced = app.clone();
    app_replaced.as_object_mut().unwrap().set("replaced", true);
    assert_eq!(
        ["source", "service", "from", "app"].map(|k| replaced.at(k).clone()),
        [Value::from("dashboard"), Value::from("resend"), Value::from("reports@example.com"), app_replaced]
    );
    assert_eq!(answer(&routes, "POST", "/api/mail/test", test()).await.0, 200);
    assert_eq!(capture.calls.lock().unwrap().len(), 1, "through the saved service");
    assert_eq!(sent.lock().unwrap().len(), 2, "and not the app's mailer");

    // Removing it goes back to the app's mailer.
    assert_eq!(answer(&routes, "DELETE", "/api/mail", None).await.0, 200);
    assert_eq!(answer(&routes, "GET", "/api/mail", None).await.1.at("source"), &Value::from("app"));
    assert_eq!(answer(&routes, "POST", "/api/mail/test", test()).await.0, 200);
    assert_eq!(sent.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn the_apps_mailer_needs_a_from_address_and_without_one_the_answer_has_no_app() {
    let mut options = RunlightOptions::new(runlight_sqlx::connect(":memory:").await.unwrap());
    options.app_mailer = Some(AppMailer {
        from: String::new(),
        from_name: None,
        via: "Drupal".into(),
        send: Arc::new(|_| Box::pin(async { Ok(()) })),
    });
    assert!(Runlight::new(options).err().unwrap().contains("from address"));

    let rl = Runlight::new(RunlightOptions::new(runlight_sqlx::connect(":memory:").await.unwrap())).unwrap();
    let (_, view) = answer(&routes(&rl), "GET", "/api/mail", None).await;
    assert_eq!(view.at("source"), &Value::Null);
    assert!(view.get("app").is_none(), "an install without an app mailer answers as before");
    assert!(rl.app_mailer().is_none());
}

fn app_mailer(send: runlight::AppSend) -> AppMailer {
    AppMailer { from: "site@example.com".into(), from_name: None, via: "Drupal".into(), send }
}

#[tokio::test]
async fn a_service_in_code_and_the_apps_mailer_are_one_or_the_other() {
    let mut options = RunlightOptions::new(runlight_sqlx::connect(":memory:").await.unwrap());
    options.mail = Some(
        obj! { "service" => "resend", "apiKey" => "re_key", "from" => "r@example.com" }.as_object().unwrap().clone(),
    );
    options.app_mailer = Some(app_mailer(Arc::new(|_| Box::pin(async { Ok(()) }))));
    assert_eq!(Runlight::new(options).err().unwrap(), "Runlight: pass mail or app_mailer, not both");
}

#[tokio::test]
async fn the_apps_mailer_may_give_back_runlights_own_mail_error() {
    let mut options = RunlightOptions::new(runlight_sqlx::connect(":memory:").await.unwrap());
    options.app_mailer = Some(app_mailer(Arc::new(|_| {
        Box::pin(async {
            Err(runlight::Error::Mail(runlight::goals::CodedError::new(
                "No way",
                "mail_failed",
                &[("detail", "No way")],
            ))
            .into())
        })
    })));
    let rl = Runlight::new(options).unwrap();
    assert_eq!(
        answer(&routes(&rl), "POST", "/api/mail/test", Some(obj! { "to" => "jon@example.com" })).await,
        (400, obj! { "error" => "No way", "code" => "mail_failed", "params" => obj! { "detail" => "No way" } })
    );
}

#[tokio::test]
async fn mail_services_limits_what_settings_offers_and_saves() {
    let mut options = RunlightOptions::new(runlight_sqlx::connect(":memory:").await.unwrap());
    options.mail_services = Some(vec!["webhook".into(), "pigeon".into()]);
    assert_eq!(
        Runlight::new(options).err().unwrap(),
        "Runlight: mail_services names \"pigeon\", which is not a mail service"
    );

    let store = runlight_sqlx::connect(":memory:").await.unwrap();
    let every = Runlight::new(RunlightOptions::new(store.clone())).unwrap();
    let resend = Some(obj! { "service" => "resend", "apiKey" => "re_key", "from" => "reports@example.com" });
    assert_eq!(answer(&routes(&every), "PUT", "/api/mail", resend.clone()).await.0, 200);

    // The same database, with fewer services offered and the app's mailer.
    let sent = Arc::new(Mutex::new(0));
    let counted = sent.clone();
    let mut options = RunlightOptions::new(store);
    options.mail_services = Some(vec!["webhook".into(), "resend".into(), "smtp".into()]);
    options.app_mailer = Some(app_mailer(Arc::new(move |_| {
        *counted.lock().unwrap() += 1;
        Box::pin(async { Ok(()) })
    })));
    let rl = Runlight::new(options.clone()).unwrap();
    let ids = |view: &Value| -> Vec<String> {
        view.at("services").as_array().unwrap().iter().map(|s| runlight::js::js_string(s.at("id"))).collect()
    };
    let (_, view) = answer(&routes(&rl), "GET", "/api/mail", None).await;
    assert_eq!(ids(&view), ["resend", "smtp", "webhook"], "in their usual order");
    assert_eq!(view.at("source"), &Value::from("dashboard"));

    let ses = Some(
        obj! { "service" => "ses", "region" => "us-east-1", "accessKeyId" => "a", "secretAccessKey" => "b", "from" => "r@example.com" },
    );
    assert_eq!(
        answer(&routes(&rl), "PUT", "/api/mail", ses).await,
        (
            400,
            obj! {
                "error" => "Amazon SES is not offered here. Pick another mail service",
                "code" => "mail_service",
                "params" => obj! { "service" => "ses" },
            }
        )
    );
    assert_eq!(
        answer(&routes(&rl), "PUT", "/api/mail", Some(obj! { "service" => "pigeon", "from" => "r@example.com" })).await,
        (400, obj! { "error" => "Pick a mail service", "code" => "mail_service", "params" => obj! {} })
    );

    // A saved service no longer offered counts as none, so the app's mailer sends.
    options.mail_services = Some(vec!["webhook".into()]);
    let fewer = Runlight::new(options).unwrap();
    let (_, view) = answer(&routes(&fewer), "GET", "/api/mail", None).await;
    assert_eq!((view.at("source"), ids(&view)), (&Value::from("app"), vec!["webhook".to_string()]));
    assert_eq!(
        answer(&routes(&fewer), "POST", "/api/mail/test", Some(obj! { "to" => "jon@example.com" })).await.0,
        200
    );
    assert_eq!(*sent.lock().unwrap(), 1);

    // An empty list offers none.
    let mut options = RunlightOptions::new(runlight_sqlx::connect(":memory:").await.unwrap());
    options.mail_services = Some(vec![]);
    let none = Runlight::new(options).unwrap();
    assert_eq!(answer(&routes(&none), "GET", "/api/mail", None).await.1.at("services"), &Value::Array(vec![]));
}

#[tokio::test]
async fn tests_asked_for_at_once_send_one_samples_wait_a_minute_per_site_and_a_site_sends_at_most_20_in_an_hour() {
    let now = Arc::new(AtomicI64::new(NOW));
    let sent: Arc<Mutex<Vec<Message>>> = Arc::default();
    let fail: Arc<Mutex<String>> = Arc::default();
    let mut options = RunlightOptions::new(runlight_sqlx::connect(":memory:").await.unwrap());
    let site = |id: &str| SiteOptions {
        id: Some(id.into()),
        hostnames: Some(vec![format!("{id}.example.com")]),
        ..SiteOptions::default()
    };
    options.sites = Some(vec![site("blog"), site("shop")]);
    let clock = now.clone();
    options.now = Some(Arc::new(move || clock.load(Ordering::SeqCst)));
    let (into, failing) = (sent.clone(), fail.clone());
    options.app_mailer = Some(AppMailer {
        from: "site@example.com".into(),
        from_name: None,
        via: "WordPress".into(),
        send: Arc::new(move |m| {
            let (into, failing) = (into.clone(), failing.clone());
            Box::pin(async move {
                // Slow, as a real service is, so requests sent together are all waiting at once.
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                let fail = failing.lock().unwrap().clone();
                if !fail.is_empty() {
                    return Err(fail.into());
                }
                into.lock().unwrap().push(m);
                Ok(())
            })
        }),
    });
    let rl = Runlight::new(options).unwrap();
    let routes = routes(&rl);
    let test = || Some(obj! { "to" => "jon@example.com" });
    let minute = || now.fetch_add(60_000, Ordering::SeqCst);

    // Five tests at once: the minute is taken before the first goes out, so one is sent.
    let one = || answer(&routes, "POST", "/api/mail/test", test());
    let tests = tokio::join!(one(), one(), one(), one(), one());
    let mut statuses = [tests.0.0, tests.1.0, tests.2.0, tests.3.0, tests.4.0];
    statuses.sort_unstable();
    assert_eq!(statuses, [200, 429, 429, 429, 429]);
    assert_eq!(sent.lock().unwrap().len(), 1);
    // A test that failed gives its minute back, so it can be tried again once the setting is fixed.
    minute();
    *fail.lock().unwrap() = "SMTP connect() failed".into();
    assert_eq!(answer(&routes, "POST", "/api/mail/test", test()).await.0, 400);
    fail.lock().unwrap().clear();
    assert_eq!(answer(&routes, "POST", "/api/mail/test", test()).await.0, 200);
    assert_eq!(sent.lock().unwrap().len(), 2);

    // Samples wait a minute for the whole site, so another report, or one deleted and added again, starts no new count.
    let report = |site: &'static str, email: &'static str| {
        let routes = &routes;
        async move {
            let body = Some(obj! { "email" => email, "frequency" => "weekly" });
            let (_, made) = answer(routes, "POST", &format!("/api/reports?site={site}"), body).await;
            made.at("report").at("id").as_str().unwrap().to_string()
        }
    };
    let send = async |id: &str, site: &str| {
        answer(&routes, "POST", &format!("/api/reports/{id}/send?site={site}"), None).await
    };
    let first = report("blog", "a@example.com").await;
    let second = report("blog", "b@example.com").await;
    assert_eq!(send(&first, "blog").await.0, 200);
    let soon = send(&second, "blog").await;
    assert_eq!((soon.0, soon.1.at("code").clone()), (429, Value::from("sample_soon")));
    assert_eq!(answer(&routes, "DELETE", &format!("/api/reports/{first}?site=blog"), None).await.0, 200);
    let added = report("blog", "a@example.com").await;
    assert_eq!(send(&added, "blog").await.0, 429);
    let shop = report("shop", "c@example.com").await;
    assert_eq!(send(&shop, "shop").await.0, 200, "another site has its own minute");

    // A minute apart, a site's samples still stop at 20 an hour, and the install's tests at 20 too.
    for i in 1..20 {
        minute();
        assert_eq!(send(if i % 2 == 1 { &second } else { &added }, "blog").await.0, 200, "sample {}", i + 1);
    }
    minute();
    assert_eq!(
        send(&second, "blog").await,
        (
            429,
            obj! {
                "error" => "20 test emails and samples went out in the last hour. Try again later.",
                "code" => "mail_hourly",
                "params" => obj! { "count" => "20" },
            }
        )
    );
    assert_eq!(send(&shop, "shop").await.0, 200, "another site is not held up");
    for i in 2..20 {
        minute();
        assert_eq!(answer(&routes, "POST", "/api/mail/test", test()).await.0, 200, "test {}", i + 1);
    }
    minute();
    assert_eq!(answer(&routes, "POST", "/api/mail/test", test()).await.1.at("code"), &Value::from("mail_hourly"));
    // An hour after the first ones, they can go again.
    now.fetch_add(60 * 60_000, Ordering::SeqCst);
    assert_eq!(send(&second, "blog").await.0, 200);
    assert_eq!(answer(&routes, "POST", "/api/mail/test", test()).await.0, 200);
}
