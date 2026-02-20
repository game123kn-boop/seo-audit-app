const $ = (sel) => document.querySelector(sel);

const statusEl = $("#status");
const resultsEl = $("#results");
const scoresEl = $("#scores");
const issuesEl = $("#issues");
const pagesTbody = $("#pagesTable tbody");
const reportTitleEl = $("#reportTitle");
const reportMetaEl = $("#reportMeta");

let lastAudit = null;

function setStatus(msg){
  statusEl.textContent = msg || "";
}

function escapeHtml(s){
  return String(s ?? "").replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
}

function fmtDate(iso){
  try{
    const d = new Date(iso);
    return d.toLocaleString();
  }catch{ return iso; }
}

function scoreBadge(value){
  if (value >= 85) return "OK";
  if (value >= 70) return "Нужно улучшить";
  return "Критично";
}

function renderScores(scores){
  scoresEl.innerHTML = "";
  const items = [
    ["Индексация", scores.indexability],
    ["On‑page", scores.onpage],
    ["Тех. часть", scores.technical],
  ];
  for (const [label, value] of items){
    const div = document.createElement("div");
    div.className = "score";
    div.innerHTML = `
      <div class="label">${escapeHtml(label)}</div>
      <div class="value">${Math.round(value)}</div>
      <div class="badge"><span>Статус:</span> <b>${escapeHtml(scoreBadge(value))}</b></div>
    `;
    scoresEl.appendChild(div);
  }
}

function renderIssues(issues){
  issuesEl.innerHTML = "";
  if (!issues?.length){
    issuesEl.innerHTML = "<div class='muted'>Серьёзных проблем не найдено (или лимит краула слишком мал).</div>";
    return;
  }
  for (const it of issues){
    const div = document.createElement("div");
    div.className = "issue";
    div.innerHTML = `
      <div class="issue-top">
        <div>
          <div class="sev ${escapeHtml(it.severity)}">${escapeHtml(it.severity.toUpperCase())}</div>
          <div style="font-weight:800;margin-top:4px">${escapeHtml(it.title)}</div>
        </div>
        <div class="badge"><span>Категория:</span> <b>${escapeHtml(it.category)}</b></div>
      </div>
      <p>${escapeHtml(it.description)}</p>
      <p><b>Рекомендация:</b> ${escapeHtml(it.recommendation)}</p>
      ${it.evidence?.length ? `<ul>${it.evidence.slice(0,6).map(e => `<li><a href="${escapeHtml(e.url)}" target="_blank" rel="noreferrer">${escapeHtml(e.url)}</a> — ${escapeHtml(e.detail)}</li>`).join("")}</ul>` : ""}
    `;
    issuesEl.appendChild(div);
  }
}

function renderPages(pages){
  pagesTbody.innerHTML = "";
  for (const p of pages){
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td style="min-width:320px"><a href="${escapeHtml(p.url)}" target="_blank" rel="noreferrer">${escapeHtml(p.url)}</a></td>
      <td>${escapeHtml(p.status)}</td>
      <td>${escapeHtml(p.titleLength ?? "")}</td>
      <td>${escapeHtml(p.metaDescriptionLength ?? "")}</td>
      <td>${escapeHtml(p.h1Count ?? "")}</td>
      <td>${p.canonical ? "✓" : ""}</td>
      <td>${p.viewport ? "✓" : ""}</td>
    `;
    pagesTbody.appendChild(tr);
  }
}

function buildHtmlReport(audit){
  const css = `
    body{font-family:Arial,system-ui,sans-serif;margin:0;background:#fff;color:#111}
    header{padding:28px 26px;background:#0b0f14;color:#fff}
    h1{margin:0 0 8px 0}
    main{padding:22px 26px}
    .muted{color:#555}
    .scores{display:flex;gap:10px;flex-wrap:wrap;margin:12px 0 16px}
    .score{border:1px solid #ddd;border-radius:10px;padding:12px;min-width:180px}
    .score .value{font-size:28px;font-weight:800}
    .issue{border:1px solid #eee;border-radius:10px;padding:12px;margin:10px 0}
    .sev{font-weight:800}
    .sev.high{color:#d11a2a}
    .sev.medium{color:#a16207}
    .sev.low{color:#0f766e}
    table{width:100%;border-collapse:collapse}
    th,td{border-bottom:1px solid #eee;padding:8px;text-align:left;vertical-align:top;font-size:13px}
    th{background:#fafafa}
    a{color:#111}
  `;
  const issues = audit.issues ?? [];
  const pages = audit.pages ?? [];
  const s = audit.summary?.scores ?? {indexability:0,onpage:0,technical:0};
  const esc = escapeHtml;

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>SEO‑Отчет — ${esc(audit.summary?.baseUrl ?? "")}</title><style>${css}</style></head><body>
  <header>
    <h1>SEO‑отчет</h1>
    <div class="muted">${esc(audit.summary?.baseUrl ?? "")} • ${esc(fmtDate(audit.summary?.scannedAt ?? ""))} • Страниц: ${esc(audit.summary?.scannedPages ?? "")}</div>
  </header>
  <main>
    <h2>Сводка</h2>
    <div class="scores">
      <div class="score"><div class="muted">Индексация</div><div class="value">${Math.round(s.indexability)}</div></div>
      <div class="score"><div class="muted">On‑page</div><div class="value">${Math.round(s.onpage)}</div></div>
      <div class="score"><div class="muted">Тех. часть</div><div class="value">${Math.round(s.technical)}</div></div>
    </div>

    <h2>Проблемы</h2>
    ${issues.length ? issues.map(it => `
      <div class="issue">
        <div class="sev ${esc(it.severity)}">${esc(it.severity.toUpperCase())}</div>
        <div style="font-weight:800;margin:4px 0 6px">${esc(it.title)}</div>
        <div class="muted">${esc(it.description)}</div>
        <div style="margin-top:8px"><b>Рекомендация:</b> ${esc(it.recommendation)}</div>
        ${it.evidence?.length ? `<ul>${it.evidence.slice(0,8).map(e => `<li><a href="${esc(e.url)}">${esc(e.url)}</a> — ${esc(e.detail)}</li>`).join("")}</ul>` : ""}
      </div>`).join("") : "<div class='muted'>Проблем не найдено (или лимит краула слишком мал).</div>"
    }

    <h2>Страницы</h2>
    <table>
      <thead><tr>
        <th>URL</th><th>Код</th><th>Title</th><th>Description</th><th>H1</th><th>Canonical</th><th>Viewport</th>
      </tr></thead>
      <tbody>
        ${pages.map(p => `
          <tr>
            <td><a href="${esc(p.url)}">${esc(p.url)}</a></td>
            <td>${esc(p.status)}</td>
            <td>${esc(p.titleLength ?? "")}</td>
            <td>${esc(p.metaDescriptionLength ?? "")}</td>
            <td>${esc(p.h1Count ?? "")}</td>
            <td>${p.canonical ? "✓" : ""}</td>
            <td>${p.viewport ? "✓" : ""}</td>
          </tr>`).join("")}
      </tbody>
    </table>
  </main>
  </body></html>`;
}

function downloadFile(filename, content, mime){
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function runAudit(){
  const url = $("#url").value.trim();
  const maxPages = Number($("#maxPages").value || 20);
  const maxLinks = Number($("#maxLinks").value || 80);

  if (!url){
    setStatus("Введите URL сайта.");
    return;
  }

  setStatus("Запускаю аудит…");
  resultsEl.classList.add("hidden");
  lastAudit = null;

  try{
    const res = await fetch("/api/audit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url, maxPages, maxLinksToCheck: maxLinks })
    });

    if (!res.ok){
      const text = await res.text();
      throw new Error(`${res.status}: ${text}`);
    }

    const data = await res.json();
    lastAudit = data;

    reportTitleEl.textContent = "Отчет: " + (data.summary?.baseUrl ?? "");
    reportMetaEl.textContent = `Сканировано: ${data.summary?.scannedPages} • ${fmtDate(data.summary?.scannedAt)} • Лимиты: pages=${data.summary?.limits?.maxPages}, links=${data.summary?.limits?.maxLinksToCheck}`;

    renderScores(data.summary?.scores);
    renderIssues(data.issues);
    renderPages(data.pages);

    resultsEl.classList.remove("hidden");
    setStatus("Готово ✅");
  }catch(err){
    console.error(err);
    setStatus("Ошибка: " + (err?.message ?? String(err)));
  }
}

$("#run").addEventListener("click", runAudit);

$("#demo").addEventListener("click", () => {
  $("#url").value = "https://example.com";
  setStatus("Подставлен пример: https://example.com");
});

$("#downloadHtml").addEventListener("click", () => {
  if (!lastAudit) return setStatus("Сначала запустите аудит.");
  const html = buildHtmlReport(lastAudit);
  const safe = (lastAudit.summary?.baseUrl ?? "report").replace(/https?:\/\//, "").replace(/[^a-z0-9.-]+/gi, "_").slice(0,60);
  downloadFile(`seo_report_${safe}.html`, html, "text/html;charset=utf-8");
});

$("#downloadPdf").addEventListener("click", async () => {
  if (!lastAudit) return setStatus("Сначала запустите аудит.");
  setStatus("Генерирую PDF…");

  try{
    const res = await fetch("/api/report-pdf", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ audit: lastAudit })
    });
    if (!res.ok){
      const text = await res.text();
      throw new Error(`${res.status}: ${text}`);
    }
    const blob = await res.blob();
    const safe = (lastAudit.summary?.baseUrl ?? "report").replace(/https?:\/\//, "").replace(/[^a-z0-9.-]+/gi, "_").slice(0,60);
    downloadFile(`seo_report_${safe}.pdf`, await blob.arrayBuffer(), "application/pdf");
    setStatus("PDF готов ✅");
  }catch(err){
    console.error(err);
    setStatus("Ошибка PDF: " + (err?.message ?? String(err)));
  }
});
