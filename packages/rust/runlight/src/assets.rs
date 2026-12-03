//! The dashboard, its locales and maps, the trackers, the element picker, and
//! the AI agents' address lists:
//! the TypeScript SDK's built files, copied into assets/ by
//! scripts/rust-assets.mts, so this crate serves the very same bytes.

use std::sync::LazyLock;

use crate::js::{self, Value};

/// The dashboard's script.
pub const DASHBOARD_JS: &str = include_str!("../assets/dashboard.js");
/// The dashboard's style sheet.
pub const DASHBOARD_CSS: &str = include_str!("../assets/dashboard.css");
/// The world map the dashboard draws countries on.
pub const WORLD_JSON: &str = include_str!("../assets/world.json");
/// The places the live map draws cities at.
pub const PLACES_JSON: &str = include_str!("../assets/places.json");
/// The tracker, with its click rules still a placeholder.
pub const TRACKER: &str = include_str!("../assets/tracker.js");
/// The tracker that also measures Core Web Vitals, for a site that turned them on.
pub const TRACKER_VITALS: &str = include_str!("../assets/tracker-vitals.js");
/// The element picker, with its target, hosts, return address, and nonce still placeholders.
pub const PICKER: &str = include_str!("../assets/picker.js");
/// The picker's relay page script, which hands a pick to the dashboard tab that asked for it.
pub const PICK_RELAY: &str = include_str!("../assets/pick-return.js");
/// The address lists AI companies publish for their agents, as this version came with them.
pub const AGENT_RANGES_JSON: &str = include_str!("../assets/agent-ranges.json");

const BUILD: &str = include_str!("../assets/build.json");
const LOCALES_JSON: &str = include_str!("../assets/locales.json");

/// The hashes and icon the build recorded.
pub struct Build {
    /// The dashboard's script and style sheet's hash.
    pub dashboard_hash: String,
    /// The world map's hash.
    pub world_hash: String,
    /// The live map's places' hash.
    pub places_hash: String,
    /// The locales' hash.
    pub locales_hash: String,
    /// The tracker's hash.
    pub tracker_hash: String,
    /// The tracker with Core Web Vitals' hash.
    pub tracker_vitals_hash: String,
    /// How large the tracker is gzipped, plain and with Core Web Vitals.
    pub tracker_bytes: f64,
    /// See `tracker_bytes`.
    pub tracker_vitals_bytes: f64,
}

/// What assets/build.json says.
pub static BUILD_INFO: LazyLock<Build> = LazyLock::new(|| {
    let v = js::parse(BUILD).expect("assets/build.json is JSON");
    let s = |k: &str| js::str_or_empty(v.get(k));
    Build {
        dashboard_hash: s("dashboardHash"),
        world_hash: s("worldHash"),
        places_hash: s("placesHash"),
        locales_hash: s("localesHash"),
        tracker_hash: s("trackerHash"),
        tracker_vitals_hash: s("trackerVitalsHash"),
        tracker_bytes: js::opt_number(v.get("trackerBytes")),
        tracker_vitals_bytes: js::opt_number(v.get("trackerVitalsBytes")),
    }
});

/// The email logo's bytes: the mark as a 96 pixel PNG, which assets/build.json holds as base64, decoded the
/// first time it is asked for. Each install serves it at `<base>/logo.png` for its emails.
pub static LOGO_PNG: LazyLock<Vec<u8>> = LazyLock::new(|| {
    let v = js::parse(BUILD).expect("assets/build.json is JSON");
    crate::geo::atob(&js::str_or_empty(v.get("logoPng"))).expect("assets/build.json's logoPng is base64")
});

/// Every language's messages as the JSON text the dashboard reads, English first, in the build's order.
pub static LOCALE_TEXTS: LazyLock<Vec<(String, String)>> = LazyLock::new(|| {
    let v = js::parse(LOCALES_JSON).expect("assets/locales.json is JSON");
    let Value::Object(o) = v else { return Vec::new() };
    o.iter().map(|(k, v)| (k.to_string(), js::str_or_empty(Some(v)))).collect()
});

/// The languages other than English the dashboard loads on demand (the SDK's `LOCALES`), and their text.
pub fn locales() -> impl Iterator<Item = &'static (String, String)> {
    LOCALE_TEXTS.iter().filter(|(k, _)| k != "en")
}
