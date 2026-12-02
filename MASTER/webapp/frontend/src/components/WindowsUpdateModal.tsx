import React, { useCallback, useEffect, useState } from "react";
import {
  Download,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  X,
  Upload,
  Monitor,
  ExternalLink,
  Copy,
  Check,
  ShieldCheck,
  HardDrive,
} from "lucide-react";
import { apiUrl } from "../services/serverConfig";
import { getCsrfToken } from "../AuthPortal";
import { isDesktop, updateService, UpdateStatus } from "../services/platform";

interface ReleaseStatusPayload {
  appVersion: string;
  githubRepo: string;
  githubReleasePageUrl: string;
  githubDirectExeUrl: string;
  localInstaller: {
    filename: string;
    version: string;
    sizeBytes: number;
    sha256: string;
    uploadedAt: string;
    uploadedBy: string;
    source: "lan-upload" | "local-build";
    downloadPath: string;
  } | null;
  githubRelease: {
    checked: boolean;
    available: boolean;
    tagName?: string;
    name?: string;
    publishedAt?: string;
    notes?: string;
    exeName?: string;
    exeSizeBytes?: number;
    exeDownloadUrl?: string;
    releaseUrl?: string;
    error?: string;
  } | null;
}

function fmtSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function WindowsUpdateModal({
  isOpen,
  onClose,
  isAdmin,
  isOnline,
  updateState,
  onUpdateStateChange,
}: {
  isOpen: boolean;
  onClose: () => void;
  isAdmin: boolean;
  isOnline: boolean;
  updateState: UpdateStatus | null;
  onUpdateStateChange: (next: UpdateStatus) => void;
}) {
  const [releaseInfo, setReleaseInfo] = useState<ReleaseStatusPayload | null>(null);
  const [checking, setChecking] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadVersion, setUploadVersion] = useState("2.0.0");
  const [msg, setMsg] = useState<{ type: "success" | "error" | "info"; text: string } | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [confirmRestart, setConfirmRestart] = useState(false);

  const desktopMode = isDesktop();

  const fetchReleaseStatus = useCallback(async (checkGithub: boolean) => {
    try {
      const res = await fetch(
        apiUrl(`/api/desktop-release/status${checkGithub ? "?checkGithub=1" : ""}`),
        { credentials: "include" }
      );
      if (res.ok) {
        const data: ReleaseStatusPayload = await res.json();
        setReleaseInfo(data);
        if (data.appVersion) setUploadVersion(data.appVersion);
        return data;
      }
    } catch {
      // offline or unreachable
    }
    return null;
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    setMsg(null);
    setConfirmRestart(false);
    void fetchReleaseStatus(false);
    updateService.getStatus().then(onUpdateStateChange).catch(() => {});
  }, [isOpen, fetchReleaseStatus, onUpdateStateChange]);

  if (!isOpen) return null;

  const handleCheckUpdates = async () => {
    setChecking(true);
    setMsg(null);
    try {
      const [statusData] = await Promise.all([
        fetchReleaseStatus(true),
        desktopMode ? updateService.checkForUpdates() : Promise.resolve(null),
      ]);
      const latestDesktopState = await updateService.getStatus();
      onUpdateStateChange(latestDesktopState);

      if (desktopMode && latestDesktopState.status === "available") {
        setMsg({ type: "success", text: `Windows update v${latestDesktopState.latestVersion} is ready to download and install.` });
      } else if (statusData?.githubRelease?.available) {
        setMsg({
          type: "success",
          text: `Latest GitHub release found: ${statusData.githubRelease.tagName || statusData.githubRelease.name}.`,
        });
      } else if (statusData?.localInstaller) {
        setMsg({
          type: "info",
          text: `Office LAN Windows installer v${statusData.localInstaller.version} is available for offline download.`,
        });
      } else if (statusData?.githubRelease?.error) {
        setMsg({ type: "info", text: statusData.githubRelease.error });
      } else {
        setMsg({ type: "success", text: `Loveneet Suite is up to date (v${statusData?.appVersion || "2.0.0"}).` });
      }
    } catch (e: any) {
      setMsg({ type: "error", text: e?.message || "Could not check for updates." });
    } finally {
      setChecking(false);
    }
  };

  const handleDesktopDownload = async () => {
    setMsg(null);
    const res = await updateService.downloadUpdate();
    if (!res.success && res.error) {
      setMsg({ type: "error", text: `Update download failed: ${res.error}` });
    }
  };

  const handleUploadLocalExe = async () => {
    if (!uploadFile) {
      setMsg({ type: "error", text: "Choose a compiled LoveneetSuite-Setup.exe file first." });
      return;
    }
    setUploading(true);
    setMsg(null);
    try {
      const fd = new FormData();
      fd.append("installer", uploadFile);
      fd.append("version", uploadVersion.trim() || "2.0.0");
      const csrf = getCsrfToken();
      const headers: Record<string, string> = {};
      if (csrf) headers["X-CSRF-Token"] = csrf;
      const res = await fetch(apiUrl("/api/desktop-release/upload"), {
        method: "POST",
        credentials: "include",
        headers,
        body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.detail || `Upload failed (${res.status})`);
      }
      setUploadFile(null);
      await fetchReleaseStatus(false);
      setMsg({
        type: "success",
        text: `Published LoveneetSuite-Setup.exe (v${data.localInstaller?.version}) to the Office LAN server. All office Windows PCs can now download it offline.`,
      });
    } catch (e: any) {
      setMsg({ type: "error", text: e?.message || "Could not publish Windows installer." });
    } finally {
      setUploading(false);
    }
  };

  const gitReleaseCommand = `git add . && git commit -m "Release v${releaseInfo?.appVersion || "2.0.0"} Offline PDF Studio" && git tag v${releaseInfo?.appVersion || "2.0.0"} && git push origin main --tags`;

  const handleCopyCmd = () => {
    navigator.clipboard?.writeText(gitReleaseCommand).then(() => {
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 2000);
    }).catch(() => {});
  };

  const directGithubExeUrl =
    releaseInfo?.githubRelease?.exeDownloadUrl ||
    releaseInfo?.githubDirectExeUrl ||
    "https://github.com/loveneeta/LoveneetSuite/releases/latest/download/LoveneetSuite-Setup.exe";

  const releasePageUrl =
    releaseInfo?.githubRelease?.releaseUrl ||
    releaseInfo?.githubReleasePageUrl ||
    "https://github.com/loveneeta/LoveneetSuite/releases/latest";

  return (
    <div className="collector-modal-backdrop" onClick={onClose}>
      <div
        className="collector-modal"
        style={{ maxWidth: 680, maxHeight: "90vh", overflowY: "auto", fontFamily: "Arial, sans-serif" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <h3 style={{ margin: 0, display: "flex", alignItems: "center", gap: 9 }}>
            <Monitor size={20} color="#38bdf8" />
            Windows App (.exe) Download & Updates
          </h3>
          <button
            type="button"
            onClick={onClose}
            style={{ background: "none", border: "none", color: "#94a3b8", cursor: "pointer" }}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 13, fontSize: 13, color: "#cbd5e1" }}>
          {/* Status Banner */}
          {msg && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 9,
                padding: "10px 12px",
                borderRadius: 8,
                background:
                  msg.type === "success"
                    ? "rgba(16,185,129,0.14)"
                    : msg.type === "error"
                    ? "rgba(239,68,68,0.14)"
                    : "rgba(56,189,248,0.13)",
                border:
                  msg.type === "success"
                    ? "1px solid rgba(52,211,153,0.35)"
                    : msg.type === "error"
                    ? "1px solid rgba(248,113,113,0.35)"
                    : "1px solid rgba(56,189,248,0.32)",
                color: msg.type === "success" ? "#a7f3d0" : msg.type === "error" ? "#fecaca" : "#bae6fd",
              }}
            >
              {msg.type === "error" ? <AlertCircle size={16} /> : <CheckCircle2 size={16} />}
              <span style={{ flex: 1 }}>{msg.text}</span>
              <button
                type="button"
                onClick={() => setMsg(null)}
                style={{ background: "none", border: 0, color: "inherit", cursor: "pointer" }}
              >
                <X size={14} />
              </button>
            </div>
          )}

          {/* Section 1: Current Version & Update Checker */}
          <div style={{ background: "#141e33", border: "1px solid #243352", borderRadius: 10, padding: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, color: "#7dd3fc", letterSpacing: 0.8, textTransform: "uppercase" }}>
                  {desktopMode ? "Windows Desktop Client" : "Office LAN Web Edition"}
                </div>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#f8fafc", marginTop: 3 }}>
                  Loveneet Suite v{desktopMode ? updateState?.currentVersion || releaseInfo?.appVersion || "2.0.0" : releaseInfo?.appVersion || "2.0.0"}
                </div>
                <div style={{ fontSize: 12, color: "#94a3b8", marginTop: 2 }}>
                  Includes complete 7-suite Offline PDF Studio · Windows 10 / 11 (64-bit)
                </div>
              </div>
              <button
                type="button"
                className="collector-btn-primary"
                disabled={checking}
                onClick={handleCheckUpdates}
              >
                <RefreshCw size={14} className={checking ? "spin" : ""} />
                {checking ? "Checking..." : "Check for Windows Updates"}
              </button>
            </div>

            {/* Live Desktop Auto-Updater Progress & Install Controls */}
            {desktopMode && updateState && (
              <div style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid #1e2d4a" }}>
                <div style={{ fontSize: 12, color: "#cbd5e1", marginBottom: 8 }}>
                  <strong>In-App Updater Status:</strong>{" "}
                  <span style={{ color: updateState.status === "available" || updateState.status === "downloaded" ? "#4ade80" : "#93c5fd" }}>
                    {updateState.status === "available"
                      ? `Update v${updateState.latestVersion} available`
                      : updateState.status === "downloading"
                      ? `Downloading v${updateState.latestVersion} (${updateState.progress?.percent ?? 0}%)`
                      : updateState.status === "downloaded"
                      ? `v${updateState.latestVersion} downloaded — ready to install`
                      : updateState.status === "error"
                      ? `Error: ${updateState.error || "Check network or use Office LAN installer"}`
                      : "Up to date"}
                  </span>
                </div>

                {updateState.status === "downloading" && updateState.progress && (
                  <div style={{ marginBottom: 10 }}>
                    <div style={{ height: 8, background: "#0b1220", borderRadius: 99, overflow: "hidden" }}>
                      <div
                        style={{
                          width: `${Math.min(100, Math.max(4, updateState.progress.percent || 0))}%`,
                          height: "100%",
                          background: "linear-gradient(90deg, #38bdf8, #2563eb)",
                        }}
                      />
                    </div>
                    <div style={{ fontSize: 11, color: "#94a3b8", marginTop: 4 }}>
                      {fmtSize(updateState.progress.transferred)} / {fmtSize(updateState.progress.total)} ({fmtSize(updateState.progress.bytesPerSecond)}/s)
                    </div>
                  </div>
                )}

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {updateState.status === "available" && (
                    <button type="button" className="collector-btn-primary" onClick={handleDesktopDownload}>
                      <Download size={14} /> Download Windows Update
                    </button>
                  )}
                  {updateState.status === "downloaded" && !confirmRestart && (
                    <button
                      type="button"
                      className="collector-btn-primary"
                      style={{ background: "#16a34a" }}
                      onClick={() => setConfirmRestart(true)}
                    >
                      <CheckCircle2 size={14} /> Restart & Install Update
                    </button>
                  )}
                  {updateState.status === "downloaded" && confirmRestart && (
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <span style={{ fontSize: 12, color: "#fde68a" }}>Restart Loveneet Suite now to finish installing?</span>
                      <button
                        type="button"
                        className="collector-btn-primary"
                        style={{ background: "#16a34a" }}
                        onClick={() => updateService.quitAndInstall()}
                      >
                        Confirm Restart & Install
                      </button>
                      <button type="button" className="collector-btn-secondary" onClick={() => setConfirmRestart(false)}>
                        Later
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Section 2: Download Windows Installer (.exe) */}
          <div style={{ background: "#141e33", border: "1px solid #243352", borderRadius: 10, padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
            <strong style={{ color: "#f8fafc", display: "flex", alignItems: "center", gap: 7 }}>
              <Download size={16} color="#38bdf8" /> Download Windows Installer (LoveneetSuite-Setup.exe)
            </strong>

            {/* Offline Office LAN Hosted Installer (if available) */}
            {releaseInfo?.localInstaller ? (
              <div style={{ background: "rgba(16,185,129,0.1)", border: "1px solid rgba(52,211,153,0.35)", borderRadius: 8, padding: 11 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                  <div>
                    <div style={{ fontWeight: 700, color: "#ecfdf5", display: "flex", alignItems: "center", gap: 6 }}>
                      <HardDrive size={14} color="#34d399" /> Office LAN Installer Ready (Works Offline)
                    </div>
                    <div style={{ fontSize: 11.5, color: "#a7f3d0", marginTop: 3 }}>
                      Version v{releaseInfo.localInstaller.version} · {fmtSize(releaseInfo.localInstaller.sizeBytes)} · Uploaded by {releaseInfo.localInstaller.uploadedBy}
                    </div>
                    <div style={{ fontSize: 10.5, color: "#6ee7b7", marginTop: 2, wordBreak: "break-all" }}>
                      SHA-256: {releaseInfo.localInstaller.sha256}
                    </div>
                  </div>
                  <a
                    href={apiUrl("/api/desktop-release/download")}
                    download="LoveneetSuite-Setup.exe"
                    className="collector-btn-primary"
                    style={{ textDecoration: "none", background: "#16a34a" }}
                  >
                    <Download size={14} /> Download .exe (Offline LAN)
                  </a>
                </div>
              </div>
            ) : (
              <div style={{ fontSize: 12, color: "#94a3b8" }}>
                No Windows .exe is uploaded to this LAN server yet. Download directly from GitHub Releases below, or have an administrator upload the compiled installer for offline LAN distribution.
              </div>
            )}

            {/* GitHub Releases Download */}
            <div style={{ background: "#0d1526", border: "1px solid #22304c", borderRadius: 8, padding: 11 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <div>
                  <div style={{ fontWeight: 700, color: "#f1f5f9" }}>
                    GitHub Releases ({releaseInfo?.githubRepo || "loveneeta/LoveneetSuite"})
                  </div>
                  <div style={{ fontSize: 11.5, color: "#94a3b8", marginTop: 2 }}>
                    {releaseInfo?.githubRelease?.available
                      ? `Latest Published: ${releaseInfo.githubRelease.tagName} ${releaseInfo.githubRelease.exeSizeBytes ? `· ${fmtSize(releaseInfo.githubRelease.exeSizeBytes)}` : ""}`
                      : isOnline
                      ? "Downloads LoveneetSuite-Setup.exe directly from your GitHub repository releases."
                      : "Internet disconnected — reconnect or use the Office LAN installer above."}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <a
                    href={directGithubExeUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="collector-btn-primary"
                    style={{ textDecoration: "none" }}
                  >
                    <Download size={14} /> Download Latest .exe
                  </a>
                  <a
                    href={releasePageUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="collector-btn-secondary"
                    style={{ textDecoration: "none" }}
                  >
                    <ExternalLink size={14} /> View GitHub Releases
                  </a>
                </div>
              </div>
              {releaseInfo?.githubRelease?.notes && (
                <pre
                  style={{
                    marginTop: 9,
                    marginBottom: 0,
                    padding: 9,
                    background: "#09101e",
                    borderRadius: 6,
                    fontSize: 11.5,
                    color: "#cbd5e1",
                    whiteSpace: "pre-wrap",
                    maxHeight: 110,
                    overflowY: "auto",
                    fontFamily: "Arial, sans-serif",
                  }}
                >
                  {releaseInfo.githubRelease.notes}
                </pre>
              )}
            </div>
          </div>

          {/* Section 3: Admin — Publish Updated .exe to Office LAN or GitHub */}
          {isAdmin && (
            <div style={{ background: "#141e33", border: "1px solid #243352", borderRadius: 10, padding: 14, display: "flex", flexDirection: "column", gap: 11 }}>
              <strong style={{ color: "#f8fafc", display: "flex", alignItems: "center", gap: 7 }}>
                <ShieldCheck size={16} color="#a78bfa" /> Administrator — Publish Updated Windows .exe
              </strong>

              {/* Upload local compiled .exe to LAN server */}
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <label className="collector-btn-secondary" style={{ cursor: "pointer" }}>
                  <Upload size={14} /> {uploadFile ? uploadFile.name : "Choose LoveneetSuite-Setup.exe"}
                  <input
                    type="file"
                    accept=".exe"
                    style={{ display: "none" }}
                    onChange={(e) => setUploadFile(e.target.files?.[0] || null)}
                  />
                </label>
                <input
                  type="text"
                  value={uploadVersion}
                  onChange={(e) => setUploadVersion(e.target.value)}
                  placeholder="Version (e.g. 2.0.0)"
                  style={{
                    width: 110,
                    padding: "7px 9px",
                    background: "#0b1220",
                    color: "#fff",
                    border: "1px solid #303b53",
                    borderRadius: 6,
                    fontSize: 12,
                  }}
                />
                <button
                  type="button"
                  className="collector-btn-primary"
                  disabled={uploading || !uploadFile}
                  onClick={handleUploadLocalExe}
                >
                  <Upload size={14} /> {uploading ? "Publishing..." : "Host on Office LAN"}
                </button>
              </div>
              <div style={{ fontSize: 11.5, color: "#94a3b8" }}>
                Validates the Windows PE executable header and computes SHA-256 automatically so every PC on your LAN can download the updated installer offline.
              </div>

              {/* Automated GitHub Actions Release Instructions */}
              <div style={{ background: "#0b1220", border: "1px solid #22304c", borderRadius: 8, padding: 10 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 6 }}>
                  <span style={{ fontSize: 11.5, fontWeight: 700, color: "#93c5fd" }}>
                    Auto-Build & Save .exe to GitHub Releases (Windows CI Workflow)
                  </span>
                  <button type="button" className="collector-btn-secondary" style={{ padding: "4px 9px", fontSize: 11 }} onClick={handleCopyCmd}>
                    {copiedCmd ? <Check size={12} color="#4ade80" /> : <Copy size={12} />}
                    {copiedCmd ? "Copied" : "Copy Command"}
                  </button>
                </div>
                <code style={{ display: "block", fontSize: 11.5, color: "#6ee7b7", wordBreak: "break-all" }}>
                  {gitReleaseCommand}
                </code>
                <div style={{ fontSize: 11, color: "#94a3b8", marginTop: 6 }}>
                  Pushing tag <b>v{releaseInfo?.appVersion || "2.0.0"}</b> runs <code>.github/workflows/desktop-release.yml</code> on Windows, compiles <b>LoveneetSuite-Setup.exe</b> + <b>latest.yml</b>, and publishes them directly to GitHub Releases so installed Windows apps can update automatically.
                </div>
              </div>
            </div>
          )}

          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <button type="button" className="collector-btn-primary" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
