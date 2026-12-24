import { useState } from "react";
import type { HomeCard } from "../../../shared/home";
import { Button } from "../../components/ui/Controls";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useToast } from "../../components/ui/Feedback";
import { CoverPlates } from "../../components/CoverArtwork";
import { defaults, layouts, palettes, setPickers, usePickers, type Pickers } from "./cover-preferences";
import { PaperCoverEditor } from "./PaperCoverEditor";

const sample: HomeCard = {
  documentId: "sample",
  title: "山间来信",
  folderName: "阅读与写作",
  folderId: null,
  createdAt: "",
  shortTitle: "",
  skin: "mountains",
  color: "#326862",
  coverHash: null,
  featured: true,
  position: 0,
  fit: "contain",
};

export function PaperCoverSettings() {
  const prefs = usePickers();
  const [card, setCard] = useState(sample);
  const toast = useToast();
  const change = (patch: Partial<Pickers>) => {
    if (!setPickers({ ...prefs, ...patch })) toast.error("已切换书封控件，但无法保存浏览器偏好。");
  };
  return (
    <section className="ink-book-settings" aria-labelledby="ink-book-title">
      <CoverPlates />
      <header>
        <h2 className="reading-settings-title" id="ink-book-title">书封设计</h2>
        <Button
          variant="ghost"
          density="compact"
          onClick={() => {
            change(defaults);
            setCard(sample);
          }}
        >
          恢复默认
        </Button>
      </header>
      <div className="ink-picker-choices">
        <div>
          <span>版式选择器</span>
          <SegmentedControl label="版式选择器" value={prefs.layout} options={layouts} onChange={(layout) => change({ layout })} />
        </div>
        <div>
          <span>配色选择器</span>
          <SegmentedControl label="配色选择器" value={prefs.palette} options={palettes} onChange={(palette) => change({ palette })} />
        </div>
      </div>
      <div className="ink-sample-desk" role="region" aria-label="书封效果预览">
        <PaperCoverEditor card={card} busy={false} onChange={(patch) => setCard((prev) => ({ ...prev, ...patch }))} />
      </div>
    </section>
  );
}
