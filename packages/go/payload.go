package runlight

import (
	"math"
	"regexp"
	"strings"

	"runlight.sh/go/internal/js"
	"runlight.sh/go/internal/whatwg"
)

// Vitals is a page's Core Web Vitals as they are stored: times in milliseconds and layout shift in thousandths,
// each rounded (see roundVital), or nil when the browser could not measure it. INP is nil on a page nobody
// interacted with.
type Vitals struct {
	LCP  *int64
	INP  *int64
	CLS  *int64
	FCP  *int64
	TTFB *int64
}

// Payload is what the tracker sends, after validation. Anything malformed is dropped.
type Payload struct {
	// Kind is pageview, event, engagement, or vitals.
	Kind         string
	Site         string
	URL          *whatwg.URL
	Referrer     string
	Title        string
	ScreenWidth  *int
	ScreenHeight *int
	Language     string
	Name         string
	Props        *js.Object
	PageviewID   string
	EngagedMs    int64
	Scroll       *int
	// Vitals is what a vitals hit measured, nil on any other kind.
	Vitals *Vitals
}

// MaxBody is the longest tracker body read, in UTF-16 code units.
const MaxBody = 8 * 1024

// maxEngagedMs: one engagement ping covers at most the 30 minutes a session can idle.
const maxEngagedMs = 30 * 60 * 1000

const maxProps = 30

// payloadStr is a string as it came, cut to max UTF-16 units: for a URL, which the parser then encodes.
func payloadStr(value any, max int) string {
	s, ok := value.(string)
	if !ok {
		return ""
	}
	return head16(s, max)
}

// payloadStored is a string the tracker sent, as it is stored.
func payloadStored(value any, max int) string {
	s, ok := value.(string)
	if !ok {
		return ""
	}
	return cleanText(s, max)
}

func payloadInt(value any, min, max float64) *int {
	n, ok := value.(float64)
	if !ok || math.IsNaN(n) || math.IsInf(n, 0) {
		return nil
	}
	v := int(math.Min(max, math.Max(min, js.Round(n))))
	return &v
}

func payloadProps(value any) *js.Object {
	o, ok := value.(*js.Object)
	if !ok {
		return nil
	}
	out := &js.Object{}
	count := 0
	for _, key := range o.Keys() {
		if count >= maxProps {
			break
		}
		k := cleanText(jsTrim(tidy(key)), 60)
		if k == "" {
			continue
		}
		var value string
		switch raw := o.Value(key).(type) {
		case string:
			value = cleanText(raw, 500)
		case float64:
			if math.IsNaN(raw) || math.IsInf(raw, 0) {
				continue
			}
			value = js.FormatNumber(raw)
		case bool:
			value = js.String(raw)
		default:
			continue
		}
		// A prop named __proto__ is kept like any other rather than lost.
		out.Set(k, value)
		count++
	}
	if count == 0 {
		return nil
	}
	return out
}

// maxVitalMs: no page takes a minute to paint; anything longer is a clock that jumped, and is dropped.
const maxVitalMs = 60_000

// roundVital is a time as it is kept: rounded up to 10 ms, or 100 ms past ten seconds. Up, so a value never
// grades better than it was: Google's lines all fall on a step, and 2501 ms is kept as 2510, over the 2500
// line, where rounding to the nearest would keep it as 2500, good. The steps keep the values a report sorts
// through few.
func roundVital(ms float64) int64 {
	step := 10.0
	if ms > 10_000 {
		step = 100
	}
	return int64(math.Ceil(ms/step) * step)
}

// roundShift is layout shift in thousandths, rounded up for the same reason: to one thousandth up to 1, then
// to ten, up to 10. Google's lines (0.1 and 0.25) fall on a step.
func roundShift(score float64) int64 {
	// In whole ten-thousandths first, as the tracker sends it, so 0.07 is 700 and not 70.00000000000001 thousandths.
	tenThousandths := js.Round(math.Min(10, score) * 10_000)
	if tenThousandths <= 10_000 {
		return int64(math.Ceil(tenThousandths / 10))
	}
	return int64(math.Ceil(tenThousandths/100) * 10)
}

func payloadVitals(value any) *Vitals {
	v, ok := value.(*js.Object)
	if !ok {
		return nil
	}
	time := func(key string) *int64 {
		x, ok := v.Value(key).(float64)
		if !ok || math.IsNaN(x) || math.IsInf(x, 0) || x < 0 || x > maxVitalMs {
			return nil
		}
		n := roundVital(x)
		return &n
	}
	var shift *int64
	if c, ok := v.Value("c").(float64); ok && !math.IsNaN(c) && !math.IsInf(c, 0) && c >= 0 {
		n := roundShift(c)
		shift = &n
	}
	out := &Vitals{LCP: time("l"), INP: time("i"), CLS: shift, FCP: time("f"), TTFB: time("t")}
	if out.LCP == nil && out.INP == nil && out.CLS == nil && out.FCP == nil && out.TTFB == nil {
		return nil
	}
	return out
}

// linkEvents are the events the tracker sends on its own for a link that was followed, each with the link as url.
var linkEvents = map[string]bool{"Outbound link": true, "File download": true}

// linkProps takes an automatic link event's url without its query string or fragment, as page paths are kept,
// since tokens and email addresses ride in them. Done here rather than in the tracker, which has no bytes to
// spare, and so a tracker cached from before is held to it too.
func linkProps(name string, given *js.Object) *js.Object {
	if given == nil || !linkEvents[name] || !given.Has("url") {
		return given
	}
	url, _ := given.Value("url").(string)
	if at := strings.IndexAny(url, "?#"); at >= 0 {
		given.Set("url", url[:at])
	}
	return given
}

var alphanumeric = regexp.MustCompile(`^[A-Za-z0-9]+$`)

// ParsePayload reads a tracker body, nil when it is malformed.
func ParsePayload(text string) *Payload {
	if len16(text) > MaxBody {
		return nil
	}
	parsed, err := js.Parse(text)
	if err != nil {
		return nil
	}
	body, ok := parsed.(*js.Object)
	if !ok {
		return nil
	}
	kind, _ := body.Value("k").(string)
	if kind != "pageview" && kind != "event" && kind != "engagement" && kind != "vitals" {
		return nil
	}
	u, err := whatwg.Parse(payloadStr(body.Value("u"), 2048))
	if err != nil {
		return nil
	}
	if u.Protocol != "http:" && u.Protocol != "https:" {
		return nil
	}
	name := jsTrim(payloadStored(body.Value("n"), 120))
	if kind == "event" && name == "" {
		return nil
	}
	pageviewID := payloadStr(body.Value("i"), 32)
	if pageviewID != "" && !alphanumeric.MatchString(pageviewID) {
		return nil
	}
	if (kind == "engagement" || kind == "vitals") && pageviewID == "" {
		return nil
	}
	var measured *Vitals
	if kind == "vitals" {
		if measured = payloadVitals(body.Value("v")); measured == nil {
			return nil
		}
	}
	p := &Payload{
		Kind:         kind,
		Site:         payloadStored(body.Value("s"), 64),
		URL:          u,
		Referrer:     payloadStr(body.Value("r"), 2048),
		Title:        payloadStored(body.Value("t"), 500),
		ScreenWidth:  payloadInt(body.Value("w"), 0, 20000),
		ScreenHeight: payloadInt(body.Value("h"), 0, 20000),
		Language:     payloadStored(body.Value("l"), 35),
		Name:         name,
		PageviewID:   pageviewID,
		Scroll:       payloadInt(body.Value("d"), 0, 100),
		Vitals:       measured,
	}
	if kind == "event" {
		p.Props = linkProps(name, payloadProps(body.Value("p")))
	}
	if kind == "engagement" {
		if e := payloadInt(body.Value("e"), 0, maxEngagedMs); e != nil {
			p.EngagedMs = int64(*e)
		}
	}
	return p
}
