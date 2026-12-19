import type { ReadingStyle } from "../../reading-preferences";

const layouts = {
  paper: "M10 7h10M6 13h18M6 17h18M6 21h17M6 25h12",
  minimal: "M5 6h12M5 13h20M5 19h18M5 25h14",
  editorial: "M5 6h17M5 8h17M5 13h20M5 17h6v9H5zM14 17h11M14 21h11M14 25h9",
  technical: "M4 5h12M4 10h22M4 13h19M4 16h22M4 19h17M4 22h22M4 25h19M4 28h13",
};

export function readingStyleOption(style: string, label: string) {
  return <div className="ink-style-option" data-style={style}>
    <svg aria-hidden="true" width="30" height="34" viewBox="0 0 30 34" fill="none" stroke="currentColor">
      <path d={layouts[style as ReadingStyle]} />
    </svg>
    {label}
  </div>;
}
