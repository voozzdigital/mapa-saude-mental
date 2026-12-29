// Gráfico de dispersão (SVG) do cruzamento de dois indicadores e séries de comparação.
import { fmtRate } from "./stats";

const NS = "http://www.w3.org/2000/svg";
export type SPt = { id: string; label: string; x: number; y: number; color: string; sel: boolean };

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
function quant(v: number[], q: number): number {
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? 0;
}

/** Pontos acima do percentil 99 ficam presos na borda (marcador vazado), para os
 * extremos não esmagarem o resto do gráfico. */
export function scatter(el: HTMLElement, pts: SPt[], xLab: string, yLab: string,
  onPick: (id: string) => void) {
  el.innerHTML = "";
  if (pts.length < 2) { el.innerHTML = `<p class="muted">Poucos pontos para o gráfico.</p>`; return; }
  const W = el.clientWidth || 600, H = Math.min(420, Math.max(280, W * 0.6));
  const m = { t: 14, r: 16, b: 44, l: 66 };
  const big = pts.length > 60;
  const xmax = niceMax(big ? quant(pts.map((p) => p.x), 0.99) : Math.max(...pts.map((p) => p.x)));
  const ymax = niceMax(big ? quant(pts.map((p) => p.y), 0.99) : Math.max(...pts.map((p) => p.y)));
  const sx = (x: number) => m.l + (Math.min(x, xmax) / xmax) * (W - m.l - m.r);
  const sy = (y: number) => H - m.b - (Math.min(y, ymax) / ymax) * (H - m.t - m.b);
  let html = "";
  for (let k = 0; k <= 4; k++) {
    const vy = (ymax * k) / 4, y = sy(vy), vx = (xmax * k) / 4, x = sx(vx);
    html += `<line x1="${m.l}" x2="${W - m.r}" y1="${y}" y2="${y}" class="grid"/>`;
    html += `<text x="${m.l - 6}" y="${y + 3}" class="tick" text-anchor="end">${fmtRate(vy)}</text>`;
    html += `<text x="${x}" y="${H - m.b + 14}" class="tick" text-anchor="middle">${fmtRate(vx)}</text>`;
  }
  html += `<text x="${(m.l + W - m.r) / 2}" y="${H - 8}" class="axis-lab" text-anchor="middle">${xLab} →</text>`;
  html += `<text transform="translate(14 ${(m.t + H - m.b) / 2}) rotate(-90)" class="axis-lab" text-anchor="middle">${yLab} →</text>`;
  const r = big ? 3 : 5;
  const order = [...pts].sort((a, b) => Number(a.sel) - Number(b.sel)); // selecionado por cima
  for (const p of order) {
    const out = p.x > xmax || p.y > ymax;
    const cx = sx(p.x), cy = sy(p.y);
    if (p.sel) html += `<circle cx="${cx}" cy="${cy}" r="${r + 5}" class="pt-sel"/>`;
    html += out
      ? `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${p.color}" stroke-width="1.5"/>`
      : `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${p.color}" class="pt"/>`;
  }
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("width", String(W));
  svg.setAttribute("height", String(H));
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `Dispersão: ${xLab} no eixo horizontal, ${yLab} no vertical`);
  svg.innerHTML = html;
  el.appendChild(svg);
  const tip = document.createElement("div");
  tip.className = "tooltip"; tip.hidden = true;
  el.appendChild(tip);
  const nearest = (ev: MouseEvent) => {
    const b = svg.getBoundingClientRect();
    const mx = ((ev.clientX - b.left) / b.width) * W, my = ((ev.clientY - b.top) / b.height) * H;
    let best: SPt | null = null, bd = 144; // até 12px
    for (const p of pts) {
      const d = (sx(p.x) - mx) ** 2 + (sy(p.y) - my) ** 2;
      if (d < bd) { bd = d; best = p; }
    }
    return { best, mx: ev.clientX - el.getBoundingClientRect().left, my: ev.clientY - el.getBoundingClientRect().top };
  };
  svg.addEventListener("mousemove", (ev) => {
    const { best, mx, my } = nearest(ev);
    if (!best) { tip.hidden = true; svg.style.cursor = ""; return; }
    svg.style.cursor = "pointer";
    tip.innerHTML = `<strong>${best.label}</strong><div class="tt-row"><span>${xLab}</span><b>${fmtRate(best.x)}</b></div><div class="tt-row"><span>${yLab}</span><b>${fmtRate(best.y)}</b></div>`;
    tip.hidden = false;
    tip.style.left = `${Math.min(mx + 12, el.clientWidth - 240)}px`;
    tip.style.top = `${my + 12}px`;
  });
  svg.addEventListener("mouseleave", () => { tip.hidden = true; });
  svg.addEventListener("click", (ev) => { const { best } = nearest(ev); if (best) onPick(best.id); });
}

export type Serie = { label: string; color: string; pts: { x: number; y: number | null; partial: boolean }[] };

/** Séries anuais de até 4 áreas, com legenda. */
export function multiLine(el: HTMLElement, series: Serie[]) {
  el.innerHTML = "";
  const all = series.flatMap((s) => s.pts.filter((p) => p.y != null).map((p) => p.y as number));
  if (!all.length) { el.innerHTML = `<p class="muted">Sem dados.</p>`; return; }
  const xs = series.flatMap((s) => s.pts.map((p) => p.x));
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const W = el.clientWidth || 600, H = 220, m = { t: 12, r: 16, b: 24, l: 48 };
  const ymax = niceMax(Math.max(...all));
  const sx = (x: number) => m.l + ((x - x0) / Math.max(x1 - x0, 1)) * (W - m.l - m.r);
  const sy = (y: number) => H - m.b - (y / ymax) * (H - m.t - m.b);
  let html = "";
  for (let k = 0; k <= 4; k++) {
    const v = (ymax * k) / 4, y = sy(v);
    html += `<line x1="${m.l}" x2="${W - m.r}" y1="${y}" y2="${y}" class="grid"/><text x="${m.l - 6}" y="${y + 3}" class="tick" text-anchor="end">${fmtRate(v)}</text>`;
  }
  const step = x1 - x0 > 8 ? 2 : 1;
  for (let x = x0; x <= x1; x += step) html += `<text x="${sx(x)}" y="${H - 6}" class="tick" text-anchor="middle">${x}</text>`;
  for (const s of series) {
    const v = s.pts.filter((p) => p.y != null);
    for (let i = 1; i < v.length; i++) {
      html += `<line x1="${sx(v[i - 1].x)}" y1="${sy(v[i - 1].y!)}" x2="${sx(v[i].x)}" y2="${sy(v[i].y!)}" stroke="${s.color}" stroke-width="2" stroke-linecap="round"${v[i].partial ? ' stroke-dasharray="4 3"' : ""}/>`;
    }
    for (const p of v) html += `<circle cx="${sx(p.x)}" cy="${sy(p.y!)}" r="4" fill="${s.color}" stroke="var(--surface-1)" stroke-width="2"><title>${s.label} · ${p.x}: ${fmtRate(p.y)}</title></circle>`;
  }
  el.innerHTML = `<div class="legend-inline">${series.map((s) => `<span><i style="background:${s.color}"></i>${s.label}</span>`).join("")}</div>`
    + `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Taxa anual por área comparada">${html}</svg>`;
}
