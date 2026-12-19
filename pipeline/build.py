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
    if source.startswith("sim"):
        # o arquivo final do SIM substitui o preliminar do mesmo UF-ano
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
            out[gid][str(y)] = s.reindex(mun_index, fill_value=0).astype(int).tolist()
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

    # ---------------- população alinhada
    all_years = sorted({y for f in meta["fontes"].values() for y in f["anos"]})
    pop_out = {}
    for y in all_years:
        col = pop[y] if y in pop.columns else pop[pop.columns.max()]
        pop_out[str(y)] = col.reindex(mun_index).fillna(0).astype(int).tolist()
    _dump("populacao.json", {"years": all_years, "pop": pop_out})
    _dump("meta.json", meta)
    return meta


if __name__ == "__main__":
    print(json.dumps(build(), indent=2, ensure_ascii=False))
