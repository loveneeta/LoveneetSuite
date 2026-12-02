import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { promisify } from "node:util";
import {
  PDFDocument,
  StandardFonts,
  rgb,
  degrees,
  PDFName,
} from "@cantoo/pdf-lib";
import JSZip from "jszip";
import ExcelJS from "exceljs";
import sharp from "sharp";
import mammoth from "mammoth";
import { Document as DocxDocument, Packer, Paragraph, TextRun, HeadingLevel, PageBreak } from "docx";
import { DOMParser } from "@xmldom/xmldom";
import { signPdfCryptographically, verifyPdfSignatures } from "./pdfCrypto";
import {
  extractPdfPages,
  extractTablesFromPages,
  tablesToXlsxBuffer,
  extractInvoiceData,
  extractBankStatementData,
  summarizePdfOffline,
  answerPdfQuestionOffline,
  translatePdfOffline,
  compareContractsOffline,
  LocalAiConfig,
} from "./pdfIntelligence";

const execFileAsync = promisify(execFile);

export const MAX_PDF_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB per file
const GS_TIMEOUT_MS = 90_000;

export interface UploadedDoc {
  originalName: string;
  safeName: string;
  mimeType: string;
  buffer: Buffer;
}

export interface PdfToolResult {
  kind: "binary" | "json";
  buffer?: Buffer;
  json?: any;
  filename: string;
  contentType: string;
  headers?: Record<string, string>;
}

export interface PdfActivityLog {
  id: string;
  tool: string;
  actor: string;
  fileCount: number;
  inputBytes: number;
  outputBytes: number;
  durationMs: number;
  status: "success" | "error";
  errorSummary?: string;
  createdAt: string;
}

const activityLogs: PdfActivityLog[] = [];

export function recordPdfActivity(entry: Omit<PdfActivityLog, "id" | "createdAt">) {
  activityLogs.unshift({
    ...entry,
    id: crypto.randomBytes(8).toString("hex"),
    createdAt: new Date().toISOString(),
  });
  if (activityLogs.length > 200) activityLogs.pop();
}

export function getPdfActivityLogs(): PdfActivityLog[] {
  return activityLogs.slice(0, 100);
}

export function sanitizeFilename(raw: string, fallback = "document"): string {
  const base = path.basename(raw || fallback);
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+|[._]+$/g, "");
  return (cleaned || fallback).slice(0, 140);
}

/**
 * Validates file type using both extension and binary magic bytes.
 */
export function validateUploadedFile(file: UploadedDoc, expectedKind: "pdf" | "image" | "docx" | "xlsx" | "pptx" | "html" | "txt" | "pkcs12" | "any"): void {
  const ext = path.extname(file.safeName).toLowerCase();
  const buf = file.buffer;
  if (!buf || !buf.length) {
    throw new Error(`Uploaded file "${file.safeName}" is empty.`);
  }
  if (buf.length > MAX_PDF_UPLOAD_BYTES) {
    throw new Error(`File "${file.safeName}" exceeds the 100 MB per-file limit.`);
  }

  if (expectedKind === "pdf") {
    const header = buf.subarray(0, 1024).toString("latin1");
    if (ext !== ".pdf" && !header.includes("%PDF-")) {
      throw new Error(`File "${file.safeName}" is not a valid PDF document.`);
    }
    if (!header.includes("%PDF-")) {
      throw new Error(`File "${file.safeName}" does not contain a valid PDF header (%PDF-).`);
    }
  } else if (expectedKind === "image") {
    const allowedImgExts = new Set([".jpg", ".jpeg", ".png", ".tif", ".tiff", ".webp", ".bmp", ".gif"]);
    if (!allowedImgExts.has(ext)) {
      throw new Error(`Unsupported image format "${ext}". Use JPG, PNG, TIFF, WEBP, or BMP.`);
    }
  } else if (expectedKind === "docx" || expectedKind === "xlsx" || expectedKind === "pptx") {
    const expectedExt = `.${expectedKind}`;
    if (ext !== expectedExt) {
      throw new Error(`Expected a ${expectedExt.toUpperCase()} file, received "${file.safeName}".`);
    }
    if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
      throw new Error(`File "${file.safeName}" is not a valid OpenXML (${expectedExt}) archive.`);
    }
  } else if (expectedKind === "html") {
    if (![".html", ".htm", ".xhtml", ".txt"].includes(ext)) {
      throw new Error(`Expected an HTML file (.html or .htm), received "${file.safeName}".`);
    }
  } else if (expectedKind === "txt") {
    if (![".txt", ".md", ".csv", ".log", ".json"].includes(ext)) {
      throw new Error(`Expected a plain text file (.txt, .md, .csv), received "${file.safeName}".`);
    }
  }
}

/**
 * Isolated per-request temporary directory with guaranteed cleanup.
 */
async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "loveneet-pdf-"));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function findExecutable(names: string[]): Promise<string | null> {
  const pathDirs = (process.env.PATH || "").split(path.delimiter);
  for (const name of names) {
    for (const dir of pathDirs) {
      const candidate = path.join(dir, name);
      try {
        await fsp.access(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // continue
      }
    }
  }
  return null;
}

let cachedGsPath: string | null | undefined;
let cachedOfficePath: string | null | undefined;

async function getGhostscriptPath(): Promise<string | null> {
  if (cachedGsPath === undefined) {
    cachedGsPath = await findExecutable(["gs", "gswin64c.exe", "gswin32c.exe"]);
  }
  return cachedGsPath;
}

async function getLibreOfficePath(): Promise<string | null> {
  if (cachedOfficePath === undefined) {
    cachedOfficePath = await findExecutable(["soffice", "libreoffice", "soffice.exe"]);
  }
  return cachedOfficePath;
}

async function runGhostscript(args: string[]): Promise<void> {
  const gs = await getGhostscriptPath();
  if (!gs) {
    throw new Error("Ghostscript is not installed on this local server.");
  }
  await execFileAsync(gs, args, {
    timeout: GS_TIMEOUT_MS,
    maxBuffer: 15 * 1024 * 1024,
    windowsHide: true,
  });
}

export async function getLocalEnginesStatus() {
  const [gsPath, officePath] = await Promise.all([getGhostscriptPath(), getLibreOfficePath()]);
  let gsVersion = "";
  if (gsPath) {
    try {
      const { stdout } = await execFileAsync(gsPath, ["--version"], { timeout: 5000 });
      gsVersion = stdout.trim();
    } catch {
      gsVersion = "installed";
    }
  }

  return {
    offlineGuaranteed: true,
    cloudApisUsed: false,
    engines: [
      { id: "pdf-lib", name: "PDF-Lib (AES-256)", available: true, role: "Organize, Edit, Forms, AES-256 Encryption, Metadata" },
      { id: "ghostscript", name: "Ghostscript", available: Boolean(gsPath), version: gsVersion || "not installed", role: "Compression, Repair, PDF/A-2b, JPG/PNG Rendering, Redaction Flattening" },
      { id: "pdfjs", name: "PDF.js Local Engine", available: true, role: "Multi-page Previews, Coordinate Text & Table Extraction" },
      { id: "tesseract", name: "Tesseract WASM (Offline)", available: true, role: "Browser-local OCR for scanned image PDFs (zero network calls)" },
      { id: "sharp", name: "Sharp Image Engine", available: true, role: "JPG/PNG/TIFF/WEBP Image-to-PDF & Permanent Redaction Masking" },
      { id: "node-forge", name: "Node-Forge PKI", available: true, role: "Cryptographic X.509 / PKCS#7 Digital Signatures & Verification" },
      { id: "office-native", name: "Mammoth / Docx / ExcelJS / JSZip", available: true, role: "Offline Word, Excel, PowerPoint, HTML, Markdown & TXT Conversions" },
      { id: "libreoffice", name: "LibreOffice (Optional)", available: Boolean(officePath), role: "High-fidelity Office layout rendering (falls back to native engine when absent)" },
    ],
  };
}

/**
 * Parse 1-based page range string such as "1,3-5,8" into sorted 0-based page indices.
 */
export function parsePageIndices(spec: string | undefined, totalPages: number): number[] {
  const trimmed = String(spec || "").trim();
  if (!trimmed || trimmed.toLowerCase() === "all") {
    return Array.from({ length: totalPages }, (_, i) => i);
  }
  const set = new Set<number>();
  for (const part of trimmed.split(",")) {
    const p = part.trim();
    if (!p) continue;
    if (p.includes("-")) {
      const [aStr, bStr] = p.split("-", 2);
      const a = Number.parseInt(aStr.trim(), 10);
      const b = Number.parseInt(bStr.trim(), 10);
      if (!Number.isFinite(a) || !Number.isFinite(b) || a < 1 || b < a || b > totalPages) {
        throw new Error(`Invalid page range "${p}" for a ${totalPages}-page document.`);
      }
      for (let i = a - 1; i < b; i++) set.add(i);
    } else {
      const n = Number.parseInt(p, 10);
      if (!Number.isFinite(n) || n < 1 || n > totalPages) {
        throw new Error(`Page ${p} is outside the 1–${totalPages} range.`);
      }
      set.add(n - 1);
    }
  }
  const list = [...set].sort((a, b) => a - b);
  if (!list.length) {
    throw new Error("Specify at least one valid page number.");
  }
  return list;
}

async function loadPdfSafe(buffer: Buffer, password?: string): Promise<PDFDocument> {
  try {
    return await PDFDocument.load(buffer, {
      password: password || undefined,
      ignoreEncryption: false,
      updateMetadata: false,
    });
  } catch (err: any) {
    const msg = String(err?.message || "");
    if (/password|encrypt/i.test(msg)) {
      throw new Error(password ? "Incorrect PDF password." : "This PDF is password-protected. Enter its password first.");
    }
    // Attempt automatic Ghostscript repair on damaged PDFs
    const gs = await getGhostscriptPath();
    if (gs) {
      try {
        const repaired = await withTempDir(async (dir) => {
          const src = path.join(dir, "damaged.pdf");
          const dst = path.join(dir, "repaired.pdf");
          await fsp.writeFile(src, buffer);
          const args = ["-q", "-dNOPAUSE", "-dBATCH", "-sDEVICE=pdfwrite", `-sOutputFile=${dst}`];
          if (password) args.push(`-sPDFPassword=${password}`);
          args.push(src);
          await runGhostscript(args);
          return await fsp.readFile(dst);
        });
        return await PDFDocument.load(repaired, { ignoreEncryption: false, updateMetadata: false });
      } catch {
        // fall through to clean error
      }
    }
    throw new Error(`Unable to read PDF: ${msg || "corrupted or unsupported PDF structure"}`);
  }
}

/**
 * Helper to create a multi-page cleanly wrapped PDF from structured text blocks.
 */
async function renderTextLinesToPdf(
  title: string,
  blocks: Array<{ text: string; heading?: boolean; bold?: boolean }>,
  options?: { fontSize?: number; landscape?: boolean }
): Promise<Buffer> {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(title);
  pdfDoc.setCreator("Loveneet Suite Offline PDF Studio");
  const fontReg = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const pageWidth = options?.landscape ? 842 : 595.28;
  const pageHeight = options?.landscape ? 595.28 : 841.89;
  const margin = 48;
  const maxWidth = pageWidth - margin * 2;
  const baseFontSize = Math.max(8, Math.min(20, Number(options?.fontSize || 10.5)));

  let page = pdfDoc.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;

  const sanitizeWinAnsi = (s: string) =>
    s
      .replace(/\r/g, "")
      .replace(/\t/g, "    ")
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2013\u2014]/g, "-")
      .replace(/\u2022/g, "*")
      .replace(/[^\x20-\x7E\xA0-\xFF\n]/g, "?");

  const drawWrapped = (rawText: string, size: number, isBold: boolean) => {
    const font = isBold ? fontBold : fontReg;
    const lineHeight = size * 1.42;
    const paragraphs = sanitizeWinAnsi(rawText).split("\n");

    for (const para of paragraphs) {
      if (!para.trim()) {
        y -= lineHeight * 0.6;
        if (y < margin + lineHeight) {
          page = pdfDoc.addPage([pageWidth, pageHeight]);
          y = pageHeight - margin;
        }
        continue;
      }
      const words = para.split(/\s+/);
      let current = "";
      for (const word of words) {
        const candidate = current ? `${current} ${word}` : word;
        if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
          current = candidate;
        } else {
          if (current) {
            if (y < margin + lineHeight) {
              page = pdfDoc.addPage([pageWidth, pageHeight]);
              y = pageHeight - margin;
            }
            page.drawText(current, { x: margin, y, size, font, color: rgb(0.1, 0.12, 0.16) });
            y -= lineHeight;
          }
          // Break very long single tokens
          let chunk = word;
          while (font.widthOfTextAtSize(chunk, size) > maxWidth && chunk.length > 1) {
            let cut = chunk.length - 1;
            while (cut > 1 && font.widthOfTextAtSize(chunk.slice(0, cut), size) > maxWidth) {
              cut -= 1;
            }
            if (y < margin + lineHeight) {
              page = pdfDoc.addPage([pageWidth, pageHeight]);
              y = pageHeight - margin;
            }
            page.drawText(chunk.slice(0, cut), { x: margin, y, size, font, color: rgb(0.1, 0.12, 0.16) });
            y -= lineHeight;
            chunk = chunk.slice(cut);
          }
          current = chunk;
        }
      }
      if (current) {
        if (y < margin + lineHeight) {
          page = pdfDoc.addPage([pageWidth, pageHeight]);
          y = pageHeight - margin;
        }
        page.drawText(current, { x: margin, y, size, font, color: rgb(0.1, 0.12, 0.16) });
        y -= lineHeight;
      }
    }
  };

  for (const block of blocks) {
    if (block.heading) {
      y -= 6;
      drawWrapped(block.text, baseFontSize + 3.5, true);
      y -= 4;
    } else {
      drawWrapped(block.text, baseFontSize, Boolean(block.bold));
    }
  }

  return Buffer.from(await pdfDoc.save());
}

/**
 * Build a valid OpenXML PowerPoint (.pptx) archive where each slide embeds a full-bleed rendered page PNG.
 */
async function buildPptxFromPngSlides(slideImages: Array<{ png: Buffer; width: number; height: number }>): Promise<Buffer> {
  const zip = new JSZip();
  const slideW = 9144000; // 10 inches in EMU
  const slideH = 6858000; // 7.5 inches in EMU

  const slideOverrideXml: string[] = [];
  const presSldIdXml: string[] = [];
  const presRelsXml: string[] = [];

  slideImages.forEach((img, idx) => {
    const n = idx + 1;
    const relId = `rId${n + 1}`;
    const imgRelId = `rId1`;

    // Fit image within slide maintaining aspect ratio
    const imgRatio = (img.width || 1000) / Math.max(1, img.height || 750);
    const slideRatio = slideW / slideH;
    let cx = slideW;
    let cy = slideH;
    let x = 0;
    let y = 0;
    if (imgRatio > slideRatio) {
      cy = Math.round(slideW / imgRatio);
      y = Math.round((slideH - cy) / 2);
    } else {
      cx = Math.round(slideH * imgRatio);
      x = Math.round((slideW - cx) / 2);
    }

    zip.file(`ppt/media/image${n}.png`, img.png);
    slideOverrideXml.push(`<Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`);
    presSldIdXml.push(`<p:sldId id="${255 + n}" r:id="${relId}"/>`);
    presRelsXml.push(`<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${n}.xml"/>`);

    zip.file(
      `ppt/slides/slide${n}.xml`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      <p:pic>
        <p:nvPicPr><p:cNvPr id="2" name="Page ${n}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>
        <p:blipFill><a:blip r:embed="${imgRelId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
        <p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
      </p:pic>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`
    );

    zip.file(
      `ppt/slides/_rels/slide${n}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="${imgRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image${n}.png"/>
</Relationships>`
    );
  });

  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  ${slideOverrideXml.join("\n  ")}
</Types>`
  );

  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`
  );

  zip.file(
    "ppt/presentation.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
  <p:sldIdLst>${presSldIdXml.join("")}</p:sldIdLst>
  <p:sldSz cx="${slideW}" cy="${slideH}" type="screen4x3"/>
  <p:notesSz cx="${slideH}" cy="${slideW}"/>
</p:presentation>`
  );

  zip.file(
    "ppt/_rels/presentation.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>
  ${presRelsXml.join("\n  ")}
</Relationships>`
  );

  zip.file(
    "ppt/slideMasters/slideMaster1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`
  );

  zip.file(
    "ppt/slideMasters/_rels/slideMaster1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`
  );

  zip.file(
    "ppt/slideLayouts/slideLayout1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank">
  <p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
</p:sldLayout>`
  );

  zip.file(
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`
  );

  return Buffer.from(await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
}

async function renderPdfPagesViaGs(
  pdfBuffer: Buffer,
  format: "jpg" | "png",
  dpi: number,
  pageIndices: number[],
  password?: string
): Promise<Array<{ pageNumber: number; buffer: Buffer }>> {
  const safeDpi = Math.max(72, Math.min(300, Math.round(dpi || 150)));
  return withTempDir(async (dir) => {
    const src = path.join(dir, "input.pdf");
    await fsp.writeFile(src, pdfBuffer);
    const device = format === "png" ? "png16m" : "jpeg";
    const ext = format === "png" ? "png" : "jpg";
    const results: Array<{ pageNumber: number; buffer: Buffer }> = [];

    // Render all requested pages in one Ghostscript pass if contiguous, else per page
    const minP = Math.min(...pageIndices) + 1;
    const maxP = Math.max(...pageIndices) + 1;
    const isContiguous = pageIndices.length === maxP - minP + 1;

    if (isContiguous) {
      const outPattern = path.join(dir, `page_%04d.${ext}`);
      const args = [
        "-q", "-dNOPAUSE", "-dBATCH", "-dSAFER",
        `-sDEVICE=${device}`,
        `-r${safeDpi}`,
        `-dFirstPage=${minP}`,
        `-dLastPage=${maxP}`,
      ];
      if (format === "jpg") args.push("-dJPEGQ=90");
      if (password) args.push(`-sPDFPassword=${password}`);
      args.push(`-sOutputFile=${outPattern}`, src);
      await runGhostscript(args);

      for (let i = 0; i < pageIndices.length; i++) {
        const fname = path.join(dir, `page_${String(i + 1).padStart(4, "0")}.${ext}`);
        const buf = await fsp.readFile(fname);
        results.push({ pageNumber: pageIndices[i] + 1, buffer: buf });
      }
    } else {
      for (const idx of pageIndices) {
        const pno = idx + 1;
        const outFile = path.join(dir, `p_${pno}.${ext}`);
        const args = [
          "-q", "-dNOPAUSE", "-dBATCH", "-dSAFER",
          `-sDEVICE=${device}`,
          `-r${safeDpi}`,
          `-dFirstPage=${pno}`,
          `-dLastPage=${pno}`,
        ];
        if (format === "jpg") args.push("-dJPEGQ=90");
        if (password) args.push(`-sPDFPassword=${password}`);
        args.push(`-sOutputFile=${outFile}`, src);
        await runGhostscript(args);
        results.push({ pageNumber: pno, buffer: await fsp.readFile(outFile) });
      }
    }

    return results;
  });
}

async function inspectPdfDocument(file: UploadedDoc, password?: string) {
  validateUploadedFile(file, "pdf");
  const sigVerification = verifyPdfSignatures(file.buffer);

  let encrypted = false;
  let pageCount = 0;
  let metadata: Record<string, string> = {};
  let formFields: Array<{ name: string; type: string; value: string }> = [];
  let hasSelectableText = false;

  try {
    const doc = await PDFDocument.load(file.buffer, { password: password || undefined, ignoreEncryption: false });
    pageCount = doc.getPageCount();
    metadata = {
      title: doc.getTitle() || "",
      author: doc.getAuthor() || "",
      subject: doc.getSubject() || "",
      keywords: doc.getKeywords() || "",
      creator: doc.getCreator() || "",
      producer: doc.getProducer() || "",
    };
    try {
      const form = doc.getForm();
      formFields = form.getFields().map((f: any) => {
        const typeName = f.constructor?.name || "Field";
        let val = "";
        try {
          if (typeof f.getText === "function") val = f.getText() || "";
          else if (typeof f.isChecked === "function") val = f.isChecked() ? "true" : "false";
          else if (typeof f.getSelected === "function") val = String(f.getSelected() || "");
        } catch {
          val = "";
        }
        return { name: f.getName(), type: typeName, value: val };
      });
    } catch {
      formFields = [];
    }
    try {
      const pages = await extractPdfPages(file.buffer, password);
      hasSelectableText = pages.some((p) => p.text.replace(/\s+/g, "").length > 10);
    } catch {
      hasSelectableText = false;
    }
  } catch (err: any) {
    if (/password|encrypt/i.test(String(err?.message || ""))) {
      encrypted = true;
    } else {
      throw err;
    }
  }

  return {
    filename: file.safeName,
    sizeBytes: file.buffer.length,
    encrypted,
    pageCount,
    hasSelectableText,
    metadata,
    formFields,
    signatures: sigVerification,
  };
}

/**
 * Main dispatcher for all 7 PDF Studio sections.
 */
export async function executePdfTool(
  tool: string,
  files: UploadedDoc[],
  options: Record<string, any> = {}
): Promise<PdfToolResult> {
  if (!files.length) {
    throw new Error("Select at least one file to process.");
  }

  const password = typeof options.password === "string" ? options.password : "";
  const baseStem = path.parse(files[0].safeName).name || "document";

  // Helper for batching single-PDF operations when multiple PDFs are uploaded
  const runBatchOrSingle = async (
    perFileFn: (file: UploadedDoc) => Promise<{ buffer: Buffer; filename: string; contentType: string; headers?: Record<string, string> }>,
    zipName: string
  ): Promise<PdfToolResult> => {
    if (files.length === 1) {
      const r = await perFileFn(files[0]);
      return { kind: "binary", ...r };
    }
    const zip = new JSZip();
    const used = new Set<string>();
    for (const f of files) {
      const r = await perFileFn(f);
      let outName = r.filename;
      let n = 1;
      while (used.has(outName.toLowerCase())) {
        const parsed = path.parse(r.filename);
        outName = `${parsed.name}_${n}${parsed.ext}`;
        n += 1;
      }
      used.add(outName.toLowerCase());
      zip.file(outName, r.buffer);
    }
    const buf = Buffer.from(await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
    return { kind: "binary", buffer: buf, filename: zipName, contentType: "application/zip" };
  };

  // ---- INSPECT & VERIFY ----
  if (tool === "inspect") {
    const info = await inspectPdfDocument(files[0], password);
    return { kind: "json", json: info, filename: `${baseStem}_inspect.json`, contentType: "application/json" };
  }

  if (tool === "verify-signature") {
    validateUploadedFile(files[0], "pdf");
    const report = verifyPdfSignatures(files[0].buffer);
    return { kind: "json", json: report, filename: `${baseStem}_signature_verification.json`, contentType: "application/json" };
  }

  // =========================================================================
  // SECTION 1: ORGANIZE
  // =========================================================================
  if (tool === "merge") {
    if (files.length < 2) throw new Error("Select at least two PDF files to merge.");
    const merged = await PDFDocument.create();
    merged.setCreator("Loveneet Suite Offline PDF Studio");
    for (const f of files) {
      validateUploadedFile(f, "pdf");
      const src = await loadPdfSafe(f.buffer, password);
      const copied = await merged.copyPages(src, src.getPageIndices());
      copied.forEach((p) => merged.addPage(p));
    }
    const out = Buffer.from(await merged.save());
    return { kind: "binary", buffer: out, filename: `merged_${files.length}_files.pdf`, contentType: "application/pdf" };
  }

  if (tool === "split") {
    validateUploadedFile(files[0], "pdf");
    const src = await loadPdfSafe(files[0].buffer, password);
    const total = src.getPageCount();
    const zip = new JSZip();
    const rangesText = String(options.pages || "").trim();

    if (rangesText) {
      const groups = rangesText.split(";").map((g) => g.trim()).filter(Boolean);
      for (let gIdx = 0; gIdx < groups.length; gIdx++) {
        const indices = parsePageIndices(groups[gIdx], total);
        const part = await PDFDocument.create();
        const copied = await part.copyPages(src, indices);
        copied.forEach((p) => part.addPage(p));
        zip.file(`${baseStem}_part_${String(gIdx + 1).padStart(2, "0")}.pdf`, Buffer.from(await part.save()));
      }
    } else {
      for (let i = 0; i < total; i++) {
        const part = await PDFDocument.create();
        const [copied] = await part.copyPages(src, [i]);
        part.addPage(copied);
        zip.file(`${baseStem}_page_${String(i + 1).padStart(3, "0")}.pdf`, Buffer.from(await part.save()));
      }
    }
    const buf = Buffer.from(await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
    return { kind: "binary", buffer: buf, filename: `${baseStem}_split.zip`, contentType: "application/zip" };
  }

  if (tool === "extract-pages") {
    return runBatchOrSingle(async (f) => {
      validateUploadedFile(f, "pdf");
      const src = await loadPdfSafe(f.buffer, password);
      const indices = parsePageIndices(options.pages, src.getPageCount());
      const out = await PDFDocument.create();
      const copied = await out.copyPages(src, indices);
      copied.forEach((p) => out.addPage(p));
      return {
        buffer: Buffer.from(await out.save()),
        filename: `${path.parse(f.safeName).name}_extracted.pdf`,
        contentType: "application/pdf",
      };
    }, "extracted_pages_batch.zip");
  }

  if (tool === "remove-pages") {
    return runBatchOrSingle(async (f) => {
      validateUploadedFile(f, "pdf");
      const src = await loadPdfSafe(f.buffer, password);
      const total = src.getPageCount();
      const removeSet = new Set(parsePageIndices(options.pages, total));
      if (removeSet.size >= total) throw new Error("Cannot remove every page from the PDF.");
      const keepIndices = Array.from({ length: total }, (_, i) => i).filter((i) => !removeSet.has(i));
      const out = await PDFDocument.create();
      const copied = await out.copyPages(src, keepIndices);
      copied.forEach((p) => out.addPage(p));
      return {
        buffer: Buffer.from(await out.save()),
        filename: `${path.parse(f.safeName).name}_removed.pdf`,
        contentType: "application/pdf",
      };
    }, "removed_pages_batch.zip");
  }

  if (tool === "organize-pages") {
    validateUploadedFile(files[0], "pdf");
    const src = await loadPdfSafe(files[0].buffer, password);
    const total = src.getPageCount();
    const orderRaw = String(options.order || "").split(",").map((s) => Number.parseInt(s.trim(), 10) - 1);
    if (!orderRaw.length || orderRaw.some((i) => !Number.isFinite(i) || i < 0 || i >= total)) {
      throw new Error(`Enter a valid comma-separated page sequence between 1 and ${total} (e.g. 3,1,2).`);
    }
    const out = await PDFDocument.create();
    const copied = await out.copyPages(src, orderRaw);
    copied.forEach((p) => out.addPage(p));
    return { kind: "binary", buffer: Buffer.from(await out.save()), filename: `${baseStem}_reordered.pdf`, contentType: "application/pdf" };
  }

  if (tool === "rotate") {
    const angle = Number.parseInt(String(options.angle ?? "90"), 10);
    if (![90, 180, 270, -90, -180, -270].includes(angle)) {
      throw new Error("Rotation angle must be 90, 180, or 270 degrees.");
    }
    return runBatchOrSingle(async (f) => {
      validateUploadedFile(f, "pdf");
      const doc = await loadPdfSafe(f.buffer, password);
      const indices = parsePageIndices(options.pages, doc.getPageCount());
      const pages = doc.getPages();
      for (const idx of indices) {
        const cur = pages[idx].getRotation().angle;
        pages[idx].setRotation(degrees((cur + angle + 360) % 360));
      }
      return {
        buffer: Buffer.from(await doc.save()),
        filename: `${path.parse(f.safeName).name}_rotated.pdf`,
        contentType: "application/pdf",
      };
    }, "rotated_pdfs_batch.zip");
  }

  if (tool === "duplicate-pages") {
    validateUploadedFile(files[0], "pdf");
    const doc = await loadPdfSafe(files[0].buffer, password);
    const total = doc.getPageCount();
    const targets = new Set(parsePageIndices(options.pages || "1", total));
    const copies = Math.max(1, Math.min(20, Number.parseInt(String(options.copies ?? "1"), 10) || 1));
    const out = await PDFDocument.create();
    for (let i = 0; i < total; i++) {
      const repeat = targets.has(i) ? copies + 1 : 1;
      for (let c = 0; c < repeat; c++) {
        const [copied] = await out.copyPages(doc, [i]);
        out.addPage(copied);
      }
    }
    return { kind: "binary", buffer: Buffer.from(await out.save()), filename: `${baseStem}_duplicated.pdf`, contentType: "application/pdf" };
  }

  if (tool === "insert-pages") {
    validateUploadedFile(files[0], "pdf");
    const baseDoc = await loadPdfSafe(files[0].buffer, password);
    const total = baseDoc.getPageCount();
    const insertAt = Math.max(0, Math.min(total, Number.parseInt(String(options.insertAfterPage ?? String(total)), 10) || 0));

    const out = await PDFDocument.create();
    const beforeIndices = Array.from({ length: insertAt }, (_, i) => i);
    const afterIndices = Array.from({ length: total - insertAt }, (_, i) => insertAt + i);

    if (beforeIndices.length) {
      const beforePages = await out.copyPages(baseDoc, beforeIndices);
      beforePages.forEach((p) => out.addPage(p));
    }

    if (files.length >= 2) {
      for (const extra of files.slice(1)) {
        validateUploadedFile(extra, "pdf");
        const extraDoc = await loadPdfSafe(extra.buffer, password);
        const extraPages = await out.copyPages(extraDoc, extraDoc.getPageIndices());
        extraPages.forEach((p) => out.addPage(p));
      }
    } else {
      const blankCount = Math.max(1, Math.min(20, Number.parseInt(String(options.blankCount ?? "1"), 10) || 1));
      const refPage = baseDoc.getPage(Math.min(insertAt, total - 1));
      const { width, height } = refPage.getSize();
      for (let b = 0; b < blankCount; b++) {
        out.addPage([width, height]);
      }
    }

    if (afterIndices.length) {
      const afterPages = await out.copyPages(baseDoc, afterIndices);
      afterPages.forEach((p) => out.addPage(p));
    }

    return { kind: "binary", buffer: Buffer.from(await out.save()), filename: `${baseStem}_inserted.pdf`, contentType: "application/pdf" };
  }

  if (tool === "scan-to-pdf" || tool === "image-to-pdf") {
    const out = await PDFDocument.create();
    out.setCreator("Loveneet Suite Offline PDF Studio");
    const pageMode = String(options.pageSize || "fit"); // fit | a4 | letter
    const enhanceScan = tool === "scan-to-pdf" || Boolean(options.enhanceScan);

    for (const f of files) {
      validateUploadedFile(f, "image");
      let pipeline = sharp(f.buffer, { pages: -1 });
      const meta = await pipeline.metadata();
      const pageTotal = Math.max(1, meta.pages || 1);

      for (let p = 0; p < pageTotal; p++) {
        let frame = sharp(f.buffer, { page: p }).rotate();
        if (enhanceScan) {
          frame = frame.normalize().sharpen();
        }
        const jpgBuf = await frame.flatten({ background: "#ffffff" }).jpeg({ quality: 92 }).toBuffer();
        const embedded = await out.embedJpg(jpgBuf);
        const iw = embedded.width;
        const ih = embedded.height;

        if (pageMode === "a4" || pageMode === "letter") {
          const pw = pageMode === "a4" ? 595.28 : 612;
          const ph = pageMode === "a4" ? 841.89 : 792;
          const margin = 24;
          const scale = Math.min((pw - margin * 2) / iw, (ph - margin * 2) / ih);
          const dw = iw * scale;
          const dh = ih * scale;
          const page = out.addPage([pw, ph]);
          page.drawImage(embedded, { x: (pw - dw) / 2, y: (ph - dh) / 2, width: dw, height: dh });
        } else {
          const page = out.addPage([iw, ih]);
          page.drawImage(embedded, { x: 0, y: 0, width: iw, height: ih });
        }
      }
    }

    return {
      kind: "binary",
      buffer: Buffer.from(await out.save()),
      filename: tool === "scan-to-pdf" ? `${baseStem}_scanned.pdf` : `${baseStem}_images.pdf`,
      contentType: "application/pdf",
    };
  }

  // =========================================================================
  // SECTION 2: OPTIMIZE
  // =========================================================================
  if (tool === "compress") {
    const presetMap: Record<string, string> = {
      extreme: "/screen",
      screen: "/screen",
      recommended: "/ebook",
      ebook: "/ebook",
      high: "/printer",
      printer: "/printer",
      prepress: "/prepress",
    };
    const presetKey = String(options.preset || "ebook").toLowerCase();
    const gsPreset = presetMap[presetKey] || "/ebook";
    const customDpi = Number.parseInt(String(options.customDpi || "0"), 10);

    return runBatchOrSingle(async (f) => {
      validateUploadedFile(f, "pdf");
      const origSize = f.buffer.length;
      const compressed = await withTempDir(async (dir) => {
        const src = path.join(dir, "in.pdf");
        const dst = path.join(dir, "out.pdf");
        await fsp.writeFile(src, f.buffer);
        const args = [
          "-q", "-dNOPAUSE", "-dBATCH", "-dSAFER",
          "-sDEVICE=pdfwrite",
          "-dCompatibilityLevel=1.5",
          `-dPDFSETTINGS=${gsPreset}`,
          "-dDetectDuplicateImages=true",
          "-dCompressFonts=true",
          "-dSubsetFonts=true",
        ];
        if (customDpi >= 50 && customDpi <= 600) {
          args.push(
            "-dDownsampleColorImages=true",
            `-dColorImageResolution=${customDpi}`,
            "-dDownsampleGrayImages=true",
            `-dGrayImageResolution=${customDpi}`,
            "-dDownsampleMonoImages=true",
            `-dMonoImageResolution=${Math.min(600, customDpi * 2)}`
          );
        }
        if (password) args.push(`-sPDFPassword=${password}`);
        args.push(`-sOutputFile=${dst}`, src);
        await runGhostscript(args);
        return await fsp.readFile(dst);
      });

      const savingsPct = origSize > 0 ? Math.max(0, Math.round(((origSize - compressed.length) / origSize) * 100)) : 0;
      return {
        buffer: compressed,
        filename: `${path.parse(f.safeName).name}_compressed.pdf`,
        contentType: "application/pdf",
        headers: {
          "X-Original-Size": String(origSize),
          "X-Output-Size": String(compressed.length),
          "X-Savings-Percent": String(savingsPct),
        },
      };
    }, "compressed_pdfs_batch.zip");
  }

  if (tool === "repair") {
    return runBatchOrSingle(async (f) => {
      const repaired = await withTempDir(async (dir) => {
        const src = path.join(dir, "damaged.pdf");
        const dst = path.join(dir, "repaired.pdf");
        await fsp.writeFile(src, f.buffer);
        const gs = await getGhostscriptPath();
        if (gs) {
          const args = ["-q", "-dNOPAUSE", "-dBATCH", "-dSAFER", "-sDEVICE=pdfwrite", "-dPDFSETTINGS=/default"];
          if (password) args.push(`-sPDFPassword=${password}`);
          args.push(`-sOutputFile=${dst}`, src);
          await runGhostscript(args);
          return await fsp.readFile(dst);
        }
        const doc = await loadPdfSafe(f.buffer, password);
        return Buffer.from(await doc.save());
      });
      return {
        buffer: repaired,
        filename: `${path.parse(f.safeName).name}_repaired.pdf`,
        contentType: "application/pdf",
      };
    }, "repaired_pdfs_batch.zip");
  }

  if (tool === "ocr") {
    validateUploadedFile(files[0], "pdf");
    if (Array.isArray(options.ocrPages) && options.ocrPages.length > 0) {
      const doc = await loadPdfSafe(files[0].buffer, password);
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const totalPages = doc.getPageCount();
      let embeddedChars = 0;

      for (const entry of options.ocrPages) {
        const pno = Number(entry?.pageNumber || 0);
        const rawText = String(entry?.text || "").replace(/\r/g, "");
        if (pno < 1 || pno > totalPages || !rawText.trim()) continue;
        const page = doc.getPage(pno - 1);
        const { width, height } = page.getSize();
        const lines = rawText
          .split("\n")
          .map((l) => l.replace(/[^\x20-\x7E]/g, " ").trim())
          .filter(Boolean)
          .slice(0, 120);
        const lineStep = Math.max(8, Math.min(14, (height - 40) / Math.max(1, lines.length)));
        let y = height - 24;
        for (const line of lines) {
          const safeLine = line.slice(0, 140);
          page.drawText(safeLine, {
            x: 18,
            y: Math.max(10, y),
            size: 8,
            font,
            color: rgb(0, 0, 0),
            opacity: 0.001,
            maxWidth: Math.max(100, width - 36),
          });
          embeddedChars += safeLine.length;
          y -= lineStep;
          if (y < 12) break;
        }
      }
      return {
        kind: "binary",
        buffer: Buffer.from(await doc.save()),
        filename: `${baseStem}_searchable_ocr.pdf`,
        contentType: "application/pdf",
        headers: { "X-OCR-Embedded-Chars": String(embeddedChars) },
      };
    }

    const pages = await extractPdfPages(files[0].buffer, password);
    const totalChars = pages.reduce((acc, p) => acc + p.text.replace(/\s+/g, "").length, 0);
    const textOut = pages.map((p) => `=== PAGE ${p.pageNumber} ===\n${p.text || "[Scanned / image-only page — use Offline Tesseract OCR mode in PDF Studio]"}`).join("\n\n");
    return {
      kind: "binary",
      buffer: Buffer.from(textOut, "utf-8"),
      filename: `${baseStem}_extracted_text.txt`,
      contentType: "text/plain; charset=utf-8",
      headers: { "X-Selectable-Chars": String(totalChars) },
    };
  }

  if (tool === "flatten") {
    return runBatchOrSingle(async (f) => {
      validateUploadedFile(f, "pdf");
      const doc = await loadPdfSafe(f.buffer, password);
      try {
        doc.getForm().flatten();
      } catch {
        // Document may not contain AcroForm
      }
      let outBuf = Buffer.from(await doc.save());
      if (options.rasterFlatten) {
        outBuf = await withTempDir(async (dir) => {
          const src = path.join(dir, "in.pdf");
          const dst = path.join(dir, "flat.pdf");
          await fsp.writeFile(src, outBuf);
          await runGhostscript(["-q", "-dNOPAUSE", "-dBATCH", "-dSAFER", "-sDEVICE=pdfwrite", "-dFlattenAnnotations=true", `-sOutputFile=${dst}`, src]);
          return await fsp.readFile(dst);
        });
      }
      return {
        buffer: outBuf,
        filename: `${path.parse(f.safeName).name}_flattened.pdf`,
        contentType: "application/pdf",
      };
    }, "flattened_pdfs_batch.zip");
  }

  if (tool === "optimize-metadata" || tool === "remove-metadata") {
    const stripAll = tool === "remove-metadata" || Boolean(options.stripAll);
    return runBatchOrSingle(async (f) => {
      validateUploadedFile(f, "pdf");
      const doc = await loadPdfSafe(f.buffer, password);
      if (stripAll) {
        doc.setTitle("");
        doc.setAuthor("");
        doc.setSubject("");
        doc.setKeywords([]);
        doc.setCreator("");
        doc.setProducer("");
        try {
          doc.catalog.delete(PDFName.of("Metadata"));
        } catch {
          // ignore if no XMP stream
        }
      } else {
        if (options.title !== undefined) doc.setTitle(String(options.title));
        if (options.author !== undefined) doc.setAuthor(String(options.author));
        if (options.subject !== undefined) doc.setSubject(String(options.subject));
        if (options.keywords !== undefined) {
          doc.setKeywords(String(options.keywords).split(",").map((k) => k.trim()).filter(Boolean));
        }
        if (options.creator !== undefined) doc.setCreator(String(options.creator));
      }
      return {
        buffer: Buffer.from(await doc.save({ useObjectStreams: true })),
        filename: `${path.parse(f.safeName).name}_${stripAll ? "clean_metadata" : "metadata"}.pdf`,
        contentType: "application/pdf",
      };
    }, "metadata_pdfs_batch.zip");
  }

  // =========================================================================
  // SECTION 3: CONVERT TO PDF
  // =========================================================================
  if (tool === "word-to-pdf" || tool === "excel-to-pdf" || tool === "pptx-to-pdf") {
    const expectedKind = tool === "word-to-pdf" ? "docx" : tool === "excel-to-pdf" ? "xlsx" : "pptx";
    validateUploadedFile(files[0], expectedKind);

    // Prefer LibreOffice if locally installed on the central server
    const officeBin = await getLibreOfficePath();
    if (officeBin) {
      const pdfBuf = await withTempDir(async (dir) => {
        const src = path.join(dir, files[0].safeName);
        await fsp.writeFile(src, files[0].buffer);
        await execFileAsync(officeBin, ["--headless", "--convert-to", "pdf", "--outdir", dir, src], {
          timeout: 120_000,
          windowsHide: true,
        });
        const outPath = path.join(dir, `${path.parse(files[0].safeName).name}.pdf`);
        return await fsp.readFile(outPath);
      });
      return { kind: "binary", buffer: pdfBuf, filename: `${baseStem}.pdf`, contentType: "application/pdf" };
    }

    // Native offline pure-Node.js converters (zero external dependencies)
    if (tool === "word-to-pdf") {
      const extracted = await mammoth.extractRawText({ buffer: files[0].buffer });
      const blocks = extracted.value
        .split(/\n{2,}/)
        .map((p) => p.trim())
        .filter(Boolean)
        .map((text, idx) => ({ text, heading: idx === 0 && text.length < 100 }));
      const pdfBuf = await renderTextLinesToPdf(baseStem, blocks.length ? blocks : [{ text: "(Empty Word document)" }]);
      return { kind: "binary", buffer: pdfBuf, filename: `${baseStem}.pdf`, contentType: "application/pdf" };
    }

    if (tool === "excel-to-pdf") {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(files[0].buffer as any);
      const blocks: Array<{ text: string; heading?: boolean; bold?: boolean }> = [];
      wb.eachSheet((ws) => {
        blocks.push({ text: `Worksheet: ${ws.name}`, heading: true });
        ws.eachRow((row, rowNumber) => {
          const vals = (row.values as any[]).slice(1).map((v) => {
            if (v && typeof v === "object" && "result" in v) return String(v.result ?? "");
            if (v && typeof v === "object" && "text" in v) return String(v.text ?? "");
            return String(v ?? "");
          });
          blocks.push({ text: vals.join("  |  "), bold: rowNumber === 1 });
        });
      });
      const pdfBuf = await renderTextLinesToPdf(baseStem, blocks.length ? blocks : [{ text: "(Empty Excel workbook)" }], {
        fontSize: 9.5,
        landscape: true,
      });
      return { kind: "binary", buffer: pdfBuf, filename: `${baseStem}.pdf`, contentType: "application/pdf" };
    }

    // pptx-to-pdf native renderer
    const zip = await JSZip.loadAsync(files[0].buffer);
    const slidePaths = Object.keys(zip.files)
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
      .sort((a, b) => {
        const na = Number.parseInt(a.match(/slide(\d+)/i)?.[1] || "0", 10);
        const nb = Number.parseInt(b.match(/slide(\d+)/i)?.[1] || "0", 10);
        return na - nb;
      });
    const pdfDoc = await PDFDocument.create();
    const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const fontReg = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const parser = new DOMParser();

    for (let i = 0; i < slidePaths.length; i++) {
      const xmlStr = await zip.files[slidePaths[i]].async("string");
      const xmlDoc = parser.parseFromString(xmlStr, "text/xml");
      const textNodes = xmlDoc.getElementsByTagName("a:t");
      const texts: string[] = [];
      for (let t = 0; t < textNodes.length; t++) {
        const v = (textNodes[t].textContent || "").trim();
        if (v) texts.push(v);
      }

      const page = pdfDoc.addPage([842, 474]); // 16:9 widescreen
      page.drawRectangle({ x: 0, y: 0, width: 842, height: 474, color: rgb(0.98, 0.99, 1) });
      page.drawRectangle({ x: 0, y: 422, width: 842, height: 52, color: rgb(0.11, 0.19, 0.34) });
      page.drawText(`Slide ${i + 1}`, { x: 32, y: 441, size: 15, font: fontBold, color: rgb(1, 1, 1) });

      let y = 390;
      for (const line of texts.slice(0, 26)) {
        const clean = line.replace(/[^\x20-\x7E]/g, " ").slice(0, 110);
        page.drawText(clean, { x: 36, y, size: 11.5, font: fontReg, color: rgb(0.12, 0.16, 0.24) });
        y -= 17;
        if (y < 28) break;
      }
    }
    if (!slidePaths.length) pdfDoc.addPage([842, 474]);
    return { kind: "binary", buffer: Buffer.from(await pdfDoc.save()), filename: `${baseStem}.pdf`, contentType: "application/pdf" };
  }

  if (tool === "html-to-pdf") {
    validateUploadedFile(files[0], "html");
    const rawHtml = files[0].buffer.toString("utf-8");
    const stripped = rawHtml
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<\s*br\s*\/?>/gi, "\n")
      .replace(/<\/\s*(p|div|li|tr|section|article|h[1-6])\s*>/gi, "\n\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/[ \t]+/g, " ");
    const blocks = stripped.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean).map((text, idx) => ({ text, heading: idx === 0 && text.length < 90 }));
    const pdfBuf = await renderTextLinesToPdf(baseStem, blocks.length ? blocks : [{ text: "(Empty HTML document)" }]);
    return { kind: "binary", buffer: pdfBuf, filename: `${baseStem}.pdf`, contentType: "application/pdf" };
  }

  if (tool === "txt-to-pdf") {
    validateUploadedFile(files[0], "txt");
    const text = files[0].buffer.toString("utf-8");
    const pdfBuf = await renderTextLinesToPdf(baseStem, [{ text }], { fontSize: Number(options.fontSize || 10.5) });
    return { kind: "binary", buffer: pdfBuf, filename: `${baseStem}.pdf`, contentType: "application/pdf" };
  }

  // =========================================================================
  // SECTION 4: CONVERT FROM PDF
  // =========================================================================
  if (tool === "pdf-to-jpg" || tool === "pdf-to-png") {
    validateUploadedFile(files[0], "pdf");
    const doc = await loadPdfSafe(files[0].buffer, password);
    const indices = parsePageIndices(options.pages, doc.getPageCount());
    const dpi = Number(options.dpi || (Number(options.scale || 1.5) * 96));
    const fmt = tool === "pdf-to-png" ? "png" : "jpg";
    const rendered = await renderPdfPagesViaGs(files[0].buffer, fmt, dpi, indices, password);

    if (rendered.length === 1) {
      return {
        kind: "binary",
        buffer: rendered[0].buffer,
        filename: `${baseStem}_page_${String(rendered[0].pageNumber).padStart(3, "0")}.${fmt}`,
        contentType: fmt === "png" ? "image/png" : "image/jpeg",
      };
    }
    const zip = new JSZip();
    for (const r of rendered) {
      zip.file(`${baseStem}_page_${String(r.pageNumber).padStart(3, "0")}.${fmt}`, r.buffer);
    }
    const buf = Buffer.from(await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
    return { kind: "binary", buffer: buf, filename: `${baseStem}_${fmt}_pages.zip`, contentType: "application/zip" };
  }

  if (tool === "pdf-to-word") {
    validateUploadedFile(files[0], "pdf");
    const pages = await extractPdfPages(files[0].buffer, password);
    const children: Paragraph[] = [];
    pages.forEach((p, idx) => {
      if (idx > 0) children.push(new Paragraph({ children: [new PageBreak()] }));
      children.push(new Paragraph({ text: `Page ${p.pageNumber}`, heading: HeadingLevel.HEADING_2 }));
      if (!p.lines.length) {
        children.push(new Paragraph({ children: [new TextRun("[No selectable text on this page]")] }));
      } else {
        for (const line of p.lines) {
          children.push(new Paragraph({ children: [new TextRun(line.text)] }));
        }
      }
    });
    const doc = new DocxDocument({ sections: [{ children }] });
    const buf = await Packer.toBuffer(doc);
    return {
      kind: "binary",
      buffer: Buffer.from(buf),
      filename: `${baseStem}.docx`,
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    };
  }

  if (tool === "pdf-to-excel" || tool === "table-extract") {
    validateUploadedFile(files[0], "pdf");
    const pages = await extractPdfPages(files[0].buffer, password);
    const tables = extractTablesFromPages(pages);
    if (options.returnJson) {
      return {
        kind: "json",
        json: { pageCount: pages.length, tableCount: tables.length, tables },
        filename: `${baseStem}_tables.json`,
        contentType: "application/json",
      };
    }
    const buf = await tablesToXlsxBuffer(tables, pages);
    return {
      kind: "binary",
      buffer: buf,
      filename: `${baseStem}_${tool === "table-extract" ? "tables" : "excel"}.xlsx`,
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    };
  }

  if (tool === "pdf-to-pptx") {
    validateUploadedFile(files[0], "pdf");
    const doc = await loadPdfSafe(files[0].buffer, password);
    const indices = parsePageIndices(options.pages, doc.getPageCount());
    const rendered = await renderPdfPagesViaGs(files[0].buffer, "png", 150, indices, password);
    const slidesWithMeta = await Promise.all(
      rendered.map(async (r) => {
        const meta = await sharp(r.buffer).metadata();
        return { png: r.buffer, width: meta.width || 1200, height: meta.height || 900 };
      })
    );
    const pptxBuf = await buildPptxFromPngSlides(slidesWithMeta);
    return {
      kind: "binary",
      buffer: pptxBuf,
      filename: `${baseStem}.pptx`,
      contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    };
  }

  if (tool === "pdf-to-pdfa") {
    return runBatchOrSingle(async (f) => {
      validateUploadedFile(f, "pdf");
      const pdfaBuf = await withTempDir(async (dir) => {
        const src = path.join(dir, "in.pdf");
        const dst = path.join(dir, "pdfa.pdf");
        await fsp.writeFile(src, f.buffer);
        const args = [
          "-q", "-dPDFA=2", "-dBATCH", "-dNOPAUSE", "-dNOOUTERSAVE", "-dSAFER",
          "-sProcessColorModel=DeviceRGB",
          "-sDEVICE=pdfwrite",
          "-dPDFACompatibilityPolicy=1",
        ];
        if (password) args.push(`-sPDFPassword=${password}`);
        args.push(`-sOutputFile=${dst}`, src);
        await runGhostscript(args);
        return await fsp.readFile(dst);
      });
      return {
        buffer: pdfaBuf,
        filename: `${path.parse(f.safeName).name}_PDFA2b.pdf`,
        contentType: "application/pdf",
      };
    }, "pdfa_batch.zip");
  }

  if (tool === "pdf-to-markdown") {
    validateUploadedFile(files[0], "pdf");
    const pages = await extractPdfPages(files[0].buffer, password);
    const md = pages.map((p) => `## Page ${p.pageNumber}\n\n${p.text || "_No selectable text on this page._"}\n`).join("\n---\n\n");
    return { kind: "binary", buffer: Buffer.from(md, "utf-8"), filename: `${baseStem}.md`, contentType: "text/markdown; charset=utf-8" };
  }

  if (tool === "pdf-to-txt") {
    validateUploadedFile(files[0], "pdf");
    const pages = await extractPdfPages(files[0].buffer, password);
    const txt = pages.map((p) => `--- PAGE ${p.pageNumber} ---\n${p.text}`).join("\n\n");
    return { kind: "binary", buffer: Buffer.from(txt, "utf-8"), filename: `${baseStem}.txt`, contentType: "text/plain; charset=utf-8" };
  }

  // =========================================================================
  // SECTION 5: EDIT
  // =========================================================================
  if (tool === "crop") {
    const marginAll = Math.max(0, Math.min(250, Number(options.margin ?? 24) || 0));
    const top = Math.max(0, Math.min(250, Number(options.marginTop ?? marginAll) || 0));
    const right = Math.max(0, Math.min(250, Number(options.marginRight ?? marginAll) || 0));
    const bottom = Math.max(0, Math.min(250, Number(options.marginBottom ?? marginAll) || 0));
    const left = Math.max(0, Math.min(250, Number(options.marginLeft ?? marginAll) || 0));

    return runBatchOrSingle(async (f) => {
      validateUploadedFile(f, "pdf");
      const doc = await loadPdfSafe(f.buffer, password);
      const indices = parsePageIndices(options.pages, doc.getPageCount());
      for (const idx of indices) {
        const page = doc.getPage(idx);
        const { width, height } = page.getSize();
        const nw = width - left - right;
        const nh = height - top - bottom;
        if (nw > 40 && nh > 40) {
          page.setCropBox(left, bottom, nw, nh);
        }
      }
      return { buffer: Buffer.from(await doc.save()), filename: `${path.parse(f.safeName).name}_cropped.pdf`, contentType: "application/pdf" };
    }, "cropped_pdfs_batch.zip");
  }

  if (tool === "page-numbers") {
    const pos = String(options.position || "bottom-center");
    const fmt = String(options.format || "Page {n} of {total}");
    const startNum = Number.parseInt(String(options.startNumber ?? "1"), 10) || 1;
    const fontSize = Math.max(7, Math.min(24, Number(options.fontSize || 10)));

    return runBatchOrSingle(async (f) => {
      validateUploadedFile(f, "pdf");
      const doc = await loadPdfSafe(f.buffer, password);
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const total = doc.getPageCount();
      const indices = parsePageIndices(options.pages, total);

      for (const idx of indices) {
        const page = doc.getPage(idx);
        const { width, height } = page.getSize();
        const label = fmt.replace(/\{n\}/g, String(idx + startNum)).replace(/\{total\}/g, String(total));
        const tw = font.widthOfTextAtSize(label, fontSize);
        let x = (width - tw) / 2;
        let y = 20;
        if (pos.includes("left")) x = 32;
        if (pos.includes("right")) x = width - tw - 32;
        if (pos.includes("top")) y = height - 28;
        page.drawText(label, { x, y, size: fontSize, font, color: rgb(0.28, 0.33, 0.42) });
      }
      return { buffer: Buffer.from(await doc.save()), filename: `${path.parse(f.safeName).name}_numbered.pdf`, contentType: "application/pdf" };
    }, "numbered_pdfs_batch.zip");
  }

  if (tool === "watermark") {
    const label = String(options.text || "CONFIDENTIAL").trim().slice(0, 120);
    if (!label) throw new Error("Enter watermark text.");
    const opacity = Math.max(0.05, Math.min(1, Number(options.opacity ?? 0.28)));
    const fontSize = Math.max(12, Math.min(96, Number(options.fontSize ?? 42)));
    const rotation = Number(options.rotation ?? 40);

    return runBatchOrSingle(async (f) => {
      validateUploadedFile(f, "pdf");
      const doc = await loadPdfSafe(f.buffer, password);
      const font = await doc.embedFont(StandardFonts.HelveticaBold);
      const indices = parsePageIndices(options.pages, doc.getPageCount());
      for (const idx of indices) {
        const page = doc.getPage(idx);
        const { width, height } = page.getSize();
        const tw = font.widthOfTextAtSize(label, fontSize);
        page.drawText(label, {
          x: Math.max(24, (width - tw * 0.7) / 2),
          y: height * 0.44,
          size: fontSize,
          font,
          color: rgb(0.45, 0.5, 0.6),
          opacity,
          rotate: degrees(rotation),
        });
      }
      return { buffer: Buffer.from(await doc.save()), filename: `${path.parse(f.safeName).name}_watermarked.pdf`, contentType: "application/pdf" };
    }, "watermarked_pdfs_batch.zip");
  }

  if (tool === "edit-pdf") {
    const text = String(options.text || "").trim().slice(0, 600);
    if (!text) throw new Error("Enter text or annotation content to add.");
    const x = Math.max(8, Number(options.x ?? 48));
    const y = Math.max(8, Number(options.y ?? 720));
    const fontSize = Math.max(8, Math.min(36, Number(options.fontSize ?? 12)));
    const asCallout = Boolean(options.calloutBox);

    return runBatchOrSingle(async (f) => {
      validateUploadedFile(f, "pdf");
      const doc = await loadPdfSafe(f.buffer, password);
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const indices = parsePageIndices(options.pages, doc.getPageCount());
      for (const idx of indices) {
        const page = doc.getPage(idx);
        const { width, height } = page.getSize();
        const safeX = Math.min(width - 40, x);
        const safeY = Math.min(height - 30, y);
        if (asCallout) {
          const tw = Math.min(width - safeX - 24, font.widthOfTextAtSize(text, fontSize) + 18);
          page.drawRectangle({
            x: safeX - 6,
            y: safeY - 6,
            width: Math.max(80, tw),
            height: fontSize + 14,
            color: rgb(1, 0.98, 0.84),
            borderColor: rgb(0.84, 0.66, 0.18),
            borderWidth: 1,
          });
        }
        page.drawText(text, { x: safeX, y: safeY, size: fontSize, font, color: rgb(0.1, 0.14, 0.22) });
      }
      return { buffer: Buffer.from(await doc.save()), filename: `${path.parse(f.safeName).name}_edited.pdf`, contentType: "application/pdf" };
    }, "edited_pdfs_batch.zip");
  }

  if (tool === "add-image") {
    if (files.length < 2) throw new Error("Upload a PDF file first and an image (PNG/JPG) second.");
    validateUploadedFile(files[0], "pdf");
    validateUploadedFile(files[1], "image");
    const doc = await loadPdfSafe(files[0].buffer, password);
    const pngBuf = await sharp(files[1].buffer).png().toBuffer();
    const embedded = await doc.embedPng(pngBuf);
    const targetW = Math.max(20, Math.min(500, Number(options.imageWidth ?? 140)));
    const targetH = (embedded.height / Math.max(1, embedded.width)) * targetW;
    const x = Math.max(0, Number(options.x ?? 48));
    const y = Math.max(0, Number(options.y ?? 48));
    const opacity = Math.max(0.1, Math.min(1, Number(options.opacity ?? 1)));
    const indices = parsePageIndices(options.pages || "1", doc.getPageCount());
    for (const idx of indices) {
      doc.getPage(idx).drawImage(embedded, { x, y, width: targetW, height: targetH, opacity });
    }
    return { kind: "binary", buffer: Buffer.from(await doc.save()), filename: `${baseStem}_with_image.pdf`, contentType: "application/pdf" };
  }

  if (tool === "headers-footers") {
    const headerText = String(options.headerText || "").trim().slice(0, 140);
    const footerText = String(options.footerText || "").trim().slice(0, 140);
    if (!headerText && !footerText) throw new Error("Enter header text, footer text, or both.");
    const fontSize = Math.max(7, Math.min(18, Number(options.fontSize || 9.5)));
    const todayStr = new Date().toISOString().slice(0, 10);

    return runBatchOrSingle(async (f) => {
      validateUploadedFile(f, "pdf");
      const doc = await loadPdfSafe(f.buffer, password);
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const total = doc.getPageCount();
      const indices = parsePageIndices(options.pages, total);

      const expand = (tpl: string, pno: number) =>
        tpl.replace(/\{page\}/g, String(pno)).replace(/\{total\}/g, String(total)).replace(/\{date\}/g, todayStr);

      for (const idx of indices) {
        const page = doc.getPage(idx);
        const { width, height } = page.getSize();
        if (headerText) {
          const h = expand(headerText, idx + 1);
          const tw = font.widthOfTextAtSize(h, fontSize);
          page.drawText(h, { x: (width - tw) / 2, y: height - 26, size: fontSize, font, color: rgb(0.3, 0.35, 0.44) });
        }
        if (footerText) {
          const ft = expand(footerText, idx + 1);
          const tw = font.widthOfTextAtSize(ft, fontSize);
          page.drawText(ft, { x: (width - tw) / 2, y: 18, size: fontSize, font, color: rgb(0.3, 0.35, 0.44) });
        }
      }
      return { buffer: Buffer.from(await doc.save()), filename: `${path.parse(f.safeName).name}_header_footer.pdf`, contentType: "application/pdf" };
    }, "header_footer_batch.zip");
  }

  if (tool === "forms") {
    validateUploadedFile(files[0], "pdf");
    const doc = await loadPdfSafe(files[0].buffer, password);
    const form = doc.getForm();
    const fillValues = options.fieldValues && typeof options.fieldValues === "object" ? options.fieldValues : null;

    if (fillValues && Object.keys(fillValues).length > 0) {
      for (const [fieldName, val] of Object.entries(fillValues)) {
        try {
          const field: any = form.getField(fieldName);
          if (typeof field.setText === "function") field.setText(String(val ?? ""));
          else if (typeof field.check === "function") {
            if (val === true || String(val).toLowerCase() === "true") field.check();
            else field.uncheck();
          }
        } catch {
          // skip unknown field
        }
      }
      if (options.flattenAfterFill) form.flatten();
      return { kind: "binary", buffer: Buffer.from(await doc.save()), filename: `${baseStem}_filled_form.pdf`, contentType: "application/pdf" };
    }

    const fields = form.getFields().map((f: any) => ({
      name: f.getName(),
      type: f.constructor?.name || "Field",
      value: typeof f.getText === "function" ? f.getText() || "" : typeof f.isChecked === "function" ? String(f.isChecked()) : "",
    }));
    return { kind: "json", json: { filename: files[0].safeName, fieldCount: fields.length, fields }, filename: `${baseStem}_form_fields.json`, contentType: "application/json" };
  }

  // =========================================================================
  // SECTION 6: SECURITY
  // =========================================================================
  if (tool === "unlock") {
    if (!password) throw new Error("Enter the known PDF password to unlock this document.");
    return runBatchOrSingle(async (f) => {
      validateUploadedFile(f, "pdf");
      try {
        const doc = await PDFDocument.load(f.buffer, { password, ignoreEncryption: false });
        const clean = await PDFDocument.create();
        const copied = await clean.copyPages(doc, doc.getPageIndices());
        copied.forEach((p) => clean.addPage(p));
        if (doc.getTitle()) clean.setTitle(doc.getTitle()!);
        if (doc.getAuthor()) clean.setAuthor(doc.getAuthor()!);
        return { buffer: Buffer.from(await clean.save()), filename: `${path.parse(f.safeName).name}_unlocked.pdf`, contentType: "application/pdf" };
      } catch {
        // Fallback to Ghostscript password decryption
        const unlocked = await withTempDir(async (dir) => {
          const src = path.join(dir, "locked.pdf");
          const dst = path.join(dir, "unlocked.pdf");
          await fsp.writeFile(src, f.buffer);
          await runGhostscript(["-q", "-dNOPAUSE", "-dBATCH", "-dSAFER", "-sDEVICE=pdfwrite", `-sPDFPassword=${password}`, `-sOutputFile=${dst}`, src]);
          return await fsp.readFile(dst);
        });
        return { buffer: unlocked, filename: `${path.parse(f.safeName).name}_unlocked.pdf`, contentType: "application/pdf" };
      }
    }, "unlocked_pdfs_batch.zip");
  }

  if (tool === "protect") {
    const newPassword = String(options.newPassword || "");
    const ownerPassword = String(options.ownerPassword || newPassword);
    if (newPassword.length < 4) throw new Error("Set a protection password of at least 4 characters.");
    return runBatchOrSingle(async (f) => {
      validateUploadedFile(f, "pdf");
      const doc = await loadPdfSafe(f.buffer, password);
      doc.encrypt({
        algorithm: "AES-256",
        userPassword: newPassword,
        ownerPassword,
        permissions: {
          printing: options.allowPrint === false ? false : "highResolution",
          modifying: Boolean(options.allowModify),
          copying: Boolean(options.allowCopy),
          annotating: Boolean(options.allowAnnotate),
          fillingForms: options.allowForms !== false,
          contentAccessibility: true,
          documentAssembly: false,
        },
      });
      return {
        buffer: Buffer.from(await doc.save()),
        filename: `${path.parse(f.safeName).name}_protected_aes256.pdf`,
        contentType: "application/pdf",
        headers: { "X-Encryption": "AES-256" },
      };
    }, "protected_pdfs_batch.zip");
  }

  if (tool === "sign") {
    validateUploadedFile(files[0], "pdf");
    const pkcs12File = files.find((f, idx) => idx > 0 && /\.(p12|pfx)$/i.test(f.safeName));
    const { signedPdf, certificateInfo } = await signPdfCryptographically(files[0].buffer, {
      signerName: String(options.signerName || "Loveneet Suite Local Signer"),
      organization: String(options.organization || "Loveneet Suite Offline PKI"),
      reason: String(options.reason || "Digitally approved offline"),
      location: String(options.location || "Local Office Server"),
      pkcs12Buffer: pkcs12File?.buffer,
      pkcs12Password: String(options.certPassword || ""),
      visualStamp: options.visualStamp !== false,
      pageNumber: Number.parseInt(String(options.pageNumber || "1"), 10) || 1,
    });
    return {
      kind: "binary",
      buffer: signedPdf,
      filename: `${baseStem}_signed.pdf`,
      contentType: "application/pdf",
      headers: {
        "X-Signature-Fingerprint": certificateInfo.fingerprintSha256,
        "X-Signature-Signer": certificateInfo.commonName,
      },
    };
  }

  if (tool === "redact") {
    validateUploadedFile(files[0], "pdf");
    const terms = String(options.text || "")
      .split(/[\n,;]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (!terms.length) throw new Error("Enter at least one exact word or phrase to permanently redact.");

    // 1. Locate exact bounding boxes on every page via pdfjs-dist
    const pages = await extractPdfPages(files[0].buffer, password);
    const redactMap = new Map<number, Array<{ x: number; y: number; width: number; height: number }>>();
    let totalMatches = 0;

    for (const page of pages) {
      const boxes: Array<{ x: number; y: number; width: number; height: number }> = [];
      for (const line of page.lines) {
        const lineLower = line.text.toLowerCase();
        for (const term of terms) {
          const tLower = term.toLowerCase();
          if (!lineLower.includes(tLower)) continue;

          // Match individual items or whole matched span on line
          let matchedItem = false;
          for (const item of line.items) {
            if (item.str.toLowerCase().includes(tLower) || tLower.includes(item.str.toLowerCase().trim())) {
              if (item.str.trim().length >= 2 || item.str.toLowerCase().includes(tLower)) {
                boxes.push({
                  x: Math.max(0, item.x - 2),
                  y: Math.max(0, item.y - 3),
                  width: item.width + 6,
                  height: Math.max(12, item.height + 6),
                });
                matchedItem = true;
              }
            }
          }
          if (!matchedItem && line.items.length) {
            const minX = Math.min(...line.items.map((i) => i.x));
            const maxX = Math.max(...line.items.map((i) => i.x + i.width));
            const maxH = Math.max(...line.items.map((i) => i.height), 12);
            boxes.push({ x: Math.max(0, minX - 2), y: Math.max(0, line.y - 3), width: maxX - minX + 6, height: maxH + 6 });
          }
          totalMatches += 1;
        }
      }
      if (boxes.length) redactMap.set(page.pageNumber, boxes);
    }

    if (!totalMatches) {
      throw new Error("No matching text was found to redact. For scanned PDFs, run OCR first.");
    }

    // 2. Permanently burn redaction masks into rasterized 200-DPI pages so ZERO underlying redacted text remains
    const dpi = 200;
    const scale = dpi / 72;
    const affectedIndices = [...redactMap.keys()].map((pno) => pno - 1);
    const rendered = await renderPdfPagesViaGs(files[0].buffer, "png", dpi, affectedIndices, password);

    const srcDoc = await loadPdfSafe(files[0].buffer, password);
    const outDoc = await PDFDocument.create();
    const renderedByPage = new Map(rendered.map((r) => [r.pageNumber, r.buffer]));

    for (let i = 0; i < srcDoc.getPageCount(); i++) {
      const pno = i + 1;
      const boxes = redactMap.get(pno);
      const pageMeta = pages[i];
      if (!boxes || !renderedByPage.has(pno)) {
        const [copied] = await outDoc.copyPages(srcDoc, [i]);
        outDoc.addPage(copied);
      } else {
        const pngBuf = renderedByPage.get(pno)!;
        const imgMeta = await sharp(pngBuf).metadata();
        const imgW = imgMeta.width || Math.round(pageMeta.width * scale);
        const imgH = imgMeta.height || Math.round(pageMeta.height * scale);

        const rectsSvg = boxes
          .map((b) => {
            const rx = Math.max(0, Math.floor(b.x * scale));
            const rw = Math.min(imgW - rx, Math.ceil(b.width * scale));
            const rh = Math.ceil(b.height * scale);
            const ry = Math.max(0, Math.floor(imgH - (b.y + b.height) * scale));
            return `<rect x="${rx}" y="${ry}" width="${Math.max(4, rw)}" height="${Math.max(4, rh)}" fill="#000000"/>`;
          })
          .join("");

        const overlaySvg = Buffer.from(`<svg width="${imgW}" height="${imgH}" xmlns="http://www.w3.org/2000/svg">${rectsSvg}</svg>`);
        const burnedPng = await sharp(pngBuf)
          .composite([{ input: overlaySvg, top: 0, left: 0 }])
          .png()
          .toBuffer();

        const embedded = await outDoc.embedPng(burnedPng);
        const newPage = outDoc.addPage([pageMeta.width, pageMeta.height]);
        newPage.drawImage(embedded, { x: 0, y: 0, width: pageMeta.width, height: pageMeta.height });
      }
    }

    return {
      kind: "binary",
      buffer: Buffer.from(await outDoc.save()),
      filename: `${baseStem}_permanently_redacted.pdf`,
      contentType: "application/pdf",
      headers: { "X-Redacted-Matches": String(totalMatches) },
    };
  }

  if (tool === "compare" || tool === "contract-compare") {
    if (files.length < 2) throw new Error("Upload two PDF documents to compare.");
    validateUploadedFile(files[0], "pdf");
    validateUploadedFile(files[1], "pdf");
    const [pagesA, pagesB] = await Promise.all([
      extractPdfPages(files[0].buffer, password),
      extractPdfPages(files[1].buffer, password),
    ]);
    const comparison = compareContractsOffline(pagesA, files[0].safeName, pagesB, files[1].safeName);
    if (options.returnJson !== false) {
      return { kind: "json", json: comparison, filename: `${baseStem}_comparison.json`, contentType: "application/json" };
    }
    const lines = [
      "LOVENEET SUITE OFFLINE DOCUMENT COMPARISON",
      `File A: ${comparison.fileA.name} (${comparison.fileA.pageCount} pages)`,
      `File B: ${comparison.fileB.name} (${comparison.fileB.pageCount} pages)`,
      `Similarity: ${comparison.similarityPercent}%`,
      "",
      `--- REMOVED CLAUSES (${comparison.summary.removedCount}) ---`,
      ...comparison.removedClauses.map((c) => `[Page ${c.page}] - ${c.text}`),
      "",
      `--- ADDED CLAUSES (${comparison.summary.addedCount}) ---`,
      ...comparison.addedClauses.map((c) => `[Page ${c.page}] + ${c.text}`),
    ];
    return { kind: "binary", buffer: Buffer.from(lines.join("\n"), "utf-8"), filename: `${baseStem}_comparison.txt`, contentType: "text/plain; charset=utf-8" };
  }

  // =========================================================================
  // SECTION 7: PDF INTELLIGENCE (100% OFFLINE)
  // =========================================================================
  const localAi: LocalAiConfig | undefined = options.localAiEndpoint
    ? { endpointUrl: String(options.localAiEndpoint), model: String(options.localAiModel || "") }
    : undefined;

  if (tool === "ai-summarizer") {
    validateUploadedFile(files[0], "pdf");
    const pages = await extractPdfPages(files[0].buffer, password);
    const summary = await summarizePdfOffline(pages, localAi);
    return { kind: "json", json: summary, filename: `${baseStem}_summary.json`, contentType: "application/json" };
  }

  if (tool === "pdf-qa") {
    validateUploadedFile(files[0], "pdf");
    const question = String(options.question || "").trim();
    const pages = await extractPdfPages(files[0].buffer, password);
    const answer = await answerPdfQuestionOffline(pages, question, localAi);
    return { kind: "json", json: answer, filename: `${baseStem}_qa.json`, contentType: "application/json" };
  }

  if (tool === "translate") {
    validateUploadedFile(files[0], "pdf");
    const targetLang = String(options.targetLanguage || "Spanish").trim();
    const pages = await extractPdfPages(files[0].buffer, password);
    const translated = await translatePdfOffline(pages, targetLang, localAi);
    return { kind: "json", json: translated, filename: `${baseStem}_translated.json`, contentType: "application/json" };
  }

  if (tool === "invoice-extract") {
    validateUploadedFile(files[0], "pdf");
    const pages = await extractPdfPages(files[0].buffer, password);
    const data = extractInvoiceData(pages);
    if (options.exportFormat === "xlsx") {
      const wb = new ExcelJS.Workbook();
      const ws1 = wb.addWorksheet("Invoice_Summary");
      ws1.addRow(["Field", "Extracted Value", "Source Page", "Verification Snippet"]);
      ws1.getRow(1).font = { bold: true };
      Object.entries(data.fields).forEach(([k, v]: any) => {
        ws1.addRow([k, v.value || "", v.sourcePage || "", v.verificationSnippet || ""]);
      });
      const ws2 = wb.addWorksheet("Line_Items");
      ws2.addRow(["Page", "Description", "Quantity", "Unit Price", "Amount", "Source Line"]);
      ws2.getRow(1).font = { bold: true };
      data.lineItems.forEach((li) => ws2.addRow([li.page, li.description, li.quantity, li.unitPrice, li.amount, li.rawLine]));
      const buf = Buffer.from(await wb.xlsx.writeBuffer());
      return { kind: "binary", buffer: buf, filename: `${baseStem}_invoice.xlsx`, contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
    }
    return { kind: "json", json: data, filename: `${baseStem}_invoice.json`, contentType: "application/json" };
  }

  if (tool === "bank-statement-extract") {
    validateUploadedFile(files[0], "pdf");
    const pages = await extractPdfPages(files[0].buffer, password);
    const data = extractBankStatementData(pages);
    if (options.exportFormat === "xlsx") {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet("Transactions");
      ws.addRow(["Page", "Date", "Description", "Debit", "Credit", "Balance", "Verification Source"]);
      ws.getRow(1).font = { bold: true };
      data.transactions.forEach((t) => ws.addRow([t.page, t.date, t.description, t.debit, t.credit, t.balance, t.verificationSnippet]));
      const buf = Buffer.from(await wb.xlsx.writeBuffer());
      return { kind: "binary", buffer: buf, filename: `${baseStem}_statement.xlsx`, contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
    }
    return { kind: "json", json: data, filename: `${baseStem}_bank_statement.json`, contentType: "application/json" };
  }

  throw new Error(`Unsupported PDF Studio tool: "${tool}".`);
}
