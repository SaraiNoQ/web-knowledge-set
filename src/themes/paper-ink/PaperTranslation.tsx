import type { ReactNode } from "react";
import { Button, IconButton } from "../../components/ui/Controls";
import { WorkspaceIcon } from "../../components/ui/WorkspaceIcon";

interface Props {
  language: ReactNode;
  automatic: ReactNode;
  quote?: string;
  error: string;
  output: string;
  busy: boolean;
  complete: boolean;
  disabled: boolean;
  onTranslate: () => void;
  onCancel: () => void;
  onCopy: () => void;
  onSave: () => void;
}

function TranslationMark() {
  return <svg className="ink-translation-mark" aria-hidden="true" width="84" height="60" viewBox="0 0 84 60" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 47h76M10 51h24m6 0h15m4 0h12" opacity=".32" strokeDasharray="1 3" />
    <g transform="rotate(-9 30 25)">
      <rect x="12" y="6" width="34" height="37" rx="3" fill="var(--paper-light)" />
      <path d="m20 34 8-20h2l8 20m-15-7h12" strokeWidth="1.7" />
    </g>
    <g transform="rotate(7 54 35)">
      <rect x="37" y="17" width="34" height="37" rx="3" fill="var(--paper)" />
      <path d="m53 25 2 3m-11 2h20m-4 0q-1 11-15 16m3-15q2 10 15 15" strokeWidth="1.7" />
    </g>
  </svg>;
}

export function PaperTranslation(props: Props) {
  const { quote, output, busy, complete, disabled, error } = props;
  return <div className="selection-translation ink-translation">
    <div className="ink-translation-bar">
      <div><WorkspaceIcon name="languages" size={17} />{props.language}</div>
      {props.automatic}
    </div>
    {!quote && !error && <div className="ink-translation-empty">
      <TranslationMark />
      <p>在正文中选取要翻译的文字</p>
    </div>}
    {quote && <blockquote aria-label="待翻译选区">{quote}</blockquote>}
    {output && <pre className="selection-translation-output" aria-label="选区译文" dir="auto">{output}</pre>}
    {error && <p role="alert" className="error-text">{error}</p>}
    {quote && <div className="ink-translation-footer">
      {busy ? <>
        <span role="status">正在翻译…</span>
        <Button density="compact" onClick={props.onCancel}>取消</Button>
      </> : complete ? <>
        <IconButton label="重新翻译" disabled={disabled} onClick={props.onTranslate}><WorkspaceIcon name="rotate" size={16} /></IconButton>
        <IconButton label="复制译文" onClick={props.onCopy}><WorkspaceIcon name="copy" size={16} /></IconButton>
        <Button density="compact" disabled={disabled} onClick={props.onSave} aria-label="保存译文摘录">
          <WorkspaceIcon name="bookmark" size={15} />存为摘录
        </Button>
      </> : <>
        {output && <IconButton label="复制译文" onClick={props.onCopy}><WorkspaceIcon name="copy" size={16} /></IconButton>}
        <Button density="compact" variant="primary" disabled={disabled} onClick={props.onTranslate}>
          {error ? "重新翻译" : "翻译选区"}<WorkspaceIcon name="arrowRight" size={15} />
        </Button>
      </>}
    </div>}
  </div>;
}
