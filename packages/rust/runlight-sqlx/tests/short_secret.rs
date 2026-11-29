//! A secret or token short enough to guess is warned about once each, by Runlight::new and by its routes, and
//! Runlight still runs. The warnings go to stderr once a process, so the test runs itself again as a child
//! process and counts what that child said.

use runlight::{RoutesOptions, Runlight, RunlightOptions, TokenOption};

/// Set in the child, which builds the instances; the parent only reads what it printed.
const CHILD: &str = "RUNLIGHT_SHORT_SECRET_CHILD";

async fn build(secret: &str, token: &str) {
    let mut options = RunlightOptions::new(runlight_sqlx::connect(":memory:").await.unwrap());
    options.secret = Some(secret.into());
    let rl = Runlight::new(options).expect("a short secret still runs");
    rl.routes(RoutesOptions { token: TokenOption::Given(token.into()), ..RoutesOptions::default() })
        .expect("a short token still runs");
}

#[tokio::test]
async fn short_secret_child() {
    if std::env::var_os(CHILD).is_none() {
        return;
    }
    build(&"s".repeat(32), &"t".repeat(32)).await;
    eprintln!("-- long enough above, short below --");
    build(&"s".repeat(31), "short").await;
    build("tiny", "tiny").await;
}

#[test]
fn a_short_secret_or_token_is_warned_about_once_each_by_runlight_and_its_routes() {
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "short_secret_child", "--nocapture", "--test-threads=1"])
        .env(CHILD, "1")
        .env_remove("RUNLIGHT_SECRET")
        .env_remove("RUNLIGHT_TOKEN")
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let stderr = String::from_utf8_lossy(&output.stderr);
    let (before, after) = stderr.split_once("-- long enough above, short below --").expect("the child ran");
    assert!(!before.contains("Runlight: the"), "32 characters is long enough: {before}");
    let said: Vec<&str> = after.lines().filter(|line| line.starts_with("Runlight: the ")).collect();
    assert_eq!(said.len(), 2, "once for the secret and once for the token, however many are made: {said:?}");
    assert!(said[0].contains("the secret is only 31 characters long"), "{said:?}");
    assert!(said[1].contains("the token is only 5 characters long"), "{said:?}");
    for line in said {
        assert!(
            line.contains("openssl rand -hex 32") && !line.contains("short") && !line.contains(&"s".repeat(31)),
            "never the value itself: {line}"
        );
    }
}
