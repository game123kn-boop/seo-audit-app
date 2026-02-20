import type { Context, Config } from "@netlify/functions";
import PDFDocument from "pdfkit";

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
  status: number;
  titleLength?: number;
  metaDescriptionLength?: number;
  h1Count?: number;
  canonical?: string | null;
  viewport?: string | null;
};

type AuditResponse = {
  summary: {
    baseUrl: string;
    scannedAt: string;
    scannedPages: number;
    limits: { maxPages: number; maxLinksToCheck: number };
    scores: { indexability: number; onpage: number; technical: number };
  };
  pages: PageResult[];
  issues: Issue[];
  robots?: any;
  sitemap?: any;
};

function sevLabel(sev: Severity) {
  if (sev === "high") return "HIGH";
  if (sev === "medium") return "MEDIUM";
  return "LOW";
}

function catLabel(cat: Category) {
  if (cat === "indexability") return "Indexability";
  if (cat === "onpage") return "On‑page";
  return "Technical";
}

async function pdfToBuffer(build: (doc: PDFKit.PDFDocument) => void): Promise<Buffer> {
  const doc = new PDFDocument({ size: "A4", margin: 50 });
  const chunks: Buffer[] = [];
  doc.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  build(doc);
  doc.end();
  return done;
}

function safeText(s: any) {
  return String(s ?? "").replace(/\s+/g, " ").trim();
}

function drawHeader(doc: PDFKit.PDFDocument, title: string, subtitle: string) {
  doc.fontSize(22).font("Helvetica-Bold").text(title, { align: "left" });
  doc.moveDown(0.25);
  doc.fontSize(11).font("Helvetica").fillColor("#444").text(subtitle);
  doc.fillColor("#000");
  doc.moveDown(1);
}

export default async (req: Request, _context: Context) => {
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

  let body: any;
  try {
    body = await req.json();
  } catch {
    return new Response("Bad Request: expected JSON", { status: 400 });
  }

  const audit: AuditResponse | undefined = body?.audit;
  if (!audit?.summary?.baseUrl) return new Response("Bad Request: missing audit payload", { status: 400 });

  const buffer = await pdfToBuffer((doc) => {
    const s = audit.summary;
    drawHeader(
      doc,
      "SEO Audit Report",
      `${safeText(s.baseUrl)} • ${safeText(s.scannedAt)} • Pages: ${safeText(s.scannedPages)}`
    );

    // Scores
    doc.fontSize(14).font("Helvetica-Bold").text("Scores");
    doc.moveDown(0.4);
    doc.fontSize(12).font("Helvetica");
    doc.text(`Indexability: ${Math.round(s.scores.indexability)}`);
    doc.text(`On‑page: ${Math.round(s.scores.onpage)}`);
    doc.text(`Technical: ${Math.round(s.scores.technical)}`);
    doc.moveDown(1);

    // Issues
    doc.fontSize(14).font("Helvetica-Bold").text("Top issues");
    doc.moveDown(0.5);
    doc.fontSize(11).font("Helvetica");

    if (!audit.issues?.length) {
      doc.fillColor("#444").text("No issues detected (or crawl limit is small).");
      doc.fillColor("#000");
    } else {
      const maxIssues = Math.min(18, audit.issues.length);
      for (const it of audit.issues.slice(0, maxIssues)) {
        doc.font("Helvetica-Bold").text(`[${sevLabel(it.severity)}] ${safeText(it.title)} (${catLabel(it.category)})`);
        doc.font("Helvetica").fillColor("#444").text(safeText(it.description), { continued: false });
        doc.fillColor("#000").text(`Recommendation: ${safeText(it.recommendation)}`);
        if (it.evidence?.length) {
          doc.fillColor("#444").text("Examples:");
          doc.fillColor("#000");
          for (const ev of it.evidence.slice(0, 4)) {
            doc.text(`• ${safeText(ev.url)} — ${safeText(ev.detail)}`);
          }
        }
        doc.moveDown(0.7);
        if (doc.y > 740) doc.addPage();
      }
    }

    // Pages table (compact)
    doc.addPage();
    drawHeader(doc, "Pages overview", `${safeText(s.baseUrl)}`);

    doc.fontSize(10).font("Helvetica-Bold");
    doc.text("URL", 50, doc.y, { width: 290 });
    doc.text("Code", 340, doc.y, { width: 50 });
    doc.text("Title", 395, doc.y, { width: 50 });
    doc.text("Desc", 445, doc.y, { width: 50 });
    doc.text("H1", 495, doc.y, { width: 40 });
    doc.moveDown(0.6);
    doc.font("Helvetica");

    const pages = audit.pages || [];
    const maxRows = Math.min(45, pages.length);
    for (const p of pages.slice(0, maxRows)) {
      const y = doc.y;
      doc.fontSize(9).fillColor("#000").text(safeText(p.url), 50, y, { width: 290 });
      doc.text(String(p.status ?? ""), 340, y, { width: 50 });
      doc.text(String(p.titleLength ?? ""), 395, y, { width: 50 });
      doc.text(String(p.metaDescriptionLength ?? ""), 445, y, { width: 50 });
      doc.text(String(p.h1Count ?? ""), 495, y, { width: 40 });
      doc.moveDown(0.8);
      if (doc.y > 770) break;
    }

    doc.moveDown(1);
    doc.fillColor("#444").fontSize(9).text(
      `Limits: pages=${s.limits.maxPages}, links_checked=${s.limits.maxLinksToCheck}. This PDF is a compact export of the web report.`,
      { align: "left" }
    );
    doc.fillColor("#000");
  });

  const filename = `seo_report_${audit.summary.baseUrl.replace(/https?:\/\//, "").replace(/[^a-z0-9.-]+/gi, "_").slice(0, 60)}.pdf`;

  return new Response(buffer, {
    status: 200,
    headers: {
      "content-type": "application/pdf",
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "no-store",
    },
  });
};

export const config: Config = {
  path: "/api/report-pdf",
};
