import { useMemo, useState, type ReactNode } from "react";
import { swatches } from "../../components/cover-colors";
import { HOME_SKINS, type HomeCard, type HomePresentation } from "../../../shared/home";
import { ArticleCover } from "../../components/ArticleCover";
import { Button, IconButton, Input } from "../../components/ui/Controls";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { WorkspaceIcon } from "../../components/ui/WorkspaceIcon";
import { type Choices, SkinPicker, ColorPicker } from "./CoverPickers";
import { usePickers } from "./cover-preferences";
import { Modal } from "../../components/ui/Modal";
import { landscapeSvg } from "./landscape";

interface PaperCoverProps {
  card: HomeCard;
  busy: boolean;
  upload?: ReactNode;
  uploadError?: ReactNode;
  previous?: () => void;
  next?: () => void;
  onChange: (patch: Partial<HomePresentation>) => void;
}

export function PaperCoverEditor({ card, busy, upload, uploadError, previous, next, onChange }: PaperCoverProps) {
  // A single, quiet backdrop stays in place as the reader flips between covers.
  const landscape = useMemo(() => "data:image/svg+xml," + encodeURIComponent(landscapeSvg(7)), []);
  const { layout, palette } = usePickers();
  const [zoom, setZoom] = useState(false);
  const [trial, setTrial] = useState<Parameters<Choices["preview"]>[0]>();
  const controls: Choices = {
    card,
    disabled: busy,
    preview: setTrial,
    choose: (patch) => {
      setTrial(undefined);
      if (busy || ("skin" in patch ? patch.skin === (card.skin ?? "classic") : patch.color === card.color)) return;
      onChange(patch);
    },
  };
  const skinIndex = HOME_SKINS.indexOf(card.skin ?? "classic");
  const step = (delta: number) => controls.choose({ skin: HOME_SKINS[(skinIndex + delta + HOME_SKINS.length) % HOME_SKINS.length] });
  return (
    <>
      {upload && (
        <header className="ink-cover-tools">
          <h2>
            <WorkspaceIcon name="book" size={17} />
            书封设计
          </h2>
          <div className="home-cover-actions">
            {!card.coverHash && (
              <IconButton
                label="随机搭配"
                disabled={busy}
                onClick={() =>
                  onChange({
                    skin: HOME_SKINS[(skinIndex + 1 + Math.floor(Math.random() * (HOME_SKINS.length - 1))) % HOME_SKINS.length],
                    color: swatches[Math.floor(Math.random() * swatches.length)][0],
                  })
                }
              >
                <WorkspaceIcon name="shuffle" size={16} />
              </IconButton>
            )}
            <span title="静态 PNG、JPEG 或 WebP，最大 10 MiB">{upload}</span>
          </div>
        </header>
      )}
      {uploadError}
      <div className="ink-cover-stage">
        <img className="ink-cover-hills" src={landscape} alt="" draggable={false} />
        <svg className="ink-cover-birds" viewBox="0 0 80 48" aria-hidden="true" fill="currentColor">
          <path d="M8 28q6-1 9 2 4-6 12-6-7 2-12 9-3-4-9-5Zm24-14q5 0 8 2 3-4 8-4-5 2-8 7-3-4-8-5Zm24 10q4 0 6 2 2-3 6-3-4 2-6 5-2-3-6-4Z" />
        </svg>
        <IconButton
          label={upload ? "上一篇文章" : "上一款版式"}
          disabled={(!!upload && !previous) || busy}
          onClick={upload ? previous : () => step(-1)}
        >
          <WorkspaceIcon name="chevron" size={18} />
        </IconButton>
        <div className="home-cover-preview" key={card.documentId} title={card.title}>
          <ArticleCover article={trial && !busy ? { ...card, ...trial } : card} preview />
        </div>
        <IconButton
          label={upload ? "下一篇文章" : "下一款版式"}
          disabled={(!!upload && !next) || busy}
          onClick={upload ? next : () => step(1)}
        >
          <WorkspaceIcon name="chevron" size={18} />
        </IconButton>
        <IconButton label="放大书封" className="ink-expand-book" onClick={() => setZoom(true)}>
          <WorkspaceIcon name="immersive" size={15} />
        </IconButton>
      </div>
      <span className="sr-only" aria-live="polite">
        {card.title}
      </span>
      {card.coverHash ? (
        <>
          <div className="ink-cover-image-title">
            <strong>{card.title}</strong>
            <Button variant="ghost" disabled={busy} onClick={() => onChange({ coverHash: null })}>
              <WorkspaceIcon name="rotate" size={15} />
              使用文字书封
            </Button>
          </div>
          <SegmentedControl
            label="封面图片展示"
            value={card.fit}
            disabled={busy}
            options={[
              { value: "contain", label: "完整显示" },
              { value: "cover", label: "填满裁切" },
            ]}
            onChange={(fit) => {
              if (fit !== card.fit) onChange({ fit });
            }}
          />
        </>
      ) : (
        <>
          <div className="ink-cover-title-field">
            <label htmlFor="ink-cover-title">封面短标题</label>
            <Input
              id="ink-cover-title"
              value={card.shortTitle}
              maxLength={100}
              placeholder={card.title}
              disabled={busy}
              onChange={(event) => onChange({ shortTitle: event.target.value })}
            />
            {card.shortTitle && (
              <IconButton label="恢复文章标题" disabled={busy} onClick={() => onChange({ shortTitle: "" })}>
                <WorkspaceIcon name="rotate" size={15} />
              </IconButton>
            )}
          </div>
          <SkinPicker key={layout} {...controls} layout={layout} />
          <ColorPicker key={palette} {...controls} palette={palette} />
        </>
      )}
      {zoom && (
        <Modal title="书封预览" open onClose={() => setZoom(false)} className="ink-cover-zoom">
          <div className="ink-zoom-book">
            <ArticleCover article={card} preview />
          </div>
        </Modal>
      )}
    </>
  );
}
