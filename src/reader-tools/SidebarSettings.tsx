import { useState, useSyncExternalStore } from "react";
import { motion } from "motion/react";
import { Button, Checkbox, IconButton } from "../components/ui/Controls";
import { WorkspaceIcon } from "../components/ui/WorkspaceIcon";
import { useInterfaceTheme } from "../themes/registry";
import { readerTools } from "./runtime";
import {
  activeSidebarIds, MAX_SIDEBAR_TABS, moveSidebarTab, normalizeSidebarPreferences, selectedSidebarIds, sidebarLabel,
  sidebarUnavailable, type SidebarId, type SidebarPreferences,
} from "./sidebar-preferences";

const icons = { outline: "list", notes: "quote", links: "link", history: "history", translation: "languages" } as const;

export function SidebarSettings({ value, onChange, cloud }: {
  value: SidebarPreferences; onChange: (value: SidebarPreferences) => boolean; cloud: boolean;
}) {
  const ink = useInterfaceTheme() === "paper-ink";
  const tools = useSyncExternalStore(readerTools.subscribe, readerTools.getSnapshot).tools;
  const hasTranslation = Boolean(tools.translation);
  const selected = selectedSidebarIds(value);
  const active = activeSidebarIds(value, ink, value.recordHistory, hasTranslation);
  const rows = [...active, ...value.order.filter(id => !active.includes(id))];
  const full = selected.length >= MAX_SIDEBAR_TABS;
  const [feedback, setFeedback] = useState({ text: "", kind: "", row: "", revision: 0 });
  const announce = (text: string, kind: string, row = "") =>
    setFeedback(previous => ({ text, kind, row, revision: previous.revision + 1 }));
  const save = (next: SidebarPreferences, message: string, id?: SidebarId) => {
    const saved = onChange(normalizeSidebarPreferences(next));
    announce(saved ? message : "已生效，但未能保存到此设备。", saved ? "success" : "warning", id);
  };
  const toggle = (id: SidebarId) => {
    const label = sidebarLabel(id, ink);
    const enabled = selected.includes(id);
    if (!enabled && full) {
      announce("已选满四项，请先取消一项。", "warning", id);
      return;
    }
    const hidden = enabled ? [...value.hidden, id] : value.hidden.filter(item => item !== id);
    const unavailable = sidebarUnavailable(id, ink, value.recordHistory, hasTranslation);
    save({ ...value, hidden }, enabled ? `已隐藏${label}` : unavailable ? `已选择${label}，${unavailable}` : `已显示${label}`, id);
  };

  return <section className="sidebar-settings" aria-labelledby="sidebar-settings-title">
    <h2 className="reading-settings-title" id="sidebar-settings-title">右侧边栏</h2>
    <div className="sidebar-layout-card" aria-labelledby="sidebar-layout-title">
      <header className="sidebar-layout-heading">
        <h3 id="sidebar-layout-title">显示与排序</h3>
        <span className="sidebar-layout-count" data-full={full} aria-label={`已选择 ${selected.length} 项，最多 ${MAX_SIDEBAR_TABS} 项`}>
          {selected.length}<span aria-hidden="true"> / {MAX_SIDEBAR_TABS}</span>
        </span>
      </header>
      <div className="sidebar-layout-preview">
        <WorkspaceIcon name="panelRight" size={18} />
        <div className="sidebar-preview-tabs" role="list" aria-label="文章侧栏预览">
          {active.length ? active.map(id => <span key={id} role="listitem">{sidebarLabel(id, ink)}</span>)
            : <span className="sidebar-preview-empty" role="listitem">没有可显示的功能</span>}
        </div>
      </div>
      <ol className="sidebar-preference-list" aria-label="显示顺序">
        {rows.map(id => {
          const label = sidebarLabel(id, ink);
          const enabled = selected.includes(id);
          const index = active.indexOf(id);
          const unavailable = sidebarUnavailable(id, ink, value.recordHistory, hasTranslation);
          const move = (direction: -1 | 1) => {
            const next = moveSidebarTab(value, active, id, direction);
            if (next) save(next, `已将${label}移至第 ${index + direction + 1} 位`, id);
          };
          return <motion.li key={id} layout="position" data-selected={enabled} data-current={feedback.row === id}
            transition={{ layout: { duration: .22, ease: [0.2, 0.7, 0.2, 1] } }}>
            <label className="sidebar-choice">
              <WorkspaceIcon name={icons[id]} size={17} />
              <span>{label}{unavailable && <small>{unavailable}</small>}</span>
              <Checkbox className="sidebar-choice-input" aria-label={`显示${label}`} checked={enabled}
                aria-disabled={!enabled && full ? true : undefined} onChange={() => toggle(id)} />
            </label>
            <div className="sidebar-sort-actions">
              {index >= 0 && <>
                <IconButton label={`上移${label}`} aria-disabled={index === 0} onClick={() => move(-1)}>
                  <WorkspaceIcon name="arrowUp" size={16} />
                </IconButton>
                <IconButton label={`下移${label}`} aria-disabled={index === active.length - 1} onClick={() => move(1)}>
                  <span className="sidebar-down-arrow"><WorkspaceIcon name="arrowUp" size={16} /></span>
                </IconButton>
              </>}
            </div>
          </motion.li>;
        })}
      </ol>
      <footer className="sidebar-layout-footer">
        <p className="sidebar-layout-feedback" role="status" data-kind={feedback.kind}>
          <span key={feedback.revision}>
            {feedback.kind === "success" && <WorkspaceIcon name="check" size={15} />}
            {feedback.text || "最多选择四项"}
          </span>
        </p>
        <Button variant="ghost" onClick={() => save({ ...normalizeSidebarPreferences(null), recordHistory: value.recordHistory }, "已恢复默认布局")}>
          <WorkspaceIcon name="rotate" size={15} />恢复默认布局
        </Button>
      </footer>
    </div>
    <label className="sidebar-history-setting">
      <WorkspaceIcon name="history" size={19} />
      <span><strong>记录文章编辑历史</strong>
        <small id="sidebar-history-hint">关闭后不再记录新版本，已保存的版本不会删除。{cloud && "云端每篇最多保留 50 个版本，云备份只含当前版本。"}</small>
      </span>
      <Checkbox className="sidebar-history-switch" aria-label="记录文章编辑历史" aria-describedby="sidebar-history-hint" checked={value.recordHistory}
        onChange={event => save({ ...value, recordHistory: event.target.checked }, event.target.checked ? "已开启历史记录" : "已关闭历史记录")} />
    </label>
  </section>;
}
