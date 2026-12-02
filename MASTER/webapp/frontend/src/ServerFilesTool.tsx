import React, { useEffect, useState } from "react";
import { Upload, Download, Trash2, Eye, FolderOpen, RefreshCw, FileText, Image as ImageIcon, AlertCircle, CheckCircle2, X } from "lucide-react";
import { apiUrl, makeIdempotencyKey } from "./services/serverConfig";
import { getCsrfToken } from "./AuthPortal";

const CATEGORIES = ["Documents", "Product_Images", "Customer_Files", "Company_Reports", "Exports"];

function fmtSize(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / Math.pow(1024, idx)).toFixed(idx > 0 ? 1 : 0)} ${units[idx]}`;
}

export default function ServerFilesTool({ lanSyncTick = 0 }: { lanSyncTick?: number }) {
  const [category, setCategory] = useState<string>("ALL");
  const [uploadCat, setUploadCat] = useState<string>("Documents");
  const [search, setSearch] = useState<string>("");
  const [files, setFiles] = useState<any[]>([]);
  const [total, setTotal] = useState<number>(0);
  const [page, setPage] = useState<number>(0);
  const [layout, setLayout] = useState<any>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [notice, setNotice] = useState<{ type: string; text: string } | null>(null);
  const [previewFile, setPreviewFile] = useState<any>(null);
  const PAGE_SIZE = 25;

  const loadFiles = async (p = page) => {
    try {
      const params = new URLSearchParams({
        limit: String(PAGE_SIZE),
        offset: String(p * PAGE_SIZE),
      });
      if (category !== "ALL") params.set("category", category);
      if (search.trim()) params.set("q", search.trim());
      const res = await fetch(apiUrl(`/api/files?${params.toString()}`), { credentials: "include" });
      if (res.ok) {
        const data = await res.json();
        setFiles(data.files || []);
        setTotal(Number(data.total || 0));
      }
    } catch {}
  };

  useEffect(() => {
    fetch(apiUrl("/api/files/layout"), { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setLayout(d))
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadFiles(page);
  }, [category, page, lanSyncTick]);

  const handleUpload = async (fileList: FileList | null) => {
    if (!fileList?.length) return;
    setBusy(true);
    setNotice(null);
    try {
      for (const f of Array.from(fileList)) {
        const fd = new FormData();
        fd.append("file", f, f.name);
        fd.append("category", uploadCat);
        const csrf = getCsrfToken();
        const headers: Record<string, string> = { "X-Idempotency-Key": makeIdempotencyKey() };
        if (csrf) headers["X-CSRF-Token"] = csrf;
        const res = await fetch(apiUrl("/api/files/upload"), {
          method: "POST",
          credentials: "include",
          headers,
          body: fd,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.detail || `Upload failed for ${f.name}`);
      }
      setNotice({ type: "success", text: `Stored ${fileList.length} file(s) safely on central server storage (${uploadCat}).` });
      await loadFiles(0);
      setPage(0);
    } catch (e: any) {
      setNotice({ type: "error", text: e.message || "File upload failed." });
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (f: any) => {
    if (!window.confirm(`Delete "${f.original_name}" from central server storage?`)) return;
    setBusy(true);
    try {
      const csrf = getCsrfToken();
      const res = await fetch(apiUrl(`/api/files/${f.id}`), {
        method: "DELETE",
        credentials: "include",
        headers: csrf ? { "X-CSRF-Token": csrf } : undefined,
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.detail || "Delete failed");
      }
      setNotice({ type: "success", text: `Deleted ${f.original_name}.` });
      await loadFiles(page);
    } catch (e: any) {
      setNotice({ type: "error", text: e.message || "Delete failed" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {notice && (
        <div className={`notice ${notice.type}`}>
          <span>{notice.type === "success" ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}</span>
          <p>{notice.text}</p>
          <button onClick={() => setNotice(null)}><X size={16} /></button>
        </div>
      )}

      <div className="panel">
        <div className="panel-title">
          <span className="step"><FolderOpen size={16} /></span>
          <div style={{ flex: 1 }}>
            <h2>Central LAN File Storage ({layout?.data_root || "LoveneetSuite_Data"})</h2>
            <p>Shared local-server repository for Documents, Product Images, Customer Files, Reports & Exports across all office PCs.</p>
          </div>
          <button type="button" className="collector-btn-secondary" onClick={() => loadFiles(page)}>
            <RefreshCw size={14} /> Refresh
          </button>
        </div>

        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginBottom: 14 }}>
          <select value={uploadCat} onChange={(e) => setUploadCat(e.target.value)} style={{ padding: "8px 10px", background: "#0b1220", color: "#e5eaf8", border: "1px solid #303b53", borderRadius: 7 }}>
            {CATEGORIES.map((c) => <option key={c} value={c}>Upload to: {c}</option>)}
          </select>
          <label className="primary-btn" style={{ cursor: busy ? "wait" : "pointer" }}>
            <input type="file" multiple style={{ display: "none" }} disabled={busy} onChange={(e) => { handleUpload(e.target.files); e.target.value = ""; }} />
            <Upload size={15} /> {busy ? "Uploading…" : "Upload Files to Server"}
          </label>
          <select value={category} onChange={(e) => { setCategory(e.target.value); setPage(0); }} style={{ padding: "8px 10px", background: "#0b1220", color: "#e5eaf8", border: "1px solid #303b53", borderRadius: 7, marginLeft: "auto" }}>
            <option value="ALL">All Categories ({total})</option>
            {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") { setPage(0); loadFiles(0); } }}
            placeholder="Filter filename..."
            style={{ padding: "8px 10px", background: "#0b1220", color: "#e5eaf8", border: "1px solid #303b53", borderRadius: 7 }}
          />
          <button type="button" className="collector-btn-secondary" onClick={() => { setPage(0); loadFiles(0); }}>Search</button>
        </div>

        <div style={{ overflowX: "auto" }}>
          <table className="imgext-table" style={{ width: "100%" }}>
            <thead>
              <tr>
                <th>Filename</th>
                <th>Category</th>
                <th>Size</th>
                <th>Stored At</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {!files.length ? (
                <tr><td colSpan={5} style={{ color: "#8e9ab1", textAlign: "center", padding: 24 }}>No files stored in this view yet.</td></tr>
              ) : files.map((f) => {
                const isImg = (f.mime_type || "").startsWith("image/");
                return (
                  <tr key={f.id}>
                    <td>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        {isImg ? <ImageIcon size={15} color="#818cf8" /> : <FileText size={15} color="#94a3b8" />}
                        <b>{f.original_name}</b>
                      </span>
                    </td>
                    <td>{f.category}</td>
                    <td>{fmtSize(f.size_bytes)}</td>
                    <td>{new Date(f.created_at).toLocaleString()}</td>
                    <td>
                      <div style={{ display: "flex", gap: 6 }}>
                        <button type="button" className="collector-btn-secondary" style={{ padding: "4px 8px", fontSize: 12 }} onClick={() => setPreviewFile(f)}>
                          <Eye size={13} /> Preview
                        </button>
                        <a href={apiUrl(`/api/files/${f.id}/download`)} className="collector-btn-secondary" style={{ padding: "4px 8px", fontSize: 12, textDecoration: "none" }}>
                          <Download size={13} /> Download
                        </a>
                        <button type="button" className="collector-btn-secondary" style={{ padding: "4px 8px", fontSize: 12, color: "#fca5a5" }} onClick={() => handleDelete(f)}>
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {total > PAGE_SIZE && (
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 12, fontSize: 12, color: "#94a3b8" }}>
            <span>Page {page + 1} of {Math.max(1, Math.ceil(total / PAGE_SIZE))} ({total} total files)</span>
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="collector-btn-secondary" disabled={page === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>Previous</button>
              <button type="button" className="collector-btn-secondary" disabled={(page + 1) * PAGE_SIZE >= total} onClick={() => setPage((p) => p + 1)}>Next</button>
            </div>
          </div>
        )}
      </div>

      {previewFile && (
        <div className="collector-modal-backdrop" onClick={() => setPreviewFile(null)}>
          <div className="collector-modal" style={{ maxWidth: 820, maxHeight: "88vh", overflow: "auto" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <h3>{previewFile.original_name}</h3>
              <button type="button" onClick={() => setPreviewFile(null)} style={{ background: "none", border: "none", color: "#94a3b8", cursor: "pointer" }}><X size={18} /></button>
            </div>
            {(previewFile.mime_type || "").startsWith("image/") ? (
              <img src={apiUrl(`/api/files/${previewFile.id}/preview`)} alt={previewFile.original_name} style={{ maxWidth: "100%", maxHeight: "65vh", objectFit: "contain", borderRadius: 8 }} />
            ) : previewFile.mime_type === "application/pdf" ? (
              <iframe src={apiUrl(`/api/files/${previewFile.id}/preview`)} title={previewFile.original_name} style={{ width: "100%", height: "65vh", border: "1px solid #303b53", borderRadius: 8, background: "#fff" }} />
            ) : (
              <div style={{ padding: 24, color: "#cbd5e1", fontSize: 13 }}>
                Direct inline preview is supported for images and PDFs. Click Download to open locally.
                <div style={{ marginTop: 12 }}>
                  <a href={apiUrl(`/api/files/${previewFile.id}/download`)} className="primary-btn" style={{ textDecoration: "none" }}>
                    <Download size={15} /> Download {previewFile.original_name}
                  </a>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
