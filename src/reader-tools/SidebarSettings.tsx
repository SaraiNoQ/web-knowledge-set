import { useState } from "react";
import { Button, Checkbox, IconButton } from "../components/ui/Controls";
import { useInterfaceTheme } from "../themes/registry";
import { normalizeSidebarPreferences, sidebarLabel, type SidebarPreferences } from "./sidebar-preferences";

export function SidebarSettings({ value, onChange, cloud }: {
  value: SidebarPreferences; onChange: (value: SidebarPreferences) => boolean; cloud: boolean;
}) {
  const ink = useInterfaceTheme() === "paper-ink";
  const [failed, setFailed] = useState(false);
  const save = (next: SidebarPreferences) => setFailed(!onChange(next));
  const available = value.order.filter(id => ink || id !== "links");
  return <section aria-labelledby="sidebar-settings-title">
    <h2 id="sidebar-settings-title">右侧边栏</h2>
    <Checkbox label="记录文章编辑历史" checked={value.recordHistory}
      onChange={event => save({ ...value, recordHistory: event.target.checked })}
      description={cloud ? "保存时记录版本，云端每篇保留最近 50 个版本，云备份仅保留当前文章。关闭后不再记录此设备上的文章保存操作，不删除已有历史。" : "保存时记录版本。关闭后不再记录此设备上的文章保存操作，不删除已有历史。"} />
    <ol className="sidebar-preference-list" aria-label="显示与排序">
      {available.map((id, index) => {
        const label = sidebarLabel(id, ink);
        const move = (direction: -1 | 1) => {
          const target = available[index + direction];
          if (!target) return;
          save({ ...value, order: value.order.map(item => item === id ? target : item === target ? id : item) });
        };
        return <li key={id}><Checkbox label={label} aria-label={`显示${label}`} checked={!value.hidden.includes(id)}
          onChange={event => save({ ...value, hidden: event.target.checked ? value.hidden.filter(item => item !== id) : [...value.hidden, id] })} />
          <div>
            <IconButton label={`上移${label}`} disabled={index === 0} onClick={() => move(-1)}>↑</IconButton>
            <IconButton label={`下移${label}`} disabled={index === available.length - 1} onClick={() => move(1)}>↓</IconButton>
          </div>
        </li>;
      })}
    </ol>
    <p>历史与翻译页签还需开启对应功能。</p>
    <Button onClick={() => save({ ...normalizeSidebarPreferences(null), recordHistory: value.recordHistory })}>恢复侧栏默认布局</Button>
    {failed && <p role="status">设置已生效，但未能保存到此设备。</p>}
  </section>;
}
