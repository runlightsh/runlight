package runlight

// Daily totals imported from another service, such as Plausible, whose
// exports hold totals rather than visits. The dashboard turns an export into
// Runlight's own daily totals; here they are checked and held as an import in
// review, then kept (when they become built days every report reads) or
// thrown away. A kept import can be taken back later. Only days before the
// site's first visit here are taken, so nothing is counted twice.

import (
	"context"
	"math"
	"regexp"
	"slices"
	"strconv"
	"time"

	"runlight.sh/go/internal/js"
)

// ImportSources are where imported totals can come from.
var ImportSources = []string{"plausible"}

// MaxImportRows is the most rows one request may carry.
const MaxImportRows = 50_000

var (
	importDate    = regexp.MustCompile(`^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$`)
	importMetrics = []string{"visitors", "visits", "pageviews", "bounced", "duration", "engaged", "views", "scrollSum", "scrollN", "events"}
)

// importDim reports whether a built day keeps a report: its own totals (""), pages, events, and each visit dimension.
func importDim(dim string) bool {
	return dim == "" || dim == "page" || dim == "event" || IsSessionDimension(dim)
}

// ImportRowsError is why rows or an import were refused.
type ImportRowsError struct{ CodedError }

func importRowsError(message, code string, params ...string) error {
	return &ImportRowsError{coded(message, code, params...)}
}

// ImportSummary is an import as the API shows it, with its days and totals.
type ImportSummary struct {
	ID        string `json:"id"`
	Source    string `json:"source"`
	State     string `json:"state"`
	CreatedAt int64  `json:"createdAt"`
	KeptAt    *int64 `json:"keptAt"`
	From      string `json:"from"`
	To        string `json:"to"`
	Days      int64  `json:"days"`
	Visitors  int64  `json:"visitors"`
	Visits    int64  `json:"visits"`
	Pageviews int64  `json:"pageviews"`
}

func summaryOf(row ImportRow, t ImportTotals) ImportSummary {
	return ImportSummary{ID: row.ID, Source: row.Source, State: row.State, CreatedAt: row.CreatedAt, KeptAt: row.KeptAt,
		From: t.From, To: t.To, Days: t.Days, Visitors: t.Visitors, Visits: t.Visits, Pageviews: t.Pageviews}
}

// ImportSummaryOf is an import with its days and totals.
func ImportSummaryOf(ctx context.Context, r *Runlight, row ImportRow) (ImportSummary, error) {
	t, err := r.Store.ImportTotals(ctx, row.Site, row.ID)
	return summaryOf(row, t), err
}

// StartImport starts an import in review. One left in review before is
// thrown away, since only the newest is reviewed.
func StartImport(ctx context.Context, r *Runlight, site string, source any) (ImportRow, error) {
	name, ok := source.(string)
	if !ok || !slices.Contains(ImportSources, name) {
		given := ""
		if source != nil {
			given = js.String(source)
		}
		return ImportRow{}, importRowsError("Runlight cannot import from "+given, "import_source", "source", given)
	}
	old, err := r.Store.Imports(ctx, site)
	if err != nil {
		return ImportRow{}, err
	}
	for _, o := range old {
		if o.State == "review" {
			if err := r.Store.DeleteImport(ctx, site, o.ID); err != nil {
				return ImportRow{}, err
			}
		}
	}
	row := ImportRow{ID: randomID(12), Site: site, Source: name, State: "review", CreatedAt: r.now()}
	return row, r.Store.CreateImport(ctx, row)
}

// readImportRow is a row as it was sent, checked, or false when it cannot be taken.
func readImportRow(raw any) (ImportedRollup, bool) {
	o, ok := raw.(*js.Object)
	if !ok || o == nil {
		return ImportedRollup{}, false
	}
	// A real date: the shape, and a day the month has.
	day, ok := o.Value("day").(string)
	if !ok || !importDate.MatchString(day) {
		return ImportedRollup{}, false
	}
	if _, err := time.Parse(time.DateOnly, day); err != nil {
		return ImportedRollup{}, false
	}
	dim, ok := o.Value("dim").(string)
	if !ok || !importDim(dim) {
		return ImportedRollup{}, false
	}
	value := ""
	if v := o.Value("value"); v != nil {
		s, ok := v.(string)
		if !ok {
			return ImportedRollup{}, false
		}
		value = s
	}
	if js.Length16(value) > 1000 || (dim == "") != (value == "") {
		return ImportedRollup{}, false
	}
	n := [10]int64{}
	for i, k := range importMetrics {
		v := o.Value(k)
		if v == nil {
			continue
		}
		f, ok := v.(float64)
		if !ok || math.IsInf(f, 0) || f != math.Trunc(f) || f < 0 || f > 1e12 {
			return ImportedRollup{}, false
		}
		n[i] = int64(f)
	}
	return ImportedRollup{Day: day, Dim: dim, Value: value, Visitors: n[0], Visits: n[1], Pageviews: n[2], Bounced: n[3], Duration: n[4],
		Engaged: n[5], Views: n[6], ScrollSum: n[7], ScrollN: n[8], Events: n[9]}, true
}

// ImportRowsAdded is what one request of rows did.
type ImportRowsAdded struct {
	AddedDays   int `json:"addedDays"`
	SkippedDays int `json:"skippedDays"`
	Rows        int `json:"rows"`
}

// AddImportRows adds rows to an import in review, every day sent whole. A day
// is taken only when it comes before the site's first visit here and before
// today, and no other import or built day has it; rows of other days are left
// out, and their days counted as skipped.
func AddImportRows(ctx context.Context, r *Runlight, site string, row ImportRow, raw any) (ImportRowsAdded, error) {
	if row.State != "review" {
		return ImportRowsAdded{}, importRowsError("This import is kept already", "import_kept")
	}
	list, ok := raw.([]any)
	if !ok || len(list) > MaxImportRows {
		return ImportRowsAdded{}, importRowsError("Send 0 to "+strconv.Itoa(MaxImportRows)+" rows at a time", "import_rows_bad", "row", "0")
	}
	// Two rows for one value of one day are added together, as a day's rows are one total each.
	type rowKey struct{ day, dim, value string }
	index := map[rowKey]int{}
	rows := []ImportedRollup{}
	for i, item := range list {
		got, ok := readImportRow(item)
		if !ok {
			return ImportRowsAdded{}, importRowsError("Row "+strconv.Itoa(i)+" is not a day's totals", "import_rows_bad", "row", strconv.Itoa(i))
		}
		key := rowKey{got.Day, got.Dim, got.Value}
		if at, seen := index[key]; seen {
			b := &rows[at]
			b.Visitors += got.Visitors
			b.Visits += got.Visits
			b.Pageviews += got.Pageviews
			b.Bounced += got.Bounced
			b.Duration += got.Duration
			b.Engaged += got.Engaged
			b.Views += got.Views
			b.ScrollSum += got.ScrollSum
			b.ScrollN += got.ScrollN
			b.Events += got.Events
			continue
		}
		index[key] = len(rows)
		rows = append(rows, got)
	}
	s, ok := r.Site(site)
	if !ok {
		return ImportRowsAdded{}, importRowsError("Unknown site", "unknown_site")
	}
	first, err := r.Store.FirstSeen(ctx, site)
	if err != nil {
		return ImportRowsAdded{}, err
	}
	until := LocalDate(r.now(), s.Timezone)
	if first != nil {
		until = min(until, LocalDate(*first, s.Timezone))
	}
	built, err := r.Store.BuiltDays(ctx, site)
	if err != nil {
		return ImportRowsAdded{}, err
	}
	taken, err := r.Store.ImportedDays(ctx, site)
	if err != nil {
		return ImportRowsAdded{}, err
	}
	days := []string{}
	seen := map[string]bool{}
	for _, d := range rows {
		if !seen[d.Day] {
			seen[d.Day] = true
			days = append(days, d.Day)
		}
	}
	slices.Sort(days)
	kept := map[string]bool{}
	keep := []ImportDay{}
	for _, day := range days {
		owner, has := taken[day]
		if day < until && !built[day] && (!has || owner == row.ID) {
			kept[day] = true
			keep = append(keep, ImportDay{Day: day, Start: StartOf(day, s.Timezone, 0), End: StartOf(AddDays(day, 1), s.Timezone, 0)})
		}
	}
	chosen := []ImportedRollup{}
	for _, d := range rows {
		if kept[d.Day] {
			chosen = append(chosen, d)
		}
	}
	if err := r.Store.PutImportDays(ctx, site, row.ID, keep, chosen); err != nil {
		return ImportRowsAdded{}, err
	}
	return ImportRowsAdded{AddedDays: len(keep), SkippedDays: len(days) - len(keep), Rows: len(chosen)}, nil
}
