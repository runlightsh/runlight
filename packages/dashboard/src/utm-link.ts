import type { Key } from "./i18n.js";

/** The UTM tags in the order people fill them in, each with its label, example, and hint. */
export const TAGS = [
  { key: "source", label: "utm.source", hint: "utm.sourceHint", example: "newsletter", known: "utm_source" },
  { key: "medium", label: "utm.medium", hint: "utm.mediumHint", example: "email", known: "utm_medium" },
  { key: "campaign", label: "utm.campaign", hint: "utm.campaignHint", example: "spring_sale", known: "utm_campaign" },
  { key: "term", label: "utm.term", hint: "utm.termHint", example: "", known: "" },
  { key: "content", label: "utm.content", hint: "utm.contentHint", example: "", known: "" },
] as const satisfies ReadonlyArray<{ key: string; label: Key; hint: Key; example: string; known: string }>;

export type Tag = (typeof TAGS)[number]["key"];

/**
 * The page address with the tags added, keeping its own query and fragment, or "" while the address
 * is not one. An address without a scheme is taken as https.
 */
export function campaignLink(page: string, tags: Partial<Record<Tag, string>>): string {
  const address = page.trim();
  if (!address) return "";
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(address) ? address : `https://${address}`);
  } catch {
    return "";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "";
  for (const { key } of TAGS) {
    const value = tags[key]?.trim();
    if (value) url.searchParams.set(`utm_${key}`, value);
    else url.searchParams.delete(`utm_${key}`);
  }
  return url.toString();
}
