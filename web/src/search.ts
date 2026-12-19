// Busca de município (ou estado) por nome, com navegação por teclado.
// Ignora acentos, maiúsculas e pontuação: "sao joao del rei" acha "São João del-Rei".

export type SearchItem = { kind: "mun" | "uf"; id: string; nome: string; uf: string; ufNome: string; pop?: number };

const MAX_RESULTS = 8;

export function normalize(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, " ").trim();
}

type Indexed = SearchItem & { key: string; words: string[] };

/** Pontua o item para a consulta; null quando não casa. Menor é melhor. */
function score(item: Indexed, q: string, qWords: string[], ufFilter: string | null): number | null {
  if (ufFilter && item.uf !== ufFilter) return null;
  const k = item.key;
  let s: number;
  if (k === q || (item.kind === "uf" && q === item.uf.toLowerCase())) s = 0; // "sp" → São Paulo
  else if (k.startsWith(q)) s = 1;
  else if (item.words.some((w) => w.startsWith(q))) s = 2;
  else if (qWords.every((qw) => item.words.some((w) => w.startsWith(qw)))) s = 3;
  else if (k.includes(q)) s = 4;
  else return null;
  // estados antes de municípios homônimos ("Rio de Janeiro", "São Paulo")
  return s * 10 + (item.kind === "uf" ? 0 : 1);
}

export function setupSearch(opts: {
  input: HTMLInputElement;
  list: HTMLUListElement;
  items: SearchItem[];
  onPick: (item: SearchItem) => void;
}) {
  const { input, list, onPick } = opts;
  const ufSiglas = new Set(opts.items.filter((i) => i.kind === "uf").map((i) => i.uf.toLowerCase()));
  const index: Indexed[] = opts.items.map((it) => {
    const key = normalize(it.nome);
    return { ...it, key, words: key.split(" ") };
  });

  let results: Indexed[] = [];
  let active = -1;

  function search(raw: string): Indexed[] {
    let q = normalize(raw);
    if (!q) return [];
    // "campinas sp" / "campinas - SP": a sigla no fim filtra o estado
    let ufFilter: string | null = null;
    const m = q.match(/^(.+?) ([a-z]{2})$/);
    if (m && ufSiglas.has(m[2])) { q = m[1]; ufFilter = m[2].toUpperCase(); }
    const qWords = q.split(" ");
    return index
      .map((it) => ({ it, s: score(it, q, qWords, ufFilter) }))
      .filter((x): x is { it: Indexed; s: number } => x.s !== null)
      // empate: municípios maiores primeiro ("campi" → Campinas antes de Campina Verde)
      .sort((a, b) => a.s - b.s || (b.it.pop ?? 0) - (a.it.pop ?? 0) || a.it.nome.localeCompare(b.it.nome, "pt-BR"))
      .slice(0, MAX_RESULTS)
      .map((x) => x.it);
  }

  function render() {
    if (!input.value.trim()) { close(); return; }
    list.innerHTML = results.length
      ? results.map((r, i) => `
        <li role="option" id="busca-opt-${i}" data-i="${i}" aria-selected="${i === active}">
          <span class="busca-nome">${escapeHtml(r.nome)}</span>
          <span class="busca-sub">${r.kind === "uf" ? "Estado" : `${r.uf} · ${escapeHtml(r.ufNome)}`}</span>
        </li>`).join("")
      : `<li class="busca-vazio" role="option" aria-disabled="true">Nenhum município encontrado</li>`;
    list.hidden = false;
    input.setAttribute("aria-expanded", "true");
    if (active >= 0) input.setAttribute("aria-activedescendant", `busca-opt-${active}`);
    else input.removeAttribute("aria-activedescendant");
  }

  function close() {
    list.hidden = true;
    active = -1;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  }

  function pick(i: number) {
    const r = results[i];
    if (!r) return;
    input.value = r.kind === "uf" ? r.nome : `${r.nome} – ${r.uf}`;
    close();
    input.blur();
    onPick(r);
  }

  input.addEventListener("input", () => {
    results = search(input.value);
    active = results.length ? 0 : -1;
    render();
  });
  input.addEventListener("focus", () => { if (input.value.trim()) input.select(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!results.length) return;
      e.preventDefault();
      if (list.hidden) { render(); return; }
      active = (active + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length;
      render();
      list.querySelector(`[data-i="${active}"]`)?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (active >= 0) pick(active);
    } else if (e.key === "Escape") {
      if (!list.hidden) { e.preventDefault(); close(); } else { input.value = ""; }
    }
  });
  // mousedown (e não click) para escolher antes de o campo perder o foco
  list.addEventListener("mousedown", (e) => {
    const li = (e.target as HTMLElement).closest("li[data-i]") as HTMLElement | null;
    if (!li) return;
    e.preventDefault();
    pick(+li.dataset.i!);
  });
  input.addEventListener("blur", () => setTimeout(close, 100));

  return {
    /** Mostra no campo o nome da área selecionada por outro meio (clique no mapa, ranking). */
    show(text: string) { if (document.activeElement !== input) input.value = text; },
  };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}
