const fs = require("fs/promises");
const crypto = require("crypto");
const https = require("https");
const path = require("path");
const { translateItems } = require("./lib/translate");

const ROOT = path.resolve(__dirname, "..");
const FEEDS_PATH = path.join(ROOT, "data", "game-feeds.json");
const OUTPUT_PATH = path.join(ROOT, "game", "index.html");
const ARTICLES_DIR = path.join(ROOT, "game", "articles");
const CATEGORY_ORDER = ["机核", "游研社", "Steam 官方更新"];
const NON_ZH_EN_PATTERN = /[\u0400-\u04ff\u3040-\u30ff]/;

const entityMap = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(value = "") {
  return String(value).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (_, entity) => {
    if (entity[0] === "#") {
      const code = entity[1].toLowerCase() === "x"
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    }
    return entityMap[entity] || _;
  });
}

function stripCdata(value = "") {
  return String(value)
    .replace(/<!\[CDATA\[/gi, "")
    .replace(/\]\]>/g, "");
}

function stripScripts(value = "") {
  return String(value)
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, "");
}

function cleanText(value = "") {
  return decodeEntities(stripCdata(decodeEntities(stripCdata(value))).replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

function htmlToParagraphs(raw = "") {
  const decoded = stripCdata(decodeEntities(stripCdata(raw)));
  const unwrapped = stripScripts(decoded);
  const withBreaks = unwrapped
    .replace(/<\/(?:p|div|li|h[1-6]|blockquote)>/gi, "\n\n")
    .replace(/<br\s*\/?>/gi, "\n\n");
  return withBreaks
    .split(/\n{2,}/)
    .map((part) => cleanText(part))
    .filter(Boolean)
    .join("\n\n");
}

function cleanSteamContent(raw = "") {
  return decodeEntities(String(raw))
    .replace(/\\\[/g, "[")
    .replace(/\\\]/g, "]")
    .replace(/\[(?:\/)?[a-z*][^\]]*\]/gi, " ")
    .replace(/\{STEAM_CLAN[^}]*\}\S*/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateSummary(text = "", maxLength = 160) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  if (flat.length <= maxLength) return flat;
  return `${flat.slice(0, maxLength - 1).trim()}…`;
}

function escapeHtml(value = "") {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function itemSlug(item) {
  return crypto.createHash("sha1").update(item.link).digest("hex").slice(0, 12);
}

function rawTag(block, tagName) {
  const match = block.match(new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "i"));
  return match ? match[1] : "";
}

function firstTag(block, tagName) {
  return cleanText(rawTag(block, tagName));
}

function parseDate(value) {
  if (!value) return 0;
  if (typeof value === "number") return value > 1e12 ? value : value * 1000;
  const time = Date.parse(cleanText(value));
  return Number.isNaN(time) ? 0 : time;
}

function formatDate(timestamp) {
  if (!timestamp) return "";
  const date = new Date(timestamp);
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date).replace(/\//g, "-");
}

function requestText(url, redirects = 3) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      timeout: 30000,
      headers: {
        "user-agent": "Mozilla/5.0 (compatible; KevinRoy.github.io game feed builder; +https://github.com/KevinRoy)",
        "accept": "application/rss+xml, application/atom+xml, application/xml, application/json, text/plain, */*",
      },
    }, (response) => {
      const location = response.headers.location;
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && location && redirects > 0) {
        response.resume();
        resolve(requestText(new URL(location, url), redirects - 1));
        return;
      }

      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
      });
      response.on("end", () => {
        if (response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(`${response.statusCode} ${response.statusMessage}`));
          return;
        }
        resolve(body);
      });
    });

    request.on("timeout", () => {
      request.destroy(new Error("request timeout"));
    });
    request.on("error", reject);
  });
}

async function fetchRss(feed) {
  const xml = await requestText(feed.url);
  const itemMatches = [...xml.matchAll(/<item\b[\s\S]*?<\/item>/gi)];
  const entryMatches = [...xml.matchAll(/<entry\b[\s\S]*?<\/entry>/gi)];
  const blocks = itemMatches.length ? itemMatches.map((m) => m[0]) : entryMatches.map((m) => m[0]);
  const isAtom = !itemMatches.length;

  const items = blocks.map((block) => {
    const title = firstTag(block, "title");
    const linkMatch = isAtom ? block.match(/<link[^>]+href=["']([^"']+)["'][^>]*>/i) : null;
    const rawLink = linkMatch ? decodeEntities(linkMatch[1]) : firstTag(block, "link");
    const link = rawLink ? new URL(rawLink, feed.url).toString() : "";
    const rawBody = rawTag(block, "content:encoded") ||
      rawTag(block, "description") ||
      rawTag(block, "summary") ||
      rawTag(block, "content");
    const content = htmlToParagraphs(rawBody).slice(0, 1200);
    const date = parseDate(
      firstTag(block, "pubDate") ||
      firstTag(block, "published") ||
      firstTag(block, "updated") ||
      firstTag(block, "dc:date")
    );

    return {
      title,
      link,
      summary: "",
      content,
      date,
      source: feed.name,
      category: feed.category,
    };
  }).filter((item) => item.title && item.link && !NON_ZH_EN_PATTERN.test(item.title));

  if (!items.length) {
    throw new Error("No items parsed from RSS feed");
  }

  items.sort((a, b) => b.date - a.date);
  return items.slice(0, feed.limit || 15);
}

async function fetchSteam(feed) {
  const url = new URL("https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/");
  url.searchParams.set("appid", String(feed.appid));
  url.searchParams.set("count", "10");
  url.searchParams.set("feeds", "steam_community_announcements");
  const data = JSON.parse(await requestText(url));
  const items = data.appnews && Array.isArray(data.appnews.newsitems) ? data.appnews.newsitems : [];

  return items
    .map((item) => {
      const rawTitle = cleanText(item.title);
      const body = cleanSteamContent(item.contents || "").slice(0, 600);
      return {
        title: `${feed.name}: ${rawTitle}`,
        rawTitle,
        link: item.url,
        summary: "",
        content: body,
        date: parseDate(item.date),
        source: "Steam",
        category: feed.category,
      };
    })
    .filter((item) => item.rawTitle && item.link && !NON_ZH_EN_PATTERN.test(item.rawTitle))
    .slice(0, feed.limit || 5);
}

function postProcessGameText(text = "") {
  return String(text)
    .replace(/\s*：\s*/g, "：")
    .replace(/([\u4e00-\u9fff])\s+([\u4e00-\u9fff])/g, "$1$2")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function groupItems(items) {
  const groups = new Map();
  for (const category of CATEGORY_ORDER) {
    groups.set(category, []);
  }
  for (const item of items) {
    if (!groups.has(item.category)) groups.set(item.category, []);
    groups.get(item.category).push(item);
  }
  for (const [category, group] of groups.entries()) {
    if (!group.length) {
      groups.delete(category);
    } else {
      group.sort((a, b) => b.date - a.date);
    }
  }
  return groups;
}

function renderItems(items) {
  return items.map((item) => `
          <article class="feed-card">
            <div class="feed-card-row">
              <a class="feed-card-title" href="${escapeHtml(item.localUrl)}"${item.originalTitle ? ` title="${escapeHtml(item.originalTitle)}"` : ""}>${escapeHtml(item.title)}</a>
              <span class="feed-card-meta">
                <span class="feed-source-badge">${escapeHtml(item.source)}</span>
                <time>${escapeHtml(formatDate(item.date))}</time>
              </span>
            </div>${item.summary ? `
            <p class="feed-card-summary">${escapeHtml(item.summary)}</p>` : ""}
          </article>`).join("");
}

function renderShell({ title, description, activeNav, body }) {
  const navActive = (name) => activeNav === name ? " nav-tab-active" : "";

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(title)} | 有时放纵</title>
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
  <meta name="description" content="${escapeHtml(description)}">
  <link rel="icon" type="image/x-icon" href="/favicon.ico">
  <link rel="stylesheet" href="/css/style.css" type="text/css">
</head>
<body>
  <div id="container">
    <div class="left-col">
      <div class="overlay"></div>
      <div class="intrude-less">
        <header id="header" class="inner">
          <hgroup>
            <h1 class="header-author"><a href="/">Kevin Roy</a></h1>
          </hgroup>
          <div class="switch-area">
            <div class="switch-wrap">
              <section class="switch-part switch-part1">
                <nav class="header-menu">
                  <ul>
                    <li><a class="nav-tab${navActive("it")}" href="/">IT</a></li>
                    <li><a class="nav-tab${navActive("ai")}" href="/ai/">AI</a></li>
                    <li><a class="nav-tab${navActive("finance")}" href="/finance/">金融</a></li>
                    <li><a class="nav-tab${navActive("game")}" href="/game/">游戏</a></li>
                    <li><a class="nav-tab${navActive("archives")}" href="/archives/">归档</a></li>
                  </ul>
                </nav>
              </section>
            </div>
          </div>
        </header>
      </div>
    </div>

    <div class="mid-col">
      <div class="body-wrap finance-wrap">
${body}
      </div>

      <footer id="footer">
        <div class="outer">
          <div id="footer-info">
            <div class="footer-left">&copy; 2016–2026 Kevin Roy</div>
          </div>
        </div>
      </footer>
    </div>
  </div>
</body>
</html>
`;
}

function renderPage(items, errors) {
  const generatedAt = formatDate(Date.now());
  const groups = groupItems(items);
  const sections = [...groups.entries()].map(([category, group]) => `
        <section class="finance-section">
          <h2>${escapeHtml(category)}</h2>${renderItems(group)}
        </section>`).join("\n");

  const errorBlock = errors.length ? `
        <section class="finance-note">
          <h2>暂时不可用的来源</h2>
          <p>${escapeHtml(errors.map((error) => `${error.name}: ${error.message}`).join("；"))}</p>
        </section>` : "";

  return renderShell({
    title: "游戏资讯",
    description: "聚合机核、游研社中文游戏资讯与 Steam 官方更新",
    activeNav: "game",
    body: `
        <section class="finance-header">
          <h1>游戏资讯</h1>
          <p>聚合机核、游研社中文游戏资讯与 Steam 官方更新公告。<span class="feed-updated">更新时间：${escapeHtml(generatedAt)}</span></p>
        </section>
${sections || `
        <section class="finance-section">
          <h2>暂无内容</h2>
          <p>还没有抓取到游戏资讯，请稍后再试。</p>
        </section>`}
${errorBlock}
`,
  });
}

function renderArticlePage(item) {
  const body = item.content || item.summary || "这个来源未提供可抓取正文，暂时只能显示标题。";
  const bodyParagraphs = String(body).split(/\n{2,}/).map((paragraph) => paragraph.trim()).filter(Boolean);
  return renderShell({
    title: item.title,
    description: item.summary || item.title,
    activeNav: "game",
    body: `
        <article class="feed-detail">
          <p class="feed-detail-back"><a href="/game/">返回游戏资讯</a></p>
          <header class="feed-detail-header">
            <h1>${escapeHtml(item.title)}</h1>
            <p>${escapeHtml(formatDate(item.date))} · ${escapeHtml(item.source)}</p>
          </header>
          <div class="feed-detail-body">
            ${bodyParagraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join("\n            ")}
          </div>
          <p class="feed-detail-source"><a href="${escapeHtml(item.link)}" target="_blank" rel="noopener">查看原文</a></p>
        </article>
`,
  });
}

async function writeArticlePages(items) {
  await fs.rm(ARTICLES_DIR, { recursive: true, force: true });
  await fs.mkdir(ARTICLES_DIR, { recursive: true });

  await Promise.all(items.map(async (item) => {
    const dir = path.join(ARTICLES_DIR, item.slug);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "index.html"), renderArticlePage(item), "utf8");
  }));
}

async function main() {
  const config = JSON.parse(await fs.readFile(FEEDS_PATH, "utf8"));
  const tasks = [
    ...(config.rss || []).map((feed) => ({ feed, run: () => fetchRss(feed) })),
    ...(config.steam || []).map((feed) => ({ feed, run: () => fetchSteam(feed) })),
  ];

  const results = await Promise.allSettled(tasks.map((task) => task.run()));
  const errors = [];
  const seen = new Set();
  const items = [];

  results.forEach((result, index) => {
    const { feed } = tasks[index];
    if (result.status === "rejected") {
      errors.push({ name: feed.name, message: result.reason.message });
      return;
    }

    for (const item of result.value) {
      const key = item.link.replace(/#.*$/, "");
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
  });

  const translated = (await translateItems(items, "game")).map((item) => {
    const slug = itemSlug(item);
    const title = postProcessGameText(item.title);
    const content = postProcessGameText(item.content);
    const summary = truncateSummary(content);
    return { ...item, title, summary, content, slug, localUrl: `/game/articles/${slug}/` };
  });

  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await writeArticlePages(translated);
  await fs.writeFile(OUTPUT_PATH, renderPage(translated, errors), "utf8");

  console.log(`Generated ${path.relative(ROOT, OUTPUT_PATH)} with ${translated.length} items.`);
  if (errors.length) {
    console.warn(`Skipped ${errors.length} feeds: ${errors.map((error) => error.name).join(", ")}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
