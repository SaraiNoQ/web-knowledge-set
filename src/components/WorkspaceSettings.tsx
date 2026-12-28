import { DOCUMENT_SESSION_LIMITS } from "../document-sessions";
import { CollaborationSettings } from "../collaboration/CollaborationSettings";
import { SidebarSettings } from "../reader-tools/SidebarSettings";
import type { SidebarPreferences } from "../reader-tools/sidebar-preferences";
import { useEffect, useRef, useState } from "react";
import type { ImageCompressionMode } from "../../shared/editor-image";
import { DEFAULT_LATEX_PREFERENCE, type LatexPreference } from "../math-preference";
import { loadImageCompression, saveImageCompression } from "../image-compression-preferences";
import { useInterfaceTheme } from "../themes/registry";
import { PaperCoverSettings } from "../themes/paper-ink/PaperCoverSettings";
import { InterfaceThemeSelect } from "./ThemeToggle";
import { MarkdownStyleSelect } from "./MarkdownStyleSelect";
import { AiSettings } from "./AiSettings";
import { TweetVideoSettings } from "./TweetVideoSettings";
import { Button, Checkbox, Select, Input, Range, IconButton } from "./ui/Controls";
import { WorkspaceIcon } from "./ui/WorkspaceIcon";
import { ReaderToolSettings } from "../reader-tools/ReaderSidebar";
import { DEFAULT_READING_MARGIN, normalizeReadingMargin, saveReadingMargin, DEFAULT_READING_TEXT, READING_FONTS, READING_STYLES, normalizeReadingText, saveReadingText, saveRestoreReadingPosition, type ReadingTextSettings } from "../reading-preferences";

const IMAGE_COMPRESSION_OPTIONS = [
  { value: "quality", label: "质量", description: "优先保留清晰度，适合截图、图表和文字较多的图片。" },
  { value: "performance", label: "性能", description: "优先减小文件，适合批量插图或网络较慢时使用。" },
  { value: "auto", label: "自动", description: "小于 512 KB 不额外压缩；512 KB 至 2 MB（含）使用质量模式；大于 2 MB 使用性能模式。" },
] as const satisfies ReadonlyArray<{ value: ImageCompressionMode; label: string; description: string }>;

function EditorUploadSettings({ sessionLimit, onSessionLimitChange }: { sessionLimit?: number; onSessionLimitChange?: (value: number) => boolean }) {
  const [mode, setMode] = useState(loadImageCompression);
  const [storageFailed, setStorageFailed] = useState(false);
  const [sessionStorageFailed, setSessionStorageFailed] = useState(false);
  return <section aria-labelledby="editor-upload-settings-title">
    <h2 className="reading-settings-title" id="editor-upload-settings-title">编辑与上传</h2>
    <div className="reading-setting">
      <div className="reading-control">
        <span id="image-compression-label">图片压缩</span>
        <Select aria-labelledby="image-compression-label" aria-describedby="image-compression-description" value={mode}
          onChange={(event) => {
            const next = IMAGE_COMPRESSION_OPTIONS.find(option => option.value === event.target.value)?.value;
            if (!next) return;
            const saved = saveImageCompression(next);
            if (saved) setMode(next);
            setStorageFailed(!saved);
          }}>
          {IMAGE_COMPRESSION_OPTIONS.map(option => <option value={option.value} key={option.value}>{option.label}</option>)}
        </Select>
        <p id="image-compression-description">{IMAGE_COMPRESSION_OPTIONS.find(option => option.value === mode)?.description}<br />仅影响在此设备上新插入的文章图片和新上传的封面，不改变已有图片。</p>
      </div>
      {storageFailed && <p role="status">未能保存图片压缩设置，仍使用上一次的选项。</p>}
    </div>
    {sessionLimit !== undefined && onSessionLimitChange && <div className="reading-setting">
      <div className="reading-control">
        <label id="document-session-limit-label" htmlFor="document-session-limit">保留文章会话数</label>
        <Select id="document-session-limit" aria-labelledby="document-session-limit-label" value={sessionLimit} onChange={event => setSessionStorageFailed(!onSessionLimitChange(Number(event.target.value)))}>
          {[...new Set([...DOCUMENT_SESSION_LIMITS, sessionLimit])].sort((a, b) => a - b).map(value => <option key={value} value={value}>{value} 篇</option>)}
        </Select>
        <p>包含当前文章。超出数量时，清除最久未访问的已保存会话状态，不关闭标签页。</p>
        {sessionStorageFailed && <p role="status">设置已生效，但未能记住本次选择。</p>}
      </div>
    </div>}
  </section>;
}

export function WorkspaceSettings({ documentSessionLimit, onDocumentSessionLimitChange, cloud, semanticRefresh, onClose, readingMargin, onReadingMarginChange, readingText, onReadingTextChange, renderMermaid, onRenderMermaidChange, latex, onLatexChange, restoreReadingPosition, onRestoreReadingPositionChange, sidebar, onSidebarChange }: {
  documentSessionLimit?: number; onDocumentSessionLimitChange?: (value: number) => boolean;
  sidebar: SidebarPreferences; onSidebarChange: (value: SidebarPreferences) => boolean;
  cloud: boolean; semanticRefresh: number; onClose: () => void;
  readingMargin: number; onReadingMarginChange: (value: number) => void;
  readingText: ReadingTextSettings; onReadingTextChange: (value: ReadingTextSettings) => void;
  latex: LatexPreference; onLatexChange: (value: LatexPreference) => boolean;
  renderMermaid: boolean; onRenderMermaidChange: (value: boolean) => boolean;
  restoreReadingPosition: boolean; onRestoreReadingPositionChange: (value: boolean) => void;
}) {
  const paperInk = useInterfaceTheme() === "paper-ink";
  const [section, setSection] = useState("reading");
  const readingSettingsRef = useRef<HTMLDivElement>(null);
  const [numberDraft, setNumberDraft] = useState({ fontSize: String(readingText.fontSize), lineHeight: String(readingText.lineHeight), letterSpacing: String(readingText.letterSpacing) });
  useEffect(() => setNumberDraft({ fontSize: String(readingText.fontSize), lineHeight: String(readingText.lineHeight), letterSpacing: String(readingText.letterSpacing) }), [readingText]);
  useEffect(() => {
    const root = readingSettingsRef.current;
    if (!root) return;
    const stepFocusedNumber = (event: WheelEvent) => {
      const input = event.target instanceof HTMLInputElement && event.target.type === "number" ? event.target : null;
      if (!input || !input.closest(".reading-number") || document.activeElement !== input || event.deltaY === 0 || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      const previous = input.value;
      try { event.deltaY < 0 ? input.stepUp() : input.stepDown(); } catch { return; }
      if (input.value !== previous) input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    root.addEventListener("wheel", stepFocusedNumber, { passive: false });
    return () => root.removeEventListener("wheel", stepFocusedNumber);
  }, []);
  const [storageFailed, setStorageFailed] = useState(false);
  const changeMargin = (value: number) => {
    const normalized = normalizeReadingMargin(value);
    onReadingMarginChange(normalized); setStorageFailed(!saveReadingMargin(normalized));
  };
  const changeText = (value: Partial<ReadingTextSettings>) => {
    const normalized = normalizeReadingText({ ...readingText, ...value });
    onReadingTextChange(normalized); setStorageFailed(!saveReadingText(normalized));
  };
  const changeRestorePosition = (value: boolean) => {
    onRestoreReadingPositionChange(value); setStorageFailed(!saveRestoreReadingPosition(value));
  };
  return <main className="workspace-settings" aria-labelledby="workspace-settings-title">
    <header className="workspace-settings-heading"><IconButton label="返回列表" className="settings-back" onClick={onClose}><span className="settings-back-arrow"><WorkspaceIcon name="chevron" size={20} /></span></IconButton><h1 id="workspace-settings-title">设置</h1></header>
    <div className="settings-layout">
      <nav className="settings-navigation" aria-label="设置分类">
        <Button type="button" aria-current={section === "reading" ? "page" : undefined} onClick={() => setSection("reading")}>阅读外观</Button>
        {paperInk && <Button type="button" aria-current={section === "covers" ? "page" : undefined} onClick={() => setSection("covers")}>书封设计</Button>}
        <Button type="button" aria-current={section === "ai" ? "page" : undefined} onClick={() => setSection("ai")}>智能设置</Button>
        <Button type="button" aria-current={section === "tools" ? "page" : undefined} onClick={() => setSection("tools")}>阅读工具</Button>
        <Button type="button" aria-current={section === "sidebar" ? "page" : undefined} onClick={() => setSection("sidebar")}>右侧边栏</Button>
        <Button type="button" aria-current={section === "editor-upload" ? "page" : undefined} onClick={() => setSection("editor-upload")}>编辑与上传</Button>
      </nav>
      <div className="settings-content">
        <section hidden={section !== "reading"} aria-labelledby="reading-settings-title">
          <h2 className="reading-settings-title" id="reading-settings-title">阅读外观</h2>
          <div ref={readingSettingsRef} className="reading-setting">
            <InterfaceThemeSelect />
            <Checkbox label="渲染 Mermaid 图表" checked={renderMermaid} onChange={(event) => setStorageFailed(!onRenderMermaidChange(event.target.checked))} />
            <Checkbox label="渲染 LaTeX 公式" checked={latex.enabled} onChange={(event) => setStorageFailed(!onLatexChange({ ...latex, enabled: event.target.checked }))} />
            <div className="reading-control">
              <label htmlFor="latex-engine">LaTeX 渲染引擎</label>
              <Select id="latex-engine" aria-label="LaTeX 渲染引擎" disabled={!latex.enabled} value={latex.engine} onChange={(event) => setStorageFailed(!onLatexChange({ ...latex, engine: event.target.value === "mathjax" ? "mathjax" : "katex" }))}>
                <option value="katex">KaTeX</option>
                <option value="mathjax">MathJax</option>
              </Select>
            </div>
            <Checkbox label="打开资料时恢复阅读位置" checked={restoreReadingPosition} onChange={(event) => changeRestorePosition(event.target.checked)} />
            <div className="reading-control"><span>页面风格</span><MarkdownStyleSelect density="regular" value={readingText} onChange={changeText} /><p className="reading-style-description">{READING_STYLES[readingText.style].description}。<br />切换会调整字体和行距，其他设置保留。</p></div>
            <div className="reading-control"><label htmlFor="reading-margin">两侧留白</label><div className="reading-number"><Input type="number" aria-label="两侧留白百分比" min={0} max={50} step={1} value={readingMargin} onChange={(event) => changeMargin(event.currentTarget.valueAsNumber)} /><span>%</span></div><Range id="reading-margin"  min={0} max={50} step={1} value={readingMargin} onChange={(event) => changeMargin(event.currentTarget.valueAsNumber)} /></div>
            <div className="reading-control"><label htmlFor="reading-font">字体</label><Select aria-label="字体" id="reading-font" value={readingText.font} onChange={(event) => changeText({ font: event.target.value as ReadingTextSettings["font"] })}>{Object.entries(READING_FONTS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</Select></div>
            {([{ key: "fontSize", label: "字号", unit: "px", min: 12, max: 28, step: 1 }, { key: "lineHeight", label: "行距", unit: "倍", min: 1.2, max: 2.8, step: .05 }, { key: "letterSpacing", label: "字距", unit: "em", min: 0, max: .15, step: .01 }] as const).map((field) => <div className="reading-control" key={field.key}><label htmlFor={`reading-${field.key}`}>{field.label}</label><div className="reading-number"><Input id={`reading-${field.key}`} aria-label={field.label} type="number" min={field.min} max={field.max} step={field.step} value={numberDraft[field.key]} onChange={(event) => { const value = event.currentTarget.value; const number = event.currentTarget.valueAsNumber; setNumberDraft((current) => ({ ...current, [field.key]: value })); if (value && number >= field.min && number <= field.max) changeText({ [field.key]: number }); }} onBlur={(event) => changeText({ [field.key]: event.currentTarget.valueAsNumber })} /><span>{field.unit}</span></div></div>)}
            <div className="reading-style-sample" data-reading-style={readingText.style} style={{ "--reading-font": `var(--font-${readingText.font})`, "--reading-font-size": `${readingText.fontSize}px`, "--reading-line-height": readingText.lineHeight, "--reading-letter-spacing": `${readingText.letterSpacing}em` } as import("react").CSSProperties}>
              <article className="reading-text-preview markdown-preview" style={{ paddingInline: `${readingMargin / 2}%` }} aria-label="效果预览"><h2>留一段安静的阅读时间</h2><p>文字的大小、间距与宽度，共同决定阅读的节奏。调整到舒适的状态，让每一行内容都有呼吸的空间。</p><blockquote><p>把值得留下的想法，写成自己的知识。</p></blockquote><p>支持 <strong>重点</strong>、列表、表格与 <code>Markdown</code>。</p></article>
            </div>
            {storageFailed && <p role="status">设置已生效，但未保存。刷新后会恢复默认值。</p>}
            <div><Button onClick={() => { changeMargin(DEFAULT_READING_MARGIN); changeText(DEFAULT_READING_TEXT); changeRestorePosition(true); const mermaidSaved = onRenderMermaidChange(false); const latexSaved = onLatexChange(DEFAULT_LATEX_PREFERENCE); setStorageFailed(!mermaidSaved || !latexSaved); }}>恢复默认</Button></div>
          </div>
        </section>
        {paperInk && section === "covers" && <PaperCoverSettings />}
        {section === "editor-upload" && <><EditorUploadSettings sessionLimit={cloud ? documentSessionLimit : undefined} onSessionLimitChange={onDocumentSessionLimitChange} />{cloud && <CollaborationSettings />}</>}
        {section === "sidebar" && <SidebarSettings value={sidebar} onChange={onSidebarChange} cloud={cloud} />}
        <div hidden={section !== "ai"}><AiSettings embedded cloud={cloud} semanticRefresh={semanticRefresh} onClose={onClose} /></div>
        <div hidden={section !== "tools"}><ReaderToolSettings />{cloud && <TweetVideoSettings />}</div>
      </div>
    </div>
  </main>;
}
