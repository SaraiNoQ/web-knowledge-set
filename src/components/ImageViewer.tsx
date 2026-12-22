import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Modal } from "./ui/Modal";
import { Button, IconButton } from "./ui/Controls";
import { WorkspaceIcon } from "./ui/WorkspaceIcon";

export function CachedImage({ src, alt = "", onError, eager = false }: { src: string; alt?: string; onError: () => void; eager?: boolean }) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);
  return <span className="offline-image">
    <Button type="button" className="image-viewer-trigger" aria-label={`查看图片：${alt || "正文图片"}`} disabled={!loaded} onClick={() => setOpen(true)}>
      <img src={src} alt={alt} loading={eager ? "eager" : "lazy"} onLoad={() => setLoaded(true)} onError={onError} />
    </Button>
    {open && <ImageViewer src={src} alt={alt} onClose={() => setOpen(false)} />}
  </span>;
}

function ImageViewer({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const imageRef = useRef<HTMLImageElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ x: number; y: number; originX: number; originY: number } | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [flipX, setFlipX] = useState(1);
  const [flipY, setFlipY] = useState(1);
  const [dragging, setDragging] = useState(false);
  const [exported, setExported] = useState(false);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState(false);
  const rotated = rotation % 180 !== 0;
  const fit = size.width && viewport.width ? Math.min(1, (viewport.width - 32) / (rotated ? size.height : size.width), (viewport.height - 32) / (rotated ? size.width : size.height)) : 1;
  const scale = Math.max(.01, fit) * zoom;
  const maxZoom = Math.max(8, 1 / Math.max(.01, fit));
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const observer = new ResizeObserver(([entry]) => setViewport({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const wheel = (event: WheelEvent) => { event.preventDefault(); setZoom((value) => Math.max(.25, Math.min(maxZoom, value * (event.deltaY < 0 ? 1.15 : 1 / 1.15)))); };
    stage.addEventListener("wheel", wheel, { passive: false });
    return () => stage.removeEventListener("wheel", wheel);
  }, [maxZoom]);
  const reset = () => {
    setZoom(1); setRotation(0); setFlipX(1); setFlipY(1); setPan({ x: 0, y: 0 });
    setError(""); setExported(false);
  };
  const changeZoom = (value: number) => setZoom(Math.max(.25, Math.min(maxZoom, value)));
  const exportImage = async () => {
    const image = imageRef.current;
    if (!image?.naturalWidth || exporting) return;
    setError(""); setExported(false); setExporting(true);
    try {
      // ponytail: cap canvas memory at 32 megapixels; use tiled export if larger images need editing.
      if (size.width * size.height > 32_000_000 || Math.max(size.width, size.height) > 16384) throw new Error("图片过大，暂不支持导出编辑副本。仍可查看原图。");
      const canvas = document.createElement("canvas");
      canvas.width = rotated ? size.height : size.width;
      canvas.height = rotated ? size.width : size.height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("浏览器无法创建图片，请重试。");
      context.translate(canvas.width / 2, canvas.height / 2);
      context.rotate(rotation * Math.PI / 180);
      context.scale(flipX, flipY);
      context.drawImage(image, -size.width / 2, -size.height / 2);
      const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((result) => result ? resolve(result) : reject(new Error("图片导出失败，请重试。")), "image/png"));
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url; anchor.download = "zhiye-image-edited.png";
      anchor.click();
      setExported(true);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "图片导出失败，请重试。"); }
    finally { setExporting(false); }
  };
  return createPortal(<Modal open panel={false} className={`image-viewer${src.startsWith("data:image/svg+xml,") ? " image-viewer--diagram" : ""}`} title="查看图片" onClose={onClose}>
    <header className="image-viewer-header">
      <strong className="image-viewer-title" title={alt || "正文图片"}>{alt || "正文图片"}</strong>
      <div className="image-viewer-toolbar" role="group" aria-label="图片工具">
        <div className="image-viewer-controls">
          <IconButton label="缩小" disabled={zoom <= .25} onClick={() => changeZoom(zoom / 1.25)}><WorkspaceIcon name="zoomOut" size={18} /></IconButton>
          <output aria-label="图片缩放比例">{Math.round(scale * 100)}%</output>
          <IconButton label="放大" disabled={zoom >= maxZoom} onClick={() => changeZoom(zoom * 1.25)}><WorkspaceIcon name="zoomIn" size={18} /></IconButton>
        </div>
        <div className="image-viewer-controls">
          <Button variant="ghost" aria-pressed={zoom === 1 && !pan.x && !pan.y} onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }); }}>适应窗口</Button>
          <Button variant="ghost" onClick={() => { setZoom(1 / Math.max(.01, fit)); setPan({ x: 0, y: 0 }); }}>原始大小</Button>
        </div>
        <div className="image-viewer-controls">
          <IconButton label="向右旋转" onClick={() => { setRotation((rotation + 90) % 360); setPan({ x: 0, y: 0 }); }}><WorkspaceIcon name="rotate" size={18} /></IconButton>
          <IconButton label="左右翻转" aria-pressed={flipX === -1} onClick={() => setFlipX(-flipX)}><WorkspaceIcon name="flipHorizontal" size={18} /></IconButton>
          <IconButton label="上下翻转" aria-pressed={flipY === -1} onClick={() => setFlipY(-flipY)}><WorkspaceIcon name="flipVertical" size={18} /></IconButton>
          <Button variant="ghost" onClick={reset}>恢复原样</Button>
        </div>
        <Button className="image-viewer-save" disabled={!size.width || exporting} onClick={() => void exportImage()}>
          {exported && <WorkspaceIcon name="check" size={16} />}{exporting ? "正在导出…" : exported ? "再次另存" : "另存图片"}
        </Button>
      </div>
      <IconButton className="image-viewer-close" label="关闭查看图片" onClick={onClose}><WorkspaceIcon name="close" size={20} /></IconButton>
    </header>
    <span className="sr-only" role="status">{exported ? "已导出 PNG 副本" : ""}</span>
    <div ref={stageRef} className="image-viewer-stage" data-dragging={dragging} role="region" aria-label="图片画布" tabIndex={0}
      onKeyDown={(event) => {
        if (["+", "=", "-", "0", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) event.preventDefault();
        if (event.key === "+" || event.key === "=") changeZoom(zoom * 1.25);
        if (event.key === "-") changeZoom(zoom / 1.25);
        if (event.key === "0") { setZoom(1); setPan({ x: 0, y: 0 }); }
        if (event.key.startsWith("Arrow")) setPan({ x: pan.x + (event.key === "ArrowLeft" ? -40 : event.key === "ArrowRight" ? 40 : 0), y: pan.y + (event.key === "ArrowUp" ? -40 : event.key === "ArrowDown" ? 40 : 0) });
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.focus(); event.currentTarget.setPointerCapture(event.pointerId);
        setDragging(true);
        dragRef.current = { x: event.clientX, y: event.clientY, originX: pan.x, originY: pan.y };
      }}
      onPointerMove={(event) => { const drag = dragRef.current; if (drag) setPan({ x: drag.originX + event.clientX - drag.x, y: drag.originY + event.clientY - drag.y }); }}
      onPointerUp={() => { dragRef.current = null; setDragging(false); }} onPointerCancel={() => { dragRef.current = null; setDragging(false); }} onLostPointerCapture={() => { dragRef.current = null; setDragging(false); }}>
      <img ref={imageRef} src={src} alt={alt || "正文图片"} draggable={false} onLoad={(event) => setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })} onError={() => setError("图片无法读取，请关闭后重试。")} style={{ width: size.width || undefined, height: size.height || undefined, transform: `translate(${pan.x}px, ${pan.y}px) rotate(${rotation}deg) scale(${scale * flipX}, ${scale * flipY})` }} />
      {error && <p className="image-viewer-error" role="alert">{error}</p>}
    </div>
  </Modal>, document.body);
}
