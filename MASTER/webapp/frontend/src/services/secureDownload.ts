import { apiUrl } from "./serverConfig";
import { getCsrfToken } from "../AuthPortal";

export async function secureDownload(blob: Blob, filename: string): Promise<void> {
  let finalBlob = blob;
  try {
    const fd = new FormData();
    fd.append("file", blob, filename);
    const csrf = getCsrfToken();
    const res = await fetch(apiUrl("/api/output/watermark"), {
      method: "POST",
      credentials: "include",
      headers: csrf ? { "X-CSRF-Token": csrf } : undefined,
      body: fd,
    });
    if (res.ok) {
      finalBlob = await res.blob();
    } else if (res.status === 500 || res.status === 413) {
      const detail = await res.json().catch(() => ({}));
      throw new Error(detail.detail || "Watermark policy blocked download.");
    }
  } catch (err: any) {
    if (err?.message && err.message.includes("Watermark")) {
      throw err;
    }
    // If client-only tool runs offline without active server session, allow direct blob download
  }
  const url = URL.createObjectURL(finalBlob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}
