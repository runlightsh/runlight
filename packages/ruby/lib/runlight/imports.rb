# frozen_string_literal: true

require "date"

module Runlight
  # Daily totals imported from another service, such as Plausible, whose exports hold totals rather than
  # visits. The dashboard turns an export into Runlight's own daily totals; here they are checked and held
  # as an import in review, then kept (when they become built days every report reads) or thrown away.
  # A kept import can be taken back later. Only days before the site's first visit here are taken, so
  # nothing is counted twice.
  #
  # An import row is {id, site, source, state: "review"|"kept", createdAt, keptAt}, and a day's totals
  # (ImportedRollup) {day, dim, value, visitors, visits, pageviews, bounced, duration, engaged, views,
  # scrollSum, scrollN, events}, with dim "" for the day's own totals.
  module Imports
    # Where imported totals can come from.
    SOURCES = %w[plausible].freeze

    # Rows one request may carry.
    MAX_ROWS = 50_000

    # The reports a built day keeps: its own totals (""), pages, events, and each visit dimension.
    DIMS = ["", "page", "event", *Query::SESSION_DIMENSIONS.keys].to_h { |dim| [dim, true] }.freeze
    DAY = /\A(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\z/
    METRICS = %w[visitors visits pageviews bounced duration engaged views scrollSum scrollN events].freeze
    private_constant :DIMS, :DAY, :METRICS

    module_function

    # An import as the API shows it, with its days and totals.
    def summary(rl, row)
      totals = rl.store.import_totals(row["site"], row["id"])
      {
        "id" => row["id"],
        "source" => row["source"],
        "state" => row["state"],
        "createdAt" => row["createdAt"],
        "keptAt" => row["keptAt"],
        "from" => totals["from"],
        "to" => totals["to"],
        "days" => totals["days"],
        "visitors" => totals["visitors"],
        "visits" => totals["visits"],
        "pageviews" => totals["pageviews"],
      }
    end

    # Starts an import in review. One left in review before is thrown away, since only the newest is reviewed.
    def start(rl, site, source)
      unless source.is_a?(String) && SOURCES.include?(source)
        named = source.nil? || source.equal?(UNDEFINED) ? "" : Js.string(source)
        raise ImportRowsError.new("Runlight cannot import from #{named}", "import_source", { "source" => named })
      end
      rl.store.imports(site).each { |old| rl.store.delete_import(site, old["id"]) if old["state"] == "review" }
      row = { "id" => Hashing.random_id, "site" => site, "source" => source, "state" => "review", "createdAt" => rl.now, "keptAt" => nil }
      rl.store.create_import(row)
      row
    end

    # A row as it was sent, checked, or nil when it cannot be taken.
    def read_row(raw)
      return nil unless raw.is_a?(Hash)

      # A real date: the shape, and a day the month has.
      day = raw["day"]
      return nil unless day.is_a?(String) && (parts = DAY.match(day)) && Date.valid_date?(*parts.captures.map(&:to_i))

      dim = raw["dim"]
      return nil unless dim.is_a?(String) && DIMS.key?(dim)

      value = raw["value"].nil? || raw["value"].equal?(UNDEFINED) ? "" : raw["value"]
      return nil if !value.is_a?(String) || Js.length(value) > 1000 || (dim == "") != (value == "")

      row = { "day" => day, "dim" => dim, "value" => value }
      METRICS.each do |k|
        v = raw[k].nil? || raw[k].equal?(UNDEFINED) ? 0 : raw[k]
        # A whole number, as JSON.parse reads 1.0 or 1e3.
        v = v.to_i if v.is_a?(Float) && v.finite? && v == v.floor
        return nil if !v.is_a?(Integer) || v.negative? || v > 1_000_000_000_000

        row[k] = v
      end
      row
    end

    # Adds rows to an import in review, every day sent whole. A day is taken only when it comes before the
    # site's first visit here and before today, and no other import or built day has it; rows of other days
    # are left out, and their days counted as skipped.
    def add_rows(rl, site, row, raw)
      raise ImportRowsError.new("This import is kept already", "import_kept") if row["state"] != "review"
      raise ImportRowsError.new("Send 0 to #{MAX_ROWS} rows at a time", "import_rows_bad", { "row" => "0" }) if !raw.is_a?(Array) || raw.length > MAX_ROWS

      # Two rows for one value of one day are added together, as a day's rows are one total each.
      rows = {}
      raw.each_with_index do |item, i|
        r = read_row(item)
        raise ImportRowsError.new("Row #{i} is not a day's totals", "import_rows_bad", { "row" => i.to_s }) if r.nil?

        key = [r["day"], r["dim"], r["value"]]
        before = rows[key]
        if before
          METRICS.each { |k| before[k] += r[k] }
        else
          rows[key] = r
        end
      end
      timezone = rl.site(site)["timezone"]
      first = rl.store.first_seen(site)
      today = Dates.local_date(rl.now, timezone)
      until_day = first.nil? ? today : [Dates.local_date(first, timezone), today].min
      built = rl.store.built_days(site)
      taken = rl.store.imported_days(site)
      days = rows.values.map { |r| r["day"] }.uniq.sort
      keep = days.select { |day| day < until_day && !built.key?(day) && taken.fetch(day, row["id"]) == row["id"] }
      kept = keep.to_h { |day| [day, true] }
      chosen = rows.values.select { |r| kept.key?(r["day"]) }
      rl.store.put_import_days(
        site,
        row["id"],
        keep.map { |day| { "day" => day, "start" => Dates.start_of(day, timezone), "end" => Dates.start_of(Dates.add_days(day, 1), timezone) } },
        chosen,
      )
      { "addedDays" => keep.length, "skippedDays" => days.length - keep.length, "rows" => chosen.length }
    end
  end
end
