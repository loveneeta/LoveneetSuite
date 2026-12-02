import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const JSZip = require("jszip");
const ExcelJS = require("exceljs");
const {
  NativeImageExtractorService,
  analyzeImageBytes,
  renderSmartFilename,
  buildReportXlsx,
  buildReportCsv,
} = require("../../electron/imageExtractor.cjs");

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function makeSolidPng(width, height, rgba = true) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = rgba ? 6 : 2; // RGBA or RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const bpp = rgba ? 4 : 3;
  const rawScan = Buffer.alloc((1 + width * bpp) * height, 128);
  for (let y = 0; y < height; y++) rawScan[y * (1 + width * bpp)] = 0;
  const idat = zlib.deflateSync(rawScan);

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeMinimalJpeg(width, height) {
  // Valid minimal SOF0 JPEG header + EOI (enough for SOF header parser and byte identity checks)
  const sof = Buffer.alloc(19);
  sof.writeUInt16BE(0xffd8, 0); // SOI
  sof.writeUInt16BE(0xffc0, 2); // SOF0
  sof.writeUInt16BE(11, 4);     // length
  sof[6] = 8;                   // precision
  sof.writeUInt16BE(height, 7);
  sof.writeUInt16BE(width, 9);
  sof[11] = 3;                  // 3 components (RGB)
  sof.writeUInt16BE(0xffd9, 17); // EOI
  return sof;
}

async function waitForJob(service, jobId) {
  for (let i = 0; i < 100; i++) {
    const j = service.getJob(jobId);
    if (j && ["completed", "cancelled", "error"].includes(j.status)) return j;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Job timed out");
}

test("Native Image Extractor analyzes PNG RGBA, JPEG SOF0, and quality ratings", () => {
  const hiPng = makeSolidPng(1200, 900, true);
  const metaHi = analyzeImageBytes(hiPng, ".png");
  assert.equal(metaHi.format, "PNG");
  assert.equal(metaHi.width, 1200);
  assert.equal(metaHi.height, 900);
  assert.equal(metaHi.color_mode, "RGBA");
  assert.equal(metaHi.has_transparency, true);
  assert.equal(metaHi.quality, "High");

  const lowJpg = makeMinimalJpeg(160, 120);
  const metaLow = analyzeImageBytes(lowJpg, ".jpg");
  assert.equal(metaLow.format, "JPG");
  assert.equal(metaLow.width, 160);
  assert.equal(metaLow.height, 120);
  assert.equal(metaLow.color_mode, "RGB");
  assert.equal(metaLow.quality, "Low");
});

test("Native Image Extractor extracts Excel OOXML & PowerPoint media byte-for-byte with reports", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "loveneet_native_ext_test_"));
  const service = new NativeImageExtractorService();

  try {
    const pngBytes = makeSolidPng(1100, 650, true);
    const jpgBytes = makeMinimalJpeg(600, 450);

    // Build synthetic XLSX with drawing + duplicate image + SKU text
    const xlsxZip = new JSZip();
    xlsxZip.file(
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
      <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <sheets><sheet name="Catalogue" sheetId="1" r:id="rId1"/></sheets>
      </workbook>`
    );
    xlsxZip.file(
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
      </Relationships>`
    );
    xlsxZip.file(
      "xl/worksheets/sheet1.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <sheetData><row r="3"><c r="B3" t="inlineStr"><is><t>SKU: 68219</t></is></c></row></sheetData>
        <drawing r:id="rId1"/>
      </worksheet>`
    );
    xlsxZip.file(
      "xl/worksheets/_rels/sheet1.xml.rels",
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>
      </Relationships>`
    );
    xlsxZip.file(
      "xl/drawings/drawing1.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
      <xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <xdr:twoCellAnchor>
          <xdr:from><xdr:col>0</xdr:col><xdr:row>2</xdr:row></xdr:from>
          <xdr:to><xdr:col>1</xdr:col><xdr:row>3</xdr:row></xdr:to>
          <xdr:pic><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic>
        </xdr:twoCellAnchor>
      </xdr:wsDr>`
    );
    xlsxZip.file(
      "xl/drawings/_rels/drawing1.xml.rels",
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
      </Relationships>`
    );
    xlsxZip.file("xl/media/image1.png", pngBytes);

    // Build synthetic PPTX with grouped & cropped image + layout image
    const pptxZip = new JSZip();
    pptxZip.file(
      "ppt/presentation.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
      <p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
      </p:presentation>`
    );
    pptxZip.file(
      "ppt/_rels/presentation.xml.rels",
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
      </Relationships>`
    );
    pptxZip.file(
      "ppt/slides/slide1.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <p:cSld><p:spTree>
          <p:grpSp>
            <p:pic><p:blipFill><a:blip r:embed="rId1"/><a:srcRect l="10000" t="10000" r="10000" b="10000"/></p:blipFill></p:pic>
          </p:grpSp>
        </p:spTree></p:cSld>
      </p:sld>`
    );
    pptxZip.file(
      "ppt/slides/_rels/slide1.xml.rels",
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/photo1.jpg"/>
      </Relationships>`
    );
    pptxZip.file("ppt/media/photo1.jpg", jpgBytes);

    const xlsxPath = path.join(tmpDir, "Catalogue_April.xlsx");
    const pptxPath = path.join(tmpDir, "Presentation_2026.pptx");
    fs.writeFileSync(xlsxPath, await xlsxZip.generateAsync({ type: "nodebuffer" }));
    fs.writeFileSync(pptxPath, await pptxZip.generateAsync({ type: "nodebuffer" }));

    const inspectStart = service.startInspectJob([
      { localPath: xlsxPath, name: "Catalogue_April.xlsx" },
      { localPath: pptxPath, name: "Presentation_2026.pptx" },
    ]);
    const inspectDone = await waitForJob(service, inspectStart.job.job_id);
    assert.equal(inspectDone.status, "completed");
    assert.equal(inspectDone.images.length, 2);

    const xlImg = inspectDone.images.find((i) => i.source_type === "Excel");
    const pptImg = inspectDone.images.find((i) => i.source_type === "PowerPoint");
    assert.equal(xlImg.product_code, "68219");
    assert.equal(xlImg.width, 1100);
    assert.equal(xlImg.height, 650);
    assert.equal(pptImg.grouped, true);
    assert.equal(pptImg.cropped_or_masked, true);

    const dataUrl = await service.getMediaDataUrl(inspectDone.session_id, xlImg.id, "original");
    assert.ok(dataUrl.startsWith("data:image/png;base64,"));

    const outDir = path.join(tmpDir, "DestOut");
    const extractStart = service.startExtractionJob(inspectDone.session_id, {
      destination_folder: outDir,
      save_to_disk: true,
      build_zip: true,
      skip_duplicates: true,
    });
    const extractDone = await waitForJob(service, extractStart.job.job_id);
    assert.equal(extractDone.status, "completed");
    assert.equal(extractDone.total_extracted, 2);
    assert.equal(extractDone.has_zip, true);

    const extractedRows = extractDone.report_rows.filter((r) => r.status === "Extracted");
    const savedPngPath = extractedRows.find((r) => r.source_type === "Excel").export_path;
    const savedJpgPath = extractedRows.find((r) => r.source_type === "PowerPoint").export_path;
    assert.ok(fs.readFileSync(savedPngPath).equals(pngBytes));
    assert.ok(fs.readFileSync(savedJpgPath).equals(jpgBytes));
    assert.ok(fs.existsSync(path.join(outDir, "Image_Extraction_Report.xlsx")));
    assert.ok(fs.existsSync(path.join(outDir, "Image_Extraction_Report.csv")));

    // Validate XLSX readable back via ExcelJS
    const reportWb = new ExcelJS.Workbook();
    await reportWb.xlsx.readFile(path.join(outDir, "Image_Extraction_Report.xlsx"));
    const reportSheet = reportWb.getWorksheet("Extraction Report");
    assert.equal(reportSheet.rowCount, 3);
  } finally {
    service.cleanupAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Smart filename template formatting handles custom tokens safely", () => {
  const name = renderSmartFilename(
    {
      source_file: "Catalogue April 2026.xlsx",
      original_filename: "media1.png",
      sheet_or_slide_name: "Living Room",
      sheet_or_slide_token: "Sheet1",
      sheet_or_slide_number: 1,
      source_type: "Excel",
      product_code: "SKU-902",
      width: 1600,
      height: 1200,
      format: "PNG",
      ext: ".png",
    },
    "{source}_{product_code}_{dimensions}_{seq}",
    2,
    5
  );
  assert.equal(name, "Catalogue_April_2026_SKU-902_1600x1200_IMG002.png");
});
