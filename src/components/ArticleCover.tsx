import { memo, useState, type CSSProperties } from "react";
import { isArtSkin, isCoverHex, type HomeCard, type HomeSkin } from "../../shared/home";
import { api } from "../api";
import { CoverArtwork } from "./CoverArtwork";
import { coverHex, foreground } from "./cover-colors";

export const skinLabels: Record<HomeSkin, string> = {
  classic: "经典",
  binding: "线装",
  stripes: "条纹",
  arch: "拱窗",
  mountains: "山岚",
  bloom: "花信",
  tides: "潮汐",
  orbit: "星轨",
  bamboo: "竹影",
  blocks: "拼构",
  vinyl: "黑胶",
  type: "活字",
};

export const ArticleCover = memo(function ArticleCover({ article, preview = false }: { article: HomeCard; preview?: boolean }) {
  const [failedHash, setFailedHash] = useState<string | null>(null);
  const title = article.shortTitle.trim() || article.title;
  const showImage = article.coverHash && article.coverHash !== failedHash;
  const skin = showImage ? undefined : article.skin;
  const art = isArtSkin(skin);
  const custom = isCoverHex(article.color);
  const hex = coverHex(article.color);
  const style =
    !showImage && (custom || art)
      ? ({
          "--cover-paper": hex,
          "--cover-ink": foreground(hex),
        } as CSSProperties)
      : undefined;
  return (
    <span
      data-cover-skin={skin}
      style={style}
      className={`article-cover article-cover--${custom ? "custom" : article.color}${showImage ? " article-cover--image" : art ? " article-cover--art" : ""}`}
    >
      {showImage ? (
        <img
          src={api.homeCoverUrl(article.coverHash!)}
          alt={preview ? `${article.title}的封面预览` : ""}
          loading={preview ? "eager" : "lazy"}
          decoding="async"
          onError={() => setFailedHash(article.coverHash)}
          style={{ objectFit: article.fit }}
        />
      ) : (
        <span className="article-cover-type" aria-hidden={!preview}>
          {art ? (
            <>
              <CoverArtwork skin={skin} title={title} />
              {preview && <span className="sr-only">{title}</span>}
            </>
          ) : (
            <>
              <span className="article-cover-category">{article.folderName || "未分组"}</span>
              <span className={`article-cover-title${title.length > 30 ? " is-long" : ""}`}>{title}</span>
              <span className="article-cover-imprint">织页</span>
            </>
          )}
        </span>
      )}
    </span>
  );
});
