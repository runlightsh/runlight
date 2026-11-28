import { base } from "./api.js";

/**
 * The order sites were dragged into in All sites, kept in this browser only, as a list of site ids.
 * The site menu, All sites, and the site that opens first all follow it. Sites missing from it, such
 * as one added since, follow in the install's own order.
 */
const KEY = `runlight_site_order:${base}`;

export function savedOrder(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function saveOrder(ids: string[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(ids));
  } catch {
    // Private windows may refuse; the order then holds until the page is closed.
  }
}

/** The sites in the saved order, then the rest as they came. */
export function inOrder<T extends { id: string }>(sites: T[], order: string[]): T[] {
  if (!order.length) return sites;
  const rank = new Map(order.map((id, i) => [id, i]));
  return sites
    .map((site, i) => ({ site, i }))
    .sort((a, b) => (rank.get(a.site.id) ?? order.length + a.i) - (rank.get(b.site.id) ?? order.length + b.i))
    .map((x) => x.site);
}
