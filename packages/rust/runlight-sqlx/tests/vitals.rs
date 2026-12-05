//! Core Web Vitals and the live map, as vitals.test.ts tests them, on every database at hand: the setting and the
//! tracker it picks, one row per page load, the report, retention, and the cities realtime names.

#![cfg(all(feature = "sqlite", feature = "postgres", feature = "mysql"))]

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};

use runlight::http::{Request, Response};
use runlight::js::Value;
use runlight::store::SqlStore;
use runlight::{Routes, RoutesOptions, Runlight, RunlightOptions, SiteOptions, TokenOption};

/// 2026-10-06 at noon UTC.
const START: i64 = 1_791_288_000_000;
const CHROME: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36";
const SAFARI_IPHONE: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

struct T {
    rl: Runlight,
    routes: Routes,
    clock: Arc<AtomicI64>,
}

impl T {
    fn new(store: SqlStore) -> T {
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

    async fn send_as(&self, body: &str, ip: &str, agent: &str, headers: &[(&str, &str)]) {
        let mut request = Request::new("POST", "https://example.com/runlight/e")
            .header("user-agent", agent)
            .header("x-forwarded-for", ip)
            .body(body.to_string());
        for (name, value) in headers {
            request = request.header(name, value);
        }
        self.routes.handle(request).await;
    }

    async fn send(&self, body: &str) {
        self.send_as(body, "203.0.113.1", CHROME, &[]).await;
    }

    async fn call(&self, method: &str, path: &str, body: &str, headers: &[(&str, &str)]) -> Response {
        let mut request = Request::new(method, format!("https://example.com/runlight{path}"));
        for (name, value) in headers {
            request = request.header(name, value);
        }
        if !body.is_empty() {
            request = request.header("content-type", "application/json").body(body.to_string());
        }
        self.routes.handle(request).await
    }

    async fn get(&self, path: &str) -> Value {
        let response = self.call("GET", path, "", &[("authorization", "Bearer secret")]).await;
        assert_eq!(response.status, 200, "{path}");
        response.json_body().unwrap()
    }

    async fn patch(&self, body: &str) {
        let answer = self.call("PATCH", "/api/sites/default", body, &[("authorization", "Bearer secret")]).await;
        assert_eq!(answer.status, 200, "{}", answer.text());
    }

    async fn script(&self) -> String {
        self.call("GET", "/s.js", "", &[]).await.text()
    }

    /// Each row as (pageview, ts, lcp, inp, cls).
    async fn vitals_rows(&self) -> Vec<(String, i64, Option<i64>, Option<i64>, Option<i64>)> {
        let rows = self
            .rl
            .store()
            .db()
            .all("SELECT pageview, ts, lcp, inp, cls FROM rl_vitals ORDER BY pageview", vec![])
            .await
            .unwrap();
        rows.iter()
            .map(|r| (r.text("pageview"), r.int("ts"), r.opt_int("lcp"), r.opt_int("inp"), r.opt_int("cls")))
            .collect()
    }
}

fn num(value: &Value) -> f64 {
    value.as_f64().unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn core_web_vitals_are_kept_only_for_a_site_that_measures_them_once_per_page_load() {
    for (kind, url) in common::kinds() {
        let fresh = common::fresh(kind, &url).await;
        let t = T::new(fresh.store.clone());
        t.send(r#"{"k":"pageview","u":"https://example.com/","i":"pv1"}"#).await;
        t.advance(3_000);
        t.send(r#"{"k":"vitals","u":"https://example.com/","i":"pv1","v":{"l":1200}}"#).await;
        assert_eq!(t.vitals_rows().await, [], "{kind}: off until it is turned on");
        assert!(!t.script().await.contains("layout-shift"), "{kind}: the plain tracker while off");
        assert_eq!(t.get("/api/vitals?period=today").await.at("measuring"), &Value::Bool(false), "{kind}");

        t.patch(r#"{"vitals":true}"#).await;
        assert_eq!(t.get("/api/sites").await.at("sites").as_array().unwrap()[0].at("vitals"), &Value::Bool(true));
        assert!(t.script().await.contains("layout-shift"), "{kind}: the tracker that measures them once on");

        let pageview_at = t.now() - 3_000;
        t.send(r#"{"k":"vitals","u":"https://example.com/","i":"pv1","v":{"l":2501,"c":0}}"#).await;
        t.advance(60_000);
        // Reported again as the page goes on: the latest numbers replace the first, at the page load's own time.
        t.send(r#"{"k":"vitals","u":"https://example.com/","i":"pv1","v":{"l":2501,"c":0.12,"i":240}}"#).await;
        // Not for a pageview Runlight never saw.
        t.send(r#"{"k":"vitals","u":"https://example.com/","i":"nopv","v":{"l":900}}"#).await;
        assert_eq!(
            t.vitals_rows().await,
            [("pv1".to_string(), pageview_at, Some(2510), Some(240), Some(120))],
            "{kind}"
        );

        t.patch(r#"{"vitals":false}"#).await;
        assert!(!t.script().await.contains("layout-shift"), "{kind}: the plain tracker again once off");
        assert_eq!(t.rl.store().setting("vitals:default").await.unwrap(), None, "{kind}: off clears the setting");
        fresh.done().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_vitals_report_has_percentiles_grades_the_pass_rate_bars_pages_countries_and_devices() {
    for (kind, url) in common::kinds() {
        let fresh = common::fresh(kind, &url).await;
        let t = T::new(fresh.store.clone());
        t.patch(r#"{"vitals":true}"#).await;
        let loads = [
            ("a", "/", "GB", r#"{"l":1000,"i":100,"c":0.01,"f":800,"t":200}"#),
            ("b", "/", "GB", r#"{"l":2000,"c":0.05,"f":900,"t":300}"#),
            ("c", "/slow", "US", r#"{"l":3000,"i":300,"c":0.2,"f":2000,"t":900}"#),
            ("d", "/slow", "US", r#"{"l":5000,"i":600,"c":0.3,"f":3500,"t":2000}"#),
        ];
        for (id, path, country, v) in loads {
            let agent = if id == "d" { SAFARI_IPHONE } else { CHROME };
            let ip = format!("203.0.113.{}", id.as_bytes()[0]);
            let page = format!("https://example.com{path}");
            t.send_as(
                &format!(r#"{{"k":"pageview","u":"{page}","i":"{id}"}}"#),
                &ip,
                agent,
                &[("x-vercel-ip-country", country)],
            )
            .await;
            t.send_as(&format!(r#"{{"k":"vitals","u":"{page}","i":"{id}","v":{v}}}"#), &ip, agent, &[]).await;
            t.advance(1_000);
        }
        let report = t.get("/api/vitals?period=today&compare=off").await;
        assert_eq!(num(report.at("loads")), 4.0, "{kind}");
        let lcp = report.at("metrics").at("lcp");
        let at = |v: &Value, k: &str| num(v.at(k));
        assert_eq!([at(lcp, "p50"), at(lcp, "p75"), at(lcp, "p90"), at(lcp, "n")], [2000.0, 3000.0, 5000.0, 4.0]);
        assert_eq!([at(lcp, "good"), at(lcp, "improve"), at(lcp, "poor")], [0.5, 0.25, 0.25], "{kind}");
        assert_eq!(at(report.at("metrics").at("inp"), "n"), 3.0, "{kind}: INP only where someone interacted");
        assert_eq!(at(report.at("metrics").at("cls"), "p75"), 200.0, "{kind}");
        // Good on all three: a (all good) and b (no interaction, so it counts on LCP and CLS alone).
        assert_eq!([at(report.at("passed"), "measured"), at(report.at("passed"), "passed")], [4.0, 2.0], "{kind}");
        let bars: f64 = lcp.at("bins").as_array().unwrap().iter().map(|b| num(b.at("n"))).sum();
        assert_eq!(bars, 4.0, "{kind}");
        let rows = |key: &str, name: &str| -> Vec<(String, f64, f64)> {
            report
                .at(key)
                .as_array()
                .unwrap()
                .iter()
                .map(|p| (p.at(name).as_str().unwrap().to_string(), num(p.at("loads")), num(p.at("lcp"))))
                .collect()
        };
        assert_eq!(rows("pages", "path"), [("/".into(), 2.0, 2000.0), ("/slow".into(), 2.0, 5000.0)], "{kind}");
        assert_eq!(rows("countries", "country"), [("GB".into(), 2.0, 2000.0), ("US".into(), 2.0, 5000.0)]);
        let phones = t.get("/api/vitals?period=today&compare=off&filter=device:is:mobile").await;
        assert_eq!([num(phones.at("loads")), num(phones.at("metrics").at("lcp").at("p75"))], [1.0, 5000.0], "{kind}");
        let slow = t.get("/api/vitals?period=today&compare=off&filter=page:is:/slow").await;
        assert_eq!([num(slow.at("loads")), num(slow.at("metrics").at("lcp").at("p50"))], [2.0, 3000.0], "{kind}");
        fresh.done().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn vitals_go_with_retention_and_with_their_site() {
    for (kind, url) in common::kinds() {
        let fresh = common::fresh(kind, &url).await;
        let t = T::new(fresh.store.clone());
        t.patch(r#"{"vitals":true}"#).await;
        t.send(r#"{"k":"pageview","u":"https://example.com/","i":"old"}"#).await;
        t.send(r#"{"k":"vitals","u":"https://example.com/","i":"old","v":{"l":1000}}"#).await;
        let cutoff = t.now() + 1;
        t.advance(86_400_000);
        t.send_as(r#"{"k":"pageview","u":"https://example.com/","i":"new"}"#, "198.51.100.9", CHROME, &[]).await;
        t.send_as(r#"{"k":"vitals","u":"https://example.com/","i":"new","v":{"l":1000}}"#, "198.51.100.9", CHROME, &[])
            .await;
        t.rl.store().drop_before("default", cutoff).await.unwrap();
        let left: Vec<String> = t.vitals_rows().await.into_iter().map(|r| r.0).collect();
        assert_eq!(left, ["new"], "{kind}");
        t.rl.store().delete_site("default").await.unwrap();
        assert_eq!(t.vitals_rows().await, [], "{kind}");
        fresh.done().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn realtime_names_cities_only_when_asked_and_never_to_a_share_link() {
    for (kind, url) in common::kinds() {
        let fresh = common::fresh(kind, &url).await;
        let t = T::new(fresh.store.clone());
        let place =
            [("x-vercel-ip-country", "CA"), ("x-vercel-ip-country-region", "ON"), ("x-vercel-ip-city", "Toronto")];
        t.send_as(r#"{"k":"pageview","u":"https://example.com/","i":"rt1"}"#, "203.0.113.1", CHROME, &place).await;
        assert_eq!(t.get("/api/realtime").await.get("cities"), None, "{kind}");
        let live = t.get("/api/realtime?cities=1").await;
        assert_eq!(
            live.at("cities"),
            &Value::Array(vec![
                runlight::obj! { "country" => "CA", "region" => "CA-ON", "city" => "Toronto", "visitors" => 1 }
            ]),
            "{kind}"
        );
        assert_eq!(live.at("devices"), &Value::Array(vec![runlight::obj! { "value" => "desktop", "visitors" => 1 }]));
        assert_eq!(live.at("recent").as_array().unwrap()[0].at("browser"), &Value::from("Chrome"), "{kind}");
        // A share link sees how many are here and from where by country, but no feed and no cities, asked or not.
        let made = t.call("POST", "/api/shares", "{}", &[("authorization", "Bearer secret")]).await;
        let share = made.json_body().unwrap().at("share").at("id").as_str().unwrap().to_string();
        let shared = t.call("GET", "/api/realtime?cities=1", "", &[("x-runlight-share", &share)]).await;
        let shared = shared.json_body().unwrap();
        assert_eq!(num(shared.at("visitors")), 1.0, "{kind}");
        assert_eq!(shared.at("recent"), &Value::Array(vec![]), "{kind}");
        assert_eq!(shared.get("cities"), None, "{kind}");
        // Vitals are a share link's to read, as the other reports are.
        let vitals = t.call("GET", "/api/vitals?period=today", "", &[("x-runlight-share", &share)]).await;
        assert_eq!(vitals.status, 200, "{kind}");
        fresh.done().await;
    }
}
