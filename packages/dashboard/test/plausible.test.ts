import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { zip } from "../../sdk/src/zip.js";
import { dayBatches, readPlausible, type ImportedRow } from "../src/plausible.js";
import { unzipText } from "../src/unzip.js";

/** A ZIP with one deflated entry, as Plausible's exports and most ZIP tools write them. */
function deflatedZip(name: string, text: string): Uint8Array {
  const plain = new TextEncoder().encode(text);
  const packed = deflateRawSync(plain);
  const file = new TextEncoder().encode(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(plain.length, 22);
  local.writeUInt16LE(file.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(plain.length, 24);
  central.writeUInt16LE(file.length, 28);
  central.writeUInt32LE(0, 42);
  const centralAt = local.length + file.length + packed.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + file.length, 12);
  end.writeUInt32LE(centralAt, 16);
  return new Uint8Array(Buffer.concat([local, file, packed, central, file, end]));
}

test("a ZIP's text files are read whether stored or deflated, by their names without folders", async () => {
  const stored = await unzipText(zip([{ name: "a.csv", text: "x,y\n1,2\n" }, { name: "dir/b.csv", text: "é" }]));
  assert.deepEqual([...stored.entries()], [["a.csv", "x,y\n1,2\n"], ["b.csv", "é"]]);
  const deflated = await unzipText(deflatedZip("imported_visitors_20240101_20241231.csv", "date,visitors\n2024-01-01,3\n".repeat(50)));
  assert.equal(deflated.get("imported_visitors_20240101_20241231.csv")?.split("\n").length, 101);
  await assert.rejects(unzipText(new TextEncoder().encode("not a zip at all, just text")), /Not a ZIP file/);
});

test("a Plausible export becomes the daily totals Runlight keeps, in its own names and units", () => {
  const files = new Map([
    ["imported_visitors_20240101_20240102.csv", `"date","visitors","pageviews","bounces","visits","visit_duration"\n"2024-01-01",10,30,4,12,600\n"2024-01-02",5,9,2,6,120\n`],
    [
      "imported_sources_20240101_20240102.csv",
      `"date","source","referrer","utm_source","utm_medium","utm_campaign","utm_content","utm_term","pageviews","visitors","visits","visit_duration","bounces"
"2024-01-01","Google","google.com","","","","","",10,4,5,200,1
"2024-01-01","Direct / None","","","","","","",8,3,3,100,2
"2024-01-01","Newsletter","","newsletter","email","winter","","",6,2,2,50,0
"2024-01-01","Example","example.com/blog/post","","","","","",1,1,1,10,1`,
    ],
    ["imported_pages_20240101_20240102.csv", `"date","hostname","page","visits","visitors","pageviews","total_scroll_depth","total_scroll_depth_visits","total_time_on_page","total_time_on_page_visits"\n"2024-01-01","example.com","/",8,7,12,300,5,90,6\n"2024-01-01","www.example.com","/",1,1,1,0,0,0,0\n`],
    ["imported_locations_20240101_20240102.csv", `"date","country","region","city","visitors","visits","visit_duration","bounces","pageviews"\n"2024-01-01","FR","FR-PAC",3027647,2,2,40,1,3\n"2024-01-01","ZZ","",0,1,1,0,1,1\n`],
    ["imported_devices_20240101_20240102.csv", `"date","device","visitors","visits","visit_duration","bounces","pageviews"\n"2024-01-01","Laptop",2,2,10,1,2\n"2024-01-01","Desktop",3,3,10,1,3\n"2024-01-01","Mobile",1,1,1,1,1\n`],
    ["imported_browsers_20240101_20240102.csv", `"date","browser","browser_version","visitors","visits","visit_duration","bounces","pageviews"\n"2024-01-01","Microsoft Edge","120.0",1,1,5,0,2\n`],
    ["imported_operating_systems_20240101_20240102.csv", `"date","operating_system","operating_system_version","visitors","visits","visit_duration","bounces","pageviews"\n"2024-01-01","Mac","14",2,2,5,0,2\n"2024-01-01","","",1,1,0,1,1\n`],
    ["imported_custom_events_20240101_20240102.csv", `"date","name","link_url","path","visitors","events"\n"2024-01-01","Outbound Link: Click","https://a.example/","",2,3\n"2024-01-01","Outbound Link: Click","https://b.example/","",1,1\n"2024-01-01","Signup","","",1,1\n`],
    ["imported_custom_props_20240101_20240102.csv", `"date","property","value","visitors","events"\n"2024-01-01","plan","pro",1,1\n`],
    ["readme.txt", "not a table"],
  ]);
  const out = readPlausible(files, ["example.com"]);
  const of = (dim: string, value: string, day = "2024-01-01") => out.rows.find((r) => r.day === day && r.dim === dim && r.value === value);
  assert.equal(out.from, "2024-01-01");
  assert.equal(out.to, "2024-01-02");
  assert.equal(out.days, 2);
  assert.ok(!out.tables.includes("readme"));
  assert.deepEqual(
    { ...of("", "") },
    { day: "2024-01-01", dim: "", value: "", visitors: 10, visits: 12, pageviews: 30, bounced: 4, duration: 600_000, engaged: 0, views: 0, scrollSum: 0, scrollN: 0, events: 0 },
  );
  // Sources are read as Runlight reads a visit: a known search engine is Organic Search, tags make a campaign.
  assert.equal(of("channel", "Organic Search")?.visitors, 4);
  // Direct / None, and the visit referred by the site itself, as Runlight counts its own visits.
  assert.equal(of("channel", "Direct")?.visitors, 4);
  assert.equal(of("channel", "Email")?.visitors, 2);
  assert.equal(of("source", "Google")?.visits, 5);
  assert.equal(of("referrer", "google.com")?.visitors, 4);
  assert.equal(of("utm_campaign", "winter")?.pageviews, 6);
  assert.equal(of("utm_medium", "email")?.duration, 50_000);
  // The site's own domain is no referrer, and direct visits have no source.
  assert.equal(of("referrer", "example.com"), undefined);
  assert.equal(of("source", "Direct / None"), undefined);
  assert.equal(of("source", ""), undefined);
  // Pages from every hostname add up, with time and scroll as Runlight keeps them.
  assert.deepEqual({ ...of("page", "/") }, { day: "2024-01-01", dim: "page", value: "/", visitors: 8, visits: 9, pageviews: 13, bounced: 0, duration: 0, engaged: 90_000, views: 6, scrollSum: 300, scrollN: 5, events: 0 });
  assert.equal(of("country", "FR")?.visitors, 2);
  assert.equal(of("region", "FR-PAC")?.visitors, 2);
  assert.equal(of("country", "ZZ"), undefined);
  assert.equal(out.rows.some((r) => r.dim === "city"), false, "cities are GeoNames ids, which Runlight has no names for");
  assert.equal(of("device", "desktop")?.visitors, 5);
  assert.equal(of("browser", "Edge")?.pageviews, 2);
  assert.equal(of("browser_version", "120.0")?.visitors, 1);
  assert.equal(of("os", "macOS")?.visitors, 2);
  assert.equal(of("os", ""), undefined);
  assert.deepEqual({ visitors: of("event", "Outbound link")?.visitors, events: of("event", "Outbound link")?.events }, { visitors: 3, events: 4 });
  assert.equal(of("event", "Signup")?.events, 1);
  assert.equal(out.rows.some((r) => r.dim === "property" || r.value === "pro"), false);
});

test("rows go in batches of whole days, and a day bigger than a batch goes on its own", () => {
  const day = (d: string, n: number) => Array.from({ length: n }, (_, i) => ({ day: d, dim: "page", value: `/${i}` }) as ImportedRow);
  const batches = dayBatches([...day("2024-01-01", 3000), ...day("2024-01-02", 900), ...day("2024-01-03", 200), ...day("2024-01-04", 9000), ...day("2024-01-05", 10)]);
  assert.deepEqual(
    batches.map((b) => [...new Set(b.map((r) => r.day))]),
    [["2024-01-01", "2024-01-02"], ["2024-01-03"], ["2024-01-04"], ["2024-01-05"]],
  );
  assert.deepEqual(dayBatches([]), []);
});
