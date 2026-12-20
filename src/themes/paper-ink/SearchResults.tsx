import type { DocumentSort } from "../../../shared/types";
import { IconButton } from "../../components/ui/Controls";
import { Tooltip } from "../../components/ui/Tooltip";
import { WorkspaceIcon } from "../../components/ui/WorkspaceIcon";

const sorts = {
  updated: { label: "最近修改", icon: "sortUpdated", next: "created" },
  created: { label: "最近添加", icon: "sortCreated", next: "title" },
  title: { label: "标题排序", icon: "sortTitle", next: "updated" },
} as const;

export function PaperSearchSort({ value, onChange }: { value: DocumentSort; onChange: (sort: DocumentSort) => void }) {
  const { label, next, icon } = sorts[value];
  return <Tooltip content={`${label} · 点击切换为${sorts[next].label}`} delay={250}>
    <IconButton label={`搜索结果排序：${label}`} title="" className="library-search-icon" onClick={() => onChange(next)}>
      <WorkspaceIcon name={icon} size={17} />
    </IconButton>
  </Tooltip>;
}
