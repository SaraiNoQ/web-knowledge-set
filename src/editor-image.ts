import { loadImageCompression } from "./image-compression-preferences";

export function prepareEditorImage(file: File, signal: AbortSignal, preset: "article" | "cover" = "article"): Promise<Blob> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL("./workers/editor-image.worker.ts", import.meta.url), { type: "module" });
    } catch {
      reject(new Error("无法启动后台图片检查，请刷新页面后重试。"));
      return;
    }
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      worker.terminate();
    };
    const fail = (error: unknown) => { cleanup(); reject(error); };
    const abort = () => fail(signal.reason);
    const timer = setTimeout(() => fail(new Error("图片检查超时，请缩小后重试。")), 15_000);
    signal.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }: MessageEvent<{ image?: Blob; error?: string }>) => {
      if (data.image instanceof Blob) {
        cleanup();
        resolve(data.image);
      } else {
        fail(new Error(data.error || "图片检查失败。"));
      }
    };
    worker.onerror = () => fail(new Error("后台图片检查失败，请刷新页面后重试。"));
    worker.onmessageerror = () => fail(new Error("无法读取图片检查结果。"));
    try { worker.postMessage({ file, preset, compression: loadImageCompression() }); } catch (error) { fail(error); }
  });
}
