import { test } from "node:test";
import assert from "node:assert/strict";
import { zipSync, strToU8 } from "fflate";
import { parseEpub } from "../server/epub.js";
import { ExtractError } from "../server/extract.js";

const xhtml = (body, title = "x") =>
  `<?xml version="1.0" encoding="utf-8"?><!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${title}</title></head><body>${body}</body></html>`;

function makeEpub(files) {
  return Buffer.from(zipSync(Object.fromEntries(Object.entries({
    mimetype: "application/epub+zip",
    "META-INF/container.xml": `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    ...files,
  }).map(([k, v]) => [k, strToU8(v)]))));
}

const EPUB3 = {
  "OEBPS/content.opf": `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>The Test Book</dc:title><dc:creator>Jane Author</dc:creator></metadata>
    <manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="cover" href="text/cover.xhtml" media-type="application/xhtml+xml"/>
    <item id="copy" href="text/copyright.xhtml" media-type="application/xhtml+xml"/><item id="c1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="notes" href="text/notes.xhtml" media-type="application/xhtml+xml"/></manifest>
    <spine><itemref idref="cover"/><itemref idref="copy"/><itemref idref="c1"/><itemref idref="c2"/><itemref idref="notes" linear="no"/></spine></package>`,
  "OEBPS/nav.xhtml": xhtml(`<nav epub:type="toc"><ol><li><a href="text/copyright.xhtml">Copyright</a></li><li><a href="text/ch1.xhtml">Chapter One: Beginnings</a></li><li><a href="text/ch2.xhtml#start">Chapter Two</a></li></ol></nav>
    <nav epub:type="landmarks"><ol><li><a epub:type="bodymatter" href="text/ch1.xhtml">Start</a></li></ol></nav>`),
  "OEBPS/text/cover.xhtml": xhtml(`<div><img src="../images/cover.jpg" alt="Cover"/></div>`),
  "OEBPS/text/copyright.xhtml": xhtml(`<p>Copyright 2026 Jane Author. All rights reserved.</p>`),
  "OEBPS/text/ch1.xhtml": xhtml(`<div class="para">It was a quiet morning when Mr. Smith arrived.</div><div class="para">Nobody expected him.</div><p>The end of the first chapter.<sup class="noteref"><a href="notes.xhtml#n1">[1]</a></sup></p>`),
  "OEBPS/text/ch2.xhtml": xhtml(`<h2 id="start">Chapter Two</h2><p>Things got <em>worse</em> from there.</p>`),
  "OEBPS/text/notes.xhtml": xhtml(`<p>1. A footnote nobody wants read in sequence.</p>`),
};

test("EPUB 3: title, author, chapters from the table of contents, start of text", () => {
  const book = parseEpub(makeEpub(EPUB3));
  assert.equal(book.title, "The Test Book");
  assert.equal(book.byline, "Jane Author");
  assert.equal(book.kind, "book");
  const texts = book.paragraphs.map((p) => (p.heading ? `# ${p.text}` : p.text));
  assert.deepEqual(texts, [
    "# The Test Book",
    "# Copyright",
    "Copyright 2026 Jane Author. All rights reserved.",
    "# Chapter One: Beginnings",
    "It was a quiet morning when Mr. Smith arrived.",
    "Nobody expected him.",
    "The end of the first chapter.",
    "# Chapter Two",
    "Things got worse from there.",
  ]);
  assert.equal(book.paragraphs[book.startAt].text, "Chapter One: Beginnings", "starts at the body matter, skipping front matter");
  assert.ok(!book.paragraphs.some((p) => p.image), "no images in books");
});

test("EPUB 2: chapter names from toc.ncx", () => {
  const book = parseEpub(makeEpub({
    "OEBPS/content.opf": `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Old Book</dc:title></metadata>
      <manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="a" href="a.html" media-type="application/xhtml+xml"/></manifest>
      <spine toc="ncx"><itemref idref="a"/></spine><guide><reference type="text" href="a.html"/></guide></package>`,
    "OEBPS/toc.ncx": `<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap><navPoint id="p1"><navLabel><text>Part I</text></navLabel><content src="a.html"/></navPoint></navMap></ncx>`,
    "OEBPS/a.html": xhtml("<p>Once upon a time.</p>"),
  }));
  assert.equal(book.title, "Old Book");
  assert.equal(book.byline, null);
  assert.deepEqual(book.paragraphs.map((p) => p.text), ["Old Book", "Part I", "Once upon a time."]);
  assert.equal(book.startAt, 1);
});

test("DRM-protected books get a clear message; font obfuscation is fine", () => {
  const drm = `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/><enc:CipherData><enc:CipherReference URI="OEBPS/text/ch1.xhtml"/></enc:CipherData></enc:EncryptedData></encryption>`;
  assert.throws(() => parseEpub(makeEpub({ ...EPUB3, "META-INF/encryption.xml": drm })), (e) => e instanceof ExtractError && /DRM/.test(e.message));
  const fonts = drm.replace("http://www.w3.org/2001/04/xmlenc#aes128-cbc", "http://www.idpf.org/2008/embedding").replace("text/ch1.xhtml", "fonts/a.otf");
  assert.equal(parseEpub(makeEpub({ ...EPUB3, "META-INF/encryption.xml": fonts })).title, "The Test Book");
});

test("not an EPUB", () => {
  assert.throws(() => parseEpub(Buffer.from("hello")), ExtractError);
  assert.throws(() => parseEpub(Buffer.from(zipSync({ "a.txt": strToU8("x") }))), ExtractError);
});
