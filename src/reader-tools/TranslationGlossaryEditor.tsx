import { useEffect, useState } from "react";
import { ReaderInputError } from "../../shared/reader-tools";
import { Button, IconButton, Input } from "../components/ui/Controls";
import { WorkspaceIcon } from "../components/ui/WorkspaceIcon";
import { FileSelectButton } from "../components/ui/Uploads";
import { useToast } from "../components/ui/Feedback";
import { exportGlossary, importGlossary, mergeGlossary, readGlossary, type TranslationGlossary } from "./glossary";
import type { ReaderToolApi } from "./runtime";

const message = (cause: unknown) => cause instanceof ReaderInputError
  ? "请填写原词和译法，每项限 80 个字符，原词不能重复。"
  : (cause as Error).message;

export function TranslationGlossaryEditor({ storage, settings = false }: {
  storage: ReaderToolApi["storage"]; settings?: boolean;
}) {
  const toast = useToast();
  const [source, setSource] = useState(""), [target, setTarget] = useState("");
  const [glossary, setGlossary] = useState<TranslationGlossary>({ revision: 0, terms: [] });
  const [readError, setReadError] = useState(""), [error, setError] = useState("");
  const current = () => readGlossary(storage.get("glossary", { revision: 0, terms: [] }));
  useEffect(() => {
    const refresh = () => {
      try { setGlossary(current()); setReadError(""); }
      catch (cause) { setReadError(message(cause)); }
    };
    refresh();
    return storage.subscribe(refresh);
  }, [storage]);
  const save = (next: TranslationGlossary) => {
    storage.set("glossary", next);
    setError("");
  };
  const remove = (source: string) => {
    try {
      const latest = current();
      save({ revision: latest.revision + 1, terms: latest.terms.filter(entry => entry.source !== source) });
    } catch (cause) { setError(message(cause)); }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([exportGlossary(glossary)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url; link.download = "zhiye-glossary.json"; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const actions = <div className="reader-tool-actions">
    <Button disabled={!!readError || !glossary.terms.length} onClick={download}>导出术语</Button>
    <FileSelectButton label="导入术语" inputLabel="导入术语文件" accept=".json,application/json" disabled={!!readError} onChange={event => {
      const file = event.currentTarget.files?.[0]; event.currentTarget.value = "";
      if (!file) return;
      if (file.size > 64 * 1024) { setError("术语文件超过 64 KiB。"); return; }
      void file.text().then(text => {
        save(importGlossary(text, current())); toast.success("术语已合并导入。");
      }).catch(cause => setError(message(cause)));
    }} />
  </div>;
  const editor = <>
    <form onSubmit={event => {
      event.preventDefault();
      try { save(mergeGlossary(current(), [{ source, target }])); setSource(""); setTarget(""); }
      catch (cause) { setError(message(cause)); }
    }}>
      <label>原词<Input value={source} maxLength={80} disabled={!!readError} onChange={event => setSource(event.target.value)} /></label>
      <label>首选译法<Input value={target} maxLength={80} disabled={!!readError} onChange={event => setTarget(event.target.value)} /></label>
      <Button variant={settings ? "primary" : "secondary"} type="submit" disabled={!!readError}>{settings && <WorkspaceIcon name="plus" size={15} />}添加术语</Button>
    </form>
    {(readError || error) && <p role="alert" className="error-text">{readError || error}</p>}
    {glossary.terms.length > 0 && <ul>{glossary.terms.map(term => <li key={term.source}>
      <span><strong>{term.source}</strong><span>{term.target}</span></span>
      {settings
        ? <IconButton disabled={!!readError} label={`删除术语：${term.source}`} onClick={() => remove(term.source)}><WorkspaceIcon name="trash" size={16} /></IconButton>
        : <Button disabled={!!readError} aria-label={`删除术语：${term.source}`} onClick={() => remove(term.source)}>删除</Button>}
    </li>)}</ul>}
  </>;
  if (settings) return <section className="translation-glossary ink-glossary" aria-label="翻译术语表">
    <header><h3>术语表 <span>{glossary.terms.length}</span></h3>{actions}</header>
    {editor}
    <p className="translation-hint">仅保存在此浏览器。翻译时最多匹配 20 条术语。</p>
  </section>;
  return <details className="translation-glossary">
    <summary>术语表（{glossary.terms.length}）</summary>
    <p className="translation-hint">保存在本浏览器，可导出备份。每次应用选区中匹配的最多 20 条术语。</p>
    {editor}{actions}
  </details>;
}
