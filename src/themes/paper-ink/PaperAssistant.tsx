import { useId, useState, type ReactNode } from "react";
import { TRANSLATION_LANGUAGES, type TranslationLanguage } from "../../../shared/types";
import type { DerivedMode } from "../../components/DerivedKnowledge";
import { Button, IconButton, Select, Textarea } from "../../components/ui/Controls";
import { WorkspaceIcon } from "../../components/ui/WorkspaceIcon";

const labels = { summary: "摘要", outline: "提纲", keywords: "关键词", translation: "翻译", "tag-suggestions": "标签", custom: "提问" } satisfies Record<DerivedMode, string>;

interface PaperAssistantProps {
  title: string;
  open: boolean;
  mode: DerivedMode;
  showTags: boolean;
  prompt: string;
  language: TranslationLanguage;
  working: boolean;
  loading: boolean;
  blocked: string | null;
  onMode: (mode: DerivedMode) => void;
  onPrompt: (value: string) => void;
  onLanguage: (value: TranslationLanguage) => void;
  onGenerate: (mode: DerivedMode) => void;
  onClose: () => void;
  children: ReactNode;
}

export function PaperAssistant(props: PaperAssistantProps) {
  const { title, open, working, prompt, language, blocked, loading } = props;
  const mode = open ? props.mode : "custom";
  const asking = mode === "custom";
  const [contextOpen, setContextOpen] = useState(false);
  const contextId = useId();
  const canSend = !working && !loading && !blocked && (!asking || Boolean(prompt.trim()));
  function submit() {
    if (!canSend) return;
    if (!open) props.onMode(mode);
    props.onGenerate(mode);
  }
  return <section className="ink-assistant" id="derived-knowledge" aria-label="文章 AI 助手">
    <header className="ink-assistant-heading">
      <h3><WorkspaceIcon name="sparkles" size={18} />AI 助手</h3>
      <IconButton label={open ? "关闭助手" : "查看生成记录"} aria-expanded={open}
        onClick={() => { if (open) props.onClose(); else props.onMode("custom"); }}>
        <WorkspaceIcon name={open ? "close" : "history"} size={16} />
      </IconButton>
    </header>
    <div className="ink-assistant-modes" role="group" aria-label="处理方式">
      {(Object.keys(labels) as DerivedMode[]).filter(value => value !== "tag-suggestions" || props.showTags).map(value =>
        <Button key={value} variant="ghost" aria-pressed={mode === value} disabled={working} onClick={() => props.onMode(value)}>{labels[value]}</Button>
      )}
    </div>
    <form className="ink-composer" onSubmit={event => { event.preventDefault(); submit(); }}>
      {asking ? <Textarea rows={2} maxLength={4000} value={prompt} aria-label="就这篇文章提问" placeholder="就这篇文章提问…"
        disabled={working} onChange={event => props.onPrompt(event.target.value)} onKeyDown={event => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submit();
          }
        }} /> : mode === "translation" && <label className="ink-translation-language"><span>译成</span>
          <Select aria-label="翻译目标语言" density="compact" value={language} disabled={working} onChange={event => props.onLanguage(event.target.value as TranslationLanguage)}>
            {Object.entries(TRANSLATION_LANGUAGES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Select>
        </label>}
      <div className="ink-composer-actions">
        <Button className="ink-context-toggle" variant="ghost" aria-expanded={contextOpen} aria-controls={contextId}
          onClick={() => setContextOpen(!contextOpen)}>
          <WorkspaceIcon name="document" size={14} />当前文章<WorkspaceIcon name="chevron" size={11} />
        </Button>
        <Button type="submit" variant="primary" className={asking ? "ink-send is-icon" : "ink-send"}
          aria-label={asking ? "发送问题" : `生成${labels[mode]}`} title={asking ? "发送问题（⌘ / Ctrl + Enter）" : undefined} disabled={!canSend}>
          {!asking && (working ? "生成中…" : `生成${labels[mode]}`)}<WorkspaceIcon name="arrowUp" size={16} />
        </Button>
      </div>
      <p className="ink-context-title" id={contextId} hidden={!contextOpen}>{title || "未命名文章"}</p>
    </form>
    {blocked && <p className="ink-assistant-hint">{blocked}</p>}
    {open && (loading ? <p className="ink-assistant-hint" role="status">正在读取生成记录…</p> : props.children)}
  </section>;
}
