import { useEffect, useRef, useState } from "react";
import { TRANSLATION_LANGUAGES, type TranslationLanguage } from "../../shared/types";
import type { ReaderToolApi, ReaderToolModule, ReaderToolViewProps } from "./runtime";
import { Button, Checkbox, Select } from "../components/ui/Controls";
import { TranslationGlossaryEditor } from "./TranslationGlossaryEditor";
import { useInterfaceTheme } from "../themes/registry";
import { PaperTranslation } from "../themes/paper-ink/PaperTranslation";
import { useToast } from "../components/ui/Feedback";
import { applicableGlossary, readGlossary } from "./glossary";

function preferences(api: ReaderToolApi) {
  const value = api.storage.get<TranslationLanguage>("language", "zh-CN");
  return { language: Object.hasOwn(TRANSLATION_LANGUAGES, value) ? value : "zh-CN" as TranslationLanguage,
    automatic: api.storage.get<unknown>("automatic", false) === true,
    glossary: readGlossary(api.storage.get("glossary", { revision: 0, terms: [] })) };
}

function TranslationView({ api, selection, active = true }: ReaderToolViewProps) {
  const toast = useToast();
  const ink = useInterfaceTheme() === "paper-ink";
  const [prefs, setPrefs] = useState(() => preferences(api));
  const { language, automatic, glossary } = prefs;
  const [output, setOutput] = useState(""), [busy, setBusy] = useState(false), [complete, setComplete] = useState(false), [error, setError] = useState("");
  const [settingsError, setSettingsError] = useState("");
  const request = useRef<AbortController | null>(null), mode = useRef<"manual" | "auto">("manual"), generation = useRef(0);
  const selectionKey = selection ? JSON.stringify([selection.documentId, selection.revision, selection.anchor]) : "";
  const inputKey = JSON.stringify([selectionKey, language, glossary.revision, settingsError]);
  const refresh = () => {
    try { const next = preferences(api); setPrefs((old) => JSON.stringify(old) === JSON.stringify(next) ? old : next); setSettingsError(""); }
    catch (cause) { setSettingsError((cause as Error).message); }
  };
  useEffect(() => api.storage.subscribe(refresh), [api]);
  useEffect(() => {
    request.current?.abort(); request.current = null; generation.current += 1;
    setOutput(""); setBusy(false); setComplete(false); setError("");
    return () => { request.current?.abort(); generation.current += 1; };
  }, [inputKey]);
  const saveSetting = (key: string, value: unknown) => {
    try { api.storage.set(key, value); refresh(); return true; }
    catch (cause) { toast.error((cause as Error).message); return false; }
  };
  const translate = async (requestedMode: "manual" | "auto" = "manual") => {
    if (!selection || busy || settingsError || (requestedMode === "auto" && !active)) return;
    request.current?.abort();
    const controller = new AbortController(), current = ++generation.current;
    request.current = controller; mode.current = requestedMode;
    setBusy(true); setError(""); setComplete(false); setOutput("");
    let result = "", timer = 0;
    const flush = () => { if (generation.current === current && !controller.signal.aborted) setOutput(result); };
    try {
      await api.translate(selection, language, (text) => { result += text; if (!timer) timer = window.setTimeout(() => { timer = 0; flush(); }, 80); }, controller.signal,
        { glossary: applicableGlossary(glossary, selection.anchor.quote), glossaryRevision: glossary.revision });
      if (generation.current === current && !controller.signal.aborted) { flush(); setComplete(true); }
    } catch (cause) { if (!controller.signal.aborted && generation.current === current) setError((cause as Error).message); }
    finally { window.clearTimeout(timer); if (request.current === controller) request.current = null; if (generation.current === current) setBusy(false); }
  };
  const translateRef = useRef(translate); translateRef.current = translate;
  useEffect(() => {
    if (!automatic || !active || !selection || settingsError) return;
    const scheduled = generation.current;
    const timer = window.setTimeout(() => {
      if (scheduled === generation.current) void translateRef.current("auto");
    }, 600);
    return () => { clearTimeout(timer); if (mode.current === "auto") request.current?.abort(); };
  }, [automatic, active, inputKey]);
  const cancel = () => {
    request.current?.abort(); request.current = null; generation.current += 1;
    setBusy(false); setComplete(false);
  };
  const copy = () => void navigator.clipboard.writeText(output).then(() => toast.success("译文已复制。"), () => toast.error("无法复制，请手动选择译文。"));
  const save = () => {
    if (selection && complete) void api.saveExcerpt(selection, output, `翻译 · ${TRANSLATION_LANGUAGES[language]}`)
      .then(() => toast.success("译文已保存为摘录，正文未修改。"), cause => toast.error((cause as Error).message));
  };
  const languages = <Select aria-label="目标语言" value={language} disabled={!!settingsError} onChange={event => saveSetting("language", event.target.value as TranslationLanguage)}>
    {Object.entries(TRANSLATION_LANGUAGES).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
  </Select>;
  const automaticControl = <Checkbox wrapperClassName="translation-automatic" label={ink ? "自动翻译" : "稳定选区后自动翻译"}
    title="只在翻译工具打开时，将选中的文字发送给已配置的模型" checked={automatic}
    disabled={!!settingsError} onChange={event => saveSetting("automatic", event.target.checked)} />;
  if (ink) return <PaperTranslation language={languages} automatic={automaticControl} quote={selection?.anchor.quote}
    output={output} busy={busy} error={settingsError || error} disabled={!!settingsError} complete={complete}
    onTranslate={() => void translate()} onCancel={cancel} onCopy={copy} onSave={save} />;
  return <div className="selection-translation">
    <div className="selection-translation-controls"><label>目标语言{languages}</label>
      <div className="reader-tool-actions"><Button disabled={!selection || busy || !!settingsError} onClick={() => void translate()}>翻译选区</Button>{busy && <Button onClick={cancel}>取消</Button>}</div>
    </div>
    {automaticControl}
    <p className="translation-hint">开启后，仅在工具打开时向已配置的模型发送选区。</p>
    {selection ? <blockquote aria-label="待翻译选区">{selection.anchor.quote}</blockquote> : <p className="translation-empty">选择正文、编辑器或论文中的文字，即可翻译。</p>}
    {busy && <p role="status">正在翻译…</p>}
    {output && <pre className="selection-translation-output" aria-label="选区译文">{output}</pre>}
    {(error || settingsError) && <p className="error-text" role="alert">{settingsError || error}</p>}
    {output && <div className="reader-tool-actions"><Button onClick={copy}>复制译文</Button><Button disabled={!complete || !selection || !!settingsError} onClick={save}>保存译文摘录</Button></div>}
    <TranslationGlossaryEditor storage={api.storage} />
  </div>;
}

export const translationTool: ReaderToolModule = {
  manifest: { id: "translation", name: "翻译", version: "1.0.0", hostApiVersion: 1, storageVersion: 1, permissions: ["selection.read", "translation.request", "storage.own", "annotations.create"] },
  command: { id: "translate-selection", title: "翻译选区", key: "t", altKey: true },
  selectionAction: { title: "翻译" }, Overlay: TranslationView, Panel: TranslationView,
};
