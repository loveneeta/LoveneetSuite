import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Download,
  Eye,
  FileSpreadsheet,
  FolderOpen,
  FolderPlus,
  HardDrive,
  History,
  Image as ImageIcon,
  Layers,
  LoaderCircle,
  Maximize2,
  Presentation,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  Sliders,
  Sparkles,
  Trash2,
  Upload,
  X,
  ZoomIn,
} from "lucide-react";
import "./image-extractor.css";
import { fileAdapter, isDesktop, storageAdapter } from "./services/platform";
import { apiUrl, getServerBaseUrl } from "./services/serverConfig";
import { getCsrfToken } from "./AuthPortal";

const API_BASE = getServerBaseUrl();

export interface DetectedImageItem {
  id: string;
  source_file: string;
  source_path: string;
  source_type: "Excel" | "PowerPoint";
  original_filename: string;
  internal_path: string;
  sheet_or_slide_name: string;
  sheet_or_slide_number: number;
  sheet_or_slide_token: string;
  location_kind: string;
  anchor_info: string;
  product_code: string;
  format: string;
  ext: string;
  width: number;
  height: number;
  megapixels: number;
  resolution_label: string;
  dpi: string | null;
  file_size: number;
  file_size_human: string;
  aspect_ratio: string;
  color_mode: string;
  has_transparency: boolean;
  has_icc_profile: boolean;
  quality: "High" | "Medium" | "Low";
  quality_label: string;
  sha256: string;
  is_duplicate: boolean;
  duplicate_of: string | null;
  duplicate_status: string;
  cropped_or_masked: boolean;
  grouped: boolean;
  has_thumbnail: boolean;
}

interface JobProgressState {
  job_id: string;
  session_id: string;
  kind: "inspect" | "extract";
  status: "queued" | "running" | "completed" | "cancelled" | "error";
  total_files: number;
  files_processed: number;
  total_detected: number;
  total_extracted: number;
  duplicates_skipped: number;
  skipped_count: number;
  errors_count: number;
  current_file: string;
  percent: number;
  message: string;
  errors: Array<{ file: string; error: string }>;
  report_rows?: ReportRowItem[];
  output_folder?: string;
  has_zip?: boolean;
}

interface ReportRowItem {
  image_id?: string;
  image_name: string;
  source_file: string;
  source_type: string;
  sheet_or_slide: string;
  width: number;
  height: number;
  format: string;
  file_size: number;
  file_size_human?: string;
  quality: string;
  export_path: string;
  relative_path?: string;
  status: string;
  reason?: string;
}

interface SourceQueueEntry {
  id: string;
  name: string;
  size: number;
  ext: string;
  file?: File;
  localPath?: string;
}

const ACCEPTED_EXTS = [".xlsx", ".xlsm", ".xltx", ".xltm", ".xls", ".pptx", ".pptm", ".ppt"];

const NAMING_TOKENS = [
  "{source}",
  "{sheet_or_slide}",
  "{seq}",
  "{product_code}",
  "{original}",
  "{sheet}",
  "{slide}",
  "{dimensions}",
  "{width}",
  "{height}",
  "{format}",
];

function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return `${(bytes / Math.pow(k, i)).toFixed(i > 0 ? 1 : 0)} ${sizes[i]}`;
}

function isExcelExt(ext: string): boolean {
  return [".xlsx", ".xlsm", ".xltx", ".xltm", ".xls"].includes(ext.toLowerCase());
}

function authFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const url = path.startsWith("http") ? path : apiUrl(path);
  const csrf = getCsrfToken();
  const headers = new Headers(init.headers || {});
  if (csrf && init.method && !["GET", "HEAD", "OPTIONS"].includes(init.method.toUpperCase())) {
    headers.set("X-CSRF-Token", csrf);
  }
  return fetch(url, { ...init, credentials: "include", headers });
}

const hasNativeDesktopExtractor = (): boolean =>
  isDesktop() && Boolean(window.electronAPI?.imageExtractor);

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  return btoa(binary);
}

function base64ToBlob(base64: string, mime: string): Blob {
  const bin = atob(base64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

const desktopMediaUrlCache = new Map<string, string>();

function ExtractorMediaImage({
  sessionId,
  imageId,
  kind,
  alt,
  className,
}: {
  sessionId: string;
  imageId: string;
  kind: "thumb" | "original";
  alt: string;
  className?: string;
}) {
  const native = hasNativeDesktopExtractor();
  const webUrl = apiUrl(`/api/image-extractor/sessions/${sessionId}/${kind === "thumb" ? "thumbnail" : "original"}/${imageId}`);
  const cacheKey = `${sessionId}:${imageId}:${kind}`;
  const [src, setSrc] = useState<string>(() => (native ? desktopMediaUrlCache.get(cacheKey) || "" : webUrl));

  useEffect(() => {
    if (!native) {
      setSrc(webUrl);
      return;
    }
    const cached = desktopMediaUrlCache.get(cacheKey);
    if (cached) {
      setSrc(cached);
      return;
    }
    let cancelled = false;
    window.electronAPI?.imageExtractor
      ?.getMediaDataUrl(sessionId, imageId, kind)
      .then((dataUrl) => {
        if (cancelled || !dataUrl) return;
        desktopMediaUrlCache.set(cacheKey, dataUrl);
        setSrc(dataUrl);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [native, webUrl, cacheKey, sessionId, imageId, kind]);

  if (!src) {
    return (
      <div
        className={className}
        style={{ display: "grid", placeItems: "center", width: "100%", height: "100%", color: "#64748b", fontSize: 11 }}
      >
        Loading...
      </div>
    );
  }
  return <img src={src} alt={alt} className={className} loading="lazy" decoding="async" />;
}

function installLightDismissFallback(dialog: HTMLDialogElement | null) {
  if (!dialog) return () => {};
  if ("closedBy" in HTMLDialogElement.prototype) return () => {};
  const outside = (e: PointerEvent) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  const onDown = (e: PointerEvent) => {
    pressedOutside = outside(e);
  };
  const onUp = (e: PointerEvent) => {
    if (pressedOutside && outside(e)) dialog.close("");
    pressedOutside = false;
  };
  dialog.addEventListener("pointerdown", onDown);
  dialog.addEventListener("pointerup", onUp);
  return () => {
    dialog.removeEventListener("pointerdown", onDown);
    dialog.removeEventListener("pointerup", onUp);
  };
}

export default function ImageExtractorTool() {
  const [activeTab, setActiveTab] = useState<"extract" | "preview" | "history" | "settings">("extract");

  // Source Queue
  const [sourceQueue, setSourceQueue] = useState<SourceQueueEntry[]>([]);
  const [isDragging, setIsDragging] = useState(false);

  // Destination management
  const [destinationFolder, setDestinationFolder] = useState<string>("");
  const browserDestHandleRef = useRef<any>(null);
  const [newFolderName, setNewFolderName] = useState<string>("");

  // Extraction & Naming Settings
  const [selectionMode, setSelectionMode] = useState<"all" | "selected" | "high_res">("all");
  const [minWidth, setMinWidth] = useState<string>("0");
  const [minHeight, setMinHeight] = useState<string>("0");
  const [skipDuplicates, setSkipDuplicates] = useState<boolean>(true);
  const [includeLayoutMaster, setIncludeLayoutMaster] = useState<boolean>(true);
  const [filenameTemplate, setFilenameTemplate] = useState<string>("{source}_{sheet_or_slide}_{seq}");
  const [createExtractedRoot, setCreateExtractedRoot] = useState<boolean>(true);
  const [organizeBySourceType, setOrganizeBySourceType] = useState<boolean>(true);
  const [organizeBySourceFile, setOrganizeBySourceFile] = useState<boolean>(true);
  const [organizeByLocation, setOrganizeByLocation] = useState<boolean>(true);
  const [overwriteExisting, setOverwriteExisting] = useState<boolean>(false);

  // Inspection & Gallery State
  const [sessionId, setSessionId] = useState<string>("");
  const [detectedImages, setDetectedImages] = useState<DetectedImageItem[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [summary, setSummary] = useState<any>(null);
  const [visibleLimit, setVisibleLimit] = useState<number>(60);

  // Gallery Filters & Sorting
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [formatFilter, setFormatFilter] = useState<string>("ALL");
  const [sourceFilter, setSourceFilter] = useState<string>("ALL");
  const [qualityFilter, setQualityFilter] = useState<string>("ALL");
  const [sortBy, setSortBy] = useState<"order" | "res_desc" | "res_asc" | "size_desc" | "size_asc">("order");

  // Job & Report State
  const [jobState, setJobState] = useState<JobProgressState | null>(null);
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [reportRows, setReportRows] = useState<ReportRowItem[]>([]);
  const [hasZip, setHasZip] = useState<boolean>(false);
  const [notice, setNotice] = useState<{ type: "success" | "error" | "info"; text: string } | null>(null);
  const [historyList, setHistoryList] = useState<any[]>([]);
  const [historyLoading, setHistoryLoading] = useState<boolean>(false);

  // Lightbox / Dialogs
  const [previewItem, setPreviewItem] = useState<DetectedImageItem | null>(null);
  const [fullResolutionMode, setFullResolutionMode] = useState<boolean>(false);
  const lightboxRef = useRef<HTMLDialogElement | null>(null);
  const newFolderDialogRef = useRef<HTMLDialogElement | null>(null);
  const overwriteDialogRef = useRef<HTMLDialogElement | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  // Load saved destination & settings
  useEffect(() => {
    storageAdapter.getSetting<string>("image_extractor_last_dest", "").then((v) => {
      if (v) setDestinationFolder(v);
    });
    storageAdapter.getSetting<string>("image_extractor_template", "").then((v) => {
      if (v) setFilenameTemplate(v);
    });
    loadHistory();
    return () => {
      if (pollTimerRef.current) window.clearInterval(pollTimerRef.current);
    };
  }, []);

  // Configure fallback light dismiss for native dialogs
  useEffect(() => {
    const c1 = installLightDismissFallback(lightboxRef.current);
    const c2 = installLightDismissFallback(newFolderDialogRef.current);
    return () => {
      c1();
      c2();
    };
  }, []);

  const loadHistory = async () => {
    setHistoryLoading(true);
    try {
      if (hasNativeDesktopExtractor()) {
        const data = await window.electronAPI!.imageExtractor!.getHistory();
        setHistoryList(data?.history || []);
      } else {
        const res = await authFetch("/api/image-extractor/history");
        if (res.ok) {
          const data = await res.json();
          setHistoryList(data.history || []);
        }
      }
    } catch {
      // Ignore network errors while offline
    } finally {
      setHistoryLoading(false);
    }
  };

  const addBrowserFiles = (files: FileList | File[]) => {
    const additions: SourceQueueEntry[] = [];
    const rejected: string[] = [];
    Array.from(files).forEach((file) => {
      const dot = file.name.lastIndexOf(".");
      const ext = dot >= 0 ? file.name.slice(dot).toLowerCase() : "";
      if (!ACCEPTED_EXTS.includes(ext)) {
        rejected.push(file.name);
        return;
      }
      if (file.name.startsWith("~$")) return;
      const resolvedPath = window.electronAPI?.fs?.getPathForFile
        ? window.electronAPI.fs.getPathForFile(file)
        : ((file as any).path || "");
      additions.push({
        id: `${file.name}_${file.size}_${Math.random().toString(36).slice(2, 7)}`,
        name: file.name,
        size: file.size,
        ext,
        file,
        localPath: resolvedPath || undefined,
      });
    });

    if (additions.length) {
      setSourceQueue((prev) => {
        const existingKeys = new Set(prev.map((x) => `${x.name}:${x.size}:${x.localPath || ""}`));
        const uniqueNew = additions.filter((a) => !existingKeys.has(`${a.name}:${a.size}:${a.localPath || ""}`));
        return [...prev, ...uniqueNew];
      });
      setNotice({
        type: "info",
        text: `Added ${additions.length} document(s). Click "Detect & Analyze Images" to inspect original embedded media.`,
      });
    }
    if (rejected.length) {
      setNotice({
        type: "error",
        text: `Skipped unsupported file(s): ${rejected.slice(0, 3).join(", ")}${rejected.length > 3 ? "..." : ""}`,
      });
    }
  };

  const handleDesktopPickFiles = async () => {
    if (!isDesktop()) {
      fileInputRef.current?.click();
      return;
    }
    const paths = await fileAdapter.pickFiles({
      title: "Select Excel & PowerPoint Documents",
      filters: [
        { name: "Office Catalogues & Presentations", extensions: ["xlsx", "xlsm", "xltx", "xltm", "xls", "pptx", "pptm", "ppt"] },
        { name: "All Files", extensions: ["*"] },
      ],
      multi: true,
    });
    if (!paths.length) return;
    const entries: SourceQueueEntry[] = paths.map((p) => {
      const parts = p.split(/[\\/]/);
      const name = parts[parts.length - 1] || p;
      const dot = name.lastIndexOf(".");
      const ext = dot >= 0 ? name.slice(dot).toLowerCase() : "";
      return { id: `${p}_${Math.random().toString(36).slice(2, 6)}`, name, size: 0, ext, localPath: p };
    });
    setSourceQueue((prev) => {
      const seen = new Set(prev.map((x) => x.localPath || x.name));
      return [...prev, ...entries.filter((e) => !seen.has(e.localPath || e.name))];
    });
  };

  const handleDesktopPickSourceFolder = async () => {
    if (!isDesktop() || !window.electronAPI?.fs?.scanOfficeFiles) {
      folderInputRef.current?.click();
      return;
    }
    const picked = await fileAdapter.pickFolder("Select Folder Containing Excel / PowerPoint Files");
    if (!picked) return;
    const res = await window.electronAPI.fs.scanOfficeFiles(picked, true);
    if (!res.success) {
      setNotice({ type: "error", text: res.error || "Could not scan folder." });
      return;
    }
    if (!res.files.length) {
      setNotice({ type: "error", text: `No supported Excel or PowerPoint files found inside "${picked}".` });
      return;
    }
    const entries: SourceQueueEntry[] = res.files.map((f) => ({
      id: `${f.fullPath}_${Math.random().toString(36).slice(2, 6)}`,
      name: f.name,
      size: f.size,
      ext: f.ext,
      localPath: f.fullPath,
    }));
    setSourceQueue((prev) => {
      const seen = new Set(prev.map((x) => x.localPath || x.name));
      return [...prev, ...entries.filter((e) => !seen.has(e.localPath || e.name))];
    });
    setNotice({ type: "info", text: `Found ${entries.length} Office document(s) in "${picked}".` });
  };

  const handlePickDestinationFolder = async () => {
    if (isDesktop()) {
      const picked = await fileAdapter.pickFolder("Select Destination Folder for Extracted Images");
      if (picked) {
        setDestinationFolder(picked);
        storageAdapter.setSetting("image_extractor_last_dest", picked);
      }
      return;
    }
    if ("showDirectoryPicker" in window) {
      try {
        const dirHandle = await (window as any).showDirectoryPicker({ mode: "readwrite" });
        browserDestHandleRef.current = dirHandle;
        setDestinationFolder(dirHandle.name);
        storageAdapter.setSetting("image_extractor_last_dest", dirHandle.name);
        setNotice({
          type: "info",
          text: `Selected browser folder "${dirHandle.name}". Extracted images will be written directly to disk in original quality.`,
        });
      } catch {
        // Cancelled by user
      }
    } else {
      setNotice({
        type: "info",
        text: "Browser folder picker is unavailable here. Extracted images will download as a structured ZIP archive.",
      });
    }
  };

  const handleCreateNewFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newFolderName.trim().replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_");
    if (!clean) return;
    try {
      if (isDesktop() && window.electronAPI?.fs?.mkdir && destinationFolder) {
        const sep = destinationFolder.includes("/") ? "/" : "\\";
        const target = `${destinationFolder.replace(/[\\/]+$/, "")}${sep}${clean}`;
        const res = await window.electronAPI.fs.mkdir(target);
        if (!res.success) throw new Error(res.error || "Could not create folder");
        setDestinationFolder(target);
        storageAdapter.setSetting("image_extractor_last_dest", target);
      } else if (browserDestHandleRef.current) {
        const subHandle = await browserDestHandleRef.current.getDirectoryHandle(clean, { create: true });
        browserDestHandleRef.current = subHandle;
        setDestinationFolder(`${destinationFolder}/${clean}`);
      } else if (destinationFolder) {
        const res = await authFetch("/api/image-extractor/folders/create", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ parent_path: destinationFolder, folder_name: clean }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Could not create folder");
        setDestinationFolder(data.path);
        storageAdapter.setSetting("image_extractor_last_dest", data.path);
      } else {
        throw new Error("Choose a base destination folder first.");
      }
      setNewFolderName("");
      newFolderDialogRef.current?.close("");
      setNotice({ type: "success", text: `Created folder "${clean}" and set as active destination.` });
    } catch (err: any) {
      setNotice({ type: "error", text: err.message || "Failed to create folder." });
    }
  };

  const pollJobUntilDone = (jobId: string, onComplete: (finalData: any) => void) => {
    if (pollTimerRef.current) window.clearInterval(pollTimerRef.current);
    const native = hasNativeDesktopExtractor();
    const tick = async () => {
      try {
        let data: any;
        if (native) {
          data = await window.electronAPI!.imageExtractor!.getJob(jobId);
          if (!data) return;
        } else {
          const res = await authFetch(`/api/image-extractor/jobs/${jobId}`);
          if (!res.ok) return;
          data = await res.json();
        }
        setJobState(data);
        if (["completed", "cancelled", "error"].includes(data.status)) {
          if (pollTimerRef.current) {
            window.clearInterval(pollTimerRef.current);
            pollTimerRef.current = null;
          }
          setIsBusy(false);
          onComplete(data);
        }
      } catch {
        // transient poll error
      }
    };
    tick();
    pollTimerRef.current = window.setInterval(tick, native ? 180 : 450);
  };

  const handleInspectQueue = async () => {
    if (!sourceQueue.length) {
      setNotice({ type: "error", text: "Add at least one Excel or PowerPoint document first." });
      return;
    }
    setIsBusy(true);
    setNotice(null);
    setReportRows([]);
    setHasZip(false);
    setVisibleLimit(60);

    try {
      let data: any;
      if (hasNativeDesktopExtractor()) {
        const payloadFiles: Array<{ localPath?: string; name?: string; dataBase64?: string }> = [];
        for (const item of sourceQueue) {
          if (item.localPath) {
            payloadFiles.push({ localPath: item.localPath, name: item.name });
          } else if (item.file) {
            const buf = await item.file.arrayBuffer();
            payloadFiles.push({ name: item.name, dataBase64: arrayBufferToBase64(buf) });
          }
        }
        data = await window.electronAPI!.imageExtractor!.inspect(payloadFiles);
      } else {
        const localOnly = sourceQueue.every((s) => Boolean(s.localPath));
        let res: Response;

        if (localOnly && isDesktop()) {
          res = await authFetch("/api/image-extractor/sessions/inspect-local", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ file_paths: sourceQueue.map((s) => s.localPath) }),
          });
        } else {
          const fd = new FormData();
          for (const item of sourceQueue) {
            if (item.file) {
              fd.append("files", item.file, item.name);
            } else if (item.localPath && window.electronAPI?.fs?.readFile) {
              const rf = await window.electronAPI.fs.readFile(item.localPath);
              if (rf.success && rf.dataBase64) {
                const bin = Uint8Array.from(atob(rf.dataBase64), (c) => c.charCodeAt(0));
                fd.append("files", new Blob([bin]), item.name);
              }
            }
          }
          res = await authFetch("/api/image-extractor/sessions/inspect-upload", {
            method: "POST",
            body: fd,
          });
        }

        data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Inspection failed.");
      }

      setSessionId(data.session_id);
      setJobState(data.job);

      pollJobUntilDone(data.job.job_id, (done) => {
        const imgs: DetectedImageItem[] = done.images || [];
        setDetectedImages(imgs);
        setSummary(done.summary || null);
        // Select non-duplicate images by default (or all if user includes duplicates)
        const initialSel = new Set(imgs.filter((i) => !skipDuplicates || !i.is_duplicate).map((i) => i.id));
        setSelectedIds(initialSel);
        if (done.status === "completed") {
          setNotice({
            type: imgs.length ? "success" : "info",
            text: done.message || `Detected ${imgs.length} images.`,
          });
          if (imgs.length > 0) {
            setActiveTab("preview");
          }
        } else if (done.status === "cancelled") {
          setNotice({ type: "info", text: "Inspection was cancelled." });
        } else {
          setNotice({ type: "error", text: done.message || "Inspection failed." });
        }
      });
    } catch (err: any) {
      setIsBusy(false);
      setNotice({ type: "error", text: err.message || "Failed to start inspection." });
    }
  };

  // Write extracted images into browser File System Access handle when user picked a browser directory
  const writeExportedFilesToBrowserDir = async (
    sid: string,
    rows: ReportRowItem[],
    dirHandle: any
  ): Promise<number> => {
    let written = 0;
    for (const r of rows) {
      if (r.status !== "Extracted" || !r.image_id) continue;
      const rel = (r.relative_path || r.image_name).split("/").filter(Boolean);
      let curr = dirHandle;
      for (let i = 0; i < rel.length - 1; i++) {
        curr = await curr.getDirectoryHandle(rel[i], { create: true });
      }
      const fname = rel[rel.length - 1];
      const fileHandle = await curr.getFileHandle(fname, { create: true });
      const writable = await fileHandle.createWritable();
      const origRes = await authFetch(`/api/image-extractor/sessions/${sid}/original/${r.image_id}`);
      const buf = await origRes.arrayBuffer();
      await writable.write(buf);
      await writable.close();
      written++;
    }
    return written;
  };

  const handleStartExtraction = async (modeOverride?: "all" | "selected" | "high_res") => {
    const activeSelectionMode = modeOverride || selectionMode;
    if (!sessionId || !detectedImages.length) {
      setNotice({ type: "error", text: "Detect images from at least one Excel or PowerPoint file first." });
      return;
    }
    if (activeSelectionMode === "selected" && selectedIds.size === 0) {
      setNotice({ type: "error", text: "No images selected. Select images in the Preview tab or switch to 'Extract All'." });
      return;
    }

    setIsBusy(true);
    setNotice(null);
    storageAdapter.setSetting("image_extractor_template", filenameTemplate);
    if (destinationFolder) storageAdapter.setSetting("image_extractor_last_dest", destinationFolder);

    const saveToServerDisk = Boolean(isDesktop() && destinationFolder.trim());
    const useBrowserDir = Boolean(!isDesktop() && browserDestHandleRef.current);

    const extractPayload = {
      destination_folder: saveToServerDisk ? destinationFolder.trim() : "",
      save_to_disk: saveToServerDisk,
      build_zip: !saveToServerDisk && !useBrowserDir,
      selection_mode: activeSelectionMode,
      selected_ids: Array.from(selectedIds),
      min_width: parseInt(minWidth || "0", 10) || 0,
      min_height: parseInt(minHeight || "0", 10) || 0,
      skip_duplicates: skipDuplicates,
      include_layout_master: includeLayoutMaster,
      filename_template: filenameTemplate,
      create_extracted_root: createExtractedRoot,
      organize_by_source_type: organizeBySourceType,
      organize_by_source_file: organizeBySourceFile,
      organize_by_location: organizeByLocation,
      overwrite_existing: overwriteExisting,
    };

    try {
      let data: any;
      if (hasNativeDesktopExtractor()) {
        data = await window.electronAPI!.imageExtractor!.extract(sessionId, extractPayload);
      } else {
        const res = await authFetch(`/api/image-extractor/sessions/${sessionId}/extract`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(extractPayload),
        });
        data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Extraction failed.");
      }

      setJobState(data.job);
      pollJobUntilDone(data.job.job_id, async (done) => {
        const rows: ReportRowItem[] = done.report_rows || [];
        setReportRows(rows);
        setHasZip(Boolean(done.has_zip));

        if (done.status === "completed") {
          if (useBrowserDir && browserDestHandleRef.current) {
            try {
              const cnt = await writeExportedFilesToBrowserDir(sessionId, rows, browserDestHandleRef.current);
              setNotice({
                type: "success",
                text: `Saved ${cnt} original image(s) directly into folder "${browserDestHandleRef.current.name}".`,
              });
            } catch (e: any) {
              setNotice({ type: "error", text: `Browser folder write failed: ${e.message}` });
            }
          } else if (done.has_zip) {
            setNotice({
              type: "success",
              text: `${done.message} Click "Download Extracted ZIP" or export your Excel/CSV report below.`,
            });
          } else {
            setNotice({ type: "success", text: done.message || "Extraction complete!" });
          }
          loadHistory();
        } else if (done.status === "cancelled") {
          setNotice({ type: "info", text: "Extraction cancelled." });
        } else {
          setNotice({ type: "error", text: done.message || "Extraction encountered errors." });
        }
      });
    } catch (err: any) {
      setIsBusy(false);
      setNotice({ type: "error", text: err.message || "Failed to extract images." });
    }
  };

  const handleCancelJob = async () => {
    if (!jobState?.job_id) return;
    if (hasNativeDesktopExtractor()) {
      await window.electronAPI!.imageExtractor!.cancelJob(jobState.job_id).catch(() => {});
    } else {
      await authFetch(`/api/image-extractor/jobs/${jobState.job_id}/cancel`, { method: "POST" }).catch(() => {});
    }
  };

  const handleDownloadZip = async () => {
    if (!sessionId) return;
    try {
      let blob: Blob;
      if (hasNativeDesktopExtractor()) {
        const { dataBase64 } = await window.electronAPI!.imageExtractor!.buildZip(sessionId);
        blob = base64ToBlob(dataBase64, "application/zip");
      } else {
        const res = await authFetch(`/api/image-extractor/sessions/${sessionId}/download-zip`);
        if (!res.ok) throw new Error("ZIP download failed.");
        blob = await res.blob();
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "Image_Extractor_Pro_Export.zip";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err: any) {
      setNotice({ type: "error", text: err.message || "Failed to download ZIP." });
    }
  };

  const handleDownloadReport = async (fmt: "xlsx" | "csv") => {
    if (!sessionId) return;
    try {
      let blob: Blob;
      if (hasNativeDesktopExtractor()) {
        const { dataBase64 } = await window.electronAPI!.imageExtractor!.buildReport(sessionId, fmt, reportRows);
        const mime =
          fmt === "csv"
            ? "text/csv;charset=utf-8"
            : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
        blob = base64ToBlob(dataBase64, mime);
      } else {
        const res = await authFetch(`/api/image-extractor/sessions/${sessionId}/report`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ format: fmt, report_rows: reportRows }),
        });
        if (!res.ok) throw new Error("Report export failed.");
        blob = await res.blob();
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fmt === "csv" ? "Image_Extraction_Report.csv" : "Image_Extraction_Report.xlsx";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err: any) {
      setNotice({ type: "error", text: err.message || "Report download failed." });
    }
  };

  const handleOpenDestination = async (folder?: string) => {
    const target = (folder || destinationFolder || "").trim();
    if (!target) return;
    if (isDesktop() && window.electronAPI?.fs?.openPath) {
      await window.electronAPI.fs.openPath(target);
      return;
    }
    await authFetch("/api/image-extractor/folders/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder: target }),
    });
  };

  // Unique Filter Options
  const availableFormats = useMemo(
    () => Array.from(new Set(detectedImages.map((i) => i.format))).sort(),
    [detectedImages]
  );
  const availableSources = useMemo(
    () => Array.from(new Set(detectedImages.map((i) => i.source_file))).sort(),
    [detectedImages]
  );

  // Filtered & Sorted Gallery Items
  const filteredImages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const minW = parseInt(minWidth || "0", 10) || 0;
    const minH = parseInt(minHeight || "0", 10) || 0;

    let list = detectedImages.filter((im) => {
      if (formatFilter !== "ALL" && im.format !== formatFilter) return false;
      if (sourceFilter !== "ALL" && im.source_file !== sourceFilter) return false;
      if (qualityFilter !== "ALL" && im.quality !== qualityFilter) return false;
      if (!includeLayoutMaster && (im.location_kind === "layout" || im.location_kind === "master")) return false;
      if (minW > 0 && im.width < minW) return false;
      if (minH > 0 && im.height < minH) return false;
      if (q) {
        const hay = `${im.original_filename} ${im.source_file} ${im.sheet_or_slide_name} ${im.product_code} ${im.format}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (sortBy === "res_desc") {
      list = [...list].sort((a, b) => b.width * b.height - a.width * a.height);
    } else if (sortBy === "res_asc") {
      list = [...list].sort((a, b) => a.width * a.height - b.width * b.height);
    } else if (sortBy === "size_desc") {
      list = [...list].sort((a, b) => b.file_size - a.file_size);
    } else if (sortBy === "size_asc") {
      list = [...list].sort((a, b) => a.file_size - b.file_size);
    }
    return list;
  }, [detectedImages, formatFilter, sourceFilter, qualityFilter, includeLayoutMaster, minWidth, minHeight, searchQuery, sortBy]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAllVisible = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      filteredImages.forEach((im) => next.add(im.id));
      return next;
    });
  };

  const deselectAllVisible = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      filteredImages.forEach((im) => next.delete(im.id));
      return next;
    });
  };

  const openPreviewDialog = (item: DetectedImageItem, fullRes = false) => {
    setPreviewItem(item);
    setFullResolutionMode(fullRes);
    lightboxRef.current?.showModal();
  };

  // Example preview path for Settings tab
  const folderStructurePreview = useMemo(() => {
    const parts: string[] = [];
    if (destinationFolder) parts.push(destinationFolder);
    if (createExtractedRoot) parts.push("Extracted Images");
    if (organizeBySourceType) parts.push("Excel");
    if (organizeBySourceFile) parts.push("Catalogue_April");
    if (organizeByLocation) parts.push("Sheet_1");
    const sampleName = filenameTemplate
      .replace("{source}", "Catalogue_April")
      .replace("{original_file}", "Catalogue_April")
      .replace("{original}", "image1")
      .replace("{original_name}", "image1")
      .replace("{product_code}", "SKU61286")
      .replace("{sku}", "SKU61286")
      .replace("{sheet}", "Sheet_1")
      .replace("{sheet_name}", "Sheet_1")
      .replace("{slide}", "Slide01")
      .replace("{slide_number}", "01")
      .replace("{sheet_or_slide}", "Sheet1")
      .replace("{seq}", "IMG001")
      .replace("{num}", "001")
      .replace("{global_seq}", "IMG0001")
      .replace("{dimensions}", "1600x1200")
      .replace("{width}", "1600")
      .replace("{height}", "1200")
      .replace("{format}", "jpg");
    parts.push(`${sampleName || "Catalogue_April_Sheet1_IMG001"}.jpg`);
    return parts.join(destinationFolder.includes("/") ? "/" : "\\");
  }, [destinationFolder, createExtractedRoot, organizeBySourceType, organizeBySourceFile, organizeByLocation, filenameTemplate]);

  return (
    <div className="imgext-root">
      {/* Capability Badges */}
      <div className="imgext-badges">
        <span className="imgext-badge"><Sparkles size={13} /> Direct OOXML & OLE2 Media Extraction</span>
        <span className="imgext-badge"><ShieldCheck size={13} /> Original Pixels · Format · Transparency Preserved</span>
        <span className="imgext-badge"><FileSpreadsheet size={13} /> Excel (.xlsx, .xlsm, .xltx, .xltm, .xls)</span>
        <span className="imgext-badge"><Presentation size={13} /> PowerPoint (.pptx, .pptm, .ppt)</span>
      </div>

      {notice && (
        <div className={`notice ${notice.type}`} style={{ marginBottom: 0 }}>
          <span>{notice.type === "success" ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}</span>
          <p>{notice.text}</p>
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss notice"><X size={16} /></button>
        </div>
      )}

      {/* Accessible Navigation Tablist */}
      <div className="imgext-tablist" role="tablist" aria-label="Image Extractor Pro sections">
        <button
          type="button"
          role="tab"
          id="imgext-tab-extract"
          className="imgext-tab"
          aria-selected={activeTab === "extract"}
          onClick={() => setActiveTab("extract")}
        >
          <Upload size={15} /> Extract Images
          {sourceQueue.length > 0 && <span className="imgext-tab-pill">{sourceQueue.length}</span>}
        </button>
        <button
          type="button"
          role="tab"
          id="imgext-tab-preview"
          className="imgext-tab"
          aria-selected={activeTab === "preview"}
          onClick={() => setActiveTab("preview")}
        >
          <ImageIcon size={15} /> Preview Gallery
          {detectedImages.length > 0 && <span className="imgext-tab-pill">{detectedImages.length}</span>}
        </button>
        <button
          type="button"
          role="tab"
          id="imgext-tab-history"
          className="imgext-tab"
          aria-selected={activeTab === "history"}
          onClick={() => {
            setActiveTab("history");
            loadHistory();
          }}
        >
          <History size={15} /> Extraction History
          {historyList.length > 0 && <span className="imgext-tab-pill">{historyList.length}</span>}
        </button>
        <button
          type="button"
          role="tab"
          id="imgext-tab-settings"
          className="imgext-tab"
          aria-selected={activeTab === "settings"}
          onClick={() => setActiveTab("settings")}
        >
          <Sliders size={15} /> Settings
        </button>
      </div>

      {/* TAB 1: EXTRACT IMAGES */}
      <div role="tabpanel" aria-labelledby="imgext-tab-extract" hidden={activeTab !== "extract"}>
        <div className="imgext-grid-2">
          {/* Source Input Panel */}
          <section className="imgext-panel">
            <div className="imgext-panel-head">
              <div>
                <h3>1. Source Excel & PowerPoint Files</h3>
                <p>Select single files, multiple documents, or an entire folder for batch extraction.</p>
              </div>
              {sourceQueue.length > 0 && (
                <button
                  type="button"
                  className="imgext-btn-secondary"
                  onClick={() => setSourceQueue([])}
                  disabled={isBusy}
                >
                  <Trash2 size={13} /> Clear
                </button>
              )}
            </div>

            <div
              className={`imgext-dropzone ${isDragging ? "dragging" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                if (e.dataTransfer.files?.length) addBrowserFiles(e.dataTransfer.files);
              }}
            >
              <div className="imgext-drop-icon"><Upload size={22} /></div>
              <strong style={{ fontSize: 13 }}>Drag & drop Excel catalogues or PowerPoint decks here</strong>
              <span style={{ fontSize: 11, color: "#8e9ab1" }}>
                Supports .xlsx, .xlsm, .xltx, .xltm, .xls, .pptx, .pptm, .ppt
              </span>
              <div className="imgext-btn-row" style={{ marginTop: 4 }}>
                <button type="button" className="imgext-btn-primary" onClick={handleDesktopPickFiles} disabled={isBusy}>
                  <Upload size={14} /> Select Files
                </button>
                <button type="button" className="imgext-btn-secondary" onClick={handleDesktopPickSourceFolder} disabled={isBusy}>
                  <FolderOpen size={14} /> Select Folder (Batch)
                </button>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept={ACCEPTED_EXTS.join(",")}
                multiple
                style={{ display: "none" }}
                onChange={(e) => {
                  if (e.target.files?.length) addBrowserFiles(e.target.files);
                  e.target.value = "";
                }}
              />
              <input
                ref={folderInputRef}
                type="file"
                {...({ webkitdirectory: "", directory: "" } as any)}
                multiple
                style={{ display: "none" }}
                onChange={(e) => {
                  if (e.target.files?.length) addBrowserFiles(e.target.files);
                  e.target.value = "";
                }}
              />
            </div>

            {sourceQueue.length > 0 && (
              <div className="imgext-file-list">
                {sourceQueue.map((item) => (
                  <div className="imgext-file-row" key={item.id}>
                    <div className="imgext-file-meta">
                      <span className={`imgext-ext-pill ${isExcelExt(item.ext) ? "excel" : "ppt"}`}>
                        {item.ext.replace(".", "")}
                      </span>
                      <span title={item.localPath || item.name}>{item.name}</span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span style={{ color: "#8492ab", fontSize: 11 }}>{item.size ? formatBytes(item.size) : "Local"}</span>
                      <button
                        type="button"
                        onClick={() => setSourceQueue((prev) => prev.filter((x) => x.id !== item.id))}
                        style={{ background: "none", border: 0, color: "#94a3b8" }}
                        aria-label={`Remove ${item.name}`}
                      >
                        <X size={14} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Destination & Action Panel */}
          <section className="imgext-panel">
            <div className="imgext-panel-head">
              <div>
                <h3>2. Destination Folder & Run</h3>
                <p>Choose any local drive or network UNC share (e.g. \\server\share\Catalogs).</p>
              </div>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div>
                <label style={{ display: "block", fontSize: 11, fontWeight: 600, color: "#aab5cb", marginBottom: 6 }}>
                  Destination Folder
                </label>
                <div className="imgext-input-group">
                  <input
                    className="imgext-input"
                    placeholder={isDesktop() ? "e.g. E:\\Extracted_Catalogs or \\\\server2012\\Share\\Images" : "Pick folder or leave blank for ZIP download"}
                    value={destinationFolder}
                    onChange={(e) => {
                      setDestinationFolder(e.target.value);
                      storageAdapter.setSetting("image_extractor_last_dest", e.target.value);
                    }}
                  />
                  <button type="button" className="imgext-btn-secondary" onClick={handlePickDestinationFolder}>
                    <HardDrive size={14} /> Browse
                  </button>
                  <button
                    type="button"
                    className="imgext-btn-secondary"
                    onClick={() => newFolderDialogRef.current?.showModal()}
                    title="Create a new subfolder inside destination"
                  >
                    <FolderPlus size={14} /> New
                  </button>
                </div>
                <small style={{ display: "block", marginTop: 6, fontSize: 11, color: "#7c8ba6" }}>
                  Preview save path: <code style={{ color: "#a5b8ff" }}>{folderStructurePreview}</code>
                </small>
              </div>

              <div className="imgext-kpis">
                <div className="imgext-kpi">
                  <small>Queued Files</small>
                  <strong>{sourceQueue.length}</strong>
                </div>
                <div className="imgext-kpi">
                  <small>Detected Images</small>
                  <strong>{detectedImages.length}</strong>
                </div>
                <div className="imgext-kpi">
                  <small>High Resolution</small>
                  <strong style={{ color: "#6ee7b7" }}>{summary?.by_quality?.High || 0}</strong>
                </div>
                <div className="imgext-kpi">
                  <small>Duplicates Found</small>
                  <strong style={{ color: "#fcd34d" }}>{summary?.duplicates || 0}</strong>
                </div>
              </div>

              <div className="imgext-btn-row" style={{ marginTop: 4 }}>
                <button
                  type="button"
                  className="imgext-btn-secondary"
                  onClick={handleInspectQueue}
                  disabled={isBusy || !sourceQueue.length}
                >
                  {isBusy && jobState?.kind === "inspect" ? <LoaderCircle size={14} className="spin" /> : <Search size={14} />}
                  Detect & Analyze Images
                </button>

                <button
                  type="button"
                  className="imgext-btn-primary"
                  onClick={() => handleStartExtraction()}
                  disabled={isBusy || !detectedImages.length}
                >
                  {isBusy && jobState?.kind === "extract" ? <LoaderCircle size={14} className="spin" /> : <Download size={14} />}
                  Extract {selectionMode === "selected" ? `${selectedIds.size} Selected` : selectionMode === "high_res" ? "High-Res" : "All"} Images
                </button>

                <button
                  type="button"
                  className="imgext-btn-secondary"
                  onClick={() => setActiveTab("settings")}
                >
                  <Settings size={14} /> Rules
                </button>
              </div>
            </div>
          </section>
        </div>

        {/* Live Progress & Summary Panel */}
        {jobState && (
          <section className="imgext-panel" style={{ marginTop: 16 }}>
            <div className="imgext-progress-wrap">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                <div style={{ fontSize: 13, fontWeight: 700 }}>
                  {jobState.kind === "inspect" ? "Document Inspection Progress" : "Image Extraction Progress"} — {jobState.percent}%
                </div>
                <div className="imgext-btn-row">
                  {isBusy && (
                    <button type="button" className="imgext-btn-danger" onClick={handleCancelJob}>
                      <X size={13} /> Cancel
                    </button>
                  )}
                  {hasZip && (
                    <button type="button" className="imgext-btn-primary" onClick={handleDownloadZip}>
                      <Download size={14} /> Download Extracted ZIP
                    </button>
                  )}
                  {destinationFolder && jobState.kind === "extract" && jobState.status === "completed" && isDesktop() && (
                    <button type="button" className="imgext-btn-secondary" onClick={() => handleOpenDestination()}>
                      <FolderOpen size={14} /> Open Folder
                    </button>
                  )}
                  {detectedImages.length > 0 && (
                    <>
                      <button type="button" className="imgext-btn-secondary" onClick={() => handleDownloadReport("xlsx")}>
                        <FileSpreadsheet size={14} /> Export XLSX Report
                      </button>
                      <button type="button" className="imgext-btn-secondary" onClick={() => handleDownloadReport("csv")}>
                        <Download size={14} /> CSV Report
                      </button>
                    </>
                  )}
                </div>
              </div>

              <label htmlFor="imgext-progress-bar" style={{ fontSize: 12, color: "#94a3b8" }}>
                {jobState.current_file ? `Processing: ${jobState.current_file}` : jobState.message}
              </label>
              <progress
                id="imgext-progress-bar"
                className="imgext-progress"
                max={100}
                value={jobState.percent}
              />

              <div className="imgext-kpis" style={{ marginTop: 6 }}>
                <div className="imgext-kpi"><small>Files Processed</small><strong>{jobState.files_processed} / {jobState.total_files}</strong></div>
                <div className="imgext-kpi"><small>Images Detected</small><strong>{jobState.total_detected}</strong></div>
                <div className="imgext-kpi"><small>Images Extracted</small><strong style={{ color: "#6ee7b7" }}>{jobState.total_extracted}</strong></div>
                <div className="imgext-kpi"><small>Duplicates Skipped</small><strong style={{ color: "#fcd34d" }}>{jobState.duplicates_skipped}</strong></div>
                <div className="imgext-kpi"><small>Skipped / Errors</small><strong style={{ color: jobState.errors_count ? "#fca5a5" : "#cbd5e1" }}>{jobState.skipped_count} / {jobState.errors_count}</strong></div>
              </div>

              {jobState.errors.length > 0 && (
                <div style={{ marginTop: 8, background: "#29141a", border: "1px solid #6b2232", borderRadius: 8, padding: 10, fontSize: 12, color: "#fecdd3" }}>
                  <strong>Warnings / File Errors:</strong>
                  <ul style={{ margin: "6px 0 0 18px", padding: 0 }}>
                    {jobState.errors.slice(0, 8).map((er, idx) => (
                      <li key={idx}><b>{er.file}</b>: {er.error}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            {reportRows.length > 0 && (
              <div style={{ marginTop: 14 }}>
                <h4 style={{ margin: "0 0 8px", fontSize: 13 }}>Extraction Summary & Report Preview ({reportRows.length} entries)</h4>
                <div className="imgext-table-wrap">
                  <table className="imgext-table">
                    <thead>
                      <tr>
                        <th>Image Name</th>
                        <th>Source File</th>
                        <th>Type</th>
                        <th>Sheet / Slide</th>
                        <th>Dimensions</th>
                        <th>Format</th>
                        <th>Size</th>
                        <th>Quality</th>
                        <th>Status</th>
                        <th>Notes / Reason</th>
                      </tr>
                    </thead>
                    <tbody>
                      {reportRows.slice(0, 200).map((r, i) => (
                        <tr key={i}>
                          <td><b>{r.image_name}</b></td>
                          <td>{r.source_file}</td>
                          <td>{r.source_type}</td>
                          <td>{r.sheet_or_slide}</td>
                          <td>{r.width} × {r.height}</td>
                          <td>{r.format}</td>
                          <td>{formatBytes(r.file_size)}</td>
                          <td>{r.quality}</td>
                          <td style={{ color: r.status === "Extracted" ? "#6ee7b7" : r.status === "Skipped" ? "#fcd34d" : "#fca5a5", fontWeight: 700 }}>
                            {r.status}
                          </td>
                          <td style={{ color: "#94a3b8" }}>{r.reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>
        )}
      </div>

      {/* TAB 2: PREVIEW GALLERY */}
      <div role="tabpanel" aria-labelledby="imgext-tab-preview" hidden={activeTab !== "preview"}>
        {!detectedImages.length ? (
          <section className="imgext-panel" style={{ textAlign: "center", padding: "48px 20px" }}>
            <ImageIcon size={36} color="#7c8cff" style={{ marginBottom: 10 }} />
            <h3 style={{ margin: "0 0 6px" }}>No Images Detected Yet</h3>
            <p style={{ color: "#8e9ab1", fontSize: 13, margin: "0 0 16px" }}>
              Upload or select Excel/PowerPoint documents on the Extract Images tab and click "Detect & Analyze Images".
            </p>
            <button type="button" className="imgext-btn-primary" onClick={() => setActiveTab("extract")}>
              Go to Extract Images
            </button>
          </section>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            {/* Toolbar */}
            <div className="imgext-toolbar">
              <div className="imgext-filter-group" style={{ flex: 1, minWidth: 260 }}>
                <div className="imgext-input-group" style={{ flex: 1, maxWidth: 320 }}>
                  <input
                    className="imgext-input"
                    placeholder="Search filename, SKU, sheet, slide..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                </div>
                <select className="imgext-select" value={formatFilter} onChange={(e) => setFormatFilter(e.target.value)} aria-label="Filter by format">
                  <option value="ALL">All Formats ({availableFormats.length})</option>
                  {availableFormats.map((f) => <option key={f} value={f}>{f}</option>)}
                </select>
                <select className="imgext-select" value={sourceFilter} onChange={(e) => setSourceFilter(e.target.value)} aria-label="Filter by source">
                  <option value="ALL">All Sources ({availableSources.length})</option>
                  {availableSources.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
                <select className="imgext-select" value={qualityFilter} onChange={(e) => setQualityFilter(e.target.value)} aria-label="Filter by quality">
                  <option value="ALL">All Resolutions</option>
                  <option value="High">High Resolution</option>
                  <option value="Medium">Medium Resolution</option>
                  <option value="Low">Low Resolution</option>
                </select>
                <select className="imgext-select" value={sortBy} onChange={(e) => setSortBy(e.target.value as any)} aria-label="Sort images">
                  <option value="order">Document Order</option>
                  <option value="res_desc">Resolution: High → Low</option>
                  <option value="res_asc">Resolution: Low → High</option>
                  <option value="size_desc">File Size: Largest First</option>
                  <option value="size_asc">File Size: Smallest First</option>
                </select>
              </div>

              <div className="imgext-btn-row">
                <span style={{ fontSize: 12, color: "#cbd5e1", marginRight: 4 }}>
                  <b>{selectedIds.size}</b> selected · Showing {Math.min(visibleLimit, filteredImages.length)} of {filteredImages.length}
                </span>
                <button type="button" className="imgext-btn-secondary" onClick={selectAllVisible}>
                  Select All
                </button>
                <button type="button" className="imgext-btn-secondary" onClick={deselectAllVisible}>
                  Deselect All
                </button>
                <button
                  type="button"
                  className="imgext-btn-primary"
                  onClick={() => {
                    setSelectionMode("selected");
                    setActiveTab("extract");
                    handleStartExtraction("selected");
                  }}
                  disabled={isBusy || selectedIds.size === 0}
                >
                  <Download size={14} /> Extract Selected ({selectedIds.size})
                </button>
              </div>
            </div>

            {/* Lazy-Rendered Card Grid */}
            <div className="imgext-gallery">
              {filteredImages.slice(0, visibleLimit).map((im) => {
                const isSel = selectedIds.has(im.id);
                return (
                  <article className={`imgext-card ${isSel ? "selected" : ""}`} key={im.id}>
                    <div
                      className="imgext-card-thumb"
                      onClick={() => openPreviewDialog(im, false)}
                      title="Click to inspect full resolution & metadata"
                    >
                      <button
                        type="button"
                        className="imgext-card-check"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleSelect(im.id);
                        }}
                        aria-label={isSel ? `Deselect ${im.original_filename}` : `Select ${im.original_filename}`}
                        aria-pressed={isSel}
                      >
                        {isSel && <Check size={14} strokeWidth={3} />}
                      </button>
                      <span className={`imgext-quality-chip ${im.quality}`}>{im.quality}</span>
                      <ExtractorMediaImage
                        sessionId={sessionId}
                        imageId={im.id}
                        kind="thumb"
                        alt={im.original_filename}
                      />
                    </div>

                    <div className="imgext-card-body">
                      <div className="imgext-card-title" title={im.original_filename}>{im.original_filename}</div>
                      <div className="imgext-card-sub" title={`${im.source_file} · ${im.sheet_or_slide_name}`}>
                        {im.source_file} · <b>{im.sheet_or_slide_name}</b>
                      </div>
                      <div className="imgext-card-specs">
                        <span className="imgext-fmt-badge">{im.format}</span>
                        <span>{im.resolution_label}</span>
                        <span>· {im.file_size_human}</span>
                      </div>
                      <div className="imgext-card-specs">
                        {im.is_duplicate && <span className="imgext-dup-badge">Duplicate</span>}
                        {(im.location_kind === "layout" || im.location_kind === "master") && (
                          <span className="imgext-kind-badge">{im.location_kind}</span>
                        )}
                        {im.grouped && <span className="imgext-kind-badge">Grouped</span>}
                        {im.cropped_or_masked && <span className="imgext-kind-badge">Cropped Orig</span>}
                        {im.product_code && <span className="imgext-kind-badge">SKU: {im.product_code}</span>}
                        <button
                          type="button"
                          onClick={() => openPreviewDialog(im, true)}
                          style={{ marginLeft: "auto", background: "none", border: 0, color: "#91a8ff", fontSize: 11, display: "inline-flex", alignItems: "center", gap: 4 }}
                        >
                          <Eye size={13} /> Inspect
                        </button>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>

            {filteredImages.length > visibleLimit && (
              <div style={{ textAlign: "center", padding: 10 }}>
                <button
                  type="button"
                  className="imgext-btn-secondary"
                  onClick={() => setVisibleLimit((v) => v + 60)}
                >
                  Load More Images ({filteredImages.length - visibleLimit} remaining)
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* TAB 3: EXTRACTION HISTORY */}
      <div role="tabpanel" aria-labelledby="imgext-tab-history" hidden={activeTab !== "history"}>
        <section className="imgext-panel">
          <div className="imgext-panel-head">
            <div>
              <h3>Extraction History</h3>
              <p>Audit log of previous extraction batches, destinations, and image counts.</p>
            </div>
            <button type="button" className="imgext-btn-secondary" onClick={loadHistory} disabled={historyLoading}>
              <RefreshCw size={14} className={historyLoading ? "spin" : ""} /> Refresh
            </button>
          </div>

          {!historyList.length ? (
            <p style={{ color: "#8e9ab1", fontSize: 13 }}>No extraction runs recorded yet.</p>
          ) : (
            <div className="imgext-table-wrap">
              <table className="imgext-table">
                <thead>
                  <tr>
                    <th>Date / Time</th>
                    <th>Source Files</th>
                    <th>Destination</th>
                    <th>Files</th>
                    <th>Detected</th>
                    <th>Extracted</th>
                    <th>Duplicates Skipped</th>
                    <th>Errors</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {historyList.map((h) => (
                    <tr key={h.id}>
                      <td>{new Date(h.created_at).toLocaleString()}</td>
                      <td>{(h.source_files || []).join(", ")}</td>
                      <td style={{ fontFamily: "monospace", fontSize: 11 }}>{h.destination_folder || "ZIP Download"}</td>
                      <td>{h.total_files}</td>
                      <td>{h.total_detected}</td>
                      <td style={{ color: "#6ee7b7", fontWeight: 700 }}>{h.total_extracted}</td>
                      <td style={{ color: "#fcd34d" }}>{h.duplicates_skipped}</td>
                      <td style={{ color: h.errors_count ? "#fca5a5" : "#94a3b8" }}>{h.errors_count}</td>
                      <td>
                        {h.destination_folder && h.destination_folder !== "ZIP Download" && isDesktop() && (
                          <button type="button" className="imgext-btn-secondary" onClick={() => handleOpenDestination(h.destination_folder)}>
                            <FolderOpen size={13} /> Open
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {/* TAB 4: SETTINGS */}
      <div role="tabpanel" aria-labelledby="imgext-tab-settings" hidden={activeTab !== "settings"}>
        <div className="imgext-grid-2">
          <section className="imgext-panel">
            <div className="imgext-panel-head">
              <div>
                <h3>Extraction & Quality Filters</h3>
                <p>Control which images are extracted and how duplicates or minimums are handled.</p>
              </div>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 14, fontSize: 13 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <span style={{ fontSize: 12, color: "#cbd5e1", fontWeight: 600 }}>Extraction Mode</span>
                <select className="imgext-select" value={selectionMode} onChange={(e) => setSelectionMode(e.target.value as any)}>
                  <option value="all">Extract all detected images</option>
                  <option value="selected">Extract only selected images ({selectedIds.size} selected)</option>
                  <option value="high_res">Extract only High-Resolution images</option>
                </select>
              </label>

              <div className="imgext-grid-2">
                <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <span style={{ fontSize: 12, color: "#cbd5e1", fontWeight: 600 }}>Minimum Width (px)</span>
                  <input className="imgext-input" type="number" min={0} value={minWidth} onChange={(e) => setMinWidth(e.target.value)} />
                </label>
                <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <span style={{ fontSize: 12, color: "#cbd5e1", fontWeight: 600 }}>Minimum Height (px)</span>
                  <input className="imgext-input" type="number" min={0} value={minHeight} onChange={(e) => setMinHeight(e.target.value)} />
                </label>
              </div>

              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input type="checkbox" checked={skipDuplicates} onChange={(e) => setSkipDuplicates(e.target.checked)} />
                <span>Skip exact duplicate files (SHA-256 hash match)</span>
              </label>

              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input type="checkbox" checked={includeLayoutMaster} onChange={(e) => setIncludeLayoutMaster(e.target.checked)} />
                <span>Include PowerPoint slide layout & master images</span>
              </label>

              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input type="checkbox" checked readOnly />
                <span>Preserve original format, dimensions, ICC color profile & transparency (always on)</span>
              </label>

              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input
                  type="checkbox"
                  checked={overwriteExisting}
                  onChange={(e) => {
                    if (e.target.checked) {
                      overwriteDialogRef.current?.showModal();
                    } else {
                      setOverwriteExisting(false);
                    }
                  }}
                />
                <span style={{ color: overwriteExisting ? "#fca5a5" : "#cbd5e1" }}>
                  Overwrite existing files in destination (disabled by default for safety)
                </span>
              </label>
            </div>
          </section>

          <section className="imgext-panel">
            <div className="imgext-panel-head">
              <div>
                <h3>Smart Naming & Folder Organization</h3>
                <p>Customize output filenames and automatic subfolder hierarchy.</p>
              </div>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 14, fontSize: 13 }}>
              <div>
                <label style={{ display: "block", fontSize: 12, color: "#cbd5e1", fontWeight: 600, marginBottom: 6 }}>
                  Filename Template
                </label>
                <input
                  className="imgext-input"
                  value={filenameTemplate}
                  onChange={(e) => setFilenameTemplate(e.target.value)}
                  placeholder="{source}_{sheet_or_slide}_{seq}"
                />
                <div className="imgext-token-chips">
                  {NAMING_TOKENS.map((tok) => (
                    <button
                      type="button"
                      key={tok}
                      className="imgext-token-chip"
                      onClick={() => setFilenameTemplate((prev) => (prev ? `${prev}_${tok}` : tok))}
                    >
                      + {tok}
                    </button>
                  ))}
                  <button
                    type="button"
                    className="imgext-token-chip"
                    onClick={() => setFilenameTemplate("{source}_{sheet_or_slide}_{seq}")}
                  >
                    Reset Default
                  </button>
                </div>
              </div>

              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input type="checkbox" checked={createExtractedRoot} onChange={(e) => setCreateExtractedRoot(e.target.checked)} />
                <span>Create top-level "Extracted Images/" folder</span>
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input type="checkbox" checked={organizeBySourceType} onChange={(e) => setOrganizeBySourceType(e.target.checked)} />
                <span>Group by source type (Excel / PowerPoint)</span>
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input type="checkbox" checked={organizeBySourceFile} onChange={(e) => setOrganizeBySourceFile(e.target.checked)} />
                <span>Organize into subfolder per source file</span>
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input type="checkbox" checked={organizeByLocation} onChange={(e) => setOrganizeByLocation(e.target.checked)} />
                <span>Organize into subfolder per worksheet / slide</span>
              </label>

              <div className="hint-box" style={{ marginTop: 0 }}>
                <strong>Example Output Path:</strong>
                <div style={{ fontFamily: "monospace", marginTop: 4, color: "#a5b8ff", wordBreak: "break-all" }}>
                  {folderStructurePreview}
                </div>
              </div>
            </div>
          </section>
        </div>
      </div>

      {/* NATIVE MODAL: FULL-RESOLUTION PREVIEW & QUALITY METADATA */}
      <dialog
        ref={lightboxRef}
        className="imgext-dialog"
        aria-labelledby="imgext-lightbox-title"
        {...({ closedby: "any" } as any)}
        onClose={() => {
          if (lightboxRef.current) lightboxRef.current.returnValue = "";
          setPreviewItem(null);
        }}
      >
        {previewItem && (
          <div className="imgext-dialog-inner">
            <div className="imgext-dialog-head">
              <h1 id="imgext-lightbox-title">{previewItem.original_filename}</h1>
              <div className="imgext-btn-row">
                <button
                  type="button"
                  className="imgext-btn-secondary"
                  onClick={() => setFullResolutionMode((v) => !v)}
                >
                  {fullResolutionMode ? <Maximize2 size={14} /> : <ZoomIn size={14} />}
                  {fullResolutionMode ? "Fit to Frame" : `View Full Resolution (${previewItem.width}×${previewItem.height})`}
                </button>
                <button
                  type="button"
                  className="imgext-btn-secondary"
                  onClick={() => lightboxRef.current?.close("")}
                  aria-label="Close preview"
                >
                  <X size={15} /> Close
                </button>
              </div>
            </div>

            <div className="imgext-lightbox-grid">
              <div className={`imgext-lightbox-canvas ${fullResolutionMode ? "full-scale" : ""}`}>
                <ExtractorMediaImage
                  sessionId={sessionId}
                  imageId={previewItem.id}
                  kind="original"
                  alt={previewItem.original_filename}
                />
              </div>

              <div>
                <table className="imgext-meta-table">
                  <tbody>
                    <tr><th>Original Filename</th><td>{previewItem.original_filename}</td></tr>
                    <tr><th>Source Document</th><td>{previewItem.source_file} ({previewItem.source_type})</td></tr>
                    <tr><th>Location</th><td>{previewItem.sheet_or_slide_name} ({previewItem.location_kind})</td></tr>
                    {previewItem.anchor_info && <tr><th>Anchor / Shape</th><td>{previewItem.anchor_info}</td></tr>}
                    {previewItem.product_code && <tr><th>Detected Code</th><td>{previewItem.product_code}</td></tr>}
                    <tr><th>Image Format</th><td>{previewItem.format}</td></tr>
                    <tr><th>Dimensions</th><td>{previewItem.width} × {previewItem.height} px ({previewItem.megapixels} MP)</td></tr>
                    {previewItem.dpi && <tr><th>DPI</th><td>{previewItem.dpi}</td></tr>}
                    <tr><th>File Size</th><td>{previewItem.file_size_human} ({previewItem.file_size.toLocaleString()} bytes)</td></tr>
                    <tr><th>Aspect Ratio</th><td>{previewItem.aspect_ratio}</td></tr>
                    <tr><th>Color Mode</th><td>{previewItem.color_mode} {previewItem.has_transparency ? "(Alpha Transparency)" : ""}</td></tr>
                    <tr><th>ICC Color Profile</th><td>{previewItem.has_icc_profile ? "Preserved" : "None embedded"}</td></tr>
                    <tr><th>Quality Rating</th><td><span className={`imgext-quality-chip ${previewItem.quality}`} style={{ position: "static" }}>{previewItem.quality_label}</span></td></tr>
                    <tr><th>Duplicate Status</th><td>{previewItem.duplicate_status}</td></tr>
                    <tr><th>SHA-256</th><td style={{ fontFamily: "monospace", fontSize: 10 }}>{previewItem.sha256}</td></tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </dialog>

      {/* NATIVE MODAL: CREATE NEW FOLDER */}
      <dialog
        ref={newFolderDialogRef}
        className="imgext-dialog"
        style={{ maxWidth: 460 }}
        aria-labelledby="imgext-newfolder-title"
        {...({ closedby: "any" } as any)}
        onClose={() => {
          if (newFolderDialogRef.current) newFolderDialogRef.current.returnValue = "";
        }}
      >
        <form className="imgext-dialog-inner" onSubmit={handleCreateNewFolder}>
          <div className="imgext-dialog-head">
            <h1 id="imgext-newfolder-title">Create New Destination Folder</h1>
            <button type="button" className="imgext-btn-secondary" onClick={() => newFolderDialogRef.current?.close("")} aria-label="Close">
              <X size={14} />
            </button>
          </div>
          <p style={{ margin: 0, fontSize: 12, color: "#94a3b8" }}>
            Parent folder: <code style={{ color: "#e2e8f0" }}>{destinationFolder || "(Select a base destination first)"}</code>
          </p>
          <input
            autoFocus
            required
            className="imgext-input"
            placeholder="e.g. Catalogue_April_Extracted"
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
          />
          <div className="imgext-btn-row" style={{ justifyContent: "flex-end" }}>
            <button type="button" className="imgext-btn-secondary" onClick={() => newFolderDialogRef.current?.close("")}>
              Cancel
            </button>
            <button type="submit" className="imgext-btn-primary" disabled={!destinationFolder || !newFolderName.trim()}>
              <FolderPlus size={14} /> Create Folder
            </button>
          </div>
        </form>
      </dialog>

      {/* NATIVE MODAL: OVERWRITE CONFIRMATION */}
      <dialog
        ref={overwriteDialogRef}
        className="imgext-dialog"
        style={{ maxWidth: 460 }}
        aria-labelledby="imgext-overwrite-title"
        onClose={() => {
          const dlg = overwriteDialogRef.current;
          if (!dlg) return;
          if (dlg.returnValue === "confirm") {
            setOverwriteExisting(true);
          } else {
            setOverwriteExisting(false);
          }
          dlg.returnValue = "";
        }}
      >
        <form method="dialog" className="imgext-dialog-inner">
          <div className="imgext-dialog-head">
            <h1 id="imgext-overwrite-title">Allow Overwriting Existing Files?</h1>
          </div>
          <p style={{ margin: 0, fontSize: 13, color: "#cbd5e1", lineHeight: 1.5 }}>
            By default, colliding filenames are safely auto-renamed (e.g. <code>_1</code>) so existing files are never lost.
            Enabling overwrite will replace existing files at the same path during extraction.
          </p>
          <div className="imgext-btn-row" style={{ justifyContent: "flex-end" }}>
            <button type="submit" value="confirm" className="imgext-btn-danger">
              Enable Overwrite
            </button>
            <button type="submit" value="cancel" className="imgext-btn-primary" autoFocus>
              Keep Safe Mode
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
