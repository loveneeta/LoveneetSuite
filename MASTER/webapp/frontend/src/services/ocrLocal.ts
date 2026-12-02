/**
 * Local Offline OCR Wrapper using locally bundled Tesseract.js worker, WASM core & traineddata.
 * Zero CDN requests (no jsDelivr dependency when internet is disconnected).
 */

import { createWorker } from "tesseract.js";

function resolveTesseractBase(): string {
  if (typeof window !== "undefined") {
    if (window.location.protocol === "file:") {
      return "./tesseract";
    }
    return `${window.location.origin}/tesseract`;
  }
  return "/tesseract";
}

export async function recognizeOffline(image: any, lang = "eng"): Promise<{ data: { text: string } }> {
  const base = resolveTesseractBase();
  const worker = await createWorker(lang, 1, {
    workerPath: `${base}/worker.min.js`,
    corePath: base,
    langPath: base,
    gzip: true,
  });
  try {
    const result = await worker.recognize(image);
    return { data: { text: result?.data?.text || "" } };
  } finally {
    await worker.terminate().catch(() => {});
  }
}
