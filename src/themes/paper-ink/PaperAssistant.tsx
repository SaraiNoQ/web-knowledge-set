import { useId, useState, type ReactNode } from "react";
import { TRANSLATION_LANGUAGES, type TranslationLanguage } from "../../../shared/types";
import type { DerivedMode } from "../../components/DerivedKnowledge";
import { Button, IconButton, Select, Textarea } from "../../components/ui/Controls";
import { WorkspaceIcon } from "../../components/ui/WorkspaceIcon";

import { Modal } from "../../components/ui/Modal";
import { QuestionScopePicker } from "./QuestionScopePicker";
import type { QuestionScope } from "../../../shared/question-scope";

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
  onGenerate: (mode: DerivedMode, scope?: QuestionScope) => void;
  history: ReactNode;
  generating: boolean;
  cancelling: boolean;
  onCancel: () => void;
  onHistoryOpen: () => void;
  children: ReactNode;
}

export function PaperAssistant(props: PaperAssistantProps) {
  const { title, open, working, prompt, language, blocked, loading } = props;
  const mode = open ? props.mode : "custom";
  const asking = mode === "custom";
  const [scope, setScope] = useState<QuestionScope>();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const bodyId = useId();
  const canSend = !working && !loading && !blocked && (!asking || Boolean(prompt.trim() && (!Array.isArray(scope) || scope.length)));
  function submit() {
    if (!canSend) return;
    if (!open) props.onMode(mode);
    props.onGenerate(mode, asking ? scope : undefined);
  }
  return <section className="ink-assistant" id="derived-knowledge" aria-label="文章 AI 助手">
    <header className="ink-assistant-heading">
      <h3><WorkspaceIcon name="sparkles" size={18} />AI 助手</h3>
      <div className="ink-assistant-heading-actions">
        <IconButton label={collapsed ? "展开 AI 助手" : "收起 AI 助手"} className="ink-assistant-toggle"
          aria-controls={bodyId} aria-expanded={!collapsed} onClick={() => setCollapsed(value => !value)}>
          <WorkspaceIcon name="chevron" size={17} />
        </IconButton>
        <IconButton label="查看生成记录" aria-haspopup="dialog" onClick={() => { setHistoryOpen(true); props.onHistoryOpen(); }}>
          <WorkspaceIcon name="history" size={17} />
        </IconButton>
      </div>
    </header>
    <div id={bodyId} hidden={collapsed}>
      <div className="ink-assistant-modes" role="group" aria-label="处理方式">
        {(Object.keys(labels) as DerivedMode[]).filter(value => value !== "tag-suggestions" || props.showTags).map(value =>
          <Button key={value} variant="ghost" aria-pressed={mode === value} disabled={working} onClick={() => props.onMode(value)}>{labels[value]}</Button>
        )}
      </div>
      <form className="ink-composer" onSubmit={event => { event.preventDefault(); submit(); }}>
        {asking ? <Textarea rows={2} maxLength={4000} value={prompt} aria-label="就这篇文章提问" placeholder={scope === undefined ? "就这篇文章提问…" : scope === "all" ? "在所有文章中查找答案…" : "就指定文章提问…"}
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
          {asking ? (!collapsed && <QuestionScopePicker scope={scope} onChange={setScope} disabled={working} title={title} />)
            : <span className="ink-mode-context" title={title}><WorkspaceIcon name="document" size={14} />当前文章</span>}
          <Button type={props.generating ? "button" : "submit"} variant="primary"
            onClick={props.generating ? event => { event.preventDefault(); props.onCancel(); } : undefined} className={asking ? "ink-send is-icon" : "ink-send"}
            aria-label={props.generating ? "取消生成" : asking ? "发送问题" : `生成${labels[mode]}`} title={props.generating ? "取消生成" : asking ? "发送问题（⌘ / Ctrl + Enter）" : undefined} disabled={props.generating ? props.cancelling : !canSend}>
            {!asking && (working ? "生成中…" : `生成${labels[mode]}`)}{props.generating ? <span className="ink-send-spinner" role="status" aria-label="正在生成回答" /> : <WorkspaceIcon name="arrowUp" size={16} />}
          </Button>
        </div>
      </form>
      {blocked && <p className="ink-assistant-hint">{blocked}</p>}
      {open && (loading ? <p className="ink-assistant-hint" role="status">正在读取生成记录…</p> : props.children)}
    </div>
    {historyOpen && <Modal open title="生成记录" className="ink-history-modal" onClose={() => setHistoryOpen(false)}>
      {loading ? <p role="status">正在读取记录…</p> : props.history}
    </Modal>}
  </section>;
}
