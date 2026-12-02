/**
 * Image Extractor Pro — Native Electron Node.js Extraction Engine
 * =================================================================
 * Runs offline inside Electron's main process without requiring an external Python HTTP server.
 * Extracts exact, uncompressed, unresized original embedded images from:
 *   - Excel workbooks: .xlsx, .xlsm, .xltx, .xltm, and legacy .xls
 *   - PowerPoint decks: .pptx, .pptm, and legacy .ppt
 * Preserves original raw bytes, pixel dimensions, color mode, ICC profile, and transparency.
 */

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const posix = path.posix;
const os = require("os");
const crypto = require("crypto");
const zlib = require("zlib");
const JSZip = require("jszip");
const ExcelJS = require("exceljs");
const { DOMParser } = require("@xmldom/xmldom");

const SUPPORTED_EXCEL_EXTS = new Set([".xlsx", ".xlsm", ".xltx", ".xltm", ".xls"]);
const SUPPORTED_PPT_EXTS = new Set([".pptx", ".pptm", ".ppt"]);
const IMAGE_MEDIA_EXTS = new Set([
  ".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp",
  ".tif", ".tiff", ".emf", ".wmf", ".svg", ".ico",
  ".heic", ".heif", ".avif",
]);

const DEFAULT_FILENAME_TEMPLATE = "{source}_{sheet_or_slide}_{seq}";
const yieldLoop = () => new Promise((resolve) => setImmediate(resolve));

function sanitizeFilenamePart(value, fallback = "item") {
  let cleaned = String(value || "").replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_").replace(/^[.\s]+|[.\s]+$/g, "");
  cleaned = cleaned.replace(/\s+/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.slice(0, 120) || fallback;
}

function formatBytesHuman(numBytes) {
  if (!numBytes || numBytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(numBytes) / Math.log(1024)));
  const val = numBytes / Math.pow(1024, idx);
  return idx > 0 ? `${val.toFixed(1)} ${units[idx]}` : `${Math.trunc(val)} B`;
}

function gcd(a, b) {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

function computeAspectRatio(width, height) {
  if (width <= 0 || height <= 0) return "N/A";
  const g = gcd(width, height);
  const rw = Math.trunc(width / g);
  const rh = Math.trunc(height / g);
  if (rw > 50 || rh > 50) return `${(width / height).toFixed(2)}:1`;
  return `${rw}:${rh}`;
}

function classifyQuality(width, height) {
  if (width <= 0 || height <= 0) return "Low";
  const maxSide = Math.max(width, height);
  const minSide = Math.min(width, height);
  const pixels = width * height;
  if ((maxSide >= 1000 && minSide >= 500) || pixels >= 800000) return "High";
  if ((maxSide >= 400 && minSide >= 200) || pixels >= 120000) return "Medium";
  return "Low";
}

function qualityLabel(tier) {
  if (tier === "High") return "High Resolution";
  if (tier === "Medium") return "Medium Resolution";
  return "Low Resolution";
}

function sniffImageFormat(buf, extHint = "") {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return ["JPG", ".jpg"];
  }
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return ["PNG", ".png"];
  }
  const h6 = buf.subarray(0, 6).toString("ascii");
  if (h6 === "GIF87a" || h6 === "GIF89a") {
    return ["GIF", ".gif"];
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return ["WEBP", ".webp"];
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return ["BMP", ".bmp"];
  }
  if (
    buf.length >= 4 &&
    ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
      (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a))
  ) {
    return ["TIFF", ".tiff"];
  }
  if (buf.length >= 44 && buf.readUInt32LE(0) === 1 && buf.subarray(40, 44).toString("ascii") === " EMF") {
    return ["EMF", ".emf"];
  }
  if (
    buf.length >= 4 &&
    ((buf[0] === 0xd7 && buf[1] === 0xcd && buf[2] === 0xc6 && buf[3] === 0x9a) ||
      (buf[0] === 0x01 && buf[1] === 0x00 && buf[2] === 0x09 && buf[3] === 0x00))
  ) {
    return ["WMF", ".wmf"];
  }
  if (buf.subarray(0, 512).toString("utf8").toLowerCase().includes("<svg")) {
    return ["SVG", ".svg"];
  }

  let ext = (extHint || "").toLowerCase().trim();
  if (ext && !ext.startsWith(".")) ext = `.${ext}`;
  const map = {
    ".jpg": ["JPG", ".jpg"],
    ".jpeg": ["JPG", ".jpeg"],
    ".png": ["PNG", ".png"],
    ".webp": ["WEBP", ".webp"],
    ".gif": ["GIF", ".gif"],
    ".bmp": ["BMP", ".bmp"],
    ".tif": ["TIFF", ".tif"],
    ".tiff": ["TIFF", ".tiff"],
    ".emf": ["EMF", ".emf"],
    ".wmf": ["WMF", ".wmf"],
    ".svg": ["SVG", ".svg"],
    ".ico": ["ICO", ".ico"],
    ".heic": ["HEIC", ".heic"],
    ".heif": ["HEIF", ".heif"],
    ".avif": ["AVIF", ".avif"],
  };
  return map[ext] || ["BIN", ext || ".bin"];
}

function parsePngMeta(buf) {
  const out = { width: 0, height: 0, colorMode: "Unknown", hasTransparency: false, hasIccProfile: false, dpi: null };
  if (buf.length < 33) return out;
  let off = 8;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString("ascii");
    const dataStart = off + 8;
    if (dataStart + len > buf.length) break;

    if (type === "IHDR" && len >= 13) {
      out.width = buf.readUInt32BE(dataStart);
      out.height = buf.readUInt32BE(dataStart + 4);
      const colorType = buf[dataStart + 9];
      const modes = { 0: "L", 2: "RGB", 3: "P", 4: "LA", 6: "RGBA" };
      out.colorMode = modes[colorType] || "RGB";
      out.hasTransparency = colorType === 4 || colorType === 6;
    } else if (type === "tRNS") {
      out.hasTransparency = true;
    } else if (type === "iCCP") {
      out.hasIccProfile = true;
    } else if (type === "pHYs" && len >= 9) {
      const unit = buf[dataStart + 8];
      if (unit === 1) {
        const pxX = buf.readUInt32BE(dataStart);
        const pxY = buf.readUInt32BE(dataStart + 4);
        if (pxX > 0 && pxY > 0) {
          out.dpi = `${Math.round(pxX * 0.0254)}×${Math.round(pxY * 0.0254)}`;
        }
      }
    } else if (type === "IDAT" || type === "IEND") {
      if (type === "IEND") break;
    }
    off += 12 + len;
  }
  return out;
}

function parseJpegMeta(buf) {
  const out = { width: 0, height: 0, colorMode: "Unknown", hasTransparency: false, hasIccProfile: false, dpi: null };
  let off = 2;
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff) {
      off++;
      continue;
    }
    while (off < buf.length && buf[off] === 0xff) off++;
    if (off >= buf.length) break;
    const marker = buf[off++];
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (off + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(off);
    if (segLen < 2 || off + segLen > buf.length) break;
    const segStart = off + 2;

    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (segLen >= 8) {
        out.height = buf.readUInt16BE(segStart + 1);
        out.width = buf.readUInt16BE(segStart + 3);
        const comps = buf[segStart + 5];
        out.colorMode = comps === 1 ? "L" : comps === 4 ? "CMYK" : "RGB";
      }
    } else if (marker === 0xe0 && segLen >= 14) {
      if (buf.subarray(segStart, segStart + 5).toString("ascii") === "JFIF\0") {
        const units = buf[segStart + 7];
        const xd = buf.readUInt16BE(segStart + 8);
        const yd = buf.readUInt16BE(segStart + 10);
        if (units === 1 && xd > 0 && yd > 0) out.dpi = `${xd}×${yd}`;
        else if (units === 2 && xd > 0 && yd > 0) out.dpi = `${Math.round(xd * 2.54)}×${Math.round(yd * 2.54)}`;
      }
    } else if (marker === 0xe2 && segLen > 14) {
      if (buf.subarray(segStart, segStart + 11).toString("ascii") === "ICC_PROFILE") {
        out.hasIccProfile = true;
      }
    } else if (marker === 0xda) {
      break;
    }
    off += segLen;
  }
  return out;
}

function parseGifMeta(buf) {
  const out = { width: 0, height: 0, colorMode: "P", hasTransparency: false, hasIccProfile: false, dpi: null };
  if (buf.length >= 10) {
    out.width = buf.readUInt16LE(6);
    out.height = buf.readUInt16LE(8);
  }
  const idx = buf.indexOf(Buffer.from([0x21, 0xf9, 0x04]));
  if (idx !== -1 && idx + 4 < buf.length && (buf[idx + 3] & 0x01) === 1) {
    out.hasTransparency = true;
  }
  return out;
}

function parseWebpMeta(buf) {
  const out = { width: 0, height: 0, colorMode: "RGB", hasTransparency: false, hasIccProfile: false, dpi: null };
  if (buf.length < 30) return out;
  const chunk = buf.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X") {
    const flags = buf[20];
    out.hasTransparency = Boolean(flags & 0x10);
    out.hasIccProfile = Boolean(flags & 0x20);
    if (out.hasTransparency) out.colorMode = "RGBA";
    out.width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    out.height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
  } else if (chunk === "VP8L") {
    const bits = buf.readUInt32LE(21);
    out.width = (bits & 0x3fff) + 1;
    out.height = ((bits >> 14) & 0x3fff) + 1;
    out.hasTransparency = Boolean((bits >> 28) & 1);
    if (out.hasTransparency) out.colorMode = "RGBA";
  } else if (chunk === "VP8 " && buf.length >= 30) {
    if (buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      out.width = buf.readUInt16LE(26) & 0x3fff;
      out.height = buf.readUInt16LE(28) & 0x3fff;
    }
  }
  return out;
}

function parseBmpMeta(buf) {
  const out = { width: 0, height: 0, colorMode: "RGB", hasTransparency: false, hasIccProfile: false, dpi: null };
  if (buf.length >= 26) {
    const dibSize = buf.readUInt32LE(14);
    if (dibSize >= 12) {
      if (dibSize === 12) {
        out.width = buf.readUInt16LE(18);
        out.height = buf.readUInt16LE(20);
      } else {
        out.width = Math.abs(buf.readInt32LE(18));
        out.height = Math.abs(buf.readInt32LE(22));
        if (buf.length >= 30) {
          const bpp = buf.readUInt16LE(28);
          if (bpp === 32) {
            out.colorMode = "RGBA";
            out.hasTransparency = true;
          } else if (bpp <= 8) {
            out.colorMode = "P";
          }
        }
      }
    }
  }
  return out;
}

function parseTiffMeta(buf) {
  const out = { width: 0, height: 0, colorMode: "RGB", hasTransparency: false, hasIccProfile: false, dpi: null };
  if (buf.length < 8) return out;
  const le = buf[0] === 0x49 && buf[1] === 0x49;
  const r16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const r32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  const ifdOff = r32(4);
  if (ifdOff + 2 > buf.length) return out;
  const count = r16(ifdOff);
  for (let i = 0; i < count; i++) {
    const e = ifdOff + 2 + i * 12;
    if (e + 12 > buf.length) break;
    const tag = r16(e);
    const type = r16(e + 2);
    const cnt = r32(e + 4);
    const val = cnt === 1 && type === 3 ? r16(e + 8) : r32(e + 8);
    if (tag === 256) out.width = val;
    else if (tag === 257) out.height = val;
    else if (tag === 262) out.colorMode = val <= 1 ? "L" : val === 5 ? "CMYK" : "RGB";
    else if (tag === 338) out.hasTransparency = true;
    else if (tag === 34675) out.hasIccProfile = true;
  }
  return out;
}

function analyzeImageBytes(buf, extHint = "", nativeImage = null) {
  const [fmt, canonicalExt] = sniffImageFormat(buf, extHint);
  let meta = { width: 0, height: 0, colorMode: "Unknown", hasTransparency: false, hasIccProfile: false, dpi: null };

  if (fmt === "PNG") meta = parsePngMeta(buf);
  else if (fmt === "JPG") meta = parseJpegMeta(buf);
  else if (fmt === "GIF") meta = parseGifMeta(buf);
  else if (fmt === "WEBP") meta = parseWebpMeta(buf);
  else if (fmt === "BMP") meta = parseBmpMeta(buf);
  else if (fmt === "TIFF") meta = parseTiffMeta(buf);
  else if (fmt === "EMF" && buf.length >= 24) {
    const left = buf.readInt32LE(8);
    const top = buf.readInt32LE(12);
    const right = buf.readInt32LE(16);
    const bottom = buf.readInt32LE(20);
    const wc = Math.abs(right - left);
    const hc = Math.abs(bottom - top);
    if (wc > 0 && wc < 50000 && hc > 0 && hc < 50000) {
      meta.width = wc;
      meta.height = hc;
    }
  }

  if ((meta.width === 0 || meta.height === 0) && nativeImage) {
    try {
      const ni = nativeImage.createFromBuffer(buf);
      if (!ni.isEmpty()) {
        const sz = ni.getSize();
        meta.width = sz.width || 0;
        meta.height = sz.height || 0;
        if (meta.colorMode === "Unknown") meta.colorMode = "RGB";
      }
    } catch (_) {}
  }

  const normalizedExtHint = extHint
    ? (extHint.startsWith(".") ? extHint.toLowerCase() : `.${extHint.toLowerCase()}`)
    : "";
  const finalExt = normalizedExtHint || canonicalExt;
  const tier = classifyQuality(meta.width, meta.height);

  return {
    format: fmt,
    ext: finalExt,
    width: Number(meta.width) || 0,
    height: Number(meta.height) || 0,
    megapixels: meta.width > 0 && meta.height > 0 ? Number(((meta.width * meta.height) / 1000000).toFixed(2)) : 0,
    resolution_label: meta.width > 0 && meta.height > 0 ? `${meta.width} × ${meta.height}` : "Vector / Unknown",
    dpi: meta.dpi,
    file_size: buf.length,
    file_size_human: formatBytesHuman(buf.length),
    aspect_ratio: computeAspectRatio(meta.width, meta.height),
    color_mode: meta.colorMode,
    has_transparency: Boolean(meta.hasTransparency),
    has_icc_profile: Boolean(meta.hasIccProfile),
    quality: tier,
    quality_label: qualityLabel(tier),
  };
}

function getMimeType(fmt, ext) {
  const f = (fmt || "").toUpperCase();
  const e = (ext || "").toLowerCase();
  if (f === "JPG" || e === ".jpg" || e === ".jpeg") return "image/jpeg";
  if (f === "PNG" || e === ".png") return "image/png";
  if (f === "WEBP" || e === ".webp") return "image/webp";
  if (f === "GIF" || e === ".gif") return "image/gif";
  if (f === "BMP" || e === ".bmp") return "image/bmp";
  if (f === "SVG" || e === ".svg") return "image/svg+xml";
  if (f === "ICO" || e === ".ico") return "image/x-icon";
  if (f === "TIFF" || e === ".tif" || e === ".tiff") return "image/tiff";
  return "application/octet-stream";
}

async function generateThumbnailFile(buf, thumbPath, nativeImage = null) {
  if (!nativeImage) return false;
  try {
    const ni = nativeImage.createFromBuffer(buf);
    if (ni.isEmpty()) return false;
    const sz = ni.getSize();
    let thumb = ni;
    if (sz.width > 340 || sz.height > 340) {
      if (sz.width >= sz.height) {
        thumb = ni.resize({ width: 340, quality: "good" });
      } else {
        thumb = ni.resize({ height: 340, quality: "good" });
      }
    }
    const pngBuf = thumb.toPNG();
    await fsp.mkdir(path.dirname(thumbPath), { recursive: true });
    await fsp.writeFile(thumbPath, pngBuf);
    return true;
  } catch (_) {
    return false;
  }
}

// ---------------------------------------------------------------------------
// XML & OOXML Helpers
// ---------------------------------------------------------------------------

function xmlLocalName(node) {
  if (!node) return "";
  if (node.localName) return node.localName;
  const n = node.nodeName || "";
  const idx = n.indexOf(":");
  return idx >= 0 ? n.slice(idx + 1) : n;
}

function getAttrLocal(elem, localAttr) {
  if (!elem || !elem.attributes) return "";
  for (let i = 0; i < elem.attributes.length; i++) {
    const a = elem.attributes[i];
    const an = a.localName || (a.name.includes(":") ? a.name.split(":").pop() : a.name);
    if (an === localAttr) return a.value || "";
  }
  return "";
}

function childElements(node) {
  const out = [];
  if (!node || !node.childNodes) return out;
  for (let i = 0; i < node.childNodes.length; i++) {
    const ch = node.childNodes[i];
    if (ch.nodeType === 1) out.push(ch);
  }
  return out;
}

function findDescendantsByLocalName(root, localName) {
  const out = [];
  if (!root) return out;
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    if (cur !== root && xmlLocalName(cur) === localName) out.push(cur);
    if (cur.childNodes) {
      for (let i = cur.childNodes.length - 1; i >= 0; i--) {
        if (cur.childNodes[i].nodeType === 1) stack.push(cur.childNodes[i]);
      }
    }
  }
  return out;
}

function parseXmlSafe(xmlStr) {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlStr, "application/xml");
    return doc && doc.documentElement ? doc : null;
  } catch (_) {
    return null;
  }
}

function resolveOoxmlTarget(basePart, target) {
  const clean = String(target || "").replace(/\\/g, "/");
  if (clean.startsWith("/")) return clean.replace(/^\/+/, "");
  const baseDir = posix.dirname(basePart);
  const joined = posix.normalize(posix.join(baseDir, clean));
  return joined.replace(/^\.\//, "");
}

async function parseRels(zip, partPath) {
  const partDir = posix.dirname(partPath);
  const partName = posix.basename(partPath);
  const relsPath = partDir && partDir !== "." ? posix.join(partDir, "_rels", `${partName}.rels`) : `_rels/${partName}.rels`;
  const entry = zip.file(relsPath);
  if (!entry) return [];
  try {
    const xml = await entry.async("string");
    const doc = parseXmlSafe(xml);
    if (!doc) return [];
    const rels = [];
    for (const elem of childElements(doc.documentElement)) {
      if (xmlLocalName(elem) !== "Relationship") continue;
      const targetMode = (elem.getAttribute("TargetMode") || "").toLowerCase();
      if (targetMode === "external") continue;
      const target = elem.getAttribute("Target") || "";
      rels.push({
        id: elem.getAttribute("Id") || "",
        type: elem.getAttribute("Type") || "",
        target,
        resolved: resolveOoxmlTarget(partPath, target),
      });
    }
    return rels;
  } catch (_) {
    return [];
  }
}

function extractProductCodeHint(texts) {
  for (const raw of texts) {
    const s = String(raw || "").trim();
    if (!s) continue;
    const m = s.match(/\b(?:SKU|ITEM\s*CODE|PRODUCT\s*CODE|CODE|MODEL)\s*(?:[:#-]|\s)\s*([A-Za-z0-9._-]{3,20})\b/i);
    if (m) return sanitizeFilenamePart(m[1], "");
  }
  for (const raw of texts) {
    const s = String(raw || "").trim();
    if (/^[A-Za-z]{2,5}[-_]?\d{3,10}[A-Za-z]?$/.test(s)) return sanitizeFilenamePart(s, "");
    if (/^[A-Za-z0-9]{2,4}[-_]?[0-9]{3,8}[A-Za-z]?$/.test(s)) return sanitizeFilenamePart(s, "");
    if (/^\d{4,10}[A-Za-z]?$/.test(s)) return sanitizeFilenamePart(s, "");
  }
  return "";
}

function colLettersToIdx(colRef) {
  let idx = 0;
  for (let i = 0; i < colRef.length; i++) {
    const code = colRef.toUpperCase().charCodeAt(i);
    if (code >= 65 && code <= 90) idx = idx * 26 + (code - 64);
  }
  return idx;
}

function parseCellRef(ref) {
  const m = String(ref || "").match(/^([A-Za-z]+)(\d+)$/);
  if (!m) return [0, 0];
  return [parseInt(m[2], 10), colLettersToIdx(m[1])];
}

async function readExcelSharedStrings(zip) {
  const entry = zip.file("xl/sharedStrings.xml");
  if (!entry) return [];
  try {
    const xml = await entry.async("string");
    const doc = parseXmlSafe(xml);
    if (!doc) return [];
    const strings = [];
    for (const si of childElements(doc.documentElement)) {
      if (xmlLocalName(si) !== "si") continue;
      const tNodes = findDescendantsByLocalName(si, "t");
      strings.push(tNodes.map((n) => n.textContent || "").join(""));
    }
    return strings;
  } catch (_) {
    return [];
  }
}

async function readExcelSheetRowTexts(zip, sheetPath, sharedStrings, maxCells = 45000) {
  const rows = new Map();
  const entry = zip.file(sheetPath);
  if (!entry) return rows;
  try {
    const xml = await entry.async("string");
    const doc = parseXmlSafe(xml);
    if (!doc) return rows;
    const cells = findDescendantsByLocalName(doc.documentElement, "c");
    let count = 0;
    for (const c of cells) {
      if (count >= maxCells) break;
      const ref = c.getAttribute("r") || "";
      const ctype = c.getAttribute("t") || "";
      const [rowIdx, colIdx] = parseCellRef(ref);
      let valText = "";
      if (ctype === "inlineStr") {
        valText = findDescendantsByLocalName(c, "t").map((n) => n.textContent || "").join("").trim();
      } else {
        const vNode = childElements(c).find((ch) => xmlLocalName(ch) === "v");
        if (vNode && vNode.textContent) {
          const rawV = vNode.textContent.trim();
          if (ctype === "s") {
            const idx = parseInt(rawV, 10);
            valText = Number.isFinite(idx) && sharedStrings[idx] !== undefined ? String(sharedStrings[idx]).trim() : rawV;
          } else {
            valText = rawV;
          }
        }
      }
      if (valText && rowIdx > 0 && valText.length <= 80) {
        if (!rows.has(rowIdx)) rows.set(rowIdx, []);
        rows.get(rowIdx).push([colIdx, valText]);
        count++;
      }
    }
  } catch (_) {}
  return rows;
}

// ---------------------------------------------------------------------------
// Pure-Node OLE2 Compound Binary File (CFB) & OfficeArt BLIP Reader (.xls/.ppt)
// ---------------------------------------------------------------------------

function readOle2Streams(buf) {
  if (!buf || buf.length < 512 || !buf.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) {
    return {};
  }
  const FREESECT = 0xffffffff;
  const ENDOFCHAIN = 0xfffffffe;
  const FATSECT = 0xfffffffd;
  const DIFSECT = 0xfffffffc;

  const sectorShift = buf.readUInt16LE(0x1e);
  const miniSectorShift = buf.readUInt16LE(0x20);
  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << miniSectorShift;
  const firstDirSect = buf.readUInt32LE(0x30);
  const miniCutoff = buf.readUInt32LE(0x38);
  const firstMinifatSect = buf.readUInt32LE(0x3c);
  const numMinifatSects = buf.readUInt32LE(0x40);
  const firstDifatSect = buf.readUInt32LE(0x44);
  const numDifatSects = buf.readUInt32LE(0x48);

  const readSector = (secId) => {
    const off = (secId + 1) * sectorSize;
    return buf.subarray(off, off + sectorSize);
  };

  const fatSects = [];
  for (let i = 0; i < 109; i++) {
    fatSects.push(buf.readUInt32LE(0x4c + i * 4));
  }
  let difatSec = firstDifatSect;
  for (let i = 0; i < numDifatSects; i++) {
    if (difatSec === FREESECT || difatSec === ENDOFCHAIN || difatSec >= Math.floor(buf.length / sectorSize)) break;
    const secBytes = readSector(difatSec);
    const count = Math.floor(sectorSize / 4) - 1;
    for (let j = 0; j < count; j++) {
      fatSects.push(secBytes.readUInt32LE(j * 4));
    }
    difatSec = secBytes.readUInt32LE(count * 4);
  }

  const fat = [];
  for (const fsec of fatSects) {
    if (fsec === FREESECT || fsec === ENDOFCHAIN || fsec === FATSECT || fsec === DIFSECT) continue;
    const secBytes = readSector(fsec);
    if (secBytes.length < sectorSize) continue;
    for (let j = 0; j + 4 <= secBytes.length; j += 4) {
      fat.push(secBytes.readUInt32LE(j));
    }
  }

  const readChain = (startSec, maxLen = null) => {
    const chunks = [];
    let total = 0;
    let sec = startSec;
    const visited = new Set();
    while (sec !== FREESECT && sec !== ENDOFCHAIN && sec !== FATSECT && sec !== DIFSECT && sec < fat.length) {
      if (visited.has(sec)) break;
      visited.add(sec);
      const sb = readSector(sec);
      chunks.push(sb);
      total += sb.length;
      if (maxLen !== null && total >= maxLen) break;
      sec = fat[sec];
    }
    const merged = Buffer.concat(chunks);
    return maxLen !== null ? merged.subarray(0, maxLen) : merged;
  };

  const dirBytes = readChain(firstDirSect);
  const entries = [];
  for (let off = 0; off + 128 <= dirBytes.length; off += 128) {
    const entry = dirBytes.subarray(off, off + 128);
    const nameLen = entry.readUInt16LE(64);
    const objType = entry[66];
    if (objType === 0 || nameLen < 2 || nameLen > 64) continue;
    const name = entry.subarray(0, nameLen - 2).toString("utf16le");
    const startSec = entry.readUInt32LE(116);
    const streamSize = entry.readUInt32LE(120);
    entries.push({ name, objType, startSec, streamSize });
  }

  if (!entries.length) return {};
  const rootEntry = entries.find((e) => e.objType === 5) || entries[0];
  const miniStream = rootEntry.streamSize > 0 ? readChain(rootEntry.startSec, rootEntry.streamSize) : Buffer.alloc(0);

  const minifat = [];
  if (firstMinifatSect !== FREESECT && firstMinifatSect !== ENDOFCHAIN && numMinifatSects > 0) {
    const mfBytes = readChain(firstMinifatSect);
    for (let j = 0; j + 4 <= mfBytes.length; j += 4) {
      minifat.push(mfBytes.readUInt32LE(j));
    }
  }

  const readMiniChain = (startSec, streamSize) => {
    const chunks = [];
    let total = 0;
    let sec = startSec;
    const visited = new Set();
    while (sec !== FREESECT && sec !== ENDOFCHAIN && sec < minifat.length) {
      if (visited.has(sec)) break;
      visited.add(sec);
      const pos = sec * miniSectorSize;
      const chunk = miniStream.subarray(pos, pos + miniSectorSize);
      chunks.push(chunk);
      total += chunk.length;
      if (total >= streamSize) break;
      sec = minifat[sec];
    }
    return Buffer.concat(chunks).subarray(0, streamSize);
  };

  const streamsOut = {};
  for (const e of entries) {
    if (e.objType !== 2 || e.streamSize === 0) continue;
    streamsOut[e.name] =
      e.streamSize < miniCutoff && miniStream.length && minifat.length
        ? readMiniChain(e.startSec, e.streamSize)
        : readChain(e.startSec, e.streamSize);
  }
  return streamsOut;
}

function extractOfficeArtBlips(streamBuf) {
  const results = [];
  const n = streamBuf.length;

  const parseBlipPayload = (recType, recInst, payload) => {
    if (recType === 0xf01d || recType === 0xf02a) {
      const uidLen = recInst === 0x46b || recInst === 0x6e3 ? 32 : 16;
      const hLen = uidLen + 1;
      if (payload.length > hLen && payload[hLen] === 0xff && payload[hLen + 1] === 0xd8) {
        return [payload.subarray(hLen), ".jpg"];
      }
      const idx = payload.indexOf(Buffer.from([0xff, 0xd8, 0xff]));
      if (idx !== -1) return [payload.subarray(idx), ".jpg"];
    } else if (recType === 0xf01e) {
      const uidLen = recInst === 0x6e1 ? 32 : 16;
      const hLen = uidLen + 1;
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      if (payload.length > hLen + 8 && payload.subarray(hLen, hLen + 8).equals(sig)) {
        return [payload.subarray(hLen), ".png"];
      }
      const idx = payload.indexOf(sig);
      if (idx !== -1) return [payload.subarray(idx), ".png"];
    } else if (recType === 0xf01f) {
      const uidLen = recInst === 0x7a9 ? 32 : 16;
      const dib = payload.subarray(uidLen + 1);
      if (dib.length >= 40) {
        const hdrSize = dib.readUInt32LE(0);
        const bpp = dib.readUInt16LE(14);
        const clrUsed = hdrSize >= 36 ? dib.readUInt32LE(32) : 0;
        const paletteBytes = clrUsed ? clrUsed * 4 : bpp <= 8 ? (1 << bpp) * 4 : 0;
        const pixelOffset = 14 + hdrSize + paletteBytes;
        const bmpHeader = Buffer.alloc(14);
        bmpHeader.write("BM", 0, 2, "ascii");
        bmpHeader.writeUInt32LE(14 + dib.length, 2);
        bmpHeader.writeUInt32LE(0, 6);
        bmpHeader.writeUInt32LE(pixelOffset, 10);
        return [Buffer.concat([bmpHeader, dib]), ".bmp"];
      }
    } else if (recType === 0xf029) {
      const uidLen = recInst === 0x6e5 ? 32 : 16;
      if (payload.length > uidLen + 1) return [payload.subarray(uidLen + 1), ".tiff"];
    } else if (recType === 0xf01a || recType === 0xf01b) {
      const uidLen = recInst === 0x3d5 || recInst === 0x217 ? 32 : 16;
      const metaOff = uidLen + 34;
      if (payload.length > metaOff) {
        const comp = payload[uidLen + 32];
        let raw = payload.subarray(metaOff);
        if (comp === 0) {
          try {
            raw = zlib.inflateSync(raw);
          } catch (_) {}
        }
        if (raw.length > 16) return [raw, recType === 0xf01a ? ".emf" : ".wmf"];
      }
    }
    return null;
  };

  let pos = 0;
  let seqFound = false;
  while (pos + 8 <= n) {
    const verInst = streamBuf.readUInt16LE(pos);
    const recType = streamBuf.readUInt16LE(pos + 2);
    const recLen = streamBuf.readUInt32LE(pos + 4);
    const recVer = verInst & 0x000f;
    const recInst = (verInst >> 4) & 0x0fff;
    if (recLen === 0 || pos + 8 + recLen > n || recType < 0xf000) break;
    if (recVer === 0x0f) {
      pos += 8;
      continue;
    }
    const payload = streamBuf.subarray(pos + 8, pos + 8 + recLen);
    if (recType >= 0xf01a && recType <= 0xf02a) {
      const item = parseBlipPayload(recType, recInst, payload);
      if (item) {
        results.push(item);
        seqFound = true;
      }
    }
    pos += 8 + recLen;
  }

  if (seqFound) return results;

  // BIFF8 Workbook stream scan
  let bpos = 0;
  const drawingChunks = [];
  let inDrawingGroup = false;
  while (bpos + 4 <= n) {
    const recId = streamBuf.readUInt16LE(bpos);
    const recLen = streamBuf.readUInt16LE(bpos + 2);
    if (bpos + 4 + recLen > n) break;
    const recData = streamBuf.subarray(bpos + 4, bpos + 4 + recLen);
    if (recId === 0x00eb) {
      drawingChunks.push(recData);
      inDrawingGroup = true;
    } else if (recId === 0x003c && inDrawingGroup) {
      drawingChunks.push(recData);
    } else {
      inDrawingGroup = false;
    }
    bpos += 4 + recLen;
  }

  if (drawingChunks.length) {
    const buf = Buffer.concat(drawingChunks);
    let p = 0;
    while (p + 8 <= buf.length) {
      const verInst = buf.readUInt16LE(p);
      const recType = buf.readUInt16LE(p + 2);
      const recLen = buf.readUInt32LE(p + 4);
      const recVer = verInst & 0x000f;
      const recInst = (verInst >> 4) & 0x0fff;
      if (p + 8 + recLen > buf.length) break;
      if (recVer === 0x0f) {
        p += 8;
        continue;
      }
      if (recType >= 0xf01a && recType <= 0xf02a) {
        const item = parseBlipPayload(recType, recInst, buf.subarray(p + 8, p + 8 + recLen));
        if (item) results.push(item);
      }
      p += 8 + recLen;
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Smart Naming & Folder Organization
// ---------------------------------------------------------------------------

function renderSmartFilename(img, template, localSeq, globalSeq) {
  const tpl = String(template || DEFAULT_FILENAME_TEMPLATE).trim() || DEFAULT_FILENAME_TEMPLATE;
  const sourceStem = sanitizeFilenamePart(path.parse(img.source_file).name, "Document");
  const origStem = sanitizeFilenamePart(path.parse(img.original_filename).name, "image");
  const sheetOrSlide = sanitizeFilenamePart(img.sheet_or_slide_token || img.sheet_or_slide_name, "Item");
  const sheetName = sanitizeFilenamePart(img.sheet_or_slide_name, "Sheet");
  const slideNumStr = String(img.sheet_or_slide_number || 0).padStart(2, "0");
  const slideTok = sanitizeFilenamePart(
    img.source_type === "PowerPoint" ? `Slide${slideNumStr}` : img.sheet_or_slide_token,
    "Slide01"
  );
  const prodCode = img.product_code ? sanitizeFilenamePart(img.product_code, "") : "NO_SKU";
  const seqTok = `IMG${String(localSeq).padStart(3, "0")}`;
  const globalTok = `IMG${String(globalSeq).padStart(4, "0")}`;
  const dimsTok = img.width > 0 && img.height > 0 ? `${img.width}x${img.height}` : "vector";

  const replacements = {
    "{source}": sourceStem,
    "{original_file}": sourceStem,
    "{original}": origStem,
    "{original_name}": origStem,
    "{product_code}": prodCode,
    "{sku}": prodCode,
    "{sheet}": sheetName,
    "{sheet_name}": sheetName,
    "{slide}": slideTok,
    "{slide_number}": slideNumStr,
    "{sheet_or_slide}": sheetOrSlide,
    "{seq}": seqTok,
    "{num}": String(localSeq).padStart(3, "0"),
    "{global_seq}": globalTok,
    "{dimensions}": dimsTok,
    "{width}": String(img.width),
    "{height}": String(img.height),
    "{format}": String(img.format || "bin").toLowerCase(),
  };

  let stem = tpl;
  for (const [k, v] of Object.entries(replacements)) {
    stem = stem.split(k).join(v);
  }
  stem = sanitizeFilenamePart(stem, `${sourceStem}_${sheetOrSlide}_${seqTok}`);
  const ext = img.ext.startsWith(".") ? img.ext : `.${img.ext}`;
  return `${stem}${ext}`;
}

function buildRelativeSubfolder(img, opts) {
  const parts = [];
  if (opts.create_extracted_root !== false) parts.push("Extracted Images");
  if (opts.organize_by_source_type !== false) parts.push(img.source_type === "Excel" ? "Excel" : "PowerPoint");
  if (opts.organize_by_source_file !== false) parts.push(sanitizeFilenamePart(path.parse(img.source_file).name, "Document"));
  if (opts.organize_by_location !== false) {
    let loc;
    if (img.source_type === "Excel") {
      loc = img.sheet_or_slide_name || `Sheet ${img.sheet_or_slide_number}`;
    } else {
      loc = img.location_kind === "slide" ? `Slide ${img.sheet_or_slide_number}` : (img.sheet_or_slide_name || img.sheet_or_slide_token);
    }
    parts.push(sanitizeFilenamePart(loc, "Items"));
  }
  return parts;
}

function resolveCollisionPath(destDir, filename, overwrite, usedInBatch) {
  const parsed = path.parse(filename);
  const candidate = path.join(destDir, filename);
  const key = candidate.toLowerCase();

  if (overwrite && !usedInBatch.has(key)) {
    usedInBatch.add(key);
    return [candidate, false];
  }
  if (!usedInBatch.has(key) && !fs.existsSync(candidate)) {
    usedInBatch.add(key);
    return [candidate, false];
  }

  let counter = 1;
  while (true) {
    const altName = `${parsed.name}_${counter}${parsed.ext}`;
    const altPath = path.join(destDir, altName);
    const altKey = altPath.toLowerCase();
    if (!usedInBatch.has(altKey) && (overwrite || !fs.existsSync(altPath))) {
      usedInBatch.add(altKey);
      return [altPath, true];
    }
    counter++;
  }
}

// ---------------------------------------------------------------------------
// Reports (XLSX + CSV)
// ---------------------------------------------------------------------------

async function buildReportXlsx(reportRows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Extraction Report", { views: [{ state: "frozen", ySplit: 1 }] });
  const headers = [
    "Image Name", "Source File", "Source Type", "Sheet/Slide",
    "Width", "Height", "Format", "File Size",
    "Quality", "Export Path", "Status", "Notes / Reason",
  ];
  const headerRow = ws.addRow(headers);
  headerRow.height = 24;
  headerRow.eachCell((cell) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E293B" } };
    cell.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 10 };
    cell.alignment = { vertical: "middle", horizontal: "center" };
  });

  for (const r of reportRows) {
    ws.addRow([
      r.image_name || "",
      r.source_file || "",
      r.source_type || "",
      r.sheet_or_slide || "",
      Number(r.width) || 0,
      Number(r.height) || 0,
      r.format || "",
      Number(r.file_size) || 0,
      r.quality || "",
      r.export_path || "",
      r.status || "",
      r.reason || "",
    ]);
  }

  if (reportRows.length) {
    ws.autoFilter = `A1:L${reportRows.length + 1}`;
  }
  const widths = [34, 28, 13, 20, 10, 10, 10, 14, 12, 48, 12, 36];
  widths.forEach((w, idx) => {
    ws.getColumn(idx + 1).width = w;
  });

  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

function buildReportCsv(reportRows) {
  const headers = [
    "Image Name", "Source File", "Source Type", "Sheet/Slide",
    "Width", "Height", "Format", "File Size",
    "Quality", "Export Path", "Status", "Notes / Reason",
  ];
  const esc = (v) => {
    const s = String(v ?? "");
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [headers.map(esc).join(",")];
  for (const r of reportRows) {
    lines.push([
      r.image_name || "",
      r.source_file || "",
      r.source_type || "",
      r.sheet_or_slide || "",
      Number(r.width) || 0,
      Number(r.height) || 0,
      r.format || "",
      Number(r.file_size) || 0,
      r.quality || "",
      r.export_path || "",
      r.status || "",
      r.reason || "",
    ].map(esc).join(","));
  }
  return Buffer.from("\ufeff" + lines.join("\r\n"), "utf8");
}

// ---------------------------------------------------------------------------
// Session & Engine Manager
// ---------------------------------------------------------------------------

class NativeImageExtractorService {
  constructor({ nativeImage = null, dbInstance = null } = {}) {
    this.nativeImage = nativeImage;
    this.db = dbInstance;
    this.sessions = new Map();
    this.jobs = new Map();
  }

  setDb(dbInstance) {
    this.db = dbInstance;
  }

  _createSession() {
    const sid = crypto.randomUUID().replace(/-/g, "");
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), `loveneet_imgext_${sid.slice(0, 8)}_`));
    const mediaDir = path.join(rootDir, "media");
    const thumbsDir = path.join(rootDir, "thumbs");
    const exportsDir = path.join(rootDir, "exports");
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.mkdirSync(thumbsDir, { recursive: true });
    fs.mkdirSync(exportsDir, { recursive: true });

    const session = {
      session_id: sid,
      rootDir,
      mediaDir,
      thumbsDir,
      exportsDir,
      images: [],
      imagesById: new Map(),
      seenHashes: new Map(),
      lastReportRows: [],
      lastZipPath: "",
      created_at: new Date().toISOString(),
    };
    this.sessions.set(sid, session);
    return session;
  }

  async _registerMedia(session, rawBuf, info) {
    const imgId = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const extHint = path.extname(info.original_filename || "") || posix.extname(info.internal_path || "");
    const meta = analyzeImageBytes(rawBuf, extHint, this.nativeImage);
    const ext = meta.ext || ".bin";
    const sha = crypto.createHash("sha256").update(rawBuf).digest("hex");

    const mediaDiskPath = path.join(session.mediaDir, `${imgId}${ext}`);
    await fsp.writeFile(mediaDiskPath, rawBuf);

    const thumbDiskPath = path.join(session.thumbsDir, `${imgId}.png`);
    const hasThumb = await generateThumbnailFile(rawBuf, thumbDiskPath, this.nativeImage);

    const firstId = session.seenHashes.get(sha);
    const isDuplicate = Boolean(firstId);
    if (!firstId) session.seenHashes.set(sha, imgId);

    const item = {
      id: imgId,
      source_file: info.source_file,
      source_path: info.source_path || "",
      source_type: info.source_type,
      original_filename: info.original_filename,
      internal_path: info.internal_path,
      sheet_or_slide_name: info.sheet_or_slide_name,
      sheet_or_slide_number: info.sheet_or_slide_number,
      sheet_or_slide_token: info.sheet_or_slide_token,
      location_kind: info.location_kind,
      anchor_info: info.anchor_info || "",
      product_code: info.product_code || "",
      format: meta.format,
      ext,
      width: meta.width,
      height: meta.height,
      megapixels: meta.megapixels,
      resolution_label: meta.resolution_label,
      dpi: meta.dpi,
      file_size: meta.file_size,
      file_size_human: meta.file_size_human,
      aspect_ratio: meta.aspect_ratio,
      color_mode: meta.color_mode,
      has_transparency: meta.has_transparency,
      has_icc_profile: meta.has_icc_profile,
      quality: meta.quality,
      quality_label: meta.quality_label,
      sha256: sha,
      is_duplicate: isDuplicate,
      duplicate_of: firstId || null,
      duplicate_status: isDuplicate ? "Duplicate" : "Unique",
      cropped_or_masked: Boolean(info.cropped_or_masked),
      grouped: Boolean(info.grouped),
      has_thumbnail: hasThumb,
      _mediaDiskPath: mediaDiskPath,
      _thumbDiskPath: hasThumb ? thumbDiskPath : "",
    };

    session.images.push(item);
    session.imagesById.set(imgId, item);
    return item;
  }

  _toPublicImage(im) {
    const copy = { ...im };
    delete copy._mediaDiskPath;
    delete copy._thumbDiskPath;
    return copy;
  }

  _computeSummary(session) {
    const images = session.images;
    const total = images.length;
    const high = images.filter((i) => i.quality === "High").length;
    const med = images.filter((i) => i.quality === "Medium").length;
    const low = images.filter((i) => i.quality === "Low").length;
    const dups = images.filter((i) => i.is_duplicate).length;
    const formats = {};
    for (const im of images) formats[im.format] = (formats[im.format] || 0) + 1;
    const sources = new Set(images.map((i) => i.source_file));
    return {
      total_images: total,
      unique_images: total - dups,
      duplicates: dups,
      high_resolution: high,
      medium_resolution: med,
      low_resolution: low,
      formats,
      source_count: sources.size,
      total_bytes: images.reduce((acc, i) => acc + (i.file_size || 0), 0),
    };
  }

  async _extractExcelOoxml(zip, sourcePath, sourceName, session, cancelState) {
    const errors = [];
    const sharedStrings = await readExcelSharedStrings(zip);

    const sheets = [];
    const wbEntry = zip.file("xl/workbook.xml");
    if (wbEntry) {
      const wbDoc = parseXmlSafe(await wbEntry.async("string"));
      const wbRelsList = await parseRels(zip, "xl/workbook.xml");
      const wbRels = Object.fromEntries(wbRelsList.map((r) => [r.id, r.resolved]));
      if (wbDoc) {
        const sheetEls = findDescendantsByLocalName(wbDoc.documentElement, "sheet");
        for (const el of sheetEls) {
          const sname = el.getAttribute("name") || `Sheet${sheets.length + 1}`;
          const rid = getAttrLocal(el, "id");
          const spath = wbRels[rid] || "";
          if (spath && zip.file(spath)) {
            sheets.push([sheets.length + 1, sname, spath]);
          }
        }
      }
    }

    if (!sheets.length) {
      const wsPaths = Object.keys(zip.files)
        .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      wsPaths.forEach((spath, idx) => sheets.push([idx + 1, `Sheet${idx + 1}`, spath]));
    }

    const consumedMedia = new Set();

    for (const [sheetIdx, sheetName, sheetPath] of sheets) {
      if (cancelState.cancelled) return errors;
      await yieldLoop();

      const rowTexts = await readExcelSheetRowTexts(zip, sheetPath, sharedStrings);
      const sheetRels = await parseRels(zip, sheetPath);
      const sheetToken = `Sheet${sheetIdx}`;

      for (const rel of sheetRels) {
        if (cancelState.cancelled) return errors;
        const rtype = (rel.type || "").toLowerCase();
        const targetPath = rel.resolved;
        const targetEntry = targetPath ? zip.file(targetPath) : null;
        if (!targetEntry) continue;

        if (rtype.endsWith("/drawing")) {
          const drawRels = Object.fromEntries((await parseRels(zip, targetPath)).map((r) => [r.id, r.resolved]));
          const drawDoc = parseXmlSafe(await targetEntry.async("string"));
          if (!drawDoc) {
            errors.push({ file: sourceName, error: `${sheetName} drawing XML invalid` });
            continue;
          }

          const anchorTags = new Set(["twoCellAnchor", "oneCellAnchor", "absoluteAnchor"]);

          const walkAnchorPics = async (node, inGroup, anchorDesc, rowNum) => {
            if (cancelState.cancelled) return;
            const lname = xmlLocalName(node);
            const nowGrouped = inGroup || lname === "grpSp";
            if (lname === "blip") {
              const embedRid = getAttrLocal(node, "embed");
              const mediaPath = drawRels[embedRid] || "";
              const mediaEntry = mediaPath ? zip.file(mediaPath) : null;
              if (mediaEntry) {
                consumedMedia.add(mediaPath);
                const rawBuf = await mediaEntry.async("nodebuffer");
                let candidates = (rowTexts.get(rowNum) || []).slice().sort((a, b) => a[0] - b[0]).map((x) => x[1]);
                if (!candidates.length && rowNum > 1) {
                  candidates = (rowTexts.get(rowNum - 1) || []).slice().sort((a, b) => a[0] - b[0]).map((x) => x[1]);
                }
                await this._registerMedia(session, rawBuf, {
                  source_file: sourceName,
                  source_path: sourcePath,
                  source_type: "Excel",
                  original_filename: posix.basename(mediaPath),
                  internal_path: mediaPath,
                  sheet_or_slide_name: sheetName,
                  sheet_or_slide_number: sheetIdx,
                  sheet_or_slide_token: sheetToken,
                  location_kind: "worksheet",
                  anchor_info: anchorDesc,
                  product_code: extractProductCodeHint(candidates),
                  grouped: nowGrouped,
                });
              }
            }
            for (const ch of childElements(node)) {
              await walkAnchorPics(ch, nowGrouped, anchorDesc, rowNum);
            }
          };

          for (const child of childElements(drawDoc.documentElement)) {
            if (cancelState.cancelled) return errors;
            const tag = xmlLocalName(child);
            if (!anchorTags.has(tag)) continue;
            let fromRow = 0;
            let fromCol = 0;
            let toRow = 0;
            let toCol = 0;
            for (const sub of childElements(child)) {
              const sl = xmlLocalName(sub);
              if (sl === "from" || sl === "to") {
                const rEl = childElements(sub).find((x) => xmlLocalName(x) === "row");
                const cEl = childElements(sub).find((x) => xmlLocalName(x) === "col");
                const rv = rEl && rEl.textContent ? parseInt(rEl.textContent, 10) + 1 : 0;
                const cv = cEl && cEl.textContent ? parseInt(cEl.textContent, 10) + 1 : 0;
                if (sl === "from") {
                  fromRow = rv;
                  fromCol = cv;
                } else {
                  toRow = rv;
                  toCol = cv;
                }
              }
            }
            let anchorDesc = tag;
            if (tag === "twoCellAnchor" && fromRow && toRow) anchorDesc = `R${fromRow}C${fromCol}→R${toRow}C${toCol}`;
            else if (fromRow) anchorDesc = `R${fromRow}C${fromCol}`;
            await walkAnchorPics(child, false, anchorDesc, fromRow);
          }
        } else if (rtype.endsWith("/vmldrawing") || targetPath.toLowerCase().endsWith(".vml")) {
          try {
            const vmlRels = Object.fromEntries((await parseRels(zip, targetPath)).map((r) => [r.id, r.resolved]));
            const vmlText = await targetEntry.async("string");
            const matches = new Set();
            const re = /(?:r:id|o:relid|r:embed)\s*=\s*["']([^"']+)["']/gi;
            let m;
            while ((m = re.exec(vmlText)) !== null) matches.add(m[1]);
            for (const rid of matches) {
              const mpath = vmlRels[rid] || "";
              const mentry = mpath ? zip.file(mpath) : null;
              if (mentry) {
                consumedMedia.add(mpath);
                await this._registerMedia(session, await mentry.async("nodebuffer"), {
                  source_file: sourceName,
                  source_path: sourcePath,
                  source_type: "Excel",
                  original_filename: posix.basename(mpath),
                  internal_path: mpath,
                  sheet_or_slide_name: sheetName,
                  sheet_or_slide_number: sheetIdx,
                  sheet_or_slide_token: sheetToken,
                  location_kind: "vml",
                  anchor_info: "VML Shape",
                });
              }
            }
          } catch (err) {
            errors.push({ file: sourceName, error: `${sheetName} VML parse failed: ${err.message}` });
          }
        }
      }
    }

    // Modern Excel in-cell images
    for (const specialXml of ["xl/cellimages.xml", "xl/richData/richValueRel.xml"]) {
      if (cancelState.cancelled) return errors;
      if (!zip.file(specialXml)) continue;
      for (const rel of await parseRels(zip, specialXml)) {
        const mpath = rel.resolved;
        const mentry = mpath ? zip.file(mpath) : null;
        if (mentry && !consumedMedia.has(mpath)) {
          const ext = posix.extname(mpath).toLowerCase();
          if (IMAGE_MEDIA_EXTS.has(ext)) {
            consumedMedia.add(mpath);
            await this._registerMedia(session, await mentry.async("nodebuffer"), {
              source_file: sourceName,
              source_path: sourcePath,
              source_type: "Excel",
              original_filename: posix.basename(mpath),
              internal_path: mpath,
              sheet_or_slide_name: "In-Cell Images",
              sheet_or_slide_number: 1,
              sheet_or_slide_token: "CellImages",
              location_kind: "cell_image",
              anchor_info: "In-Cell Rich Image",
            });
          }
        }
      }
    }

    // Fallback unreferenced xl/media/*
    const mediaKeys = Object.keys(zip.files)
      .filter((n) => n.startsWith("xl/media/") && !zip.files[n].dir)
      .sort();
    for (const mpath of mediaKeys) {
      if (cancelState.cancelled) return errors;
      if (consumedMedia.has(mpath)) continue;
      const ext = posix.extname(mpath).toLowerCase();
      if (IMAGE_MEDIA_EXTS.has(ext) || !ext) {
        await this._registerMedia(session, await zip.file(mpath).async("nodebuffer"), {
          source_file: sourceName,
          source_path: sourcePath,
          source_type: "Excel",
          original_filename: posix.basename(mpath),
          internal_path: mpath,
          sheet_or_slide_name: "Workbook Media",
          sheet_or_slide_number: 0,
          sheet_or_slide_token: "Media",
          location_kind: "package_media",
          anchor_info: "Package Media",
        });
      }
    }

    return errors;
  }

  async _extractPptOoxml(zip, sourcePath, sourceName, session, cancelState) {
    const errors = [];
    const slides = [];

    const presEntry = zip.file("ppt/presentation.xml");
    if (presEntry) {
      const presDoc = parseXmlSafe(await presEntry.async("string"));
      const presRels = Object.fromEntries((await parseRels(zip, "ppt/presentation.xml")).map((r) => [r.id, r.resolved]));
      if (presDoc) {
        for (const el of findDescendantsByLocalName(presDoc.documentElement, "sldId")) {
          const rid = getAttrLocal(el, "id");
          const spath = presRels[rid] || "";
          if (spath && zip.file(spath)) slides.push([slides.length + 1, spath]);
        }
      }
    }

    if (!slides.length) {
      const spaths = Object.keys(zip.files)
        .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      spaths.forEach((sp, i) => slides.push([i + 1, sp]));
    }

    const consumedMedia = new Set();
    const layoutPathsSeen = new Map();
    const masterPathsSeen = new Map();

    const parsePptXmlBlips = async (xmlPath, locKind, locName, locNum, locToken, slideTexts) => {
      const relsList = await parseRels(zip, xmlPath);
      const relsMap = Object.fromEntries(relsList.map((r) => [r.id, r.resolved]));
      for (const r of relsList) {
        const rt = (r.type || "").toLowerCase();
        if (rt.endsWith("/slidelayout") && r.resolved && zip.file(r.resolved) && !layoutPathsSeen.has(r.resolved)) {
          layoutPathsSeen.set(r.resolved, locNum);
        } else if (rt.endsWith("/slidemaster") && r.resolved && zip.file(r.resolved) && !masterPathsSeen.has(r.resolved)) {
          masterPathsSeen.set(r.resolved, locNum);
        }
      }

      const xmlEntry = zip.file(xmlPath);
      if (!xmlEntry) return;
      const doc = parseXmlSafe(await xmlEntry.async("string"));
      if (!doc) {
        errors.push({ file: sourceName, error: `${locName} XML parse error` });
        return;
      }

      const prodCode = extractProductCodeHint(slideTexts);

      const walk = async (node, inGroup, hasCrop) => {
        if (cancelState.cancelled) return;
        const lname = xmlLocalName(node);
        const nowGrouped = inGroup || lname === "grpSp";
        let nowCropped = hasCrop;

        if (lname === "pic" || lname === "blipFill") {
          for (const sub of findDescendantsByLocalName(node, "srcRect")) {
            if (sub.attributes && sub.attributes.length > 0) {
              nowCropped = true;
              break;
            }
          }
        }

        if (lname === "blip") {
          const embedRid = getAttrLocal(node, "embed");
          const mediaPath = relsMap[embedRid] || "";
          const mediaEntry = mediaPath ? zip.file(mediaPath) : null;
          if (mediaEntry) {
            consumedMedia.add(mediaPath);
            const anchorParts = [locName];
            if (nowGrouped) anchorParts.push("Grouped Shape");
            if (nowCropped) anchorParts.push("Cropped/Masked (Original Preserved)");
            await this._registerMedia(session, await mediaEntry.async("nodebuffer"), {
              source_file: sourceName,
              source_path: sourcePath,
              source_type: "PowerPoint",
              original_filename: posix.basename(mediaPath),
              internal_path: mediaPath,
              sheet_or_slide_name: locName,
              sheet_or_slide_number: locNum,
              sheet_or_slide_token: locToken,
              location_kind: locKind,
              anchor_info: anchorParts.join(" · "),
              product_code: prodCode,
              cropped_or_masked: nowCropped,
              grouped: nowGrouped,
            });
          }
          return;
        }

        for (const ch of childElements(node)) {
          await walk(ch, nowGrouped, nowCropped);
        }
      };

      await walk(doc.documentElement, false, false);
    };

    for (const [slideNum, slidePath] of slides) {
      if (cancelState.cancelled) return errors;
      await yieldLoop();
      const slideTexts = [];
      try {
        const sDoc = parseXmlSafe(await zip.file(slidePath).async("string"));
        if (sDoc) {
          for (const tEl of findDescendantsByLocalName(sDoc.documentElement, "t")) {
            const txt = (tEl.textContent || "").trim();
            if (txt) slideTexts.push(txt);
          }
        }
      } catch (_) {}
      await parsePptXmlBlips(
        slidePath,
        "slide",
        `Slide ${slideNum}`,
        slideNum,
        `Slide${String(slideNum).padStart(2, "0")}`,
        slideTexts
      );
    }

    if (layoutPathsSeen.size === 0) {
      Object.keys(zip.files)
        .filter((n) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/i.test(n))
        .sort()
        .forEach((p) => layoutPathsSeen.set(p, 0));
    }
    let lIdx = 0;
    for (const lpath of Array.from(layoutPathsSeen.keys()).sort()) {
      if (cancelState.cancelled) return errors;
      lIdx++;
      for (const r of await parseRels(zip, lpath)) {
        if ((r.type || "").toLowerCase().endsWith("/slidemaster") && r.resolved && zip.file(r.resolved) && !masterPathsSeen.has(r.resolved)) {
          masterPathsSeen.set(r.resolved, 0);
        }
      }
      await parsePptXmlBlips(
        lpath,
        "layout",
        `Layout ${lIdx}`,
        lIdx,
        `Layout${String(lIdx).padStart(2, "0")}`,
        []
      );
    }

    if (masterPathsSeen.size === 0) {
      Object.keys(zip.files)
        .filter((n) => /^ppt\/slideMasters\/slideMaster\d+\.xml$/i.test(n))
        .sort()
        .forEach((p) => masterPathsSeen.set(p, 0));
    }
    let mIdx = 0;
    for (const mpath of Array.from(masterPathsSeen.keys()).sort()) {
      if (cancelState.cancelled) return errors;
      mIdx++;
      await parsePptXmlBlips(
        mpath,
        "master",
        `Master ${mIdx}`,
        mIdx,
        `Master${String(mIdx).padStart(2, "0")}`,
        []
      );
    }

    const mediaKeys = Object.keys(zip.files)
      .filter((n) => n.startsWith("ppt/media/") && !zip.files[n].dir)
      .sort();
    for (const mpath of mediaKeys) {
      if (cancelState.cancelled) return errors;
      if (consumedMedia.has(mpath)) continue;
      const ext = posix.extname(mpath).toLowerCase();
      if (IMAGE_MEDIA_EXTS.has(ext) || !ext) {
        await this._registerMedia(session, await zip.file(mpath).async("nodebuffer"), {
          source_file: sourceName,
          source_path: sourcePath,
          source_type: "PowerPoint",
          original_filename: posix.basename(mpath),
          internal_path: mpath,
          sheet_or_slide_name: "Presentation Media",
          sheet_or_slide_number: 0,
          sheet_or_slide_token: "Media",
          location_kind: "package_media",
          anchor_info: "Package Media",
        });
      }
    }

    return errors;
  }

  async _extractLegacyOle2(buf, sourcePath, sourceName, sourceType, session, cancelState) {
    const errors = [];
    const streams = readOle2Streams(buf);
    if (!Object.keys(streams).length) {
      errors.push({ file: sourceName, error: "Invalid or unreadable legacy Office OLE2 binary file." });
      return errors;
    }

    let extractedAny = false;
    const targets = ["pictures", "workbook", "book", "powerpoint document"];
    for (const [sname, sbuf] of Object.entries(streams)) {
      if (cancelState.cancelled) return errors;
      if (!targets.includes(sname.toLowerCase())) continue;
      const blips = extractOfficeArtBlips(sbuf);
      for (let i = 0; i < blips.length; i++) {
        if (cancelState.cancelled) return errors;
        extractedAny = true;
        const [raw, ext] = blips[i];
        const idx = i + 1;
        await this._registerMedia(session, raw, {
          source_file: sourceName,
          source_path: sourcePath,
          source_type: sourceType,
          original_filename: `ole2_image_${String(idx).padStart(3, "0")}${ext}`,
          internal_path: `${sname}/blip_${String(idx).padStart(3, "0")}${ext}`,
          sheet_or_slide_name: sourceType === "PowerPoint" ? "Legacy Pictures Stream" : "Legacy Workbook Stream",
          sheet_or_slide_number: 1,
          sheet_or_slide_token: sourceType === "PowerPoint" ? "Slide01" : "Sheet1",
          location_kind: "legacy_ole2",
          anchor_info: `OLE2 ${sname} stream`,
        });
      }
    }

    if (!extractedAny) {
      errors.push({ file: sourceName, error: "No embedded OfficeArt image streams found in legacy binary file." });
    }
    return errors;
  }

  async _inspectBuffer(buf, sourcePath, sourceName, session, cancelState) {
    const ext = path.extname(sourceName).toLowerCase();
    const isOle2 = buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
    const isZip = buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b;

    if (SUPPORTED_EXCEL_EXTS.has(ext) || SUPPORTED_PPT_EXTS.has(ext)) {
      const sourceType = SUPPORTED_EXCEL_EXTS.has(ext) ? "Excel" : "PowerPoint";
      if ((ext === ".xls" || ext === ".ppt") && !isZip) {
        return this._extractLegacyOle2(buf, sourcePath, sourceName, sourceType, session, cancelState);
      }
      try {
        const zip = await JSZip.loadAsync(buf);
        if (sourceType === "Excel") {
          return await this._extractExcelOoxml(zip, sourcePath, sourceName, session, cancelState);
        }
        return await this._extractPptOoxml(zip, sourcePath, sourceName, session, cancelState);
      } catch (err) {
        if (isOle2) {
          return this._extractLegacyOle2(buf, sourcePath, sourceName, sourceType, session, cancelState);
        }
        return [{ file: sourceName, error: `Corrupted or invalid ${sourceType} file: ${err.message}` }];
      }
    }
    return [{ file: sourceName, error: `Unsupported file format: ${ext}` }];
  }

  startInspectJob(fileEntries) {
    const session = this._createSession();
    const jobId = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const job = {
      job_id: jobId,
      session_id: session.session_id,
      kind: "inspect",
      status: "queued",
      total_files: fileEntries.length,
      files_processed: 0,
      total_detected: 0,
      total_extracted: 0,
      duplicates_skipped: 0,
      skipped_count: 0,
      errors_count: 0,
      current_file: "",
      percent: 0,
      message: "Queued inspection job",
      errors: [],
      report_rows: [],
      output_folder: "",
      has_zip: false,
      images: [],
      summary: null,
      _cancelled: false,
    };
    this.jobs.set(jobId, job);

    (async () => {
      job.status = "running";
      const total = Math.max(1, fileEntries.length);
      for (let i = 0; i < fileEntries.length; i++) {
        if (job._cancelled) {
          job.status = "cancelled";
          job.message = "Inspection cancelled by user.";
          return;
        }
        const entry = fileEntries[i];
        const sourceName = entry.name || (entry.localPath ? path.basename(entry.localPath) : `document_${i + 1}`);
        const sourcePath = entry.localPath || sourceName;
        job.current_file = sourceName;
        job.percent = Math.min(98, Math.trunc((i / total) * 100));

        try {
          let buf;
          if (entry.localPath) {
            if (!fs.existsSync(entry.localPath)) {
              throw new Error(`File not found: ${entry.localPath}`);
            }
            buf = await fsp.readFile(entry.localPath);
          } else if (entry.dataBase64) {
            buf = Buffer.from(entry.dataBase64, "base64");
          } else {
            throw new Error("No file path or binary payload supplied.");
          }

          const errs = await this._inspectBuffer(buf, sourcePath, sourceName, session, {
            get cancelled() {
              return job._cancelled;
            },
          });
          job.errors.push(...errs);
          job.errors_count = job.errors.length;
        } catch (err) {
          job.errors.push({ file: sourceName, error: err.message || String(err) });
          job.errors_count = job.errors.length;
        }

        job.files_processed = i + 1;
        job.total_detected = session.images.length;
        job.percent = Math.min(99, Math.trunc(((i + 1) / total) * 100));
        await yieldLoop();
      }

      if (job._cancelled) {
        job.status = "cancelled";
        job.message = "Inspection cancelled.";
      } else {
        job.status = "completed";
        job.percent = 100;
        job.current_file = "";
        job.images = session.images.map((im) => this._toPublicImage(im));
        job.summary = this._computeSummary(session);
        job.message = `Detected ${session.images.length} images across ${fileEntries.length} document(s).`;
      }
    })();

    return {
      session_id: session.session_id,
      job: this.getJob(jobId),
    };
  }

  startExtractionJob(sessionId, settings = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Extraction session not found or expired.");

    const destFolder = String(settings.destination_folder || "").trim();
    const saveToDisk = Boolean(settings.save_to_disk !== false && destFolder);
    const buildZip = Boolean(settings.build_zip ?? !saveToDisk);

    const jobId = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const uniqueSources = new Set(session.images.map((i) => i.source_file));
    const job = {
      job_id: jobId,
      session_id: sessionId,
      kind: "extract",
      status: "queued",
      total_files: uniqueSources.size,
      files_processed: uniqueSources.size,
      total_detected: session.images.length,
      total_extracted: 0,
      duplicates_skipped: 0,
      skipped_count: 0,
      errors_count: 0,
      current_file: "",
      percent: 0,
      message: "Starting extraction...",
      errors: [],
      report_rows: [],
      output_folder: destFolder,
      has_zip: false,
      _cancelled: false,
    };
    this.jobs.set(jobId, job);

    (async () => {
      job.status = "running";
      try {
        const selectionMode = settings.selection_mode || "all";
        const selectedIds = new Set(settings.selected_ids || []);
        const minWidth = Number(settings.min_width) || 0;
        const minHeight = Number(settings.min_height) || 0;
        const skipDuplicates = settings.skip_duplicates !== false;
        const includeLayoutMaster = settings.include_layout_master !== false;
        const filenameTemplate = String(settings.filename_template || DEFAULT_FILENAME_TEMPLATE);
        const overwriteExisting = Boolean(settings.overwrite_existing);

        const writeRoot = saveToDisk ? destFolder : path.join(session.exportsDir, `batch_${jobId}`);
        await fsp.mkdir(writeRoot, { recursive: true });

        const seqCounters = new Map();
        let globalSeq = 0;
        const usedPaths = new Set();
        const reportRows = [];
        const exportedFiles = [];

        let extractedCount = 0;
        let duplicatesSkipped = 0;
        let skippedCount = 0;
        let errorCount = 0;

        for (let idx = 0; idx < session.images.length; idx++) {
          if (job._cancelled) break;
          const img = session.images[idx];
          job.current_file = `${img.source_file} (${img.sheet_or_slide_name})`;
          job.percent = Math.min(99, Math.trunc(((idx + 1) / Math.max(1, session.images.length)) * 100));

          let skipReason = "";
          if (selectionMode === "selected" && !selectedIds.has(img.id)) {
            skipReason = "Not selected by user";
          } else if (selectionMode === "high_res" && img.quality !== "High") {
            skipReason = `Filtered: quality is ${img.quality_label} (High Resolution only)`;
          } else if (!includeLayoutMaster && (img.location_kind === "layout" || img.location_kind === "master")) {
            skipReason = `Excluded ${img.location_kind} background/logo image`;
          } else if (skipDuplicates && img.is_duplicate) {
            skipReason = `Exact duplicate skipped (matches ${img.duplicate_of})`;
            duplicatesSkipped++;
          } else if (minWidth > 0 && img.width < minWidth) {
            skipReason = `Width ${img.width}px below minimum ${minWidth}px`;
          } else if (minHeight > 0 && img.height < minHeight) {
            skipReason = `Height ${img.height}px below minimum ${minHeight}px`;
          }

          if (skipReason) {
            skippedCount++;
            reportRows.push({
              image_id: img.id,
              image_name: img.original_filename,
              source_file: img.source_file,
              source_type: img.source_type,
              sheet_or_slide: img.sheet_or_slide_name,
              width: img.width,
              height: img.height,
              format: img.format,
              file_size: img.file_size,
              file_size_human: img.file_size_human,
              quality: img.quality,
              export_path: "",
              relative_path: "",
              status: "Skipped",
              reason: skipReason,
              duplicate_status: img.duplicate_status,
              color_mode: img.color_mode,
              aspect_ratio: img.aspect_ratio,
              sha256: img.sha256,
            });
            continue;
          }

          const seqKey = `${img.source_file}::${img.sheet_or_slide_token || img.sheet_or_slide_name}`;
          const localSeq = (seqCounters.get(seqKey) || 0) + 1;
          seqCounters.set(seqKey, localSeq);
          globalSeq++;

          const targetName = renderSmartFilename(img, filenameTemplate, localSeq, globalSeq);
          const relParts = buildRelativeSubfolder(img, settings);
          const targetDir = relParts.length ? path.join(writeRoot, ...relParts) : writeRoot;

          try {
            await fsp.mkdir(targetDir, { recursive: true });
            const [targetPath, wasRenamed] = resolveCollisionPath(targetDir, targetName, overwriteExisting, usedPaths);
            if (!fs.existsSync(img._mediaDiskPath)) {
              throw new Error(`Cached media missing for ${img.original_filename}`);
            }

            // Copy exact original bytes cleanly
            const tmpTarget = path.join(targetDir, `.tmp_${img.id}_${path.basename(targetPath)}`);
            await fsp.copyFile(img._mediaDiskPath, tmpTarget);
            await fsp.rename(tmpTarget, targetPath);

            const relOut = path.relative(writeRoot, targetPath).replace(/\\/g, "/");
            exportedFiles.push([targetPath, relOut]);
            extractedCount++;

            reportRows.push({
              image_id: img.id,
              image_name: path.basename(targetPath),
              source_file: img.source_file,
              source_type: img.source_type,
              sheet_or_slide: img.sheet_or_slide_name,
              width: img.width,
              height: img.height,
              format: img.format,
              file_size: img.file_size,
              file_size_human: img.file_size_human,
              quality: img.quality,
              export_path: saveToDisk ? targetPath : relOut,
              relative_path: relOut,
              status: "Extracted",
              reason: wasRenamed ? "Filename collision auto-renamed" : "Original binary preserved",
              duplicate_status: img.duplicate_status,
              color_mode: img.color_mode,
              aspect_ratio: img.aspect_ratio,
              sha256: img.sha256,
            });
          } catch (err) {
            errorCount++;
            reportRows.push({
              image_id: img.id,
              image_name: targetName,
              source_file: img.source_file,
              source_type: img.source_type,
              sheet_or_slide: img.sheet_or_slide_name,
              width: img.width,
              height: img.height,
              format: img.format,
              file_size: img.file_size,
              file_size_human: img.file_size_human,
              quality: img.quality,
              export_path: "",
              relative_path: "",
              status: "Error",
              reason: err.message || String(err),
              duplicate_status: img.duplicate_status,
              color_mode: img.color_mode,
              aspect_ratio: img.aspect_ratio,
              sha256: img.sha256,
            });
          }

          if (idx % 10 === 0) await yieldLoop();
        }

        if (job._cancelled) {
          job.status = "cancelled";
          job.message = "Extraction cancelled.";
          return;
        }

        const xlsxBuf = await buildReportXlsx(reportRows);
        const csvBuf = buildReportCsv(reportRows);

        if (saveToDisk) {
          try {
            await fsp.writeFile(path.join(writeRoot, "Image_Extraction_Report.xlsx"), xlsxBuf);
            await fsp.writeFile(path.join(writeRoot, "Image_Extraction_Report.csv"), csvBuf);
          } catch (_) {}
        }

        let zipPathStr = "";
        if (buildZip) {
          const zout = new JSZip();
          for (const [absP, relP] of exportedFiles) {
            if (fs.existsSync(absP)) {
              zout.file(relP, await fsp.readFile(absP));
            }
          }
          zout.file("Image_Extraction_Report.xlsx", xlsxBuf);
          zout.file("Image_Extraction_Report.csv", csvBuf);
          const zipBuf = await zout.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
          zipPathStr = path.join(session.exportsDir, `extracted_images_${jobId}.zip`);
          await fsp.writeFile(zipPathStr, zipBuf);
          session.lastZipPath = zipPathStr;
        }

        session.lastReportRows = reportRows;
        job.total_extracted = extractedCount;
        job.duplicates_skipped = duplicatesSkipped;
        job.skipped_count = skippedCount;
        job.errors_count = errorCount;
        job.report_rows = reportRows;
        job.output_folder = saveToDisk ? destFolder : "";
        job.has_zip = Boolean(zipPathStr && fs.existsSync(zipPathStr));
        job.percent = 100;
        job.status = "completed";
        job.current_file = "";
        job.message = `Extracted ${extractedCount} original image(s) (${duplicatesSkipped} duplicate(s) skipped).`;

        // Persist history to SQLite database if initialized
        if (this.db) {
          try {
            const sourceFilesList = Array.from(uniqueSources);
            this.db.execute(
              `INSERT INTO image_extraction_history (
                id, session_id, source_files_json, destination_folder,
                total_files, total_detected, total_extracted, duplicates_skipped, errors_count, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
              [
                jobId,
                sessionId,
                JSON.stringify(sourceFilesList),
                saveToDisk ? destFolder : "ZIP Download",
                sourceFilesList.length,
                session.images.length,
                extractedCount,
                duplicatesSkipped,
                errorCount,
                new Date().toISOString(),
              ]
            );
          } catch (_) {}
        }
      } catch (err) {
        job.status = "error";
        job.message = err.message || String(err);
      }
    })();

    return {
      session_id: sessionId,
      job: this.getJob(jobId),
    };
  }

  getJob(jobId) {
    const j = this.jobs.get(jobId);
    if (!j) return null;
    const copy = { ...j };
    delete copy._cancelled;
    return copy;
  }

  cancelJob(jobId) {
    const j = this.jobs.get(jobId);
    if (!j) return false;
    j._cancelled = true;
    return true;
  }

  async getMediaDataUrl(sessionId, imageId, kind = "thumb") {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const im = session.imagesById.get(imageId);
    if (!im) return null;
    if (kind === "thumb" && im._thumbDiskPath && fs.existsSync(im._thumbDiskPath)) {
      const b = await fsp.readFile(im._thumbDiskPath);
      return `data:image/png;base64,${b.toString("base64")}`;
    }
    if (im._mediaDiskPath && fs.existsSync(im._mediaDiskPath)) {
      const b = await fsp.readFile(im._mediaDiskPath);
      const mime = getMimeType(im.format, im.ext);
      return `data:${mime};base64,${b.toString("base64")}`;
    }
    return null;
  }

  async readZipBase64(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session || !session.lastZipPath || !fs.existsSync(session.lastZipPath)) {
      throw new Error("No ZIP archive available for this session.");
    }
    const buf = await fsp.readFile(session.lastZipPath);
    return buf.toString("base64");
  }

  async buildReportBase64(sessionId, format = "xlsx", overrideRows = null) {
    const session = this.sessions.get(sessionId);
    const rows = Array.isArray(overrideRows) && overrideRows.length
      ? overrideRows
      : (session ? session.lastReportRows : []);
    if (!rows.length && session && session.images.length) {
      for (const im of session.images) {
        rows.push({
          image_name: im.original_filename,
          source_file: im.source_file,
          source_type: im.source_type,
          sheet_or_slide: im.sheet_or_slide_name,
          width: im.width,
          height: im.height,
          format: im.format,
          file_size: im.file_size,
          quality: im.quality,
          export_path: "",
          status: "Detected",
          reason: im.duplicate_status,
        });
      }
    }
    const buf = format === "csv" ? buildReportCsv(rows) : await buildReportXlsx(rows);
    return buf.toString("base64");
  }

  getHistory() {
    if (!this.db) return [];
    try {
      const rows = this.db.query(
        "SELECT * FROM image_extraction_history ORDER BY created_at DESC LIMIT 100;"
      );
      return rows.map((r) => ({
        id: r.id,
        session_id: r.session_id,
        source_files: (() => {
          try { return JSON.parse(r.source_files_json || "[]"); } catch { return []; }
        })(),
        destination_folder: r.destination_folder || "",
        total_files: r.total_files || 0,
        total_detected: r.total_detected || 0,
        total_extracted: r.total_extracted || 0,
        duplicates_skipped: r.duplicates_skipped || 0,
        errors_count: r.errors_count || 0,
        created_at: r.created_at,
      }));
    } catch (_) {
      return [];
    }
  }

  cleanupSession(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    this.sessions.delete(sessionId);
    try {
      fs.rmSync(s.rootDir, { recursive: true, force: true });
    } catch (_) {}
    return true;
  }

  cleanupAll() {
    for (const sid of Array.from(this.sessions.keys())) {
      this.cleanupSession(sid);
    }
  }
}

module.exports = {
  NativeImageExtractorService,
  analyzeImageBytes,
  sniffImageFormat,
  renderSmartFilename,
  buildRelativeSubfolder,
  resolveCollisionPath,
  buildReportXlsx,
  buildReportCsv,
  readOle2Streams,
  extractOfficeArtBlips,
};
