import { Button } from "./ui/Controls";
import { useEffect, useState } from "react";
import type { BrowserExtensionPairing, BrowserExtensionPairingCode } from "../../shared/types";
import { api } from "../api";

export function BrowserExtension() {
  const [pairings, setPairings] = useState<BrowserExtensionPairing[]>([]);
  const [code, setCode] = useState<BrowserExtensionPairingCode | null>(null);
  const [pending, setPending] = useState<"load" | "refresh" | "generate" | { revoke: string } | null>("load");
  const busy = pending !== null;
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const load = async (signal?: AbortSignal) => {
    setPending(signal ? "load" : "refresh");
    setError("");
    setNotice("");
    try {
      const { pairings: value } = await api.getBrowserExtensionPairings(signal);
      if (signal?.aborted) return;
      setPairings(value);
      if (!signal) setNotice(value.length ? `已刷新，共 ${value.length} 个连接。` : "当前没有已连接的扩展。");
    } catch (cause) {
      if (!signal?.aborted) setError((cause as Error).message);
    } finally {
      if (!signal?.aborted) setPending(null);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, []);

  const generate = async () => {
    setPending("generate");
    setNotice("");
    setError("");
    try { setCode(await api.createBrowserExtensionPairingCode()); }
    catch (cause) { setError((cause as Error).message); }
    finally { setPending(null); }
  };

  const revoke = async (pairing: BrowserExtensionPairing) => {
    setPending({ revoke: pairing.id });
    setNotice("");
    setError("");
    try {
      await api.revokeBrowserExtensionPairing(pairing.id);
      setPairings((current) => current.filter(({ id }) => id !== pairing.id));
      setNotice(`${pairing.browser === "chrome" ? "Chrome" : "Firefox"} 已断开连接。`);
    } catch (cause) { setError((cause as Error).message); }
    finally { setPending(null); }
  };

  return <section className="extension-help" aria-labelledby="extension-title">
    <h3 id="extension-title">浏览助手</h3>
    <div className="extension-downloads">
      <div><a href="/extensions/zhiye-clipper-chrome.zip?v=0.3.14" download>下载 Chrome 扩展 0.3.14</a><p>Chrome：覆盖旧文件夹，重新加载扩展。</p></div>
      <div><a href="/extensions/zhiye-clipper-firefox.xpi?v=0.3.14" download>下载 Firefox 扩展 0.3.14</a><p>Firefox：下载 XPI，在扩展管理页安装。</p></div>
    </div>
    <div className="extension-actions">
      <Button type="button" className="primary-button" onClick={() => void generate()} disabled={busy}>{pending === "generate" ? "生成中…" : "连接码"}</Button>
      <Button type="button" className="guide-button" onClick={() => void load()} disabled={busy}>{pending === "refresh" ? "刷新中…" : pending === "load" ? "读取中…" : "刷新连接"}</Button>
    </div>
    {code ? <div className="extension-code" role="status" aria-live="polite"><strong>{code.code}</strong><small>仅可使用一次，{new Date(code.expiresAt).toLocaleTimeString()} 前有效</small></div> : <p className="extension-code-empty">点击“连接码”生成，五分钟内有效。</p>}
    {notice && <p className="extension-code-empty" role="status">{notice}</p>}
    {pairings.length > 0 && <ul className="extension-pairings">{pairings.map((pairing) => <li key={pairing.id}>
      <span>{pairing.browser === "chrome" ? "Chrome" : "Firefox"} · {new Date(pairing.createdAt).toLocaleDateString()}</span>
      <Button type="button" onClick={() => void revoke(pairing)} disabled={busy}>{pending && typeof pending === "object" && pending.revoke === pairing.id ? "断开中…" : "断开连接"}</Button>
    </li>)}</ul>}
    <p className="extension-privacy">仅向 clip.sarainoq.cn 保存新织片。保存后会通知已打开的织页刷新列表。图片会尝试缓存，失败时保留链接。不上传登录凭证、完整网页结构。不上传需登录才能读取的图片内容。</p>
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>;
}
