import type { Context, Config } from "@netlify/functions";
import * as cheerio from "cheerio";
import { XMLParser } from "fast-xml-parser";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

type Severity = "high" | "medium" | "low";
type Category = "indexability" | "onpage" | "technical";

type Evidence = { url: string; detail: string };

type Issue = {
  id: string;
  title: string;
  severity: Severity;
  category: Category;
  description: string;
  recommendation: string;
  evidence?: Evidence[];
};

type PageResult = {
  url: string;
  finalUrl?: string;
  status: number;
  contentType?: string;
  responseTimeMs?: number;
  htmlBytes?: number;
  title?: string;
  titleLength?: number;
  metaDescription?: string;
  metaDescriptionLength?: number;
  h1Count?: number;
  canonical?: string | null;
  robotsMeta?: string | null;
  viewport?: string | null;
  lang?: string | null;
  structuredDataTypes?: string[];
};

type RobotsInfo = {
  ok: boolean;
  status?: number;
  hasSitemapDirective: boolean;
  sitemapUrls: string[];
  disallowAll: boolean;
  hostDirectives: string[];
  rawSample?: string;
};

type SitemapInfo = {
  found: boolean;
  checkedUrls: string[];
  urlCount?: number;
  isIndex?: boolean;
  sampleUrls?: string[];
  error?: string;
};

type AuditResponse = {
  summary: {
    baseUrl: string;
    scannedAt: string;
    scannedPages: number;
    limits: { maxPages: number; maxLinksToCheck: number };
    scores: { indexability: number; onpage: number; technical: number };
  };
  robots: RobotsInfo;
  sitemap: SitemapInfo;
  pages: PageResult[];
  issues: Issue[];
};

function clamp(n: number, min: number, max: number) {
  return Math.max(min, Math.min(max, n));
}

function normalizeInputUrl(input: string): URL {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("URL is empty");
  // If user pasted without protocol, assume https.
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const url = new URL(withProto);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Only http/https are supported");
  if (url.username || url.password) throw new Error("URL must not contain credentials");
  return url;
}

function stripFragment(u: URL): URL {
  const x = new URL(u.toString());
  x.hash = "";
  return x;
}

function isPrivateIp(ip: string): boolean {
  // IPv6 quick checks
  const lower = ip.toLowerCase();
  if (lower === "::1") return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // fc00::/7 (approx)
  if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) return true; // fe80::/10 (approx)

  // IPv4
  const parts = ip.split(".").map((x) => Number(x));
  if (parts.length !== 4 || parts.some((x) => Number.isNaN(x))) return false;
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

async function assertSafeHostname(hostname: string) {
  if (!hostname) throw new Error("Invalid hostname");
  const h = hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost")) throw new Error("Blocked hostname: localhost");
  // If user passed raw IP
  const ipType = isIP(h);
  if (ipType !== 0) {
    if (isPrivateIp(h)) throw new Error("Blocked IP (private/loopback)");
    return;
  }

  // Resolve DNS
  const records = await lookup(hostname, { all: true });
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw new Error(`Blocked hostname (resolves to private IP): ${rec.address}`);
    }
  }
}

async function fetchWithTimeout(url: string, init?: RequestInit & { timeoutMs?: number }) {
  const timeoutMs = init?.timeoutMs ?? 15000;
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  const headers = new Headers(init?.headers);
  headers.set("user-agent", headers.get("user-agent") || "SEO-Audit-Bot/1.0 (+https://netlify.com)");
  headers.set("accept", headers.get("accept") || "*/*");
  try {
    const res = await fetch(url, { ...init, headers, signal: controller.signal, redirect: "follow" });
    return res;
  } finally {
    clearTimeout(id);
  }
}

function parseRobotsTxt(txt: string): RobotsInfo {
  const lines = txt.split(/\r?\n/).map((l) => l.trim());
  const sitemapUrls: string[] = [];
  const hostDirectives: string[] = [];

  // Very light parser: track UA blocks, look for User-agent: *
  let currentUAs: string[] = [];
  let disallowAll = false;
  let inStarGroup = false;
  let starDisallowSlash = false;
  let starHasAllowRoot = false;

  for (const raw of lines) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;

    const m = line.match(/^([a-zA-Z\-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();

    if (key === "user-agent") {
      currentUAs = [value.toLowerCase()];
      inStarGroup = currentUAs.includes("*");
      continue;
    }

    if (key === "sitemap") {
      try {
        const u = new URL(value);
        sitemapUrls.push(u.toString());
      } catch {
        // ignore bad
      }
      continue;
    }

    if (key === "host") {
      hostDirectives.push(value);
      continue;
    }

    if (inStarGroup && key === "disallow") {
      if (value === "/") starDisallowSlash = true;
      continue;
    }
    if (inStarGroup && key === "allow") {
      if (value === "/" || value === "") starHasAllowRoot = true;
      continue;
    }
  }

  disallowAll = starDisallowSlash && !starHasAllowRoot;

  return {
    ok: true,
    hasSitemapDirective: sitemapUrls.length > 0,
    sitemapUrls,
    disallowAll,
    hostDirectives,
    rawSample: txt.slice(0, 800),
  };
}

async function getRobots(base: URL): Promise<RobotsInfo> {
  const robotsUrl = new URL("/robots.txt", base.origin).toString();
  try {
    const t0 = Date.now();
    const res = await fetchWithTimeout(robotsUrl, { timeoutMs: 12000 });
    const status = res.status;
    if (!res.ok) {
      return { ok: false, status, hasSitemapDirective: false, sitemapUrls: [], disallowAll: false, hostDirectives: [] };
    }
    const txt = await res.text();
    const info = parseRobotsTxt(txt);
    info.status = status;
    // (t0 is kept to avoid "unused" if you expand later)
    void t0;
    return info;
  } catch {
    return { ok: false, hasSitemapDirective: false, sitemapUrls: [], disallowAll: false, hostDirectives: [] };
  }
}

async function detectSitemap(base: URL, robots: RobotsInfo): Promise<SitemapInfo> {
  const candidates: string[] = [];
  for (const s of robots.sitemapUrls) candidates.push(s);
  candidates.push(new URL("/sitemap.xml", base.origin).toString());

  const checked: string[] = [];
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "" });

  // To keep function fast: only attempt a handful
  const unique = Array.from(new Set(candidates)).slice(0, 5);

  for (const u of unique) {
    checked.push(u);
    try {
      const res = await fetchWithTimeout(u, { timeoutMs: 15000 });
      if (!res.ok) continue;
      const xml = await res.text();
      const parsed = parser.parse(xml);

      // sitemap index
      if (parsed?.sitemapindex?.sitemap) {
        const list = Array.isArray(parsed.sitemapindex.sitemap) ? parsed.sitemapindex.sitemap : [parsed.sitemapindex.sitemap];
        const locs = list.map((x: any) => x.loc).filter(Boolean).slice(0, 5);
        // Fetch first few child sitemaps to estimate URL count
        let count = 0;
        const sampleUrls: string[] = [];
        for (const loc of locs) {
          try {
            const r2 = await fetchWithTimeout(String(loc), { timeoutMs: 15000 });
            if (!r2.ok) continue;
            const xml2 = await r2.text();
            const p2 = parser.parse(xml2);
            if (p2?.urlset?.url) {
              const urls = Array.isArray(p2.urlset.url) ? p2.urlset.url : [p2.urlset.url];
              count += urls.length;
              for (const item of urls.slice(0, 3)) {
                if (item?.loc) sampleUrls.push(String(item.loc));
              }
            }
          } catch {
            // ignore
          }
        }
        return { found: true, checkedUrls: checked, isIndex: true, urlCount: count, sampleUrls: sampleUrls.slice(0, 10) };
      }

      // urlset sitemap
      if (parsed?.urlset?.url) {
        const urls = Array.isArray(parsed.urlset.url) ? parsed.urlset.url : [parsed.urlset.url];
        const sampleUrls = urls.slice(0, 10).map((x: any) => String(x.loc)).filter(Boolean);
        return { found: true, checkedUrls: checked, isIndex: false, urlCount: urls.length, sampleUrls };
      }

      return { found: true, checkedUrls: checked, error: "XML найден, но формат не распознан (не sitemapindex/urlset)" };
    } catch (e: any) {
      // try next candidate
      continue;
    }
  }

  return { found: false, checkedUrls: checked };
}

function isProbablyHtml(contentType: string | null) {
  if (!contentType) return false;
  return contentType.includes("text/html") || contentType.includes("application/xhtml+xml");
}

function extractStructuredTypes($: cheerio.CheerioAPI): string[] {
  const out = new Set<string>();
  $("script[type='application/ld+json']").each((_i, el) => {
    const txt = $(el).text();
    if (!txt?.trim()) return;
    try {
      const json = JSON.parse(txt);
      const collect = (obj: any) => {
        if (!obj) return;
        if (Array.isArray(obj)) return obj.forEach(collect);
        if (typeof obj !== "object") return;
        const t = obj["@type"];
        if (typeof t === "string") out.add(t);
        if (Array.isArray(t)) t.forEach((x) => typeof x === "string" && out.add(x));
        if (obj["@graph"]) collect(obj["@graph"]);
      };
      collect(json);
    } catch {
      // ignore invalid JSON-LD
    }
  });
  return Array.from(out);
}

function extractInternalLinks($: cheerio.CheerioAPI, pageUrl: string, baseOrigin: string): string[] {
  const links: string[] = [];
  $("a[href]").each((_i, el) => {
    const href = String($(el).attr("href") || "").trim();
    if (!href) return;
    if (href.startsWith("mailto:") || href.startsWith("tel:") || href.startsWith("javascript:")) return;
    try {
      const u = new URL(href, pageUrl);
      u.hash = "";
      if (!["http:", "https:"].includes(u.protocol)) return;
      if (u.origin !== baseOrigin) return;
      links.push(u.toString());
    } catch {
      // ignore
    }
  });
  return links;
}

async function crawlSite(startUrl: URL, maxPages: number) {
  const baseOrigin = startUrl.origin;
  const visited = new Set<string>();
  const queue: string[] = [stripFragment(startUrl).toString()];
  const pages: PageResult[] = [];
  const discoveredLinks = new Set<string>();

  while (queue.length && pages.length < maxPages) {
    const next = queue.shift()!;
    if (visited.has(next)) continue;
    visited.add(next);

    const t0 = Date.now();
    let res: Response;
    try {
      res = await fetchWithTimeout(next, { timeoutMs: 20000, headers: { accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8" } });
    } catch {
      pages.push({ url: next, status: 0 });
      continue;
    }
    const t1 = Date.now();
    const contentType = res.headers.get("content-type") || undefined;

    const page: PageResult = {
      url: next,
      finalUrl: res.url && res.url !== next ? res.url : undefined,
      status: res.status,
      contentType,
      responseTimeMs: t1 - t0,
    };

    if (res.ok && isProbablyHtml(contentType || null)) {
      const html = await res.text();
      page.htmlBytes = Buffer.byteLength(html, "utf8");
      const $ = cheerio.load(html);

      const title = $("title").first().text().trim();
      if (title) {
        page.title = title;
        page.titleLength = title.length;
      }

      const desc = $("meta[name='description']").attr("content")?.trim();
      if (desc) {
        page.metaDescription = desc;
        page.metaDescriptionLength = desc.length;
      }

      page.h1Count = $("h1").length;

      page.canonical = $("link[rel='canonical']").attr("href")?.trim() ?? null;
      page.robotsMeta = $("meta[name='robots']").attr("content")?.trim() ?? null;
      page.viewport = $("meta[name='viewport']").attr("content")?.trim() ?? null;
      page.lang = $("html").attr("lang")?.trim() ?? null;
      page.structuredDataTypes = extractStructuredTypes($);

      const links = extractInternalLinks($, res.url || next, baseOrigin);
      for (const l of links) {
        discoveredLinks.add(l);
        if (!visited.has(l) && queue.length + pages.length < maxPages * 6) {
          // keep queue bounded
          queue.push(l);
        }
      }
    }

    pages.push(page);
  }

  return { pages, discoveredLinks: Array.from(discoveredLinks), visited: Array.from(visited) };
}

async function checkLinksSample(urls: string[], maxToCheck: number) {
  const sample = urls.slice(0, maxToCheck);
  const broken: { url: string; status: number }[] = [];

  for (const u of sample) {
    try {
      // HEAD first (fast), fall back to GET
      let res = await fetchWithTimeout(u, { method: "HEAD", timeoutMs: 12000 });
      if (res.status === 405 || res.status === 501) {
        res = await fetchWithTimeout(u, { method: "GET", timeoutMs: 12000, headers: { range: "bytes=0-0" } });
      }
      if (res.status >= 400) broken.push({ url: u, status: res.status });
    } catch {
      broken.push({ url: u, status: 0 });
    }
  }
  return broken;
}

function addIssue(issues: Issue[], issue: Issue) {
  // De-dup by id; keep first
  if (issues.some((x) => x.id === issue.id)) return;
  issues.push(issue);
}

function computeScores(issues: Issue[]) {
  const base = { indexability: 100, onpage: 100, technical: 100 };
  const weight: Record<Severity, number> = { high: 10, medium: 5, low: 2 };

  for (const it of issues) {
    base[it.category] -= weight[it.severity];
  }

  return {
    indexability: clamp(base.indexability, 0, 100),
    onpage: clamp(base.onpage, 0, 100),
    technical: clamp(base.technical, 0, 100),
  };
}

function buildIssues(params: {
  baseUrl: URL;
  robots: RobotsInfo;
  sitemap: SitemapInfo;
  pages: PageResult[];
  brokenLinks: { url: string; status: number }[];
}): Issue[] {
  const { baseUrl, robots, sitemap, pages, brokenLinks } = params;
  const issues: Issue[] = [];

  // Technical / availability
  const home = pages[0];
  if (!home || home.status === 0) {
    addIssue(issues, {
      id: "home_unreachable",
      title: "Главная страница недоступна для проверки",
      severity: "high",
      category: "technical",
      description: "Не удалось получить корректный ответ от сайта по указанному URL (таймаут/сетевая ошибка).",
      recommendation: "Проверьте доступность сайта из интернета, DNS, SSL и настройки WAF/Firewall.",
      evidence: [{ url: baseUrl.toString(), detail: "Нет ответа или ошибка подключения" }],
    });
    return issues;
  }

  if (home.status >= 400) {
    addIssue(issues, {
      id: "home_http_error",
      title: "Главная страница возвращает ошибку HTTP",
      severity: "high",
      category: "technical",
      description: `Главная страница возвращает код ${home.status}. Это блокирует индексацию и ухудшает ранжирование.`,
      recommendation: "Исправьте серверную ошибку/маршрутизацию. Главная должна отдавать 200 OK.",
      evidence: [{ url: home.url, detail: `HTTP ${home.status}` }],
    });
  }

  if (baseUrl.protocol !== "https:") {
    addIssue(issues, {
      id: "no_https",
      title: "Сайт не использует HTTPS по умолчанию",
      severity: "high",
      category: "technical",
      description: "HTTPS — базовый фактор доверия и безопасности; многие браузеры помечают HTTP как небезопасный.",
      recommendation: "Настройте HTTPS и 301‑редирект со всех HTTP‑версий на HTTPS.",
      evidence: [{ url: baseUrl.toString(), detail: "Протокол HTTP" }],
    });
  }

  // Robots
  if (!robots.ok) {
    addIssue(issues, {
      id: "robots_missing",
      title: "robots.txt не найден или недоступен",
      severity: "medium",
      category: "indexability",
      description: "robots.txt помогает управлять индексацией и указывать sitemap.",
      recommendation: "Добавьте /robots.txt и укажите в нем директиву Sitemap (и при необходимости правила для роботов).",
      evidence: [{ url: new URL("/robots.txt", baseUrl.origin).toString(), detail: "Файл недоступен" }],
    });
  } else {
    if (robots.disallowAll) {
      addIssue(issues, {
        id: "robots_disallow_all",
        title: "robots.txt закрывает сайт от индексации (Disallow: /)",
        severity: "high",
        category: "indexability",
        description: "Правило Disallow: / для User-agent: * блокирует обход и индексацию всех страниц.",
        recommendation: "Снимите запрет (или настройте исключения), оставив закрытыми только технические разделы (admin, корзина, фильтры и т.п.).",
        evidence: [{ url: new URL("/robots.txt", baseUrl.origin).toString(), detail: "Обнаружено Disallow: / для *" }],
      });
    }
    if (!robots.hasSitemapDirective && !sitemap.found) {
      addIssue(issues, {
        id: "no_sitemap_directive",
        title: "В robots.txt нет ссылки на sitemap и sitemap.xml не найден",
        severity: "medium",
        category: "indexability",
        description: "Sitemap ускоряет обнаружение страниц поисковыми системами и помогает корректно вести индексацию.",
        recommendation: "Сгенерируйте sitemap.xml (или индекс) и добавьте строку `Sitemap: https://site.tld/sitemap.xml` в robots.txt.",
        evidence: [{ url: new URL("/robots.txt", baseUrl.origin).toString(), detail: "Sitemap директива отсутствует" }],
      });
    }
    if (robots.hostDirectives.length) {
      addIssue(issues, {
        id: "robots_host",
        title: "В robots.txt найдено Host — проверьте актуальность (Яндекс)",
        severity: "low",
        category: "indexability",
        description: "Директива Host используется Яндексом и должна соответствовать основной версии сайта (www/без www).",
        recommendation: "Убедитесь, что Host соответствует каноничному домену и не конфликтует с редиректами.",
        evidence: robots.hostDirectives.slice(0, 3).map((h) => ({ url: new URL("/robots.txt", baseUrl.origin).toString(), detail: `Host: ${h}` })),
      });
    }
  }

  // Sitemap
  if (!sitemap.found) {
    addIssue(issues, {
      id: "sitemap_missing",
      title: "Sitemap не обнаружен",
      severity: "medium",
      category: "indexability",
      description: "Без sitemap поисковикам сложнее быстро и полно обнаруживать страницы.",
      recommendation: "Добавьте sitemap.xml (или sitemap_index.xml) и укажите ссылку в robots.txt.",
      evidence: sitemap.checkedUrls.slice(0, 3).map((u) => ({ url: u, detail: "Не найдено" })),
    });
  } else if (sitemap.error) {
    addIssue(issues, {
      id: "sitemap_parse_error",
      title: "Sitemap найден, но есть проблемы с форматом/парсингом",
      severity: "medium",
      category: "indexability",
      description: sitemap.error,
      recommendation: "Проверьте валидность XML и соответствие стандарту sitemap (urlset/sitemapindex).",
      evidence: sitemap.checkedUrls.slice(0, 2).map((u) => ({ url: u, detail: "Проверьте формат" })),
    });
  }

  // On-page checks across pages
  const missingTitle = pages.filter((p) => p.status === 200 && isProbablyHtml(p.contentType ?? null) && !p.title);
  if (missingTitle.length) {
    addIssue(issues, {
      id: "missing_title",
      title: "На части страниц отсутствует тег <title>",
      severity: "high",
      category: "onpage",
      description: "Title — один из ключевых факторов релевантности и кликабельности сниппета.",
      recommendation: "Сформируйте уникальные Title под интент запросов: 35–60 символов, ключ в начале, без переспама.",
      evidence: missingTitle.slice(0, 6).map((p) => ({ url: p.url, detail: "Title отсутствует" })),
    });
  }

  const missingDesc = pages.filter((p) => p.status === 200 && isProbablyHtml(p.contentType ?? null) && !p.metaDescription);
  if (missingDesc.length) {
    addIssue(issues, {
      id: "missing_description",
      title: "На части страниц отсутствует meta description",
      severity: "medium",
      category: "onpage",
      description: "Description влияет на качество сниппета и CTR (косвенно — на поведенческие факторы).",
      recommendation: "Добавьте Description 120–160 символов: выгода/УТП + ключ, без дублей.",
      evidence: missingDesc.slice(0, 6).map((p) => ({ url: p.url, detail: "Description отсутствует" })),
    });
  }

  const noH1 = pages.filter((p) => p.status === 200 && isProbablyHtml(p.contentType ?? null) && (p.h1Count ?? 0) === 0);
  if (noH1.length) {
    addIssue(issues, {
      id: "missing_h1",
      title: "На части страниц отсутствует H1",
      severity: "medium",
      category: "onpage",
      description: "H1 помогает поисковикам понимать главный заголовок/тему страницы.",
      recommendation: "Добавьте один H1 на страницу, синхронизируйте с интентом и семантикой.",
      evidence: noH1.slice(0, 6).map((p) => ({ url: p.url, detail: "H1 отсутствует" })),
    });
  }

  const multiH1 = pages.filter((p) => (p.h1Count ?? 0) > 1);
  if (multiH1.length) {
    addIssue(issues, {
      id: "multiple_h1",
      title: "На части страниц несколько H1",
      severity: "low",
      category: "onpage",
      description: "Несколько H1 могут размывать основную тему страницы (зависит от шаблона).",
      recommendation: "Оставьте один H1, остальные заголовки переведите в H2/H3.",
      evidence: multiH1.slice(0, 6).map((p) => ({ url: p.url, detail: `H1: ${p.h1Count}` })),
    });
  }

  const noCanonical = pages.filter((p) => p.status === 200 && isProbablyHtml(p.contentType ?? null) && !p.canonical);
  if (noCanonical.length) {
    addIssue(issues, {
      id: "missing_canonical",
      title: "На части страниц отсутствует canonical",
      severity: "medium",
      category: "technical",
      description: "Canonical помогает бороться с дублями (параметры, сортировки, пагинация) и консолидировать вес.",
      recommendation: "Добавьте canonical на все индексируемые страницы и проверьте корректность каноничных URL.",
      evidence: noCanonical.slice(0, 6).map((p) => ({ url: p.url, detail: "canonical отсутствует" })),
    });
  }

  const noViewport = pages.filter((p) => p.status === 200 && isProbablyHtml(p.contentType ?? null) && !p.viewport);
  if (noViewport.length) {
    addIssue(issues, {
      id: "missing_viewport",
      title: "На части страниц отсутствует meta viewport",
      severity: "high",
      category: "technical",
      description: "Без viewport страница может быть не адаптивной на мобильных устройствах.",
      recommendation: "Добавьте `<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">` в шаблон.",
      evidence: noViewport.slice(0, 6).map((p) => ({ url: p.url, detail: "viewport отсутствует" })),
    });
  }

  // noindex detection
  const noindexPages = pages.filter((p) => {
    const r = (p.robotsMeta || "").toLowerCase();
    return r.includes("noindex") || r.includes("none");
  });
  if (noindexPages.length) {
    addIssue(issues, {
      id: "meta_noindex",
      title: "На части страниц установлен noindex",
      severity: "high",
      category: "indexability",
      description: "noindex запрещает индексацию страницы. Это нормально для тех.страниц, но критично для посадочных.",
      recommendation: "Проверьте, какие страницы закрыты noindex, и снимите запрет с коммерчески важных посадочных.",
      evidence: noindexPages.slice(0, 6).map((p) => ({ url: p.url, detail: `robots: ${p.robotsMeta}` })),
    });
  }

  // lang
  const noLang = pages.filter((p) => p.status === 200 && isProbablyHtml(p.contentType ?? null) && !p.lang);
  if (noLang.length) {
    addIssue(issues, {
      id: "missing_lang",
      title: "Не указан язык документа (атрибут lang)",
      severity: "low",
      category: "technical",
      description: "lang помогает поисковикам и браузерам корректно интерпретировать язык страницы.",
      recommendation: "Добавьте lang на тег <html> (например, lang=\"ru\").",
      evidence: noLang.slice(0, 6).map((p) => ({ url: p.url, detail: "lang отсутствует" })),
    });
  }

  // duplicates
  const titleMap = new Map<string, string[]>();
  const descMap = new Map<string, string[]>();
  for (const p of pages) {
    if (p.status !== 200 || !isProbablyHtml(p.contentType ?? null)) continue;
    if (p.title) {
      const key = p.title.trim().toLowerCase();
      titleMap.set(key, [...(titleMap.get(key) || []), p.url]);
    }
    if (p.metaDescription) {
      const key = p.metaDescription.trim().toLowerCase();
      descMap.set(key, [...(descMap.get(key) || []), p.url]);
    }
  }

  const dupTitles = Array.from(titleMap.entries()).filter(([, urls]) => urls.length >= 2);
  if (dupTitles.length) {
    addIssue(issues, {
      id: "duplicate_titles",
      title: "Найдены дубли Title",
      severity: "medium",
      category: "onpage",
      description: "Дубли Title снижают релевантность и усложняют выбор релевантной страницы в выдаче.",
      recommendation: "Сделайте Title уникальными: учитывайте тип страницы (категория/карточка/статья) и семантику.",
      evidence: dupTitles.slice(0, 3).flatMap(([, urls]) => urls.slice(0, 4).map((u) => ({ url: u, detail: "Дублирующийся Title" }))),
    });
  }

  const dupDescs = Array.from(descMap.entries()).filter(([, urls]) => urls.length >= 2);
  if (dupDescs.length) {
    addIssue(issues, {
      id: "duplicate_descriptions",
      title: "Найдены дубли meta description",
      severity: "low",
      category: "onpage",
      description: "Дубли description ухудшают уникальность сниппетов и снижают CTR.",
      recommendation: "Сделайте description уникальными, добавьте выгоды/УТП и уточнения под страницу.",
      evidence: dupDescs.slice(0, 3).flatMap(([, urls]) => urls.slice(0, 4).map((u) => ({ url: u, detail: "Дублирующийся Description" }))),
    });
  }

  // structured data
  const noJsonLd = pages.filter((p) => p.status === 200 && isProbablyHtml(p.contentType ?? null) && !(p.structuredDataTypes?.length));
  if (noJsonLd.length) {
    addIssue(issues, {
      id: "no_structured_data",
      title: "Структурированные данные (JSON‑LD) не обнаружены на части страниц",
      severity: "low",
      category: "onpage",
      description: "Schema.org может улучшать представление в выдаче (rich snippets) и повышать CTR.",
      recommendation: "Добавьте JSON‑LD (Organization, BreadcrumbList, Product/Offer, Article — по типам страниц).",
      evidence: noJsonLd.slice(0, 4).map((p) => ({ url: p.url, detail: "JSON‑LD не найден" })),
    });
  }

  // broken links
  if (brokenLinks.length) {
    addIssue(issues, {
      id: "broken_links",
      title: "Есть битые внутренние ссылки (выборочная проверка)",
      severity: brokenLinks.length >= 10 ? "high" : "medium",
      category: "technical",
      description: "Битые ссылки ухудшают обход сайта роботами и пользовательский опыт.",
      recommendation: "Исправьте URL в шаблонах/контенте, настройте 301 для устаревших страниц или удалите ссылки.",
      evidence: brokenLinks.slice(0, 8).map((b) => ({ url: b.url, detail: b.status ? `HTTP ${b.status}` : "Сетевая ошибка/таймаут" })),
    });
  }

  return issues;
}

export default async (req: Request, _context: Context) => {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return new Response("Bad Request: expected JSON", { status: 400 });
  }

  const inputUrl = String(body?.url || "");
  const maxPages = clamp(Number(body?.maxPages || 20), 1, 100);
  const maxLinksToCheck = clamp(Number(body?.maxLinksToCheck || 80), 0, 300);

  let baseUrl: URL;
  try {
    baseUrl = normalizeInputUrl(inputUrl);
  } catch (e: any) {
    return new Response(`Bad Request: ${e?.message || "invalid url"}`, { status: 400 });
  }

  try {
    await assertSafeHostname(baseUrl.hostname);
  } catch (e: any) {
    return new Response(`Blocked URL: ${e?.message || "unsafe hostname"}`, { status: 400 });
  }

  // Crawl + checks
  const robots = await getRobots(baseUrl);
  const sitemap = await detectSitemap(baseUrl, robots);

  const crawl = await crawlSite(baseUrl, maxPages);

  // Link checks (sample only)
  const internalLinks = crawl.discoveredLinks.filter((u) => u.startsWith(baseUrl.origin));
  const brokenLinks = await checkLinksSample(internalLinks, maxLinksToCheck);

  const issues = buildIssues({ baseUrl, robots, sitemap, pages: crawl.pages, brokenLinks });
  const scores = computeScores(issues);

  const payload: AuditResponse = {
    summary: {
      baseUrl: baseUrl.origin,
      scannedAt: new Date().toISOString(),
      scannedPages: crawl.pages.length,
      limits: { maxPages, maxLinksToCheck },
      scores,
    },
    robots,
    sitemap,
    pages: crawl.pages,
    issues,
  };

  return Response.json(payload);
};

export const config: Config = {
  path: "/api/audit",
};
