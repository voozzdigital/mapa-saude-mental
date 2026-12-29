// Cálculo de taxas, suavização bayesiana empírica e classes do mapa.

/** Taxa por 100 mil habitantes por ano (média do período). */
export function rate(count: number, popYears: number): number | null {
  return popYears > 0 ? (count / popYears) * 1e5 : null;
}

/**
 * Suavização bayesiana empírica (Marshall, 1991), com média e variância
 * estimadas dentro de cada grupo (aqui: a UF de cada município).
 * Municípios pequenos são "puxados" para a taxa do seu estado; os grandes
 * praticamente mantêm a própria taxa.
 */
export function empiricalBayes(
  counts: number[], pops: number[], groupOf: string[],
): (number | null)[] {
  const out: (number | null)[] = new Array(counts.length).fill(null);
  const byGroup = new Map<string, number[]>();
  groupOf.forEach((g, i) => {
    if (pops[i] > 0) (byGroup.get(g) ?? byGroup.set(g, []).get(g)!).push(i);
  });
  for (const idx of byGroup.values()) {
    let X = 0, N = 0;
    for (const i of idx) { X += counts[i]; N += pops[i]; }
    if (N === 0) continue;
    const m = X / N;
    const nbar = N / idx.length;
    let s2 = 0;
    for (const i of idx) { const r = counts[i] / pops[i]; s2 += pops[i] * (r - m) ** 2; }
    s2 = s2 / N;
    const A = Math.max(s2 - m / nbar, 0);
    for (const i of idx) {
      const r = counts[i] / pops[i];
      const w = A + m / pops[i] > 0 ? A / (A + m / pops[i]) : 0;
      out[i] = (w * r + (1 - w) * m) * 1e5;
    }
  }
  return out;
}

/** Quebras por quantis (valores > 0), com arredondamento amigável. */
export function quantileBreaks(values: (number | null)[], k: number): number[] {
  const v = values.filter((x): x is number => x != null && x > 0).sort((a, b) => a - b);
  if (v.length === 0) return [];
  const br: number[] = [];
  for (let i = 1; i < k; i++) {
    const q = v[Math.min(v.length - 1, Math.floor((i / k) * v.length))];
    const nice = niceRound(q);
    if (!br.length || nice > br[br.length - 1]) br.push(nice);
  }
  return br;
}

function niceRound(x: number): number {
  if (x >= 100) return Math.round(x / 5) * 5;
  if (x >= 10) return Math.round(x);
  if (x >= 1) return Math.round(x * 10) / 10;
  return Math.round(x * 100) / 100;
}

export function classOf(v: number | null, breaks: number[]): number {
  if (v == null) return -1;
  let c = 0;
  while (c < breaks.length && v >= breaks[c]) c++;
  return c;
}

export const fmt = new Intl.NumberFormat("pt-BR");
export function fmtRate(v: number | null): string {
  if (v == null || !isFinite(v)) return "—";
  const d = v >= 100 ? 0 : v > 0 && v < 1 ? 2 : 1; // taxas pequenas (ex.: CAPS/100 mil) pedem 2 casas
  return v.toLocaleString("pt-BR", { minimumFractionDigits: d, maximumFractionDigits: d });
}

/** Postos com empates pela média (1..n). */
function ranks(v: number[]): number[] {
  const idx = v.map((x, i) => [x, i] as const).sort((a, b) => a[0] - b[0]);
  const r = new Array(v.length);
  for (let i = 0; i < idx.length;) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) r[idx[k][1]] = avg;
    i = j + 1;
  }
  return r;
}

/** Correlação de Spearman (Pearson dos postos). null com menos de 5 pares ou sem variação. */
export function spearman(x: number[], y: number[]): number | null {
  const n = x.length;
  if (n < 5) return null;
  const rx = ranks(x), ry = ranks(y);
  const mx = rx.reduce((a, b) => a + b, 0) / n, my = ry.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const a = rx[i] - mx, b = ry[i] - my;
    sxy += a * b; sxx += a * a; syy += b * b;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : null;
}

/** Limites de tercis (valores não nulos): classe 0 se v <= t1, 1 se v <= t2, senão 2. */
export function tercis(values: (number | null)[]): [number, number] | null {
  const v = values.filter((x): x is number => x != null).sort((a, b) => a - b);
  if (v.length < 3) return null;
  return [v[Math.floor(v.length / 3) - (v.length % 3 === 0 ? 1 : 0)], v[Math.floor((2 * v.length) / 3) - (v.length % 3 === 0 ? 1 : 0)]];
}
export function tercilOf(v: number | null, t: [number, number] | null): number {
  if (v == null || !t) return -1;
  return v <= t[0] ? 0 : v <= t[1] ? 1 : 2;
}
