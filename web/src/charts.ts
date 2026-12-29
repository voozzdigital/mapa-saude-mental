// Gráficos SVG pequenos do painel lateral (sem dependências).
import { fmt, fmtRate } from "./stats";

type Pt = { x: number; y: number | null; partial: boolean; inRange: boolean; n: number };

const NS = "http://www.w3.org/2000/svg";

/** Série anual da taxa — uma linha, com faixa do período selecionado e tooltip. */
export function lineChart(el: HTMLElement, pts: Pt[], evento: string) {
  const W = el.clientWidth || 320, H = 170;
  const m = { t: 12, r: 12, b: 24, l: 40 };
  const valid = pts.filter((p) => p.y != null) as (Pt & { y: number })[];
  el.innerHTML = "";
  if (!valid.length) { el.innerHTML = `<p class="muted">Sem dados.</p>`; return; }
  const xs = pts.map((p) => p.x);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const step = niceStep(Math.max(...valid.map((p) => p.y)) / 4);
  const nTicks = Math.max(1, Math.ceil(Math.max(...valid.map((p) => p.y)) / step));
  const ymax = step * nTicks;
  const sx = (x: number) => m.l + ((x - x0) / Math.max(x1 - x0, 1)) * (W - m.l - m.r);
  const sy = (y: number) => H - m.b - (y / ymax) * (H - m.t - m.b);

  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("width", String(W));
  svg.setAttribute("height", String(H));
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "Taxa anual por 100 mil habitantes");

  // faixa do período selecionado
  const inR = pts.filter((p) => p.inRange);
  let html = "";
  if (inR.length) {
    const a = sx(inR[0].x) - 6, b = sx(inR[inR.length - 1].x) + 6;
    html += `<rect x="${a}" y="${m.t - 4}" width="${b - a}" height="${H - m.t - m.b + 4}" class="band" rx="4"/>`;
  }
  // grade
  for (let k = 0; k <= nTicks; k++) {
    const v = step * k, y = sy(v);
    html += `<line x1="${m.l}" x2="${W - m.r}" y1="${y}" y2="${y}" class="grid"/>`;
    html += `<text x="${m.l - 6}" y="${y + 4}" class="tick" text-anchor="end">${Number.isInteger(v) ? fmt.format(v) : fmtRate(v)}</text>`;
  }
  const xstep = xs.length > 8 ? 2 : 1;
  // o último ano sempre aparece; o rótulo anterior é omitido se ficar colado nele
  const last = xs.length - 1;
  xs.forEach((x, i) => {
    const show = i === last || (i % xstep === 0 && last - i >= xstep);
    if (show) html += `<text x="${sx(x)}" y="${H - 6}" class="tick" text-anchor="middle">${x}</text>`;
  });
  // linha: trecho completo sólido, trecho parcial tracejado
  const solid = valid.filter((p) => !p.partial);
  const firstPartial = valid.findIndex((p) => p.partial);
  if (solid.length > 1)
    html += `<path d="${path(solid, sx, sy)}" class="line"/>`;
  if (firstPartial >= 0) {
    const seg = valid.slice(Math.max(firstPartial - 1, 0));
    if (seg.length > 1) html += `<path d="${path(seg, sx, sy)}" class="line partial"/>`;
  }
  valid.forEach((p) => {
    html += `<circle cx="${sx(p.x)}" cy="${sy(p.y)}" r="${p.partial ? 4 : 3.5}" class="${p.partial ? "dot hollow" : "dot"}"/>`;
  });
  html += `<line class="cross" y1="${m.t}" y2="${H - m.b}" x1="0" x2="0" visibility="hidden"/>`;
  html += `<circle class="cross-dot" r="5" visibility="hidden"/>`;
  html += `<rect x="${m.l}" y="0" width="${W - m.l - m.r}" height="${H}" fill="transparent" class="hit"/>`;
  svg.innerHTML = html;
  el.appendChild(svg);

  const tip = document.createElement("div");
  tip.className = "chart-tip";
  tip.hidden = true;
  el.appendChild(tip);
  const cross = svg.querySelector<SVGLineElement>(".cross")!;
  const dot = svg.querySelector<SVGCircleElement>(".cross-dot")!;
  const hit = svg.querySelector<SVGRectElement>(".hit")!;
  hit.addEventListener("mousemove", (e) => {
    const r = svg.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    let best = valid[0];
    for (const p of valid) if (Math.abs(sx(p.x) - px) < Math.abs(sx(best.x) - px)) best = p;
    const cx = sx(best.x), cy = sy(best.y);
    cross.setAttribute("x1", String(cx)); cross.setAttribute("x2", String(cx));
    cross.setAttribute("visibility", "visible");
    dot.setAttribute("cx", String(cx)); dot.setAttribute("cy", String(cy));
    dot.setAttribute("visibility", "visible");
    tip.innerHTML = `<strong>${best.x}${best.partial ? " (parcial/preliminar)" : ""}</strong>` +
      (best.n < 0 ? `<div>Percentual: <b>${fmtRate(best.y)}%</b></div>`
        : `<div>Taxa: <b>${fmtRate(best.y)}</b></div><div>${cap(evento)}: <b>${fmt.format(best.n)}</b></div>`);
    tip.hidden = false;
    const left = (cx / W) * r.width;
    tip.style.left = `${Math.min(Math.max(left - 70, 0), r.width - 150)}px`;
    tip.style.top = `${(cy / H) * r.height - 70}px`;
  });
  hit.addEventListener("mouseleave", () => {
    cross.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); tip.hidden = true;
  });
}

/** Barras horizontais com rótulo e valor (taxa), uma cor. */
export function barList(el: HTMLElement, rows: { label: string; value: number; n: number; active: boolean }[], evento: string,
  unidade = "por 100 mil hab./ano") {
  const max = Math.max(...rows.map((r) => r.value), 1e-9);
  el.innerHTML = rows.map((r) => `
    <div class="bar-row ${r.active ? "" : "dim"}" title="${r.label}: ${fmtRate(r.value)} ${unidade}${r.n >= 0 ? ` · ${fmt.format(r.n)} ${evento}` : ""}">
      <div class="bar-label">${r.label}</div>
      <div class="bar-track"><div class="bar" style="width:${(r.value / max) * 100}%"></div></div>
      <div class="bar-val">${fmtRate(r.value)}</div>
    </div>`).join("");
}

/** Distribuição percentual (sexo, faixa etária). */
export function shareBars(el: HTMLElement, rows: { label: string; n: number }[]) {
  const tot = rows.reduce((a, r) => a + r.n, 0) || 1;
  el.innerHTML = rows.map((r) => {
    const pct = (r.n / tot) * 100;
    return `<div class="bar-row" title="${r.label}: ${fmt.format(r.n)} (${pct.toFixed(1).replace(".", ",")}%)">
      <div class="bar-label">${r.label}</div>
      <div class="bar-track"><div class="bar" style="width:${pct}%"></div></div>
      <div class="bar-val">${pct.toFixed(0)}%</div></div>`;
  }).join("");
}

function path(p: { x: number; y: number }[], sx: (x: number) => number, sy: (y: number) => number) {
  return p.map((q, i) => `${i ? "L" : "M"}${sx(q.x).toFixed(1)},${sy(q.y).toFixed(1)}`).join("");
}
function niceStep(v: number) {
  if (v <= 0) return 1;
  const e = 10 ** Math.floor(Math.log10(v));
  const f = v / e;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * e;
}
function cap(s: string) { return s[0].toUpperCase() + s.slice(1); }
