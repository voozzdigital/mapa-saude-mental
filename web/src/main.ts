import maplibregl, { type MapGeoJSONFeature } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { feature } from "topojson-client";
import type { Topology } from "topojson-specification";
import "./style.css";
import { classOf, empiricalBayes, fmt, fmtRate, quantileBreaks, rate, spearman, tercilOf, tercis } from "./stats";
import { multiLine, scatter, type SPt } from "./scatter";
import { barList, lineChart, shareBars } from "./charts";
import { setupSearch, type SearchItem } from "./search";

// ------------------------------------------------------------------ tipos
type Group = { id: string; label: string; cid?: string; peso?: number };
type UfCounts = Record<string, Record<string, Record<string, number>>>; // grupo -> ano -> código UF -> n
type Breakdown = Record<string, Record<string, Record<string, { sexo: number[]; faixa: number[] }>>>;
type SourceData = {
  years: number[];
  groups: Group[];
  counts: Record<string, Record<string, number[]>>;
  cobertura?: Record<string, number>;
  preliminar?: number[];
  breakdown?: Breakdown;
  competencia?: Record<string, string>; // CNES: competência do retrato de cada ano
  ufCounts?: UfCounts;                  // totais por UF sem dupla contagem (profissionais)
};
type CnesSet = { groups: Group[]; counts: Record<string, Record<string, number[]>>; uf?: UfCounts };
type Cnes = {
  years: number[]; competencia: Record<string, string>;
  sets: { caps: CnesSet; residencial: CnesSet; leitos: CnesSet; prof: CnesSet };
};
type Mun = { id: string; nome: string; uf: string };
type DatasetId = "contexto" | "sih" | "sim" | "sih_lesao" | "sim_tm" | "sinan_viol" | "sinan_iexo" | "raas_pac" | "raas_atend"
  | "cnes_caps" | "cnes_leitos" | "cnes_prof";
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
const UF_CODE_OF: Record<string, string> = Object.fromEntries(Object.entries(UF_BY_CODE).map(([c, [s]]) => [s, c]));
const UF_SIGLAS = Object.values(UF_BY_CODE).map((u) => u[0]);

// Catálogo de indicadores: cada um é um recorte (grupos) de um conjunto de dados.
type Indicator = {
  id: string; ds: DatasetId; tipo: (typeof TIPOS)[number];
  titulo: string; evento: string; todos: string; fonte: string;
  grupoLabel: string; compTitulo: string;
  grupos?: string[];   // subconjunto dos grupos do conjunto de dados (padrão: todos)
  rede?: boolean;      // mostra "onde foram internados" e "tipo de leito"
  estoque?: boolean;   // retrato num momento (CNES): um ano por vez, taxa sem "/ano", sem suavização
  funil?: boolean;     // mostra notificação (SINAN) → internação (SIH) → óbito (SIM)
  media?: boolean;     // valor anual é média mensal (pessoas acompanhadas): taxa sem "/ano"
  cuidado?: boolean;   // mostra atendimentos nos CAPS × internações
  pesquisa?: boolean;  // estimativa amostral (PNS) só por estado: percentual, um ano, sem municípios
};
const TIPOS = ["Atendimentos nos CAPS", "Internações", "Óbitos", "Notificações", "Rede de atenção (estoque)",
  "Pesquisa Nacional de Saúde (só estados)"] as const;
const FONTE_SIH = "SIH/SUS — internações pagas pelo SUS, por município de residência";
const FONTE_SIM = "SIM — óbitos por município de residência";
const FONTE_RAAS = "SIA/SUS — RAAS psicossocial (CAPS e unidades de acolhimento), por município de residência";
const FONTE_PNS = "IBGE, Pesquisa Nacional de Saúde (PNS), estimativa amostral por estado com intervalo de confiança de 95%";
const FONTE_SINAN = "SINAN — notificações por município de residência";
const FONTE_CNES = "CNES — Cadastro Nacional de Estabelecimentos de Saúde, retrato de dezembro de cada ano (ou da competência mais recente)";
const CAPS_TIPOS = ["caps_i", "caps_ii", "caps_iii", "caps_inf", "caps_ad", "caps_ad3"];
const INDICATORS: Indicator[] = [
  {
    id: "caps_pessoas", ds: "raas_pac", tipo: "Atendimentos nos CAPS", media: true, cuidado: true,
    titulo: "Pessoas acompanhadas nos CAPS", evento: "pessoas por mês",
    todos: "Todos os diagnósticos",
    fonte: `${FONTE_RAAS}. Média mensal de pessoas distintas com algum registro no mês`,
    grupoLabel: "Diagnóstico", compTitulo: "Taxa por diagnóstico principal",
  },
  {
    id: "caps_atend", ds: "raas_atend", tipo: "Atendimentos nos CAPS", cuidado: true,
    titulo: "Atendimentos nos CAPS", evento: "atendimentos",
    todos: "Todos os diagnósticos",
    fonte: `${FONTE_RAAS}. Quantidade aprovada de procedimentos`,
    grupoLabel: "Diagnóstico", compTitulo: "Taxa por diagnóstico principal",
  },
  {
    id: "int_tm", ds: "sih", tipo: "Internações", rede: true, cuidado: true,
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
    id: "int_lesao", ds: "sih_lesao", tipo: "Internações", funil: true,
    titulo: "Internações por lesão autoprovocada", evento: "internações",
    todos: "Todos os meios (CID X60–X84, Y87.0)",
    fonte: `${FONTE_SIH}, com lesão autoprovocada intencionalmente em qualquer diagnóstico`,
    grupoLabel: "Meio", compTitulo: "Taxa por meio utilizado",
  },
  {
    id: "obito_suic", ds: "sim", tipo: "Óbitos", funil: true,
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
  {
    id: "not_autoprov", ds: "sinan_viol", tipo: "Notificações", funil: true,
    titulo: "Notificações de lesão autoprovocada", evento: "notificações",
    todos: "Todos os meios",
    fonte: `${FONTE_SINAN}: violência autoprovocada (tentativas de suicídio e autolesão)`,
    grupoLabel: "Meio", compTitulo: "Taxa por meio utilizado",
  },
  {
    id: "not_iexo", ds: "sinan_iexo", tipo: "Notificações", funil: true,
    titulo: "Intoxicações com intenção suicida", evento: "notificações",
    todos: "Todos os agentes tóxicos",
    fonte: `${FONTE_SINAN}: intoxicação exógena com circunstância "tentativa de suicídio"`,
    grupoLabel: "Agente tóxico", compTitulo: "Taxa por agente tóxico",
  },
  {
    id: "rede_caps", ds: "cnes_caps", tipo: "Rede de atenção (estoque)", estoque: true, grupos: CAPS_TIPOS,
    titulo: "Cobertura de CAPS", evento: "CAPS (ponderado)",
    todos: "Todos os CAPS habilitados (ponderado por tipo)",
    fonte: `${FONTE_CNES}. Centros de Atenção Psicossocial habilitados, com peso por tipo (CAPS I = 0,5; II, infantil e AD = 1; III e AD III/IV = 1,5)`,
    grupoLabel: "Tipo de CAPS", compTitulo: "Indicador por tipo de CAPS",
  },
  {
    id: "rede_leitos", ds: "cnes_leitos", tipo: "Rede de atenção (estoque)", estoque: true,
    titulo: "Leitos de saúde mental no SUS", evento: "leitos SUS",
    todos: "Todos os leitos de saúde mental",
    fonte: `${FONTE_CNES}. Leitos SUS de psiquiatria, de saúde mental em hospital geral e de hospital-dia, no município do hospital`,
    grupoLabel: "Tipo de leito", compTitulo: "Leitos por tipo",
  },
  {
    id: "rede_psiq", ds: "cnes_prof", tipo: "Rede de atenção (estoque)", estoque: true, grupos: ["psiquiatra"],
    titulo: "Psiquiatras que atendem pelo SUS", evento: "psiquiatras",
    todos: "Psiquiatras (CBO 225133)",
    fonte: `${FONTE_CNES}. Profissionais com vínculo que atende ao SUS, contados uma vez em cada município onde trabalham`,
    grupoLabel: "Ocupação", compTitulo: "Profissionais por ocupação",
  },
  {
    id: "rede_psic", ds: "cnes_prof", tipo: "Rede de atenção (estoque)", estoque: true, grupos: ["psicologo"],
    titulo: "Psicólogos que atendem pelo SUS", evento: "psicólogos",
    todos: "Psicólogos (CBO família 2515)",
    fonte: `${FONTE_CNES}. Profissionais com vínculo que atende ao SUS, contados uma vez em cada município onde trabalham`,
    grupoLabel: "Ocupação", compTitulo: "Profissionais por ocupação",
  },
  ...([
    ["pns_dep", "Depressão diagnosticada (PNS)"],
    ["pns_dep_assist", "Depressão: assistência médica (PNS)"],
    ["pns_dep_psico", "Depressão: psicoterapia (PNS)"],
    ["pns_dep_med", "Depressão: uso de medicamento (PNS)"],
    ["pns_dep_limit", "Depressão: limitação intensa (PNS)"],
  ] as const).map(([id, titulo]): Indicator => ({
    id, ds: "contexto", tipo: "Pesquisa Nacional de Saúde (só estados)", pesquisa: true,
    titulo, evento: "", todos: "Total", fonte: FONTE_PNS,
    grupoLabel: "Recorte", compTitulo: "Por sexo",
  })),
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
  cross: "",                 // indicador cruzado (mapa bivariado e dispersão); "" = nenhum
  porte: 0,                  // população mínima dos municípios na dispersão
  compare: [] as string[],   // áreas comparadas: "mun:355030", "uf:SP" (até 4)
};
const MAX_COMPARE = 4;
const CMP_COLORS = ["--series-1", "--series-2", "--series-3", "--series-4"];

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

let cnes: Cnes | null = null;
const MESES = ["jan.", "fev.", "mar.", "abr.", "maio", "jun.", "jul.", "ago.", "set.", "out.", "nov.", "dez."];

/** cnes.json traz listas esparsas [município, n, ...]; o site usa vetores densos. */
async function loadCnes(): Promise<boolean> {
  const c = await getJSON<Cnes>("cnes.json");
  if (!c) return false;
  cnes = c;
  const mk = (set: CnesSet, weighted: boolean): SourceData => {
    const counts: SourceData["counts"] = {};
    for (const g of set.groups) {
      counts[g.id] = {};
      const w = weighted ? (g.peso ?? 0) : 1;
      for (const y of c.years) {
        const a = new Array(muns.length).fill(0);
        const sp = set.counts[g.id]?.[String(y)] ?? [];
        for (let k = 0; k < sp.length; k += 2) a[sp[k]] += sp[k + 1] * w;
        counts[g.id][String(y)] = a;
      }
    }
    return { years: c.years, groups: set.groups, counts, competencia: c.competencia, ufCounts: set.uf };
  };
  data.cnes_caps = mk(c.sets.caps, true);
  data.cnes_leitos = mk(c.sets.leitos, false);
  data.cnes_prof = mk(c.sets.prof, false);
  return true;
}

// ------------------------------------------------------------------ contexto por estado (PNS)
type CtxInd = {
  id: string; titulo: string; denominador: string; descricao: string; nota?: string; anos: number[];
  valores: Record<string, Record<string, (number | null)[]>>; // ano -> BR | UF | c<mun> -> [p, li, ls, cv]
  sexo: Record<string, Record<string, { F?: number | null; M?: number | null }>>;
};
const CTX = new Map<string, CtxInd>();
async function loadContexto(): Promise<boolean> {
  const c = await getJSON<{ indicadores: CtxInd[] }>("contexto.json");
  if (!c) return false;
  c.indicadores.forEach((i) => CTX.set(i.id, i));
  const years = [...new Set(c.indicadores.flatMap((i) => i.anos))].sort();
  data.contexto = { years, groups: [], counts: {} };
  return true;
}
type CtxVal = { p: number; li: number | null; ls: number | null; cv: number | null; area: string; capital: boolean; doEstado: boolean };
/** Valor da PNS para uma área: Brasil, UF, capital (estimativa própria) ou, para outro
 * município, o do seu estado (marcado como tal) quando estadoParaMun = true. */
function ctxValue(indId: string, year: number, kind: "br" | Level, id: string, estadoParaMun = true): CtxVal | null {
  const v = CTX.get(indId)?.valores[String(year)];
  if (!v) return null;
  const mk = (k: string, capital = false, doEstado = false): CtxVal | null => {
    const r = v[k];
    return r && r[0] != null ? { p: r[0], li: r[1], ls: r[2], cv: r[3], area: k, capital, doEstado } : null;
  };
  if (kind === "br") return mk("BR");
  if (kind === "uf") return mk(id);
  const capital = mk("c" + id, true);
  if (capital) return capital;
  return estadoParaMun ? mk(muns[munIdx.get(id)!].uf, false, true) : null;
}
const umAno = (i: Indicator = ind()) => !!i.estoque || !!i.pesquisa;

async function ensureData(id: DatasetId): Promise<boolean> {
  if (!data[id] && id === "contexto") return loadContexto();
  if (!data[id] && id.startsWith("cnes_")) return loadCnes();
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
  // contexto (PNS) é carregado só quando usado
  if (available.has("cnes" as DatasetId)) (["cnes_caps", "cnes_leitos", "cnes_prof"] as const).forEach((x) => available.add(x));
  if (m) { muns = m; munIdx = new Map(muns.map((x, i) => [x.id, i])); }
  // indicador inicial: o padrão, ou o primeiro disponível
  const first = INDICATORS.find((i) => available.has(i.ds));
  if (first && !available.has(ind().ds)) state.ind = first.id;
  const ok = first ? await ensureData(ind().ds) : false;
  if (!m || !p || !munTopo || !ufTopo || !ok) {
    $("#empty").hidden = false;
    $("#app").hidden = true;
    return;
  }
  pop = p;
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
  src.innerHTML = TIPOS.map((t) => {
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
    const sameRange = data[next.ds]!.years.includes(state.y0) && data[next.ds]!.years.includes(state.y1)
      && umAno(next) === umAno();
    state.ind = next.id;
    state.group = "all";
    if (state.cross === next.id) state.cross = "";
    fillCross();
    if (sameRange) fillGroups(); else resetPeriod();
    refresh();
  };

  fillCross();
  const cr = $<HTMLSelectElement>("#f-cross");
  cr.onchange = async () => {
    const id = cr.value;
    if (id) {
      cr.disabled = true;
      const ok = await ensureData(IND_BY_ID.get(id)!.ds);
      cr.disabled = false;
      if (!ok) { cr.value = state.cross; return; }
    }
    state.cross = id;
    refresh();
  };
  $<HTMLSelectElement>("#f-porte").onchange = (e) => { state.porte = +(e.target as HTMLSelectElement).value; renderCross(); };
  $<HTMLButtonElement>("#btn-csv").onclick = exportCsv;
  $<HTMLButtonElement>("#btn-cmp").onclick = () => {
    const key = `${state.sel.kind}:${state.sel.id}`;
    if (state.sel.kind === "br" || state.compare.includes(key) || state.compare.length >= MAX_COMPARE) return;
    state.compare.push(key);
    renderPanel();
    $("#compare-wrap").scrollIntoView({ behavior: "smooth", block: "nearest" });
  };

  $<HTMLSelectElement>("#f-group").onchange = (e) => { state.group = (e.target as HTMLSelectElement).value; refresh(); };
  $<HTMLSelectElement>("#f-y0").onchange = (e) => {
    state.y0 = +(e.target as HTMLSelectElement).value;
    if (state.y1 < state.y0) state.y1 = state.y0;
    fillYears(); refresh();
  };
  $<HTMLSelectElement>("#f-y1").onchange = (e) => {
    state.y1 = +(e.target as HTMLSelectElement).value;
    if (state.y0 > state.y1 || umAno()) state.y0 = state.y1;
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
  const comp = d.competencia?.[String(y)];
  if (comp && !comp.startsWith("12/")) return `${y} (${MESES[+comp.slice(0, 2) - 1]})`;
  const cov = d.cobertura?.[String(y)];
  if (cov != null && cov < 0.99) return `${y} (parcial)`;
  if (d.preliminar?.includes(y)) return `${y} (preliminar)`;
  return String(y);
}

function resetPeriod() {
  const d = ds();
  const complete = d.years.filter((y) => (d.cobertura?.[String(y)] ?? 1) >= 0.99 && !d.preliminar?.includes(y));
  const last = complete.length ? complete[complete.length - 1] : d.years[d.years.length - 1];
  state.y1 = umAno() ? d.years[d.years.length - 1] : last;
  // padrão: últimos 3 anos completos; estoque e pesquisa: o retrato mais recente
  state.y0 = umAno() ? state.y1 : Math.max(d.years[0], last - 2);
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

/** Contagem da área selecionada; para UF e Brasil usa os totais sem dupla contagem, se houver. */
function selCount(groups: string[], years: number[]): number {
  const d = ds();
  const sel = state.sel;
  if (d.ufCounts && sel.kind !== "mun") {
    let s = 0;
    for (const g of groups) for (const y of years) {
      for (const [code, n] of Object.entries(d.ufCounts[g]?.[String(y)] ?? {})) {
        if (sel.kind === "br" || UF_BY_CODE[code]?.[0] === sel.id) s += n;
      }
    }
    return s;
  }
  return sumSel(countsFor(groups, years));
}

const smoothOn = () => state.smooth && !umAno();

function activeGroups(): string[] {
  return state.group === "all" ? indGroups().map((g) => g.id) : [state.group];
}

function computePesquisa() {
  const y = state.y1;
  const years = [y];
  const p = popFor(years);
  const ufR: Record<string, number | null> = {}, ufP: Record<string, number> = {};
  muns.forEach((m, i) => { ufP[m.uf] = (ufP[m.uf] ?? 0) + p[i]; });
  for (const uf of UF_SIGLAS) ufR[uf] = ctxValue(state.ind, y, "uf", uf)?.p ?? null;
  const nul = new Array(muns.length).fill(null);
  cur = {
    munCount: new Array(muns.length).fill(0), munPop: p, munRate: nul, munRaw: nul,
    ufCount: {}, ufPop: ufP, ufRate: ufR, brCount: 0, brPop: p.reduce((a, b) => a + b, 0),
    breaks: quantileBreaks(Object.values(ufR), 5),
  };
  crossVec = crossOn() ? vectorsFor(crossInd()!) : null;
}

function compute() {
  if (ind().pesquisa) { computePesquisa(); return; }
  const years = yearsInRange();
  const c = countsFor(activeGroups(), years);
  const p = popFor(years);
  const ufC: Record<string, number> = {}, ufP: Record<string, number> = {};
  muns.forEach((m, i) => { ufC[m.uf] = (ufC[m.uf] ?? 0) + c[i]; ufP[m.uf] = (ufP[m.uf] ?? 0) + p[i]; });
  const uc = ds().ufCounts;
  if (uc) {
    for (const uf of UF_SIGLAS) ufC[uf] = 0;
    for (const g of activeGroups()) for (const y of years) {
      for (const [code, n] of Object.entries(uc[g]?.[String(y)] ?? {})) {
        const uf = UF_BY_CODE[code]?.[0];
        if (uf) ufC[uf] += n;
      }
    }
  }
  const ufR: Record<string, number | null> = {};
  for (const uf of UF_SIGLAS) ufR[uf] = rate(ufC[uf] ?? 0, ufP[uf] ?? 0);
  const raw = c.map((x, i) => rate(x, p[i]));
  const munRate = smoothOn() ? empiricalBayes(c, p, muns.map((m) => m.uf)) : raw;
  const breaks = state.level === "uf"
    ? quantileBreaks(Object.values(ufR), 5)
    : quantileBreaks(munRate, 7);
  cur = {
    munCount: c, munPop: p, munRate, munRaw: raw, ufCount: ufC, ufPop: ufP, ufRate: ufR,
    brCount: Object.values(ufC).reduce((a, b) => a + b, 0), brPop: p.reduce((a, b) => a + b, 0), breaks,
  };
  crossVec = crossOn() ? vectorsFor(crossInd()!) : null;
}

// ------------------------------------------------------------------ cruzamento de indicadores
type Vec = {
  years: number[]; count: number[]; popv: number[]; mun: (number | null)[]; raw: (number | null)[];
  uf: Record<string, number | null>; ufCount: Record<string, number>;
};
let crossVec: Vec | null = null;
const crossInd = (): Indicator | null => (state.cross ? IND_BY_ID.get(state.cross) ?? null : null);
const crossOn = () => { const b = crossInd(); return !!b && !!data[b.ds] && b.id !== state.ind; };

function fillCross() {
  const usable = INDICATORS.filter((i) => available.has(i.ds) && i.id !== state.ind);
  const el = $<HTMLSelectElement>("#f-cross");
  el.innerHTML = `<option value="">Nenhum</option>` + TIPOS.map((t) => {
    const opts = usable.filter((i) => i.tipo === t);
    return opts.length ? `<optgroup label="${t}">${opts.map((i) => `<option value="${i.id}">${i.titulo}</option>`).join("")}</optgroup>` : "";
  }).join("");
  el.value = state.cross;
}

/** Anos usados para o indicador cruzado: os do período escolhido; estoque usa o retrato
 * mais recente até o fim do período. */
function crossYears(b: Indicator): number[] {
  const d = data[b.ds]!;
  if (umAno(b)) {
    const ys = b.pesquisa ? CTX.get(b.id)?.anos ?? d.years : d.years;
    const ok = ys.filter((y) => y <= state.y1);
    return [ok.length ? ok[ok.length - 1] : ys[0]];
  }
  return d.years.filter((y) => y >= state.y0 && y <= state.y1);
}

/** Taxas de um indicador inteiro (todos os seus grupos), por município e UF. */
function vectorsFor(info: Indicator): Vec {
  const d = data[info.ds]!;
  const years = crossYears(info);
  if (info.pesquisa) {
    const nul = new Array(muns.length).fill(null);
    const uf: Record<string, number | null> = {};
    for (const s of UF_SIGLAS) uf[s] = ctxValue(info.id, years[0], "uf", s)?.p ?? null;
    return { years, count: new Array(muns.length).fill(0), popv: popFor(years), mun: nul, raw: nul, uf, ufCount: {} };
  }
  const groups = info.grupos ?? d.groups.map((g) => g.id);
  const c = new Array(muns.length).fill(0);
  for (const g of groups) for (const y of years) {
    const a = d.counts[g]?.[String(y)];
    if (a) for (let i = 0; i < a.length; i++) c[i] += a[i];
  }
  const p = popFor(years);
  const ufC: Record<string, number> = {}, ufP: Record<string, number> = {};
  muns.forEach((m, i) => { ufC[m.uf] = (ufC[m.uf] ?? 0) + c[i]; ufP[m.uf] = (ufP[m.uf] ?? 0) + p[i]; });
  if (d.ufCounts) {
    for (const uf of UF_SIGLAS) ufC[uf] = 0;
    for (const g of groups) for (const y of years) {
      for (const [code, n] of Object.entries(d.ufCounts[g]?.[String(y)] ?? {})) {
        const uf = UF_BY_CODE[code]?.[0];
        if (uf) ufC[uf] += n;
      }
    }
  }
  const uf: Record<string, number | null> = {};
  for (const s of UF_SIGLAS) uf[s] = years.length ? rate(ufC[s] ?? 0, ufP[s] ?? 0) : null;
  const raw = c.map((x, i) => (years.length ? rate(x, p[i]) : null));
  const mun = state.smooth && !info.estoque && years.length ? empiricalBayes(c, p, muns.map((m) => m.uf)) : raw;
  return { years, count: c, popv: p, mun, raw, uf, ufCount: ufC };
}

const aVals = () => (state.level === "uf" ? UF_SIGLAS.map((u) => cur.ufRate[u]) : cur.munRate);
const bVals = () => (state.level === "uf" ? UF_SIGLAS.map((u) => crossVec!.uf[u]) : crossVec!.mun);
const biColor = (a: number, b: number) => cssVar(`--bi-${a}${b}`);
function periodText(years: number[], info: Indicator): string {
  if (!years.length) return "sem dados no período";
  const comp = data[info.ds]!.competencia?.[String(years[0])];
  if (info.pesquisa) return `PNS ${years[0]}`;
  if (info.estoque) return comp ? `retrato de ${comp}` : `retrato de ${years[0]}`;
  return years.length > 1 ? `${years[0]}–${years[years.length - 1]}` : `${years[0]}`;
}
const shortTitle = (i: Indicator) => i.titulo.replace(/ que atendem pelo SUS$/, "");

function paintBivariate() {
  const B = crossInd()!;
  const ta = tercis(aVals()), tb = tercis(bVals());
  const colorOf = (a: number | null, b: number | null) => {
    const ca = tercilOf(a, ta), cb = tercilOf(b, tb);
    return ca < 0 || cb < 0 ? null : biColor(ca, cb);
  };
  if (state.level === "mun") {
    muns.forEach((m, i) => map.setFeatureState({ source: "mun", id: m.id }, { cor: colorOf(cur.munRate[i], crossVec!.mun[i]) }));
  } else {
    for (const uf of UF_SIGLAS) map.setFeatureState({ source: "uf", id: uf }, { cor: colorOf(cur.ufRate[uf], crossVec!.uf[uf]) });
  }
  let cells = "";
  for (let b = 2; b >= 0; b--) for (let a = 0; a <= 2; a++) cells += `<span style="background:${biColor(a, b)}"></span>`;
  $("#legend").innerHTML = `<div class="legend-title">Cruzamento (terços de cada taxa)</div>
    <div class="bi-leg"><div class="bi-ylab">${shortTitle(B)} →</div><div class="bi-grid">${cells}</div></div>
    <div class="bi-xlab">${shortTitle(ind())} →</div>
    <div class="legend-row"><span class="sw sw-nd"></span>Sem dados</div>`;
  return { ta, tb };
}

function strength(r: number): string {
  const a = Math.abs(r);
  const s = a < 0.1 ? "praticamente nenhuma associação" : `associação ${r > 0 ? "positiva" : "negativa"} ${a < 0.3 ? "fraca" : a < 0.5 ? "moderada" : "forte"}`;
  return s;
}

function renderCross() {
  const wrap = $("#cross-wrap");
  if (!crossOn() || !crossVec) { wrap.hidden = true; return; }
  wrap.hidden = false;
  const A = ind(), B = crossInd()!;
  const yA = yearsInRange();
  $("#cross-title").textContent = `${shortTitle(A)} × ${shortTitle(B)}`;
  $("#cross-period").textContent = `${shortTitle(A)}: ${periodText(yA, A)}${state.group !== "all" ? ` (${$<HTMLSelectElement>("#f-group").selectedOptions[0]?.text ?? ""})` : ""} · ${shortTitle(B)}: ${periodText(crossVec.years, B)}. Taxas por 100 mil habitantes${smoothOn() && state.level === "mun" ? ", suavizadas" : ""}.`;
  const porteWrap = $("#porte-wrap");
  porteWrap.hidden = state.level === "uf";
  const ta = tercis(aVals()), tb = tercis(bVals());
  const pts: SPt[] = [];
  let scope = "estados";
  if (state.level === "uf") {
    for (const uf of UF_SIGLAS) {
      const x = cur.ufRate[uf], y = crossVec.uf[uf];
      if (x == null || y == null) continue;
      pts.push({ id: uf, label: UF_NAME[uf], x, y, color: biColor(tercilOf(x, ta), tercilOf(y, tb)), sel: state.sel.kind === "uf" && state.sel.id === uf });
    }
  } else {
    const ufScope = state.sel.kind === "uf" ? state.sel.id : null;
    const ny = Math.max(yA.length, 1);
    scope = `municípios${ufScope ? ` de ${UF_NAME[ufScope]}` : ""}${state.porte ? ` com ${fmt.format(state.porte)} habitantes ou mais` : ""}`;
    muns.forEach((m, i) => {
      if (ufScope && m.uf !== ufScope) return;
      if (state.porte && cur.munPop[i] / ny < state.porte) return;
      const x = cur.munRate[i], y = crossVec!.mun[i];
      if (x == null || y == null) return;
      pts.push({ id: m.id, label: `${m.nome} (${m.uf})`, x, y, color: biColor(tercilOf(x, ta), tercilOf(y, tb)), sel: state.sel.kind === "mun" && state.sel.id === m.id });
    });
  }
  scatter($("#c-scatter"), pts, shortTitle(A), shortTitle(B), (id) => selectArea(state.level, id));
  const r = spearman(pts.map((p) => p.x), pts.map((p) => p.y));
  $("#cross-stat").innerHTML = r == null
    ? "Poucos pontos para calcular a correlação."
    : `Correlação de Spearman: <strong>ρ = ${r.toLocaleString("pt-BR", { maximumFractionDigits: 2, minimumFractionDigits: 2 })}</strong>, entre ${fmt.format(pts.length)} ${scope}: ${strength(r)}.`;
}

// ------------------------------------------------------------------ comparar áreas
function areaName(key: string): string {
  const [kind, id] = key.split(":");
  if (kind === "uf") return UF_NAME[id];
  const m = muns[munIdx.get(id)!];
  return `${m.nome} (${m.uf})`;
}
/** Contagem e população de uma área para um indicador, grupos e anos. */
function areaRate(key: string, info: Indicator, groups: string[], years: number[]): { n: number; p: number; r: number | null } {
  const [kind, id] = key.split(":");
  const d = data[info.ds]!;
  let n = 0, p = 0;
  const inArea = (m: Mun) => (kind === "uf" ? m.uf === id : m.id === id);
  const idxs: number[] = [];
  muns.forEach((m, i) => { if (inArea(m)) idxs.push(i); });
  for (const y of years) {
    const pa = pop.pop[String(y)] ?? pop.pop[String(pop.years[pop.years.length - 1])];
    for (const i of idxs) p += pa[i];
    for (const g of groups) {
      if (kind === "uf" && d.ufCounts) {
        for (const [code, v] of Object.entries(d.ufCounts[g]?.[String(y)] ?? {})) if (UF_BY_CODE[code]?.[0] === id) n += v;
      } else {
        const a = d.counts[g]?.[String(y)];
        if (a) for (const i of idxs) n += a[i];
      }
    }
  }
  if (info.pesquisa) {
    const v = years.length ? ctxValue(info.id, years[years.length - 1], kind as Level, id, false) : null;
    return { n: 0, p, r: v?.p ?? null };
  }
  return { n, p, r: years.length ? rate(n, p) : null };
}

function renderCompare() {
  const wrap = $("#compare-wrap");
  const btn = $<HTMLButtonElement>("#btn-cmp");
  const key = `${state.sel.kind}:${state.sel.id}`;
  btn.hidden = state.sel.kind === "br";
  btn.disabled = state.compare.includes(key) || state.compare.length >= MAX_COMPARE;
  btn.textContent = state.compare.includes(key) ? "Na comparação" : state.compare.length >= MAX_COMPARE ? `Comparação cheia (${MAX_COMPARE})` : "+ Comparar";
  if (!state.compare.length) { wrap.hidden = true; return; }
  wrap.hidden = false;
  const A = ind(), d = ds();
  const groups = activeGroups(), years = yearsInRange();
  const B = crossOn() ? crossInd()! : null;
  const colors = CMP_COLORS.map(cssVar);
  multiLine($("#c-compare"), state.compare.map((k, j) => ({
    label: areaName(k), color: colors[j],
    pts: d.years.map((y) => ({
      x: y, y: areaRate(k, A, groups, [y]).r,
      partial: (d.cobertura?.[String(y)] ?? 1) < 0.99 || !!d.preliminar?.includes(y),
    })),
  })));
  const unit = A.pesquisa ? `% ${CTX.get(A.id)?.denominador ?? ""}` : A.estoque ? "por 100 mil" : A.media ? "por 100 mil (média mensal)" : "por 100 mil/ano";
  let html = `<tr><th>Área</th><th>${shortTitle(A)}<br><span class="muted xsmall">${periodText(years, A)} · ${unit}</span></th>`
    + (B ? `<th>${shortTitle(B)}<br><span class="muted xsmall">${periodText(crossVec?.years ?? [], B)}</span></th>` : "")
    + `<th>População</th><th></th></tr>`;
  state.compare.forEach((k, j) => {
    const a = areaRate(k, A, groups, years);
    const b = B && crossVec ? areaRate(k, B, B.grupos ?? data[B.ds]!.groups.map((g) => g.id), crossVec.years) : null;
    html += `<tr><td><i class="sw-dot" style="background:${colors[j]}"></i>${areaName(k)}</td><td>${fmtRate(a.r)}</td>`
      + (B ? `<td>${fmtRate(b?.r ?? null)}</td>` : "")
      + `<td>${fmt.format(Math.round(a.p / Math.max(years.length, 1)))}</td><td><button type="button" class="link" data-rm="${k}" aria-label="Remover ${areaName(k)}">remover</button></td></tr>`;
  });
  $("#compare").innerHTML = html;
  $("#compare").querySelectorAll<HTMLButtonElement>("[data-rm]").forEach((b) => {
    b.onclick = () => { state.compare = state.compare.filter((x) => x !== b.dataset.rm); renderPanel(); };
  });
}

// ------------------------------------------------------------------ contexto do estado (painel)
const CTX_ORDEM = ["pns_dep", "pns_dep_assist", "pns_dep_psico", "pns_dep_med", "pns_dep_limit"];
async function renderContexto() {
  const wrap = $("#ctx-wrap");
  if (!available.has("contexto")) { wrap.hidden = true; return; }
  if (!CTX.size && !(await ensureData("contexto"))) { wrap.hidden = true; return; }
  const sel = state.sel;
  const ano = Math.max(...CTX.get("pns_dep")!.anos);
  const vals = CTX_ORDEM.filter((k) => CTX.has(k)).map((k) => ({ ci: CTX.get(k)!, v: ctxValue(k, ano, sel.kind, sel.id), br: ctxValue(k, ano, "br", "BR") }));
  const first = vals.find((x) => x.v)?.v;
  let head = "Brasil";
  if (sel.kind === "uf") head = `Estado: ${UF_NAME[sel.id]}`;
  if (sel.kind === "mun") {
    const m = muns[munIdx.get(sel.id)!];
    head = first?.capital ? `Capital: ${m.nome}` : `Dado do estado (${UF_NAME[m.uf]}): a pesquisa não tem resultado por município`;
  }
  $("#ctx-head").textContent = `Pesquisa Nacional de Saúde ${ano} (IBGE), amostral. ${head}.`;
  $("#ctx").innerHTML = vals.map(({ ci, v, br }) => {
    if (!v) return `<div class="ctx-row"><div class="ctx-lab">${ci.titulo}</div><div class="muted xsmall">sem estimativa</div></div>`;
    const max = Math.max(v.ls ?? v.p, br?.ls ?? 0) * 1.15 || 1;
    const pos = (x: number | null) => `${(Math.min(x ?? 0, max) / max) * 100}%`;
    let cmp = "";
    if (sel.kind !== "br" && br && v.li != null && v.ls != null && br.li != null && br.ls != null) {
      cmp = v.li > br.ls ? "acima do Brasil" : v.ls < br.li ? "abaixo do Brasil" : "semelhante ao Brasil";
    }
    const instavel = v.cv != null && v.cv > 30 ? " · pouco preciso" : "";
    return `<div class="ctx-row" title="${ci.descricao}. IC 95%: ${fmtRate(v.li)}% a ${fmtRate(v.ls)}%${br ? ` · Brasil: ${fmtRate(br.p)}%` : ""}">
      <div class="ctx-lab">${ci.titulo} <span class="muted xsmall">% ${ci.denominador}</span></div>
      <div class="ctx-val"><b>${fmtRate(v.p)}%</b></div>
      <div class="ctx-bar"><span class="ctx-ic" style="left:${pos(v.li)};width:calc(${pos(v.ls)} - ${pos(v.li)})"></span><span class="ctx-pt" style="left:${pos(v.p)}"></span>${br && sel.kind !== "br" ? `<span class="ctx-br" style="left:${pos(br.p)}" title="Brasil"></span>` : ""}</div>
      ${cmp || instavel ? `<div class="ctx-cmp muted xsmall">${cmp}${instavel}</div>` : ""}
    </div>`;
  }).join("");
  wrap.hidden = false;
}

function exportCsvPesquisa(A: Indicator, B: Indicator | null) {
  const y = state.y1;
  const num = (v: number | null | undefined, dec = 2) => (v == null ? "" : v.toFixed(dec).replace(".", ","));
  const head = ["codigo", "nome", "uf", `${A.id}_percentual`, `${A.id}_ic95_inf`, `${A.id}_ic95_sup`, `${A.id}_cv`];
  if (B) head.push(`${B.id}_${B.pesquisa ? "percentual" : "taxa"}`);
  const rows = [["0", '"Brasil"', "BR"], ...UF_SIGLAS.map((uf) => [UF_CODE_OF[uf], `"${UF_NAME[uf]}"`, uf])].map(([cod, nome, uf]) => {
    const v = ctxValue(A.id, y, uf === "BR" ? "br" : "uf", uf);
    const r = [cod, nome, uf, num(v?.p, 1), num(v?.li, 1), num(v?.ls, 1), num(v?.cv, 1)];
    if (B && crossVec) r.push(uf === "BR" ? "" : num(crossVec.uf[uf]));
    return r;
  });
  const meta = `# Mapa da Saúde Mental no Brasil — ${A.titulo}, PNS ${y} (IBGE): percentual ${CTX.get(A.id)?.denominador ?? ""}, estimativa amostral`
    + (B && crossVec ? ` × ${B.titulo} (${periodText(crossVec.years, B)})` : "") + ".";
  const csv = "\ufeff" + [meta, head.join(";"), ...rows.map((r) => r.join(";"))].join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  a.download = `mapa-saude-mental_${A.id}${B ? `_x_${B.id}` : ""}_estados_${y}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ------------------------------------------------------------------ exportar CSV
function exportCsv() {
  const A = ind(), B = crossOn() ? crossInd()! : null;
  if (A.pesquisa) return exportCsvPesquisa(A, B);
  const years = yearsInRange();
  const ny = Math.max(years.length, 1);
  const num = (v: number | null, dec = 2) => (v == null ? "" : v.toFixed(dec).replace(".", ","));
  const head = ["codigo", "nome", "uf", "populacao_media", `${A.id}_casos`, `${A.id}_taxa`];
  const smooth = state.level === "mun" && smoothOn();
  if (smooth) head.push(`${A.id}_taxa_suavizada`);
  if (B) head.push(`${B.id}_casos`, `${B.id}_taxa`);
  const rows: string[][] = [];
  const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
  if (state.level === "uf") {
    for (const uf of UF_SIGLAS) {
      const r = [UF_CODE_OF[uf], q(UF_NAME[uf]), uf, String(Math.round((cur.ufPop[uf] ?? 0) / ny)), num(cur.ufCount[uf] ?? 0, 0), num(cur.ufRate[uf])];
      if (B && crossVec) r.push(B.pesquisa ? "" : num(crossVec.ufCount[uf] ?? 0, 0), num(crossVec.uf[uf]));
      rows.push(r);
    }
  } else {
    const ufScope = state.sel.kind === "uf" ? state.sel.id : null;
    muns.forEach((m, i) => {
      if (ufScope && m.uf !== ufScope) return;
      const r = [m.id, q(m.nome), m.uf, String(Math.round(cur.munPop[i] / ny)), num(cur.munCount[i], A.media ? 1 : 0), num(cur.munRaw[i])];
      if (smooth) r.push(num(cur.munRate[i]));
      if (B && crossVec) r.push(num(crossVec.count[i], B.media ? 1 : 0), num(crossVec.raw[i]));
      rows.push(r);
    });
  }
  const meta = `# Mapa da Saúde Mental no Brasil — ${A.titulo} (${periodText(years, A)})`
    + (B && crossVec ? ` × ${B.titulo} (${periodText(crossVec.years, B)})` : "")
    + `. Taxas por 100 mil habitantes. Fonte: DATASUS/MS e IBGE. Licença do código: MIT.`;
  const csv = "\ufeff" + [meta, head.join(";"), ...rows.map((r) => r.join(";"))].join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  a.download = `mapa-saude-mental_${A.id}${B ? `_x_${B.id}` : ""}_${state.level === "uf" ? "estados" : "municipios"}_${years[0] ?? ""}-${years[years.length - 1] ?? ""}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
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
  const B = crossOn() && crossVec ? crossInd()! : null;
  if (ind().pesquisa && level === "uf") {
    const v = ctxValue(state.ind, state.y1, "uf", id);
    return `<strong>${UF_NAME[id]}</strong>
      <div class="tt-row"><span>${B ? shortTitle(ind()) : "Percentual"}</span><b>${v ? `${fmtRate(v.p)}%` : "—"}</b></div>
      ${v ? `<div class="tt-row"><span>IC 95%</span><b>${fmtRate(v.li)} a ${fmtRate(v.ls)}</b></div>` : ""}
      ${B ? `<div class="tt-row"><span>${shortTitle(B)}</span><b>${fmtRate(crossVec!.uf[id])}</b></div>` : ""}`;
  }
  if (level === "uf") {
    return `<strong>${UF_NAME[id]}</strong>
      <div class="tt-row"><span>${B ? shortTitle(ind()) : "Taxa"}</span><b>${fmtRate(cur.ufRate[id])}</b></div>
      ${B ? `<div class="tt-row"><span>${shortTitle(B)}</span><b>${fmtRate(crossVec!.uf[id])}</b></div>` : ""}
      <div class="tt-row"><span>${cap(ev)}</span><b>${fmt.format(cur.ufCount[id] ?? 0)}</b></div>`;
  }
  const i = munIdx.get(id);
  if (i == null) return "";
  const m = muns[i];
  return `<strong>${m.nome} — ${m.uf}</strong>
    <div class="tt-row"><span>Taxa${smoothOn() ? " suavizada" : ""}</span><b>${fmtRate(cur.munRate[i])}</b></div>
    ${smoothOn() ? `<div class="tt-row"><span>Taxa bruta</span><b>${fmtRate(cur.munRaw[i])}</b></div>` : ""}
    ${B ? `<div class="tt-row"><span>${shortTitle(B)}${smoothOn() && !B.estoque ? " (suav.)" : ""}</span><b>${fmtRate(crossVec!.mun[i])}</b></div>` : ""}
    <div class="tt-row"><span>${cap(ev)}</span><b>${fmt.format(Math.round(cur.munCount[i] * 10) / 10)}</b></div>`;
}

function paintMap() {
  const showMun0 = state.level === "mun";
  if (crossOn() && crossVec) {
    map.setLayoutProperty("mun-fill", "visibility", showMun0 ? "visible" : "none");
    map.setLayoutProperty("mun-line", "visibility", showMun0 ? "visible" : "none");
    map.setLayoutProperty("uf-fill", "visibility", showMun0 ? "none" : "visible");
    paintBivariate();
    return;
  }
  const n = cur.breaks.length + 1;
  const colors = rampFor(n);
  const showMun = state.level === "mun";
  const est = !!ind().estoque;
  const zero = cssVar("--zero");
  const colorOf = (v: number | null) => {
    if (est && v === 0) return zero; // estoque: "nenhum" é informação, não ausência de dado
    const c = classOf(v, cur.breaks);
    return c < 0 ? null : colors[c];
  };
  map.setLayoutProperty("mun-fill", "visibility", showMun ? "visible" : "none");
  map.setLayoutProperty("mun-line", "visibility", showMun ? "visible" : "none");
  map.setLayoutProperty("uf-fill", "visibility", showMun ? "none" : "visible");
  if (showMun) {
    muns.forEach((m, i) => map.setFeatureState({ source: "mun", id: m.id }, { cor: colorOf(cur.munRate[i]) }));
  } else {
    for (const uf of UF_SIGLAS) map.setFeatureState({ source: "uf", id: uf }, { cor: colorOf(cur.ufRate[uf]) });
  }
  // legenda
  const lab = (i: number) => {
    const lo = i === 0 ? (est ? Math.min(...positives()) : 0) : cur.breaks[i - 1];
    const hi = cur.breaks[i];
    return hi == null ? `${fmtRate(lo)} ou mais` : `${fmtRate(lo)} a ${fmtRate(hi)}`;
  };
  $("#legend").innerHTML =
    `<div class="legend-title">${ind().pesquisa ? `% ${CTX.get(state.ind)?.denominador ?? ""}` : est ? "Por 100 mil habitantes" : ind().media ? "Por 100 mil hab. (média mensal)" : "Taxa por 100 mil hab./ano"}${showMun && smoothOn() ? " (suavizada)" : ""}</div>` +
    (est ? `<div class="legend-row"><span class="sw sw-zero"></span>Nenhum</div>` : "") +
    (cur.breaks.length || positives().length
      ? colors.map((c, i) => `<div class="legend-row"><span class="sw" style="background:${c}"></span>${lab(i)}</div>`).join("") : "") +
    `<div class="legend-row"><span class="sw sw-nd"></span>Sem dados</div>`;
}

function positives(): number[] {
  const vals = state.level === "uf" ? Object.values(cur.ufRate) : cur.munRate;
  const v = vals.filter((x): x is number => x != null && x > 0);
  return v.length ? v : [0];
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

function renderPanelPesquisa() {
  const info = ind(), sel = state.sel, y = state.y1;
  const ci = CTX.get(info.id)!;
  let name = "Brasil", sub = "Todos os estados";
  if (sel.kind === "uf") { name = UF_NAME[sel.id]; sub = "Estado"; }
  if (sel.kind === "mun") { const m = muns[munIdx.get(sel.id)!]; name = m.nome; sub = `Município · ${UF_NAME[m.uf]}`; }
  const v = ctxValue(info.id, y, sel.kind, sel.id);
  const br = ctxValue(info.id, y, "br", "BR");
  $("#p-sub").textContent = sub;
  $("#p-name").textContent = name;
  $("#btn-br").hidden = sel.kind === "br";
  $("#p-what").textContent = `${ci.titulo} · PNS ${y}`;
  $("#p-rate").textContent = v ? `${fmtRate(v.p)}%` : "—";
  $("#p-unit").textContent = ci.denominador;
  const onde = !v ? "" : v.capital ? "Estimativa da capital. " : v.doEstado ? `Dado do estado (${UF_NAME[muns[munIdx.get(sel.id)!].uf]}): a pesquisa não tem resultado por município. ` : "";
  $("#p-count").textContent = v ? `${onde}Intervalo de confiança de 95%: ${fmtRate(v.li)}% a ${fmtRate(v.ls)}%.` : "Sem estimativa para esta área.";
  const notes: string[] = [ci.descricao + "."];
  if (v && br && sel.kind !== "br" && v.li != null && v.ls != null && br.li != null && br.ls != null) {
    notes.push(v.li > br.ls ? `Acima da média nacional (${fmtRate(br.p)}%).` : v.ls < br.li ? `Abaixo da média nacional (${fmtRate(br.p)}%).` : `Semelhante à média nacional (${fmtRate(br.p)}%), considerando a margem de erro.`);
  }
  if (v?.cv != null && v.cv > 30) notes.push("Estimativa pouco precisa (coeficiente de variação acima de 30%): use com cautela.");
  if (ci.nota) notes.push(ci.nota);
  $("#p-note").textContent = notes.join(" ");
  $("#p-note").hidden = false;
  lineChart($("#c-series"), ci.anos.map((a) => ({ x: a, y: ctxValue(info.id, a, sel.kind, sel.id)?.p ?? null, partial: false, inRange: a === y, n: -1 })), "");
  $("#t-comp").textContent = "Por sexo";
  const sx = ci.sexo[String(y)]?.[sel.kind === "br" ? "BR" : sel.kind === "uf" ? sel.id : muns[munIdx.get(sel.id)!].uf];
  if (sx) barList($("#c-comp"), [{ label: "Mulheres", value: sx.F ?? 0, n: -1, active: true }, { label: "Homens", value: sx.M ?? 0, n: -1, active: true }], "", "%");
  else $("#c-comp").innerHTML = `<p class="muted">Sem recorte por sexo para esta área.</p>`;
  $("#demo-wrap").hidden = true;
  renderRede();
  renderFunil();
  renderCuidado();
  renderRaps();
  renderRanking();
  renderCross();
  renderCompare();
}

function renderPanel() {
  renderContexto();
  if (ind().pesquisa) { renderPanelPesquisa(); return; }
  const d = ds();
  const info = ind();
  const sel = state.sel;
  let name = "Brasil", sub = "Todos os estados";
  if (sel.kind === "uf") { name = UF_NAME[sel.id]; sub = "Estado"; }
  if (sel.kind === "mun") { const m = muns[munIdx.get(sel.id)!]; name = m.nome; sub = `Município · ${UF_NAME[m.uf]}`; }
  const years = yearsInRange();
  const est = !!info.estoque;
  const count = selCount(activeGroups(), years);
  const popY = sumSel(cur.munPop);
  const raw = rate(count, popY);
  let headline = raw;
  let note = "";
  if (info.id === "rede_caps" && raw != null) note = capsParametro(raw);
  if (sel.kind === "mun" && smoothOn()) {
    const i = munIdx.get(sel.id)!;
    headline = cur.munRate[i];
    note = `Taxa bruta: ${fmtRate(raw)}. A taxa suavizada aproxima municípios pequenos da média do estado para reduzir oscilações aleatórias.`;
  }
  const compY = d.competencia?.[String(years[0])];
  const period = years.length > 1 ? `${years[0]}–${years[years.length - 1]}`
    : compY ? `competência ${compY}` : `${years[0]}`;
  const groupLabel = state.group === "all" ? info.todos : d.groups.find((g) => g.id === state.group)!.label;

  $("#p-sub").textContent = sub;
  $("#p-name").textContent = name;
  $("#btn-br").hidden = sel.kind === "br";
  $("#p-what").textContent = `${groupLabel} · ${period}`;
  $("#p-rate").textContent = info.id === "rede_caps" ? fmtCaps(headline) : fmtRate(headline);
  $("#p-unit").textContent = est ? "por 100 mil habitantes"
    : info.media ? "por 100 mil habitantes (média mensal)" : "por 100 mil habitantes por ano";
  $("#p-count").textContent = est
    ? `${fmt.format(count)} ${info.evento} · população ${fmt.format(popY)}`
    : info.media
    ? `${fmt.format(Math.round(count / Math.max(years.length, 1)))} ${info.evento}, em média · população média ${fmt.format(Math.round(popY / Math.max(years.length, 1)))}`
    : `${fmt.format(count)} ${info.evento} no período · população média ${fmt.format(Math.round(popY / Math.max(years.length, 1)))}`;
  $("#p-note").textContent = note;
  $("#p-note").hidden = !note;

  // série anual
  const groups = activeGroups();
  const series = d.years.map((y) => {
    const c = selCount(groups, [y]);
    const p = sumSel(popFor([y]));
    const partial = (d.cobertura?.[String(y)] ?? 1) < 0.99 || !!d.preliminar?.includes(y)
      || !!d.competencia?.[String(y)] && !d.competencia[String(y)].startsWith("12/");
    return { x: y, y: rate(c, p), partial, inRange: y >= state.y0 && y <= state.y1, n: c };
  });
  lineChart($("#c-series"), series, info.evento);

  // composição por grupo
  const comp = indGroups().map((g) => {
    const c = selCount([g.id], years);
    return { label: g.label, value: rate(c, popY) ?? 0, n: c, active: state.group === "all" || state.group === g.id };
  }).sort((a, b) => b.value - a.value);
  $("#t-comp").textContent = info.compTitulo;
  barList($("#c-comp"), comp, info.evento, est ? "por 100 mil hab." : info.media ? "por 100 mil hab. (média mensal)" : undefined);

  // sexo e idade (apenas Brasil e UF)
  $("#demo-wrap").hidden = !d.breakdown;
  const bd = sel.kind === "mun" || !d.breakdown ? null : d.breakdown[sel.kind === "br" ? "BR" : sel.id];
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
  renderFunil();
  renderCuidado();
  renderRaps();
  renderRanking();
  renderCross();
  renderCompare();
}

// ------------------------------------------------------------------ funil: notificação → internação → óbito
/** Soma de todos os grupos de um conjunto de dados, por município, nos anos dados (só os que existem nele). */
function totalPorMun(id: DatasetId, years: number[]): { arr: number[]; anos: number[] } {
  const d = data[id]!;
  const anos = years.filter((y) => d.years.includes(y));
  const arr = new Array(muns.length).fill(0);
  for (const g of d.groups) for (const y of anos) {
    const a = d.counts[g.id]?.[String(y)];
    if (a) for (let i = 0; i < a.length; i++) arr[i] += a[i];
  }
  return { arr, anos };
}

async function renderFunil() {
  const wrap = $("#funil-wrap");
  const etapas: [DatasetId, string][] = [
    ["sinan_viol", "Notificações de lesão autoprovocada (SINAN)"],
    ["sih_lesao", "Internações por lesão autoprovocada (SIH)"],
    ["sim", "Óbitos por suicídio (SIM)"],
  ];
  const usaveis = etapas.filter(([id]) => available.has(id));
  if (!ind().funil || usaveis.length < 2) { wrap.hidden = true; return; }
  const indAtual = state.ind, selAtual = state.sel;
  const oks = await Promise.all(usaveis.map(([id]) => ensureData(id)));
  if (state.ind !== indAtual || state.sel !== selAtual) return; // a seleção mudou durante a carga
  const years = yearsInRange();
  const f = selFilter();
  const popY = sumSel(popFor(years));
  const linhas: string[] = [];
  const tot: Partial<Record<DatasetId, number[]>> = {};
  let incompleto = false;
  usaveis.forEach(([id, label], k) => {
    if (!oks[k]) return;
    const { arr, anos } = totalPorMun(id, years);
    if (anos.length < years.length) incompleto = true;
    tot[id] = arr;
    let n = 0;
    muns.forEach((m, i) => { if (f(m)) n += arr[i]; });
    const taxa = anos.length ? rate(n, popY * (anos.length / years.length)) : null;
    linhas.push(`<tr><td>${label}</td><td>${anos.length ? fmt.format(n) : "—"}</td><td>${fmtRate(taxa)}</td></tr>`);
  });
  wrap.hidden = false;
  $("#funil").innerHTML = `<tr><th>Etapa</th><th>Casos</th><th>por 100 mil/ano</th></tr>` + linhas.join("");
  // possível subnotificação: óbitos por suicídio sem nenhuma notificação de lesão autoprovocada
  const ob = tot.sim, nt = tot.sinan_viol;
  let nota = "";
  if (ob && nt) {
    if (state.sel.kind === "mun") {
      const i = munIdx.get(state.sel.id)!;
      if (ob[i] > 0 && nt[i] === 0) nota = "O município registrou óbitos por suicídio, mas nenhuma notificação de lesão autoprovocada no período: possível subnotificação.";
    } else {
      let comObito = 0, semNotif = 0;
      muns.forEach((m, i) => { if (f(m) && ob[i] > 0) { comObito++; if (nt[i] === 0) semNotif++; } });
      if (comObito) nota = `${fmt.format(semNotif)} de ${fmt.format(comObito)} municípios com óbitos por suicídio não notificaram nenhuma lesão autoprovocada no período (${Math.round((semNotif / comObito) * 100)}%): possível subnotificação.`;
    }
  }
  if (incompleto) nota += (nota ? " " : "") + "Algumas bases não cobrem todos os anos do período; a taxa usa só os anos disponíveis.";
  $("#funil-note").textContent = nota;
  $("#funil-note").hidden = !nota;
}

// ------------------------------------------------------------------ cuidado na comunidade × internação
async function renderCuidado() {
  const wrap = $("#cuidado-wrap");
  if (!ind().cuidado || !available.has("raas_atend") || !available.has("sih")) { wrap.hidden = true; return; }
  const indAtual = state.ind, selAtual = state.sel;
  const oks = await Promise.all([ensureData("raas_atend"), ensureData("sih")]);
  if (state.ind !== indAtual || state.sel !== selAtual) return;
  if (!oks[0] || !oks[1]) { wrap.hidden = true; return; }
  // só anos completos nas duas bases, dentro do período escolhido
  const completo = (id: DatasetId, y: number) => (data[id]!.cobertura?.[String(y)] ?? 1) >= 0.99 && data[id]!.years.includes(y);
  const years = yearsInRange().filter((y) => completo("raas_atend", y) && completo("sih", y));
  if (!years.length) { wrap.hidden = true; return; }
  const f = selFilter();
  const popY = sumSel(popFor(years));
  const soma = (id: DatasetId) => { const { arr } = totalPorMun(id, years); let n = 0; muns.forEach((m, i) => { if (f(m)) n += arr[i]; }); return n; };
  const at = soma("raas_atend"), it = soma("sih");
  wrap.hidden = false;
  const per = years.length > 1 ? `${years[0]}–${years[years.length - 1]}` : `${years[0]}`;
  $("#cuidado").innerHTML = `<tr><th>${per}</th><th>Total</th><th>por 100 mil/ano</th></tr>`
    + `<tr><td>Atendimentos nos CAPS (RAAS)</td><td>${fmt.format(at)}</td><td>${fmtRate(rate(at, popY))}</td></tr>`
    + `<tr><td>Internações por transtornos mentais (SIH)</td><td>${fmt.format(it)}</td><td>${fmtRate(rate(it, popY))}</td></tr>`;
  $("#cuidado-note").textContent = it > 0
    ? `${at / it < 10 ? (at / it).toLocaleString("pt-BR", { maximumFractionDigits: 1 }) : fmt.format(Math.round(at / it))} atendimentos em CAPS para cada internação por transtorno mental.`
    : at > 0 ? "Nenhuma internação por transtorno mental no período." : "";
}

// ------------------------------------------------------------------ rede de atenção psicossocial (CNES)
/** Parâmetros do Ministério da Saúde para o indicador CAPS/100 mil habitantes. */
function capsParametro(v: number): string {
  const faixa = v >= 0.7 ? "muito boa" : v >= 0.5 ? "regular/boa" : v >= 0.35 ? "regular/baixa"
    : v >= 0.2 ? "baixa" : "insuficiente/crítica";
  return `Cobertura ${faixa} pelos parâmetros do Ministério da Saúde (muito boa a partir de 0,70; insuficiente abaixo de 0,20).`;
}
function fmtCaps(v: number | null): string {
  return v == null ? "—" : v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function renderRaps() {
  const wrap = $("#raps-wrap");
  if (!available.has("cnes_caps")) { wrap.hidden = true; return; }
  if (!cnes && !(await loadCnes())) { wrap.hidden = true; return; }
  const c = cnes!;
  wrap.hidden = false;
  const y = c.years.includes(state.y1) ? state.y1 : c.years[c.years.length - 1];
  const ys = String(y);
  const sel = state.sel;
  const f = selFilter();
  const inSel = muns.map(f);
  const sum = (set: CnesSet, g: string, w = 1) => {
    if (set.uf && sel.kind !== "mun") {
      let s = 0;
      for (const [code, n] of Object.entries(set.uf[g]?.[ys] ?? {})) {
        if (sel.kind === "br" || UF_BY_CODE[code]?.[0] === sel.id) s += n;
      }
      return s;
    }
    const sp = set.counts[g]?.[ys] ?? [];
    let s = 0;
    for (let k = 0; k < sp.length; k += 2) if (inSel[sp[k]]) s += sp[k + 1] * w;
    return s;
  };
  const popY = sumSel(popFor([y]));
  const per = (n: number) => fmtRate(rate(n, popY));
  const row = (label: string, n: number, cls = "") =>
    `<tr class="${cls}${n ? "" : " zero"}"><td>${label}</td><td>${fmt.format(n)}</td><td>${per(n)}</td></tr>`;
  const capsGroups = c.sets.caps.groups;
  const caps = capsGroups.map((g) => ({ g, n: sum(c.sets.caps, g.id) }));
  const capsTotal = caps.reduce((a, x) => a + x.n, 0);
  const ponder = capsGroups.reduce((a, g) => a + sum(c.sets.caps, g.id, g.peso ?? 0), 0);
  const indCaps = rate(ponder, popY);
  const leitos = c.sets.leitos.groups.map((g) => ({ g, n: sum(c.sets.leitos, g.id) }));
  const leitosTotal = leitos.reduce((a, x) => a + x.n, 0);
  let html = `<tr><th>Serviço</th><th>Quantidade</th><th>por 100 mil</th></tr>`;
  html += row("CAPS", capsTotal);
  caps.filter((x) => x.n).forEach((x) => (html += row(x.g.label, x.n, "sub")));
  html += `<tr class="sub"><td>Indicador de cobertura (CAPS/100 mil, ponderado)</td><td></td><td>${fmtCaps(indCaps)}</td></tr>`;
  for (const g of c.sets.residencial.groups) html += row(g.label, sum(c.sets.residencial, g.id));
  html += row("Leitos SUS de saúde mental", leitosTotal);
  leitos.filter((x) => x.n).forEach((x) => (html += row(x.g.label.replace(/^Leitos de /, "").replace(/^./, (s) => s.toUpperCase()), x.n, "sub")));
  for (const g of c.sets.prof.groups) html += row(`${g.label} (SUS)`, sum(c.sets.prof, g.id));
  $("#raps").innerHTML = html;
  const comp = c.competencia[ys];
  $("#raps-head").textContent = `Serviços e profissionais cadastrados no CNES, competência ${comp}.`;
  $("#raps-note").textContent = sel.kind === "mun"
    ? "Municípios pequenos costumam ser atendidos por serviços de referência em outros municípios da região."
    : "";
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
    title = ind().pesquisa ? "Estados com os maiores percentuais" : "Estados com as maiores taxas";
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
  // pesquisas amostrais só existem por estado: o nível "Municípios" fica indisponível
  const soEstado = !!ind().pesquisa || (crossOn() && !!crossInd()!.pesquisa);
  if (soEstado && state.level === "mun") state.level = "uf";
  const bMun = document.querySelector<HTMLButtonElement>("[data-level=mun]")!;
  bMun.disabled = soEstado;
  bMun.title = soEstado ? "A Pesquisa Nacional de Saúde só tem resultados por estado e capital" : "";
  document.querySelectorAll<HTMLButtonElement>("[data-level]").forEach((b) =>
    b.setAttribute("aria-pressed", String(b.dataset.level === state.level)));
  $<HTMLLabelElement>("#smooth-wrap").hidden = state.level !== "mun" || umAno();
  $("#y0-wrap").hidden = umAno();
  $("#f-group").closest("label")!.hidden = !!ind().pesquisa;
  $("#l-y1").textContent = umAno() ? "Ano" : "Até";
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
