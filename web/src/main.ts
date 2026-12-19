import maplibregl, { type MapGeoJSONFeature } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { feature } from "topojson-client";
import type { Topology } from "topojson-specification";
import "./style.css";
import { classOf, empiricalBayes, fmt, fmtRate, quantileBreaks, rate } from "./stats";
import { barList, lineChart, shareBars } from "./charts";
import { setupSearch, type SearchItem } from "./search";

// ------------------------------------------------------------------ tipos
type Group = { id: string; label: string; cid?: string };
type Breakdown = Record<string, Record<string, Record<string, { sexo: number[]; faixa: number[] }>>>;
type SourceData = {
  years: number[];
  groups: Group[];
  counts: Record<string, Record<string, number[]>>;
  cobertura?: Record<string, number>;
  preliminar?: number[];
  breakdown: Breakdown;
};
type Mun = { id: string; nome: string; uf: string };
type DatasetId = "sih" | "sim" | "sih_lesao" | "sim_tm";
type Rede = {
  years: number[];
  leito: { groups: Group[]; counts: Record<string, Record<string, number[]>> };
  fluxo: Record<string, number[]>; // [residência, internação, n, ...] com índices de municípios
};
type Level = "uf" | "mun";

const UF_BY_CODE: Record<string, [string, string]> = {
  "11": ["RO", "Rondônia"], "12": ["AC", "Acre"], "13": ["AM", "Amazonas"], "14": ["RR", "Roraima"],
  "15": ["PA", "Pará"], "16": ["AP", "Amapá"], "17": ["TO", "Tocantins"], "21": ["MA", "Maranhão"],
  "22": ["PI", "Piauí"], "23": ["CE", "Ceará"], "24": ["RN", "Rio Grande do Norte"],
  "25": ["PB", "Paraíba"], "26": ["PE", "Pernambuco"], "27": ["AL", "Alagoas"], "28": ["SE", "Sergipe"],
  "29": ["BA", "Bahia"], "31": ["MG", "Minas Gerais"], "32": ["ES", "Espírito Santo"],
  "33": ["RJ", "Rio de Janeiro"], "35": ["SP", "São Paulo"], "41": ["PR", "Paraná"],
  "42": ["SC", "Santa Catarina"], "43": ["RS", "Rio Grande do Sul"], "50": ["MS", "Mato Grosso do Sul"],
  "51": ["MT", "Mato Grosso"], "52": ["GO", "Goiás"], "53": ["DF", "Distrito Federal"],
};
const UF_NAME: Record<string, string> = Object.fromEntries(Object.values(UF_BY_CODE));
const UF_SIGLAS = Object.values(UF_BY_CODE).map((u) => u[0]);

// Catálogo de indicadores: cada um é um recorte (grupos) de um conjunto de dados.
type Indicator = {
  id: string; ds: DatasetId; tipo: "Internações" | "Óbitos";
  titulo: string; evento: string; todos: string; fonte: string;
  grupoLabel: string; compTitulo: string;
  grupos?: string[];   // subconjunto dos grupos do conjunto de dados (padrão: todos)
  rede?: boolean;      // mostra "onde foram internados" e "tipo de leito"
};
const FONTE_SIH = "SIH/SUS — internações pagas pelo SUS, por município de residência";
const FONTE_SIM = "SIM — óbitos por município de residência";
const INDICATORS: Indicator[] = [
  {
    id: "int_tm", ds: "sih", tipo: "Internações", rede: true,
    titulo: "Internações por transtornos mentais", evento: "internações",
    todos: "Todos os transtornos mentais (CID F00–F99)",
    fonte: `${FONTE_SIH} e diagnóstico principal`,
    grupoLabel: "Diagnóstico", compTitulo: "Taxa por grupo de diagnóstico",
  },
  {
    id: "int_ad", ds: "sih", tipo: "Internações", rede: true, grupos: ["f10", "f11_f19"],
    titulo: "Internações por álcool e outras drogas", evento: "internações",
    todos: "Álcool e outras drogas (CID F10–F19)",
    fonte: `${FONTE_SIH} e diagnóstico principal`,
    grupoLabel: "Substância", compTitulo: "Taxa por substância",
  },
  {
    id: "int_lesao", ds: "sih_lesao", tipo: "Internações",
    titulo: "Internações por lesão autoprovocada", evento: "internações",
    todos: "Todos os meios (CID X60–X84, Y87.0)",
    fonte: `${FONTE_SIH}, com lesão autoprovocada intencionalmente em qualquer diagnóstico`,
    grupoLabel: "Meio", compTitulo: "Taxa por meio utilizado",
  },
  {
    id: "obito_suic", ds: "sim", tipo: "Óbitos",
    titulo: "Mortalidade por suicídio", evento: "óbitos",
    todos: "Todos os meios (CID X60–X84, Y87.0)",
    fonte: `${FONTE_SIM}, por lesão autoprovocada intencionalmente`,
    grupoLabel: "Meio", compTitulo: "Taxa por meio utilizado",
  },
  {
    id: "obito_tm", ds: "sim_tm", tipo: "Óbitos",
    titulo: "Mortalidade por transtornos mentais", evento: "óbitos",
    todos: "Todos os transtornos mentais (CID F00–F99)",
    fonte: `${FONTE_SIM}, com causa básica no capítulo V da CID-10`,
    grupoLabel: "Diagnóstico", compTitulo: "Taxa por grupo de diagnóstico",
  },
  {
    id: "obito_ad", ds: "sim_tm", tipo: "Óbitos", grupos: ["f10", "f11_f19"],
    titulo: "Mortalidade por álcool e outras drogas", evento: "óbitos",
    todos: "Álcool e outras drogas (CID F10–F19)",
    fonte: `${FONTE_SIM}, com causa básica F10–F19`,
    grupoLabel: "Substância", compTitulo: "Taxa por substância",
  },
];
const IND_BY_ID = new Map(INDICATORS.map((i) => [i.id, i]));

const SEXOS = ["Feminino", "Masculino", "Ignorado"];
const FAIXAS = ["0–14", "15–29", "30–49", "50–69", "70+", "Ignorada"];
const MIN_POP_RANKING = 20000;

// ------------------------------------------------------------------ estado
const state = {
  ind: "int_tm",
  group: "all",
  y0: 0,
  y1: 0,
  level: "uf" as Level,
  smooth: true,
  sel: { kind: "br" as "br" | Level, id: "BR" },
};

let muns: Mun[] = [];
let munIdx = new Map<string, number>();
let pop: { years: number[]; pop: Record<string, number[]> };
const data: Partial<Record<DatasetId, SourceData>> = {};
let available = new Set<DatasetId>();
let rede: Rede | null | undefined; // undefined = ainda não carregado
const ind = () => IND_BY_ID.get(state.ind)!;
const ds = () => data[ind().ds]!;
const indGroups = (): Group[] => {
  const all = ds().groups;
  const only = ind().grupos;
  return only ? all.filter((g) => only.includes(g.id)) : all;
};

async function ensureData(id: DatasetId): Promise<boolean> {
  if (!data[id]) {
    const d = await getJSON<SourceData>(`${id}.json`);
    if (!d) return false;
    data[id] = d;
  }
  return true;
}
let map: maplibregl.Map;
type BBox = [number, number, number, number];
const bboxes = { mun: new Map<string, BBox>(), uf: new Map<string, BBox>() };
let search: ReturnType<typeof setupSearch> | null = null;

// resultados da seleção atual (recalculados em compute())
let cur = {
  munCount: [] as number[], munPop: [] as number[], munRate: [] as (number | null)[],
  munRaw: [] as (number | null)[],
  ufCount: {} as Record<string, number>, ufPop: {} as Record<string, number>,
  ufRate: {} as Record<string, number | null>,
  brCount: 0, brPop: 0, breaks: [] as number[],
};

const $ = <T extends HTMLElement>(s: string) => document.querySelector(s) as T;

// ------------------------------------------------------------------ carga
async function getJSON<T>(name: string): Promise<T | null> {
  try {
    const r = await fetch(`/data/${name}`);
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null; // arquivo ainda não gerado
  }
}

async function init() {
  const [m, p, meta, munTopo, ufTopo] = await Promise.all([
    getJSON<Mun[]>("municipios.json"),
    getJSON<typeof pop>("populacao.json"),
    getJSON<{ gerado_em: string; fontes: Record<string, { ultima_competencia?: string }> }>("meta.json"),
    getJSON<Topology>("municipios.topo.json"),
    getJSON<Topology>("ufs.topo.json"),
  ]);
  available = new Set(Object.keys(meta?.fontes ?? { sih: 1, sim: 1 }) as DatasetId[]);
  // indicador inicial: o padrão, ou o primeiro disponível
  const first = INDICATORS.find((i) => available.has(i.ds));
  if (first && !available.has(ind().ds)) state.ind = first.id;
  const ok = first ? await ensureData(ind().ds) : false;
  if (!m || !p || !munTopo || !ufTopo || !ok) {
    $("#empty").hidden = false;
    $("#app").hidden = true;
    return;
  }
  muns = m;
  pop = p;
  munIdx = new Map(muns.map((x, i) => [x.id, i]));
  if (meta) {
    const d = new Date(meta.gerado_em);
    const comp = meta.fontes.sih?.ultima_competencia;
    $("#updated").textContent =
      `Dados atualizados em ${d.toLocaleDateString("pt-BR")}` + (comp ? ` · SIH até a competência ${comp}` : "");
  }
  setupControls();
  resetPeriod();
  buildMap(munTopo, ufTopo);
}

// ------------------------------------------------------------------ controles
function setupControls() {
  const src = $<HTMLSelectElement>("#f-source");
  const usable = INDICATORS.filter((i) => available.has(i.ds));
  src.innerHTML = (["Internações", "Óbitos"] as const).map((t) => {
    const opts = usable.filter((i) => i.tipo === t);
    return opts.length
      ? `<optgroup label="${t}">${opts.map((i) => `<option value="${i.id}">${i.titulo}</option>`).join("")}</optgroup>`
      : "";
  }).join("");
  src.value = state.ind;
  src.onchange = async () => {
    const next = IND_BY_ID.get(src.value)!;
    src.disabled = true;
    const ok = await ensureData(next.ds);
    src.disabled = false;
    if (!ok) { src.value = state.ind; return; }
    const sameRange = data[next.ds]!.years.includes(state.y0) && data[next.ds]!.years.includes(state.y1);
    state.ind = next.id;
    state.group = "all";
    if (sameRange) fillGroups(); else resetPeriod();
    refresh();
  };

  $<HTMLSelectElement>("#f-group").onchange = (e) => { state.group = (e.target as HTMLSelectElement).value; refresh(); };
  $<HTMLSelectElement>("#f-y0").onchange = (e) => {
    state.y0 = +(e.target as HTMLSelectElement).value;
    if (state.y1 < state.y0) state.y1 = state.y0;
    fillYears(); refresh();
  };
  $<HTMLSelectElement>("#f-y1").onchange = (e) => {
    state.y1 = +(e.target as HTMLSelectElement).value;
    if (state.y0 > state.y1) state.y0 = state.y1;
    fillYears(); refresh();
  };
  document.querySelectorAll<HTMLButtonElement>("[data-level]").forEach((b) => {
    b.onclick = () => {
      state.level = b.dataset.level as Level;
      if (state.level === "uf" && state.sel.kind === "mun") selectArea("uf", muns[munIdx.get(state.sel.id)!].uf);
      refresh();
    };
  });
  $<HTMLInputElement>("#f-smooth").onchange = (e) => { state.smooth = (e.target as HTMLInputElement).checked; refresh(); };
  $<HTMLButtonElement>("#btn-br").onclick = () => {
    selectArea("br", "BR");
    map.fitBounds([[-74, -34], [-34.5, 5.5]], { padding: 12 });
  };

  const lastPop = pop.pop[String(pop.years[pop.years.length - 1])] ?? [];
  const items: SearchItem[] = [
    ...UF_SIGLAS.map((uf) => ({ kind: "uf" as const, id: uf, nome: UF_NAME[uf], uf, ufNome: UF_NAME[uf] })),
    ...muns.map((m, i) => ({ kind: "mun" as const, id: m.id, nome: m.nome, uf: m.uf, ufNome: UF_NAME[m.uf], pop: lastPop[i] })),
  ];
  search = setupSearch({
    input: $<HTMLInputElement>("#f-busca"),
    list: $<HTMLUListElement>("#busca-lista"),
    items,
    onPick: (it) => goTo(it.kind, it.id),
  });
}

/** Seleciona a área, troca para o nível certo e aproxima o mapa dela. */
function goTo(kind: Level, id: string) {
  if (kind === "mun" && state.level !== "mun") { state.level = "mun"; refresh(); }
  selectArea(kind, id);
  const b = bboxes[kind].get(id);
  if (b) {
    map.fitBounds([[b[0], b[1]], [b[2], b[3]]], {
      padding: 40, maxZoom: kind === "mun" ? 7.5 : 6, duration: 900,
    });
  }
  // em telas estreitas o painel fica abaixo do mapa
  if (window.matchMedia("(max-width: 960px)").matches) $("#map").scrollIntoView({ behavior: "smooth", block: "start" });
}

function bboxOf(g: GeoJSON.Geometry): BBox {
  const b: BBox = [180, 90, -180, -90];
  const walk = (c: unknown): void => {
    if (typeof (c as number[])[0] === "number") {
      const [x, y] = c as number[];
      if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y;
      if (x > b[2]) b[2] = x; if (y > b[3]) b[3] = y;
    } else (c as unknown[]).forEach(walk);
  };
  if ("coordinates" in g) walk(g.coordinates);
  return b;
}

function yearLabel(y: number): string {
  const d = ds();
  const cov = d.cobertura?.[String(y)];
  if (cov != null && cov < 0.99) return `${y} (parcial)`;
  if (d.preliminar?.includes(y)) return `${y} (preliminar)`;
  return String(y);
}

function resetPeriod() {
  const d = ds();
  const complete = d.years.filter((y) => (d.cobertura?.[String(y)] ?? 1) >= 0.99 && !d.preliminar?.includes(y));
  const last = complete.length ? complete[complete.length - 1] : d.years[d.years.length - 1];
  state.y1 = last;
  state.y0 = Math.max(d.years[0], last - 2); // padrão: últimos 3 anos completos
  fillGroups();
}

function fillGroups() {
  const g = $<HTMLSelectElement>("#f-group");
  const groups = indGroups();
  g.innerHTML = `<option value="all">${ind().todos}</option>` +
    groups.map((x) => `<option value="${x.id}">${x.label}${x.cid ? ` (${x.cid})` : ""}</option>`).join("");
  g.value = state.group;
  $("#l-group").textContent = ind().grupoLabel;
  fillYears();
}

function fillYears() {
  const d = ds();
  const opts = (sel: number) => d.years.map((y) =>
    `<option value="${y}" ${y === sel ? "selected" : ""}>${yearLabel(y)}</option>`).join("");
  $<HTMLSelectElement>("#f-y0").innerHTML = opts(state.y0);
  $<HTMLSelectElement>("#f-y1").innerHTML = opts(state.y1);
}

// ------------------------------------------------------------------ cálculo
function yearsInRange(): number[] {
  return ds().years.filter((y) => y >= state.y0 && y <= state.y1);
}

function countsFor(groups: string[], years: number[]): number[] {
  const d = ds();
  const out = new Array(muns.length).fill(0);
  for (const g of groups) for (const y of years) {
    const arr = d.counts[g]?.[String(y)];
    if (arr) for (let i = 0; i < arr.length; i++) out[i] += arr[i];
  }
  return out;
}

function popFor(years: number[]): number[] {
  const out = new Array(muns.length).fill(0);
  for (const y of years) {
    const arr = pop.pop[String(y)] ?? pop.pop[String(pop.years[pop.years.length - 1])];
    for (let i = 0; i < arr.length; i++) out[i] += arr[i];
  }
  return out;
}

function activeGroups(): string[] {
  return state.group === "all" ? indGroups().map((g) => g.id) : [state.group];
}

function compute() {
  const years = yearsInRange();
  const c = countsFor(activeGroups(), years);
  const p = popFor(years);
  const ufC: Record<string, number> = {}, ufP: Record<string, number> = {};
  muns.forEach((m, i) => { ufC[m.uf] = (ufC[m.uf] ?? 0) + c[i]; ufP[m.uf] = (ufP[m.uf] ?? 0) + p[i]; });
  const ufR: Record<string, number | null> = {};
  for (const uf of UF_SIGLAS) ufR[uf] = rate(ufC[uf] ?? 0, ufP[uf] ?? 0);
  const raw = c.map((x, i) => rate(x, p[i]));
  const eb = empiricalBayes(c, p, muns.map((m) => m.uf));
  const munRate = state.smooth ? eb : raw;
  const breaks = state.level === "uf"
    ? quantileBreaks(Object.values(ufR), 5)
    : quantileBreaks(munRate, 7);
  cur = {
    munCount: c, munPop: p, munRate, munRaw: raw, ufCount: ufC, ufPop: ufP, ufRate: ufR,
    brCount: c.reduce((a, b) => a + b, 0), brPop: p.reduce((a, b) => a + b, 0), breaks,
  };
}

// ------------------------------------------------------------------ mapa
function ramp(): string[] {
  const cs = getComputedStyle(document.documentElement);
  return Array.from({ length: 7 }, (_, i) => cs.getPropertyValue(`--seq-${i + 1}`).trim());
}
function cssVar(n: string) { return getComputedStyle(document.documentElement).getPropertyValue(n).trim(); }

function rampFor(n: number): string[] {
  // escolhe n passos espalhados do degradê de 7
  const r = ramp();
  if (n >= 7) return r;
  return Array.from({ length: n }, (_, i) => r[Math.round((i * 6) / Math.max(n - 1, 1))]);
}

function buildMap(munTopo: Topology, ufTopo: Topology) {
  const munGeo = feature(munTopo, munTopo.objects[Object.keys(munTopo.objects)[0]]) as unknown as GeoJSON.FeatureCollection;
  const ufGeo = feature(ufTopo, ufTopo.objects[Object.keys(ufTopo.objects)[0]]) as unknown as GeoJSON.FeatureCollection;
  munGeo.features.forEach((f) => { f.properties = { id: String(f.properties!.codarea).slice(0, 6) }; });
  ufGeo.features.forEach((f) => { f.properties = { id: UF_BY_CODE[String(f.properties!.codarea)]?.[0] ?? "" }; });
  for (const [kind, geo] of [["mun", munGeo], ["uf", ufGeo]] as const) {
    geo.features.forEach((f) => bboxes[kind].set(String(f.properties!.id), bboxOf(f.geometry)));
  }

  map = new maplibregl.Map({
    container: "map",
    style: {
      version: 8,
      sources: {
        mun: { type: "geojson", data: munGeo, promoteId: "id" },
        uf: { type: "geojson", data: ufGeo, promoteId: "id" },
      },
      layers: [
        { id: "bg", type: "background", paint: { "background-color": cssVar("--surface-1") } },
        {
          id: "mun-fill", type: "fill", source: "mun",
          paint: { "fill-color": ["coalesce", ["feature-state", "cor"], cssVar("--nodata")] },
        },
        {
          id: "mun-line", type: "line", source: "mun",
          paint: { "line-color": cssVar("--surface-1"), "line-width": ["interpolate", ["linear"], ["zoom"], 3, 0.1, 7, 0.8] },
        },
        {
          id: "uf-fill", type: "fill", source: "uf",
          paint: { "fill-color": ["coalesce", ["feature-state", "cor"], cssVar("--nodata")] },
        },
        { id: "uf-line", type: "line", source: "uf", paint: { "line-color": cssVar("--border-strong"), "line-width": 0.9 } },
        {
          id: "hover-mun", type: "line", source: "mun",
          paint: {
            "line-color": cssVar("--text-primary"),
            "line-width": ["case", ["boolean", ["feature-state", "sel"], false], 2.5,
              ["boolean", ["feature-state", "hover"], false], 1.5, 0],
          },
        },
        {
          id: "hover-uf", type: "line", source: "uf",
          paint: {
            "line-color": cssVar("--text-primary"),
            "line-width": ["case", ["boolean", ["feature-state", "sel"], false], 2.5,
              ["boolean", ["feature-state", "hover"], false], 1.5, 0],
          },
        },
      ],
    },
    bounds: [[-74, -34], [-34.5, 5.5]],
    fitBoundsOptions: { padding: 12 },
    attributionControl: { compact: true, customAttribution: "Malhas: IBGE · Dados: DATASUS/MS" },
    dragRotate: false,
    pitchWithRotate: false,
  });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  map.touchZoomRotate.disableRotation();

  const tip = $("#tooltip");
  let hovered: { src: string; id: string } | null = null;
  const clearHover = () => {
    if (hovered) map.setFeatureState({ source: hovered.src, id: hovered.id }, { hover: false });
    hovered = null;
  };
  map.on("mousemove", (e) => {
    const layer = state.level === "uf" ? "uf-fill" : "mun-fill";
    const f = map.queryRenderedFeatures(e.point, { layers: [layer] })[0] as MapGeoJSONFeature | undefined;
    clearHover();
    if (!f) { tip.hidden = true; map.getCanvas().style.cursor = ""; return; }
    const src = state.level;
    const id = String(f.properties.id);
    hovered = { src, id };
    map.setFeatureState({ source: src, id }, { hover: true });
    map.getCanvas().style.cursor = "pointer";
    tip.innerHTML = tooltipHtml(src, id);
    tip.hidden = false;
    const { x, y } = e.point;
    const w = map.getContainer().clientWidth;
    tip.style.left = `${Math.min(x + 14, w - 250)}px`;
    tip.style.top = `${y + 14}px`;
  });
  map.on("mouseout", () => { clearHover(); tip.hidden = true; });
  map.on("click", (e) => {
    const layer = state.level === "uf" ? "uf-fill" : "mun-fill";
    const f = map.queryRenderedFeatures(e.point, { layers: [layer] })[0];
    if (f) selectArea(state.level, String(f.properties.id));
  });
  map.on("load", () => refresh());
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    map.setPaintProperty("bg", "background-color", cssVar("--surface-1"));
    map.setPaintProperty("mun-line", "line-color", cssVar("--surface-1"));
    map.setPaintProperty("uf-line", "line-color", cssVar("--border-strong"));
    map.setPaintProperty("hover-mun", "line-color", cssVar("--text-primary"));
    map.setPaintProperty("hover-uf", "line-color", cssVar("--text-primary"));
    refresh();
  });
}

function tooltipHtml(level: Level, id: string): string {
  const ev = ind().evento;
  if (level === "uf") {
    return `<strong>${UF_NAME[id]}</strong>
      <div class="tt-row"><span>Taxa</span><b>${fmtRate(cur.ufRate[id])}</b></div>
      <div class="tt-row"><span>${cap(ev)}</span><b>${fmt.format(cur.ufCount[id] ?? 0)}</b></div>`;
  }
  const i = munIdx.get(id);
  if (i == null) return "";
  const m = muns[i];
  return `<strong>${m.nome} — ${m.uf}</strong>
    <div class="tt-row"><span>Taxa${state.smooth ? " suavizada" : ""}</span><b>${fmtRate(cur.munRate[i])}</b></div>
    ${state.smooth ? `<div class="tt-row"><span>Taxa bruta</span><b>${fmtRate(cur.munRaw[i])}</b></div>` : ""}
    <div class="tt-row"><span>${cap(ev)}</span><b>${fmt.format(cur.munCount[i])}</b></div>`;
}

function paintMap() {
  const n = cur.breaks.length + 1;
  const colors = rampFor(n);
  const showMun = state.level === "mun";
  map.setLayoutProperty("mun-fill", "visibility", showMun ? "visible" : "none");
  map.setLayoutProperty("mun-line", "visibility", showMun ? "visible" : "none");
  map.setLayoutProperty("uf-fill", "visibility", showMun ? "none" : "visible");
  if (showMun) {
    muns.forEach((m, i) => {
      const c = classOf(cur.munRate[i], cur.breaks);
      map.setFeatureState({ source: "mun", id: m.id }, { cor: c < 0 ? null : colors[c] });
    });
  } else {
    for (const uf of UF_SIGLAS) {
      const c = classOf(cur.ufRate[uf], cur.breaks);
      map.setFeatureState({ source: "uf", id: uf }, { cor: c < 0 ? null : colors[c] });
    }
  }
  // legenda
  const lab = (i: number) => {
    const lo = i === 0 ? 0 : cur.breaks[i - 1];
    const hi = cur.breaks[i];
    return hi == null ? `${fmtRate(lo)} ou mais` : `${fmtRate(lo)} a ${fmtRate(hi)}`;
  };
  $("#legend").innerHTML =
    `<div class="legend-title">Taxa por 100 mil hab./ano${showMun && state.smooth ? " (suavizada)" : ""}</div>` +
    colors.map((c, i) => `<div class="legend-row"><span class="sw" style="background:${c}"></span>${lab(i)}</div>`).join("") +
    `<div class="legend-row"><span class="sw sw-nd"></span>Sem dados</div>`;
}

// ------------------------------------------------------------------ seleção e painel
function selectArea(kind: "br" | Level, id: string) {
  for (const src of ["uf", "mun"] as const) {
    if (state.sel.kind === src) map.setFeatureState({ source: src, id: state.sel.id }, { sel: false });
  }
  state.sel = { kind, id };
  if (kind !== "br") map.setFeatureState({ source: kind, id }, { sel: true });
  if (search) {
    if (kind === "mun") { const m = muns[munIdx.get(id)!]; search.show(`${m.nome} – ${m.uf}`); }
    else search.show(kind === "uf" ? UF_NAME[id] : "");
  }
  renderPanel();
}

function selFilter(): (m: Mun) => boolean {
  if (state.sel.kind === "uf") return (m) => m.uf === state.sel.id;
  if (state.sel.kind === "mun") return (m) => m.id === state.sel.id;
  return () => true;
}

function sumSel(arr: number[]): number {
  const f = selFilter();
  let s = 0;
  muns.forEach((m, i) => { if (f(m)) s += arr[i]; });
  return s;
}

function renderPanel() {
  const d = ds();
  const info = ind();
  const sel = state.sel;
  let name = "Brasil", sub = "Todos os estados";
  if (sel.kind === "uf") { name = UF_NAME[sel.id]; sub = "Estado"; }
  if (sel.kind === "mun") { const m = muns[munIdx.get(sel.id)!]; name = m.nome; sub = `Município · ${UF_NAME[m.uf]}`; }
  const years = yearsInRange();
  const count = sumSel(cur.munCount);
  const popY = sumSel(cur.munPop);
  const raw = rate(count, popY);
  let headline = raw;
  let note = "";
  if (sel.kind === "mun" && state.smooth) {
    const i = munIdx.get(sel.id)!;
    headline = cur.munRate[i];
    note = `Taxa bruta: ${fmtRate(raw)}. A taxa suavizada aproxima municípios pequenos da média do estado para reduzir oscilações aleatórias.`;
  }
  const period = years.length > 1 ? `${years[0]}–${years[years.length - 1]}` : `${years[0]}`;
  const groupLabel = state.group === "all" ? info.todos : d.groups.find((g) => g.id === state.group)!.label;

  $("#p-sub").textContent = sub;
  $("#p-name").textContent = name;
  $("#btn-br").hidden = sel.kind === "br";
  $("#p-what").textContent = `${groupLabel} · ${period}`;
  $("#p-rate").textContent = fmtRate(headline);
  $("#p-count").textContent =
    `${fmt.format(count)} ${info.evento} no período · população média ${fmt.format(Math.round(popY / Math.max(years.length, 1)))}`;
  $("#p-note").textContent = note;
  $("#p-note").hidden = !note;

  // série anual
  const groups = activeGroups();
  const series = d.years.map((y) => {
    const c = sumSel(countsFor(groups, [y]));
    const p = sumSel(popFor([y]));
    const partial = (d.cobertura?.[String(y)] ?? 1) < 0.99 || !!d.preliminar?.includes(y);
    return { x: y, y: rate(c, p), partial, inRange: y >= state.y0 && y <= state.y1, n: c };
  });
  lineChart($("#c-series"), series, info.evento);

  // composição por grupo
  const comp = indGroups().map((g) => {
    const c = sumSel(countsFor([g.id], years));
    return { label: g.label, value: rate(c, popY) ?? 0, n: c, active: state.group === "all" || state.group === g.id };
  }).sort((a, b) => b.value - a.value);
  $("#t-comp").textContent = info.compTitulo;
  barList($("#c-comp"), comp, info.evento);

  // sexo e idade (apenas Brasil e UF)
  const bd = sel.kind === "mun" ? null : d.breakdown[sel.kind === "br" ? "BR" : sel.id];
  const box = $("#c-demo");
  if (!bd) {
    box.innerHTML = `<p class="muted">A distribuição por sexo e idade está disponível para o Brasil e para os estados.</p>`;
  } else {
    const sx = [0, 0, 0], fx = [0, 0, 0, 0, 0, 0];
    for (const y of years) for (const g of groups) {
      const b = bd[String(y)]?.[g];
      if (!b) continue;
      b.sexo.forEach((v, i) => (sx[i] += v));
      b.faixa.forEach((v, i) => (fx[i] += v));
    }
    box.innerHTML = `<h4>Por sexo</h4><div id="c-sex"></div><h4>Por faixa etária</h4><div id="c-age"></div>`;
    shareBars($("#c-sex"), SEXOS.map((l, i) => ({ label: l, n: sx[i] })).filter((x) => x.label !== "Ignorado" || x.n > 0));
    shareBars($("#c-age"), FAIXAS.map((l, i) => ({ label: l, n: fx[i] })).filter((x) => x.label !== "Ignorada" || x.n > 0));
  }
  renderRede();
  renderRanking();
}

// ------------------------------------------------------------------ rede: fluxo e tipo de leito
async function renderRede() {
  const wrap = $("#rede-wrap");
  if (!ind().rede || !available.has("sih_rede" as DatasetId)) { wrap.hidden = true; return; }
  if (rede === undefined) {
    rede = null; // evita carregar duas vezes
    rede = await getJSON<Rede>("sih_rede.json");
    if (!rede) { wrap.hidden = true; return; }
  }
  if (!rede) return;
  wrap.hidden = false;
  const years = yearsInRange().filter((y) => rede!.years.includes(y));
  const f = selFilter();
  const inSel = muns.map(f);

  // total de internações de moradores (= soma dos tipos de leito)
  let total = 0;
  const leito = rede.leito.groups.map((g) => {
    let n = 0;
    for (const y of years) {
      const arr = rede!.leito.counts[g.id]?.[String(y)];
      if (arr) for (let i = 0; i < arr.length; i++) if (inSel[i]) n += arr[i];
    }
    total += n;
    return { label: g.label, n };
  });
  shareBars($("#c-leito"), leito.filter((r) => r.n > 0 || r.label.startsWith("Leito")));

  // fluxo: pares residência -> município da internação (só quando diferentes)
  const sel = state.sel;
  let foraMun = 0, foraUf = 0, recebidas = 0;
  const destinos = new Map<number, number>();
  const selIdx = sel.kind === "mun" ? munIdx.get(sel.id)! : -1;
  for (const y of years) {
    const t = rede.fluxo[String(y)];
    if (!t) continue;
    for (let k = 0; k < t.length; k += 3) {
      const r = t[k], m = t[k + 1], n = t[k + 2];
      if (inSel[r]) {
        foraMun += n;
        if (muns[r].uf !== muns[m].uf) foraUf += n;
        if (selIdx >= 0) destinos.set(m, (destinos.get(m) ?? 0) + n);
      }
      if (m === selIdx) recebidas += n;
    }
  }
  const pct = (x: number) => `${total ? Math.round((x / total) * 100) : 0}%`;
  const head = $("#fluxo-head"), note = $("#fluxo-note");
  if (!total) {
    head.textContent = "Nenhuma internação de moradores no período.";
    $("#c-fluxo").innerHTML = ""; note.textContent = "";
    return;
  }
  if (sel.kind === "mun") {
    head.innerHTML = `<b>${pct(foraMun)}</b> das internações de moradores foram em outro município.`;
    const top = [...destinos.entries()].sort((a, b) => b[1] - a[1]);
    const rows = [{ label: "No próprio município", n: total - foraMun }];
    top.slice(0, 4).forEach(([m, n]) => rows.push({ label: `${muns[m].nome} (${muns[m].uf})`, n }));
    const resto = top.slice(4).reduce((a, [, n]) => a + n, 0);
    if (resto) rows.push({ label: `Outros ${top.length - 4} municípios`, n: resto });
    shareBars($("#c-fluxo"), rows);
    note.textContent = recebidas
      ? `O município também recebeu ${fmt.format(recebidas)} internações de moradores de outros municípios.`
      : "";
  } else {
    head.innerHTML = `<b>${pct(foraMun)}</b> das internações foram fora do município de residência` +
      ` e <b>${pct(foraUf)}</b> fora do estado.`;
    shareBars($("#c-fluxo"), [
      { label: "No município de residência", n: total - foraMun },
      { label: "Em outro município do mesmo estado", n: foraMun - foraUf },
      { label: "Em outro estado", n: foraUf },
    ]);
    note.textContent = "";
  }
}

function renderRanking() {
  const rows: { id: string; label: string; v: number | null; n: number }[] = [];
  let title: string;
  if (state.level === "uf") {
    title = "Estados com as maiores taxas";
    for (const uf of UF_SIGLAS) rows.push({ id: uf, label: UF_NAME[uf], v: cur.ufRate[uf], n: cur.ufCount[uf] ?? 0 });
  } else {
    const years = yearsInRange().length || 1;
    const scope = state.sel.kind === "uf" ? state.sel.id : state.sel.kind === "mun" ? muns[munIdx.get(state.sel.id)!].uf : null;
    title = `Municípios com as maiores taxas${scope ? ` — ${UF_NAME[scope]}` : ""}`;
    muns.forEach((m, i) => {
      if (scope && m.uf !== scope) return;
      if (cur.munPop[i] / years < MIN_POP_RANKING) return;
      rows.push({ id: m.id, label: `${m.nome} (${m.uf})`, v: cur.munRate[i], n: cur.munCount[i] });
    });
  }
  rows.sort((a, b) => (b.v ?? -1) - (a.v ?? -1));
  $("#t-rank").textContent = title;
  $("#rank-note").textContent = state.level === "mun"
    ? `Apenas municípios com ${fmt.format(MIN_POP_RANKING)} habitantes ou mais.` : "";
  const top = rows.slice(0, 10);
  $("#rank").innerHTML = top.map((r, k) =>
    `<li><button data-id="${r.id}"><span class="rk">${k + 1}</span><span class="rn">${r.label}</span>` +
    `<span class="rv">${fmtRate(r.v)}</span></button></li>`).join("");
  $("#rank").querySelectorAll<HTMLButtonElement>("button").forEach((b) => {
    b.onclick = () => selectArea(state.level, b.dataset.id!);
  });
}

function refresh() {
  if (!map || !map.isStyleLoaded()) return;
  document.querySelectorAll<HTMLButtonElement>("[data-level]").forEach((b) =>
    b.setAttribute("aria-pressed", String(b.dataset.level === state.level)));
  $<HTMLLabelElement>("#smooth-wrap").hidden = state.level !== "mun";
  $("#map-title").textContent = ind().titulo;
  $("#source-note").textContent = `Fonte: ${ind().fonte}. População: IBGE.`;
  compute();
  paintMap();
  renderPanel();
}

function cap(s: string) { return s[0].toUpperCase() + s.slice(1); }

init().catch((e) => {
  console.error(e);
  $("#empty").hidden = false;
  $("#empty").querySelector("p")!.textContent = "Não foi possível carregar os dados. Tente recarregar a página.";
});
