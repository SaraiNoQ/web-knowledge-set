import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { TRANSLATION_LANGUAGES } from "../../shared/types";
import type {
  DerivedResult,
  DerivedResultType,
  DerivedTask,
  KnowledgeDocument,
  LlmSettings,
  TranslationLanguage,
} from "../../shared/types";
import { api } from "../api";
import { userErrorMessage } from "../error-messages";
import { Button, IconButton, Select, Checkbox, Textarea } from "./ui/Controls";
import { PaperAssistant } from "../themes/paper-ink/PaperAssistant";
import { SegmentedControl } from "./ui/SegmentedControl";
import { WorkspaceIcon } from "./ui/WorkspaceIcon";
import { useDialogs, useToast } from "./ui/Feedback";

const TYPE_LABEL: Record<DerivedResultType, string> = {
  summary: "内容摘要",
  outline: "文章提纲",
  keywords: "关键词",
  "tag-suggestions": "推荐标签",
  translation: "翻译",
};
export type DerivedMode = DerivedResultType | "custom";
const CUSTOM_LABEL = "提问分析";
const LIGHTWEIGHT_RESULT_CHARS = 250_000;

function typeLabel(type: DerivedResultType, targetLanguage?: TranslationLanguage | null, promptVersion?: string) {
  if (promptVersion?.startsWith("custom-v1-") || promptVersion?.startsWith("cloud-custom-v1-")) return CUSTOM_LABEL;
  return type === "translation" && targetLanguage ? `翻译 · ${TRANSLATION_LANGUAGES[targetLanguage]}` : TYPE_LABEL[type];
}

function dateTime(value: string) {
  try {
    return new Intl.DateTimeFormat("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(value));
  } catch {
    return value;
  }
}

function stringList(output: string) {
  try {
    const value = JSON.parse(output) as unknown;
    return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean))] : [];
  } catch {
    return output.split(/[,，\n]/u).map((value) => value.replace(/^[-*#\s]+/u, "").trim()).filter(Boolean);
  }
}

function ModelMarkdown({ children }: { children: string }) {
  return (
    <div className="derived-markdown">
      <ReactMarkdown
        skipHtml
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ children: label }) => <span className="derived-blocked-link">{label}</span>,
          img: ({ alt }) => <span className="derived-blocked-image" role="img" aria-label={alt ? `模型图片：${alt}` : "模型图片"}>[图片请求已阻止{alt ? `：${alt}` : ""}]</span>,
        }}
      >{children}</ReactMarkdown>
    </div>
  );
}

function DerivedOutput({ result, markdown, onLoadMarkdown }: {
  result: DerivedResult;
  markdown: boolean;
  onLoadMarkdown: () => void;
}) {
  const keywords = result.type === "keywords" ? stringList(result.output) : [];
  if (keywords.length > 1) return <p className="derived-keywords">{keywords.join(" · ")}</p>;
  if (result.output.length <= LIGHTWEIGHT_RESULT_CHARS || markdown) return <ModelMarkdown>{result.output}</ModelMarkdown>;
  return (
    <div className="derived-lightweight">
      <div><span>纯文阅读</span><p>结果超过25万字符，暂以纯文字显示。</p><Button type="button" onClick={onLoadMarkdown}>显示排版</Button></div>
      <pre aria-label="生成结果纯文本">{result.output}</pre>
    </div>
  );
}

interface DerivedKnowledgeProps {
  dock?: HTMLElement | null;
  onOpenMode?: (mode: DerivedMode) => void;
  cloud?: boolean;
  hideTagSuggestions?: boolean;
  document: KnowledgeDocument;
  open: boolean;
  preferredType: DerivedMode;
  onTypeChange: (type: DerivedMode) => void;
  onClose: () => void;
  generationBlockedReason: string | null;
  onAdoptTags: (tags: string[]) => Promise<void>;
}

export function DerivedKnowledge({ dock, onOpenMode, cloud = false, hideTagSuggestions = false, document, open, preferredType: type, onTypeChange, onClose, generationBlockedReason, onAdoptTags }: DerivedKnowledgeProps) {
  const dialogs = useDialogs();
  const toast = useToast();
  const [settings, setSettings] = useState<LlmSettings | null>(null);
  const [results, setResults] = useState<DerivedResult[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [task, setTask] = useState<DerivedTask | null>(null);
  const [targetLanguage, setTargetLanguage] = useState<TranslationLanguage>("zh-CN");
  const [customPrompt, setCustomPrompt] = useState("");
  const [markdownResults, setMarkdownResults] = useState<Set<string>>(() => new Set());
  const [selectedTags, setSelectedTags] = useState<{ resultId: string; tags: string[] }>({ resultId: "", tags: [] });
  const activeRequest = useRef<AbortController | null>(null);
  const cancelTaskId = useRef<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [sending, setSending] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const contextRef = useRef("");
  contextRef.current = `${document.id}:${document.revision}`;
  const pollRevision = useRef(0);
  const resultsRevision = useRef(0);
  const resultsRef = useRef(results);
  const busyRef = useRef(busy);
  resultsRef.current = results;
  busyRef.current = busy;
  const cloudKeyMissing = Boolean(cloud && settings?.target === "remote" && !settings.apiKeyConfigured);

  const loadResults = useCallback(async (resultPage = page, signal?: AbortSignal) => {
    const context = contextRef.current;
    const revision = ++resultsRevision.current;
    const response = await api.listDerivedResults(document.id, resultPage, signal);
    if (signal?.aborted || contextRef.current !== context || revision !== resultsRevision.current) return;
    setResults(response.items);
    setTotal(response.total);
    setPage(response.page);
  }, [document.id, page]);

  useEffect(() => {
    const controller = new AbortController();
    contextRef.current = `${document.id}:${document.revision}`;
    setLoading(true);
    setResults([]);
    setTotal(0);
    setBusy(false);
    setSending(false);
    setCancelling(false);
    setNotice("");
    cancelTaskId.current = null;
    setTask(null);
    setCustomPrompt("");
    setMarkdownResults(new Set());
    setSelectedTags({ resultId: "", tags: [] });
    setError("");
    void Promise.all([
      api.getLlmSettings(controller.signal).then(setSettings),
      loadResults(1, controller.signal),
      api.getDerivedTask(document.id, controller.signal).then(value => { if (!controller.signal.aborted) setTask(value); }),
    ]).catch((cause) => {
      if ((cause as Error).name !== "AbortError") setError((cause as Error).message);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => {
      contextRef.current = "";
      // Detach this article from late responses; navigation alone does not cancel a submitted task.
      activeRequest.current = null;
      controller.abort();
    };
  }, [document.id, document.revision]);

  useEffect(() => {
    if (!open || !cloud) return;
    const controller = new AbortController();
    setError("");
    const refresh = () => void api.getLlmSettings(controller.signal).then(setSettings).catch((cause) => {
      if ((cause as Error).name !== "AbortError") setError((cause as Error).message);
    });
    refresh();
    window.addEventListener("storage", refresh);
    return () => {
      controller.abort();
      window.removeEventListener("storage", refresh);
    };
  }, [cloud, open]);

  useEffect(() => {
    if (task?.status !== "running") return;
    const context = contextRef.current;
    let completed = false;
    let pending = false;
    const timer = window.setInterval(() => {
      if (pending || cancelTaskId.current === task.id) return;
      pending = true;
      const revision = pollRevision.current;
      const valid = () => !completed && revision === pollRevision.current && contextRef.current === context;
      void api.getDerivedTaskById(task.id).then((updated) => {
        if (!valid()) return;
        setTask(updated);
        if (updated.status === "succeeded") {
          completed = true;
          toast.success(`${typeLabel(updated.type, updated.targetLanguage, updated.preview.promptVersion)}已生成，正文与标签均未修改。`);
          void loadResults(1);
        }
      }).catch((cause) => { if (valid()) setError((cause as Error).message); }).finally(() => { pending = false; });
    }, 900);
    return () => { completed = true; window.clearInterval(timer); };
  }, [loadResults, task?.id, task?.status, toast]);

  const generate = async (mode: DerivedMode = type, questionScope?: import("../../shared/question-scope").QuestionScope) => {
    if (busyRef.current || !settings?.enabled || task?.status === "running" || (mode === "custom" && !customPrompt.trim()) || generationBlockedReason || cloudKeyMissing) return;
    busyRef.current = true;
    const request = new AbortController();
    activeRequest.current = request;
    const current = () => activeRequest.current === request;
    setSending(true);
    setBusy(true);
    setError("");
    setNotice("");
    const context = contextRef.current;
    try {
      const value = await api.previewDerivedResult(document.id, mode === "custom" ? "summary" : mode, document.revision,
        mode === "translation" ? targetLanguage : undefined, mode === "custom" ? customPrompt : undefined, questionScope, request.signal);
      if (request.signal.aborted || !current() || contextRef.current !== context) return;
      // The local service returns a task ID. Keep that response so cancellation can reach the running job.
      const started = await api.startDerivedTask(document.id, value, value.inlineGeneration ? request.signal : undefined);
      if (request.signal.aborted && started.status === "running") {
        if (current()) {
          cancelTaskId.current = started.id;
          setTask(started);
        }
        let stopped: DerivedTask;
        try { stopped = await api.cancelDerivedTask(started.id); }
        finally { if (current()) cancelTaskId.current = null; }
        if (current()) {
          setTask(stopped);
          if (stopped.status === "succeeded") await loadResults(1);
        }
        return;
      }
      if (!current() || contextRef.current !== context) return;
      setTask(started);
      setSending(false);
      if (started.status === "succeeded") {
        if (!request.signal.aborted) toast.success(`${typeLabel(started.type, started.targetLanguage, started.preview.promptVersion)}已生成。`);
        await loadResults(1);
      }
    } catch (cause) {
      if (current() && (cause as Error).name !== "AbortError") setError((cause as Error).message);
    } finally {
      if (current()) {
        activeRequest.current = null;
        busyRef.current = false;
        setCancelling(false);
        setSending(false);
        setBusy(false);
      }
    }
  };

  const cancel = async () => {
    if (activeRequest.current && sending) {
      setCancelling(true);
      activeRequest.current.abort();
      return;
    }
    if (!task || task.status !== "running" || cancelTaskId.current || busyRef.current) return;
    const context = contextRef.current;
    const current = () => cancelTaskId.current === task.id && contextRef.current === context;
    pollRevision.current++;
    cancelTaskId.current = task.id;
    busyRef.current = true;
    setCancelling(true);
    setBusy(true);
    setError("");
    try {
      const stopped = await api.cancelDerivedTask(task.id);
      if (!current()) return;
      setTask(stopped);
      if (stopped.status === "succeeded") await loadResults(1);
      if (stopped.status === "cancelled" && !onOpenMode) setNotice("已取消这次生成。");
    } catch (cause) {
      if (current()) setError((cause as Error).message);
    } finally {
      if (current()) {
        cancelTaskId.current = null;
        busyRef.current = false;
        setCancelling(false);
        setBusy(false);
      }
    }
  };

  const retry = async () => {
    if (!task || (task.status !== "failed" && task.status !== "cancelled")) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      setTask(await api.retryDerivedTask(task.id));
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const pin = async (result: DerivedResult) => {
    setBusy(true);
    setError("");
    try {
      await api.pinDerivedResult(document.id, result.id, !result.pinned);
      await loadResults(page);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (result: DerivedResult) => {
    if (busyRef.current || !await dialogs.confirm(
      `删除这条${typeLabel(result.type, result.targetLanguage, result.promptVersion)}结果？`,
      { title: "删除结果", confirmLabel: "删除结果", tone: "danger" },
    )) return;
    const current = resultsRef.current.find((value) => value.id === result.id);
    if (busyRef.current || !current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await api.deleteDerivedResult(document.id, current.id);
      await loadResults(page);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const adoptTags = async (result: DerivedResult) => {
    if (selectedTags.resultId !== result.id || !selectedTags.tags.length) return;
    setBusy(true);
    setError("");
    try {
      await onAdoptTags(selectedTags.tags);
      setNotice(`已人工采纳 ${selectedTags.tags.length} 个标签。`);
      setSelectedTags({ resultId: "", tags: [] });
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const pinned = useMemo(() => results.find((result) => result.type === "summary" && result.pinned), [results]);
  const taskLabel = task ? typeLabel(task.type, task.targetLanguage, task.preview.promptVersion) : "";
  const loadResultMarkdown = (resultId: string) => setMarkdownResults((current) => new Set(current).add(resultId));

  const status = <>
    {task && task.status !== "succeeded" && (!onOpenMode || task.status === "failed") && <section className={`derived-task is-${task.status}`} aria-live="polite"><div>{!onOpenMode && <span>TASK</span>}<strong>{taskLabel}{task.status === "running" ? "正在生成" : task.status === "failed" ? "生成失败" : "已取消"}</strong>{task.status === "running" && <div className="derived-task-progress"><progress aria-label="AI 生成处理进度" max={task.progress.totalBatches} value={task.progress.completedBatches} /><small>处理进度 {task.progress.completedBatches} / {task.progress.totalBatches}</small></div>}{task.error && <small>{task.error.code} · {userErrorMessage(task.error.code)}</small>}{task.status !== "running" && task.progress.totalBatches > 1 && <small className="derived-retry-note">重试会从头开始，不复用已完成部分。</small>}</div>{task.status === "running" ? <Button type="button" onClick={() => void cancel()} disabled={busy}>取消生成</Button> : <Button type="button" onClick={() => void retry()} disabled={busy || !settings?.enabled}>重试</Button>}</section>}

    {(notice || error) && <p className={`derived-message ${error ? "is-error" : ""}`} role={error ? "alert" : "status"}>{error || notice}</p>}

  </>;
  const history = <section className="derived-history" aria-label={onOpenMode ? "历史结果" : undefined} aria-labelledby={onOpenMode ? undefined : "derived-history-title"}>
      {!onOpenMode && <div className="derived-history-head"><div><h4 id="derived-history-title">生成记录</h4></div><strong>{total} 条</strong></div>}
      {!results.length ? onOpenMode ? <p className="ink-history-empty">这篇文章还没有生成记录。</p> : <p className="derived-empty">还没有生成结果。<br />助手关闭时，不会自动请求服务。</p> : <ol>{results.map((result) => {
        const tags = result.type === "tag-suggestions" ? stringList(result.output) : [];
        const checkedTags = selectedTags.resultId === result.id ? selectedTags.tags : [];
        const metadata = <div className="derived-result-meta">{result.model} · {result.endpointId} · {result.durationMs} ms{result.usage?.totalTokens ? ` · ${result.usage.totalTokens} tokens` : ""}</div>;
        return <li key={result.id} className={result.stale ? "is-stale" : undefined}><header><div><strong>{typeLabel(result.type, result.targetLanguage, result.promptVersion)}</strong>{result.pinned && <span>已固定</span>}{result.stale && <em>正文已改</em>}{result.truncated && <em>内容截短</em>}</div><time dateTime={result.createdAt}>{dateTime(result.createdAt)}</time></header>{!onOpenMode && metadata}{result.type === "tag-suggestions" ? <fieldset className="derived-tags" disabled={busy || Boolean(generationBlockedReason)}><legend>选择要加入的标签（默认不选）</legend>{tags.map((tag) => <label key={tag}><Checkbox checked={checkedTags.includes(tag)} onChange={(event) => setSelectedTags((current) => { const selected = current.resultId === result.id ? current.tags : []; return { resultId: result.id, tags: event.target.checked ? [...new Set([...selected, tag])] : selected.filter((value) => value !== tag) }; })} />#{tag}</label>)}<Button type="button" onClick={() => void adoptTags(result)} disabled={!checkedTags.length || busy}>添加标签</Button></fieldset> : <DerivedOutput result={result} markdown={markdownResults.has(result.id)} onLoadMarkdown={() => loadResultMarkdown(result.id)} />}<footer>{onOpenMode && <details className="ink-result-details"><summary>生成详情</summary>{metadata}</details>}{result.type === "summary" && !result.promptVersion.includes("custom-v1-") && <Button type="button" onClick={() => void pin(result)} disabled={busy}>{result.pinned ? "取消固定" : "固定摘要"}</Button>}<Button type="button" className="danger" onClick={() => void remove(result)} disabled={busy}>删除结果</Button></footer></li>;
      })}</ol>}
      {total > 30 && <nav aria-label="生成记录分页"><Button type="button" disabled={page <= 1 || busy} onClick={() => void loadResults(page - 1)}>上一页</Button><span>{page} / {Math.ceil(total / 30)}</span><Button type="button" disabled={page >= Math.ceil(total / 30) || busy} onClick={() => void loadResults(page + 1)}>下一页</Button></nav>}
    </section>;

  const panel = !onOpenMode && open && (<aside id="derived-knowledge" className="derived-panel" aria-label="智能助手">
          <header><h3>智能助手</h3><IconButton label="关闭助手" onClick={onClose}><WorkspaceIcon name="close" /></IconButton></header>

          {loading ? <div className="derived-state" role="status">正在读取生成记录…</div> : (
            <>
              <section className={`derived-generator${type !== "translation" && type !== "custom" ? " is-inline" : ""}`} aria-label="生成内容">
                <div className="derived-options">
                  <SegmentedControl label="处理方式" value={type} disabled={busy || task?.status === "running" || !settings?.enabled || Boolean(generationBlockedReason) || cloudKeyMissing} options={[...(Object.entries(TYPE_LABEL) as Array<[DerivedResultType, string]>).filter(([value]) => value !== "tag-suggestions" || (!cloud && !hideTagSuggestions)).map(([value, label]) => ({ value, label })), { value: "custom", label: CUSTOM_LABEL }]} onChange={onTypeChange} />
                  {type === "translation" && <label className="derived-target-language"><span>译成</span><Select aria-label="翻译目标语言" value={targetLanguage} onChange={(event) => { setTargetLanguage(event.target.value as TranslationLanguage); }} disabled={busy || task?.status === "running" || !settings?.enabled || Boolean(generationBlockedReason) || cloudKeyMissing}>{(Object.entries(TRANSLATION_LANGUAGES) as Array<[TranslationLanguage, string]>).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</Select></label>}
                </div>
                {!settings?.enabled && <p className="derived-boundary">助手未开启，历史结果仍可查看。<br />请先到“设置”中开启。</p>}
                {cloudKeyMissing && <p className="derived-boundary">当前浏览器缺少平台密钥。<br />历史结果仍可查看，请到设置保存密钥。</p>}
                {generationBlockedReason && <p className="derived-boundary">{generationBlockedReason}</p>}
                {type !== "custom" && <Button type="button" className="primary-button" onClick={() => void generate()} disabled={busy || !settings?.enabled || task?.status === "running" || Boolean(generationBlockedReason) || cloudKeyMissing}>{busy ? "生成中…" : "开始生成"}</Button>}
              </section>

              {type === "custom" && <section className="derived-chat" aria-label="提问分析">
                <label className="derived-custom-prompt"><span>你想了解什么？</span><Textarea aria-label="提问分析 Prompt" maxLength={4_000} rows={5} value={customPrompt} onChange={(event) => setCustomPrompt(event.target.value)} placeholder="例如：总结核心观点，找出值得追问的问题。" disabled={busy || task?.status === "running"} /><small>{customPrompt.length.toLocaleString("zh-CN")} / 4,000</small></label>
                <div className="derived-chat-actions"><Button onClick={() => { setCustomPrompt(""); onTypeChange("summary"); }} disabled={busy || task?.status === "running"}>取消</Button><Button variant="primary" onClick={() => void generate()} disabled={busy || !customPrompt.trim() || !settings?.enabled || task?.status === "running" || Boolean(generationBlockedReason) || cloudKeyMissing}>{busy ? "生成中…" : "发送生成"}</Button></div>
              </section>}

              {status}{history}
            </>
          )}
        </aside>);
  const inkBlocked = generationBlockedReason || (cloudKeyMissing ? "请在智能设置中保存平台密钥。"
    : !loading && settings && !settings.enabled ? "请在智能设置中开启助手。" : null);
  return <>
      {pinned && !open && <section className={`derived-pinned ${pinned.stale ? "is-stale" : ""}`} aria-label="固定摘要"><div><span>PINNED SUMMARY</span>{pinned.stale && <em>正文已修改，建议重新生成。</em>}</div><DerivedOutput result={pinned} markdown={markdownResults.has(pinned.id)} onLoadMarkdown={() => loadResultMarkdown(pinned.id)} /></section>}
    {onOpenMode ? dock && createPortal(<PaperAssistant key={document.id}
      title={document.title} open={open} mode={type} showTags={!cloud && !hideTagSuggestions}
      prompt={customPrompt} language={targetLanguage} working={busy || task?.status === "running"}
      loading={loading} blocked={inkBlocked || (!settings && !loading ? error || "无法读取智能设置。" : null)}
      onMode={onOpenMode} onPrompt={setCustomPrompt} onLanguage={setTargetLanguage}
      onHistoryOpen={() => {
        const context = contextRef.current;
        void loadResults(1).catch(cause => { if (contextRef.current === context) setError(cause.message); });
      }}
      onGenerate={generate} onCancel={cancel} cancelling={cancelling} generating={sending || task?.status === "running"} history={<>{history}{error && <p role="alert">{error}</p>}</>}>
      {status}{task?.status === "succeeded" && task.result && results.some(item => item.id === task.result?.id) &&
        <section className="ink-latest-answer" aria-label="本次结果"><header><h4>{taskLabel}</h4><IconButton label="收起本次结果" onClick={onClose}><WorkspaceIcon name="close" size={14} /></IconButton></header><DerivedOutput result={task.result} markdown={markdownResults.has(task.result.id)} onLoadMarkdown={() => loadResultMarkdown(task.result!.id)} /></section>}
    </PaperAssistant>, dock) : panel}
  </>;
}
