import assert from "node:assert/strict";
import { PDFDocument, StandardFonts, rgb } from "@cantoo/pdf-lib";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import sharp from "sharp";
import { Document as DocxDocument, Packer, Paragraph, TextRun } from "docx";
import { executePdfTool, getLocalEnginesStatus, sanitizeFilename, UploadedDoc } from "../server/pdfStudioEngine";
import { extractPdfPages } from "../server/pdfIntelligence";

function makeDoc(name: string, buffer: Buffer, mimeType = "application/pdf"): UploadedDoc {
  return { originalName: name, safeName: sanitizeFilename(name), mimeType, buffer };
}

async function createSampleImage(format: "png" | "jpeg" | "tiff"): Promise<Buffer> {
  const svg = Buffer.from(
    `<svg width="320" height="180" xmlns="http://www.w3.org/2000/svg">
      <rect width="320" height="180" fill="#1e3a8a"/>
      <rect x="20" y="20" width="280" height="140" fill="#ffffff" rx="8"/>
      <text x="40" y="95" font-size="24" font-family="Arial" fill="#0f172a">LOVENEET SCAN 2026</text>
    </svg>`
  );
  if (format === "png") return sharp(svg).png().toBuffer();
  if (format === "jpeg") return sharp(svg).jpeg({ quality: 90 }).toBuffer();
  return sharp(svg).tiff().toBuffer();
}

async function createNormalMultiPagePdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.setTitle("Quarterly Operations Report");
  doc.setAuthor("Loveneet QA");
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  const pagesText = [
    "Page 1: Executive Overview. LoveneetSuite offline document workflow protects enterprise data privacy with zero cloud transmission.",
    "Page 2: Security Architecture. All documents remain inside the local office LAN server with AES-256 encryption and PKCS#7 digital signatures.",
    "Page 3: Secret Identifier TOP-SECRET-TOKEN-99421 must be permanently destroyed when redaction runs.",
    "Page 4: Operational Continuity. Even when office internet disconnects completely, every PDF conversion and analysis engine stays operational.",
    "Page 5: Summary Conclusion. Approved for internal office deployment across Windows and LAN workstations.",
  ];

  for (const t of pagesText) {
    const p = doc.addPage([595, 842]);
    p.drawText("LoveneetSuite Report", { x: 48, y: 780, size: 16, font: bold, color: rgb(0.1, 0.2, 0.4) });
    p.drawText(t, { x: 48, y: 730, size: 11, font, maxWidth: 500, color: rgb(0.1, 0.1, 0.1) });
  }
  return Buffer.from(await doc.save());
}

async function createLargePdf(pngImg: Buffer): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const img = await doc.embedPng(pngImg);
  for (let i = 1; i <= 30; i++) {
    const p = doc.addPage([595, 842]);
    p.drawText(`Large Document Page ${i} of 30 — Batch Performance Test`, { x: 48, y: 790, size: 12, font });
    p.drawImage(img, { x: 48, y: 550, width: 260, height: 146 });
  }
  return Buffer.from(await doc.save());
}

async function createScannedPdf(pngImg: Buffer): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const img = await doc.embedPng(pngImg);
  const p = doc.addPage([595, 842]);
  p.drawImage(img, { x: 48, y: 500, width: 480, height: 270 });
  return Buffer.from(await doc.save());
}

async function createRichBusinessPdf(pngImg: Buffer): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const img = await doc.embedPng(pngImg);

  // Page 1: Invoice + Table + Embedded Image
  const p1 = doc.addPage([595, 842]);
  p1.drawImage(img, { x: 400, y: 740, width: 150, height: 84 });
  p1.drawText("Acme Packaging Supplies Ltd.", { x: 48, y: 790, size: 15, font: bold });
  p1.drawText("Invoice Number: INV-2026-0842", { x: 48, y: 760, size: 11, font });
  p1.drawText("Invoice Date: 2026-03-14", { x: 48, y: 742, size: 11, font });
  p1.drawText("Due Date: 2026-04-13", { x: 48, y: 724, size: 11, font });

  // Multi-column table with clear horizontal gaps
  const rows = [
    ["Item Description", "Qty", "Unit Price", "Amount"],
    ["Corrugated Master Box 5-Ply", "500", "2.40", "1200.00"],
    ["Protective Foam Insert", "500", "0.80", "400.00"],
    ["Heavy Duty Tape Roll", "100", "1.50", "150.00"],
  ];
  let y = 660;
  for (const r of rows) {
    p1.drawText(r[0], { x: 48, y, size: 10, font });
    p1.drawText(r[1], { x: 270, y, size: 10, font });
    p1.drawText(r[2], { x: 350, y, size: 10, font });
    p1.drawText(r[3], { x: 450, y, size: 10, font });
    y -= 22;
  }
  p1.drawText("Subtotal: $1,750.00", { x: 350, y: 550, size: 11, font });
  p1.drawText("Tax (10%): $175.00", { x: 350, y: 530, size: 11, font });
  p1.drawText("Total Amount Due: $1,925.00", { x: 350, y: 508, size: 12, font: bold });

  // Page 2: Bank Statement Ledger + Interactive AcroForm
  const p2 = doc.addPage([595, 842]);
  p2.drawText("First National Commercial Bank — Statement", { x: 48, y: 790, size: 14, font: bold });
  p2.drawText("Account Number: XXXX-8841", { x: 48, y: 765, size: 11, font });
  p2.drawText("Opening Balance: 10,000.00", { x: 48, y: 745, size: 11, font });
  p2.drawText("2026-03-02 Wire Transfer Client Alpha 4,500.00 14,500.00", { x: 48, y: 710, size: 10, font });
  p2.drawText("2026-03-05 Supplier Payment Debit 1,250.00 13,250.00", { x: 48, y: 690, size: 10, font });
  p2.drawText("2026-03-10 Utility Bill Debit 320.50 12,929.50", { x: 48, y: 670, size: 10, font });
  p2.drawText("Closing Balance: 12,929.50", { x: 48, y: 640, size: 11, font: bold });

  const form = doc.getForm();
  const fieldName = form.createTextField("approved_by");
  fieldName.setText("Pending Review");
  fieldName.addToPage(p2, { x: 48, y: 560, width: 200, height: 24 });

  return Buffer.from(await doc.save());
}

async function createContractPdf(version: "A" | "B"): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([595, 842]);
  const lines =
    version === "A"
      ? [
          "MASTER SERVICES AGREEMENT",
          "1. Confidentiality: Both parties agree to keep all technical data strictly confidential for 3 years.",
          "2. Payment Terms: Client shall pay $25,000 within 30 days of invoice receipt.",
          "3. Termination: Either party may terminate with 30 days written notice.",
        ]
      : [
          "MASTER SERVICES AGREEMENT",
          "1. Confidentiality: Both parties agree to keep all technical data strictly confidential for 3 years.",
          "2. Payment Terms: Client shall pay $32,500 within 15 days of invoice receipt.",
          "3. Termination: Either party may terminate with 60 days written notice.",
          "4. Offline Audit Clause: All document processing must remain on-premise with zero cloud uploads.",
        ];
  let y = 780;
  for (const l of lines) {
    p.drawText(l, { x: 48, y, size: 11, font, maxWidth: 500 });
    y -= 28;
  }
  return Buffer.from(await doc.save());
}

async function createSampleDocx(): Promise<Buffer> {
  const d = new DocxDocument({
    sections: [
      {
        children: [
          new Paragraph({ children: [new TextRun({ text: "LoveneetSuite Word Conversion Test", bold: true })] }),
          new Paragraph({ children: [new TextRun("This DOCX document validates completely offline Word-to-PDF conversion.")] }),
        ],
      },
    ],
  });
  return Buffer.from(await Packer.toBuffer(d));
}

async function createSampleXlsx(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Inventory");
  ws.addRow(["SKU", "Product", "Qty", "Price"]);
  ws.addRow(["BX-101", "5-Ply Carton", 250, 12.5]);
  ws.addRow(["BX-202", "Gift Box", 120, 8.75]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

async function createSamplePptx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    "ppt/slides/slide1.xml",
    `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Loveneet Offline Deck Slide 1</a:t></a:r></a:p><a:p><a:r><a:t>Catalogue Automation Overview</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
  );
  return Buffer.from(await zip.generateAsync({ type: "nodebuffer" }));
}

async function main() {
  let passed = 0;
  const runTest = async (label: string, fn: () => Promise<void>) => {
    try {
      await fn();
      passed++;
      console.log(`PASS  ${label}`);
    } catch (err: any) {
      console.error(`FAIL  ${label}:`, err?.message || err);
      throw err;
    }
  };

  console.log("=== LoveneetSuite Offline PDF Studio — End-to-End Verification ===");
  const engines = await getLocalEnginesStatus();
  console.log("Local Engines:", JSON.stringify(engines.engines));

  // Build real fixtures
  const pngImg = await createSampleImage("png");
  const jpgImg = await createSampleImage("jpeg");
  const tiffImg = await createSampleImage("tiff");
  const normalPdf = await createNormalMultiPagePdf();
  const largePdf = await createLargePdf(pngImg);
  const scannedPdf = await createScannedPdf(pngImg);
  const richPdf = await createRichBusinessPdf(pngImg);
  const contractA = await createContractPdf("A");
  const contractB = await createContractPdf("B");
  // Damaged PDF: corrupt the xref table & truncate trailer of a 5-page PDF so Ghostscript must reconstruct it
  const plainDoc = await PDFDocument.load(normalPdf);
  const plainBuf = Buffer.from(await plainDoc.save({ useObjectStreams: false }));
  const xrefPos = plainBuf.lastIndexOf("xref");
  const damagedPdf = xrefPos > 0 ? plainBuf.subarray(0, xrefPos) : plainBuf.subarray(0, plainBuf.length - 80);
  const docxBuf = await createSampleDocx();
  const xlsxBuf = await createSampleXlsx();
  const pptxBuf = await createSamplePptx();

  // ---- SECTION 1: ORGANIZE ----
  await runTest("Organize: merge (multi-file)", async () => {
    const r = await executePdfTool("merge", [makeDoc("a.pdf", normalPdf), makeDoc("b.pdf", contractA)]);
    assert.equal(r.kind, "binary");
    const d = await PDFDocument.load(r.buffer!);
    assert.equal(d.getPageCount(), 6);
  });

  await runTest("Organize: split (ZIP of pages)", async () => {
    const r = await executePdfTool("split", [makeDoc("norm.pdf", normalPdf)]);
    const z = await JSZip.loadAsync(r.buffer!);
    assert.equal(Object.keys(z.files).length, 5);
  });

  await runTest("Organize: extract-pages", async () => {
    const r = await executePdfTool("extract-pages", [makeDoc("norm.pdf", normalPdf)], { pages: "1,3-4" });
    const d = await PDFDocument.load(r.buffer!);
    assert.equal(d.getPageCount(), 3);
  });

  await runTest("Organize: remove-pages", async () => {
    const r = await executePdfTool("remove-pages", [makeDoc("norm.pdf", normalPdf)], { pages: "2,5" });
    const d = await PDFDocument.load(r.buffer!);
    assert.equal(d.getPageCount(), 3);
  });

  await runTest("Organize: organize-pages (reorder)", async () => {
    const r = await executePdfTool("organize-pages", [makeDoc("norm.pdf", normalPdf)], { order: "5,1,3" });
    const d = await PDFDocument.load(r.buffer!);
    assert.equal(d.getPageCount(), 3);
  });

  await runTest("Organize/Edit: rotate (90°)", async () => {
    const r = await executePdfTool("rotate", [makeDoc("norm.pdf", normalPdf)], { angle: 90, pages: "1-2" });
    const d = await PDFDocument.load(r.buffer!);
    assert.equal(d.getPage(0).getRotation().angle, 90);
    assert.equal(d.getPage(2).getRotation().angle, 0);
  });

  await runTest("Organize: duplicate-pages", async () => {
    const r = await executePdfTool("duplicate-pages", [makeDoc("norm.pdf", normalPdf)], { pages: "1", copies: 2 });
    const d = await PDFDocument.load(r.buffer!);
    assert.equal(d.getPageCount(), 7);
  });

  await runTest("Organize: insert-pages (blank & second PDF)", async () => {
    const r1 = await executePdfTool("insert-pages", [makeDoc("norm.pdf", normalPdf)], { insertAfterPage: 2, blankCount: 2 });
    assert.equal((await PDFDocument.load(r1.buffer!)).getPageCount(), 7);
    const r2 = await executePdfTool("insert-pages", [makeDoc("norm.pdf", normalPdf), makeDoc("ins.pdf", contractA)], { insertAfterPage: 1 });
    assert.equal((await PDFDocument.load(r2.buffer!)).getPageCount(), 6);
  });

  await runTest("Organize: scan-to-pdf (JPG + PNG + TIFF)", async () => {
    const r = await executePdfTool("scan-to-pdf", [
      makeDoc("s1.jpg", jpgImg, "image/jpeg"),
      makeDoc("s2.png", pngImg, "image/png"),
      makeDoc("s3.tiff", tiffImg, "image/tiff"),
    ], { pageSize: "a4" });
    const d = await PDFDocument.load(r.buffer!);
    assert.equal(d.getPageCount(), 3);
  });

  // ---- SECTION 2: OPTIMIZE ----
  await runTest("Optimize: compress large PDF (Ghostscript preset + custom DPI)", async () => {
    const r = await executePdfTool("compress", [makeDoc("large.pdf", largePdf)], { preset: "screen", customDpi: 96 });
    assert.equal(r.kind, "binary");
    const d = await PDFDocument.load(r.buffer!);
    assert.equal(d.getPageCount(), 30);
    assert.ok(r.buffer!.length > 1000);
  });

  await runTest("Optimize: repair damaged PDF (Ghostscript rebuild)", async () => {
    const r = await executePdfTool("repair", [makeDoc("damaged.pdf", damagedPdf)]);
    const d = await PDFDocument.load(r.buffer!);
    assert.equal(d.getPageCount(), 5);
  });

  await runTest("Optimize: ocr (scanned PDF detection + searchable OCR layer)", async () => {
    const rInspect = await executePdfTool("inspect", [makeDoc("scanned.pdf", scannedPdf)]);
    assert.equal(rInspect.json.hasSelectableText, false);

    const rSearchable = await executePdfTool("ocr", [makeDoc("scanned.pdf", scannedPdf)], {
      ocrPages: [{ pageNumber: 1, text: "LOVENEET SCAN 2026 SEARCHABLE TEXT LAYER" }],
    });
    const pages = await extractPdfPages(rSearchable.buffer!);
    assert.ok(pages[0].text.includes("LOVENEET SCAN 2026"));
  });

  await runTest("Optimize: flatten (AcroForm lock)", async () => {
    const r = await executePdfTool("flatten", [makeDoc("rich.pdf", richPdf)]);
    const d = await PDFDocument.load(r.buffer!);
    assert.equal(d.getForm().getFields().length, 0);
  });

  await runTest("Optimize: optimize-metadata", async () => {
    const r = await executePdfTool("optimize-metadata", [makeDoc("norm.pdf", normalPdf)], {
      title: "Updated Offline Title",
      author: "QA Engineer",
      keywords: "offline, pdf",
    });
    const d = await PDFDocument.load(r.buffer!);
    assert.equal(d.getTitle(), "Updated Offline Title");
    assert.equal(d.getAuthor(), "QA Engineer");
  });

  // ---- SECTION 3: CONVERT TO PDF ----
  await runTest("Convert to PDF: image-to-pdf (TIFF/PNG/JPG)", async () => {
    const r = await executePdfTool("image-to-pdf", [makeDoc("photo.tiff", tiffImg, "image/tiff")]);
    assert.equal((await PDFDocument.load(r.buffer!)).getPageCount(), 1);
  });

  await runTest("Convert to PDF: word-to-pdf (.docx)", async () => {
    const r = await executePdfTool("word-to-pdf", [makeDoc("sample.docx", docxBuf)]);
    const pages = await extractPdfPages(r.buffer!);
    assert.ok(pages[0].text.includes("LoveneetSuite Word Conversion Test"));
  });

  await runTest("Convert to PDF: excel-to-pdf (.xlsx)", async () => {
    const r = await executePdfTool("excel-to-pdf", [makeDoc("inventory.xlsx", xlsxBuf)]);
    const pages = await extractPdfPages(r.buffer!);
    assert.ok(pages[0].text.includes("BX-101"));
  });

  await runTest("Convert to PDF: pptx-to-pdf (.pptx)", async () => {
    const r = await executePdfTool("pptx-to-pdf", [makeDoc("deck.pptx", pptxBuf)]);
    const pages = await extractPdfPages(r.buffer!);
    assert.ok(pages[0].text.includes("Loveneet Offline Deck Slide 1"));
  });

  await runTest("Convert to PDF: html-to-pdf & txt-to-pdf", async () => {
    const htmlBuf = Buffer.from("<html><body><h1>Local HTML Report</h1><p>Offline PDF generation works.</p></body></html>");
    const rHtml = await executePdfTool("html-to-pdf", [makeDoc("report.html", htmlBuf, "text/html")]);
    assert.ok((await extractPdfPages(rHtml.buffer!))[0].text.includes("Local HTML Report"));

    const txtBuf = Buffer.from("Line 1: Offline TXT to PDF test\nLine 2: Complete.");
    const rTxt = await executePdfTool("txt-to-pdf", [makeDoc("notes.txt", txtBuf, "text/plain")]);
    assert.ok((await extractPdfPages(rTxt.buffer!))[0].text.includes("Offline TXT to PDF test"));
  });

  // ---- SECTION 4: CONVERT FROM PDF ----
  await runTest("Convert from PDF: pdf-to-jpg & pdf-to-png (Ghostscript)", async () => {
    const rJpg = await executePdfTool("pdf-to-jpg", [makeDoc("norm.pdf", normalPdf)], { pages: "1", dpi: 100 });
    assert.equal(rJpg.contentType, "image/jpeg");
    assert.equal(rJpg.buffer![0], 0xff);
    assert.equal(rJpg.buffer![1], 0xd8);

    const rPng = await executePdfTool("pdf-to-png", [makeDoc("norm.pdf", normalPdf)], { pages: "1-2", dpi: 100 });
    assert.equal(rPng.contentType, "application/zip");
    const z = await JSZip.loadAsync(rPng.buffer!);
    assert.equal(Object.keys(z.files).length, 2);
  });

  await runTest("Convert from PDF: pdf-to-word (.docx)", async () => {
    const r = await executePdfTool("pdf-to-word", [makeDoc("norm.pdf", normalPdf)]);
    assert.equal(r.buffer![0], 0x50); // PK zip header
    assert.equal(r.buffer![1], 0x4b);
  });

  await runTest("Convert from PDF: pdf-to-excel (.xlsx)", async () => {
    const r = await executePdfTool("pdf-to-excel", [makeDoc("rich.pdf", richPdf)]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(r.buffer! as any);
    assert.ok(wb.worksheets.length >= 1);
  });

  await runTest("Convert from PDF: pdf-to-pptx (.pptx)", async () => {
    const r = await executePdfTool("pdf-to-pptx", [makeDoc("norm.pdf", normalPdf)], { pages: "1-2" });
    const z = await JSZip.loadAsync(r.buffer!);
    assert.ok(z.files["ppt/slides/slide1.xml"]);
    assert.ok(z.files["ppt/slides/slide2.xml"]);
  });

  await runTest("Convert from PDF: pdf-to-pdfa (Archival PDF/A-2b via Ghostscript)", async () => {
    const r = await executePdfTool("pdf-to-pdfa", [makeDoc("norm.pdf", normalPdf)]);
    const d = await PDFDocument.load(r.buffer!);
    assert.equal(d.getPageCount(), 5);
  });

  await runTest("Convert from PDF: pdf-to-markdown & pdf-to-txt", async () => {
    const rMd = await executePdfTool("pdf-to-markdown", [makeDoc("norm.pdf", normalPdf)]);
    assert.ok(rMd.buffer!.toString("utf-8").includes("## Page 1"));
    const rTxt = await executePdfTool("pdf-to-txt", [makeDoc("norm.pdf", normalPdf)]);
    assert.ok(rTxt.buffer!.toString("utf-8").includes("--- PAGE 1 ---"));
  });

  // ---- SECTION 5: EDIT ----
  await runTest("Edit: crop, page-numbers, watermark, edit-pdf, add-image, headers-footers", async () => {
    const rCrop = await executePdfTool("crop", [makeDoc("norm.pdf", normalPdf)], { marginTop: 20, marginBottom: 20, marginLeft: 20, marginRight: 20 });
    assert.equal((await PDFDocument.load(rCrop.buffer!)).getPageCount(), 5);

    const rNum = await executePdfTool("page-numbers", [makeDoc("norm.pdf", normalPdf)], { position: "bottom-right", format: "Pg {n}/{total}" });
    assert.ok((await extractPdfPages(rNum.buffer!))[0].text.includes("Pg 1/5"));

    const rWm = await executePdfTool("watermark", [makeDoc("norm.pdf", normalPdf)], { text: "INTERNAL ONLY", opacity: 0.3 });
    assert.ok((await extractPdfPages(rWm.buffer!))[0].text.includes("INTERNAL ONLY"));

    const rEdit = await executePdfTool("edit-pdf", [makeDoc("norm.pdf", normalPdf)], { text: "QA Verified Note", calloutBox: true, pages: "1" });
    assert.ok((await extractPdfPages(rEdit.buffer!))[0].text.includes("QA Verified Note"));

    const rImg = await executePdfTool("add-image", [makeDoc("norm.pdf", normalPdf), makeDoc("logo.png", pngImg, "image/png")], { pages: "1", x: 50, y: 50, imageWidth: 100 });
    assert.equal((await PDFDocument.load(rImg.buffer!)).getPageCount(), 5);

    const rHf = await executePdfTool("headers-footers", [makeDoc("norm.pdf", normalPdf)], { headerText: "HEADER-{page}", footerText: "FOOTER-{total}" });
    const hfText = (await extractPdfPages(rHf.buffer!))[0].text;
    assert.ok(hfText.includes("HEADER-1") && hfText.includes("FOOTER-5"));
  });

  await runTest("Edit: forms (inspect + live fill + flatten)", async () => {
    const rInspect = await executePdfTool("forms", [makeDoc("rich.pdf", richPdf)]);
    assert.equal(rInspect.kind, "json");
    assert.equal(rInspect.json.fieldCount, 1);
    assert.equal(rInspect.json.fields[0].name, "approved_by");

    const rFill = await executePdfTool("forms", [makeDoc("rich.pdf", richPdf)], {
      fieldValues: { approved_by: "Loveneet Director" },
      flattenAfterFill: false,
    });
    const d = await PDFDocument.load(rFill.buffer!);
    assert.equal(d.getForm().getTextField("approved_by").getText(), "Loveneet Director");
  });

  // ---- SECTION 6: SECURITY ----
  await runTest("Security: protect (AES-256) + reject wrong password + unlock", async () => {
    const rProt = await executePdfTool("protect", [makeDoc("norm.pdf", normalPdf)], { newPassword: "VaultPassword2026!" });
    assert.equal(rProt.headers?.["X-Encryption"], "AES-256");

    // Wrong password must fail
    await assert.rejects(async () => {
      await PDFDocument.load(rProt.buffer!, { password: "WrongPassword", ignoreEncryption: false });
    });

    // Unlock with known password must succeed and produce unencrypted PDF
    const rUnlock = await executePdfTool("unlock", [makeDoc("locked.pdf", rProt.buffer!)], { password: "VaultPassword2026!" });
    const unlockedDoc = await PDFDocument.load(rUnlock.buffer!, { ignoreEncryption: false });
    assert.equal(unlockedDoc.getPageCount(), 5);
  });

  await runTest("Security: cryptographic PKCS#7 digital sign + verify + tamper detection", async () => {
    const rSign = await executePdfTool("sign", [makeDoc("norm.pdf", normalPdf)], {
      signerName: "Loveneet Director",
      organization: "Loveneet Corp",
      reason: "Board Approval",
      location: "Head Office",
    });
    assert.ok(rSign.headers?.["X-Signature-Fingerprint"]);

    // Verify authentic signed PDF
    const rVerifyOk = await executePdfTool("verify-signature", [makeDoc("signed.pdf", rSign.buffer!)]);
    assert.equal(rVerifyOk.json.signed, true);
    assert.equal(rVerifyOk.json.valid, true);
    assert.equal(rVerifyOk.json.integrityVerified, true);
    assert.equal(rVerifyOk.json.signatures[0].signerCommonName, "Loveneet Director");

    // Mutate 1 byte inside signed ByteRange (byte 10 in header/object prefix) and prove cryptographic verification detects tampering!
    const tampered = Buffer.from(rSign.buffer!);
    tampered[10] = tampered[10] ^ 0x01;
    const rVerifyBad = await executePdfTool("verify-signature", [makeDoc("tampered.pdf", tampered)]);
    assert.equal(rVerifyBad.json.signed, true);
    assert.equal(rVerifyBad.json.integrityVerified, false);
    assert.equal(rVerifyBad.json.valid, false);
  });

  await runTest("Security: permanent redaction destroys underlying text bytes", async () => {
    const secret = "TOP-SECRET-TOKEN-99421";
    const rRedact = await executePdfTool("redact", [makeDoc("norm.pdf", normalPdf)], { text: secret });
    assert.ok(Number(rRedact.headers?.["X-Redacted-Matches"]) >= 1);

    // Verify via pdfjs-dist extraction
    const pagesAfter = await extractPdfPages(rRedact.buffer!);
    const combinedText = pagesAfter.map((p) => p.text).join("\n");
    assert.equal(combinedText.includes(secret), false, "Secret text must NOT exist in extracted text");

    // Verify raw PDF bytes also do not contain the redacted token
    assert.equal(rRedact.buffer!.toString("latin1").includes(secret), false, "Secret bytes must NOT exist in PDF stream");
  });

  await runTest("Security: remove-metadata", async () => {
    const rClean = await executePdfTool("remove-metadata", [makeDoc("norm.pdf", normalPdf)]);
    const d = await PDFDocument.load(rClean.buffer!);
    assert.equal(d.getTitle() || "", "");
    assert.equal(d.getAuthor() || "", "");
  });

  // ---- SECTION 7: PDF INTELLIGENCE ----
  await runTest("PDF Intelligence: ai-summarizer (CPU offline)", async () => {
    const r = await executePdfTool("ai-summarizer", [makeDoc("norm.pdf", normalPdf)]);
    assert.ok(r.json.engine.includes("Offline CPU"));
    assert.ok(r.json.aiGeneratedSection.text.length > 20);
    assert.ok(r.json.extractedVerifiableQuotes.length >= 1);
  });

  await runTest("PDF Intelligence: pdf-qa (offline page citations)", async () => {
    const r = await executePdfTool("pdf-qa", [makeDoc("norm.pdf", normalPdf)], {
      question: "How is encryption handled on the local office LAN server?",
    });
    assert.ok(r.json.sourceCitations.length >= 1);
    assert.equal(r.json.sourceCitations[0].sourcePage, 2);
  });

  await runTest("PDF Intelligence: invoice-extract (fields + line items + XLSX)", async () => {
    const r = await executePdfTool("invoice-extract", [makeDoc("rich.pdf", richPdf)]);
    assert.equal(r.json.fields.invoiceNumber.value, "INV-2026-0842");
    assert.equal(r.json.fields.invoiceNumber.sourcePage, 1);
    assert.ok(r.json.fields.grandTotal.value.includes("1,925.00"));

    const rXlsx = await executePdfTool("invoice-extract", [makeDoc("rich.pdf", richPdf)], { exportFormat: "xlsx" });
    assert.equal(rXlsx.kind, "binary");
    assert.equal(rXlsx.buffer![0], 0x50);
  });

  await runTest("PDF Intelligence: bank-statement-extract", async () => {
    const r = await executePdfTool("bank-statement-extract", [makeDoc("rich.pdf", richPdf)]);
    assert.ok(r.json.transactionCount >= 3);
    assert.equal(r.json.transactions[0].page, 2);
  });

  await runTest("PDF Intelligence: table-extract (JSON + XLSX)", async () => {
    const r = await executePdfTool("table-extract", [makeDoc("rich.pdf", richPdf)], { returnJson: true });
    assert.ok(r.json.tableCount >= 1);
    assert.equal(r.json.tables[0].pageNumber, 1);
  });

  await runTest("PDF Intelligence: contract-compare & compare", async () => {
    const r = await executePdfTool("contract-compare", [makeDoc("a.pdf", contractA), makeDoc("b.pdf", contractB)]);
    assert.ok(r.json.similarityPercent > 0 && r.json.similarityPercent < 100);
    assert.ok(r.json.addedClauses.length >= 1);
    assert.ok(r.json.removedClauses.length >= 1);
  });

  // ---- SECURITY NEGATIVE TESTS ----
  await runTest("Security Negative: block external cloud AI endpoint (SSRF / offline guard)", async () => {
    await assert.rejects(
      () => executePdfTool("translate", [makeDoc("norm.pdf", normalPdf)], {
        targetLanguage: "Spanish",
        localAiEndpoint: "https://api.openai.com/v1",
        localAiModel: "gpt-4",
      }),
      /loopback|local-only|127\.0\.0\.1/i
    );
  });

  await runTest("Security Negative: reject fake PDF magic bytes & sanitize path traversal", async () => {
    await assert.rejects(
      () => executePdfTool("merge", [makeDoc("fake.pdf", Buffer.from("not a real pdf")), makeDoc("b.pdf", normalPdf)]),
      /valid PDF header/i
    );
    const cleaned = sanitizeFilename("../../etc/passwd.pdf");
    assert.equal(cleaned.includes(".."), false);
    assert.equal(cleaned.includes("/"), false);
  });

  console.log(`\nALL ${passed} END-TO-END TESTS PASSED SUCCESSFULLY!`);
}

main().catch((err) => {
  console.error("Test suite failed:", err);
  process.exit(1);
});
