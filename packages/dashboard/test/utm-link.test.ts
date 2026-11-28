import assert from "node:assert/strict";
import { test } from "node:test";
import { campaignLink } from "../src/utm-link.js";

test("a campaign link adds the filled-in tags to the page address, in the usual order", () => {
  assert.equal(
    campaignLink("https://example.com/pricing", { source: "newsletter", medium: "email", campaign: "spring_sale" }),
    "https://example.com/pricing?utm_source=newsletter&utm_medium=email&utm_campaign=spring_sale",
  );
  assert.equal(campaignLink("https://example.com/", { source: " linkedin ", term: "", content: "footer" }), "https://example.com/?utm_source=linkedin&utm_content=footer");
});

test("a campaign link keeps the page's own query and fragment, and replaces tags it already had", () => {
  assert.equal(
    campaignLink("https://example.com/shop?ref=a&utm_source=old#top", { source: "new", campaign: "Spring Sale & More" }),
    "https://example.com/shop?ref=a&utm_source=new&utm_campaign=Spring+Sale+%26+More#top",
  );
});

test("a campaign link takes an address without a scheme as https, and refuses what is not a web address", () => {
  assert.equal(campaignLink("example.com/about", { source: "x" }), "https://example.com/about?utm_source=x");
  assert.equal(campaignLink("", { source: "x" }), "");
  assert.equal(campaignLink("   ", { source: "x" }), "");
  assert.equal(campaignLink("javascript:alert(1)", { source: "x" }), "");
  assert.equal(campaignLink("ftp://example.com/", { source: "x" }), "");
  assert.equal(campaignLink("https://", { source: "x" }), "");
});
