// Fetches raw articles from Google News RSS and the Federal Register API.
// Only articles from outlets listed in config/sources.ts are kept.

import { createHash } from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import { findOutlet, OUTLETS, type DirectFeed, type TopicConfig } from "@/config/sources";

/** An article as it comes out of a feed, before Claude has looked at it. */
export interface RawArticle {
  id: string;
  title: string;
  url: string;
  source: string;
  paywalled: boolean;
  publishedAt: string;
  snippet: string;
}

const USER_AGENT = "cap-one-news/1.0 (news briefing site; +https://github.com/joshjessee/cap-one-news)";

export function articleId(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 16);
}

/** Lowercase, strip punctuation: lets us spot the same headline from two queries. */
export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function googleNewsUrl(query: string): string {
  return `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
}

const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" });

interface GoogleNewsItem {
  title?: string;
  link?: string;
  pubDate?: string;
  description?: string;
  source?: string | { "#text"?: string; "@_url"?: string };
}

/**
 * Reuters "quote pages" (e.g. "Capital One Financial Corp (COF.A) | Stock Price & Latest News")
 * are just a share price and a list of headlines, not a news story.
 */
export function isQuotePage(title: string): boolean {
  return /\|\s*Stock Price & Latest News\s*$/i.test(title);
}

/** Turn a Google News RSS document into articles from our trusted outlets. */
export function parseGoogleNewsRss(rss: string): RawArticle[] {
  const doc = xml.parse(rss);
  const rawItems = doc?.rss?.channel?.item ?? [];
  const items: GoogleNewsItem[] = Array.isArray(rawItems) ? rawItems : [rawItems];

  const articles: RawArticle[] = [];
  for (const item of items) {
    const sourceUrl = typeof item.source === "object" ? item.source["@_url"] : undefined;
    const sourceName = typeof item.source === "object" ? item.source["#text"] : item.source;
    if (!sourceUrl || !item.link || !item.title) continue;

    const outlet = findOutlet(sourceUrl);
    if (!outlet) continue; // Not a source we trust → skip

    // Google appends " - Outlet Name" to headlines; remove it.
    let title = String(item.title);
    if (sourceName && title.endsWith(` - ${sourceName}`)) {
      title = title.slice(0, -(sourceName.length + 3));
    }
    if (isQuotePage(title)) continue;

    // The description usually just repeats the headline; only keep it if it adds something.
    let snippet = stripHtml(String(item.description ?? ""));
    if (sourceName) snippet = snippet.replace(new RegExp(`\\s*${escapeRegExp(sourceName)}$`), "");
    if (normalizeTitle(snippet).startsWith(normalizeTitle(title))) snippet = "";

    const published = item.pubDate ? new Date(item.pubDate) : new Date();
    articles.push({
      id: articleId(item.link),
      title,
      url: item.link,
      source: outlet.name,
      paywalled: outlet.paywalled,
      publishedAt: isNaN(published.getTime()) ? new Date().toISOString() : published.toISOString(),
      snippet,
    });
  }
  return articles;
}

interface RssItem {
  title?: string;
  link?: string;
  pubDate?: string;
  description?: string;
}

/** Turn a publisher's own RSS feed into articles, keeping only items that match `mustMention`. */
export function parseDirectRss(rss: string, feed: DirectFeed): RawArticle[] {
  const outlet = OUTLETS.find((o) => o.domain === feed.domain);
  if (!outlet) throw new Error(`${feed.domain} is not in OUTLETS`);

  const doc = xml.parse(rss);
  const rawItems = doc?.rss?.channel?.item ?? [];
  const items: RssItem[] = Array.isArray(rawItems) ? rawItems : [rawItems];

  const articles: RawArticle[] = [];
  for (const item of items) {
    if (!item.title || !item.link) continue;
    const title = stripHtml(String(item.title));
    const snippet = stripHtml(String(item.description ?? "")).slice(0, 600);
    if (feed.mustMention && !feed.mustMention.test(`${title} ${snippet}`)) continue;

    const url = String(item.link).trim();
    const published = item.pubDate ? new Date(item.pubDate) : new Date();
    articles.push({
      id: articleId(url),
      title,
      url,
      source: outlet.name,
      paywalled: outlet.paywalled,
      publishedAt: isNaN(published.getTime()) ? new Date().toISOString() : published.toISOString(),
      snippet,
    });
  }
  return articles;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const RETRY_WAITS_MS = [5_000, 15_000]; // How long to wait before each retry
const GOOGLE_GAP_MS = 1_500; // Pause between Google News searches (plus up to 1s extra)

/**
 * Download a page. If the site says "too many requests" (HTTP 429) or is briefly
 * unavailable (503), wait and try again, up to twice, instead of skipping it.
 */
async function fetchText(url: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) return res.text();
    const canRetry = (res.status === 429 || res.status === 503) && attempt < RETRY_WAITS_MS.length;
    if (!canRetry) throw new Error(`HTTP ${res.status} for ${url}`);
    // Use the site's own Retry-After hint (in seconds) if it gives one, up to 30s.
    const hinted = Number(res.headers.get("retry-after")) * 1000;
    const wait = hinted > 0 ? Math.min(hinted, 30_000) : RETRY_WAITS_MS[attempt];
    // A little randomness so parallel searches don't all retry at the same moment.
    await sleep(wait + Math.random() * 2_000);
  }
}

interface FederalRegisterDoc {
  title: string;
  abstract: string | null;
  html_url: string;
  publication_date: string;
  type: string;
  agencies?: { name?: string }[];
}

/** AI-related rules, notices and presidential documents from the Federal Register. */
async function fetchFederalRegister(sinceDays: number): Promise<RawArticle[]> {
  const since = new Date(Date.now() - sinceDays * 86_400_000).toISOString().slice(0, 10);
  const params = new URLSearchParams({
    "conditions[term]": '"artificial intelligence"',
    "conditions[publication_date][gte]": since,
    order: "newest",
    per_page: "25",
  });
  for (const f of ["title", "abstract", "html_url", "publication_date", "type", "agencies"]) {
    params.append("fields[]", f);
  }
  const body = await fetchText(`https://www.federalregister.gov/api/v1/documents.json?${params}`);
  const results: FederalRegisterDoc[] = JSON.parse(body).results ?? [];
  const outlet = OUTLETS.find((o) => o.domain === "federalregister.gov")!;

  return results.map((doc) => {
    const agencies = (doc.agencies ?? []).map((a) => a.name).filter(Boolean).join(", ");
    return {
      id: articleId(doc.html_url),
      title: doc.title,
      url: doc.html_url,
      source: outlet.name,
      paywalled: false,
      // Federal Register dates have no time; treat as noon Eastern so "x hours ago" is sensible.
      publishedAt: new Date(`${doc.publication_date}T16:00:00Z`).toISOString(),
      snippet: [doc.type, agencies, doc.abstract].filter(Boolean).join(" — ").slice(0, 600),
    };
  });
}

/**
 * Fetch every feed for a topic. A feed that fails is logged and skipped,
 * so one broken source never stops the whole refresh.
 */
export async function fetchTopicArticles(
  topic: TopicConfig,
): Promise<{ articles: RawArticle[]; feedsTried: number; feedsFailed: number }> {
  const queries = [...topic.queries];
  if (topic.coreOutletPhrase) {
    for (const outlet of OUTLETS.filter((o) => o.core)) {
      queries.push(`${topic.coreOutletPhrase} site:${outlet.domain} when:3d`);
    }
  }

  let feedsFailed = 0;
  // Outlets whose own feed we read successfully; Google results for them are dropped below.
  const directSources = new Set<string>();
  // Google searches go one at a time with a short pause between them. Sending them all at
  // once looked like a flood to Google, which sometimes refused the whole batch (429/503).
  const googleSearches = (async () => {
    const results: RawArticle[][] = [];
    for (const [i, q] of queries.entries()) {
      if (i > 0) await sleep(GOOGLE_GAP_MS + Math.random() * 1_000);
      try {
        const found = parseGoogleNewsRss(await fetchText(googleNewsUrl(q)));
        console.log(`  ✓ ${found.length.toString().padStart(3)} from Google News: ${q}`);
        results.push(found);
      } catch (err) {
        console.warn(`  ✗ Google News query failed (${q}): ${(err as Error).message}`);
        feedsFailed++;
        results.push([]);
      }
    }
    return results;
  })();

  const otherJobs: Promise<RawArticle[]>[] = [];
  for (const feed of topic.directFeeds ?? []) {
    otherJobs.push(
      fetchText(feed.url)
        .then((rss) => {
          const found = parseDirectRss(rss, feed);
          directSources.add(findOutlet(feed.domain)!.name);
          console.log(`  ✓ ${found.length.toString().padStart(3)} from ${feed.url}`);
          return found;
        })
        .catch((err) => {
          console.warn(`  ✗ Feed failed (${feed.url}): ${(err as Error).message}`);
          feedsFailed++;
          return [];
        }),
    );
  }

  if (topic.includeFederalRegister) {
    otherJobs.push(
      fetchFederalRegister(7)
        .then((found) => {
          console.log(`  ✓ ${found.length.toString().padStart(3)} from the Federal Register`);
          return found;
        })
        .catch((err) => {
          console.warn(`  ✗ Federal Register failed: ${(err as Error).message}`);
          feedsFailed++;
          return [];
        }),
    );
  }

  // Other sites (NIST, Federal Register) are fetched at the same time as the Google searches.
  const [fromGoogle, fromOthers] = await Promise.all([googleSearches, Promise.all(otherJobs)]);
  const articles = dedupe([
    ...fromOthers.flat(),
    ...fromGoogle
      .flat()
      .filter((a) => !directSources.has(a.source))
      .filter((a) => passesStrictOutlets(a, topic)),
  ]);
  return { articles, feedsTried: queries.length + otherJobs.length, feedsFailed };
}

/** False for a Google result from a "strict" outlet that doesn't mention what the topic is about. */
export function passesStrictOutlets(article: RawArticle, topic: TopicConfig): boolean {
  const strict = topic.strictOutlets;
  if (!strict) return true;
  const strictNames = OUTLETS.filter((o) => strict.domains.includes(o.domain)).map((o) => o.name);
  if (!strictNames.includes(article.source)) return true;
  return strict.mustMention.test(`${article.title} ${article.snippet}`);
}

/** Remove repeats: same link, or the same headline from the same outlet. */
export function dedupe(articles: RawArticle[]): RawArticle[] {
  const seen = new Set<string>();
  const out: RawArticle[] = [];
  for (const a of articles) {
    const titleKey = `${a.source}|${normalizeTitle(a.title)}`;
    if (seen.has(a.id) || seen.has(titleKey)) continue;
    seen.add(a.id);
    seen.add(titleKey);
    out.push(a);
  }
  return out;
}
