defmodule Runlight.Imports do
  @moduledoc """
  Daily totals imported from another service, such as Plausible, whose
  exports hold totals rather than visits. The dashboard turns an export into
  Runlight's own daily totals; here they are checked and held as an import in
  review, then kept (when they become built days every report reads) or
  thrown away. A kept import can be taken back later. Only days before the
  site's first visit here are taken, so nothing is counted twice.
  """

  alias Runlight.Hash
  alias Runlight.ImportRowsError
  alias Runlight.JS
  alias Runlight.JS.Object
  alias Runlight.Query
  alias Runlight.Store
  alias Runlight.Time

  @sources ["plausible"]
  @max_rows 50_000
  @metrics ~w(visitors visits pageviews bounced duration engaged views scrollSum scrollN events)

  @doc "Where imported totals can come from."
  def sources, do: @sources

  @doc "Rows one request may carry."
  def max_rows, do: @max_rows

  # The reports a built day keeps: its own totals (""), pages, events, and each visit dimension.
  defp dims, do: ["", "page", "event"] ++ Enum.map(Query.session_dimensions(), &elem(&1, 0))

  @doc "An import as the API shows it, with its days and totals."
  @spec summary(Runlight.t(), Object.t()) :: Object.t()
  def summary(rl, row), do: summary_of(row, Store.import_totals(rl.store, row["site"], row["id"]))

  @doc false
  def summary_of(row, totals) do
    JS.obj(
      id: row["id"],
      source: row["source"],
      state: row["state"],
      createdAt: row["createdAt"],
      keptAt: row["keptAt"],
      from: totals.from,
      to: totals.to,
      days: totals.days,
      visitors: totals.visitors,
      visits: totals.visits,
      pageviews: totals.pageviews
    )
  end

  @doc "Starts an import in review. One left in review before is thrown away, since only the newest is reviewed."
  @spec start(Runlight.t(), String.t(), term()) :: Object.t()
  def start(rl, site, source) do
    unless is_binary(source) and source in @sources do
      named = JS.string(JS.nullish(source, ""))

      raise ImportRowsError,
        message: "Runlight cannot import from #{named}",
        code: "import_source",
        params: %{"source" => named}
    end

    for old <- Store.imports(rl.store, site),
        old["state"] == "review",
        do: Store.delete_import(rl.store, site, old["id"])

    row =
      JS.obj(
        id: Hash.random_id(),
        site: site,
        source: source,
        state: "review",
        createdAt: Runlight.now(rl),
        keptAt: nil
      )

    Store.create_import(rl.store, row)
    row
  end

  # A row as it was sent, checked, or nil when it cannot be taken.
  defp read_row(%Object{} = r) do
    value = JS.nullish(r["value"], "")
    dim = r["dim"]

    with true <- real_day?(r["day"]),
         true <- is_binary(dim) and dim in dims(),
         true <- is_binary(value) and JS.len16(value) <= 1000 and dim == "" == (value == ""),
         {:ok, numbers} <- read_numbers(r) do
      Map.merge(%{"day" => r["day"], "dim" => dim, "value" => value}, numbers)
    else
      _ -> nil
    end
  end

  defp read_row(_), do: nil

  defp read_numbers(r) do
    Enum.reduce_while(@metrics, {:ok, %{}}, fn k, {:ok, acc} ->
      v = JS.nullish(r[k], 0)

      if is_number(v) and JS.integer?(v) and v >= 0 and v <= 1.0e12,
        do: {:cont, {:ok, Map.put(acc, k, trunc(v))}},
        else: {:halt, nil}
    end)
  end

  # A real date: the shape, and a day the month has.
  defp real_day?(day) when is_binary(day) do
    case Regex.run(~r/\A(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\z/, day) do
      [_, y, m, d] -> match?({:ok, _}, Date.new(String.to_integer(y), String.to_integer(m), String.to_integer(d)))
      _ -> false
    end
  end

  defp real_day?(_), do: false

  @doc """
  Adds rows to an import in review, every day sent whole. A day is taken
  only when it comes before the site's first visit here and before today,
  and no other import or built day has it; rows of other days are left out,
  and their days counted as skipped.
  """
  @spec add_rows(Runlight.t(), String.t(), Object.t(), term()) :: Object.t()
  def add_rows(rl, site, row, raw) do
    if row["state"] != "review",
      do: raise(ImportRowsError, message: "This import is kept already", code: "import_kept")

    unless is_list(raw) and length(raw) <= @max_rows,
      do:
        raise(ImportRowsError,
          message: "Send 0 to #{@max_rows} rows at a time",
          code: "import_rows_bad",
          params: %{"row" => "0"}
        )

    # Two rows for one value of one day are added together, as a day's rows are one total each.
    {order, rows} =
      raw
      |> Enum.with_index()
      |> Enum.reduce({[], %{}}, fn {item, i}, {order, rows} ->
        r =
          read_row(item) ||
            raise(ImportRowsError,
              message: "Row #{i} is not a day's totals",
              code: "import_rows_bad",
              params: %{"row" => Integer.to_string(i)}
            )

        key = {r["day"], r["dim"], r["value"]}

        case rows do
          %{^key => before} ->
            {order, Map.put(rows, key, Map.merge(before, Map.take(r, @metrics), fn _, a, b -> a + b end))}

          _ ->
            {[key | order], Map.put(rows, key, r)}
        end
      end)

    rows = order |> Enum.reverse() |> Enum.map(&rows[&1])
    timezone = Runlight.site(rl, site)["timezone"]
    first = Store.first_seen(rl.store, site)
    today = Time.local_date(Runlight.now(rl), timezone)
    until = if first == nil, do: today, else: min(Time.local_date(first, timezone), today)
    built = Store.built_days(rl.store, site)
    taken = Store.imported_days(rl.store, site)
    days = rows |> Enum.map(& &1["day"]) |> Enum.uniq() |> Enum.sort()

    keep =
      Enum.filter(days, fn day ->
        day < until and not MapSet.member?(built, day) and Map.get(taken, day, row["id"]) == row["id"]
      end)

    kept = MapSet.new(keep)
    chosen = Enum.filter(rows, &MapSet.member?(kept, &1["day"]))

    Store.put_import_days(
      rl.store,
      site,
      row["id"],
      Enum.map(keep, fn day ->
        %{day: day, start: Time.start_of(day, timezone), end: Time.start_of(Time.add_days(day, 1), timezone)}
      end),
      chosen
    )

    JS.obj(addedDays: length(keep), skippedDays: length(days) - length(keep), rows: length(chosen))
  end
end
