// Turn an EPUB file into the same { title, paragraphs } shape as an extracted article.
import { unzipSync, strFromU8 } from "fflate";
import { parseHTML, DOMParser } from "linkedom";
import { htmlToParagraphs, cleanText, ExtractError } from "./extract.js";

const MAX_CHARS = 4_000_000; // ~ a 700k-word book; plenty
const FONT_OBFUSCATION = /idpf\.org\/2008\/embedding|ns\.adobe\.com\/pdf\/enc#RC/;

function resolvePath(base, href) {
  const clean = decodeURIComponent(href.split("#")[0]);
  if (!clean) return "";
  const parts = base.split("/").slice(0, -1);
  for (const seg of clean.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

const xml = (s) => new DOMParser().parseFromString(s, "text/xml");
// Namespaced tags (dc:title, opf:item) come through with or without prefixes depending on the book.
const byLocal = (doc, name) => [...doc.querySelectorAll("*")].filter((el) => (el.localName || el.tagName).replace(/^.*:/, "").toLowerCase() === name);

function readTocTitles(files, manifest, spineTocId) {
  // file path -> title of a contents entry pointing at the *start* of that file. Entries that
  // point into the middle of a file (e.g. at an illustration) don't name what the file starts with.
  const titles = new Map();
  const add = (path, title, href) => {
    title = cleanText(title);
    if (path && title && !href.includes("#") && !titles.has(path)) titles.set(path, title);
  };
  // EPUB 3: the navigation document.
  const nav = [...manifest.values()].find((m) => m.properties.includes("nav"));
  if (nav && files[nav.path]) {
    const { document } = parseHTML(strFromU8(files[nav.path]));
    const tocNav = [...document.querySelectorAll("nav")].find((n) => /toc/.test(n.getAttribute("epub:type") || n.getAttribute("type") || n.getAttribute("role") || "")) || document.querySelector("nav");
    tocNav?.querySelectorAll("a[href]").forEach((a) => add(resolvePath(nav.path, a.getAttribute("href")), a.textContent, a.getAttribute("href")));
  }
  // EPUB 2: toc.ncx.
  const ncx = manifest.get(spineTocId) || [...manifest.values()].find((m) => m.mediaType === "application/x-dtbncx+xml");
  if (ncx && files[ncx.path]) {
    const doc = xml(strFromU8(files[ncx.path]));
    for (const point of byLocal(doc, "navpoint")) {
      const label = byLocal(point, "text")[0]?.textContent;
      const src = byLocal(point, "content")[0]?.getAttribute("src");
      if (src) add(resolvePath(ncx.path, src), label, src);
    }
  }
  return titles;
}

// Where the actual text starts (skipping cover, copyright, etc.), if the book says.
function findBodyStart(files, manifest, opf, opfPath) {
  const nav = [...manifest.values()].find((m) => m.properties.includes("nav"));
  if (nav && files[nav.path]) {
    const { document } = parseHTML(strFromU8(files[nav.path]));
    const a = document.querySelector('nav a[epub\\:type~="bodymatter"], a[epub\\:type="bodymatter"]');
    if (a) return resolvePath(nav.path, a.getAttribute("href"));
  }
  const ref = byLocal(opf, "reference").find((r) => /^(text|bodymatter|start)$/i.test(r.getAttribute("type") || ""));
  return ref ? resolvePath(opfPath, ref.getAttribute("href")) : null;
}

const CONTENTS = /^((table of )?contents|list of (illustrations|figures|plates))\.?$/i;

// Remove things nobody wants read out: Project Gutenberg's license header/footer, and the
// book's printed table of contents (a list of chapter names). paragraphs[0] is the title.
function tidyBook(paragraphs) {
  const end = paragraphs.findIndex((p) => /^\*{3}\s*END OF (THE|THIS) PROJECT GUTENBERG/i.test(p.text));
  if (end > 0) paragraphs.length = end;
  const start = paragraphs.findIndex((p) => /^\*{3}\s*START OF (THE|THIS) PROJECT GUTENBERG/i.test(p.text));
  if (start > 0) paragraphs.splice(1, start);
  // "Caption text. CHAPTER II." right before "CHAPTER II." (illustrated editions): keep the plain one.
  for (let i = paragraphs.length - 2; i >= 1; i--) {
    const [a, b] = [paragraphs[i], paragraphs[i + 1]];
    const norm = (t) => t.toLowerCase().replace(/[\s.]+$/, "");
    if (a.heading && b.heading && a.text.length > b.text.length && norm(a.text).endsWith(norm(b.text))) paragraphs.splice(i, 1);
  }
  for (let i = 1; i < paragraphs.length; i++) {
    if (!(paragraphs[i].heading && CONTENTS.test(paragraphs[i].text))) continue;
    let j = i + 1;
    while (j < paragraphs.length && !paragraphs[j].heading) j++;
    // Only if what follows looks like a list of names, not real prose.
    const run = paragraphs.slice(i + 1, j);
    if (run.every((p) => p.text.length < 120)) paragraphs.splice(i, j - i);
  }
}

export function parseEpub(buffer) {
  let files;
  try {
    // Skip media we don't need, to keep memory down.
    files = unzipSync(new Uint8Array(buffer), {
      filter: (f) => !/\.(jpe?g|png|gif|webp|svg|bmp|ttf|otf|woff2?|mp3|mp4|m4a|ogg)$/i.test(f.name),
    });
  } catch {
    throw new ExtractError("That file doesn't look like an EPUB (it isn't a valid zip file).");
  }

  const container = files["META-INF/container.xml"];
  if (!container) throw new ExtractError("That file doesn't look like an EPUB.");
  const rootfile = byLocal(xml(strFromU8(container)), "rootfile")[0]?.getAttribute("full-path");
  if (!rootfile || !files[rootfile]) throw new ExtractError("This EPUB is damaged (its contents list is missing).");

  // DRM: real encryption of the text (font obfuscation is harmless and common).
  const enc = files["META-INF/encryption.xml"] && strFromU8(files["META-INF/encryption.xml"]);
  if (enc) {
    const doc = xml(enc);
    const lockedText = byLocal(doc, "encrypteddata").some((ed) => {
      const algo = byLocal(ed, "encryptionmethod")[0]?.getAttribute("Algorithm") || "";
      const uri = byLocal(ed, "cipherreference")[0]?.getAttribute("URI") || "";
      return !FONT_OBFUSCATION.test(algo) && /\.(x?html?|xml)$/i.test(uri);
    });
    if (lockedText) {
      throw new ExtractError("This book is copy-protected (DRM), so it can't be read. DRM-free EPUBs work: for example from Project Gutenberg, Standard Ebooks, or stores that sell DRM-free.", 422);
    }
  }

  const opf = xml(strFromU8(files[rootfile]));
  const manifest = new Map();
  for (const item of byLocal(opf, "item")) {
    manifest.set(item.getAttribute("id"), {
      path: resolvePath(rootfile, item.getAttribute("href") || ""),
      mediaType: item.getAttribute("media-type") || "",
      properties: (item.getAttribute("properties") || "").split(/\s+/),
    });
  }
  const spineEl = byLocal(opf, "spine")[0];
  const spine = byLocal(opf, "itemref")
    .filter((r) => r.getAttribute("linear") !== "no")
    .map((r) => manifest.get(r.getAttribute("idref")))
    .filter((m) => m && /html|xml/.test(m.mediaType) && !m.properties.includes("nav") && files[m.path]);
  if (!spine.length) throw new ExtractError("Couldn't find any chapters in this EPUB.");

  const title = cleanText(byLocal(opf, "title")[0]?.textContent) || "Untitled book";
  const author = byLocal(opf, "creator").map((c) => cleanText(c.textContent)).filter(Boolean).join(", ") || null;
  const tocTitles = readTocTitles(files, manifest, spineEl?.getAttribute("toc"));
  const bodyStart = findBodyStart(files, manifest, opf, rootfile);

  const paragraphs = [{ text: title, heading: true }];
  let chars = 0;
  let startAt = 0;
  for (const item of spine) {
    const { document } = parseHTML(strFromU8(files[item.path]));
    const body = document.querySelector("body") || document.documentElement;
    if (!body) continue;
    const paras = htmlToParagraphs(body.innerHTML, "https://book.invalid/", { book: true });
    if (!paras.length) continue;
    const tocTitle = tocTitles.get(item.path);
    const first = paras[0];
    // Use the table of contents' name only when the chapter has no heading of its own.
    if (tocTitle && !first.heading) paras.unshift({ text: tocTitle, heading: true });
    if (item.path === bodyStart && !startAt) startAt = paragraphs.length;
    for (const p of paras) {
      chars += p.text?.length || 0;
      if (chars > MAX_CHARS) throw new ExtractError("That book is too long to load in one go.", 413);
      paragraphs.push(p);
    }
  }
  tidyBook(paragraphs);
  if (startAt >= paragraphs.length) startAt = 0;
  if (paragraphs.length < 2) throw new ExtractError("Couldn't find any readable text in this EPUB.", 422);

  return { title, byline: author, siteName: author || "Book", url: null, kind: "book", startAt, paragraphs };
}
