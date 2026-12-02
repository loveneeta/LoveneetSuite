import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist";
import {
  FileText,
  Upload,
  Download,
  LockKeyhole,
  Sparkles,
  ShieldCheck,
  Files,
  FileImage,
  FileType,
  ScanText,
  X,
  CheckCircle2,
  AlertCircle,
  Search,
  FolderOpen,
  Cpu,
  Activity,
  ChevronUp,
  ChevronDown,
  Trash2,
  ZoomIn,
  FileCheck2,
  KeyRound,
  AlertTriangle,
  HardDrive,
  RefreshCw,
} from "lucide-react";
import "./pdf-studio.css";
import { apiUrl, makeIdempotencyKey } from "./services/serverConfig";
import { getCsrfToken } from "./AuthPortal";
import { recognizeOffline } from "./services/ocrLocal";

type SectionId =
  | "ALL"
  | "Organize"
  | "Optimize"
  | "Convert to PDF"
  | "Convert from PDF"
  | "Edit"
  | "Security"
  | "PDF Intelligence";

interface ToolDef {
  id: string;
  name: string;
  description: string;
  section: Exclude<SectionId, "ALL">;
  alsoIn?: Array<Exclude<SectionId, "ALL">>;
  accept?: string;
  multiple?: boolean;
  batchCapable?: boolean;
  returnsJson?: boolean;
  fields?: string[];
  hint?: string;
}

interface PageThumb {
  pageNumber: number;
  dataUrl: string;
  width: number;
  height: number;
}

interface InspectInfo {
  filename: string;
  sizeBytes: number;
  encrypted: boolean;
  pageCount: number;
  hasSelectableText: boolean;
  metadata: Record<string, string>;
  formFields: Array<{ name: string; type: string; value: string }>;
  signatures: {
    signed: boolean;
    valid: boolean;
    integrityVerified: boolean;
    signatureCount: number;
  };
}

interface EngineStatus {
  engines: Array<{ id: string; name: string; available: boolean; version?: string; role: string }>;
  offlineOnly: boolean;
}

interface ActivityEntry {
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

const SECTIONS: Array<{ id: Exclude<SectionId, "ALL">; label: string; icon: any }> = [
  { id: "Organize", label: "Organize", icon: Files },
  { id: "Optimize", label: "Optimize", icon: Cpu },
  { id: "Convert to PDF", label: "Convert to PDF", icon: FileImage },
  { id: "Convert from PDF", label: "Convert from PDF", icon: FileType },
  { id: "Edit", label: "Edit", icon: ScanText },
  { id: "Security", label: "Security", icon: LockKeyhole },
  { id: "PDF Intelligence", label: "PDF Intelligence", icon: Sparkles },
];

const TOOLS: ToolDef[] = [
  // ---- 1. ORGANIZE ----
  { id: "merge", name: "Merge PDF", description: "Combine multiple PDF documents into one ordered file.", section: "Organize", multiple: true, batchCapable: true, hint: "Use the Up/Down buttons in the queue to set merge order." },
  { id: "split", name: "Split PDF", description: "Split into individual pages or semicolon-separated page ranges.", section: "Organize", fields: ["pages", "password"], hint: "Leave pages blank for 1 PDF per page, or enter ranges like 1-2;3-5." },
  { id: "extract-pages", name: "Extract Pages", description: "Save only selected pages into a new PDF.", section: "Organize", multiple: true, batchCapable: true, fields: ["pages", "password"] },
  { id: "remove-pages", name: "Remove Pages", description: "Delete specific pages while preserving the original file.", section: "Organize", multiple: true, batchCapable: true, fields: ["pages", "password"] },
  { id: "organize-pages", name: "Reorder Pages", description: "Rearrange pages in any custom order (e.g. 3,1,2,4).", section: "Organize", fields: ["order", "password"] },
  { id: "rotate", name: "Rotate PDF", description: "Rotate all or selected pages by 90°, 180°, or 270°.", section: "Organize", alsoIn: ["Edit"], multiple: true, batchCapable: true, fields: ["angle", "pages", "password"] },
  { id: "duplicate-pages", name: "Duplicate Pages", description: "Repeat selected pages multiple times inside the document.", section: "Organize", fields: ["pages", "copies", "password"] },
  { id: "insert-pages", name: "Insert Pages", description: "Insert blank pages or pages from a second PDF at any position.", section: "Organize", multiple: true, fields: ["insertAfterPage", "blankCount", "password"], hint: "Upload 1 PDF to insert blank pages, or upload Base PDF first and Insert PDF second." },
  { id: "scan-to-pdf", name: "Scan to PDF", description: "Turn camera/scanner images (JPG/PNG/TIFF) into enhanced PDF pages.", section: "Organize", accept: "image/*,.tif,.tiff", multiple: true, batchCapable: true, fields: ["pageSize"] },

  // ---- 2. OPTIMIZE ----
  { id: "compress", name: "Compress PDF", description: "Reduce file size with local Ghostscript presets or custom DPI.", section: "Optimize", multiple: true, batchCapable: true, fields: ["preset", "customDpi", "password"] },
  { id: "repair", name: "Repair PDF", description: "Rebuild damaged cross-reference tables and broken PDF streams.", section: "Optimize", multiple: true, batchCapable: true, fields: ["password"] },
  { id: "ocr", name: "OCR PDF (Offline Tesseract)", description: "Recognize text on scanned PDFs locally and create a searchable PDF or TXT.", section: "Optimize", fields: ["ocrMode", "password"], hint: "Uses bundled offline Tesseract WASM locally in your browser — zero cloud uploads." },
  { id: "flatten", name: "Flatten PDF", description: "Lock interactive form fields and annotations into static PDF content.", section: "Optimize", multiple: true, batchCapable: true, fields: ["rasterFlatten", "password"] },
  { id: "optimize-metadata", name: "Optimize Metadata", description: "Edit Title, Author, Subject, Keywords, and Creator cleanly.", section: "Optimize", multiple: true, batchCapable: true, fields: ["metaFields", "password"] },

  // ---- 3. CONVERT TO PDF ----
  { id: "image-to-pdf", name: "Images to PDF (JPG/PNG/TIFF)", description: "Convert JPG, PNG, multi-page TIFF, or WEBP into a single PDF.", section: "Convert to PDF", accept: "image/*,.tif,.tiff", multiple: true, batchCapable: true, fields: ["pageSize", "enhanceScan"] },
  { id: "word-to-pdf", name: "Word to PDF (.docx)", description: "Convert Word documents locally to PDF.", section: "Convert to PDF", accept: ".docx" },
  { id: "excel-to-pdf", name: "Excel to PDF (.xlsx)", description: "Convert Excel worksheets into landscape PDF tables locally.", section: "Convert to PDF", accept: ".xlsx" },
  { id: "pptx-to-pdf", name: "PowerPoint to PDF (.pptx)", description: "Convert presentation slides into widescreen PDF pages locally.", section: "Convert to PDF", accept: ".pptx" },
  { id: "html-to-pdf", name: "HTML to PDF", description: "Convert local HTML web pages into clean PDF documents.", section: "Convert to PDF", accept: ".html,.htm,.xhtml" },
  { id: "txt-to-pdf", name: "TXT to PDF", description: "Convert plain text, Markdown, or CSV logs into paginated PDF.", section: "Convert to PDF", accept: ".txt,.md,.csv,.log", fields: ["fontSize"] },

  // ---- 4. CONVERT FROM PDF ----
  { id: "pdf-to-jpg", name: "PDF to JPG", description: "Render PDF pages to high-quality JPG images (ZIP for multi-page).", section: "Convert from PDF", fields: ["pages", "dpi", "password"] },
  { id: "pdf-to-png", name: "PDF to PNG", description: "Render lossless PNG images for each selected PDF page.", section: "Convert from PDF", fields: ["pages", "dpi", "password"] },
  { id: "pdf-to-word", name: "PDF to Word (.docx)", description: "Extract structured page content into an editable Word document.", section: "Convert from PDF", fields: ["password"] },
  { id: "pdf-to-excel", name: "PDF to Excel (.xlsx)", description: "Detect multi-column tables and export to Excel worksheets.", section: "Convert from PDF", fields: ["password"] },
  { id: "pdf-to-pptx", name: "PDF to PowerPoint (.pptx)", description: "Render each PDF page onto an editable PowerPoint slide deck.", section: "Convert from PDF", fields: ["pages", "password"] },
  { id: "pdf-to-pdfa", name: "PDF to PDF/A (Archival)", description: "Convert to ISO PDF/A-2b archival compliance via Ghostscript.", section: "Convert from PDF", multiple: true, batchCapable: true, fields: ["password"] },
  { id: "pdf-to-markdown", name: "PDF to Markdown (.md)", description: "Convert PDF pages into clean Markdown headings and text.", section: "Convert from PDF", fields: ["password"] },
  { id: "pdf-to-txt", name: "PDF to TXT", description: "Export clean plain-text content page by page.", section: "Convert from PDF", fields: ["password"] },

  // ---- 5. EDIT ----
  { id: "crop", name: "Crop PDF", description: "Trim page margins uniformly or per edge in points.", section: "Edit", multiple: true, batchCapable: true, fields: ["cropMargins", "pages", "password"] },
  { id: "page-numbers", name: "Add Page Numbers", description: "Stamp customizable page numbering in header or footer.", section: "Edit", multiple: true, batchCapable: true, fields: ["pageNumOpts", "pages", "password"] },
  { id: "watermark", name: "Add Watermark", description: "Apply angled translucent text watermarks across pages.", section: "Edit", multiple: true, batchCapable: true, fields: ["watermarkOpts", "pages", "password"] },
  { id: "edit-pdf", name: "Add Text & Annotations", description: "Place custom text notes or highlighted callout boxes on pages.", section: "Edit", multiple: true, batchCapable: true, fields: ["editTextOpts", "pages", "password"] },
  { id: "add-image", name: "Add Image / Stamp", description: "Place a PNG/JPG logo or stamp onto selected PDF pages.", section: "Edit", accept: ".pdf,image/png,image/jpeg", multiple: true, fields: ["imageOverlayOpts", "pages", "password"], hint: "Upload the target PDF first, then the PNG/JPG image second." },
  { id: "headers-footers", name: "Headers & Footers", description: "Add dynamic headers and footers with {page}, {total}, {date}.", section: "Edit", multiple: true, batchCapable: true, fields: ["headerFooterOpts", "pages", "password"] },
  { id: "forms", name: "PDF Forms (Inspect & Fill)", description: "Inspect AcroForm fields, fill values live, and optionally flatten.", section: "Edit", returnsJson: true, fields: ["password"] },

  // ---- 6. SECURITY ----
  { id: "unlock", name: "Unlock PDF", description: "Decrypt password-protected PDFs using your known password.", section: "Security", multiple: true, batchCapable: true, fields: ["password"] },
  { id: "protect", name: "Protect PDF (AES-256)", description: "Encrypt PDFs with ISO AES-256 and granular print/copy permissions.", section: "Security", multiple: true, batchCapable: true, fields: ["protectOpts", "password"] },
  { id: "sign", name: "Digital Signature (PKCS#7)", description: "Apply real RSA-2048 X.509 cryptographic PKCS#7 signatures.", section: "Security", accept: ".pdf,.p12,.pfx", multiple: true, fields: ["signOpts"], hint: "Upload your PDF (plus an optional .p12/.pfx certificate file to use your own PKI certificate; otherwise a local RSA-2048 X.509 certificate is generated)." },
  { id: "verify-signature", name: "Verify Digital Signature", description: "Verify cryptographic PKCS#7 signature integrity and certificate metadata.", section: "Security", returnsJson: true },
  { id: "redact", name: "Permanent Redaction", description: "Permanently destroy sensitive text by rasterizing and burning masks.", section: "Security", fields: ["redactTerms", "password"], hint: "Permanently removes underlying text bytes on affected pages — cannot be copy-pasted or undone." },
  { id: "remove-metadata", name: "Remove Metadata", description: "Scrub Document Info and XMP metadata streams for privacy.", section: "Security", multiple: true, batchCapable: true, fields: ["password"] },
  { id: "compare", name: "Compare PDF", description: "Compare two PDF versions clause by clause with similarity scoring.", section: "Security", multiple: true, returnsJson: true, fields: ["password"], hint: "Upload Version A first and Version B second." },

  // ---- 7. PDF INTELLIGENCE ----
  { id: "ai-summarizer", name: "Local AI Summarizer", description: "CPU-local extractive summary + optional loopback local LLM refinement.", section: "PDF Intelligence", returnsJson: true, fields: ["password"] },
  { id: "pdf-qa", name: "PDF Question Answering", description: "Ask questions about your PDF with exact page citations — 100% offline.", section: "PDF Intelligence", returnsJson: true, fields: ["question", "password"] },
  { id: "translate", name: "Translate PDF (Local Model)", description: "Translate PDF pages using a locally hosted loopback LLM (Ollama/llama.cpp).", section: "PDF Intelligence", returnsJson: true, fields: ["targetLanguage", "password"], hint: "Requires a local model server on 127.0.0.1 / localhost (configure in Local AI Settings above). Cloud URLs are strictly blocked." },
  { id: "invoice-extract", name: "Invoice Extraction", description: "Extract invoice number, vendor, dates, totals, and line items with page proof.", section: "PDF Intelligence", returnsJson: true, fields: ["password"] },
  { id: "bank-statement-extract", name: "Bank Statement Extraction", description: "Extract account info and debit/credit ledger rows with page verification.", section: "PDF Intelligence", returnsJson: true, fields: ["password"] },
  { id: "table-extract", name: "Table Extraction", description: "Detect structured tables across pages and export to JSON or Excel.", section: "PDF Intelligence", returnsJson: true, fields: ["password"] },
  { id: "contract-compare", name: "Contract Comparison", description: "Audit contract redlines, added/removed clauses, and financial amount shifts.", section: "PDF Intelligence", multiple: true, returnsJson: true, fields: ["password"], hint: "Upload Original Contract first and Revised Contract second." },
];

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export default function PdfStudioTool({ allowedTools }: { allowedTools?: string[] }) {
  const [activeSection, setActiveSection] = useState<SectionId>("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [selected, setSelected] = useState("merge");
  const [files, setFiles] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);

  // Tool options state
  const [pages, setPages] = useState("");
  const [order, setOrder] = useState("1,2,3");
  const [angle, setAngle] = useState("90");
  const [copies, setCopies] = useState("1");
  const [insertAfterPage, setInsertAfterPage] = useState("1");
  const [blankCount, setBlankCount] = useState("1");
  const [pageSize, setPageSize] = useState("fit");
  const [enhanceScan, setEnhanceScan] = useState(true);

  const [preset, setPreset] = useState("ebook");
  const [customDpi, setCustomDpi] = useState("");
  const [ocrMode, setOcrMode] = useState<"searchable-pdf" | "ocr-txt" | "extract-only">("searchable-pdf");
  const [rasterFlatten, setRasterFlatten] = useState(false);

  const [metaTitle, setMetaTitle] = useState("");
  const [metaAuthor, setMetaAuthor] = useState("");
  const [metaSubject, setMetaSubject] = useState("");
  const [metaKeywords, setMetaKeywords] = useState("");
  const [metaCreator, setMetaCreator] = useState("");

  const [dpi, setDpi] = useState("150");
  const [fontSize, setFontSize] = useState("10.5");

  const [marginTop, setMarginTop] = useState("24");
  const [marginRight, setMarginRight] = useState("24");
  const [marginBottom, setMarginBottom] = useState("24");
  const [marginLeft, setMarginLeft] = useState("24");

  const [numPosition, setNumPosition] = useState("bottom-center");
  const [numFormat, setNumFormat] = useState("Page {n} of {total}");
  const [numStart, setNumStart] = useState("1");

  const [watermarkText, setWatermarkText] = useState("CONFIDENTIAL");
  const [watermarkOpacity, setWatermarkOpacity] = useState("0.28");
  const [watermarkSize, setWatermarkSize] = useState("42");
  const [watermarkRotation, setWatermarkRotation] = useState("40");

  const [editText, setEditText] = useState("Reviewed offline in Loveneet Suite");
  const [editX, setEditX] = useState("48");
  const [editY, setEditY] = useState("720");
  const [calloutBox, setCalloutBox] = useState(true);

  const [imgX, setImgX] = useState("48");
  const [imgY, setImgY] = useState("48");
  const [imgWidth, setImgWidth] = useState("140");
  const [imgOpacity, setImgOpacity] = useState("1");

  const [headerText, setHeaderText] = useState("Loveneet Suite · Internal Document");
  const [footerText, setFooterText] = useState("Page {page} of {total} · {date}");

  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [ownerPassword, setOwnerPassword] = useState("");
  const [allowPrint, setAllowPrint] = useState(true);
  const [allowCopy, setAllowCopy] = useState(false);
  const [allowModify, setAllowModify] = useState(false);
  const [allowAnnotate, setAllowAnnotate] = useState(false);
  const [allowForms, setAllowForms] = useState(true);

  const [signerName, setSignerName] = useState("Loveneet Admin");
  const [signerOrg, setSignerOrg] = useState("Loveneet Office PKI");
  const [signReason, setSignReason] = useState("Digitally approved offline");
  const [signLocation, setSignLocation] = useState("Local Office Server");
  const [signPage, setSignPage] = useState("1");
  const [visualStamp, setVisualStamp] = useState(true);
  const [certPassword, setCertPassword] = useState("");

  const [redactTerms, setRedactTerms] = useState("");

  // PDF Intelligence options
  const [question, setQuestion] = useState("");
  const [targetLanguage, setTargetLanguage] = useState("Spanish");
  const [localAiEndpoint, setLocalAiEndpoint] = useState(() => localStorage.getItem("ls_pdf_ai_endpoint") || "");
  const [localAiModel, setLocalAiModel] = useState(() => localStorage.getItem("ls_pdf_ai_model") || "llama3.2:3b");

  // Forms live editor state
  const [formValues, setFormValues] = useState<Record<string, string>>({});
  const [flattenAfterFill, setFlattenAfterFill] = useState(false);

  // Output destination options
  const [outputDirHandle, setOutputDirHandle] = useState<any>(null);
  const [outputDirName, setOutputDirName] = useState("");
  const [saveToVault, setSaveToVault] = useState(false);

  // Preview, inspector, results, drawers, progress
  const [thumbs, setThumbs] = useState<PageThumb[]>([]);
  const [thumbsLoading, setThumbsLoading] = useState(false);
  const [totalPreviewPages, setTotalPreviewPages] = useState(0);
  const [highlightedPage, setHighlightedPage] = useState<number | null>(null);
  const [lightboxPage, setLightboxPage] = useState<PageThumb | null>(null);
  const [inspectInfo, setInspectInfo] = useState<InspectInfo | null>(null);

  const [busy, setBusy] = useState(false);
  const [progressPct, setProgressPct] = useState(0);
  const [progressLabel, setProgressLabel] = useState("");
  const [notice, setNotice] = useState<{ type: "success" | "error" | "info"; message: string } | null>(null);
  const [jsonResult, setJsonResult] = useState<{ tool: string; data: any } | null>(null);

  const [showEnginesDrawer, setShowEnginesDrawer] = useState(false);
  const [showActivityDrawer, setShowActivityDrawer] = useState(false);
  const [engineStatus, setEngineStatus] = useState<EngineStatus | null>(null);
  const [activityLogs, setActivityLogs] = useState<ActivityEntry[]>([]);
  const [authLabels, setAuthLabels] = useState<Record<string, string>>({});

  const workspaceRef = useRef<HTMLElement | null>(null);

  const loadEnginesAndActivity = useCallback(() => {
    fetch(apiUrl("/api/pdf-tools/engines"), { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d) setEngineStatus(d);
      })
      .catch(() => {});
    fetch(apiUrl("/api/pdf-tools/activity"), { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.logs) setActivityLogs(d.logs);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    fetch(apiUrl("/api/auth/tools"), { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const labels: Record<string, string> = {};
        (d?.tools || []).forEach((x: any) => {
          labels[x.id] = x.name;
        });
        setAuthLabels(labels);
      })
      .catch(() => {});
    loadEnginesAndActivity();
  }, [loadEnginesAndActivity]);

  useEffect(() => {
    try {
      localStorage.setItem("ls_pdf_ai_endpoint", localAiEndpoint);
      localStorage.setItem("ls_pdf_ai_model", localAiModel);
    } catch {
      // ignore storage errors
    }
  }, [localAiEndpoint, localAiModel]);

  const visibleTools = useMemo(() => {
    return TOOLS.map((t) => ({
      ...t,
      name: authLabels[`pdf:${t.id}`] || t.name,
    })).filter((t) => {
      if (allowedTools?.length && !allowedTools.includes(`pdf:${t.id}`)) return false;
      if (searchQuery.trim()) {
        const q = searchQuery.trim().toLowerCase();
        if (
          !t.name.toLowerCase().includes(q) &&
          !t.description.toLowerCase().includes(q) &&
          !t.section.toLowerCase().includes(q)
        ) {
          return false;
        }
      }
      return true;
    });
  }, [allowedTools, authLabels, searchQuery]);

  useEffect(() => {
    if (visibleTools.length && !visibleTools.some((t) => t.id === selected)) {
      setSelected(visibleTools[0].id);
    }
  }, [visibleTools, selected]);

  const tool = visibleTools.find((t) => t.id === selected) || TOOLS.find((t) => t.id === selected) || TOOLS[0];

  // Auto-generate multi-page PDF thumbnail previews & run server /inspect for the first PDF
  useEffect(() => {
    let cancelled = false;
    setThumbs([]);
    setTotalPreviewPages(0);
    setInspectInfo(null);
    setHighlightedPage(null);

    const firstPdf = files.find((f) => /\.pdf$/i.test(f.name) || f.type === "application/pdf");
    if (!firstPdf) return;

    // 1. Server inspect
    const fd = new FormData();
    fd.append("files", firstPdf);
    fd.append("options", JSON.stringify({ password }));
    const csrf = getCsrfToken();
    const headers: Record<string, string> = {};
    if (csrf) headers["X-CSRF-Token"] = csrf;
    fetch(apiUrl("/api/pdf-tools/inspect"), { method: "POST", credentials: "include", headers, body: fd })
      .then((r) => (r.ok ? r.json() : null))
      .then((info: InspectInfo | null) => {
        if (!cancelled && info) {
          setInspectInfo(info);
          if (info.metadata) {
            setMetaTitle(info.metadata.title || "");
            setMetaAuthor(info.metadata.author || "");
            setMetaSubject(info.metadata.subject || "");
            setMetaKeywords(info.metadata.keywords || "");
            setMetaCreator(info.metadata.creator || "");
          }
          if (info.formFields?.length) {
            const fv: Record<string, string> = {};
            info.formFields.forEach((f) => {
              fv[f.name] = f.value || "";
            });
            setFormValues(fv);
          }
        }
      })
      .catch(() => {});

    // 2. Client-side pdfjs-dist multi-page thumbnail render (up to 16 pages for fast UI)
    (async () => {
      setThumbsLoading(true);
      try {
        const ab = await firstPdf.arrayBuffer();
        const loadingTask = pdfjsLib.getDocument({
          data: new Uint8Array(ab),
          password: password || undefined,
        });
        const pdf = await loadingTask.promise;
        if (cancelled) return;
        setTotalPreviewPages(pdf.numPages);
        const cap = Math.min(pdf.numPages, 16);
        const rendered: PageThumb[] = [];
        for (let i = 1; i <= cap; i++) {
          if (cancelled) break;
          const page = await pdf.getPage(i);
          const vp = page.getViewport({ scale: 0.45 });
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.floor(vp.width));
          canvas.height = Math.max(1, Math.floor(vp.height));
          const ctx = canvas.getContext("2d");
          if (ctx) {
            await page.render({ canvasContext: ctx, viewport: vp, canvas } as any).promise;
            rendered.push({
              pageNumber: i,
              dataUrl: canvas.toDataURL("image/jpeg", 0.78),
              width: vp.width,
              height: vp.height,
            });
          }
        }
        if (!cancelled) setThumbs(rendered);
      } catch {
        // Encrypted or damaged PDF — inspector banner explains status cleanly
      } finally {
        if (!cancelled) setThumbsLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [files, password]);

  const chooseTool = (id: string) => {
    setSelected(id);
    setNotice(null);
    setJsonResult(null);
    setPages("");
    setTimeout(() => {
      workspaceRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }, 50);
  };

  const addFiles = (incoming: FileList | File[]) => {
    const arr = Array.from(incoming || []);
    if (!arr.length) return;
    setNotice(null);
    setJsonResult(null);
    if (tool.multiple) {
      setFiles((prev) => [...prev, ...arr].slice(0, 50));
    } else {
      setFiles([arr[0]]);
    }
  };

  const moveFile = (idx: number, delta: -1 | 1) => {
    setFiles((prev) => {
      const next = [...prev];
      const target = idx + delta;
      if (target < 0 || target >= next.length) return prev;
      [next[idx], next[target]] = [next[target], next[idx]];
      return next;
    });
  };

  const removeFile = (idx: number) => {
    setFiles((prev) => prev.filter((_, i) => i !== idx));
  };

  const togglePageSelection = (pageNum: number) => {
    const current = new Set(
      pages
        .split(",")
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((n) => Number.isFinite(n) && n > 0)
    );
    if (current.has(pageNum)) current.delete(pageNum);
    else current.add(pageNum);
    const sorted = Array.from(current).sort((a, b) => a - b);
    setPages(sorted.join(","));
  };

  const pickedPagesSet = useMemo(() => {
    const set = new Set<number>();
    pages.split(",").forEach((part) => {
      const p = part.trim();
      if (p.includes("-")) {
        const [a, b] = p.split("-").map((x) => Number.parseInt(x, 10));
        if (Number.isFinite(a) && Number.isFinite(b)) {
          for (let i = Math.min(a, b); i <= Math.max(a, b); i++) set.add(i);
        }
      } else {
        const n = Number.parseInt(p, 10);
        if (Number.isFinite(n)) set.add(n);
      }
    });
    return set;
  }, [pages]);

  const jumpToVerifyPage = (pageNum: number) => {
    if (!pageNum || pageNum < 1) return;
    setHighlightedPage(pageNum);
    const found = thumbs.find((t) => t.pageNumber === pageNum);
    if (found) setLightboxPage(found);
  };

  const pickOutputDirectory = async () => {
    const picker = (window as any).showDirectoryPicker;
    if (typeof picker !== "function") {
      setNotice({
        type: "info",
        message: "Direct folder picking requires a Chromium desktop browser (Chrome/Edge). Standard local downloads remain active and preserve original files.",
      });
      return;
    }
    try {
      const handle = await picker({ mode: "readwrite" });
      setOutputDirHandle(handle);
      setOutputDirName(handle.name || "Selected Local Folder");
      setNotice({ type: "success", message: `Custom output folder set to "${handle.name}". Originals are never overwritten.` });
    } catch {
      // user cancelled
    }
  };

  const saveBlobLocally = async (blob: Blob, filename: string): Promise<string> => {
    if (outputDirHandle) {
      try {
        const safeName = filename.replace(/[\\/:*?"<>|]+/g, "_");
        const fh = await outputDirHandle.getFileHandle(safeName, { create: true });
        const writable = await fh.createWritable();
        await writable.write(blob);
        await writable.close();
        return `Saved directly to "${outputDirName}/${safeName}".`;
      } catch {
        // fallback to standard browser download
      }
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    return `Downloaded "${filename}" locally.`;
  };

  // Offline Browser Tesseract OCR Runner (produces Searchable PDF or Plain TXT)
  const runOfflineTesseractOcr = async () => {
    const pdfFile = files[0];
    if (!pdfFile) {
      setNotice({ type: "error", message: "Upload a PDF file first." });
      return;
    }
    setBusy(true);
    setNotice(null);
    setJsonResult(null);
    setProgressPct(5);
    setProgressLabel("Opening PDF locally for offline Tesseract OCR...");

    try {
      const ab = await pdfFile.arrayBuffer();
      const pdf = await pdfjsLib.getDocument({
        data: new Uint8Array(ab),
        password: password || undefined,
      }).promise;

      const total = pdf.numPages;
      const ocrPages: Array<{ pageNumber: number; text: string }> = [];

      for (let i = 1; i <= total; i++) {
        setProgressPct(Math.round(((i - 0.5) / total) * 85));
        setProgressLabel(`Running local offline OCR on page ${i} of ${total}...`);
        const page = await pdf.getPage(i);
        const vp = page.getViewport({ scale: 2.0 });
        const canvas = document.createElement("canvas");
        canvas.width = Math.floor(vp.width);
        canvas.height = Math.floor(vp.height);
        const ctx = canvas.getContext("2d");
        if (!ctx) continue;
        await page.render({ canvasContext: ctx, viewport: vp, canvas } as any).promise;
        const res = await recognizeOffline(canvas, "eng");
        ocrPages.push({ pageNumber: i, text: (res.data.text || "").trim() });
      }

      if (ocrMode === "ocr-txt") {
        setProgressPct(95);
        setProgressLabel("Packaging extracted OCR text...");
        const fullText = ocrPages.map((p) => `=== PAGE ${p.pageNumber} (OFFLINE OCR) ===\n${p.text}`).join("\n\n");
        const stem = pdfFile.name.replace(/\.pdf$/i, "");
        const blob = new Blob([fullText], { type: "text/plain;charset=utf-8" });
        const savedMsg = await saveBlobLocally(blob, `${stem}_ocr_text.txt`);
        setJsonResult({ tool: "ocr", data: { mode: "Offline Tesseract WASM", pageCount: total, pages: ocrPages } });
        setNotice({ type: "success", message: `Offline OCR completed for ${total} page(s). ${savedMsg}` });
      } else {
        // Send OCR page texts to local backend to embed invisible searchable layer inside the PDF
        setProgressPct(90);
        setProgressLabel("Embedding searchable OCR text layer into PDF...");
        const fd = new FormData();
        fd.append("files", pdfFile);
        fd.append("options", JSON.stringify({ password, ocrPages, saveToVault }));
        const csrf = getCsrfToken();
        const headers: Record<string, string> = { "X-Idempotency-Key": makeIdempotencyKey() };
        if (csrf) headers["X-CSRF-Token"] = csrf;
        const res = await fetch(apiUrl("/api/pdf-tools/ocr"), { method: "POST", credentials: "include", headers, body: fd });
        if (!res.ok) {
          let errMsg = `OCR embedding failed (${res.status})`;
          try {
            errMsg = (await res.json()).detail || errMsg;
          } catch {}
          throw new Error(errMsg);
        }
        const blob = await res.blob();
        const outName = res.headers.get("x-pdf-output-filename") || `${pdfFile.name.replace(/\.pdf$/i, "")}_searchable_ocr.pdf`;
        const savedMsg = await saveBlobLocally(blob, outName);
        setJsonResult({ tool: "ocr", data: { mode: "Searchable PDF (Offline Tesseract)", pageCount: total, pages: ocrPages } });
        setNotice({ type: "success", message: `Created searchable OCR PDF (${total} pages). ${savedMsg}` });
        loadEnginesAndActivity();
      }
      setProgressPct(100);
    } catch (e: any) {
      setNotice({ type: "error", message: e?.message || "Offline OCR failed." });
    } finally {
      setBusy(false);
      setTimeout(() => {
        setProgressPct(0);
        setProgressLabel("");
      }, 600);
    }
  };

  const buildRequestOptions = (extra?: Record<string, any>) => ({
    pages,
    order,
    angle: Number(angle),
    copies: Number(copies),
    insertAfterPage: Number(insertAfterPage),
    blankCount: Number(blankCount),
    pageSize,
    enhanceScan,
    preset,
    customDpi: customDpi ? Number(customDpi) : undefined,
    rasterFlatten,
    title: metaTitle,
    author: metaAuthor,
    subject: metaSubject,
    keywords: metaKeywords,
    creator: metaCreator,
    dpi: Number(dpi),
    fontSize: Number(fontSize),
    marginTop: Number(marginTop),
    marginRight: Number(marginRight),
    marginBottom: Number(marginBottom),
    marginLeft: Number(marginLeft),
    position: numPosition,
    format: numFormat,
    startNumber: Number(numStart),
    text: selected === "watermark" ? watermarkText : selected === "redact" ? redactTerms : editText,
    opacity: selected === "watermark" ? Number(watermarkOpacity) : Number(imgOpacity),
    rotation: Number(watermarkRotation),
    x: selected === "add-image" ? Number(imgX) : Number(editX),
    y: selected === "add-image" ? Number(imgY) : Number(editY),
    calloutBox,
    imageWidth: Number(imgWidth),
    headerText,
    footerText,
    password,
    newPassword,
    ownerPassword,
    allowPrint,
    allowCopy,
    allowModify,
    allowAnnotate,
    allowForms,
    signerName,
    organization: signerOrg,
    reason: signReason,
    location: signLocation,
    pageNumber: Number(signPage),
    visualStamp,
    certPassword,
    question,
    targetLanguage,
    localAiEndpoint: localAiEndpoint.trim() || undefined,
    localAiModel: localAiModel.trim() || undefined,
    returnJson: tool.returnsJson ? true : undefined,
    saveToVault,
    ...extra,
  });

  const runTool = async (extraOptions?: Record<string, any>, forceDownloadBinary = false) => {
    if (!files.length) {
      setNotice({ type: "error", message: "Upload the required file(s) first." });
      return;
    }

    if (selected === "ocr" && ocrMode !== "extract-only" && !forceDownloadBinary) {
      await runOfflineTesseractOcr();
      return;
    }

    setBusy(true);
    setNotice(null);
    setProgressPct(25);
    setProgressLabel(`Running ${tool.name} locally on server...`);

    try {
      const fd = new FormData();
      files.forEach((f) => fd.append("files", f));
      const opts = buildRequestOptions(extraOptions);
      if (selected === "watermark") opts.fontSize = Number(watermarkSize);
      fd.append("options", JSON.stringify(opts));

      const csrf = getCsrfToken();
      const headers: Record<string, string> = { "X-Idempotency-Key": makeIdempotencyKey() };
      if (csrf) headers["X-CSRF-Token"] = csrf;

      setProgressPct(55);
      const res = await fetch(apiUrl(`/api/pdf-tools/${selected}`), {
        method: "POST",
        credentials: "include",
        headers,
        body: fd,
      });

      if (!res.ok) {
        let message = `Operation failed (${res.status})`;
        try {
          message = (await res.json()).detail || message;
        } catch {}
        throw new Error(message);
      }

      setProgressPct(88);
      const contentType = res.headers.get("content-type") || "";
      const outName = res.headers.get("x-pdf-output-filename") || `${selected}_output.pdf`;
      const vaultId = res.headers.get("x-vault-file-id");
      const savingsPct = res.headers.get("x-savings-percent");
      const origSize = res.headers.get("x-original-size");
      const outSize = res.headers.get("x-output-size");
      const sigFp = res.headers.get("x-signature-fingerprint");
      const redactedCount = res.headers.get("x-redacted-matches");

      if (contentType.includes("application/json") && !forceDownloadBinary) {
        const data = await res.json();
        setJsonResult({ tool: selected, data });
        if (selected === "forms" && Array.isArray(data?.fields)) {
          const fv: Record<string, string> = {};
          data.fields.forEach((f: any) => {
            fv[f.name] = f.value || "";
          });
          setFormValues(fv);
        }
        setNotice({
          type: "success",
          message: `${tool.name} finished locally.${vaultId ? " Copy also saved to Central File Storage (Exports)." : ""}`,
        });
      } else {
        const blob = await res.blob();
        const savedMsg = await saveBlobLocally(blob, outName);
        const extras: string[] = [];
        if (savingsPct && origSize && outSize) {
          extras.push(`Reduced ${formatBytes(Number(origSize))} → ${formatBytes(Number(outSize))} (${savingsPct}% smaller).`);
        }
        if (sigFp) extras.push(`PKCS#7 SHA-256 Fingerprint: ${sigFp.slice(0, 23)}...`);
        if (redactedCount) extras.push(`Permanently redacted ${redactedCount} match(es) — underlying text destroyed.`);
        if (vaultId) extras.push("Copy also saved to Central File Storage (Exports).");
        setNotice({ type: "success", message: `${savedMsg} ${extras.join(" ")}`.trim() });
      }
      setProgressPct(100);
      loadEnginesAndActivity();
    } catch (e: any) {
      setNotice({ type: "error", message: e?.message || "Could not process this file." });
    } finally {
      setBusy(false);
      setTimeout(() => {
        setProgressPct(0);
        setProgressLabel("");
      }, 600);
    }
  };

  const downloadJsonResult = () => {
    if (!jsonResult) return;
    const blob = new Blob([JSON.stringify(jsonResult.data, null, 2)], { type: "application/json;charset=utf-8" });
    void saveBlobLocally(blob, `${jsonResult.tool}_result.json`);
  };

  const fields = tool.fields || [];
  const totalBatchBytes = files.reduce((s, f) => s + f.size, 0);

  return (
    <div className="pdfstudio">
      {/* Header Banner */}
      <div className="pdfstudio-hero">
        <div>
          <span className="pdfstudio-kicker">
            <ShieldCheck size={14} /> 100% OFFLINE LOCAL PDF ENGINE
          </span>
          <h2>LoveneetSuite PDF Studio</h2>
          <p>
            All 7 document suites — Organize, Optimize, Convert, Edit, Cryptographic Security, and Offline PDF Intelligence — running locally with zero cloud uploads.
          </p>
        </div>
        <div className="pdfstudio-hero-right">
          <div className="pdfstudio-offline-badge">
            <LockKeyhole size={18} />
            <div>
              <b>Air-Gapped Ready</b>
              <small>No external APIs or cloud uploads</small>
            </div>
          </div>
          <button
            type="button"
            className={`pdfstudio-icon-btn ${showEnginesDrawer ? "active" : ""}`}
            onClick={() => {
              setShowEnginesDrawer((v) => !v);
              setShowActivityDrawer(false);
            }}
          >
            <Cpu size={15} /> Local Engines & AI
          </button>
          <button
            type="button"
            className={`pdfstudio-icon-btn ${showActivityDrawer ? "active" : ""}`}
            onClick={() => {
              setShowActivityDrawer((v) => !v);
              setShowEnginesDrawer(false);
              loadEnginesAndActivity();
            }}
          >
            <Activity size={15} /> Activity ({activityLogs.length})
          </button>
        </div>
      </div>

      {/* Collapsible Local Engines & Local AI Config Drawer */}
      {showEnginesDrawer && (
        <section className="pdfstudio-drawer">
          <div className="pdfstudio-drawer-head">
            <h4>
              <Cpu size={16} color="#38bdf8" /> Installed Local Processing Engines & Optional Loopback AI
            </h4>
            <button type="button" className="pdfstudio-mini-btn" onClick={loadEnginesAndActivity}>
              <RefreshCw size={13} /> Refresh
            </button>
          </div>
          <div className="pdfstudio-engine-grid">
            {engineStatus &&
              (engineStatus.engines || []).map((info) => (
                <div key={info.id} className={`pdfstudio-engine-card ${info.available ? "ok" : "optional"}`}>
                  <strong>
                    <span>{info.name}{info.version ? ` (${info.version})` : ""}</span>
                    <span className={info.available ? "pdfstudio-dot-ok" : "pdfstudio-dot-warn"}>
                      {info.available ? "ACTIVE" : "FALLBACK"}
                    </span>
                  </strong>
                  <small>{info.role}</small>
                </div>
              ))}
          </div>
          <div className="pdfstudio-ai-bar">
            <label>
              Optional Local LLM Endpoint (Loopback Only: 127.0.0.1 / localhost)
              <input
                type="text"
                value={localAiEndpoint}
                onChange={(e) => setLocalAiEndpoint(e.target.value)}
                placeholder="e.g. http://127.0.0.1:11434 (Ollama) or http://127.0.0.1:8080 (llama.cpp)"
              />
            </label>
            <label>
              Local Model Name (CPU-compatible)
              <input
                type="text"
                value={localAiModel}
                onChange={(e) => setLocalAiModel(e.target.value)}
                placeholder="e.g. llama3.2:3b, qwen2.5:3b, mistral"
              />
            </label>
          </div>
          <small style={{ color: "#94a3b8", fontSize: 11.5 }}>
            Core PDF tools, extractive summarization, PDF Q&A, invoice/bank/table extraction, and contract comparison work on CPU with zero AI server required. External cloud URLs are strictly rejected.
          </small>
        </section>
      )}

      {/* Collapsible Sanitized Activity Log Drawer */}
      {showActivityDrawer && (
        <section className="pdfstudio-drawer">
          <div className="pdfstudio-drawer-head">
            <h4>
              <Activity size={16} color="#38bdf8" /> Local Processing Activity Log (Sanitized — No Document Contents Logged)
            </h4>
            <button type="button" className="pdfstudio-mini-btn" onClick={() => setShowActivityDrawer(false)}>
              <X size={13} /> Close
            </button>
          </div>
          {!activityLogs.length ? (
            <small style={{ color: "#94a3b8" }}>No PDF Studio operations recorded in this session yet.</small>
          ) : (
            <div className="pdfstudio-data-table-wrap">
              <table className="pdfstudio-activity-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Tool</th>
                    <th>User</th>
                    <th>Files</th>
                    <th>In / Out</th>
                    <th>Duration</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {activityLogs.slice(0, 20).map((log) => (
                    <tr key={log.id}>
                      <td>{new Date(log.createdAt).toLocaleTimeString()}</td>
                      <td><strong>{log.tool}</strong></td>
                      <td>{log.actor}</td>
                      <td>{log.fileCount}</td>
                      <td>{formatBytes(log.inputBytes)} → {formatBytes(log.outputBytes)}</td>
                      <td>{log.durationMs} ms</td>
                      <td style={{ color: log.status === "success" ? "#4ade80" : "#f87171" }}>
                        {log.status === "success" ? "Success" : log.errorSummary || "Error"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Global Notice */}
      {notice && (
        <div className={`pdfstudio-notice ${notice.type}`}>
          <span>
            {notice.type === "success" ? (
              <CheckCircle2 size={18} />
            ) : notice.type === "error" ? (
              <AlertCircle size={18} />
            ) : (
              <AlertTriangle size={18} />
            )}
          </span>
          <span>{notice.message}</span>
          <button type="button" onClick={() => setNotice(null)}>
            <X size={16} />
          </button>
        </div>
      )}

      {/* Section Filter Tabs & Search */}
      <div className="pdfstudio-filterbar">
        <div className="pdfstudio-tabs">
          <button
            type="button"
            className={`pdfstudio-tab ${activeSection === "ALL" ? "active" : ""}`}
            onClick={() => setActiveSection("ALL")}
          >
            All 7 Suites ({visibleTools.length})
          </button>
          {SECTIONS.map((sec) => {
            const Icon = sec.icon;
            const count = visibleTools.filter((t) => t.section === sec.id || t.alsoIn?.includes(sec.id)).length;
            return (
              <button
                key={sec.id}
                type="button"
                className={`pdfstudio-tab ${activeSection === sec.id ? "active" : ""}`}
                onClick={() => setActiveSection(sec.id)}
              >
                <Icon size={14} /> {sec.label} ({count})
              </button>
            );
          })}
        </div>
        <div className="pdfstudio-search">
          <Search size={14} />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter tools (e.g. AES, OCR, invoice)..."
          />
          {searchQuery && (
            <button type="button" onClick={() => setSearchQuery("")} style={{ background: "none", border: 0, color: "#94a3b8", cursor: "pointer" }}>
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      {/* Tool Groups */}
      <div className="pdfstudio-groups">
        {SECTIONS.filter((sec) => activeSection === "ALL" || activeSection === sec.id).map((sec, idx) => {
          const Icon = sec.icon;
          const items = visibleTools.filter((t) => t.section === sec.id || (activeSection === sec.id && t.alsoIn?.includes(sec.id)));
          if (!items.length) return null;
          return (
            <section className="pdfstudio-group" key={sec.id}>
              <header>
                <span className={`pdfstudio-group-icon tone-${idx % 7}`}>
                  <Icon size={18} />
                </span>
                <div>
                  <h3>{sec.label}</h3>
                  <small>{items.length} local tool(s)</small>
                </div>
              </header>
              <div className="pdfstudio-toolgrid">
                {items.map((t) => (
                  <button
                    key={`${sec.id}-${t.id}`}
                    type="button"
                    className={`pdfstudio-tool ${selected === t.id ? "selected" : ""}`}
                    onClick={() => chooseTool(t.id)}
                  >
                    <b>
                      <span>{t.name}</span>
                      {t.batchCapable && <span className="pdfstudio-batch-tag">Batch</span>}
                    </b>
                    <span>{t.description}</span>
                  </button>
                ))}
              </div>
            </section>
          );
        })}
      </div>

      {/* Active Tool Workspace */}
      <section className="pdfstudio-workspace" ref={workspaceRef}>
        <div className="pdfstudio-work-head">
          <div>
            <span className="pdfstudio-kicker">{tool.section} · ACTIVE WORKFLOW</span>
            <h3>{tool.name}</h3>
            <p>{tool.description}</p>
          </div>
          <div className="pdfstudio-work-meta">
            <span className="pdfstudio-count">
              {files.length} file(s){files.length ? ` · ${formatBytes(totalBatchBytes)}` : ""}
            </span>
            {files.length > 0 && (
              <button
                type="button"
                className="pdfstudio-mini-btn danger"
                onClick={() => {
                  setFiles([]);
                  setJsonResult(null);
                  setNotice(null);
                }}
              >
                <Trash2 size={13} /> Clear Queue
              </button>
            )}
          </div>
        </div>

        {tool.hint && (
          <div className="pdfstudio-notice info" style={{ margin: 0 }}>
            <FileCheck2 size={16} />
            <span>{tool.hint}</span>
          </div>
        )}

        {/* Drag and Drop Upload Area */}
        <label
          className={`pdfstudio-drop ${dragging ? "dragging" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            addFiles(e.dataTransfer.files);
          }}
        >
          <input
            type="file"
            accept={tool.accept || ".pdf,application/pdf"}
            multiple={Boolean(tool.multiple)}
            onChange={(e) => {
              if (e.target.files) addFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <Upload size={26} />
          <b>Drag & drop {tool.multiple ? "file(s)" : "a file"} here, or click to browse</b>
          <span>
            Accepted: {tool.accept || ".pdf"} · {tool.multiple ? "Multiple files & batch mode supported (up to 50)" : "Single document workflow"}
          </span>
          <small>Max 100 MB per file · Processed locally · Original files remain untouched</small>
        </label>

        {/* Uploaded File Queue */}
        {files.length > 0 && (
          <div className="pdfstudio-queue">
            <div className="pdfstudio-queue-head">
              <span>Selected Files Queue ({files.length})</span>
              <span>{tool.multiple ? "Use arrows to adjust processing order" : "Ready"}</span>
            </div>
            {files.map((f, idx) => (
              <div className="pdfstudio-queue-item" key={`${f.name}-${idx}`}>
                <FileText size={15} color="#7dd3fc" />
                <span className="fname">
                  {idx + 1}. {f.name}
                </span>
                <span className="fsize">{formatBytes(f.size)}</span>
                {files.length > 1 && (
                  <>
                    <button type="button" className="pdfstudio-mini-btn" onClick={() => moveFile(idx, -1)} disabled={idx === 0} title="Move Up">
                      <ChevronUp size={13} />
                    </button>
                    <button type="button" className="pdfstudio-mini-btn" onClick={() => moveFile(idx, 1)} disabled={idx === files.length - 1} title="Move Down">
                      <ChevronDown size={13} />
                    </button>
                  </>
                )}
                <button type="button" className="pdfstudio-mini-btn danger" onClick={() => removeFile(idx)} title="Remove file">
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Multi-Page Document Preview & Live Inspector */}
        {(inspectInfo || thumbs.length > 0 || thumbsLoading) && (
          <div className="pdfstudio-preview-box">
            <div className="pdfstudio-inspect-bar">
              <strong style={{ fontSize: 12.5, color: "#f1f5f9" }}>
                Document Preview & Inspector {inspectInfo ? `— ${inspectInfo.filename}` : ""}
              </strong>
              <div className="pdfstudio-inspect-stats">
                {inspectInfo && (
                  <>
                    <span className="pdfstudio-stat-chip">
                      Pages: <b>{inspectInfo.pageCount || totalPreviewPages}</b>
                    </span>
                    <span className={`pdfstudio-stat-chip ${inspectInfo.encrypted ? "warn" : ""}`}>
                      <KeyRound size={12} /> {inspectInfo.encrypted ? "Password Locked" : "Unlocked"}
                    </span>
                    <span className={`pdfstudio-stat-chip ${inspectInfo.hasSelectableText ? "good" : "warn"}`}>
                      {inspectInfo.hasSelectableText ? "Selectable Text Detected" : "Scanned / Image PDF (OCR recommended)"}
                    </span>
                    {inspectInfo.formFields.length > 0 && (
                      <span className="pdfstudio-stat-chip good">
                        Form Fields: <b>{inspectInfo.formFields.length}</b>
                      </span>
                    )}
                    {inspectInfo.signatures.signed && (
                      <span className={`pdfstudio-stat-chip ${inspectInfo.signatures.valid ? "good" : "warn"}`}>
                        <ShieldCheck size={12} />{" "}
                        {inspectInfo.signatures.valid
                          ? `Verified PKCS#7 (${inspectInfo.signatures.signatureCount})`
                          : "Signature Tampered / Invalid"}
                      </span>
                    )}
                  </>
                )}
              </div>
            </div>

            {thumbsLoading && <small style={{ color: "#93c5fd" }}>Rendering local page thumbnails...</small>}

            {thumbs.length > 0 && (
              <>
                <small style={{ color: "#94a3b8", fontSize: 11 }}>
                  Showing {thumbs.length} of {totalPreviewPages} page(s).{" "}
                  {fields.includes("pages") ? "Click any thumbnail to toggle its page number in your selection." : "Click zoom to inspect a page."}
                </small>
                <div className="pdfstudio-thumb-strip">
                  {thumbs.map((th) => {
                    const isPicked = fields.includes("pages") && pickedPagesSet.has(th.pageNumber);
                    const isHi = highlightedPage === th.pageNumber;
                    return (
                      <div
                        key={th.pageNumber}
                        className={`pdfstudio-thumb ${isPicked ? "picked" : ""} ${isHi ? "highlighted" : ""}`}
                        onClick={() => {
                          if (fields.includes("pages")) togglePageSelection(th.pageNumber);
                          else setLightboxPage(th);
                        }}
                      >
                        <img src={th.dataUrl} alt={`Page ${th.pageNumber}`} />
                        <div className="pdfstudio-thumb-foot">
                          <span>Page {th.pageNumber}</span>
                          <button
                            type="button"
                            className="pdfstudio-mini-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              setLightboxPage(th);
                            }}
                            title="Zoom page"
                          >
                            <ZoomIn size={12} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        )}

        {/* Tool-Specific Settings */}
        {fields.length > 0 && (
          <div className="pdfstudio-options">
            {fields.includes("pages") && (
              <label>
                Page Numbers / Ranges
                <input
                  type="text"
                  value={pages}
                  onChange={(e) => setPages(e.target.value)}
                  placeholder={selected === "split" ? "e.g. 1-2;3-5 (blank = 1 PDF per page)" : "e.g. 1,3-5 (blank = all pages)"}
                />
              </label>
            )}

            {fields.includes("order") && (
              <label>
                New Page Sequence (comma-separated)
                <input type="text" value={order} onChange={(e) => setOrder(e.target.value)} placeholder="e.g. 3,1,2,4" />
              </label>
            )}

            {fields.includes("angle") && (
              <label>
                Rotation Angle
                <select value={angle} onChange={(e) => setAngle(e.target.value)}>
                  <option value="90">90° Clockwise</option>
                  <option value="180">180° Upside Down</option>
                  <option value="270">270° Clockwise (90° CCW)</option>
                </select>
              </label>
            )}

            {fields.includes("copies") && (
              <label>
                Extra Duplicate Copies per Selected Page
                <input type="number" min="1" max="20" value={copies} onChange={(e) => setCopies(e.target.value)} />
              </label>
            )}

            {fields.includes("insertAfterPage") && (
              <label>
                Insert After Page # (0 = before page 1)
                <input type="number" min="0" value={insertAfterPage} onChange={(e) => setInsertAfterPage(e.target.value)} />
              </label>
            )}

            {fields.includes("blankCount") && (
              <label>
                Blank Pages to Insert (when uploading 1 PDF)
                <input type="number" min="1" max="20" value={blankCount} onChange={(e) => setBlankCount(e.target.value)} />
              </label>
            )}

            {fields.includes("pageSize") && (
              <label>
                Output PDF Page Size
                <select value={pageSize} onChange={(e) => setPageSize(e.target.value)}>
                  <option value="fit">Fit to Image Dimensions (Original)</option>
                  <option value="a4">Standard A4 (595 × 842 pt)</option>
                  <option value="letter">US Letter (612 × 792 pt)</option>
                </select>
              </label>
            )}

            {fields.includes("enhanceScan") && (
              <div className="pdfstudio-checkrow">
                <label>
                  <input type="checkbox" checked={enhanceScan} onChange={(e) => setEnhanceScan(e.target.checked)} />
                  Auto-enhance contrast & sharpen scanned pages
                </label>
              </div>
            )}

            {fields.includes("preset") && (
              <label>
                Compression Preset (Ghostscript)
                <select value={preset} onChange={(e) => setPreset(e.target.value)}>
                  <option value="screen">Extreme Compression (72 DPI — smallest)</option>
                  <option value="ebook">Recommended / Balanced (150 DPI)</option>
                  <option value="printer">High Quality Print (300 DPI)</option>
                  <option value="prepress">Prepress Archival (300 DPI color-preserving)</option>
                </select>
              </label>
            )}

            {fields.includes("customDpi") && (
              <label>
                Custom Target DPI (Optional, 50–600)
                <input
                  type="number"
                  min="50"
                  max="600"
                  value={customDpi}
                  onChange={(e) => setCustomDpi(e.target.value)}
                  placeholder="Leave blank to use preset DPI"
                />
              </label>
            )}

            {fields.includes("ocrMode") && (
              <label>
                Offline OCR Output Mode
                <select value={ocrMode} onChange={(e) => setOcrMode(e.target.value as any)}>
                  <option value="searchable-pdf">Searchable PDF (Run Local Tesseract + Embed Text Layer)</option>
                  <option value="ocr-txt">Plain Text File (.txt via Local Tesseract WASM)</option>
                  <option value="extract-only">Fast Text Extraction (Existing Selectable Text Only)</option>
                </select>
              </label>
            )}

            {fields.includes("rasterFlatten") && (
              <div className="pdfstudio-checkrow full">
                <label>
                  <input type="checkbox" checked={rasterFlatten} onChange={(e) => setRasterFlatten(e.target.checked)} />
                  Deep Flatten Annotations via Ghostscript (in addition to AcroForm flattening)
                </label>
              </div>
            )}

            {fields.includes("metaFields") && (
              <>
                <label>
                  Document Title
                  <input type="text" value={metaTitle} onChange={(e) => setMetaTitle(e.target.value)} placeholder="Title" />
                </label>
                <label>
                  Author
                  <input type="text" value={metaAuthor} onChange={(e) => setMetaAuthor(e.target.value)} placeholder="Author" />
                </label>
                <label>
                  Subject
                  <input type="text" value={metaSubject} onChange={(e) => setMetaSubject(e.target.value)} placeholder="Subject" />
                </label>
                <label>
                  Keywords (comma-separated)
                  <input type="text" value={metaKeywords} onChange={(e) => setMetaKeywords(e.target.value)} placeholder="invoice, 2026, finance" />
                </label>
                <label className="full">
                  Creator Application
                  <input type="text" value={metaCreator} onChange={(e) => setMetaCreator(e.target.value)} placeholder="Loveneet Suite" />
                </label>
              </>
            )}

            {fields.includes("dpi") && (
              <label>
                Image Render Resolution (DPI)
                <select value={dpi} onChange={(e) => setDpi(e.target.value)}>
                  <option value="96">96 DPI (Fast / Web)</option>
                  <option value="150">150 DPI (Standard)</option>
                  <option value="220">220 DPI (High Quality)</option>
                  <option value="300">300 DPI (Print Quality)</option>
                </select>
              </label>
            )}

            {fields.includes("fontSize") && (
              <label>
                Base Font Size (pt)
                <input type="number" min="7" max="24" step="0.5" value={fontSize} onChange={(e) => setFontSize(e.target.value)} />
              </label>
            )}

            {fields.includes("cropMargins") && (
              <>
                <label>
                  Top Margin Crop (pt)
                  <input type="number" min="0" max="250" value={marginTop} onChange={(e) => setMarginTop(e.target.value)} />
                </label>
                <label>
                  Bottom Margin Crop (pt)
                  <input type="number" min="0" max="250" value={marginBottom} onChange={(e) => setMarginBottom(e.target.value)} />
                </label>
                <label>
                  Left Margin Crop (pt)
                  <input type="number" min="0" max="250" value={marginLeft} onChange={(e) => setMarginLeft(e.target.value)} />
                </label>
                <label>
                  Right Margin Crop (pt)
                  <input type="number" min="0" max="250" value={marginRight} onChange={(e) => setMarginRight(e.target.value)} />
                </label>
              </>
            )}

            {fields.includes("pageNumOpts") && (
              <>
                <label>
                  Position
                  <select value={numPosition} onChange={(e) => setNumPosition(e.target.value)}>
                    <option value="bottom-center">Bottom Center</option>
                    <option value="bottom-right">Bottom Right</option>
                    <option value="bottom-left">Bottom Left</option>
                    <option value="top-center">Top Center</option>
                    <option value="top-right">Top Right</option>
                    <option value="top-left">Top Left</option>
                  </select>
                </label>
                <label>
                  Format Template ({`{n}`} = current, {`{total}`} = total)
                  <input type="text" value={numFormat} onChange={(e) => setNumFormat(e.target.value)} />
                </label>
                <label>
                  Starting Page Number
                  <input type="number" min="1" value={numStart} onChange={(e) => setNumStart(e.target.value)} />
                </label>
              </>
            )}

            {fields.includes("watermarkOpts") && (
              <>
                <label>
                  Watermark Text
                  <input type="text" value={watermarkText} onChange={(e) => setWatermarkText(e.target.value)} />
                </label>
                <label>
                  Opacity (0.05 – 1.0)
                  <input type="number" min="0.05" max="1" step="0.05" value={watermarkOpacity} onChange={(e) => setWatermarkOpacity(e.target.value)} />
                </label>
                <label>
                  Font Size (pt)
                  <input type="number" min="12" max="96" value={watermarkSize} onChange={(e) => setWatermarkSize(e.target.value)} />
                </label>
                <label>
                  Rotation Angle (degrees)
                  <input type="number" min="-90" max="90" value={watermarkRotation} onChange={(e) => setWatermarkRotation(e.target.value)} />
                </label>
              </>
            )}

            {fields.includes("editTextOpts") && (
              <>
                <label className="full">
                  Text / Annotation Note
                  <input type="text" value={editText} onChange={(e) => setEditText(e.target.value)} />
                </label>
                <label>
                  X Coordinate (points from left)
                  <input type="number" min="8" value={editX} onChange={(e) => setEditX(e.target.value)} />
                </label>
                <label>
                  Y Coordinate (points from bottom)
                  <input type="number" min="8" value={editY} onChange={(e) => setEditY(e.target.value)} />
                </label>
                <div className="pdfstudio-checkrow full">
                  <label>
                    <input type="checkbox" checked={calloutBox} onChange={(e) => setCalloutBox(e.target.checked)} />
                    Draw highlighted annotation callout box around text
                  </label>
                </div>
              </>
            )}

            {fields.includes("imageOverlayOpts") && (
              <>
                <label>
                  X Position (points from left)
                  <input type="number" min="0" value={imgX} onChange={(e) => setImgX(e.target.value)} />
                </label>
                <label>
                  Y Position (points from bottom)
                  <input type="number" min="0" value={imgY} onChange={(e) => setImgY(e.target.value)} />
                </label>
                <label>
                  Image Width (points, aspect ratio preserved)
                  <input type="number" min="20" max="500" value={imgWidth} onChange={(e) => setImgWidth(e.target.value)} />
                </label>
                <label>
                  Opacity (0.1 – 1.0)
                  <input type="number" min="0.1" max="1" step="0.1" value={imgOpacity} onChange={(e) => setImgOpacity(e.target.value)} />
                </label>
              </>
            )}

            {fields.includes("headerFooterOpts") && (
              <>
                <label>
                  Header Text ({`{page}`}, {`{total}`}, {`{date}`})
                  <input type="text" value={headerText} onChange={(e) => setHeaderText(e.target.value)} />
                </label>
                <label>
                  Footer Text ({`{page}`}, {`{total}`}, {`{date}`})
                  <input type="text" value={footerText} onChange={(e) => setFooterText(e.target.value)} />
                </label>
              </>
            )}

            {fields.includes("protectOpts") && (
              <>
                <label>
                  User Open Password (AES-256, min 4 chars)
                  <input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} placeholder="Enter strong password" />
                </label>
                <label>
                  Owner Permissions Password (optional)
                  <input type="password" value={ownerPassword} onChange={(e) => setOwnerPassword(e.target.value)} placeholder="Defaults to user password" />
                </label>
                <div className="pdfstudio-checkrow full">
                  <label><input type="checkbox" checked={allowPrint} onChange={(e) => setAllowPrint(e.target.checked)} /> Allow High-Res Printing</label>
                  <label><input type="checkbox" checked={allowCopy} onChange={(e) => setAllowCopy(e.target.checked)} /> Allow Text Copy</label>
                  <label><input type="checkbox" checked={allowModify} onChange={(e) => setAllowModify(e.target.checked)} /> Allow Modifying</label>
                  <label><input type="checkbox" checked={allowAnnotate} onChange={(e) => setAllowAnnotate(e.target.checked)} /> Allow Annotations</label>
                  <label><input type="checkbox" checked={allowForms} onChange={(e) => setAllowForms(e.target.checked)} /> Allow Form Filling</label>
                </div>
              </>
            )}

            {fields.includes("signOpts") && (
              <>
                <label>
                  Signer Common Name (CN)
                  <input type="text" value={signerName} onChange={(e) => setSignerName(e.target.value)} />
                </label>
                <label>
                  Organization (O)
                  <input type="text" value={signerOrg} onChange={(e) => setSignerOrg(e.target.value)} />
                </label>
                <label>
                  Signing Reason
                  <input type="text" value={signReason} onChange={(e) => setSignReason(e.target.value)} />
                </label>
                <label>
                  Location
                  <input type="text" value={signLocation} onChange={(e) => setSignLocation(e.target.value)} />
                </label>
                <label>
                  Visual Stamp Page #
                  <input type="number" min="1" value={signPage} onChange={(e) => setSignPage(e.target.value)} />
                </label>
                <label>
                  PKCS#12 (.p12 / .pfx) Password (if uploaded)
                  <input type="password" value={certPassword} onChange={(e) => setCertPassword(e.target.value)} placeholder="Only needed if you attached a .p12/.pfx cert" />
                </label>
                <div className="pdfstudio-checkrow full">
                  <label>
                    <input type="checkbox" checked={visualStamp} onChange={(e) => setVisualStamp(e.target.checked)} />
                    Include visible cryptographic signature stamp on the page (in addition to PKCS#7 detached signature)
                  </label>
                </div>
              </>
            )}

            {fields.includes("redactTerms") && (
              <label className="full">
                Words or Phrases to Permanently Redact (separate multiple terms with commas or new lines)
                <textarea
                  rows={3}
                  value={redactTerms}
                  onChange={(e) => setRedactTerms(e.target.value)}
                  placeholder="e.g. SSN-123-45-6789, Confidential Price, John Doe"
                />
              </label>
            )}

            {fields.includes("question") && (
              <label className="full">
                Question About This PDF Document
                <input
                  type="text"
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  placeholder="e.g. What is the payment deadline or total contract value?"
                />
              </label>
            )}

            {fields.includes("targetLanguage") && (
              <label>
                Target Translation Language
                <select value={targetLanguage} onChange={(e) => setTargetLanguage(e.target.value)}>
                  <option value="Spanish">Spanish</option>
                  <option value="French">French</option>
                  <option value="German">German</option>
                  <option value="Hindi">Hindi</option>
                  <option value="Portuguese">Portuguese</option>
                  <option value="Arabic">Arabic</option>
                  <option value="Chinese">Chinese (Simplified)</option>
                  <option value="Japanese">Japanese</option>
                  <option value="English">English</option>
                </select>
              </label>
            )}

            {fields.includes("password") && (
              <label>
                {selected === "unlock" ? "Known PDF Password (Required)" : "PDF Open Password (Only if source PDF is encrypted)"}
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={selected === "unlock" ? "Enter current PDF password" : "Leave blank for unlocked PDFs"}
                />
              </label>
            )}
          </div>
        )}

        {/* Output Folder & Vault Saving Bar */}
        <div className="pdfstudio-output-bar">
          <div className="pdfstudio-output-left">
            <button type="button" className="pdfstudio-mini-btn" onClick={pickOutputDirectory}>
              <FolderOpen size={14} /> {outputDirName ? `Output Folder: ${outputDirName}` : "Choose Custom Output Folder"}
            </button>
            {outputDirName && (
              <button
                type="button"
                className="pdfstudio-mini-btn"
                onClick={() => {
                  setOutputDirHandle(null);
                  setOutputDirName("");
                }}
              >
                Reset to Browser Downloads
              </button>
            )}
          </div>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12, color: "#cbd5e1", cursor: "pointer" }}>
            <input type="checkbox" checked={saveToVault} onChange={(e) => setSaveToVault(e.target.checked)} />
            <HardDrive size={14} color="#7dd3fc" /> Also save a copy to Central File Storage (Exports)
          </label>
        </div>

        {/* Progress Indicator */}
        {busy && (
          <div className="pdfstudio-progress">
            <div className="pdfstudio-progress-label">
              <span>{progressLabel || "Processing locally..."}</span>
              <span>{progressPct}%</span>
            </div>
            <div className="pdfstudio-progress-track">
              <div className="pdfstudio-progress-fill" style={{ width: `${Math.max(8, progressPct)}%` }} />
            </div>
          </div>
        )}

        {/* Action Buttons */}
        <div className="pdfstudio-actions">
          <span className="pdfstudio-actions-note">
            Original files are preserved safely. All computation runs locally on your machine / LAN server.
          </span>
          <div className="pdfstudio-run-group">
            {(selected === "invoice-extract" || selected === "bank-statement-extract") && (
              <button
                type="button"
                className="pdfstudio-secondary-btn"
                disabled={busy || !files.length}
                onClick={() => runTool({ exportFormat: "xlsx" }, true)}
              >
                <Download size={15} /> Export Directly to Excel (.xlsx)
              </button>
            )}
            {selected === "table-extract" && (
              <button
                type="button"
                className="pdfstudio-secondary-btn"
                disabled={busy || !files.length}
                onClick={() => runTool({ returnJson: false }, true)}
              >
                <Download size={15} /> Export Tables to Excel (.xlsx)
              </button>
            )}
            {(selected === "compare" || selected === "contract-compare") && (
              <button
                type="button"
                className="pdfstudio-secondary-btn"
                disabled={busy || files.length < 2}
                onClick={() => runTool({ returnJson: false }, true)}
              >
                <Download size={15} /> Download Diff Report (.txt)
              </button>
            )}
            <button
              type="button"
              className="pdfstudio-primary-btn"
              disabled={busy || !files.length}
              onClick={() => runTool()}
            >
              {busy ? "Processing Locally..." : `Run ${tool.name}`}
              <Download size={16} />
            </button>
          </div>
        </div>

        {/* STRUCTURED INLINE RESULT VIEWER */}
        {jsonResult && (
          <div className="pdfstudio-results">
            <div className="pdfstudio-results-head">
              <h4>Results — {tool.name}</h4>
              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" className="pdfstudio-mini-btn" onClick={downloadJsonResult}>
                  <Download size={13} /> Download JSON
                </button>
                <button type="button" className="pdfstudio-mini-btn" onClick={() => setJsonResult(null)}>
                  <X size={13} /> Dismiss
                </button>
              </div>
            </div>

            {/* 1. Verify Digital Signature */}
            {jsonResult.tool === "verify-signature" && (
              <>
                <div className={`pdfstudio-notice ${jsonResult.data.valid ? "success" : "error"}`} style={{ margin: 0 }}>
                  {jsonResult.data.valid ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
                  <strong>
                    {!jsonResult.data.signed
                      ? "No cryptographic PKCS#7 digital signature was found in this PDF."
                      : jsonResult.data.valid
                      ? `Cryptographic Signature VALID (${jsonResult.data.signatureCount} signature verified, ByteRange SHA-256 intact).`
                      : "Signature INVALID or document was modified after signing!"}
                  </strong>
                </div>
                {(jsonResult.data.signatures || []).map((sig: any) => (
                  <div className="pdfstudio-kv-grid" key={sig.index}>
                    <div className="pdfstudio-kv-card"><small>Signer (CN)</small><strong>{sig.signerCommonName}</strong></div>
                    <div className="pdfstudio-kv-card"><small>Organization</small><strong>{sig.organization}</strong></div>
                    <div className="pdfstudio-kv-card"><small>Issuer</small><strong>{sig.issuerCommonName}</strong></div>
                    <div className="pdfstudio-kv-card"><small>ByteRange Integrity</small><strong style={{ color: sig.integrityValid ? "#4ade80" : "#f87171" }}>{sig.integrityValid ? "INTACT (Unmodified)" : "FAILED (Tampered)"}</strong></div>
                    <div className="pdfstudio-kv-card"><small>RSA Cryptographic Check</small><strong style={{ color: sig.cryptographicValid ? "#4ade80" : "#f87171" }}>{sig.cryptographicValid ? "VERIFIED" : "FAILED"}</strong></div>
                    <div className="pdfstudio-kv-card"><small>SHA-256 Fingerprint</small><strong style={{ fontSize: 11 }}>{sig.fingerprintSha256}</strong></div>
                    <div className="pdfstudio-kv-card"><small>Valid Window</small><strong>{sig.validFrom?.slice(0, 10)} → {sig.validTo?.slice(0, 10)}</strong></div>
                    <div className="pdfstudio-kv-card"><small>Reason / Location</small><strong>{sig.reason || "—"} · {sig.location || "—"}</strong></div>
                  </div>
                ))}
              </>
            )}

            {/* 2. PDF Forms Interactive Filler */}
            {jsonResult.tool === "forms" && (
              <>
                {!jsonResult.data.fields?.length ? (
                  <div className="pdfstudio-result-box">No interactive AcroForm fields were detected in this PDF.</div>
                ) : (
                  <>
                    <div className="pdfstudio-options">
                      {jsonResult.data.fields.map((f: any) => (
                        <label key={f.name}>
                          {f.name} <small style={{ color: "#94a3b8", fontWeight: 400 }}>({f.type})</small>
                          <input
                            type="text"
                            value={formValues[f.name] ?? ""}
                            onChange={(e) => setFormValues((prev) => ({ ...prev, [f.name]: e.target.value }))}
                          />
                        </label>
                      ))}
                    </div>
                    <div className="pdfstudio-checkrow">
                      <label>
                        <input type="checkbox" checked={flattenAfterFill} onChange={(e) => setFlattenAfterFill(e.target.checked)} />
                        Flatten form fields permanently after filling
                      </label>
                      <button
                        type="button"
                        className="pdfstudio-primary-btn"
                        style={{ marginLeft: "auto" }}
                        disabled={busy}
                        onClick={() => runTool({ fieldValues: formValues, flattenAfterFill }, true)}
                      >
                        <Download size={15} /> Fill & Save PDF
                      </button>
                    </div>
                  </>
                )}
              </>
            )}

            {/* 3. Local AI Summarizer */}
            {jsonResult.tool === "ai-summarizer" && (
              <>
                <div className="pdfstudio-result-box">
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
                    <span className="pdfstudio-tag-ai">
                      {jsonResult.data.aiGeneratedSection?.label || jsonResult.data.engine}
                    </span>
                    <small style={{ color: "#94a3b8" }}>
                      {jsonResult.data.documentStats?.pageCount || 0} page(s) · {jsonResult.data.documentStats?.wordCount || 0} words · {jsonResult.data.engine}
                    </small>
                  </div>
                  <pre>{jsonResult.data.aiGeneratedSection?.text}</pre>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span className="pdfstudio-tag-extracted">Extracted Verifiable Document Quotes</span>
                  <small style={{ color: "#94a3b8" }}>Click any Page badge to inspect the original page</small>
                </div>
                {(jsonResult.data.extractedVerifiableQuotes || []).map((s: any, i: number) => (
                  <div className="pdfstudio-citation-row" key={i}>
                    <span>{s.verbatimText}</span>
                    <button type="button" className="pdfstudio-page-jump" onClick={() => jumpToVerifyPage(s.sourcePage)}>
                      Verify Page {s.sourcePage}
                    </button>
                  </div>
                ))}
              </>
            )}

            {/* 4. PDF Question Answering */}
            {jsonResult.tool === "pdf-qa" && (
              <>
                <div className="pdfstudio-result-box">
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
                    <span className="pdfstudio-tag-ai">
                      {jsonResult.data.aiGeneratedAnswer?.label || jsonResult.data.engine}
                    </span>
                    <small style={{ color: "#94a3b8" }}>{jsonResult.data.engine}</small>
                  </div>
                  <pre>{jsonResult.data.aiGeneratedAnswer?.text}</pre>
                </div>
                <span className="pdfstudio-tag-extracted">Source Document Passages (Verbatim Extracted Text)</span>
                {(jsonResult.data.sourceCitations || []).map((c: any, i: number) => (
                  <div className="pdfstudio-citation-row" key={i}>
                    <span>{c.verbatimExcerpt}</span>
                    <button type="button" className="pdfstudio-page-jump" onClick={() => jumpToVerifyPage(c.sourcePage)}>
                      Verify Page {c.sourcePage}
                    </button>
                  </div>
                ))}
              </>
            )}

            {/* 5. Translate PDF */}
            {jsonResult.tool === "translate" && (
              <>
                <span className="pdfstudio-tag-ai">
                  Translated to {jsonResult.data.targetLanguage} via {jsonResult.data.engine}
                </span>
                {jsonResult.data.aiGeneratedNotice && (
                  <small style={{ color: "#94a3b8" }}>{jsonResult.data.aiGeneratedNotice}</small>
                )}
                {(jsonResult.data.pages || []).map((p: any) => (
                  <div className="pdfstudio-result-box" key={p.pageNumber}>
                    <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
                      <strong>Page {p.pageNumber}</strong>
                      <button type="button" className="pdfstudio-page-jump" onClick={() => jumpToVerifyPage(p.pageNumber)}>
                        View Original Page
                      </button>
                    </div>
                    <pre>{p.translatedText}</pre>
                  </div>
                ))}
              </>
            )}

            {/* 6. Invoice Extraction */}
            {jsonResult.tool === "invoice-extract" && (
              <>
                <span className="pdfstudio-tag-extracted">Extracted Invoice Fields (Click Page Badge to Verify Against Source)</span>
                <div className="pdfstudio-kv-grid">
                  {Object.entries(jsonResult.data.fields || {}).map(([key, item]: any) => (
                    <div className="pdfstudio-kv-card" key={key}>
                      <small>{key}</small>
                      <strong>{item?.value || "Not detected"}</strong>
                      {item?.sourcePage && (
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                          <span style={{ fontSize: 10.5, color: "#94a3b8", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {item.verificationSnippet}
                          </span>
                          <button type="button" className="pdfstudio-page-jump" onClick={() => jumpToVerifyPage(item.sourcePage)}>
                            Pg {item.sourcePage}
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
                {jsonResult.data.lineItems?.length > 0 && (
                  <div className="pdfstudio-data-table-wrap">
                    <table className="pdfstudio-data-table">
                      <thead>
                        <tr>
                          <th>Page</th>
                          <th>Description</th>
                          <th>Qty</th>
                          <th>Unit Price</th>
                          <th>Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {jsonResult.data.lineItems.map((li: any, idx: number) => (
                          <tr key={idx}>
                            <td>
                              <button type="button" className="pdfstudio-page-jump" onClick={() => jumpToVerifyPage(li.page)}>
                                Pg {li.page}
                              </button>
                            </td>
                            <td>{li.description}</td>
                            <td>{li.quantity}</td>
                            <td>{li.unitPrice}</td>
                            <td><strong>{li.amount}</strong></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}

            {/* 7. Bank Statement Extraction */}
            {jsonResult.tool === "bank-statement-extract" && (
              <>
                <span className="pdfstudio-tag-extracted">Extracted Account & Ledger Rows ({jsonResult.data.transactionCount || 0} transactions)</span>
                <div className="pdfstudio-kv-grid">
                  {Object.entries(jsonResult.data.metadata || {}).map(([key, item]: any) => (
                    <div className="pdfstudio-kv-card" key={key}>
                      <small>{key}</small>
                      <strong>{item?.value || "Not detected"}</strong>
                      {item?.sourcePage && (
                        <button type="button" className="pdfstudio-page-jump" style={{ alignSelf: "flex-start" }} onClick={() => jumpToVerifyPage(item.sourcePage)}>
                          Verify Page {item.sourcePage}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
                <div className="pdfstudio-data-table-wrap">
                  <table className="pdfstudio-data-table">
                    <thead>
                      <tr>
                        <th>Page</th>
                        <th>Date</th>
                        <th>Description</th>
                        <th>Debit</th>
                        <th>Credit</th>
                        <th>Balance</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(jsonResult.data.transactions || []).map((tx: any, idx: number) => (
                        <tr key={idx}>
                          <td>
                            <button type="button" className="pdfstudio-page-jump" onClick={() => jumpToVerifyPage(tx.page)}>
                              Pg {tx.page}
                            </button>
                          </td>
                          <td>{tx.date}</td>
                          <td>{tx.description}</td>
                          <td style={{ color: "#fca5a5" }}>{tx.debit}</td>
                          <td style={{ color: "#6ee7b7" }}>{tx.credit}</td>
                          <td><strong>{tx.balance}</strong></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}

            {/* 8. Table Extraction */}
            {jsonResult.tool === "table-extract" && (
              <>
                <span className="pdfstudio-tag-extracted">
                  Detected {jsonResult.data.tableCount || 0} Structured Table(s) across {jsonResult.data.pageCount || 0} Page(s)
                </span>
                {(jsonResult.data.tables || []).map((tbl: any, idx: number) => (
                  <div key={idx} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                      <strong style={{ fontSize: 12.5 }}>Table #{idx + 1} (Page {tbl.pageNumber})</strong>
                      <button type="button" className="pdfstudio-page-jump" onClick={() => jumpToVerifyPage(tbl.pageNumber)}>
                        Verify Page {tbl.pageNumber}
                      </button>
                    </div>
                    <div className="pdfstudio-data-table-wrap">
                      <table className="pdfstudio-data-table">
                        <thead>
                          <tr>
                            {(tbl.headers || []).map((h: string, hi: number) => (
                              <th key={hi}>{h}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {(tbl.rows || []).map((row: string[], ri: number) => (
                            <tr key={ri}>
                              {row.map((cell, ci) => (
                                <td key={ci}>{cell}</td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
              </>
            )}

            {/* 9. Compare PDF / Contract Comparison */}
            {(jsonResult.tool === "compare" || jsonResult.tool === "contract-compare") && (
              <>
                <div className="pdfstudio-kv-grid">
                  <div className="pdfstudio-kv-card"><small>Document A</small><strong>{jsonResult.data.fileA?.name} ({jsonResult.data.fileA?.pageCount} pg)</strong></div>
                  <div className="pdfstudio-kv-card"><small>Document B</small><strong>{jsonResult.data.fileB?.name} ({jsonResult.data.fileB?.pageCount} pg)</strong></div>
                  <div className="pdfstudio-kv-card"><small>Similarity Score</small><strong style={{ color: "#38bdf8" }}>{jsonResult.data.similarityPercent}%</strong></div>
                  <div className="pdfstudio-kv-card"><small>Clause Changes</small><strong>-{jsonResult.data.summary?.removedCount} / +{jsonResult.data.summary?.addedCount}</strong></div>
                </div>
                {jsonResult.data.removedClauses?.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <strong style={{ color: "#fca5a5", fontSize: 12.5 }}>Removed Clauses (Only in Document A)</strong>
                    {jsonResult.data.removedClauses.slice(0, 30).map((c: any, idx: number) => (
                      <div className="pdfstudio-diff-del" key={idx}>
                        <b>[Pg {c.page}]</b> {c.text}
                      </div>
                    ))}
                  </div>
                )}
                {jsonResult.data.addedClauses?.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <strong style={{ color: "#6ee7b7", fontSize: 12.5 }}>Added Clauses (Only in Document B)</strong>
                    {jsonResult.data.addedClauses.slice(0, 30).map((c: any, idx: number) => (
                      <div className="pdfstudio-diff-add" key={idx}>
                        <b>[Pg {c.page}]</b> {c.text}
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}

            {/* 10. Offline OCR Preview */}
            {jsonResult.tool === "ocr" && (
              <>
                <span className="pdfstudio-tag-extracted">
                  {jsonResult.data.mode} — {jsonResult.data.pageCount} Page(s) Recognized
                </span>
                {(jsonResult.data.pages || []).map((p: any) => (
                  <div className="pdfstudio-result-box" key={p.pageNumber}>
                    <strong>Page {p.pageNumber}</strong>
                    <pre style={{ marginTop: 6 }}>{p.text || "(No text detected on this page)"}</pre>
                  </div>
                ))}
              </>
            )}
          </div>
        )}
      </section>

      <footer className="pdfstudio-foot">
        LoveneetSuite Offline PDF Studio runs 100% locally using Ghostscript, @cantoo/pdf-lib (AES-256), node-forge (PKCS#7 X.509), sharp, mammoth, docx, exceljs, pdfjs-dist, and bundled Tesseract WASM. Verify critical redactions and cryptographic signatures before sharing externally.
      </footer>

      {/* Full-Page Zoom Lightbox Modal */}
      {lightboxPage && (
        <div className="pdfstudio-modal-backdrop" onClick={() => setLightboxPage(null)}>
          <div className="pdfstudio-modal" onClick={(e) => e.stopPropagation()}>
            <div className="pdfstudio-modal-head">
              <strong>Page {lightboxPage.pageNumber} Preview</strong>
              <button type="button" className="pdfstudio-mini-btn" onClick={() => setLightboxPage(null)}>
                <X size={14} /> Close
              </button>
            </div>
            <div className="pdfstudio-modal-body">
              <img src={lightboxPage.dataUrl} alt={`Full page ${lightboxPage.pageNumber}`} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
