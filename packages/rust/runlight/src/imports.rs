//! Daily totals imported from another service, such as Plausible, whose exports hold totals rather than
//! visits (imports.ts). The dashboard turns an export into Runlight's own daily totals; here they are checked
//! and held as an import in review, then kept (when they become built days every report reads) or thrown
//! away. A kept import can be taken back later. Only days before the site's first visit here are taken, so
//! nothing is counted twice.

use std::collections::{HashMap, HashSet};

use crate::error::Error;
use crate::importers::ImportError;
use crate::js::{self, Value};
use crate::obj;
use crate::query::SESSION_DIMENSIONS;
use crate::re::{js_re, test};
use crate::runlight::Runlight;
use crate::store::{ImportRow, ImportedRollup};
use crate::time::{add_days, local_date, start_of};

/// Where imported totals can come from.
pub const IMPORT_SOURCES: [&str; 1] = ["plausible"];

/// Rows one request may carry.
pub const MAX_IMPORT_ROWS: usize = 50_000;

/// An import as the API shows it, with its days and totals.
pub async fn import_summary(rl: &Runlight, row: &ImportRow) -> Result<Value, Error> {
    Ok(rl.store().import_totals(&row.site, &row.id).await?.summary(row))
}

/// Starts an import in review. One left in review before is thrown away, since only the newest is reviewed.
pub async fn start_import(rl: &Runlight, site: &str, source: Option<&Value>) -> Result<ImportRow, ImportError> {
    let Some(source) = source.and_then(Value::as_str).filter(|s| IMPORT_SOURCES.contains(s)) else {
        let named = js::str_or_empty(source);
        return Err(ImportError::new(
            format!("Runlight cannot import from {named}"),
            "import_source",
            &[("source", &named)],
        ));
    };
    for old in rl.store().imports(site).await? {
        if old.state == "review" {
            rl.store().delete_import(site, &old.id).await?;
        }
    }
    let row = ImportRow {
        id: crate::hash::new_id(),
        site: site.to_string(),
        source: source.to_string(),
        state: "review".into(),
        created_at: rl.now(),
        kept_at: None,
    };
    rl.store().create_import(&row).await?;
    Ok(row)
}

/// Whether a day the pattern lets through is one its month has.
fn real_day(day: &str) -> bool {
    let (y, m, d) = (
        day[0..4].parse::<i64>().unwrap_or(0),
        day[5..7].parse::<i64>().unwrap_or(0),
        day[8..10].parse::<i64>().unwrap_or(0),
    );
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let most = match m {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    d <= most
}

/// A row as it was sent, checked, or `None` when it cannot be taken.
fn read_row(raw: &Value) -> Option<ImportedRollup> {
    if !raw.is_object() {
        return None;
    }
    // A real date: the shape, and a day the month has.
    let day = raw.get("day").and_then(Value::as_str)?;
    if !test(js_re!(r"^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$"), day) || !real_day(day) {
        return None;
    }
    let dim = raw.get("dim").and_then(Value::as_str)?;
    if !(dim.is_empty() || dim == "page" || dim == "event" || SESSION_DIMENSIONS.iter().any(|(d, _)| *d == dim)) {
        return None;
    }
    let value = match raw.get("value") {
        None | Some(Value::Null) => "",
        Some(Value::String(s)) => s.as_str(),
        Some(_) => return None,
    };
    if js::len16(value) > 1000 || dim.is_empty() != value.is_empty() {
        return None;
    }
    let number = |key: &str| match raw.get(key) {
        None | Some(Value::Null) => Some(0.0),
        Some(Value::Number(n)) if js::is_integer(*n) && *n >= 0.0 && *n <= 1e12 => Some(*n),
        Some(_) => None,
    };
    Some(ImportedRollup {
        day: day.to_string(),
        dim: dim.to_string(),
        value: value.to_string(),
        visitors: number("visitors")?,
        visits: number("visits")?,
        pageviews: number("pageviews")?,
        bounced: number("bounced")?,
        duration: number("duration")?,
        engaged: number("engaged")?,
        views: number("views")?,
        scroll_sum: number("scrollSum")?,
        scroll_n: number("scrollN")?,
        events: number("events")?,
    })
}

/// Adds rows to an import in review, every day sent whole. A day is taken only when it comes before the
/// site's first visit here and before today, and no other import or built day has it; rows of other days
/// are left out, and their days counted as skipped. Answers `{ addedDays, skippedDays, rows }`.
pub async fn add_import_rows(
    rl: &Runlight,
    site: &str,
    row: &ImportRow,
    raw: Option<&Value>,
) -> Result<Value, ImportError> {
    if row.state != "review" {
        return Err(ImportError::new("This import is kept already", "import_kept", &[]));
    }
    let items = match raw {
        Some(Value::Array(items)) if items.len() <= MAX_IMPORT_ROWS => items,
        _ => {
            return Err(ImportError::new(
                format!("Send 0 to {MAX_IMPORT_ROWS} rows at a time"),
                "import_rows_bad",
                &[("row", "0")],
            ));
        }
    };
    // Two rows for one value of one day are added together, as a day's rows are one total each.
    let mut rows: Vec<ImportedRollup> = Vec::new();
    let mut at: HashMap<(String, String, String), usize> = HashMap::new();
    for (i, item) in items.iter().enumerate() {
        let Some(r) = read_row(item) else {
            let index = i.to_string();
            return Err(ImportError::new(
                format!("Row {i} is not a day's totals"),
                "import_rows_bad",
                &[("row", &index)],
            ));
        };
        let key = (r.day.clone(), r.dim.clone(), r.value.clone());
        if let Some(&n) = at.get(&key) {
            let before = &mut rows[n];
            before.visitors += r.visitors;
            before.visits += r.visits;
            before.pageviews += r.pageviews;
            before.bounced += r.bounced;
            before.duration += r.duration;
            before.engaged += r.engaged;
            before.views += r.views;
            before.scroll_sum += r.scroll_sum;
            before.scroll_n += r.scroll_n;
            before.events += r.events;
        } else {
            at.insert(key, rows.len());
            rows.push(r);
        }
    }
    let timezone = rl.site(Some(site)).map(|s| s.timezone).unwrap_or_else(|| "UTC".into());
    let store = rl.store();
    let today = local_date(rl.now(), &timezone);
    let until = match store.first_seen(site).await? {
        None => today,
        Some(first) => local_date(first, &timezone).min(today),
    };
    let built = store.built_days(site).await?;
    let taken = store.imported_days(site).await?;
    let mut days: Vec<String> = rows.iter().map(|r| r.day.clone()).collect::<HashSet<_>>().into_iter().collect();
    days.sort();
    let keep: Vec<String> = days
        .iter()
        .filter(|day| **day < until && !built.contains(*day) && taken.get(*day).is_none_or(|owner| *owner == row.id))
        .cloned()
        .collect();
    let kept: HashSet<&String> = keep.iter().collect();
    let chosen: Vec<ImportedRollup> = rows.iter().filter(|r| kept.contains(&r.day)).cloned().collect();
    let spans: Vec<(String, i64, i64)> = keep
        .iter()
        .map(|day| (day.clone(), start_of(day, &timezone, 0), start_of(&add_days(day, 1), &timezone, 0)))
        .collect();
    store.put_import_days(site, &row.id, &spans, &chosen).await?;
    Ok(obj! { "addedDays" => keep.len(), "skippedDays" => days.len() - keep.len(), "rows" => chosen.len() })
}
