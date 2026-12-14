import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { afterEach, test } from "node:test";
import { runlight, type MailMessage } from "../src/index.js";
import { seal, unseal } from "../src/mail/secret.js";
import { signV4 } from "../src/mail/ses.js";
import { mime, smtpReplies, smtpSend } from "../src/mail/smtp.js";
import { MailError, send } from "../src/mail/transports.js";
import { lastPeriod } from "../src/reports.js";
import { publicFetchThroughGlobal } from "../src/safefetch.js";
import { sqlite } from "../src/stores/sqlite.js";

// Service requests go to the stand-in fetch each test sets.
publicFetchThroughGlobal(true);

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function capture(status = 200) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(input), headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>)), body: String(init.body ?? "") });
    return new Response(status === 200 ? "{}" : "nope", { status });
  }) as typeof fetch;
  return calls;
}

const message = { to: "jon@example.com", from: "reports@example.com", fromName: "Runlight", subject: "Hello", html: "<p>Hi</p>", text: "Hi", headers: { "List-Unsubscribe": "<https://x/u>" } };

test("sealed keys open only with the same secret", async () => {
  const sealed = await seal('{"apiKey":"re_123"}', "server secret");
  assert.ok(sealed.startsWith("v1:") && !sealed.includes("re_123"));
  assert.equal(await unseal(sealed, "server secret"), '{"apiKey":"re_123"}');
  assert.equal(await unseal(sealed, "another secret"), null);
  assert.equal(await unseal(await seal("x", null), null), "x", "with no secret the value is kept as typed");
});

test("SigV4 matches AWS's published example", async () => {
  // https://docs.aws.amazon.com/IAM/latest/UserGuide/create-signed-request.html (the IAM ListUsers example)
  const headers = await signV4({
    method: "GET",
    url: new URL("https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08"),
    body: "",
    region: "us-east-1",
    service: "iam",
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    now: new Date("2015-08-30T12:36:00Z"),
    headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
  });
  assert.equal(
    headers.authorization,
    "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
  );
});

test("each service gets the request it documents", async () => {
  let calls = capture();
  await send({ service: "resend", apiKey: "re_1" }, message);
  assert.equal(calls[0]!.url, "https://api.resend.com/emails");
  assert.equal(calls[0]!.headers.authorization, "Bearer re_1");
  assert.deepEqual(JSON.parse(calls[0]!.body).to, ["jon@example.com"]);
  assert.equal(JSON.parse(calls[0]!.body).from, "Runlight <reports@example.com>");

  calls = capture();
  await send({ service: "postmark", serverToken: "pm" }, message);
  assert.equal(calls[0]!.headers["x-postmark-server-token"], "pm");
  assert.equal(JSON.parse(calls[0]!.body).MessageStream, "outbound");

  calls = capture();
  await send({ service: "mailgun", apiKey: "key", domain: "mg.example.com", region: "eu" }, message);
  assert.equal(calls[0]!.url, "https://api.eu.mailgun.net/v3/mg.example.com/messages");
  assert.equal(calls[0]!.headers.authorization, `Basic ${btoa("api:key")}`);
  assert.equal(new URLSearchParams(calls[0]!.body).get("h:List-Unsubscribe"), "<https://x/u>");

  calls = capture();
  await send({ service: "ses", region: "eu-west-1", accessKeyId: "AKID", secretAccessKey: "secret" }, message);
  assert.equal(calls[0]!.url, "https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails");
  assert.match(calls[0]!.headers.authorization!, /^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/eu-west-1\/ses\/aws4_request/);

  calls = capture();
  await send({ service: "webhook", url: "https://hooks.example.com/mail", secret: "s" }, message);
  assert.match(calls[0]!.headers["x-runlight-signature"]!, /^sha256=[a-f0-9]{64}$/);

  capture(401);
  await assert.rejects(send({ service: "sendgrid", apiKey: "bad" }, message), /api.sendgrid.com answered 401/);
  await assert.rejects(send({ service: "webhook", url: "http://example.com/x" }, message), /must use https/);
  await assert.rejects(send({ service: "resend" } as never, message), /Enter the api key/);
});

test("SMTP: STARTTLS refused is an error; a plain relay takes the message", async () => {
  const seen: string[] = [];
  let data = "";
  const server = createServer((socket) => {
    let inData = false;
    let buffer = "";
    socket.write("220 test ESMTP\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      let at: number;
      while ((at = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            socket.write("250 queued\r\n");
          } else data += `${line}\n`;
          continue;
        }
        seen.push(line.split(" ")[0]!);
        if (line.startsWith("EHLO")) socket.write("250-test\r\n250 AUTH PLAIN\r\n");
        else if (line.startsWith("AUTH PLAIN")) socket.write(Buffer.from(line.slice(11), "base64").toString() === "\0jon\0pw" ? "235 ok\r\n" : "535 no\r\n");
        else if (line === "DATA") {
          inData = true;
          socket.write("354 go\r\n");
        } else if (line === "QUIT") socket.end("221 bye\r\n");
        else socket.write("250 ok\r\n");
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    await assert.rejects(smtpSend({ service: "smtp", host: "127.0.0.1", port: String(port), security: "starttls" }, message, "reports@example.com"), /does not offer STARTTLS/);
    seen.length = 0;
    await smtpSend({ service: "smtp", host: "127.0.0.1", port: String(port), security: "none", username: "jon", password: "pw" }, { ...message, text: ".starts with a dot" }, "Runlight <reports@example.com>");
    assert.deepEqual(seen, ["EHLO", "AUTH", "MAIL", "RCPT", "DATA", "QUIT"]);
    assert.match(data, /Subject: Hello/);
    assert.match(data, /List-Unsubscribe: <https:\/\/x\/u>/);
    assert.match(data, /multipart\/alternative/);
  } finally {
    server.close();
  }
  const raw = mime({ ...message, subject: "Café report" }, "Runlight <reports@example.com>");
  assert.match(raw, /Subject: =\?UTF-8\?B\?/);
});

test("SMTP: a reply that comes just before the server closes is the error, not the close", async () => {
  // A socket stand-in, so the reply and the close both land before anyone asks.
  const socket = new EventEmitter();
  const reader = smtpReplies(socket as never);
  socket.emit("data", Buffer.from("535 no\r\n"));
  socket.emit("close");
  assert.deepEqual(await reader.next(), { code: 535, text: "no" });
  await assert.rejects(reader.next(), /closed the connection/);

  const server = createServer((s) => s.end("535 no\r\n"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    await assert.rejects(smtpSend({ service: "smtp", host: "127.0.0.1", port: String(port), security: "none" }, message, "reports@example.com"), /SMTP greeting: 535 no/);
  } finally {
    server.close();
  }
});

test("SMTP: never a link-local or metadata address, and something that is not a mail server is not quoted", async () => {
  await assert.rejects(smtpSend({ service: "smtp", host: "169.254.169.254", port: "25", security: "none" }, message, "reports@example.com"), (error: MailError) => error.code === "address_refused");
  await assert.rejects(smtpSend({ service: "smtp", host: "[fd00:ec2::254]", port: "25", security: "none" }, message, "reports@example.com"), (error: MailError) => error.code === "address_refused");
  const rl = runlight({ store: sqlite({ path: ":memory:" }), secret: "s".repeat(64) });
  await assert.rejects(rl.saveMailSettings({ service: "smtp", host: "metadata.google.internal", port: "587", security: "starttls", from: "a@example.com" }), (error: MailError) => error.code === "address_refused");
  const server = createServer((s) => s.end("HTTP/1.1 400 Bad Request\r\nsecret: internal\r\n\r\n"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    await assert.rejects(smtpSend({ service: "smtp", host: "127.0.0.1", port: String(port), security: "none" }, message, "reports@example.com"), (error: MailError) => {
      assert.match(error.message, /did not answer as a mail server does/);
      assert.doesNotMatch(error.message, /internal|HTTP/);
      return true;
    });
  } finally {
    server.close();
  }
});

test("SMTP: a character split across two reads comes through whole", async () => {
  const socket = new EventEmitter();
  const reader = smtpReplies(socket as never);
  const bytes = Buffer.from("250 café ok\r\n");
  const split = bytes.indexOf(0xc3) + 1;
  socket.emit("data", bytes.subarray(0, split));
  socket.emit("data", bytes.subarray(split));
  assert.deepEqual(await reader.next(), { code: 250, text: "café ok" });
});

test("SMTP: a server that trickles a line now and then is cut off at the deadline", async () => {
  let closed = false;
  const server = createServer((socket) => {
    const trickle = setInterval(() => socket.write("220-still here\r\n"), 100);
    socket.on("error", () => {});
    socket.on("close", () => {
      closed = true;
      clearInterval(trickle);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const started = Date.now();
    await assert.rejects(smtpSend({ service: "smtp", host: "127.0.0.1", port: String(port), security: "none" }, message, "reports@example.com", 600), (error: MailError) => {
      assert.equal(error.code, "mail_slow");
      assert.deepEqual(error.params, { host: `127.0.0.1:${port}` });
      return true;
    });
    assert.ok(Date.now() - started < 2000, "the send gives up at its deadline");
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(closed, "the connection is closed");
  } finally {
    server.close();
  }
});

test("report periods: last Monday to Sunday, or last month, due from 8am the day after, in the site's zone", () => {
  // Wednesday 8 October 2026, 15:00 UTC (11:00 in Toronto).
  const now = Date.UTC(2026, 9, 8, 15);
  const week = lastPeriod("weekly", now, "America/Toronto");
  assert.deepEqual([week.key, week.fromDate, week.toDate, week.previousFrom], ["w:2026-09-28", "2026-09-28", "2026-10-04", "2026-09-21"]);
  assert.equal(week.dueAt, Date.UTC(2026, 9, 5, 12), "Monday 5 October, 8am Toronto");
  const month = lastPeriod("monthly", now, "America/Toronto");
  assert.deepEqual([month.key, month.fromDate, month.toDate, month.previousFrom, month.previousTo], ["m:2026-09", "2026-09-01", "2026-09-30", "2026-08-01", "2026-08-31"]);
  // Monday at 3am local: last week is over but not yet due.
  const early = lastPeriod("weekly", Date.UTC(2026, 9, 5, 7), "America/Toronto");
  assert.ok(Date.UTC(2026, 9, 5, 7) < early.dueAt);
});

test("reports go out once per period, retry after a failure, and keep keys from the browser", async () => {
  let now = Date.UTC(2026, 9, 8, 15);
  const rl = runlight({ store: sqlite({ path: ":memory:" }), site: { name: "Example", hostnames: ["example.com"], timezone: "America/Toronto" }, secret: "s3cret", now: () => now });
  const { GET, PUT, POST } = rl.routes({ token: "t" });
  const auth = { authorization: "Bearer t", "content-type": "application/json" };
  const call = (method: string, path: string, body?: unknown) =>
    (method === "GET" ? GET : method === "PUT" ? PUT : POST)(new Request(`https://stats.example.com/runlight${path}`, { method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body) }));

  const badFrom = await call("PUT", "/api/mail", { service: "resend", apiKey: "re_live_key", from: "not an address" });
  assert.equal(badFrom.status, 400);
  assert.equal((await badFrom.json()).code, "mail_from", "a code the dashboard says in its own language");
  const noKey = await (await call("PUT", "/api/mail", { service: "resend", apiKey: "", from: "reports@example.com" })).json();
  assert.deepEqual([noKey.code, noKey.params], ["mail_field", { field: "apiKey" }]);
  assert.equal((await call("PUT", "/api/mail", { service: "resend", apiKey: "re_live_key", from: "reports@example.com", fromName: "Runlight" })).status, 200);
  const shown = await (await call("GET", "/api/mail")).text();
  assert.ok(!shown.includes("re_live_key"), "the key never goes back to the browser");
  assert.deepEqual(JSON.parse(shown).saved, ["apiKey"]);
  const stored = (await rl.store.setting("mail"))!;
  assert.ok(stored.startsWith("v1:") && !stored.includes("re_live_key"), "and is encrypted at rest");
  // Saving again with the key left blank keeps it.
  await call("PUT", "/api/mail", { service: "resend", apiKey: "", from: "reports@example.com" });
  assert.equal((await rl.mailSettings())!.apiKey, "re_live_key");

  const made = await call("POST", "/api/reports", { email: "Jon@Example.com", frequency: "weekly", lang: "fr", origin: "https://evil.example/phish" });
  assert.equal(made.status, 201);
  assert.deepEqual((await rl.store.reports("default")).map((r) => r.origin), ["https://stats.example.com/runlight"], "an address in the body is ignored");
  const duplicate = await call("POST", "/api/reports", { email: "jon@example.com", frequency: "weekly" });
  assert.equal(duplicate.status, 400, "no duplicates");
  // The code and params let the dashboard say it in its own language.
  assert.deepEqual(await duplicate.json(), { error: "jon@example.com already gets the weekly report", code: "report_exists", params: { email: "jon@example.com" } });

  let calls = capture();
  assert.deepEqual(await rl.sendReports(), { sent: 0, failed: 0 }, "a report added on a Wednesday waits for the next Monday");
  assert.equal(calls.length, 0);
  now += 7 * 86_400_000;
  calls = capture(500);
  assert.deepEqual(await rl.sendReports(), { sent: 0, failed: 1 });
  calls = capture();
  assert.deepEqual(await rl.sendReports(), { sent: 1, failed: 0 }, "a failed send is tried again");
  const body = JSON.parse(calls[0]!.body);
  assert.equal(body.to[0], "jon@example.com");
  assert.match(body.subject, /^Example : 0 personne la semaine dernière$/);
  assert.match(body.html, /du 5 oct\. au 11 oct\. 2026/);
  assert.match(body.html, /0 personne a visité le site la semaine dernière\./, "French counts zero as one");
  const unsubscribe = /<(https:\/\/stats\.example\.com\/runlight\/unsubscribe\/[a-f0-9]{32})>/.exec(body.headers["List-Unsubscribe"])![1]!;
  assert.equal(body.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert.deepEqual(await rl.sendReports(), { sent: 0, failed: 0 }, "the same period never goes twice");
  now += 7 * 86_400_000;
  capture();
  assert.deepEqual(await rl.sendReports(), { sent: 1, failed: 0 }, "the next week does");

  // Opening the unsubscribe link changes nothing; the button does.
  const page = await GET(new Request(unsubscribe));
  assert.match(await page.text(), /<form method="post">/);
  assert.equal((await rl.store.reports()).length, 1);
  const done = await POST(new Request(unsubscribe, { method: "POST", body: "List-Unsubscribe=One-Click", headers: { "content-type": "application/x-www-form-urlencoded" } }));
  assert.equal(done.status, 200);
  assert.equal((await rl.store.reports()).length, 0);
  assert.equal((await GET(new Request(unsubscribe))).status, 404);
});

test("a report added before Monday's 8am still gets last week's", async () => {
  // Monday 5 October 2026, 7:00 in Toronto: last week is over and not yet due.
  let now = Date.UTC(2026, 9, 5, 11);
  const rl = runlight({ store: sqlite({ path: ":memory:" }), site: { name: "Example", hostnames: ["example.com"], timezone: "America/Toronto" }, now: () => now });
  await rl.saveMailSettings({ service: "resend", apiKey: "re_1", from: "reports@example.com" });
  const { POST } = rl.routes({ token: "t" });
  const add = (frequency: string) =>
    POST(new Request("https://stats.example.com/runlight/api/reports", { method: "POST", headers: { authorization: "Bearer t", "content-type": "application/json" }, body: JSON.stringify({ email: "jon@example.com", frequency }) }));
  assert.equal((await add("weekly")).status, 201);
  assert.equal((await add("monthly")).status, 201, "September is already due, so it is not sent");
  capture();
  assert.deepEqual(await rl.sendReports(), { sent: 0, failed: 0 });
  now += 2 * 3_600_000;
  const calls = capture();
  assert.deepEqual(await rl.sendReports(), { sent: 1, failed: 0 });
  assert.match(JSON.parse(calls[0]!.body).subject, /last week/);
});

test("the server has every language, English included", async () => {
  const { languages, translator } = await import("../src/messages.js");
  assert.deepEqual(languages().sort(), ["de", "en", "es", "fr", "nl", "pt"]);
  assert.equal(translator("en").t("email.open"), "Open the dashboard");
  assert.equal(translator("xx").t("email.open"), "Open the dashboard", "an unknown language falls back to English");
  assert.equal(translator("de").tn("headline.who", 1, { n: "1" }), "1 Person");
});

test("the app's own mailer sends until a service saved in the dashboard takes its place", async () => {
  let now = Date.UTC(2026, 9, 5, 12);
  const sent: MailMessage[] = [];
  let fail = "";
  const rl = runlight({
    store: sqlite({ path: ":memory:" }),
    site: { name: "Example", hostnames: ["example.com"] },
    now: () => now,
    mail: {
      from: "site@example.com",
      fromName: "Example",
      via: "WordPress (WP Mail SMTP)",
      send: async (m) => {
        if (fail) throw new Error(fail);
        sent.push(m);
      },
    },
  });
  const { GET, PUT, POST, DELETE } = rl.routes({ token: "t" });
  const auth = { authorization: "Bearer t", "content-type": "application/json" };
  const call = (method: string, path: string, body?: unknown) =>
    ({ GET, PUT, POST, DELETE })[method as "GET"](new Request(`https://stats.example.com/runlight${path}`, { method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body) }));

  const app = await (await call("GET", "/api/mail")).json();
  assert.deepEqual(
    { source: app.source, service: app.service, from: app.from, fromName: app.fromName, fields: app.fields, saved: app.saved, app: app.app },
    { source: "app", service: "", from: "site@example.com", fromName: "Example", fields: {}, saved: [], app: { via: "WordPress (WP Mail SMTP)", from: "site@example.com", fromName: "Example", replaced: false } },
  );

  assert.equal((await call("POST", "/api/mail/test", { to: "jon@example.com" })).status, 200);
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0]!.to, sent[0]!.from, sent[0]!.fromName], ["jon@example.com", "site@example.com", "Example"]);
  assert.match(sent[0]!.text, /WordPress \(WP Mail SMTP\)/, "the test names the app's mailer");

  // Reports go through it too, with the unsubscribe headers.
  assert.equal((await call("POST", "/api/reports", { email: "jon@example.com", frequency: "weekly" })).status, 201);
  now += 7 * 86_400_000;
  assert.deepEqual(await rl.sendReports(), { sent: 1, failed: 0 });
  assert.match(sent[1]!.headers!["List-Unsubscribe"]!, /^<https:\/\/stats\.example\.com\/runlight\/unsubscribe\/[a-f0-9]{32}>$/);
  assert.equal(sent[1]!.headers!["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");

  // A failure comes back as a mail error naming the mailer. (A test through one mailer goes at most once a minute.)
  now += 60_000;
  fail = "SMTP connect() failed";
  const failed = await call("POST", "/api/mail/test", { to: "jon@example.com" });
  assert.equal(failed.status, 400);
  assert.deepEqual(await failed.json(), { error: "WordPress (WP Mail SMTP) could not send it: SMTP connect() failed", code: "mail_app_failed", params: { via: "WordPress (WP Mail SMTP)", detail: "SMTP connect() failed" } });
  fail = "";

  // A service saved in the dashboard takes its place.
  assert.equal((await call("PUT", "/api/mail", { service: "resend", apiKey: "re_live_key", from: "reports@example.com" })).status, 200);
  const replaced = await (await call("GET", "/api/mail")).json();
  assert.deepEqual([replaced.source, replaced.service, replaced.from, replaced.app], ["dashboard", "resend", "reports@example.com", { via: "WordPress (WP Mail SMTP)", from: "site@example.com", fromName: "Example", replaced: true }]);
  const calls = capture();
  assert.equal((await call("POST", "/api/mail/test", { to: "jon@example.com" })).status, 200);
  assert.equal(calls.length, 1, "through the saved service");
  assert.equal(sent.length, 2, "and not the app's mailer");

  // Removing it goes back to the app's mailer.
  assert.equal((await call("DELETE", "/api/mail")).status, 200);
  assert.equal((await (await call("GET", "/api/mail")).json()).source, "app");
  assert.equal((await call("POST", "/api/mail/test", { to: "jon@example.com" })).status, 200);
  assert.equal(sent.length, 3);
  // Another test through it straight away waits a minute, so the button cannot flood an inbox.
  const again = await call("POST", "/api/mail/test", { to: "jon@example.com" });
  assert.deepEqual([again.status, (await again.json()).code], [429, "test_soon"]);
  assert.equal(sent.length, 3);
});

test("mailServices narrows the services Settings offers and saves, and one saved before counts as none", async () => {
  assert.throws(() => runlight({ store: sqlite({ path: ":memory:" }), mailServices: ["resend", "pigeon"] }), /pigeon/);
  const store = sqlite({ path: ":memory:" });
  const sent: MailMessage[] = [];
  const mail = { from: "site@example.com", via: "WordPress", send: async (m: MailMessage) => void sent.push(m) };
  const routes = (rl: ReturnType<typeof runlight>) => {
    const { GET, PUT, POST } = rl.routes({ token: "t" });
    const auth = { authorization: "Bearer t", "content-type": "application/json" };
    return (method: string, path: string, body?: unknown) =>
      ({ GET, PUT, POST })[method as "GET"](new Request(`https://stats.example.com/runlight${path}`, { method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body) }));
  };

  // Saved while every service was offered.
  const before = routes(runlight({ store, mail }));
  assert.equal((await before("PUT", "/api/mail", { service: "smtp", host: "127.0.0.1", port: "25", security: "none", from: "reports@example.com" })).status, 200);
  assert.equal((await (await before("GET", "/api/mail")).json()).service, "smtp");

  const call = routes(runlight({ store, mail, mailServices: ["resend", "webhook"] }));
  const answer = await (await call("GET", "/api/mail")).json();
  assert.deepEqual(answer.services.map((s: { id: string }) => s.id), ["resend", "webhook"]);
  assert.deepEqual([answer.source, answer.service], ["app", ""], "the SMTP server saved before counts as none");
  assert.equal((await call("POST", "/api/mail/test", { to: "jon@example.com" })).status, 200);
  assert.equal(sent.length, 1, "so the app's mailer sends");

  const refused = await call("PUT", "/api/mail", { service: "smtp", host: "127.0.0.1", port: "25", security: "none", from: "reports@example.com" });
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), { error: "SMTP is not offered here. Pick another mail service", code: "mail_service", params: { service: "smtp" } });
  assert.equal((await call("PUT", "/api/mail", { service: "resend", apiKey: "re_live_key", from: "reports@example.com" })).status, 200);
  assert.equal((await (await call("GET", "/api/mail")).json()).service, "resend");
});

test("the app's mailer needs a from address, and without one the answer has no app", async () => {
  assert.throws(() => runlight({ store: sqlite({ path: ":memory:" }), mail: { from: "", via: "Drupal", send: async () => {} } }), /from address/);
  const rl = runlight({ store: sqlite({ path: ":memory:" }) });
  const answer = await (await rl.routes({ token: "t" }).GET(new Request("https://stats.example.com/runlight/api/mail", { headers: { authorization: "Bearer t" } }))).json();
  assert.equal(answer.source, null);
  assert.ok(!("app" in answer), "an install without an app mailer answers as before");
});

test("tests asked for at once send one, samples wait a minute per site, and a site sends at most 20 in an hour", async () => {
  let now = Date.UTC(2026, 9, 7, 12);
  const sent: MailMessage[] = [];
  let fail = "";
  const rl = runlight({
    store: sqlite({ path: ":memory:" }),
    sites: [{ id: "blog", hostnames: ["blog.example.com"] }, { id: "shop", hostnames: ["shop.example.com"] }],
    now: () => now,
    mail: {
      from: "site@example.com",
      via: "WordPress",
      send: async (m) => {
        // Slow, as a real service is, so requests sent together are all waiting at once.
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (fail) throw new Error(fail);
        sent.push(m);
      },
    },
  });
  const { handler } = rl.routes({ token: "t".repeat(32), origin: "https://stats.example.com" });
  const call = async (method: string, path: string, body?: unknown) => {
    const answer = await handler(new Request(`https://stats.example.com/runlight${path}`, { method, headers: { authorization: `Bearer ${"t".repeat(32)}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: answer.status, body: (await answer.json()) as any };
  };

  // Five tests at once: the minute is taken before the first goes out, so one is sent.
  const tests = await Promise.all(Array.from({ length: 5 }, () => call("POST", "/api/mail/test", { to: "jon@example.com" })));
  assert.deepEqual(tests.map((t) => t.status).sort(), [200, 429, 429, 429, 429]);
  assert.equal(sent.length, 1);
  // A test that failed gives its minute back, so it can be tried again once the setting is fixed.
  now += 60_000;
  fail = "SMTP connect() failed";
  assert.equal((await call("POST", "/api/mail/test", { to: "jon@example.com" })).status, 400);
  fail = "";
  assert.equal((await call("POST", "/api/mail/test", { to: "jon@example.com" })).status, 200);
  assert.equal(sent.length, 2);

  // Samples wait a minute for the whole site, so another report, or one deleted and added again, starts no new count.
  const report = async (site: string, email: string) => (await call("POST", `/api/reports?site=${site}`, { email, frequency: "weekly" })).body.report.id as string;
  const first = await report("blog", "a@example.com");
  const second = await report("blog", "b@example.com");
  assert.equal((await call("POST", `/api/reports/${first}/send?site=blog`)).status, 200);
  const soon = await call("POST", `/api/reports/${second}/send?site=blog`);
  assert.deepEqual([soon.status, soon.body.code], [429, "sample_soon"]);
  assert.equal((await call("DELETE", `/api/reports/${first}?site=blog`)).status, 200);
  const added = await report("blog", "a@example.com");
  assert.equal((await call("POST", `/api/reports/${added}/send?site=blog`)).status, 429);
  const shop = await report("shop", "c@example.com");
  assert.equal((await call("POST", `/api/reports/${shop}/send?site=shop`)).status, 200, "another site has its own minute");

  // A minute apart, a site's samples still stop at 20 an hour, and the install's tests at 20 too.
  for (let i = 1; i < 20; i++) {
    now += 60_000;
    assert.equal((await call("POST", `/api/reports/${i % 2 ? second : added}/send?site=blog`)).status, 200, `sample ${i + 1}`);
  }
  now += 60_000;
  const hourly = await call("POST", `/api/reports/${second}/send?site=blog`);
  assert.deepEqual(hourly, { status: 429, body: { error: "20 test emails and samples went out in the last hour. Try again later.", code: "mail_hourly", params: { count: "20" } } });
  assert.equal((await call("POST", `/api/reports/${shop}/send?site=shop`)).status, 200, "another site is not held up");
  for (let i = 2; i < 20; i++) {
    now += 60_000;
    assert.equal((await call("POST", "/api/mail/test", { to: "jon@example.com" })).status, 200, `test ${i + 1}`);
  }
  now += 60_000;
  assert.equal((await call("POST", "/api/mail/test", { to: "jon@example.com" })).body.code, "mail_hourly");
  // An hour after the first ones, they can go again.
  now += 60 * 60_000;
  assert.equal((await call("POST", `/api/reports/${second}/send?site=blog`)).status, 200);
  assert.equal((await call("POST", "/api/mail/test", { to: "jon@example.com" })).status, 200);
});
