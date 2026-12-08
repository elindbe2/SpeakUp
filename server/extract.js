// Fetch a web page and pull out the readable article text.
import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";
import dns from "node:dns/promises";
import net from "node:net";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const MAX_BYTES = 8 * 1024 * 1024;

export class ExtractError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 10 || a === 127 || a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return isPrivateIp(v.slice(7));
  return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80");
}

// Stop people using the server to poke at internal networks.
async function assertPublicHost(host) {
  if (process.env.ALLOW_PRIVATE_URLS === "1") return;
  const hostname = host.replace(/^\[|\]$/g, ""); // IPv6 literals come wrapped in []
  const addrs = net.isIP(hostname)
    ? [{ address: hostname }]
    : await dns.lookup(hostname, { all: true }).catch(() => {
        throw new ExtractError("Couldn't find that website. Check the link.");
      });
  if (addrs.some((a) => isPrivateIp(a.address))) {
    throw new ExtractError("That address isn't allowed.");
  }
}

async function fetchPage(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new ExtractError("That doesn't look like a valid link.");
  }
  for (let hop = 0; hop < 5; hop++) {
    if (!/^https?:$/.test(url.protocol)) throw new ExtractError("Only http and https links work.");
    await assertPublicHost(url.hostname);
    const res = await fetch(url, {
      redirect: "manual",
      headers: {
        "user-agent": UA,
        accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
        "accept-language": "en-US,en;q=0.9",
      },
      signal: AbortSignal.timeout(15000),
    }).catch((e) => {
      throw new ExtractError(`Couldn't reach that site (${e.cause?.code || e.name}).`, 502);
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      url = new URL(res.headers.get("location"), url);
      continue;
    }
    if (!res.ok) {
      throw new ExtractError(
        res.status === 403 || res.status === 401
          ? "That site blocks automatic readers. Copy the article text and paste it instead."
          : `The site answered with an error (${res.status}).`,
        502
      );
    }
    const type = res.headers.get("content-type") || "";
    if (!/text\/html|xhtml|text\/plain/.test(type)) {
      throw new ExtractError("That link isn't a web page (PDFs and files aren't supported yet). Paste the text instead.");
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_BYTES) throw new ExtractError("That page is too large.");
    const charset = /charset=([^;]+)/i.exec(type)?.[1]?.trim() || "utf-8";
    let html;
    try {
      html = new TextDecoder(charset).decode(buf);
    } catch {
      html = new TextDecoder("utf-8").decode(buf);
    }
    return { html, url: url.toString(), isText: type.includes("text/plain") };
  }
  throw new ExtractError("Too many redirects.");
}

const BLOCKS = "p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, dt, dd, td";

// Things nobody wants read aloud. Removed before Readability runs, because Readability
// strips the class names we'd need to recognise them afterwards. (noscript is kept until
// after Readability, which uses it to recover lazy-loaded images.)
const JUNK = [
  "script", "style", "svg", "button", "form", "iframe",
  "sup.reference", "sup.noprint", ".mw-editsection", ".reflist", ".references", ".mw-references-wrap",
  ".refbegin", ".navbox", ".navbox-styles", ".hatnote", ".shortdescription", ".mw-empty-elt", ".metadata",
  ".infobox", ".sidebar", "table.ambox", ".printfooter", ".noprint", ".side-box", ".haudio",
  "[aria-hidden='true']", "[hidden]",
].join(", ");
// Caption text: shown under its image, never read aloud.
const CAPTIONS = "figcaption, .wp-caption-text, .thumbcaption, .gallery-caption, .caption, .image-caption";

// Section headings that mark the end of the article proper.
const END_MATTER = /^(references|notes|footnotes|citations|sources|bibliography|see also|external links|further reading|related (articles|stories|reading)|read more|more from|recommended|comments?|share this( article)?|about the authors?)\b/i;

const absUrl = (u, base) => {
  try {
    return u ? new URL(u.trim(), base).href : "";
  } catch {
    return "";
  }
};

// Find the real image behind lazy-loading tricks and remember it (plus its caption) on the
// <img> itself, in attributes Readability leaves alone.
function tagImages(document, base) {
  for (const img of document.querySelectorAll("img")) {
    if (img.hasAttribute("data-su-src")) continue;
    const lazy = img.getAttribute("data-lazy-src") || img.getAttribute("data-src") || img.getAttribute("data-original");
    const src = img.getAttribute("src") || "";
    const real = lazy || (src.startsWith("data:") ? "" : src);
    if (!real) continue;
    img.setAttribute("data-su-src", absUrl(real, base));
    const srcset = img.getAttribute("data-lazy-srcset") || img.getAttribute("data-srcset") || img.getAttribute("srcset") || "";
    if (srcset && !srcset.startsWith("data:")) {
      const abs = srcset
        .split(",")
        .map((c) => c.trim().split(/\s+/))
        .filter(([u]) => u)
        .map(([u, d]) => `${absUrl(u, base)}${d ? ` ${d}` : ""}`)
        .join(", ");
      img.setAttribute("data-su-srcset", abs);
    }
    const holder = img.closest("figure, .wp-caption, .thumb, .image, [class*='caption']");
    const cap = holder?.querySelector(CAPTIONS);
    if (cap) img.setAttribute("data-su-caption", cleanText(cap.textContent).slice(0, 500));
  }
}

function preClean(document, base) {
  document.querySelectorAll(JUNK).forEach((n) => n.remove());
  tagImages(document, base);
  document.querySelectorAll(CAPTIONS).forEach((n) => n.remove());
  // Readability drops headings whose own or wrapper's class looks unimportant (e.g. Wikipedia's "mw-heading").
  document.querySelectorAll("h1, h2, h3, h4, h5, h6").forEach((h) => {
    h.removeAttribute("class");
    if (h.parentNode?.getAttribute?.("class")?.includes("heading")) h.parentNode.removeAttribute("class");
  });
}

// Icons, tracking pixels and banner ads aren't worth showing.
function worthShowing(img) {
  const w = Number(img.getAttribute("width")) || 0;
  const h = Number(img.getAttribute("height")) || 0;
  if ((w && w < 80) || (h && h < 60)) return false;
  if (w && h && (w / h > 5 || h / w > 5)) return false;
  return true;
}

// Turn Readability's article HTML into the list of paragraphs (and images) to show and speak.
// Book mode (EPUB chapters): no images, also read leaf <div>s (common in converted books),
// and skip the web-article heuristics that look for where an article "ends".
export function htmlToParagraphs(html, base = "https://example.invalid/", { book = false } = {}) {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  preClean(document, base);
  document.querySelectorAll("noscript").forEach((n) => n.remove());
  const out = [];
  const seen = new Set();
  let textCount = 0;
  const blocks = book ? `${BLOCKS}, div` : BLOCKS;
  for (const el of document.querySelectorAll(book ? blocks : `${BLOCKS}, img`)) {
    if (el.tagName === "IMG") {
      const src = el.getAttribute("data-su-src") || absUrl(el.getAttribute("src"), base);
      if (!src || src.startsWith("data:") || seen.has(src) || !worthShowing(el)) continue;
      seen.add(src);
      const item = { image: src };
      const srcset = el.getAttribute("data-su-srcset");
      if (srcset) item.srcset = srcset;
      const alt = cleanText(el.getAttribute("alt"));
      if (alt) item.alt = alt.slice(0, 300);
      const caption = el.getAttribute("data-su-caption");
      if (caption) item.caption = caption;
      const w = Number(el.getAttribute("width")), h = Number(el.getAttribute("height"));
      if (w > 0 && h > 0) Object.assign(item, { width: w, height: h });
      out.push(item);
      continue;
    }
    // Skip containers whose text is covered by a nested block (e.g. li > p).
    if (el.querySelector(blocks)) continue;
    const text = cleanText(el.textContent);
    if (!text || text.length < 2) continue;
    const isHeading = /^H[1-6]$/.test(el.tagName);
    const key = text.slice(0, 200);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!book && isHeading && textCount >= 3 && END_MATTER.test(text)) break;
    if (/^[↑^]\s/.test(text)) continue; // stray footnote back-links
    out.push({ text, heading: isHeading });
    textCount++;
  }
  // "Last updated: ..." / "Filed under ..." near the end usually means the article is over
  // and what follows is promos or related links.
  if (book) return out;
  const endAt = out.findIndex((p, i) => i > out.length * 0.6 && p.text && /^(last (updated|modified)|filed (under|in)|tags?:|categories:|posted in)\b/i.test(p.text));
  if (endAt > 0) out.length = endAt;
  // Drop trailing images (usually author photos and ads after the last paragraph).
  while (out.length && out[out.length - 1].image) out.pop();
  if (!out.some((p) => p.text)) {
    out.length = 0;
    const text = cleanText(document.body.textContent);
    if (text) splitPlainText(text).forEach((t) => out.push({ text: t, heading: false }));
  }
  return out;
}

export function cleanText(s) {
  return (s || "")
    .replace(/\s+/g, " ")
    // Footnote markers and Wikipedia-style editorial notes: [12], [a], [citation needed], [when?] ...
    .replace(/\s?\[(\d{1,3}|[a-z]|nb \d+|note \d+|edit|citation needed|better source needed|independent source needed|clarification needed|verification needed|failed verification|page needed|dubious[^\]]{0,30}|unreliable source\??|when\?|who\?|which\?|according to whom\?|by whom\?|update)\]/gi, "")
    .trim();
}

export function splitPlainText(text) {
  return text
    .replace(/\r/g, "")
    .split(/\n\s*\n|\n(?=\s*[-*•\d]+[.)]?\s)/)
    .map((p) => p.replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

// "Why Cats Nap | The Daily Paw" -> "Why Cats Nap"
function tidyTitle(title, h1, siteName) {
  if (h1 && h1.length > 3 && title.startsWith(h1)) return h1;
  if (siteName) {
    const esc = siteName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const stripped = title.replace(new RegExp(`\\s+[|\\-–—·:]\\s+${esc}$`, "i"), "");
    if (stripped) return stripped;
  }
  return title;
}

export async function extractArticle(rawUrl) {
  const page = await fetchPage(rawUrl);
  if (page.isText) {
    return { title: page.url, byline: null, siteName: null, url: page.url, paragraphs: splitPlainText(page.html).map((text) => ({ text, heading: false })) };
  }
  const { document } = parseHTML(page.html);
  const h1 = cleanText(document.querySelector("h1")?.textContent);
  const ogSite = cleanText(document.querySelector('meta[property="og:site_name"]')?.getAttribute("content"));
  preClean(document, page.url);
  const article = new Readability(document, { charThreshold: 200 }).parse();
  if (!article || !article.content) {
    throw new ExtractError("Couldn't find an article on that page. Try pasting the text instead.", 422);
  }
  const paragraphs = htmlToParagraphs(article.content, page.url);
  if (!paragraphs.some((p) => p.text)) {
    throw new ExtractError("Couldn't find any readable text on that page. It may be behind a paywall or need JavaScript. Paste the text instead.", 422);
  }
  // Readability usually leaves the headline out of content.
  const host = new URL(page.url).hostname.replace(/^(www|en|m)\./, "");
  const siteName = ogSite || cleanText(article.siteName) || host;
  const title = tidyTitle(cleanText(article.title), h1, siteName) || host;
  if (paragraphs[0]?.text !== title) paragraphs.unshift({ text: title, heading: true });
  return {
    title,
    byline: cleanText(article.byline) || null,
    siteName,
    url: page.url,
    paragraphs,
  };
}
