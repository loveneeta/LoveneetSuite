import ExcelJS from "exceljs";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";

export interface PositionedItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ExtractedPage {
  pageNumber: number;
  width: number;
  height: number;
  text: string;
  lines: Array<{ y: number; text: string; items: PositionedItem[] }>;
}

export interface LocalAiConfig {
  endpointUrl?: string; // Strictly loopback only: http://127.0.0.1:11434 or http://localhost:11434
  model?: string;
}

/**
 * Validates that an optional local AI inference endpoint strictly targets loopback (127.0.0.1 / localhost)
 * so no document bytes can ever leave the machine or be sent to cloud APIs.
 */
function validateLocalLoopbackUrl(rawUrl?: string): URL | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Local AI endpoint URL is invalid.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Local AI endpoint must use http:// or https://.");
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    throw new Error("Security policy: Local AI inference endpoints must point strictly to localhost / 127.0.0.1. External or cloud URLs are blocked.");
  }
  return parsed;
}

/**
 * Optional local-only LLM call (compatible with Ollama /api/generate or OpenAI-compatible local llama.cpp).
 * Never calls any external host; returns null cleanly if not configured or unreachable.
 */
async function tryLocalLlm(prompt: string, config?: LocalAiConfig): Promise<{ text: string; model: string } | null> {
  const url = validateLocalLoopbackUrl(config?.endpointUrl);
  if (!url) return null;
  const model = (config?.model || "llama3.2:3b").trim();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const endpoint = url.pathname && url.pathname !== "/" ? url.toString() : `${url.origin}/api/generate`;
    const isOpenAiCompat = endpoint.includes("/v1/chat/completions");
    const body = isOpenAiCompat
      ? JSON.stringify({ model, messages: [{ role: "user", content: prompt }], temperature: 0.1, stream: false })
      : JSON.stringify({ model, prompt, stream: false, options: { temperature: 0.1 } });

    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const json: any = await res.json();
    const text = isOpenAiCompat ? json?.choices?.[0]?.message?.content : json?.response;
    if (typeof text === "string" && text.trim()) {
      return { text: text.trim(), model };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Extracts structured page text and exact X/Y positioned text runs from any PDF using local pdfjs-dist.
 */
export async function extractPdfPages(pdfBuffer: Buffer, password?: string): Promise<ExtractedPage[]> {
  const data = new Uint8Array(pdfBuffer);
  const loadingTask = pdfjsLib.getDocument({
    data,
    password: password || undefined,
    useSystemFonts: true,
    disableFontFace: true,
    isEvalSupported: false,
  } as any);

  const doc = await loadingTask.promise;
  const pages: ExtractedPage[] = [];

  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const viewport = page.getViewport({ scale: 1.0 });
    const content = await page.getTextContent();

    const items: PositionedItem[] = [];
    for (const rawItem of content.items as any[]) {
      const str = String(rawItem.str || "");
      if (!str.trim()) continue;
      const tx = rawItem.transform || [1, 0, 0, 1, 0, 0];
      items.push({
        str,
        x: Number(tx[4] || 0),
        y: Number(tx[5] || 0),
        width: Number(rawItem.width || str.length * 5),
        height: Math.abs(Number(rawItem.height || tx[3] || 10)),
      });
    }

    // Group items into visual lines by Y coordinate (tolerance 4pt)
    const sorted = [...items].sort((a, b) => (Math.abs(b.y - a.y) > 4 ? b.y - a.y : a.x - b.x));
    const lines: ExtractedPage["lines"] = [];
    for (const item of sorted) {
      const last = lines[lines.length - 1];
      if (last && Math.abs(last.y - item.y) <= 4) {
        last.items.push(item);
      } else {
        lines.push({ y: item.y, text: "", items: [item] });
      }
    }
    for (const line of lines) {
      line.items.sort((a, b) => a.x - b.x);
      let joined = "";
      for (let i = 0; i < line.items.length; i++) {
        const cur = line.items[i];
        if (i > 0) {
          const prev = line.items[i - 1];
          const gap = cur.x - (prev.x + prev.width);
          joined += gap > 14 ? "   " : gap > 2 ? " " : "";
        }
        joined += cur.str;
      }
      line.text = joined.trim();
    }

    pages.push({
      pageNumber: p,
      width: viewport.width,
      height: viewport.height,
      text: lines.map((l) => l.text).join("\n"),
      lines,
    });
  }

  await doc.destroy();
  return pages;
}

// ---------------------------------------------------------------------------
// 1. Offline Table Extraction (Coordinate Clustering -> JSON + XLSX)
// ---------------------------------------------------------------------------
export interface DetectedTable {
  pageNumber: number;
  tableIndex: number;
  headers: string[];
  rows: string[][];
}

export function extractTablesFromPages(pages: ExtractedPage[]): DetectedTable[] {
  const tables: DetectedTable[] = [];

  for (const page of pages) {
    // Identify multi-column lines (lines with >=2 horizontally separated clusters)
    const candidateLines = page.lines.map((line) => {
      const cells: Array<{ x: number; text: string }> = [];
      for (const item of line.items) {
        const prev = cells[cells.length - 1];
        if (prev && item.x - prev.x < 48 && cells.length > 0) {
          // Check pixel gap from previous item
          prev.text = `${prev.text} ${item.str}`.trim();
        } else {
          cells.push({ x: item.x, text: item.str.trim() });
        }
      }
      // Better gap-based cell splitting using actual item boundaries
      const gapCells: Array<{ x: number; text: string }> = [];
      for (let i = 0; i < line.items.length; i++) {
        const it = line.items[i];
        if (i === 0) {
          gapCells.push({ x: it.x, text: it.str.trim() });
        } else {
          const prevIt = line.items[i - 1];
          const gap = it.x - (prevIt.x + prevIt.width);
          if (gap > 14) {
            gapCells.push({ x: it.x, text: it.str.trim() });
          } else {
            gapCells[gapCells.length - 1].text = `${gapCells[gapCells.length - 1].text} ${it.str}`.trim();
          }
        }
      }
      return { y: line.y, cells: gapCells };
    });

    // Group contiguous multi-cell lines (>=2 cells) into table blocks
    let block: Array<{ y: number; cells: Array<{ x: number; text: string }> }> = [];
    let tableIdx = 0;

    const flushBlock = () => {
      if (block.length >= 2) {
        // Cluster X anchors across block rows
        const anchors: number[] = [];
        for (const row of block) {
          for (const cell of row.cells) {
            const near = anchors.find((a) => Math.abs(a - cell.x) <= 28);
            if (near === undefined) anchors.push(cell.x);
          }
        }
        anchors.sort((a, b) => a - b);
        const grid = block.map((row) => {
          const cols = new Array<string>(anchors.length).fill("");
          for (const cell of row.cells) {
            let bestIdx = 0;
            let bestDist = Infinity;
            for (let i = 0; i < anchors.length; i++) {
              const d = Math.abs(anchors[i] - cell.x);
              if (d < bestDist) {
                bestDist = d;
                bestIdx = i;
              }
            }
            cols[bestIdx] = cols[bestIdx] ? `${cols[bestIdx]} ${cell.text}` : cell.text;
          }
          return cols;
        });

        tableIdx += 1;
        tables.push({
          pageNumber: page.pageNumber,
          tableIndex: tableIdx,
          headers: grid[0],
          rows: grid.slice(1),
        });
      }
      block = [];
    };

    for (const line of candidateLines) {
      if (line.cells.length >= 2) {
        block.push(line);
      } else {
        flushBlock();
      }
    }
    flushBlock();
  }

  return tables;
}

export async function tablesToXlsxBuffer(tables: DetectedTable[], pages: ExtractedPage[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Loveneet Suite Offline PDF Studio";

  if (tables.length) {
    tables.forEach((t, idx) => {
      const ws = wb.addWorksheet(`P${t.pageNumber}_Table_${idx + 1}`.slice(0, 31));
      ws.addRow(t.headers);
      ws.getRow(1).font = { bold: true };
      t.rows.forEach((r) => ws.addRow(r));
      ws.columns.forEach((c) => {
        c.width = 22;
      });
    });
  }

  const textWs = wb.addWorksheet("Extracted_Page_Text");
  textWs.addRow(["Page", "Line #", "Extracted Text"]);
  textWs.getRow(1).font = { bold: true };
  for (const p of pages) {
    p.lines.forEach((l, i) => {
      textWs.addRow([p.pageNumber, i + 1, l.text]);
    });
  }
  textWs.getColumn(1).width = 10;
  textWs.getColumn(2).width = 10;
  textWs.getColumn(3).width = 90;

  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ---------------------------------------------------------------------------
// 2. Offline Invoice Extractor (with Source Page Verification)
// ---------------------------------------------------------------------------
export function extractInvoiceData(pages: ExtractedPage[]) {
  const allLines = pages.flatMap((p) => p.lines.map((l) => ({ page: p.pageNumber, text: l.text })));
  const fullText = pages.map((p) => p.text).join("\n");

  const findField = (patterns: RegExp[]) => {
    for (const rx of patterns) {
      for (const line of allLines) {
        const m = line.text.match(rx);
        if (m && m[1]?.trim()) {
          return { value: m[1].trim(), sourcePage: line.page, verificationSnippet: line.text };
        }
      }
    }
    return { value: "", sourcePage: null as number | null, verificationSnippet: "" };
  };

  const invoiceNumber = findField([
    /invoice\s*(?:no\.?|number|#)\s*[:#-]?\s*([A-Z0-9\/_-]{3,40})/i,
    /inv\s*#\s*([A-Z0-9\/_-]{3,40})/i,
    /bill\s*(?:no\.?|number)\s*[:#-]?\s*([A-Z0-9\/_-]{3,40})/i,
  ]);
  const invoiceDate = findField([
    /(?:invoice\s*date|date\s*of\s*issue|dated?)\s*[:#-]?\s*([0-9]{1,4}[\/-][0-9]{1,2}[\/-][0-9]{2,4}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})/i,
  ]);
  const dueDate = findField([
    /due\s*date\s*[:#-]?\s*([0-9]{1,4}[\/-][0-9]{1,2}[\/-][0-9]{2,4}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})/i,
  ]);
  const poNumber = findField([
    /(?:po|purchase\s*order|so|sale\s*order)\s*(?:no\.?|number|#)?\s*[:#-]?\s*([A-Z0-9\/_-]{3,40})/i,
  ]);
  const vendor = findField([
    /(?:vendor|supplier|from|seller)\s*[:#-]\s*(.{2,80})/i,
  ]);
  const customer = findField([
    /(?:bill\s*to|billed\s*to|customer|client|buyer)\s*[:#-]\s*(.{2,80})/i,
  ]);
  const subtotal = findField([
    /sub[\s-]*total\s*[:#-]?\s*([₹$€£]?\s*[0-9,]+\.\d{2})/i,
  ]);
  const tax = findField([
    /(?:total\s*tax|tax|gst|vat|igst|cgst|sgst)\s*(?:\([^)]*\))?\s*[:#-]?\s*([₹$€£]?\s*[0-9,]+\.\d{2})/i,
  ]);
  const grandTotal = findField([
    /\b(?:grand\s*total|total\s*amount\s*due|amount\s*due|net\s*payable|total\s*due|balance\s*due)\s*[:#-]?\s*([₹$€£]?\s*[0-9,]+\.\d{2})/i,
    /(?:^|[^a-z-])total\s*[:#-]?\s*([₹$€£]?\s*[0-9,]+\.\d{2})/i,
  ]);
  const currencyMatch = fullText.match(/\b(USD|INR|EUR|GBP|AED|CAD|AUD)\b|[₹$€£]/);

  // Extract candidate line items (lines containing qty + monetary amount)
  const lineItems: Array<{ page: number; description: string; quantity: string; unitPrice: string; amount: string; rawLine: string }> = [];
  for (const line of allLines) {
    if (/sub[\s-]*total|grand\s*total|total\s*due|tax|gst|vat|balance/i.test(line.text)) continue;
    const amounts = [...line.text.matchAll(/([₹$€£]?\s*\d{1,3}(?:,\d{3})*\.\d{2})/g)].map((m) => m[1].trim());
    if (amounts.length >= 1) {
      const qtyM = line.text.match(/\b(\d+(?:\.\d+)?)\s*(?:pcs|ea|units|hrs|nos|qty)?\b/i);
      const desc = line.text
        .replace(/([₹$€£]?\s*\d{1,3}(?:,\d{3})*\.\d{2})/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (desc.length >= 3) {
        lineItems.push({
          page: line.page,
          description: desc.slice(0, 140),
          quantity: qtyM ? qtyM[1] : "1",
          unitPrice: amounts.length >= 2 ? amounts[amounts.length - 2] : amounts[0],
          amount: amounts[amounts.length - 1],
          rawLine: line.text,
        });
      }
    }
  }

  return {
    extractionType: "invoice",
    sourceMode: "extracted_document_text",
    pageCount: pages.length,
    currency: currencyMatch ? currencyMatch[0] : "",
    fields: {
      invoiceNumber,
      invoiceDate,
      dueDate,
      poNumber,
      vendor: vendor.value ? vendor : { value: allLines[0]?.text?.slice(0, 80) || "", sourcePage: allLines[0]?.page || 1, verificationSnippet: allLines[0]?.text || "" },
      customer,
      subtotal,
      tax,
      grandTotal,
    },
    lineItems,
    detectedTables: extractTablesFromPages(pages),
  };
}

// ---------------------------------------------------------------------------
// 3. Offline Bank Statement Extractor (with Source Page Verification)
// ---------------------------------------------------------------------------
export function extractBankStatementData(pages: ExtractedPage[]) {
  const allLines = pages.flatMap((p) => p.lines.map((l) => ({ page: p.pageNumber, text: l.text })));

  const findMeta = (rx: RegExp) => {
    for (const l of allLines) {
      const m = l.text.match(rx);
      if (m && m[1]) return { value: m[1].trim(), sourcePage: l.page, verificationSnippet: l.text };
    }
    return { value: "", sourcePage: null as number | null, verificationSnippet: "" };
  };

  const accountNumber = findMeta(/account\s*(?:no\.?|number|#)\s*[:#-]?\s*([A-Z0-9X*-]{4,30})/i);
  const accountHolder = findMeta(/account\s*(?:holder|name)\s*[:#-]?\s*(.{2,70})/i);
  const statementPeriod = findMeta(/(?:statement\s*period|period|from)\s*[:#-]?\s*(.{5,60})/i);
  const openingBalance = findMeta(/(?:opening|beginning|previous)\s*balance\s*[:#-]?\s*([₹$€£-]?\s*[0-9,]+\.\d{2})/i);
  const closingBalance = findMeta(/(?:closing|ending|current)\s*balance\s*[:#-]?\s*([₹$€£-]?\s*[0-9,]+\.\d{2})/i);

  const dateStartRx = /^(\d{1,4}[\/-]\d{1,2}[\/-]\d{2,4}|\d{1,2}\s+[A-Za-z]{3}\s+\d{2,4})\s+(.+)/;
  const transactions: Array<{
    page: number;
    date: string;
    description: string;
    debit: string;
    credit: string;
    balance: string;
    verificationSnippet: string;
  }> = [];

  for (const line of allLines) {
    const m = line.text.match(dateStartRx);
    if (!m) continue;
    const date = m[1];
    const rest = m[2];
    const moneyMatches = [...rest.matchAll(/([+-]?\s*[₹$€£]?\s*\d{1,3}(?:,\d{3})*\.\d{2}(?:\s*(?:DR|CR))?)/gi)].map((x) => x[1].trim());
    if (!moneyMatches.length) continue;

    const desc = rest
      .replace(/([+-]?\s*[₹$€£]?\s*\d{1,3}(?:,\d{3})*\.\d{2}(?:\s*(?:DR|CR))?)/gi, "")
      .replace(/\s+/g, " ")
      .trim();

    let debit = "";
    let credit = "";
    let balance = "";
    if (moneyMatches.length >= 3) {
      debit = moneyMatches[0];
      credit = moneyMatches[1];
      balance = moneyMatches[moneyMatches.length - 1];
    } else if (moneyMatches.length === 2) {
      const amt = moneyMatches[0];
      balance = moneyMatches[1];
      if (/\bCR\b|credit|deposit|salary|refund/i.test(rest) || amt.startsWith("+")) {
        credit = amt;
      } else {
        debit = amt;
      }
    } else {
      const amt = moneyMatches[0];
      if (/\bCR\b|credit|deposit/i.test(rest)) credit = amt;
      else debit = amt;
    }

    transactions.push({
      page: line.page,
      date,
      description: desc || "Transaction",
      debit,
      credit,
      balance,
      verificationSnippet: line.text,
    });
  }

  return {
    extractionType: "bank_statement",
    sourceMode: "extracted_document_text",
    pageCount: pages.length,
    metadata: { accountNumber, accountHolder, statementPeriod, openingBalance, closingBalance },
    transactionCount: transactions.length,
    transactions,
  };
}

// ---------------------------------------------------------------------------
// 4. Offline Local Summarization (Extractive CPU NLP + Optional Local LLM)
// ---------------------------------------------------------------------------
const STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "are", "was", "were", "have", "has", "had",
  "not", "but", "you", "your", "all", "can", "will", "shall", "may", "into", "their", "there",
  "about", "which", "when", "where", "what", "who", "how", "more", "than", "other", "such", "been",
]);

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w));
}

export async function summarizePdfOffline(pages: ExtractedPage[], localAi?: LocalAiConfig) {
  const sentences: Array<{ page: number; text: string; tokens: string[]; position: number }> = [];
  const freq = new Map<string, number>();

  for (const p of pages) {
    const rawSents = p.text
      .replace(/\s+/g, " ")
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 25 && s.length <= 450);

    rawSents.forEach((text, idx) => {
      const tokens = tokenize(text);
      tokens.forEach((t) => freq.set(t, (freq.get(t) || 0) + 1));
      sentences.push({ page: p.pageNumber, text, tokens, position: idx });
    });
  }

  const maxFreq = Math.max(1, ...freq.values());
  const scored = sentences.map((s) => {
    const tfScore = s.tokens.reduce((acc, t) => acc + (freq.get(t) || 0) / maxFreq, 0) / Math.max(1, Math.sqrt(s.tokens.length));
    const positionBoost = s.position < 3 ? 0.35 : 0;
    const numberBoost = /\d/.test(s.text) ? 0.15 : 0;
    return { ...s, score: tfScore + positionBoost + numberBoost };
  });

  const topSentences = [...scored]
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .sort((a, b) => (a.page !== b.page ? a.page - b.page : a.position - b.position));

  const topKeywords = [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([word, count]) => ({ word, count }));

  const totalWords = pages.reduce((acc, p) => acc + (p.text.trim() ? p.text.trim().split(/\s+/).length : 0), 0);

  // Optional local-only LLM summary (loopback 127.0.0.1 only)
  let llmSummary: { text: string; model: string } | null = null;
  if (localAi?.endpointUrl) {
    const context = pages.map((p) => `[Page ${p.pageNumber}]\n${p.text}`).join("\n\n").slice(0, 12000);
    llmSummary = await tryLocalLlm(
      `Summarize the following document concisely in bullet points with page citations. Do not invent facts.\n\n${context}`,
      localAi
    );
  }

  return {
    engine: llmSummary ? `Local LLM (${llmSummary.model})` : "Offline CPU Extractive Engine (TF-IDF)",
    aiGeneratedSection: llmSummary
      ? { label: "AI-Generated Summary (Local Model)", text: llmSummary.text }
      : {
          label: "Computed Extractive Summary (Offline CPU)",
          text: topSentences.length
            ? topSentences.map((s) => `[Page ${s.page}] ${s.text}`).join("\n\n")
            : "No selectable text found. If this is a scanned PDF, run OCR first.",
        },
    extractedVerifiableQuotes: topSentences.map((s) => ({
      sourcePage: s.page,
      verbatimText: s.text,
      relevanceScore: Number(s.score.toFixed(2)),
    })),
    documentStats: {
      pageCount: pages.length,
      wordCount: totalWords,
      estimatedReadingMinutes: Math.max(1, Math.ceil(totalWords / 200)),
      topKeywords,
    },
  };
}

// ---------------------------------------------------------------------------
// 5. Offline PDF Question Answering (Local Passage Retrieval + Optional Local LLM)
// ---------------------------------------------------------------------------
export async function answerPdfQuestionOffline(pages: ExtractedPage[], question: string, localAi?: LocalAiConfig) {
  const qTokens = tokenize(question);
  if (!qTokens.length) {
    throw new Error("Enter a clear question about the PDF document.");
  }

  const passages: Array<{ page: number; text: string; score: number }> = [];
  for (const p of pages) {
    const chunks = p.text
      .split(/\n{2,}|(?<=[.!?])\s+(?=[A-Z0-9])/)
      .map((c) => c.replace(/\s+/g, " ").trim())
      .filter((c) => c.length >= 15);

    for (const chunk of chunks) {
      const cTokens = new Set(tokenize(chunk));
      let overlap = 0;
      for (const qt of qTokens) {
        if (cTokens.has(qt)) overlap += 1;
      }
      const exactPhraseBoost = chunk.toLowerCase().includes(question.toLowerCase().trim()) ? 3 : 0;
      const score = overlap / Math.max(1, qTokens.length) + exactPhraseBoost;
      if (score > 0) {
        passages.push({ page: p.pageNumber, text: chunk, score });
      }
    }
  }

  const topMatches = passages.sort((a, b) => b.score - a.score).slice(0, 5);
  let llmAnswer: { text: string; model: string } | null = null;

  if (localAi?.endpointUrl && topMatches.length) {
    const ctx = topMatches.map((m) => `[Page ${m.page}] ${m.text}`).join("\n\n");
    llmAnswer = await tryLocalLlm(
      `Answer the question strictly using the provided document excerpts. Cite page numbers.\n\nExcerpts:\n${ctx}\n\nQuestion: ${question}`,
      localAi
    );
  }

  return {
    question,
    engine: llmAnswer ? `Local LLM (${llmAnswer.model})` : "Offline Local Passage Retrieval",
    aiGeneratedAnswer: llmAnswer
      ? { label: "AI-Generated Answer (Local Model)", text: llmAnswer.text }
      : {
          label: "Matched Document Excerpt (Offline Retrieval)",
          text: topMatches.length
            ? topMatches[0].text
            : "No matching passage was found in the document text. For scanned PDFs, run OCR first.",
        },
    sourceCitations: topMatches.map((m) => ({
      sourcePage: m.page,
      confidence: Math.min(1, Number(m.score.toFixed(2))),
      verbatimExcerpt: m.text,
    })),
  };
}

// ---------------------------------------------------------------------------
// 6. Offline Document Translation (Requires Local Loopback Model Only)
// ---------------------------------------------------------------------------
export async function translatePdfOffline(pages: ExtractedPage[], targetLanguage: string, localAi?: LocalAiConfig) {
  const url = validateLocalLoopbackUrl(localAi?.endpointUrl);
  if (!url) {
    throw new Error(
      "Offline translation requires a local translation or LLM server running on this computer (e.g. Ollama at http://127.0.0.1:11434). Configure the Local AI Endpoint in settings; documents are never sent to external cloud APIs."
    );
  }

  const translatedPages: Array<{ pageNumber: number; originalText: string; translatedText: string }> = [];
  for (const p of pages) {
    if (!p.text.trim()) {
      translatedPages.push({ pageNumber: p.pageNumber, originalText: "", translatedText: "" });
      continue;
    }
    const res = await tryLocalLlm(
      `Translate the following text accurately into ${targetLanguage}. Preserve numbers, codes, and structure.\n\n${p.text.slice(0, 6000)}`,
      localAi
    );
    if (!res) {
      throw new Error(`Could not connect to local model server at ${url.origin}. Ensure your local Ollama/llama.cpp service is running.`);
    }
    translatedPages.push({
      pageNumber: p.pageNumber,
      originalText: p.text,
      translatedText: res.text,
    });
  }

  return {
    targetLanguage,
    engine: `Local Loopback Model (${localAi?.model || "default"})`,
    aiGeneratedNotice: "Translated text was generated by your local offline model. Verify critical terms against original extracted text.",
    pages: translatedPages,
  };
}

// ---------------------------------------------------------------------------
// 7. Offline Contract & Document Comparison
// ---------------------------------------------------------------------------
export function compareContractsOffline(
  pagesA: ExtractedPage[],
  nameA: string,
  pagesB: ExtractedPage[],
  nameB: string
) {
  const linesA = pagesA.flatMap((p) => p.lines.map((l) => ({ page: p.pageNumber, text: l.text.trim() }))).filter((l) => l.text);
  const linesB = pagesB.flatMap((p) => p.lines.map((l) => ({ page: p.pageNumber, text: l.text.trim() }))).filter((l) => l.text);

  const setA = new Set(linesA.map((l) => l.text));
  const setB = new Set(linesB.map((l) => l.text));

  const removed = linesA.filter((l) => !setB.has(l.text));
  const added = linesB.filter((l) => !setA.has(l.text));
  const unchangedCount = linesA.filter((l) => setB.has(l.text)).length;

  const extractAmounts = (lines: Array<{ page: number; text: string }>) =>
    lines.flatMap((l) => [...l.text.matchAll(/[₹$€£]\s*\d{1,3}(?:,\d{3})*(?:\.\d{2})?|\b\d+(?:\.\d+)?%/g)].map((m) => ({ page: l.page, value: m[0], context: l.text })));

  const amountsA = extractAmounts(linesA);
  const amountsB = extractAmounts(linesB);

  const totalUnique = new Set([...setA, ...setB]).size || 1;
  const similarityPercent = Math.round((unchangedCount / totalUnique) * 100);

  return {
    fileA: { name: nameA, pageCount: pagesA.length, lineCount: linesA.length },
    fileB: { name: nameB, pageCount: pagesB.length, lineCount: linesB.length },
    similarityPercent,
    summary: {
      unchangedLines: unchangedCount,
      removedCount: removed.length,
      addedCount: added.length,
      financialTermsFileA: amountsA.length,
      financialTermsFileB: amountsB.length,
    },
    removedClauses: removed.slice(0, 150),
    addedClauses: added.slice(0, 150),
    financialHighlights: {
      fileA: amountsA.slice(0, 50),
      fileB: amountsB.slice(0, 50),
    },
  };
}
