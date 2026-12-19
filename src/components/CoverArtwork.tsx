import { memo, type ReactNode } from "react";
import type { ArtSkin } from "../../shared/home";

// The plates share one 300 × 400 drawing per shelf. <use> inherits each book's
// ink variables, so dragging a color doesn't regenerate paths or raster images.
const paper = "var(--cover-paper)",
  deep = "var(--cover-deep)",
  tint = "var(--cover-tint)";
const accent = "var(--cover-accent)",
  light = "#f9f0d8",
  gold = "#eacd8e";
const series = (count: number, draw: (i: number) => ReactNode) => Array.from({ length: count }, (_, i) => draw(i));
function noise(seed: number) {
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}
function birds(x: number, y: number, scale: number, color: string) {
  return (
    <path
      transform={`translate(${x} ${y}) scale(${scale})`}
      fill={color}
      d="M0 5Q7 3 12 8Q19 0 29 0Q20 3 12 12Q7 6 0 5M28 18Q34 15 38 19Q43 13 51 13Q44 15 38 22Q34 18 28 18M55 4Q60 2 63 6Q66 1 72 1Q66 3 63 8"
    />
  );
}
function seal(x: number, y: number) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <rect width="21" height="25" fill="#b14a30" />
      <path stroke={light} fill="none" d="M3 3h15v19H3zM6 5v11m3-11v9m3-6h4m-2-3v9m-2-3h4m-9 7h8m-4-3v6" />
    </g>
  );
}

function Mountains() {
  const random = noise(51);
  return (
    <>
      <rect width="300" height="400" fill={tint} />
      <circle cx="215" cy="152" r="29" fill="#b54e36" />
      {birds(127, 128, 0.73, deep)}
      {[218, 238, 263, 291, 332, 395].map((base, j) => {
        let outline = "",
          trees = "",
          z = 0;
        for (let x = -3; x < 306; x += 1.5) {
          z = z * 0.79 + (random() - 0.5) * 4;
          const y = Math.round(
            base +
              Math.sin(x * 0.042 + j) * 6 +
              Math.cos(x * 0.02 + j * 0.5) * 11 +
              (j % 2 === 0 ? 1 : -1) * (x - 150) * 0.23 +
              Math.sin(x * 0.09) * 1.6 +
              z,
          );
          outline += `${outline ? "L" : "M"}${x} ${y}`;
          if (j >= 2 && random() < 0.65) {
            const h = Math.round((random() ** 2 * 9 + 1) * (j - 1) * 0.6);
            trees += `M${x} ${y + 1}l1 -${h} 1.5 ${h + 2}z`;
          }
        }
        return (
          <g key={base}>
            <path d={outline + "V408H-5Z"} fill={tint} />
            <path d={outline + "V408H-5Z" + trees} fill={j === 2 ? paper : deep} opacity={[0.15, 0.25, 0.54, 0.56, 0.78, 1][j]} />
          </g>
        );
      })}
      <text x="155" y="375" fill={light} textAnchor="middle" letterSpacing="5" fontSize="10">
        山水小集
      </text>
    </>
  );
}

function Blossom({ x, y, scale, fill }: { x: number; y: number; scale: number; fill: string }) {
  return (
    <g transform={`translate(${x} ${y}) scale(${scale})`}>
      {series(8, (i) => (
        <g key={i} transform={`rotate(${45 * i + 15})`}>
          <path d="M0 0C-15 -12 -29 -41 -12 -49Q-6 -54 0 -50C14 -58 29 -38 0 0Z" fill={fill} opacity=".95" />
          <path
            d="M0 0Q-15 -28 -12 -45M0 0Q-6 -28 -6 -39M0 0V-47M0 0Q5 -28 5 -42M0 0Q12 -28 11 -45"
            fill="none"
            stroke={deep}
            opacity=".38"
            strokeWidth=".7"
          />
        </g>
      ))}
      <circle r="9" fill={deep} />
      {series(28, (i) => (
        <circle key={i} cx={Math.cos(i * 2.4) * Math.sqrt(i) * 2.7} cy={Math.sin(i * 2.4) * Math.sqrt(i) * 2.7} fill={gold} r="1.4" />
      ))}
    </g>
  );
}

function Bloom() {
  const leaves = [
    [57, 362, 291, 1.1],
    [102, 336, 227, 0.85],
    [117, 288, 288, 0.78],
    [185, 263, 306, 1],
    [178, 288, 98, 1.1],
    [174, 362, 80, 1],
    [232, 294, 38, 0.64],
    [245, 200, 85, 1],
    [153, 314, 160, 0.82],
    [74, 350, 320, 0.76],
    [242, 170, 337, 1.24],
    [231, 218, 316, 0.77],
    [260, 174, 8, 0.76],
    [95, 347, 138, 1],
  ];
  return (
    <>
      <rect width="300" height="400" fill={tint} />
      <path
        d="M22 436C0 302 180 367 267 151M82 348Q137 312 115 224M168 299Q240 302 273 261M191 258Q209 200 157 170M90 355Q180 343 224 405"
        fill="none"
        stroke={deep}
        strokeWidth="2"
      />
      {leaves.map(([x, y, r, k]) => (
        <g key={x} transform={`translate(${x},${y}) rotate(${r}) scale(${k})`}>
          <path d="M0 0Q-30 -45 5 -82Q34 -24 0 0Z" fill={deep} opacity=".92" />
          <path
            d="M0 0Q-6 -28 5 -82M0 -8l10 -14M0 -9l-10 -14M0 -21l10 -14M0 -20l-10 -14M0 -33l10 -14M0 -32l-10 -14M1 -45l9 -14M1 -45l-9 -14"
            stroke={tint}
            fill="none"
            strokeWidth=".7"
            opacity=".6"
          />
        </g>
      ))}
      <Blossom x={238} y={141} scale={1.26} fill={paper} />
      <Blossom x={123} y={238} scale={1.1} fill={paper} />
      <Blossom x={263} y={274} scale={0.76} fill={paper} />
      <Blossom x={64} y={307} scale={0.49} fill={deep} />
      <text x="39" y="34" fontSize="11" fill={deep} letterSpacing="4">
        草木志
      </text>
      <path d="M39 45h87" stroke={deep} />
      {seal(38, 144)}
    </>
  );
}

function Bamboo() {
  const random = noise(86);
  return (
    <>
      <rect width="300" height="400" fill={tint} />
      <circle cx="83" cy="121" r="53" fill={paper} opacity=".35" />
      {[
        [85, 10, 0.78, 0.12],
        [116, -14, 1, 0.8],
        [-24, 20, 0.96, 0.66],
      ].map(([x, a, k, op]) => (
        <g key={x} transform={`translate(${x},420) rotate(${a}) scale(${k})`} opacity={op} fill={deep}>
          {series(6, (i) => (
            <g key={i} transform={`translate(0 ${-i * 90})`}>
              <rect x="-4" width="9" height="88" />
              <rect x="-5" width="11" height="3" />
              {[-1, 1].map((sign) =>
                random() < 0.3 ? null : (
                  <g key={sign} transform={`translate(0 8) scale(${sign} 1)`}>
                    <path d="M0 0Q30 -34 103 -37" fill="none" stroke={deep} strokeWidth="1.4" />
                    {series(8, (j) => (
                      <path
                        key={j}
                        transform={`translate(${j * 11 + 9} ${-j * 4 - 10}) rotate(${j % 2 ? 10 + random() * 55 : -random() * 60}) scale(${0.66 + random() * 0.5})`}
                        d="M0 0Q25 -16 56 -9Q19 -3 0 0Z"
                      />
                    ))}
                  </g>
                ),
              )}
            </g>
          ))}
        </g>
      ))}
      <path d="M25 14H286V386H25Z" stroke={deep} fill="none" strokeWidth=".8" opacity=".6" />
      <rect x="206" y="26" width="63" height="283" fill={tint} opacity=".96" />
      {seal(225, 327)}
    </>
  );
}

function Tides() {
  return (
    <>
      <rect width="300" height="400" fill={deep} />
      <circle cx="188" cy="215" r="70" fill={accent} />
      {birds(169, 160, 0.85, light)}
      {series(8, (i) => (
        <g key={i} transform={`translate(0 ${242 + i * 24})`}>
          <path d="M-20 0Q35 -93 148 -7T340 -37V400H-20Z" fill={i % 2 ? deep : paper} />
          {series(6, (j) => (
            <path
              key={j}
              transform={`translate(0 ${j * 4})`}
              d="M-20 0Q35 -93 148 -7T340 -37"
              fill="none"
              stroke={light}
              strokeWidth={j === 0 ? 2 : 0.8}
              opacity={0.86 - j * 0.05}
            />
          ))}
        </g>
      ))}
      <text x="39" y="34" fontSize="11" fill={light} letterSpacing="4">
        SEA / 07
      </text>
      {seal(253, 30)}
    </>
  );
}

function Orbit() {
  const random = noise(27);
  return (
    <>
      <rect width="300" height="400" fill={deep} />
      {series(110, (i) => (
        <circle key={i} cx={random() * 300} cy={random() * 400} r={0.3 + random() * 0.8} fill={light} opacity={0.35 + random() * 0.6} />
      ))}
      <g transform="translate(152 257)" stroke={gold} fill="none">
        {series(4, (i) => (
          <ellipse key={i} rx={76 + i * 26} ry={76 - i * 11} transform={`rotate(${i * 32 - 39})`} strokeWidth=".85" />
        ))}
        <circle r="118" strokeWidth=".6" strokeDasharray="1 4" />
        {series(72, (i) => (
          <path key={i} d={`M0 -87v${i % 6 ? 3 : 9}`} strokeWidth={i % 6 ? 0.7 : 1.4} transform={`rotate(${i * 5})`} />
        ))}
      </g>
      <circle cx="152" cy="257" r="48" fill={gold} />
      <circle cx="168" cy="248" r="43" fill={deep} />
      <circle cx="89" cy="198" r="7" fill={accent} />
      <circle cx="247" cy="254" r="4" fill={gold} />
      <path d="M153 219l3 13 12 2-12 2-3 14-3-14-12-2 12-2Z" fill={light} />
      <text x="155" y="42" fontSize="10" fill={gold} textAnchor="middle" letterSpacing="4">
        NOCTURNE
      </text>
      <text x="156" y="125" fontSize="10" fill={gold} textAnchor="middle" letterSpacing="3">
        织页 · 八
      </text>
    </>
  );
}

export const CoverPlates = memo(function CoverPlates() {
  return (
    <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true">
      <defs>
        <g id="book-mountains">
          <Mountains />
        </g>
        <g id="book-bloom">
          <Bloom />
        </g>
        <g id="book-tides">
          <Tides />
        </g>
        <g id="book-orbit">
          <Orbit />
        </g>
        <g id="book-bamboo">
          <Bamboo />
        </g>
        <g id="book-blocks">
          <rect width="300" height="400" fill={tint} />
          <circle cx="95" cy="221" r="68" fill={paper} />
          <path d="M164 153H300V288A136 136 0 0 1 164 153ZM27 288h137v112H27Z" fill={deep} />
          <circle cx="95" cy="288" r="68" fill={tint} />
          <path d="M27 288a68 68 0 0 1 137 0ZM164 400V288h136Z" fill={accent} />
          <text x="31" y="35" fontSize="11" letterSpacing="2" fill={deep}>
            FORM / NO. 10
          </text>
          <path d="M33 47h233" stroke={deep} />
        </g>
        <g id="book-vinyl">
          <rect width="300" height="400" fill={paper} />
          <circle cx="209" cy="305" r="154" fill="#182426" />
          {series(36, (i) => (
            <circle
              key={i}
              cx="209"
              cy="305"
              r={51 + i * 2.8}
              fill="none"
              stroke="#fff"
              strokeWidth=".9"
              opacity={i % 6 === 0 ? 0.38 : 0.11}
            />
          ))}
          <circle cx="209" cy="305" r="48" fill={tint} />
          <circle cx="209" cy="305" r="5" fill="#121d21" />
          <path d="M33 36H270" stroke="currentColor" strokeWidth="2" />
          <text x="35" y="27" fontSize="10" letterSpacing="2" fill="currentColor">
            STEREO · 33 ⅓
          </text>
          <text x="208" y="290" fontSize="9" fill={deep} textAnchor="middle">
            织 页
          </text>
        </g>
        <g id="book-type">
          <rect width="300" height="400" fill={deep} />
          <path d="M38 39h227M38 311h227" stroke={light} />
          <text x="40" y="29" fontSize="10" fill={light} letterSpacing="3">
            TYPE / 12
          </text>
          {seal(238, 331)}
        </g>
      </defs>
    </svg>
  );
});

// Keep lettering in React text nodes. Clamp long article titles to the
// printable area and keep the complete title in the accessible label.
const typeBoxes = {
  mountains: [41, 79, 42, 223, 2, deep],
  bloom: [38, 89, 32, 133, 2, deep],
  tides: [37, 94, 39, 213, 2, light],
  orbit: [154, 95, 43, 240, 1, light],
  blocks: [33, 110, 48, 244, 1, deep],
  vinyl: [34, 102, 46, 248, 1, "currentColor"],
  type: [38, 365, 34, 181, 1, light],
} as const;

function Title({ skin, title }: { skin: ArtSkin; title: string }) {
  const chars = Array.from(title.trim().replace(/\s+/gu, " "));
  if (skin === "bamboo") {
    const size = chars.length <= 7 ? 32 : chars.length <= 16 ? 24 : 17;
    const count = Math.floor(235 / size),
      cols = Math.min(3, Math.ceil(chars.length / count)),
      rows = Math.ceil(Math.min(chars.length, cols * count) / cols);
    const width = Math.min(size, 54 / cols);
    return (
      <g fill={deep} fontSize={width} textAnchor="middle" fontWeight="600">
        {chars.slice(0, cols * rows).map((char, i) => (
          <text key={i} x={237 + ((cols - 1) / 2 - Math.floor(i / rows)) * width} y={57 + size * 0.55 + (i % rows) * size}>
            {i === cols * rows - 1 && chars.length > cols * rows ? "⋮" : char}
          </text>
        ))}
      </g>
    );
  }
  const [x, y, size, width, maxLines, fill] = typeBoxes[skin];
  const capacity = Math.floor(width / 15) * maxLines;
  if (chars.length > capacity) chars.splice(capacity - 1, Infinity, "…");
  const lines = chars.length > Math.floor(width / size) ? maxLines : 1;
  let split = Math.ceil(chars.length / lines);
  if (lines === 2 && /^[，。！？、：；）.,!?:]$/.test(chars[split] ?? "")) split++;
  const fontSize = Math.min(size, width / Math.max(1, split));
  return (
    <>
      {skin === "type" && (
        <text x="151" y="257" fontSize="215" fill={tint} textAnchor="middle" fontWeight="900">
          {chars[0]}
        </text>
      )}
      <text
        fill={fill}
        fontSize={fontSize}
        fontWeight={skin === "blocks" ? 850 : 600}
        textAnchor={skin === "orbit" ? "middle" : "start"}
        fontFamily={skin === "blocks" || skin === "vinyl" ? "var(--font-sans)" : undefined}
      >
        {series(lines, (i) => (
          <tspan key={i} x={x} y={(skin === "mountains" && lines > 1 ? 59 : y) + i * fontSize * 1.18}>
            {chars.slice(i * split, (i + 1) * split).join("")}
          </tspan>
        ))}
      </text>
    </>
  );
}

export function CoverArtwork({ skin, title }: { skin: ArtSkin; title: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 300 400" className="cover-artwork">
      <use href={`#book-${skin}`} />
      <Title skin={skin} title={title} />
    </svg>
  );
}
