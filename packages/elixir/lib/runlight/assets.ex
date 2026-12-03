defmodule Runlight.Assets do
  @moduledoc false
  # Internal. The dashboard bundle, its CSS, the world map and its places, the
  # locales, the tracker with and without Core Web Vitals, the picker, its
  # relay page's script, and the AI agents' address lists: the TypeScript
  # SDK's generated files, copied into priv/assets by scripts/elixir-assets.mts
  # (never edited by hand), read into the compiled module so a release needs
  # no priv lookup.

  @dir Path.expand("../../priv/assets", __DIR__)

  for name <-
        ~w(assistant-action.json dashboard.js dashboard.css world.json places.json tracker.js tracker-vitals.js picker.js pick-return.js locales.json build.json agent-ranges.json) do
    @external_resource Path.join(@dir, name)
  end

  @assistant_action File.read!(Path.join(@dir, "assistant-action.json"))
  def assistant_action, do: Runlight.JS.parse!(@assistant_action)

  @dashboard_js File.read!(Path.join(@dir, "dashboard.js"))
  @dashboard_css File.read!(Path.join(@dir, "dashboard.css"))
  @world_json File.read!(Path.join(@dir, "world.json"))
  @places_json File.read!(Path.join(@dir, "places.json"))
  @tracker File.read!(Path.join(@dir, "tracker.js"))
  @tracker_vitals File.read!(Path.join(@dir, "tracker-vitals.js"))
  @picker File.read!(Path.join(@dir, "picker.js"))
  @pick_relay File.read!(Path.join(@dir, "pick-return.js"))
  @locales_text File.read!(Path.join(@dir, "locales.json"))
  @build_text File.read!(Path.join(@dir, "build.json"))

  @build Runlight.JS.parse!(@build_text)
  @agent_ranges @dir |> Path.join("agent-ranges.json") |> File.read!() |> Runlight.JS.parse!()
  @agent_range_urls @agent_ranges |> Runlight.JS.prop("lists") |> Runlight.JS.Object.keys()
  @agent_range_lists Map.new(Runlight.JS.Object.to_list(Runlight.JS.prop(@agent_ranges, "lists")))
  @locales (for {code, text} <- Runlight.JS.Object.to_list(Runlight.JS.parse!(@locales_text)), into: %{} do
              {code, text}
            end)
  @locale_codes for {code, _} <- Runlight.JS.Object.to_list(Runlight.JS.parse!(@locales_text)), code != "en", do: code

  def dashboard_js, do: @dashboard_js
  def dashboard_css, do: @dashboard_css
  def world_json, do: @world_json
  def places_json, do: @places_json
  def tracker, do: @tracker

  @doc "The tracker with the code that measures Core Web Vitals built in."
  def tracker_vitals, do: @tracker_vitals
  def picker, do: @picker
  def pick_relay, do: @pick_relay

  @doc "Each language's messages as JSON text, English included, by code."
  def locales, do: @locales

  @doc "The languages other than English, in the dashboard's order."
  def locale_codes, do: @locale_codes

  @doc "The URLs of the address lists AI companies publish, in the order the bundled copy has them."
  def agent_range_urls, do: @agent_range_urls

  @doc "The bundled copy of those lists, by URL, as prefix strings."
  def agent_range_lists, do: @agent_range_lists

  @doc "The day the bundled lists were fetched, YYYY-MM-DD."
  def agent_ranges_fetched_at, do: Runlight.JS.prop(@agent_ranges, "fetchedAt")

  def version, do: @build["version"]
  def api_version, do: @build["apiVersion"]
  def dashboard_hash, do: @build["dashboardHash"]
  def world_hash, do: @build["worldHash"]
  def locales_hash, do: @build["localesHash"]
  def places_hash, do: @build["placesHash"]
  def tracker_hash, do: @build["trackerHash"]
  def tracker_vitals_hash, do: @build["trackerVitalsHash"]

  @doc "How large the tracker is gzipped, in bytes."
  def tracker_bytes, do: @build["trackerBytes"]

  @doc "How large the tracker with Core Web Vitals is gzipped, in bytes."
  def tracker_vitals_bytes, do: @build["trackerVitalsBytes"]

  @doc "The Runlight mark for the dashboard's tab: an R in a rounded lamp housing, one corner lit."
  def icon, do: @build["icon"]

  @logo @build["logoPng"] |> Base.decode64!()

  @doc """
  The mark as a 96 pixel PNG, the same drawing as the website's header and the
  Mac app's icon. Each install serves it at <base>/logo.png, without signing
  in, for its emails.
  """
  def logo_png, do: @logo

  @doc """
  The mark for emails: the PNG at the sending install's own /logo.png, shown
  at 48 pixels. Opening an email fetches it from that install and from nowhere
  else; a client that blocks images shows the word Runlight. `home` is the
  install's address with its base path, such as https://example.com/runlight.
  """
  @spec email_logo(String.t()) :: String.t()
  def email_logo(home) do
    src =
      (String.replace(home, ~r/\/+\z/, "") <> "/logo.png")
      |> String.replace("&", "&amp;")
      |> String.replace("\"", "&quot;")
      |> String.replace("<", "&lt;")
      |> String.replace(">", "&gt;")

    ~s(<img src="#{src}" width="48" height="48" alt="Runlight" style="display:block;width:48px;height:48px;margin:0 0 24px;border:0;outline:none;text-decoration:none;font:700 16px/48px -apple-system,BlinkMacSystemFont,Helvetica,Arial,sans-serif;color:#6b7280">)
  end
end
