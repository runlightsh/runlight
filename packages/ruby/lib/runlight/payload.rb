# frozen_string_literal: true

require "json"

module Runlight
  # What the tracker sends, after validation. Anything malformed is dropped.
  #
  # A payload is a Hash {"kind" ("pageview", "event", "engagement", or "vitals"), "site", "url" (an Http::Url),
  # "referrer", "title", "screenWidth", "screenHeight", "language", "name", "props", "pageviewId", "engagedMs",
  # "scroll", "vitals"}, where nil stands for TypeScript's undefined. `vitals` is a page's Core Web Vitals as
  # they are stored, {"lcp", "inp", "cls", "fcp", "ttfb"}: times in milliseconds and layout shift in
  # thousandths, each rounded (see round_vital), or nil when the browser could not measure it. INP is nil on a
  # page nobody interacted with. `props` is a Hash of String to String in
  # JavaScript's key order: keys that are array indexes first, in number order, then the rest as sent.
  module Payload
    MAX_BODY = 8 * 1024
    # One engagement ping covers at most the 30 minutes a session can idle.
    MAX_ENGAGED_MS = 30 * 60 * 1000
    MAX_PROPS = 30
    # A JSON escape, read left to right so an escaped backslash is never taken for the start of one: a
    # surrogate pair, a lone surrogate, or anything else escaped.
    ESCAPE = /\\(?:(?<pair>u[dD][89abAB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2})|(?<lone>u[dD][89a-fA-F][0-9a-fA-F]{2})|.)/m
    # No page takes a minute to paint; anything longer is a clock that jumped, and is dropped.
    MAX_VITAL_MS = 60_000
    private_constant :MAX_ENGAGED_MS, :MAX_PROPS, :ESCAPE, :MAX_VITAL_MS

    module_function

    # A string as it came, cut to `max` UTF-16 units: for a URL, which the parser then encodes.
    def str(value, max)
      value.is_a?(String) ? Js.slice(value, 0, max) : ""
    end

    # Text as every database can keep it: without U+0000, which Postgres refuses. Half a surrogate pair, which
    # is no character, is U+FFFD by the time text gets here: parse reads a lone escape as one, and bytes that
    # are not UTF-8 are scrubbed to it.
    def tidy(text)
      Js.scrub(text).delete("\0")
    end

    # Tidied text cut to `max` characters (code points), so a character such as an emoji is never cut in half.
    def clean_text(text, max)
      clean = tidy(text)
      clean.length <= max ? clean : clean[0, max]
    end

    # A string the tracker sent, as it is stored.
    def stored(value, max)
      value.is_a?(String) ? clean_text(value, max) : ""
    end

    def int(value, min, max)
      return nil unless value.is_a?(Integer) || value.is_a?(Float)

      value = value.to_f
      return nil if value.nan? || value.infinite?

      Js.round(value).clamp(min, max).to_i
    end

    def props(value)
      return nil unless value.is_a?(Hash)

      out = {}
      count = 0
      entries(value).each do |key, raw|
        break if count >= MAX_PROPS

        k = clean_text(Js.trim(tidy(key)), 60)
        next if k.empty?

        if raw.is_a?(String)
          text = clean_text(raw, 500)
        elsif (raw.is_a?(Integer) || raw.is_a?(Float)) && raw.to_f.finite?
          # JSON.parse reads every number as a double, so a long integer is rounded as it is there.
          text = Js.string(raw.to_f)
        elsif raw == true || raw == false
          text = raw ? "true" : "false"
        else
          next
        end
        # A prop named __proto__ is kept like any other, as the SDK keeps it in an object with no prototype.
        out[k] = text
        count += 1
      end
      return nil if count.zero?

      entries(out).to_h
    end

    # A time as it is kept: rounded up to 10 ms, or 100 ms past ten seconds. Up, so a value never grades better
    # than it was: Google's lines all fall on a step, and 2501 ms is kept as 2510, over the 2500 line, where
    # rounding to the nearest would keep it as 2500, good. The steps keep the values a report sorts through few.
    def round_vital(ms)
      step = ms <= 10_000 ? 10 : 100
      (ms.to_f / step).ceil * step
    end

    # Layout shift in thousandths, rounded up for the same reason: to one thousandth up to 1, then to ten, up
    # to 10. Google's lines (0.1 and 0.25) fall on a step.
    def round_shift(score)
      # In whole ten-thousandths first, as the tracker sends it, so 0.07 is 700 and not 70.00000000000001 thousandths.
      ten_thousandths = Js.round([10.0, score.to_f].min * 10_000).to_i
      ten_thousandths <= 10_000 ? (ten_thousandths / 10.0).ceil : (ten_thousandths / 100.0).ceil * 10
    end

    def number?(value)
      (value.is_a?(Integer) || value.is_a?(Float)) && value.to_f.finite?
    end

    def vitals(value)
      return nil unless value.is_a?(Hash)

      time = ->(x) { number?(x) && x >= 0 && x <= MAX_VITAL_MS ? round_vital(x) : nil }
      c = value["c"]
      shift = number?(c) && c >= 0 ? round_shift(c) : nil
      out = { "lcp" => time.call(value["l"]), "inp" => time.call(value["i"]), "cls" => shift, "fcp" => time.call(value["f"]), "ttfb" => time.call(value["t"]) }
      out.values.any? ? out : nil
    end

    # An object's entries in JavaScript's order: keys that are array indexes first, ascending, then the
    # rest in the order they were added.
    # The events the tracker sends on its own for a link that was followed, each with the link as `url`.
    LINK_EVENTS = ["Outbound link", "File download"].freeze
    private_constant :LINK_EVENTS

    # An automatic link event's `url` without its query string or fragment, as page paths are kept, since tokens and
    # email addresses ride in them. Done here rather than in the tracker, which has no bytes to spare, and so a
    # tracker cached from before is held to it too.
    def link_props(name, given)
      return given if given.nil? || !LINK_EVENTS.include?(name) || !given.key?("url")

      given["url"] = given["url"].sub(/[?#].*\z/m, "")
      given
    end

    def entries(object)
      indexes = []
      names = []
      object.each do |key, item|
        if key.match?(/\A(0|[1-9][0-9]{0,9})\z/) && key.to_i <= 4_294_967_294
          indexes << [key, item]
        else
          names << [key, item]
        end
      end
      indexes.sort_by { |key, _| key.to_i } + names
    end

    # Reads JSON as JSON.parse does where Ruby's parser differs: a lone surrogate escape reads as U+FFFD
    # (which is how the SDK stores it), a key given twice keeps its last value, and nesting has no
    # practical limit.
    def parse(text)
      text = text.gsub(ESCAPE) { |escape| Regexp.last_match(:lone) ? "�" : escape }
      ::JSON.parse(text, allow_nan: false, max_nesting: false, allow_duplicate_key: true)
    end

    def parse_payload(text)
      text = Js.scrub(text)
      return nil if Js.length(text) > MAX_BODY

      begin
        body = parse(text)
      rescue Json::ParseError
        return nil
      end
      return nil unless body.is_a?(Hash)

      get = ->(key) { body[key] }

      kind = get.call("k")
      return nil if kind != "pageview" && kind != "event" && kind != "engagement" && kind != "vitals"

      url = Http::Url.parse(str(get.call("u"), 2048))
      return nil if url.nil? || (url.protocol != "http:" && url.protocol != "https:")

      name = Js.trim(stored(get.call("n"), 120))
      return nil if kind == "event" && name.empty?

      pageview_id = str(get.call("i"), 32)
      return nil if !pageview_id.empty? && !pageview_id.match?(/\A[a-zA-Z0-9]+\z/)
      return nil if (kind == "engagement" || kind == "vitals") && pageview_id.empty?

      measured = kind == "vitals" ? vitals(get.call("v")) : nil
      return nil if kind == "vitals" && measured.nil?

      {
        "kind" => kind,
        "site" => stored(get.call("s"), 64),
        "url" => url,
        "referrer" => str(get.call("r"), 2048),
        "title" => stored(get.call("t"), 500),
        "screenWidth" => int(get.call("w"), 0, 20_000),
        "screenHeight" => int(get.call("h"), 0, 20_000),
        "language" => stored(get.call("l"), 35),
        "name" => name,
        "props" => kind == "event" ? link_props(name, props(get.call("p"))) : nil,
        "pageviewId" => pageview_id,
        "engagedMs" => kind == "engagement" ? int(get.call("e"), 0, MAX_ENGAGED_MS) || 0 : 0,
        "scroll" => int(get.call("d"), 0, 100),
        "vitals" => measured,
      }
    end

    private_class_method :str, :stored, :int, :number?, :vitals, :props, :link_props, :entries, :parse
  end
end
