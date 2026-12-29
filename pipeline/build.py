"""Combina os agregados por arquivo + população e gera os JSON lidos pelo site."""
from __future__ import annotations

import json
from datetime import datetime, timezone

import pandas as pd

from . import config as C
from .ibge import load_population

AGE_BANDS = ["0-14", "15-29", "30-49", "50-69", "70+", "ign"]
SEXES = ["F", "M", "I"]


def _read_aggs(source: str) -> tuple[pd.DataFrame, list[str]]:
    files = sorted((C.AGG / source).glob("*.csv.gz"))
    # o arquivo final (SIM, SINAN) substitui o preliminar do mesmo recorte e ano
    final = {f.name.replace(".csv.gz", "") for f in files if not f.name.startswith("PRELIM_")}
    files = [f for f in files
             if not (f.name.startswith("PRELIM_") and f.name[7:].replace(".csv.gz", "") in final)]
    keys = [f.name.replace(".csv.gz", "") for f in files]
    if not files:
        return pd.DataFrame(), keys
    df = pd.concat((pd.read_csv(f, dtype={"mun": str, "mov": str}) for f in files), ignore_index=True)
    return df, keys


def _complete(derived: str, base_keys: list[str]) -> bool:
    """Indicador derivado só vai ao ar quando cobre todos os arquivos da fonte base
    (durante um reprocessamento, evita publicar séries pela metade)."""
    have = {f.name.replace(".csv.gz", "") for f in (C.AGG / derived).glob("*.csv.gz")}
    return bool(base_keys) and set(base_keys) <= have


def _dump(name: str, obj) -> None:
    C.WEB_DATA.mkdir(parents=True, exist_ok=True)
    (C.WEB_DATA / name).write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":")))


def _matrix(df: pd.DataFrame, mun_index: pd.Index, years: list[int], groups: list[str]):
    """{grupo: {ano: [contagem alinhada à lista de municípios]}}"""
    g = df.groupby(["grupo", "ano", "mun"])["n"].sum()
    out = {}
    for gid in groups:
        out[gid] = {}
        for y in years:
            try:
                s = g.loc[(gid, y)]
            except KeyError:
                s = pd.Series(dtype=int)
            s = s.reindex(mun_index, fill_value=0)
            if pd.api.types.is_float_dtype(s):  # médias (ex.: pessoas por mês): 1 casa decimal
                out[gid][str(y)] = [int(v) if v == int(v) else v for v in s.round(1).tolist()]
            else:
                out[gid][str(y)] = s.astype(int).tolist()
    return out


def _breakdown(df: pd.DataFrame, mun_uf: pd.Series, years: list[int]):
    """Distribuição por sexo e faixa etária, por UF e Brasil, ano e grupo."""
    d = df.copy()
    d["uf"] = d["mun"].map(mun_uf)
    d = d[d["uf"].notna()]
    out: dict = {}
    for area, sub in [("BR", d)] + list(d.groupby("uf")):
        area_out = {}
        for y in years:
            sy = sub[sub["ano"] == y]
            year_out = {}
            for gid, sg in sy.groupby("grupo"):
                year_out[gid] = {
                    "sexo": [int(sg.loc[sg["sexo"] == s, "n"].sum()) for s in SEXES],
                    "faixa": [int(sg.loc[sg["faixa"] == f, "n"].sum()) for f in AGE_BANDS],
                }
            area_out[str(y)] = year_out
        out[area] = area_out
    return out


def _groups(defs, cid: bool = True) -> list[dict]:
    out = []
    for g in defs:
        d = {"id": g[0], "label": g[1]}
        if cid:
            d["cid"] = f"{g[2]}–{g[3]}" if g[2] != g[3] else g[2]
        out.append(d)
    return out


def _dataset(df: pd.DataFrame, mun_index: pd.Index, mun_uf: pd.Series, years: list[int],
             groups: list[dict], cobertura=None, preliminar=None) -> dict:
    """Formato comum dos indicadores lidos pelo site."""
    ids = [g["id"] for g in groups]
    if df.empty:
        df = pd.DataFrame(columns=["mun", "ano", "grupo", "sexo", "faixa", "n"])
    out = {"years": years, "groups": groups, "counts": _matrix(df, mun_index, years, ids),
           "breakdown": _breakdown(df, mun_uf, years)}
    if cobertura is not None:
        out["cobertura"] = cobertura
    if preliminar is not None:
        out["preliminar"] = preliminar
    return out


def _rede(mun_index: pd.Index, years: list[int]) -> dict:
    """Tipo de leito (contagens por município de residência) e fluxo de pacientes
    (pares residência -> município da internação, só quando diferentes)."""
    leito, _ = _read_aggs("sih_leito")
    leito = leito[leito["mun"].isin(mun_index) & (leito["ano"] >= C.START_YEAR)]
    g = leito.groupby(["leito", "ano", "mun"])["n"].sum()
    counts = {}
    for gid, _, _ in C.LEITO_GROUPS:
        counts[gid] = {}
        for y in years:
            try:
                s = g.loc[(gid, y)]
            except KeyError:
                s = pd.Series(dtype=int)
            counts[gid][str(y)] = s.reindex(mun_index, fill_value=0).astype(int).tolist()

    fl, _ = _read_aggs("sih_fluxo")
    pos = {m: i for i, m in enumerate(mun_index)}
    fl = fl[(fl["ano"] >= C.START_YEAR) & (fl["mun"] != fl["mov"])
            & fl["mun"].isin(pos) & fl["mov"].isin(pos)]
    fl = fl.groupby(["ano", "mun", "mov"])["n"].sum().reset_index()
    fluxo = {}
    for y, sub in fl.groupby("ano"):
        # lista plana [residência, internação, n, ...] com índices da lista de municípios
        trip = pd.DataFrame({"r": sub["mun"].map(pos), "m": sub["mov"].map(pos), "n": sub["n"]})
        fluxo[str(int(y))] = trip.to_numpy(dtype=int).ravel().tolist()
    return {"years": years,
            "leito": {"groups": [{"id": g[0], "label": g[1]} for g in C.LEITO_GROUPS], "counts": counts},
            "fluxo": fluxo}


def _cnes_files(tipo: str) -> dict[tuple[str, int], tuple[int, "Path"]]:
    """(uf, ano) -> (mês, arquivo) do agregado mais recente de cada ano. Arquivos de
    competências superadas no mesmo ano (ex.: novembro, quando sai dezembro) são apagados."""
    best: dict = {}
    for f in sorted((C.AGG / f"cnes_{tipo.lower()}").glob("*.csv.gz")):
        k = f.name.replace(".csv.gz", "")  # STSP2412
        uf, year, mm = k[2:4], 2000 + int(k[4:6]), int(k[6:8])
        old = best.get((uf, year))
        if old is None or mm > old[0]:
            if old is not None:
                old[1].unlink(missing_ok=True)
            best[(uf, year)] = (mm, f)
        else:
            f.unlink(missing_ok=True)
    return best


def _sparse(s: pd.Series, pos: dict) -> list[int]:
    """[índice do município, valor, ...] só para valores diferentes de zero."""
    s = s[(s != 0) & s.index.isin(list(pos))]
    out: list[int] = []
    for m, v in s.items():
        out += [pos[m], int(round(v))]
    return out


def _cnes(mun_index: pd.Index) -> dict | None:
    """Estoque da rede (retrato do CNES em dezembro de cada ano, ou na competência
    mais recente do ano corrente). Um ano só entra quando os cinco arquivos
    (ST, HB, LT, PF, SR) das 27 UFs estão agregados."""
    files = {t: _cnes_files(t) for t in C.CNES_TIPOS}
    years = sorted({y for (_, y) in files["ST"]})
    years = [y for y in years
             if all(all((uf, y) in files[t] for uf in C.UFS) for t in C.CNES_TIPOS)]
    if not years:
        return None
    pos = {m: i for i, m in enumerate(mun_index)}

    def read(tipo: str, y: int) -> pd.DataFrame:
        return pd.concat((pd.read_csv(files[tipo][(uf, y)][1], dtype={"mun": str, "cnes": str})
                          for uf in C.UFS), ignore_index=True)

    caps_groups = [{"id": g[0], "label": g[1], "peso": g[3]} for g in C.CAPS_TIPOS]
    caps_groups.append({"id": C.CAPS_SEM_TIPO[0], "label": C.CAPS_SEM_TIPO[1], "peso": C.CAPS_SEM_TIPO[2]})
    peso = {g["id"]: g["peso"] for g in caps_groups}
    sets: dict = {
        "caps": {"groups": caps_groups, "counts": {g["id"]: {} for g in caps_groups}},
        "residencial": {"groups": [{"id": g[0], "label": g[1]} for g in C.SERV_RESIDENCIAL],
                        "counts": {g[0]: {} for g in C.SERV_RESIDENCIAL}},
        "leitos": {"groups": [{"id": g[0], "label": g[1]} for g in C.CNES_LEITOS],
                   "counts": {g[0]: {} for g in C.CNES_LEITOS}},
        "prof": {"groups": [{"id": g[0], "label": g[1]} for g in C.CNES_PROF],
                 "counts": {g[0]: {} for g in C.CNES_PROF}, "uf": {g[0]: {} for g in C.CNES_PROF}},
    }
    competencia = {}
    for y in years:
        mm = max(files["ST"][(uf, y)][0] for uf in C.UFS)
        competencia[str(y)] = f"{mm:02d}/{y}"
        st, hb = read("ST", y), read("HB", y)
        # CAPS: estabelecimento tipo 70 ou com habilitação de CAPS; tipo = habilitação de maior peso
        caps_hb = hb[hb["hab"].isin(peso)].copy()
        caps_hb["peso"] = caps_hb["hab"].map(peso)
        tipo = caps_hb.sort_values("peso").groupby("cnes").last()[["mun", "hab"]]
        units = pd.concat([tipo.reset_index(), st[["cnes", "mun"]].assign(hab=pd.NA)])
        units = units.drop_duplicates("cnes", keep="first")
        units["hab"] = units["hab"].fillna(C.CAPS_SEM_TIPO[0])
        g = units.groupby(["hab", "mun"]).size()
        for gid in sets["caps"]["counts"]:
            sets["caps"]["counts"][gid][str(y)] = _sparse(g.get(gid, pd.Series(dtype=int)), pos)
        sr = read("SR", y)
        res = sr.drop_duplicates(["cnes", "hab"])
        g = res.groupby(["hab", "mun"]).size()
        for gid in sets["residencial"]["counts"]:
            sets["residencial"]["counts"][gid][str(y)] = _sparse(g.get(gid, pd.Series(dtype=int)), pos)
        lt = read("LT", y)
        g = lt.groupby(["leito", "mun"])["sus"].sum()
        for gid in sets["leitos"]["counts"]:
            sets["leitos"]["counts"][gid][str(y)] = _sparse(g.get(gid, pd.Series(dtype=int)), pos)
        pf = read("PF", y)
        is_uf = pf["mun"].str.startswith("uf")
        g = pf[~is_uf].groupby(["prof", "mun"])["n"].sum()
        gu = pf[is_uf].groupby(["prof", "mun"])["n"].sum()
        for gid in sets["prof"]["counts"]:
            sets["prof"]["counts"][gid][str(y)] = _sparse(g.get(gid, pd.Series(dtype=int)), pos)
            # total distinto por UF (quem atua em mais de um município conta uma vez)
            sub = gu.get(gid, pd.Series(dtype=int))
            sets["prof"]["uf"][gid][str(y)] = {k[2:]: int(v) for k, v in sub.items()}
    return {"years": years, "competencia": competencia, "sets": sets}


def build() -> dict:
    muns = json.loads((C.DATA / "municipios.json").read_text())
    mun_index = pd.Index([m["id"] for m in muns])
    mun_uf = pd.Series({m["id"]: m["uf"] for m in muns})
    pop = load_population()
    meta: dict = {"gerado_em": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                  "fontes": {}}

    _dump("municipios.json", muns)

    # ---------------- SIH: internações por grupo CID F
    sih, keys = _read_aggs("sih")
    sih_keys = keys
    cobertura: dict[str, float] = {}
    if not sih.empty:
        sih = sih[sih["ano"] >= C.START_YEAR]
        dropped = int(sih.loc[~sih["mun"].isin(mun_index), "n"].sum())
        sih = sih[sih["mun"].isin(mun_index)]
        years = sorted(int(y) for y in sih["ano"].unique())
        months: dict[int, set] = {}
        for k in keys:  # RDSP2401
            uf, yy, mm = k[2:4], int(k[4:6]), int(k[6:8])
            months.setdefault(2000 + yy, set()).add((uf, mm))
        cobertura = {str(y): round(len(months.get(y, ())) / (27 * 12), 3) for y in years}
        ult = max(((2000 + int(k[4:6]), int(k[6:8])) for k in keys), default=None)
        _dump("sih.json", _dataset(sih, mun_index, mun_uf, years, _groups(C.CID_F_GROUPS),
                                   cobertura=cobertura))
        meta["fontes"]["sih"] = {"anos": years, "arquivos": len(keys), "cobertura": cobertura,
                                 "ultima_competencia": f"{ult[1]:02d}/{ult[0]}" if ult else None,
                                 "registros_sem_municipio_valido": dropped}

        # internações por lesão autoprovocada
        if _complete("sih_lesao", sih_keys):
            les, _ = _read_aggs("sih_lesao")
            les = les[(les["ano"] >= C.START_YEAR) & les["mun"].isin(mun_index)] if not les.empty else les
            _dump("sih_lesao.json", _dataset(les, mun_index, mun_uf, years,
                                             _groups(C.SUICIDE_METHODS, cid=False), cobertura=cobertura))
            meta["fontes"]["sih_lesao"] = {"anos": years, "cobertura": cobertura}

        # rede: tipo de leito e fluxo residência -> local da internação
        if _complete("sih_leito", sih_keys) and _complete("sih_fluxo", sih_keys):
            _dump("sih_rede.json", _rede(mun_index, years))
            meta["fontes"]["sih_rede"] = {"anos": years}

    # ---------------- SIM: suicídios por meio
    sim, keys = _read_aggs("sim")
    if not sim.empty:
        sim = sim[sim["ano"] >= C.START_YEAR]
        sim = sim[sim["mun"].isin(mun_index)]
        years = sorted(int(y) for y in sim["ano"].unique())
        prelim_years = sorted({int(k[-4:]) for k in keys if k.startswith("PRELIM_")})
        _dump("sim.json", _dataset(sim, mun_index, mun_uf, years,
                                   _groups(C.SUICIDE_METHODS, cid=False), preliminar=prelim_years))
        meta["fontes"]["sim"] = {"anos": years, "arquivos": len(keys),
                                 "anos_preliminares": prelim_years}

        # óbitos por transtornos mentais e comportamentais (causa básica F00-F99)
        if _complete("sim_tm", keys):
            tm, _ = _read_aggs("sim_tm")
            tm = tm[(tm["ano"] >= C.START_YEAR) & tm["mun"].isin(mun_index)] if not tm.empty else tm
            _dump("sim_tm.json", _dataset(tm, mun_index, mun_uf, years, _groups(C.CID_F_GROUPS),
                                          preliminar=prelim_years))
            meta["fontes"]["sim_tm"] = {"anos": years, "anos_preliminares": prelim_years}

    # ---------------- SINAN: notificações (lesão autoprovocada; intoxicação com intenção suicida)
    for name, defs in (("sinan_viol", C.VIOL_MEIOS), ("sinan_iexo", C.IEXO_AGENTES)):
        df, keys = _read_aggs(name)
        if df.empty:
            continue
        df = df[(df["ano"] >= C.START_YEAR) & df["mun"].isin(mun_index)]
        years = sorted(int(y) for y in df["ano"].unique())
        prelim_years = sorted({2000 + int(k[-2:]) for k in keys if k.startswith("PRELIM_")})
        _dump(f"{name}.json", _dataset(df, mun_index, mun_uf, years,
                                       [{"id": g[0], "label": g[1]} for g in defs],
                                       preliminar=prelim_years))
        meta["fontes"][name] = {"anos": years, "arquivos": len(keys), "anos_preliminares": prelim_years}

    # ---------------- RAAS: pessoas acompanhadas e atendimentos nos CAPS
    pac, keys = _read_aggs("raas_pac")
    if not pac.empty and _complete("raas_atend", keys):
        meses: dict[tuple[str, int], int] = {}  # (UF, ano) -> competências carregadas
        for k in keys:  # PSSP2401
            uf, y = k[2:4], 2000 + int(k[4:6])
            meses[(uf, y)] = meses.get((uf, y), 0) + 1
        years = sorted({y for _, y in meses if y >= C.START_YEAR})
        cob = {str(y): round(sum(v for (_, yy), v in meses.items() if yy == y) / (27 * 12), 3)
               for y in years}
        # só vai ao ar depois da carga inicial: anos anteriores ao corrente quase completos
        if years and all(cob[str(y)] >= 0.95 for y in years[:-1]):
            groups = _groups(C.CID_F_GROUPS) + [{"id": C.RAAS_OUTROS[0], "label": C.RAAS_OUTROS[1]}]
            pac = pac[(pac["ano"] >= C.START_YEAR) & pac["mun"].isin(mun_index)].copy()
            # média mensal no ano: soma das competências / competências carregadas da UF no ano
            div = [meses.get((u, int(a)), 12) for u, a in zip(pac["mun"].map(mun_uf), pac["ano"])]
            pac["n"] = pac["n"] / pd.Series(div, index=pac.index)
            _dump("raas_pac.json", _dataset(pac, mun_index, mun_uf, years, groups, cobertura=cob))
            at, _ = _read_aggs("raas_atend")
            at = at[(at["ano"] >= C.START_YEAR) & at["mun"].isin(mun_index)]
            _dump("raas_atend.json", _dataset(at, mun_index, mun_uf, years, groups, cobertura=cob))
            ult = max(((2000 + int(k[4:6]), int(k[6:8])) for k in keys))
            for name in ("raas_pac", "raas_atend"):
                meta["fontes"][name] = {"anos": years, "arquivos": len(keys), "cobertura": cob,
                                        "ultima_competencia": f"{ult[1]:02d}/{ult[0]}"}
        else:
            print(f"RAAS ainda em carga ({len(keys)} arquivos): não publicado. Cobertura: {cob}")

    # ---------------- CNES: estoque da rede de atenção psicossocial
    cnes = _cnes(mun_index)
    if cnes:
        _dump("cnes.json", cnes)
        meta["fontes"]["cnes"] = {"anos": cnes["years"], "competencias": cnes["competencia"]}

    # ---------------- população alinhada
    all_years = sorted({y for f in meta["fontes"].values() for y in f["anos"]})
    pop_out = {}
    for y in all_years:
        col = pop[y] if y in pop.columns else pop[pop.columns.max()]
        pop_out[str(y)] = col.reindex(mun_index).fillna(0).astype(int).tolist()
    _dump("populacao.json", {"years": all_years, "pop": pop_out})
    # ---------------- contexto por estado (PNS/IBGE): estimativas amostrais por UF e capital
    ctx = C.DATA / "contexto.json"
    if ctx.exists():
        doc = json.loads(ctx.read_text())
        _dump("contexto.json", doc)
        meta["fontes"]["contexto"] = {"anos": sorted({y for i in doc["indicadores"] for y in i["anos"]}),
                                      "indicadores": [i["id"] for i in doc["indicadores"]],
                                      "baixado_em": doc["baixado_em"]}

    _dump("meta.json", meta)
    return meta


if __name__ == "__main__":
    print(json.dumps(build(), indent=2, ensure_ascii=False))
