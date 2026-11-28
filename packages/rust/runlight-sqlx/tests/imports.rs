//! Daily totals imported from another service, as imports.test.ts tests them, on every database at hand:
//! reviewed, then kept, then shown, then rolled back; kept days through what builds days again, a click goal
//! renamed, and retention; and a day belonging to one import alone.

#![cfg(all(feature = "sqlite", feature = "postgres", feature = "mysql"))]

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};

use runlight::http::Request;
use runlight::js::{self, Value};
use runlight::store::SqlStore;
use runlight::{Routes, RoutesOptions, Runlight, RunlightOptions, SiteOptions, TokenOption, obj};

/// 2026-10-06 at noon UTC.
const START: i64 = 1_791_288_000_000;
const DAY: i64 = 86_400_000;

struct T {
    rl: Runlight,
    routes: Routes,
    clock: Arc<AtomicI64>,
}

impl T {
    async fn new(store: SqlStore) -> T {
        let clock = Arc::new(AtomicI64::new(START));
        let mut options = RunlightOptions::new(store);
        let now = clock.clone();
        options.now = Some(Arc::new(move || now.load(Ordering::SeqCst)));
        options.sites = Some(vec![SiteOptions {
            id: Some("default".into()),
            hostnames: Some(vec!["example.com".into()]),
            timezone: Some("UTC".into()),
            ..SiteOptions::default()
        }]);
        let rl = Runlight::new(options).unwrap();
        let routes = rl
            .routes(RoutesOptions { token: TokenOption::Given("secret".into()), ..RoutesOptions::default() })
            .unwrap();
        T { rl, routes, clock }
    }

    fn now(&self) -> i64 {
        self.clock.load(Ordering::SeqCst)
    }

    fn advance(&self, ms: i64) {
        self.clock.fetch_add(ms, Ordering::SeqCst);
    }

    /// The site's first visit here, on October 6th: imported days must come before it.
    async fn visit(&self) {
        let request = Request::new("POST", "https://example.com/runlight/e")
            .header("user-agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36")
            .header("x-forwarded-for", "203.0.113.1")
            .body(r#"{"k":"pageview","u":"https://example.com/","i":"own1"}"#);
        self.routes.handle(request).await;
    }

    async fn call(&self, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
        let mut request = Request::new(method, format!("https://example.com/runlight{path}"))
            .header("authorization", "Bearer secret");
        if let Some(body) = body {
            request = request.header("content-type", "application/json").body(js::stringify(&body));
        }
        let response = self.routes.handle(request).await;
        (response.status, response.json_body().unwrap())
    }

    async fn body(&self, method: &str, path: &str, body: Option<Value>) -> Value {
        self.call(method, path, body).await.1
    }

    async fn stats(&self, from: &str, to: &str) -> Value {
        self.body("GET", &format!("/api/stats?from={from}&to={to}&compare=off"), None).await.at("stats").clone()
    }

    async fn breakdown(&self, dimension: &str) -> Vec<Value> {
        let rows = self
            .body("GET", &format!("/api/breakdown?from=2026-09-01&to=2026-09-30&dimension={dimension}"), None)
            .await;
        rows.at("rows").as_array().unwrap().clone()
    }

    async fn start(&self) -> String {
        let started = self.body("POST", "/api/imports", Some(obj! { "source" => "plausible" })).await;
        started.at("import").at("id").as_str().unwrap().to_string()
    }

    async fn send(&self, id: &str, rows: &[Value]) -> (u16, Value) {
        self.call("POST", &format!("/api/imports/{id}/rows"), Some(obj! { "rows" => Value::Array(rows.to_vec()) }))
            .await
    }
}

/// A day's totals as the dashboard sends them, with the numbers not given at zero.
fn row(day: &str, dim: &str, value: &str, numbers: &[(&str, f64)]) -> Value {
    let mut out = obj! { "day" => day, "dim" => dim, "value" => value };
    let o = out.as_object_mut().unwrap();
    for key in
        ["visitors", "visits", "pageviews", "bounced", "duration", "engaged", "views", "scrollSum", "scrollN", "events"]
    {
        o.set(key, numbers.iter().find(|(k, _)| *k == key).map_or(0.0, |(_, v)| *v));
    }
    out
}

/// Three days of September as Plausible would have counted them.
fn september() -> Vec<Value> {
    vec![
        row(
            "2026-09-01",
            "",
            "",
            &[("visitors", 10.0), ("visits", 12.0), ("pageviews", 30.0), ("bounced", 4.0), ("duration", 600_000.0)],
        ),
        row(
            "2026-09-01",
            "source",
            "Google",
            &[("visitors", 6.0), ("visits", 7.0), ("pageviews", 20.0), ("bounced", 2.0), ("duration", 400_000.0)],
        ),
        row(
            "2026-09-01",
            "page",
            "/",
            &[("visitors", 8.0), ("visits", 9.0), ("pageviews", 13.0), ("engaged", 90_000.0), ("views", 6.0)],
        ),
        row("2026-09-01", "event", "Signup", &[("visitors", 2.0), ("events", 3.0)]),
        row(
            "2026-09-02",
            "",
            "",
            &[("visitors", 5.0), ("visits", 6.0), ("pageviews", 9.0), ("bounced", 2.0), ("duration", 120_000.0)],
        ),
        row(
            "2026-09-02",
            "source",
            "Google",
            &[("visitors", 1.0), ("visits", 1.0), ("pageviews", 2.0), ("bounced", 0.0), ("duration", 10_000.0)],
        ),
        row("2026-10-20", "", "", &[("visitors", 99.0), ("visits", 99.0), ("pageviews", 99.0)]),
    ]
}

fn n(value: &Value, key: &str) -> f64 {
    value.at(key).as_f64().unwrap_or(f64::NAN)
}

fn s(value: &Value, key: &str) -> String {
    value.at(key).as_str().unwrap_or_default().to_string()
}

#[tokio::test(flavor = "multi_thread")]
async fn imported_daily_totals_are_reviewed_then_kept_then_shown_then_rolled_back() {
    for (kind, url) in common::kinds() {
        let fresh = common::fresh(kind, &url).await;
        let t = T::new(fresh.store.clone()).await;
        t.visit().await;
        let sept = september();

        assert_eq!(js::stringify(&t.body("GET", "/api/imports", None).await), r#"{"imports":[]}"#, "{kind}");
        let umami = t.body("POST", "/api/imports", Some(obj! { "source" => "umami" })).await;
        assert_eq!(s(&umami, "code"), "import_source", "{kind}");
        let (status, started) = t.call("POST", "/api/imports", Some(obj! { "source" => "plausible" })).await;
        assert_eq!(status, 201, "{kind}");
        let id = s(started.at("import"), "id");
        assert!(id.len() == 24 && id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()), "{kind}");
        let mut blank = started.at("import").clone();
        blank.as_object_mut().unwrap().set("id", "");
        blank.as_object_mut().unwrap().set("createdAt", 0);
        assert_eq!(
            js::stringify(&blank),
            r#"{"id":"","source":"plausible","state":"review","createdAt":0,"keptAt":null,"from":"","to":"","days":0,"visitors":0,"visits":0,"pageviews":0}"#,
            "{kind}"
        );

        // A bad row refuses the whole request and says which.
        let mut negative = sept[1].clone();
        negative.as_object_mut().unwrap().set("visits", -1);
        let (status, bad) = t.send(&id, &[sept[0].clone(), negative]).await;
        assert_eq!(
            (status, s(&bad, "code"), js::stringify(bad.at("params"))),
            (400, "import_rows_bad".into(), r#"{"row":"1"}"#.into()),
            "{kind}"
        );
        for wrong in [
            row("2026-02-30", "", "", &[]),
            row("2026-09-01", "page", "", &[]),
            row("2026-09-01", "nonsense", "x", &[]),
        ] {
            assert_eq!(s(&t.send(&id, &[wrong]).await.1, "code"), "import_rows_bad", "{kind}");
        }

        // The day after the first visit here is left out, so nothing is counted twice.
        assert_eq!(js::stringify(&t.send(&id, &sept).await.1), r#"{"addedDays":2,"skippedDays":1,"rows":6}"#, "{kind}");
        // Sending a day again replaces it.
        assert_eq!(
            js::stringify(&t.send(&id, &sept[4..6]).await.1),
            r#"{"addedDays":1,"skippedDays":0,"rows":2}"#,
            "{kind}"
        );

        let review = t.body("GET", &format!("/api/imports/{id}"), None).await;
        let mut summary = review.at("import").clone();
        summary.as_object_mut().unwrap().set("createdAt", 0);
        assert_eq!(
            js::stringify(&summary),
            format!(
                r#"{{"id":"{id}","source":"plausible","state":"review","createdAt":0,"keptAt":null,"from":"2026-09-01","to":"2026-09-02","days":2,"visitors":15,"visits":18,"pageviews":39}}"#
            ),
            "{kind}"
        );
        assert_eq!(
            js::stringify(review.at("months")),
            r#"[{"month":"2026-09","visitors":15,"visits":18,"pageviews":39}]"#,
            "{kind}"
        );
        // In review, no report shows it.
        assert_eq!(n(&t.stats("2026-09-01", "2026-09-30").await, "visitors"), 0.0, "{kind}");

        let kept = t.body("POST", &format!("/api/imports/{id}/keep"), Some(obj! {})).await;
        assert_eq!(s(kept.at("import"), "state"), "kept", "{kind}");
        assert_eq!(n(kept.at("import"), "keptAt"), t.now() as f64, "{kind}");
        assert_eq!(t.send(&id, &sept[0..1]).await.0, 409, "{kind}");
        let shown = t.stats("2026-09-01", "2026-09-30").await;
        assert_eq!([n(&shown, "visitors"), n(&shown, "visits"), n(&shown, "pageviews")], [15.0, 18.0, 39.0], "{kind}");
        let sources: Vec<(String, f64)> =
            t.breakdown("source").await.iter().map(|r| (s(r, "value"), n(r, "visitors"))).collect();
        assert_eq!(sources, [("Google".to_string(), 7.0)], "{kind}");
        // A range reaching past the import adds the site's own visits to it.
        assert_eq!(n(&t.stats("2026-09-01", "2026-10-06").await, "visitors"), 16.0, "{kind}");

        assert_eq!(
            js::stringify(&t.body("DELETE", &format!("/api/imports/{id}"), None).await),
            r#"{"ok":true}"#,
            "{kind}"
        );
        assert_eq!(n(&t.stats("2026-09-01", "2026-09-30").await, "visitors"), 0.0, "{kind}");
        assert_eq!(js::stringify(&t.body("GET", "/api/imports", None).await), r#"{"imports":[]}"#, "{kind}");
        assert_eq!(t.call("GET", &format!("/api/imports/{id}"), None).await.0, 404, "{kind}");
        fresh.done().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn kept_days_stay_through_what_builds_days_again_and_retention_takes_them_as_it_takes_visits() {
    for (kind, url) in common::kinds() {
        let fresh = common::fresh(kind, &url).await;
        let t = T::new(fresh.store.clone()).await;
        t.visit().await;
        let id = t.start().await;
        let mut rows = september()[0..6].to_vec();
        rows.push(row("2026-09-01", "event", "Join", &[("visitors", 1.0), ("events", 1.0)]));
        t.send(&id, &rows).await;
        t.body("POST", &format!("/api/imports/{id}/keep"), Some(obj! {})).await;

        // A new timezone and a new way of counting clear every built day, but an imported day cannot be built again.
        t.rl.store().clear_rollups("default", None, None).await.unwrap();
        t.rl.build_rollups().await.unwrap();
        assert_eq!(n(&t.stats("2026-09-01", "2026-09-30").await, "visitors"), 15.0, "{kind}");

        // A click goal renamed takes its imported events along, added to any already under the new name.
        let goal = |name: &str| obj! { "name" => name, "kind" => "click", "match" => "#signup", "clickBy" => "selector", "valueMode" => "none" };
        let (status, made) = t.call("POST", "/api/goals", Some(goal("Signup"))).await;
        assert_eq!(status, 201, "{kind}: {}", js::stringify(&made));
        let goal_id = s(made.at("goal"), "id");
        let (status, renamed) = t.call("PATCH", &format!("/api/goals/{goal_id}"), Some(goal("Join"))).await;
        assert_eq!(status, 200, "{kind}: {}", js::stringify(&renamed));
        let events: Vec<(String, f64, f64)> =
            t.breakdown("event").await.iter().map(|r| (s(r, "value"), n(r, "visitors"), n(r, "events"))).collect();
        assert_eq!(events, [("Join".to_string(), 3.0, 4.0)], "{kind}");

        // Keeping visits for six months deletes the September days once October 2027 comes.
        t.advance(400 * DAY);
        t.rl.update_site("default", &obj! { "retentionMonths" => 6 }).await.unwrap();
        t.rl.idle().await;
        assert_eq!(js::stringify(&t.body("GET", "/api/imports", None).await), r#"{"imports":[]}"#, "{kind}");
        let left = t.rl.store().db().all("SELECT COUNT(*) AS n FROM rl_import_days", vec![]).await.unwrap();
        assert_eq!(left[0].int("n"), 0, "{kind}");
        fresh.done().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_import_throws_away_one_still_in_review_and_a_kept_day_belongs_to_its_import_alone() {
    for (kind, url) in common::kinds() {
        let fresh = common::fresh(kind, &url).await;
        let t = T::new(fresh.store.clone()).await;
        let sept = september();
        let first = t.start().await;
        t.send(&first, &sept[0..2]).await;
        t.advance(1000);
        let second = t.start().await;
        let ids = |list: &Value| -> Vec<String> {
            list.at("imports").as_array().unwrap().iter().map(|i| s(i, "id")).collect()
        };
        assert_eq!(ids(&t.body("GET", "/api/imports", None).await), std::slice::from_ref(&second), "{kind}");
        t.send(&second, &sept[0..2]).await;
        t.body("POST", &format!("/api/imports/{second}/keep"), Some(obj! {})).await;
        t.advance(1000);
        let third = t.start().await;
        assert_eq!(
            js::stringify(&t.send(&third, &sept[0..6]).await.1),
            r#"{"addedDays":1,"skippedDays":1,"rows":2}"#,
            "{kind}"
        );
        let list = t.body("GET", "/api/imports", None).await;
        let listed: Vec<(String, String, f64)> =
            list.at("imports").as_array().unwrap().iter().map(|i| (s(i, "id"), s(i, "state"), n(i, "days"))).collect();
        assert_eq!(
            listed,
            [(third.clone(), "review".to_string(), 1.0), (second.clone(), "kept".to_string(), 1.0)],
            "{kind}"
        );
        fresh.done().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn rows_of_one_value_add_up_and_a_request_holds_whole_inserts_of_six_rows() {
    for (kind, url) in common::kinds() {
        let fresh = common::fresh(kind, &url).await;
        let t = T::new(fresh.store.clone()).await;
        let id = t.start().await;
        // Thirteen pages of one day, one of them twice, so the inserts go in pieces of six with one left over.
        let mut rows = vec![row("2026-09-01", "", "", &[("visitors", 20.0), ("visits", 20.0), ("pageviews", 40.0)])];
        for i in 0..12 {
            rows.push(row("2026-09-01", "page", &format!("/p{i}"), &[("visitors", 1.0), ("pageviews", 2.0)]));
        }
        rows.push(row("2026-09-01", "page", "/p0", &[("visitors", 2.0), ("pageviews", 3.0)]));
        assert_eq!(
            js::stringify(&t.send(&id, &rows).await.1),
            r#"{"addedDays":1,"skippedDays":0,"rows":13}"#,
            "{kind}"
        );
        let page =
            t.rl.store()
                .db()
                .all("SELECT visitors, pageviews FROM rl_rollups WHERE dim = 'page' AND value = '/p0'", vec![])
                .await
                .unwrap();
        assert_eq!((page.len(), page[0].num("visitors"), page[0].num("pageviews")), (1, 3.0, 5.0), "{kind}");
        // A value longer than 1000 UTF-16 units, or a number with a fraction, is refused.
        let long = row("2026-09-01", "page", &"é".repeat(1001), &[]);
        assert_eq!(js::stringify(t.send(&id, &[long]).await.1.at("params")), r#"{"row":"0"}"#, "{kind}");
        assert_eq!(t.send(&id, &[row("2025-02-29", "", "", &[])]).await.0, 400, "{kind}");
        let leap = t.send(&id, &[row("2024-02-29", "", "", &[])]).await;
        assert_eq!(
            js::stringify(&leap.1),
            r#"{"addedDays":1,"skippedDays":0,"rows":1}"#,
            "{kind}: a leap day is a day"
        );
        fresh.done().await;
    }
}
