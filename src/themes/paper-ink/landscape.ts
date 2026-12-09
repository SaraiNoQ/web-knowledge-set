// Each plate has its own skyline, shoreline and foreground subject.
const plates = [
  { name: "松间书卷", relief: 0, trees: [], subject: "book" },
  { name: "江舟晚渡", relief: 44, trees: [102, 133], subject: "boat" },
  { name: "石桥春水", relief: 53, trees: [549, 576], subject: "bridge" },
  { name: "孤亭听松", relief: 82, trees: [404, 455], subject: "pavilion" },
  { name: "群峰入卷", relief: 111, trees: [139, 261, 485], subject: "pages" },
  { name: "平沙落雁", relief: 29, trees: [], subject: "flock" },
  { name: "月照寒江", relief: 76, trees: [516], subject: "moon" },
  { name: "层林远岫", relief: 68, trees: [94, 167, 212, 382, 506, 561], subject: "forest" },
  { name: "烟雨双帆", relief: 48, trees: [70], subject: "sails" },
  { name: "竹岸疏影", relief: 34, trees: [], subject: "bamboo" },
] as const;

export const landscapeNames = plates.map(plate => plate.name);
export function articlePlate(id: string) {
  let hash = 2166136261;
  for (const ch of id) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619);
  return (hash >>> 0) % plates.length;
}

export function landscapeSvg(index: number, originalBook?: string) {
  const plate = plates[index];
  if (!plate) throw new RangeError("Unknown landscape");
  let seed = 8191 * (index + 1);
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  const n = (v: number) => +v.toFixed(1);
  const point = (x: number, y: number) => n(x) + " " + n(y);
  const marks: string[] = [];
  const line = (d: string, width: number, opacity = 1, fill = "none") =>
    marks.push(`<path d="${d}" fill="${fill}" stroke="#202620" stroke-width="${width}" opacity="${opacity}"/>`);

  function mountain(level: number) {
    const base = 118 + level * 15;
    const peaks = Array.from({ length: 4 + level }, () => ({
      x: random() * 660, width: 36 + random() * 105, height: plate.relief * (.38 + random() * .64) / (1 + level * .4),
    }));
    const heights: number[] = [];
    for (let x = 0; x <= 660; x += 2) {
      const crest = Math.max(...peaks.map(p => p.height * Math.exp(-Math.abs(x - p.x) / p.width)));
      heights.push(base - crest + Math.sin(x / 13 + index) * 2 + Math.sin(x / 6) * 1.3 + random() * 2);
    }
    line("M0 "+base+" L"+heights.map((y,i) => point(i*2,y)).join(" L")+" L660 "+base+" Z", .44, 1, "#fff");
    let scratches = "", flecks = "";
    for (let i = 1; i < heights.length; i++) {
      const top = heights[i], depth = base-top, shadow = heights[i-1] < top;
      for (let j = 0; j < (shadow ? 12 : 5); j++) {
        const y = top + random() ** 1.6 * depth, x = i*2 + random()*2;
        if (random() < .25) scratches += "M"+point(x,y)+"l"+point(.6+random()*1.3,Math.min(base-y,random()*3));
        else flecks += "M"+point(x,y)+"h"+n(.15+random()*.6);
      }
    }
    line(scratches,.46,.62); line(flecks,.78,.78);
  }

  function pine(x: number, y: number, size: number) {
    marks.push(`<g transform="translate(${x} ${y}) scale(${size})">`);
    line("M-4 0Q5 -16 0 -28Q-3 -42 9 -56L12 -61Q3 -44 4 -30Q9 -15 2 0Z", .5, 1, "#30352d");
    for (let b = 0; b < 9; b++) {
      const side = b%2 ? 1 : -1, h = 22+b*4.4;
      const cx = 4+side*(29-b*2.6), cy = -h-4-random()*5;
      line("M"+point(3,-h+6)+"Q"+point(cx*.65, -h+9)+" "+point(cx,cy),1.4);
      let needles = "";
      const radius = 16-b*.8;
      for(let k=0;k<125;k++) {
        const dx=(random()*2-1)*radius, dy=-Math.sqrt(Math.max(0,1-(dx/radius)**2))*random()*6;
        needles+="M"+point(cx+dx,cy+dy)+"l"+point(random()*2-1,-random()*2);
      }
      line(needles,.85,.96);
    }
    marks.push("</g>");
  }

  function shore(x:number) { return 171 + 3*Math.sin(x/58+index) + 2*Math.cos(x/23); }
  if (index === 0) {
    if (originalBook) marks.push(`<image href="${originalBook}" width="660" height="220"/>`);
  } else {
    if (plate.subject === "moon") marks.push('<circle cx="412" cy="46" r="22" fill="none" stroke="#646b61" stroke-width=".8"/>');
    mountain(0); mountain(1);
    marks.push('<g class="water">');
    let waves = "";
    for (let i=0;i<370;i++) {
      const x=random()*660, y=136+random()*46;
      waves+="M"+point(x,y)+"q"+point(4,-.6)+" "+point(2+random()*22,0);
    }
    line(waves,.56,.49); marks.push("</g>");
    const bank = Array.from({length:133},(_,i)=>point(i*5, shore(i*5)));
    line("M"+bank.join(" L"),.87);
    let gravel="";
    for(let k=0;k<2100;k++) {
      const x=random()*660, y=shore(x)+(random()-.8)*9*Math.abs(Math.cos(x/52));
      gravel+="M"+point(x,y)+"l"+point(.3+random()*1.4,-random());
    }
    line(gravel,.63,.72);
    for (const x of plate.trees) pine(x, n(shore(x)), n(.56+random()*.61));
    switch (plate.subject) {
      case "pavilion":
        line("M269 166h51m-47-2 1-23m39 23-1-23m-48 0q17-4 28-17 10 11 28 16l-5 2h-48zm6 17h43m-41 1v5m9-6v6m19-6v6",1.2,1,"#fff");
        break;
      case "bridge":
        line("M183 174q41-43 99-9l1 6q-56-25-99 8zm2-5q44-39 95-10m-83 0v7m16-16v8m18-11v8m18-7v7m16-3v7",1,1,"#fff");
        break;
      case "boat": case "sails":
        for(const x of plate.subject==="boat"?[389]:[297,429]) {
          marks.push(`<g transform="translate(${x} 150)">`);
          line("M-24 -2Q-1 3 22 -5L14 2Q-6 6-24 -2Z",.9,1,"#30352d");
          if(plate.subject==="sails") line("M0 0v-31q-5 15-16 24L0-9m3-18v17l10-1Z",.8,1,"#fff");
          else line("M-11 0q4-14 12-1m6-1 3-8 6 5m-4-1 14 10",1.15);
          marks.push("</g>");
        }
        break;
      case "pages":
        line("M86 166Q188 151 263 164Q307 171 330 183Q378 153 465 156L568 163L615 194Q449 171 330 201Q222 173 46 196Z",1,1,"#fff");
        for(let i=0;i<7;i++) {
          const edge = 169 + i*4, corner = 82-i*6;
          line("M"+point(corner,edge)+"Q192 "+(144+i*3)+" 285 "+(168+i*2)+"Q314 "+(175+i)+" 330 "+(184+i*2)+"Q390 "+(149+i*2)+" 498 "+(157+i*3)+"L"+point(575+i*6,edge),i===6?1.7:.5);
        }
        break;
      case "bamboo":
        for(let b=0;b<15;b++) {
          const x=365+random()*192, h=42+random()*57, lean=random()*30-15, base=shore(x);
          line("M"+point(x,base)+"q"+point(1,-h*.58)+" "+point(lean,-h),1.5);
          for(let j=1;j<=6;j++) {
            const t=j/7, bx=x+lean*t*t, by=base-h*t, dx=(j%2?1:-1)*(10+random()*21);
            line("M"+point(bx,by)+"q"+point(dx*.4,-7)+" "+point(dx,-9),.65);
            for(let k=0;k<6;k++) {
              const lx=bx+dx*(k+1)/7, ly=by-8*(k+1)/7, tip=(random()+.3)*dx*.45;
              line("M"+point(lx,ly)+"q"+point(tip*.7,-1)+" "+point(tip,8)+"q"+point(-tip*.3,-5)+" "+point(-tip,-8),.3,1,"#30352d");
            }
          }
        }
    }
  }
  marks.push('<g class="birds">');
  for(let i=0;i<(plate.subject==="flock"?13:3);i++) {
    const x=235+i*12+random()*54, y=35+random()*18+i*.5;
    line("M"+point(x,y)+"q3 -1 5 2q1-4 5-5",.9);
  }
  marks.push("</g>");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 660 220" width="1320" height="440" stroke-linecap="round"><title>${plate.name}</title><style>@media screen and (prefers-reduced-motion:no-preference){.birds{animation:drift 10s ease-in-out infinite alternate}.water{animation:ripple 6s ease-in-out infinite alternate}}@keyframes drift{to{transform:translate(16px,-4px)}}@keyframes ripple{to{opacity:.52;transform:translateX(3px)}}</style>${marks.join("")}</svg>`;
}
