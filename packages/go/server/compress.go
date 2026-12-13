package server

import (
	"bytes"
	"compress/gzip"
	"math"
	"regexp"
	"strconv"
	"strings"
	"sync"

	runlight "runlight.sh/go"
	"runlight.sh/go/internal/js"
)

// minCompressed is the smallest body compressed: smaller ones gain too little to be worth the work, and can come out larger.
const minCompressed = 1024

// keptBodies is how many compressed bodies are kept, each under its validator, so the tracker and dashboard are compressed once.
const keptBodies = 64

var (
	compressible = regexp.MustCompile(`^(text/|application/(javascript|json|manifest\+json)|image/svg\+xml)`)
	publicCache  = regexp.MustCompile(`\bpublic\b`)
	noTransform  = regexp.MustCompile(`\bno-transform\b`)
	immutable    = regexp.MustCompile(`\bimmutable\b`)
	variesByIt   = regexp.MustCompile(`(?i)\baccept-encoding\b`)
)

// acceptsGzip reports whether an Accept-Encoding header takes gzip: named, or by "*", with a weight above zero.
func acceptsGzip(header string) bool {
	if header == "" {
		return false
	}
	star := false
	for _, part := range strings.Split(header, ",") {
		params := strings.Split(strings.ToLower(js.Trim(part)), ";")
		name := params[0]
		weight := 1.0
		for _, p := range params[1:] {
			if p = js.Trim(p); strings.HasPrefix(p, "q=") {
				weight = js.Number(p[2:])
				break
			}
		}
		wanted := !math.IsNaN(weight) && !math.IsInf(weight, 0) && weight > 0
		if name == "gzip" || name == "x-gzip" {
			return wanted
		}
		if name == "*" {
			star = wanted
		}
	}
	return star
}

// compressor gzips what the standalone server sends to anyone, for a server with no proxy in front to do it.
// Only public responses: the tracker, the dashboard's scripts, styles, and data, and the sign-in pages' script
// and styles. A page or an answer with anything private in it is never compressed, so no secret is ever
// compressed beside text a visitor chose, which is what BREACH reads secrets from. Each public response says
// it varies by Accept-Encoding, compressed or not, so a cache in between keeps the two apart.
type compressor struct {
	mu    sync.Mutex
	kept  map[string][]byte
	order []string
}

func newCompressor() *compressor {
	return &compressor{kept: map[string][]byte{}}
}

// compress is the answer as it goes out: the same one when it is not public, else a copy that varies by
// Accept-Encoding and is gzipped when the request takes it and it is worth it.
func (c *compressor) compress(request *runlight.Request, response *runlight.Response) *runlight.Response {
	if response == nil {
		return nil
	}
	cacheControl := response.Header.Get("cache-control")
	if !publicCache.MatchString(cacheControl) || noTransform.MatchString(cacheControl) {
		return response
	}
	// A copy, since an answer's headers may be shared with the next request's.
	headers := response.Header.Clone()
	if !variesByIt.MatchString(headers.Get("vary")) {
		headers.Append("vary", "Accept-Encoding")
	}
	out := &runlight.Response{Status: response.Status, Header: headers, Body: response.Body}
	body := response.Body
	if response.Status != 200 || request.Method != "GET" || len(body) == 0 || headers.Has("content-encoding") ||
		!compressible.MatchString(headers.Get("content-type")) || !acceptsGzip(request.Header.Get("accept-encoding")) || len(body) < minCompressed {
		return out
	}
	// An immutable asset is named by its content, and anything else public carries an etag that changes with it.
	key, keep := "", true
	if etag := headers.Get("etag"); etag != "" {
		key = request.Parsed().Pathname + " " + etag
	} else if immutable.MatchString(cacheControl) {
		key = request.Parsed().Pathname
	} else {
		keep = false
	}
	var packed []byte
	if keep {
		c.mu.Lock()
		packed = c.kept[key]
		c.mu.Unlock()
	}
	if packed == nil {
		// Kept bodies are compressed once, so they take the smallest; the rest the usual level, at less cost.
		level := gzip.DefaultCompression
		if keep {
			level = gzip.BestCompression
		}
		var err error
		if packed, err = gzipBody(body, level); err != nil {
			return out
		}
		if keep {
			c.mu.Lock()
			if _, has := c.kept[key]; !has {
				if len(c.order) >= keptBodies {
					delete(c.kept, c.order[0])
					c.order = c.order[1:]
				}
				c.kept[key] = packed
				c.order = append(c.order, key)
			}
			c.mu.Unlock()
		}
	}
	headers.Set("content-encoding", "gzip")
	headers.Set("content-length", strconv.Itoa(len(packed)))
	out.Body = packed
	return out
}

func gzipBody(body []byte, level int) ([]byte, error) {
	var b bytes.Buffer
	w, err := gzip.NewWriterLevel(&b, level)
	if err != nil {
		return nil, err
	}
	if _, err := w.Write(body); err != nil {
		return nil, err
	}
	if err := w.Close(); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}
