import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { HOME_SKINS, type CoverHex, type HomeCard, type HomeSkin } from "../../../shared/home";
import { ArticleCover, skinLabels } from "../../components/ArticleCover";
import { colorName, coverHex, foreground, swatches, toHex, toHsl, type CoverColor, type Hsl } from "../../components/cover-colors";
import { Button, IconButton, Range } from "../../components/ui/Controls";
import { WorkspaceIcon } from "../../components/ui/WorkspaceIcon";
import type { Pickers } from "./cover-preferences";

type Draft = { skin: HomeSkin } | { color: CoverColor };
export interface Choices {
  card: HomeCard;
  disabled: boolean;
  preview: (change?: Draft) => void;
  choose: (change: Draft) => void;
}
const wrap = (n: number, size: number) => ((n % size) + size) % size;
const bounded = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));
const number = (n: number) => String(n + 1).padStart(2, "0");

function navigate(e: KeyboardEvent<HTMLElement>, index: number, total: number, columns: number, select: (i: number) => void) {
  if (e.altKey || e.metaKey || e.ctrlKey) return;
  const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[e.key];
  const next = e.key === "Home" ? 0 : e.key === "End" ? total - 1 : delta != null ? wrap(index + delta, total) : null;
  if (next === null) return;
  e.preventDefault();
  const button = e.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-option]")[next];
  select(next);
  // A distant gallery item becomes visible after the new selection commits.
  requestAnimationFrame(() => button?.focus({ preventScroll: true }));
}

// Commit a drag on release. Touch scrolling and pointer cancellation discard
// the temporary preview and never create an unsaved change.
function useScrub(
  enabled: boolean,
  at: (event: PointerEvent<HTMLElement>, dx: number) => number,
  preview: (index?: number) => void,
  commit: (index: number) => void,
) {
  const pointer = useRef<{ id: number; x: number; last?: number } | null>(null);
  const suppressClick = useRef(false);
  const reset = () => {
    pointer.current = null;
    preview();
  };
  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      suppressClick.current = false;
      if (enabled && event.isPrimary && event.button === 0) pointer.current = { id: event.pointerId, x: event.clientX };
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const gesture = pointer.current;
      if (!gesture || gesture.id !== event.pointerId) return;
      const dx = event.clientX - gesture.x;
      if (gesture.last === undefined && Math.abs(dx) < 5) return;
      if (gesture.last === undefined) event.currentTarget.setPointerCapture(event.pointerId);
      const next = at(event, dx);
      if (next !== gesture.last) {
        gesture.last = next;
        preview(next);
      }
    },
    onPointerUp(event: PointerEvent<HTMLElement>) {
      const gesture = pointer.current;
      if (!gesture || gesture.id !== event.pointerId) return;
      pointer.current = null;
      if (gesture.last !== undefined) {
        suppressClick.current = true;
        if (enabled) commit(gesture.last);
        preview();
      }
    },
    onClickCapture(event: React.MouseEvent<HTMLElement>) {
      if (suppressClick.current && event.detail) {
        event.stopPropagation();
        suppressClick.current = false;
      }
    },
    onPointerCancel: reset,
    onLostPointerCapture() {
      if (pointer.current?.last !== undefined) reset();
    },
    onPointerLeave() {
      if (pointer.current?.last === undefined) reset();
    },
  };
}

const spines = [2, 3, 5, 6, 9, 7, 4, 10, 0, 1, 11, 8];
const heights = [6, 17, 8, 3, 14, 12, 4, 16, 7, 14, 2, 8];

export function SkinPicker({ card, layout, disabled, choose, preview }: Choices & { layout: Pickers["layout"] }) {
  const group = useRef<HTMLDivElement>(null);
  const [trial, setTrial] = useState<number>();
  const selected = HOME_SKINS.indexOf(card.skin ?? "classic"),
    total = HOME_SKINS.length;
  const flow = layout === "flow",
    shelf = layout === "shelf";
  const center = flow ? (trial ?? selected) : selected;
  const show = (i?: number) => {
    setTrial(i);
    preview(i === undefined ? undefined : { skin: HOME_SKINS[i] });
  };
  const select = (i: number) => {
    if (!disabled) {
      setTrial(undefined);
      choose({ skin: HOME_SKINS[i] });
    }
  };
  const drag = useScrub(
    flow && !disabled,
    (e, dx) => wrap(selected - Math.round(dx / Math.max(32, e.currentTarget.clientWidth / 9)), total),
    show,
    select,
  );
  const lastScroll = useRef(-Infinity);
  useEffect(() => {
    const el = group.current;
    if (!el || disabled || layout === "grid") return;
    const wheel = (e: WheelEvent) => {
      const dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.shiftKey ? e.deltaY : 0;
      if (e.ctrlKey || Math.abs(dx) < 4) return;
      e.preventDefault();
      if (performance.now() - lastScroll.current < 165) return;
      lastScroll.current = performance.now();
      select(wrap(selected + Math.sign(dx), total));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [layout, selected, disabled, choose]);
  return (
    <div className="ink-cover-field">
      <div className="ink-picker-heading">
        <span>书封版式</span>
        <span>
          {skinLabels[HOME_SKINS[trial ?? selected]]}
          <small>
            {number(trial ?? selected)} / {total}
          </small>
        </span>
      </div>
      <div
        ref={group}
        className={`ink-skins ink-skins--${layout}`}
        role="group"
        aria-label="书封版式"
        {...drag}
        onKeyDown={(e) => navigate(e, selected, total, layout === "grid" ? 6 : 1, select)}
      >
        {HOME_SKINS.map((skin, i) => {
          const offset = wrap(i - center + total / 2, total) - total / 2;
          const ink = coverHex(swatches[spines[i]][0]);
          const style = flow
            ? {
                "--offset": offset,
                "--distance": Math.abs(offset),
                "--side": Math.sign(offset),
                zIndex: total - Math.abs(offset),
                visibility: Math.abs(offset) > 3 ? "hidden" : "visible",
              }
            : shelf
              ? { "--rise": heights[i] + "px", "--cloth": ink, "--letters": foreground(ink) }
              : {};
          return (
            <Button
              key={skin}
              data-option=""
              style={style as CSSProperties}
              aria-pressed={selected === i}
              aria-label={skinLabels[skin]}
              tabIndex={i === selected ? 0 : -1}
              disabled={disabled}
              variant="ghost"
              onPointerEnter={(e) => {
                if (!disabled && !flow && e.pointerType === "mouse" && !e.buttons) show(i);
              }}
              onPointerLeave={() => {
                if (!flow) show();
              }}
              onClick={() => select(i)}
            >
              {shelf && (
                <span className="ink-spine" aria-hidden="true">
                  <i />
                  <em>{skinLabels[skin]}</em>
                  <small>{number(i)}</small>
                </span>
              )}
              <span className="ink-skin-sample" aria-hidden="true">
                <ArticleCover article={{ ...card, skin }} />
              </span>
              {layout === "grid" && <span>{skinLabels[skin]}</span>}
            </Button>
          );
        })}
      </div>
    </div>
  );
}

function InkMixer({
  color,
  disabled,
  choose,
  preview,
  children,
}: Pick<Choices, "choose" | "preview" | "disabled"> & { color: CoverHex; children: React.ReactNode }) {
  // Remember hue at zero saturation (and saturation at black/white). RGB alone
  // cannot represent these values when the user moves back off a gray endpoint.
  const [manual, setManual] = useState<{ hex: CoverHex; value: Hsl }>();
  const [turn, setTurn] = useState<number>();
  const [hue, s, l] = manual?.hex === color ? manual.value : toHsl(color);
  const h = turn ?? hue;
  const current = turn === undefined ? color : toHex([h, s, l]);
  function adjust(value: Hsl) {
    const hex = toHex(value);
    setManual({ hex, value });
    choose({ color: hex });
  }
  const rotate = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const dx = e.clientX - r.left - r.width / 2,
      dy = e.clientY - r.top - r.height / 2;
    if (Math.hypot(dx, dy) < r.width * 0.1) return;
    const angle = wrap(Math.round((Math.atan2(dy, dx) * 180) / Math.PI) + 90, 360);
    setTurn(angle);
    preview({ color: toHex([angle, s, l]) });
  };
  const cancel = () => {
    setTurn(undefined);
    preview();
  };
  return (
    <div className="ink-mixer">
      <div className="ink-color-wheel">
        {children}
        <div
          className="ink-hue-ring"
          style={{ "--hue": h + "deg", "--current": current } as CSSProperties}
          onPointerDown={(e) => {
            if (disabled || e.button !== 0 || !e.isPrimary) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            rotate(e);
          }}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId) && !disabled) rotate(e);
          }}
          onPointerUp={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId) && !disabled && turn !== undefined) adjust([turn, s, l]);
            cancel();
          }}
          onPointerCancel={cancel}
          onLostPointerCapture={cancel}
        >
          <Range aria-label="色相" value={h} disabled={disabled} max={359} onChange={(e) => adjust([e.currentTarget.valueAsNumber, s, l])} />
          <i />
          <b />
        </div>
      </div>
      <div className="ink-mixer-fields">
        <label>
          浓淡
          <Range
            aria-label="浓淡"
            value={s}
            disabled={disabled}
            style={{ backgroundImage: `linear-gradient(90deg,${toHex([h, 0, l])},${toHex([h, 100, l])})` }}
            onChange={(e) => adjust([h, e.currentTarget.valueAsNumber, l])}
          />
        </label>
        <label>
          明暗
          <Range
            aria-label="明暗"
            value={l}
            disabled={disabled}
            style={{ backgroundImage: `linear-gradient(90deg,#101917,${toHex([h, s, 50])},#fff)` }}
            onChange={(e) => adjust([h, s, e.currentTarget.valueAsNumber])}
          />
        </label>
        <div className="ink-hex">
          <label style={{ "--current": current } as CSSProperties}>
            <input
              type="color"
              value={current}
              disabled={disabled}
              aria-label="自定义书封颜色"
              onChange={(e) => choose({ color: e.currentTarget.value as CoverHex })}
            />
            {current.toUpperCase()}
          </label>
          <IconButton
            label="随机配色"
            disabled={disabled}
            onClick={() =>
              adjust([Math.floor(Math.random() * 360), 35 + Math.floor(Math.random() * 40), 30 + Math.floor(Math.random() * 40)])
            }
          >
            <WorkspaceIcon name="shuffle" size={15} />
          </IconButton>
        </div>
      </div>
    </div>
  );
}

export function ColorPicker({ card, palette, disabled, choose, preview }: Choices & { palette: Pickers["palette"] }) {
  const [trial, setTrial] = useState<CoverColor>();
  const hex = coverHex(card.color);
  const selected = swatches.findIndex(([color]) => coverHex(color) === hex);
  const show = (color?: CoverColor) => {
    setTrial(color);
    preview(color ? { color } : undefined);
  };
  const select = (i: number) => {
    if (!disabled) {
      setTrial(undefined);
      choose({ color: swatches[i][0] });
    }
  };
  const fan = palette === "fan";
  const drag = useScrub(
    fan && !disabled,
    (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      const angle = (Math.atan2(e.clientX - r.left - r.width / 2, r.bottom - 14 - e.clientY) * 180) / Math.PI;
      return bounded(Math.round(angle / 13 + 5.5), 0, swatches.length - 1);
    },
    (i) => show(i === undefined ? undefined : swatches[i][0]),
    select,
  );
  const buttons = swatches.map(([color, label], i) => {
    const tone = coverHex(color);
    return (
      <Button
        key={color}
        variant="ghost"
        data-option=""
        data-trial={trial === color || undefined}
        aria-label={label}
        aria-pressed={i === selected}
        disabled={disabled}
        tabIndex={i === Math.max(0, selected) ? 0 : -1}
        style={{ "--ix": i, "--pigment": tone, "--letters": foreground(tone) } as CSSProperties}
        onPointerEnter={(e) => {
          if (!disabled && e.pointerType === "mouse" && !e.buttons) show(color);
        }}
        onPointerLeave={(e) => {
          if (!e.buttons) show();
        }}
        onClick={() => select(i)}
      >
        <span>{label}</span>
        <WorkspaceIcon name="check" size={14} />
      </Button>
    );
  });
  return (
    <div className="ink-cover-field">
      <div className="ink-picker-heading">
        <span>书封配色</span>
        <span>
          <i style={{ backgroundColor: coverHex(trial ?? card.color) }} />
          {colorName(trial ?? card.color)}
        </span>
      </div>
      <div
        role="group"
        className={`ink-colors ink-colors--${palette}`}
        aria-label="书封配色"
        {...drag}
        onKeyDown={(e) => {
          if ((e.target as Element).closest("[data-option]"))
            navigate(e, Math.max(0, selected), swatches.length, palette === "seasons" ? 6 : 1, select);
        }}
      >
        {fan ? (
          <>
            {buttons}
            <i aria-hidden="true" />
          </>
        ) : palette === "seasons" ? (
          ["春", "夏", "秋", "冬"].map((season, i) => (
            <div key={season} className="ink-season">
              <span>{season}</span>
              {buttons.slice(i * 3, i * 3 + 3)}
            </div>
          ))
        ) : (
          <InkMixer
            color={hex}
            disabled={disabled}
            choose={choose}
            preview={(change) => show(change && "color" in change ? change.color : undefined)}
          >
            {buttons}
          </InkMixer>
        )}
      </div>
    </div>
  );
}
