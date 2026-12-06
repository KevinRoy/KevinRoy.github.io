const fs = require("fs/promises");
const crypto = require("crypto");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const FEEDS_PATH = path.join(ROOT, "data", "ai-feeds.json");
const OUTPUT_PATH = path.join(ROOT, "ai", "index.html");
const ARTICLES_DIR = path.join(ROOT, "ai", "articles");
const CATEGORY_ORDER = ["AIBase AI 日报", "AIHOT 精选", "AIBase 每日快讯"];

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

function cleanText(value = "") {
  return decodeEntities(String(value).replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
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

function parseDate(value) {
  if (!value) return 0;
  if (typeof value === "number") return value > 1e12 ? value : value * 1000;
  const text = cleanText(String(value));
  const cjkMatch = text.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/);
  if (cjkMatch) {
    const time = Date.parse(`${cjkMatch[1]}T${cjkMatch[2]}+08:00`);
    return Number.isNaN(time) ? 0 : time;
  }
  const time = Date.parse(text);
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

function cleanAibaseDescription(raw) {
  const text = cleanText(raw);
  const stripped = text.replace(/^欢迎来到【AI日报】栏目[\s\S]*?https?:\/\/app\.aibase\.com\/zh\/?\s*/i, "").trim();
  return stripped || text;
}

function resolveNuxtObject(payload, obj) {
  const resolved = {};
  for (const [key, idx] of Object.entries(obj)) {
    resolved[key] = typeof idx === "number" && Number.isInteger(idx) && idx >= 0 && idx < payload.length
      ? payload[idx]
      : idx;
  }
  return resolved;
}

async function fetchAibase(feed) {
  const response = await fetch(feed.url, {
    headers: {
      "user-agent": "Mozilla/5.0 (compatible; KevinRoy.github.io AI feed builder; +https://github.com/KevinRoy)",
      "accept": "text/html,application/xhtml+xml,*/*",
      "accept-language": "zh-CN,zh;q=0.9",
    },
    signal: AbortSignal.timeout(30000),
  });

  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}`);
  }

  const html = await response.text();
  const nuxtMatch = html.match(/<script[^>]+id=["']__NUXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!nuxtMatch) {
    throw new Error("Missing __NUXT_DATA__ payload");
  }

  const payload = JSON.parse(nuxtMatch[1]);
  if (!Array.isArray(payload)) {
    throw new Error("Invalid __NUXT_DATA__ payload");
  }

  const seen = new Set();
  const items = [];

  for (const entry of payload) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (!("oid" in entry && "title" in entry && "description" in entry)) continue;

    const resolved = resolveNuxtObject(payload, entry);
    if (typeof resolved.oid !== "string" && typeof resolved.oid !== "number") continue;

    const title = cleanText(resolved.title || "");
    if (!title) continue;

    const link = new URL(`${feed.pathPrefix}${resolved.oid}`, feed.url).toString();
    if (seen.has(link)) continue;
    seen.add(link);

    const content = cleanAibaseDescription(resolved.description || resolved.subtitle || "");
    const summary = truncateSummary(content);
    const date = parseDate(resolved.createTime || resolved.timestamp);
    const source = cleanText(resolved.sourceName || "") || "AIBase";

    items.push({
      title,
      originalTitle: "",
      link,
      originalLink: link,
      aihotLink: "",
      summary,
      content,
      date,
      source,
      sourceBadge: "AIBase",
      category: feed.category,
    });
  }

  if (!items.length) {
    throw new Error("No items parsed from __NUXT_DATA__");
  }

  items.sort((a, b) => b.date - a.date);
  return items.slice(0, feed.limit || 20);
}

async function fetchAihot(feed) {
  const response = await fetch(feed.url, {
    headers: {
      "user-agent": "KevinRoy.github.io AI feed builder (contact: https://github.com/KevinRoy)",
      "accept": "application/json, text/plain, */*",
    },
    signal: AbortSignal.timeout(30000),
  });

  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  const rawItems = Array.isArray(data.items)
    ? data.items
    : (data.data && Array.isArray(data.data.items) ? data.data.items : []);

  const items = rawItems.map((item) => {
    const title = cleanText(item.title || "");
    const rawOriginalTitle = cleanText(item.originalTitle || "");
    const originalTitle = rawOriginalTitle && rawOriginalTitle !== title ? rawOriginalTitle : "";
    const aihotLink = (item.links && item.links.aihot) || item.aihotCanonical || "";
    const originalLink = (item.links && item.links.original) || item.url || "";
    const link = aihotLink || originalLink;
    const rawSummary = cleanText(item.summary || "");
    const reason = cleanText(item.reason || item.selectionReason || "");
    const content = [rawSummary, reason ? `推荐理由：${reason}` : ""].filter(Boolean).join("\n\n");
    const sourceName = item.source && item.source.name ? cleanText(item.source.name) : cleanText(item.sourceName || "");

    return {
      title,
      originalTitle,
      link,
      originalLink,
      aihotLink,
      summary: truncateSummary(rawSummary || reason),
      content,
      date: parseDate(item.publishedAt || item.discoveredAt),
      source: sourceName ? `AIHOT · ${sourceName}` : "AIHOT",
      sourceBadge: "AIHOT",
      category: feed.category,
    };
  }).filter((item) => item.title && item.link);

  if (!items.length) {
    throw new Error("No items returned from AIHOT API");
  }

  return items;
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
                <span class="feed-source-badge">${escapeHtml(item.sourceBadge)}</span>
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
    title: "AI 资讯",
    description: "每日聚合 AIBase 与 AIHOT 中文 AI 资讯汇总",
    activeNav: "ai",
    body: `
        <section class="finance-header">
          <h1>AI 资讯</h1>
          <p>每日聚合 <a href="https://news.aibase.com" target="_blank" rel="noopener">AIBase</a> 与 <a href="https://aihot.news" target="_blank" rel="noopener">AIHOT</a> 中文 AI 资讯汇总，3 分钟速览行业动态。<span class="feed-updated">更新时间：${escapeHtml(generatedAt)}</span></p>
        </section>
${sections || `
        <section class="finance-section">
          <h2>暂无内容</h2>
          <p>还没有抓取到 AI 资讯，请稍后再试。</p>
        </section>`}
${errorBlock}
`,
  });
}

function renderArticlePage(item) {
  const body = item.content || item.summary || "这个来源只提供标题或摘要信息，暂无可展示的正文内容。";
  const bodyParagraphs = String(body).split(/\n{2,}/).map((paragraph) => paragraph.trim()).filter(Boolean);
  const primaryLink = item.originalLink || item.link;
  const aihotExtra = item.aihotLink && item.aihotLink !== primaryLink
    ? ` · <a href="${escapeHtml(item.aihotLink)}" target="_blank" rel="noopener">在 AIHOT 查看</a>`
    : "";

  return renderShell({
    title: item.title,
    description: item.summary || item.title,
    activeNav: "ai",
    body: `
        <article class="feed-detail">
          <p class="feed-detail-back"><a href="/ai/">返回 AI 资讯</a></p>
          <header class="feed-detail-header">
            <h1>${escapeHtml(item.title)}</h1>
            <p>${escapeHtml(formatDate(item.date))} · ${escapeHtml(item.source)}</p>
          </header>
          <div class="feed-detail-body">
            ${bodyParagraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join("\n            ")}
          </div>
          <p class="feed-detail-source"><a href="${escapeHtml(primaryLink)}" target="_blank" rel="noopener">查看原文</a>${aihotExtra}</p>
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
    ...(config.aibase || []).map((feed) => ({ feed, run: () => fetchAibase(feed) })),
    ...(config.aihot || []).map((feed) => ({ feed, run: () => fetchAihot(feed) })),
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
      const slug = itemSlug(item);
      items.push({ ...item, slug, localUrl: `/ai/articles/${slug}/` });
    }
  });

  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await writeArticlePages(items);
  await fs.writeFile(OUTPUT_PATH, renderPage(items, errors), "utf8");

  console.log(`Generated ${path.relative(ROOT, OUTPUT_PATH)} with ${items.length} items.`);
  if (errors.length) {
    console.warn(`Skipped ${errors.length} feeds: ${errors.map((error) => error.name).join(", ")}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
