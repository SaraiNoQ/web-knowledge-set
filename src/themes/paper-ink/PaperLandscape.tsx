import { memo, useMemo } from "react";
import { articlePlate, landscapeSvg } from "./landscape";

export const PaperLandscape = memo(function PaperLandscape({ articleId }: { articleId: string }) {
  const plate = articlePlate(articleId);
  const src = useMemo(() => "data:image/svg+xml," + encodeURIComponent(landscapeSvg(plate)), [plate]);
  return <div className="ink-engraving" data-plate={plate} aria-hidden="true">
    <img src={src} alt="" draggable={false} />
  </div>;
});
