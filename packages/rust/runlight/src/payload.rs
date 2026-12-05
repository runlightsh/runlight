//! What the tracker sends, after validation. Anything malformed is dropped.

use crate::http::Url;
use crate::js::{self, Object, Value};

/// A page's Core Web Vitals as they are stored: times in milliseconds and layout shift in thousandths, each rounded
/// (see [`round_vital`]), or `None` when the browser could not measure it. INP is `None` on a page nobody
/// interacted with.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Vitals {
    /// Largest Contentful Paint.
    pub lcp: Option<i64>,
    /// Interaction to Next Paint.
    pub inp: Option<i64>,
    /// Cumulative Layout Shift, in thousandths.
    pub cls: Option<i64>,
    /// First Contentful Paint.
    pub fcp: Option<i64>,
    /// Time to First Byte.
    pub ttfb: Option<i64>,
}

/// A tracker hit.
#[derive(Clone, Debug, PartialEq)]
pub struct Payload {
    /// `pageview`, `event`, `engagement`, or `vitals`.
    pub kind: &'static str,
    /// The site id the script was given, or empty.
    pub site: String,
    /// The page's URL.
    pub url: Url,
    /// The referrer.
    pub referrer: String,
    /// The page's title.
    pub title: String,
    /// The screen's width.
    pub screen_width: Option<i64>,
    /// The screen's height.
    pub screen_height: Option<i64>,
    /// The browser's language.
    pub language: String,
    /// An event's name.
    pub name: String,
    /// An event's properties.
    pub props: Option<Object>,
    /// The pageview's id.
    pub pageview_id: String,
    /// Engaged time an engagement ping reports.
    pub engaged_ms: i64,
    /// The deepest scroll, percent.
    pub scroll: Option<i64>,
    /// A page's Core Web Vitals, on a `vitals` hit.
    pub vitals: Option<Vitals>,
}

/// The longest body a tracker hit can be.
pub const MAX_BODY: usize = 8 * 1024;
/// One engagement ping covers at most the 30 minutes a session can idle.
const MAX_ENGAGED_MS: i64 = 30 * 60 * 1000;
const MAX_PROPS: usize = 30;

/// A string as it came, cut to `max` UTF-16 units: for a URL, which the parser then encodes.
fn str_(value: Option<&Value>, max: usize) -> String {
    match value {
        Some(Value::String(s)) => js::head16(s, max),
        _ => String::new(),
    }
}

/// Text as every database can keep it: without U+0000, which Postgres refuses. Half a surrogate pair, which is
/// no character, is U+FFFD already by the time text is a Rust string.
pub fn tidy(text: &str) -> String {
    text.chars().filter(|c| *c != '\0').collect()
}

/// Tidied text cut to `max` characters (code points), so a character such as an emoji is never cut in half.
pub fn clean_text(text: &str, max: usize) -> String {
    text.chars().filter(|c| *c != '\0').take(max).collect()
}

/// A string the tracker sent, as it is stored.
fn stored(value: Option<&Value>, max: usize) -> String {
    match value {
        Some(Value::String(s)) => clean_text(s, max),
        _ => String::new(),
    }
}

fn int(value: Option<&Value>, min: i64, max: i64) -> Option<i64> {
    let n = value?.finite()?;
    Some((js::round(n) as i64).clamp(min, max).min(max).max(min))
}

/// No page takes a minute to paint; anything longer is a clock that jumped, and is dropped.
const MAX_VITAL_MS: f64 = 60_000.0;

/// A time as it is kept: rounded up to 10 ms, or 100 ms past ten seconds. Up, so a value never grades better
/// than it was: Google's lines all fall on a step, and 2501 ms is kept as 2510, over the 2500 line, where
/// rounding to the nearest would keep it as 2500, good. The steps keep the values a report sorts through few.
pub fn round_vital(ms: f64) -> i64 {
    let step = if ms <= 10_000.0 { 10.0 } else { 100.0 };
    ((ms / step).ceil() * step) as i64
}

/// Layout shift in thousandths, rounded up for the same reason: to one thousandth up to 1, then to ten, up
/// to 10. Google's lines (0.1 and 0.25) fall on a step.
pub fn round_shift(score: f64) -> i64 {
    // In whole ten-thousandths first, as the tracker sends it, so 0.07 is 700 and not 70.00000000000001 thousandths.
    let ten_thousandths = js::round(score.min(10.0) * 10_000.0);
    if ten_thousandths <= 10_000.0 {
        (ten_thousandths / 10.0).ceil() as i64
    } else {
        ((ten_thousandths / 100.0).ceil() * 10.0) as i64
    }
}

fn vitals(value: Option<&Value>) -> Option<Vitals> {
    let Some(v @ Value::Object(_)) = value else { return None };
    let number = |key: &str| match v.get(key) {
        Some(Value::Number(n)) if n.is_finite() => Some(*n),
        _ => None,
    };
    let time = |key: &str| number(key).filter(|x| *x >= 0.0 && *x <= MAX_VITAL_MS).map(round_vital);
    let shift = number("c").filter(|x| *x >= 0.0).map(round_shift);
    let out = Vitals { lcp: time("l"), inp: time("i"), cls: shift, fcp: time("f"), ttfb: time("t") };
    (out != Vitals::default()).then_some(out)
}

/// The events the tracker sends on its own for a link that was followed, each with the link as `url`.
const LINK_EVENTS: [&str; 2] = ["Outbound link", "File download"];

/// An automatic link event's `url` without its query string or fragment, as page paths are kept, since tokens and
/// email addresses ride in them. Done here rather than in the tracker, which has no bytes to spare, and so a
/// tracker cached from before is held to it too.
fn link_props(name: &str, given: Option<Object>) -> Option<Object> {
    let mut given = given?;
    if LINK_EVENTS.contains(&name)
        && let Some(Value::String(url)) = given.get("url")
    {
        let cut = url.split(['?', '#']).next().unwrap_or("").to_string();
        given.set("url", cut);
    }
    Some(given)
}

fn props(value: Option<&Value>) -> Option<Object> {
    let Some(Value::Object(o)) = value else { return None };
    let mut out = Object::new();
    let mut count = 0;
    for (key, raw) in o.iter() {
        if count >= MAX_PROPS {
            break;
        }
        let k = clean_text(js::trim(&tidy(key)), 60);
        if k.is_empty() {
            continue;
        }
        let text = match raw {
            Value::String(s) => clean_text(s, 500),
            Value::Number(n) if n.is_finite() => js::format_number(*n),
            Value::Bool(b) => b.to_string(),
            _ => continue,
        };
        // A prop named __proto__ is kept like any other, as the SDK's object with no prototype keeps it.
        out.set(k, text);
        count += 1;
    }
    (count > 0).then_some(out)
}

/// The hit in a tracker's body, or `None` when anything about it is wrong.
pub fn parse_payload(text: &str) -> Option<Payload> {
    if js::len16(text) > MAX_BODY {
        return None;
    }
    let body = js::parse(text).ok()?;
    if !body.is_object() {
        return None;
    }
    let kind = match body.get("k") {
        Some(Value::String(k)) if k == "pageview" => "pageview",
        Some(Value::String(k)) if k == "event" => "event",
        Some(Value::String(k)) if k == "engagement" => "engagement",
        Some(Value::String(k)) if k == "vitals" => "vitals",
        _ => return None,
    };
    let url = Url::parse(&str_(body.get("u"), 2048))?;
    let protocol = url.protocol();
    if protocol != "http:" && protocol != "https:" {
        return None;
    }
    let name = js::trim(&stored(body.get("n"), 120)).to_string();
    if kind == "event" && name.is_empty() {
        return None;
    }
    let pageview_id = str_(body.get("i"), 32);
    if !pageview_id.is_empty() && !pageview_id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    if (kind == "engagement" || kind == "vitals") && pageview_id.is_empty() {
        return None;
    }
    let measured = if kind == "vitals" { vitals(body.get("v")) } else { None };
    if kind == "vitals" && measured.is_none() {
        return None;
    }
    let props = if kind == "event" { link_props(&name, props(body.get("p"))) } else { None };
    Some(Payload {
        kind,
        site: stored(body.get("s"), 64),
        url,
        referrer: str_(body.get("r"), 2048),
        title: stored(body.get("t"), 500),
        screen_width: int(body.get("w"), 0, 20000),
        screen_height: int(body.get("h"), 0, 20000),
        language: stored(body.get("l"), 35),
        name,
        props,
        pageview_id,
        engaged_ms: if kind == "engagement" { int(body.get("e"), 0, MAX_ENGAGED_MS).unwrap_or(0) } else { 0 },
        scroll: int(body.get("d"), 0, 100),
        vitals: measured,
    })
}
