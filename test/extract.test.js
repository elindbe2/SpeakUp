import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

process.env.ALLOW_PRIVATE_URLS = "1";
const { extractArticle, htmlToParagraphs, ExtractError } = await import("../server/extract.js");

const ARTICLE = `<!doctype html><html><head><title>Why Cats Nap | The Daily Paw</title>
<meta property="og:site_name" content="The Daily Paw"></head><body>
<nav><a href="/">Home</a> <a href="/about">About</a> Subscribe now!</nav>
<article>
<h1>Why Cats Nap</h1>
<p class="byline">By Jane Doe</p>
<p>Cats sleep for twelve to sixteen hours a day.[1] Researchers have long wondered why such efficient hunters spend so much time resting, and the answer turns out to involve energy budgets.</p>
<h2>The energy budget</h2>
<p>Hunting takes short, intense bursts of effort. Between those bursts, a cat conserves energy by sleeping, which keeps its metabolism ready for the next chase.</p>
<ul><li><p>Kittens sleep even more than adults do.</p></li><li>Older cats sleep more too.</li></ul>
<p>So the next time your cat naps on your keyboard, remember: it is just following an ancient, very sensible plan for survival in the wild.</p>
</article>
<footer>© 2026 The Daily Paw. All rights reserved.</footer>
<script>alert("x")</script>
</body></html>`;

function serve(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler).listen(0, "127.0.0.1", () => resolve(srv));
  });
}

test("extracts article paragraphs and drops page chrome", async () => {
  const srv = await serve((req, res) => {
    if (req.url === "/old") { res.writeHead(301, { location: "/cats" }); return res.end(); }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(ARTICLE);
  });
  try {
    const doc = await extractArticle(`http://127.0.0.1:${srv.address().port}/old`);
    assert.match(doc.url, /\/cats$/);
    assert.equal(doc.title, "Why Cats Nap");
    const texts = doc.paragraphs.map((p) => p.text);
    assert.equal(texts[0], "Why Cats Nap");
    assert.ok(doc.paragraphs[0].heading);
    assert.ok(texts.some((t) => t.startsWith("Cats sleep for twelve")));
    assert.ok(!texts.join(" ").includes("[1]"), "citation markers removed");
    assert.ok(texts.includes("Kittens sleep even more than adults do."));
    assert.ok(texts.includes("Older cats sleep more too."));
    assert.ok(doc.paragraphs.find((p) => p.text === "The energy budget")?.heading);
    assert.ok(!texts.join(" ").includes("Subscribe"), "nav removed");
    assert.ok(!texts.join(" ").includes("alert"), "scripts removed");
  } finally {
    srv.close();
  }
});

test("friendly errors for blocked sites and non-html", async () => {
  const srv = await serve((req, res) => {
    if (req.url === "/pdf") { res.writeHead(200, { "content-type": "application/pdf" }); return res.end("%PDF"); }
    res.writeHead(403); res.end();
  });
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    await assert.rejects(extractArticle(`${base}/x`), (e) => e instanceof ExtractError && /paste/i.test(e.message));
    await assert.rejects(extractArticle(`${base}/pdf`), (e) => e instanceof ExtractError && /PDF/.test(e.message));
    await assert.rejects(extractArticle("ftp://example.com"), ExtractError);
    await assert.rejects(extractArticle("not a url"), ExtractError);
  } finally {
    srv.close();
  }
});

test("blocks private addresses by default", async () => {
  delete process.env.ALLOW_PRIVATE_URLS;
  try {
    for (const u of ["http://127.0.0.1/", "http://10.0.0.5/", "http://169.254.169.254/latest", "http://[::1]/", "http://192.168.1.1/"]) {
      await assert.rejects(extractArticle(u), (e) => e instanceof ExtractError && /isn't allowed/.test(e.message), u);
    }
  } finally {
    process.env.ALLOW_PRIVATE_URLS = "1";
  }
});

test("nested blocks are not read twice", () => {
  const p = htmlToParagraphs("<blockquote><p>Quoted line.</p></blockquote><ul><li>One</li><li><p>Two</p></li></ul>");
  assert.deepEqual(p.map((x) => x.text), ["Quoted line.", "One", "Two"]);
});

test("images are kept for display, captions are not read, ads and pixels are dropped", () => {
  const html = `
    <p>Intro paragraph.</p>
    <p><img src="data:image/svg+xml,x" data-lazy-src="/img/photo.jpg" width="640" height="480" alt="A photo"></p>
    <noscript><img src="/img/photo.jpg"></noscript>
    <figure><img src="//cdn.example.com/chart.png" srcset="//cdn.example.com/chart.png 1x, //cdn.example.com/chart@2x.png 2x" width="500" height="300">
      <figcaption>Figure 1: a chart</figcaption></figure>
    <p><a href="https://ads.example"><img src="https://ads.example/banner.gif" width="728" height="90"></a></p>
    <p><img src="https://track.example/pixel.gif" width="1" height="1"></p>
    <p><img src="/icon.png" width="20" height="20"></p>
    <p>Closing paragraph.</p>`;
  const out = htmlToParagraphs(html, "https://site.example/post/");
  const imgs = out.filter((p) => p.image);
  assert.deepEqual(imgs.map((i) => i.image), ["https://site.example/img/photo.jpg", "https://cdn.example.com/chart.png"]);
  assert.equal(imgs[0].alt, "A photo");
  assert.equal(imgs[1].caption, "Figure 1: a chart");
  assert.match(imgs[1].srcset, /^https:\/\/cdn\.example\.com\/chart\.png 1x, https:\/\/cdn\.example\.com\/chart@2x\.png 2x$/);
  assert.deepEqual(out.filter((p) => p.text).map((p) => p.text), ["Intro paragraph.", "Closing paragraph."]);
});
