import { Component, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { PaperSelection } from "../themes/paper-ink/PaperSelection";
import { useInterfaceTheme } from "../themes/registry";
import { api as coreApi, readerDataApi, streamSelectionTranslation } from "../api";
import { READER_SELECTION_MAX_CHARS, parseTranslationGlossary, type ReaderSelection } from "../../shared/reader-tools";
import { builtinReaderTools, readerTools, readerToolStorage, type ReaderToolApi, type ReaderToolManifest } from "./runtime";
import { beginReaderSelection, captureReaderSelection } from "./selection";
import { Button, IconButton } from "../components/ui/Controls";
import { useToast } from "../components/ui/Feedback";
import { TranslationCache } from "./translation-cache";
import { READER_TOOL_STORAGE_BYTES } from "./tool-storage";
import { pluginRegistry, useExternalPlugins } from "./external-plugins";
import { externalPluginModule } from "./PluginView";

const translationCache = new TranslationCache();
const translating = new Set<string>();

export class ReaderToolBoundary extends Component<{ children: ReactNode; onClose?: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <div role="alert"><p>工具遇到问题，正文仍可继续阅读。</p><Button onClick={this.props.onClose}>关闭工具</Button></div> : this.props.children; }
}

function FloatingTool({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const panel = useRef<HTMLDivElement>(null), opener = useRef(document.activeElement);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  useEffect(() => {
    const position = () => { const node = panel.current; if (!node) return; const rect = node.getBoundingClientRect(); node.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - rect.width - 8))}px`; node.style.top = `${Math.max(8, Math.min(rect.top, innerHeight - rect.height - 8))}px`; };
    position(); window.addEventListener("resize", position);
    panel.current?.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
    const observer = new ResizeObserver(position); if (panel.current) observer.observe(panel.current);
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && !document.querySelector("dialog[open]")) { event.preventDefault(); event.stopImmediatePropagation(); onClose(); } };
    document.addEventListener("keydown", escape, true);
    return () => { observer.disconnect(); window.removeEventListener("resize", position); document.removeEventListener("keydown", escape, true); if (opener.current instanceof HTMLElement && opener.current.isConnected) opener.current.focus({ preventScroll: true }); };
  }, [onClose]);
  return <div className="reader-tool-float" ref={panel} role="dialog" aria-modal="false" aria-label={title} style={{ left: Math.max(8, innerWidth - 420), top: 104 }}>
    <header onPointerDown={(event) => { if ((event.target as Element).closest("button")) return; const rect = panel.current!.getBoundingClientRect(); drag.current = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top }; event.currentTarget.setPointerCapture(event.pointerId); }} onPointerMove={(event) => {
      const start = drag.current, node = panel.current; if (!start || !node) return;
      node.style.left = `${Math.max(8, Math.min(innerWidth - node.offsetWidth - 8, start.left + event.clientX - start.x))}px`;
      node.style.top = `${Math.max(8, Math.min(innerHeight - node.offsetHeight - 8, start.top + event.clientY - start.y))}px`;
    }} onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }}><h2 tabIndex={-1}>{title}</h2><IconButton label="关闭阅读工具" onClick={onClose}>×</IconButton></header>
    <div className="reader-tool-float-body">{children}</div>
  </div>;
}

export function ReaderToolsHost() {
  const state = useSyncExternalStore(readerTools.subscribe, readerTools.getSnapshot);
  const toast = useToast();
  const ink = useInterfaceTheme() === "paper-ink";
  const external = useExternalPlugins();
  const externalKey = JSON.stringify(external.plugins.map((item) => [item.id, item.sha256, item.enabled]));
  const [modal, setModal] = useState(false);
  const lastReceipt = useRef<string | null>(null);
  const notify = (message: string) => {
    if (lastReceipt.current) toast.dismiss(lastReceipt.current);
    lastReceipt.current = toast.success(message);
  };
  const [hiddenSelection, setHiddenSelection] = useState<ReaderSelection | null>(null);
  const active = useRef(new Map<string, { controller: AbortController; retry: number; packageSha?: string }>());
  useEffect(() => { readerTools.syncExternalEnabled(external.plugins.filter((item) => item.enabled).map((item) => item.id)); }, [externalKey]);
  useEffect(() => {
    const update = () => setModal(Boolean(document.querySelector("dialog[open]")));
    const observer = new MutationObserver((records) => {
      if (records.some((record) => record.type === "attributes" || [...record.addedNodes, ...record.removedNodes].some((node) => node instanceof Element && (node.matches("dialog") || node.querySelector("dialog"))))) update();
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["open"] }); update();
    const capture = (event: Event) => { if (captureReaderSelection(event)) setHiddenSelection(null); };
    const start = (event: PointerEvent) => {
      beginReaderSelection(event);
      // Keep the quote for the side panel and shortcuts when dismissing the floating actions.
      if (ink && event.target instanceof Element && !event.target.closest(".ink-selection-bar")) {
        setHiddenSelection(readerTools.getSnapshot().selection);
      }
    };
    document.addEventListener("pointerdown", start);
    document.addEventListener("pointercancel", beginReaderSelection);
    document.addEventListener("pointerup", capture);
    document.addEventListener("keyup", capture);
    const scroll = () => setHiddenSelection(readerTools.getSnapshot().selection);
    document.addEventListener("scroll", scroll, true);
    return () => { observer.disconnect(); document.removeEventListener("pointerdown", start); document.removeEventListener("pointercancel", beginReaderSelection); document.removeEventListener("pointerup", capture); document.removeEventListener("keyup", capture); document.removeEventListener("scroll", scroll, true); };
  }, [ink]);
  useEffect(() => {
    for (const [id, value] of active.current) if (!state.enabled.includes(id) || value.retry !== (state.retries[id] ?? 0) || value.packageSha !== external.plugins.find((item) => item.id === id)?.sha256) { value.controller.abort(); active.current.delete(id); readerTools.unregister(id); translationCache.clear(); }
    const items = [...builtinReaderTools, ...external.plugins.filter((item) => item.enabled).map((item) => ({
      manifest: item.manifest,
      load: () => pluginRegistry.getVerified(item.id).then((pkg) => {
        if (pkg.sha256 !== item.sha256) throw new Error("插件版本已变化。");
        return externalPluginModule(pkg, () => { try { const current = pluginRegistry.list().find((entry) => entry.id === item.id); if (current?.sha256 === pkg.sha256 && current.enabled) { pluginRegistry.setEnabled(item.id, false); readerTools.fail(item.id); } } catch {} });
      }),
    }))];
    for (const item of items) {
      const id = item.manifest.id;
      if (!state.enabled.includes(id) || active.current.has(id)) continue;
      const packageSha = external.plugins.find((entry) => entry.id === id)?.sha256;
      const controller = new AbortController(); active.current.set(id, { controller, retry: state.retries[id] ?? 0, packageSha });
      const alive = () => {
        controller.signal.throwIfAborted();
        if (packageSha) { const current = pluginRegistry.list().find((entry) => entry.id === id); if (!current?.enabled || current.sha256 !== packageSha) throw new Error("插件已停用或版本已变化。"); }
      };
      const permit = (permission: ReaderToolManifest["permissions"][number]) => {
        if (!item.manifest.permissions.includes(permission)) throw new Error("工具未声明所需权限。"); alive();
      };
      const valid = (selection: ReaderSelection) => {
        alive();
        const current = readerTools.getSnapshot();
        if (!current.context || current.context.id !== selection.documentId || current.context.revision !== selection.revision || current.context.blockedReason || JSON.stringify(current.selection?.anchor) !== JSON.stringify(selection.anchor)) throw new Error(current.context?.blockedReason || "文档或选区已变化，请重新选择文字。");
      };
      const externalTool = id.includes(".");
      let storage: ReaderToolApi["storage"] = externalTool ? { ...pluginRegistry.storage(id), subscribe: pluginRegistry.subscribe } : readerToolStorage(id, item.manifest.storageVersion);
      const toolApi: ReaderToolApi = {
        selection: () => { permit("selection.read"); return readerTools.getSnapshot().selection; },
        async capabilities() {
          alive();
          const mode = await coreApi.getRuntimeMode(controller.signal);
          alive();
          return { platform: "__TAURI_INTERNALS__" in globalThis ? "desktop" : mode, hostApiVersion: 1,
            permissions: [...item.manifest.permissions], maxSelectionCharacters: READER_SELECTION_MAX_CHARS,
            storageSchemaVersion: item.manifest.storageVersion ?? 1, storageQuotaBytes: READER_TOOL_STORAGE_BYTES,
            translationCache: { entries: 32, bytes: 512 * 1024, ttlMs: 5 * 60_000 } };
        },
        storage: { get: (key, fallback) => { permit("storage.own"); return storage.get(key, fallback); }, set: (key, value) => { permit("storage.own"); storage.set(key, value); }, subscribe(listener) {
          permit("storage.own"); const unsubscribe = storage.subscribe(listener);
          controller.signal.addEventListener("abort", unsubscribe, { once: true });
          return () => { unsubscribe(); controller.signal.removeEventListener("abort", unsubscribe); };
        } },
        close: () => { alive(); readerTools.close(); },
        async saveExcerpt(selection, translation, note) { permit("annotations.create"); valid(selection); await readerDataApi.annotate(selection.documentId, selection.revision, selection.anchor, note, translation); window.dispatchEvent(new Event("zhiye:reading-data-changed")); },
        async translate(selection, language, onText, signal, options = {}) {
          permit("translation.request"); valid(selection);
          if (selection.anchor.quote.length > READER_SELECTION_MAX_CHARS) throw new Error(`每次最多翻译 ${READER_SELECTION_MAX_CHARS} 个字符，请缩短选区。`);
          const requestSignal = AbortSignal.any([signal, controller.signal]);
          const settings = await coreApi.getLlmSettings(requestSignal);
          if (!settings.enabled) throw new Error("请先在智能设置中启用 AI。");
          const contextVersion = readerTools.getSnapshot().contextVersion;
          const glossary = parseTranslationGlossary(options.glossary ?? []);
          if (options.glossaryRevision !== undefined && (!Number.isSafeInteger(options.glossaryRevision) || options.glossaryRevision < 0)) throw new Error("术语表版本无效。");
          valid(selection); requestSignal.throwIfAborted();
          const model = settings[settings.target];
          const cacheKey = JSON.stringify([contextVersion, selection.documentId, selection.revision, selection.anchor.quote, language, settings.target, model.endpointUrl, model.model, settings.revision, settings.apiKeyConfigured, options.glossaryRevision ?? 0, glossary]);
          const cached = translationCache.get(cacheKey);
          if (cached !== null) { valid(selection); requestSignal.throwIfAborted(); onText(cached); return; }
          if (translating.has(cacheKey)) throw new Error("相同选区正在另一个阅读工具中翻译，请稍候。");
          translating.add(cacheKey);
          let output = "";
          try {
            await streamSelectionTranslation(selection.documentId, { text: selection.anchor.quote, revision: selection.revision, language, settingsRevision: settings.revision, ...(glossary.length ? { glossary } : {}) }, (text) => { valid(selection); requestSignal.throwIfAborted(); output += text; onText(text); }, requestSignal);
            valid(selection); requestSignal.throwIfAborted();
            if (readerTools.getSnapshot().contextVersion !== contextVersion) throw new Error("文档上下文已变化，请重新选择文字。");
            translationCache.set(cacheKey, output);
          } finally { translating.delete(cacheKey); }
        },
      };
      void item.load().then((module) => {
        if (controller.signal.aborted) return;
        if (module.manifest.id !== id || module.manifest.hostApiVersion !== 1 || (module.manifest.storageVersion ?? 1) !== (item.manifest.storageVersion ?? 1) || module.manifest.permissions.some((permission) => !item.manifest.permissions.includes(permission))) throw new Error("Incompatible reader tool");
        if (!externalTool) storage = readerToolStorage(id, module.manifest.storageVersion, "storageMigrations" in module ? module.storageMigrations : undefined);
        readerTools.register(id, module, toolApi);
      }).catch(() => { if (!controller.signal.aborted) readerTools.fail(id); });
    }
  }, [state.enabled, state.retries, externalKey]);
  useEffect(() => () => { for (const [id, value] of active.current) { value.controller.abort(); readerTools.unregister(id); } active.current.clear(); translationCache.clear(); readerTools.setContext(null); }, []);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (document.querySelector("dialog[open]") || !readerTools.getSnapshot().context) return;
      for (const [id, tool] of Object.entries(state.tools)) {
        const command = tool.module.command;
        if (command.key && event.key.toLowerCase() === command.key && Boolean(event.altKey) === Boolean(command.altKey) && !event.ctrlKey && !event.metaKey) { event.preventDefault(); readerTools.open(id); return; }
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [state.tools]);
  const selection = state.selection, tool = state.overlay ? state.tools[state.overlay] : null;
  const visible = selection && selection !== hiddenSelection && state.context && !state.context.blockedReason && !state.context.hideSelectionActions && selection.anchor.source !== "editor" && !state.overlay && !modal;
  const save = async (item: ReaderSelection, note = "") => {
    await readerDataApi.annotate(item.documentId, item.revision, item.anchor, note);
    notify(note ? "笔记已保存到摘录。" : "摘录已保存。");
    window.dispatchEvent(new Event("zhiye:reading-data-changed"));
  };
  const ribbon = visible && !ink ? <div className="reader-selection-actions" role="toolbar" aria-label="选区操作" style={{ left: Math.max(8, Math.min(selection.rect.left, innerWidth - 230)), top: Math.max(8, Math.min(innerHeight - 50, selection.rect.top + selection.rect.height + 8)) }} onPointerDown={(event) => event.preventDefault()}>
    <Button onClick={() => void save(selection).catch(cause => toast.error((cause as Error).message))}>保存摘录</Button>
    {Object.entries(state.tools).map(([id, entry]) => <Button key={id} onClick={() => readerTools.open(id)}>{entry.module.selectionAction.title}</Button>)}
  </div> : null;
  return createPortal(<>
    <div className="reader-overlay-host" style={{ visibility: modal ? "hidden" : undefined }}>
      {ribbon}
      {tool && state.context && <FloatingTool key={`${state.overlay}:${state.context.id}:${state.context.revision}`} title={tool.module.manifest.name} onClose={readerTools.close}><ReaderToolBoundary onClose={readerTools.close}><tool.module.Overlay api={tool.api} selection={selection} active={!modal} /></ReaderToolBoundary></FloatingTool>}
    </div>
    {ink && state.context && <PaperSelection key={state.context.id} selection={visible ? selection : null}
      title={state.context.title} tools={state.tools} notify={notify} dismiss={() => setHiddenSelection(selection)} save={save} />}
  </>, document.body);
}
