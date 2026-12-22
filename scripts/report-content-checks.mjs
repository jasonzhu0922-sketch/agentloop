import { chromium } from "playwright-core";

// Render a static report in an isolated blank page. Never load a local file URL,
// run its scripts, send requests or navigate to another origin.
export async function visibleReportText(html) {
  const browser = await chromium.launch({ channel: "chrome", headless: true,
    proxy: { server: "http://127.0.0.1:9", bypass: "<-loopback>" } });
  try {
    const page = await browser.newPage({ javaScriptEnabled: false, serviceWorkers: "block", acceptDownloads: false });
    await page.route("**/*", route => route.abort());
    await page.setContent(html, { waitUntil: "domcontentloaded", timeout: 10000 });
    return await page.evaluate(() => {
      const parts = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const text = walker.currentNode, parent = text.parentElement;
        if (!text.textContent.trim() || !parent || parent.closest("script,style,template,head")) continue;
        if (!parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
        const style = getComputedStyle(parent);
        if (parseFloat(style.fontSize) < 1 || style.webkitTextFillColor === "rgba(0, 0, 0, 0)") continue;
        const range = document.createRange();
        range.selectNodeContents(text);
        const visible = Array.from(range.getClientRects()).some(rect => {
          let left = Math.max(0, rect.left), right = rect.right, top = Math.max(0, rect.top), bottom = rect.bottom;
          for (let el = parent; el; el = el.parentElement) {
            const css = getComputedStyle(el), box = el.getBoundingClientRect();
            if (css.overflowX === "hidden" || css.overflowX === "clip") {
              left = Math.max(left, box.left);
              right = Math.min(right, box.right);
            }
            if (css.overflowY === "hidden" || css.overflowY === "clip") {
              top = Math.max(top, box.top);
              bottom = Math.min(bottom, box.bottom);
            }
          }
          return left < right && top < bottom;
        });
        if (visible) parts.push(text.textContent);
      }
      return parts.join("\n");
    });
  } finally {
    await browser.close();
  }
}

export function orderedParagraphCoverage(paragraphs, text) {
  const compact = value => value.replace(/\s+/gu, "");
  const source = paragraphs.map(compact).filter(Boolean);
  const actual = compact(text);
  let offset = 0;
  for (const [i, paragraph] of source.entries()) {
    const index = actual.indexOf(paragraph, offset);
    if (index < 0) return { complete: false, matched: i, total: source.length };
    offset = index + paragraph.length;
  }
  return { complete: source.length > 0, matched: source.length, total: source.length };
}
