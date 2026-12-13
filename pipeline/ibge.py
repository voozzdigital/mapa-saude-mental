"""População residente (SIDRA/IBGE), malhas e lista de municípios."""
from __future__ import annotations

import json
import time

import pandas as pd
import requests

from . import config as C

SIDRA = "https://apisidra.ibge.gov.br/values"
MALHAS = "https://servicodados.ibge.gov.br/api/v3/malhas/paises/BR"
LOCALIDADES = "https://servicodados.ibge.gov.br/api/v1/localidades/municipios"

POP_CSV = C.DATA / "populacao.csv"


def _get(url: str, params: dict | None = None, tries: int = 4):
    for i in range(tries):
        try:
            r = requests.get(url, params=params, timeout=180)
            r.raise_for_status()
            return r
        except requests.RequestException:
            if i == tries - 1:
                raise
            time.sleep(5 * (i + 1))


def _sidra_mun(table: int, var: int, year: int) -> pd.Series:
    rows = _get(f"{SIDRA}/t/{table}/n6/all/v/{var}/p/{year}").json()[1:]
    s = pd.Series({r["D1C"][:6]: r["V"] for r in rows})
    return pd.to_numeric(s, errors="coerce").dropna().astype(int)


def update_population(last_year: int) -> pd.DataFrame:
    """Gera data/populacao.csv (mun6 × ano), de START_YEAR até last_year.

    Estimativas: tabela 6579. Censo 2022: tabela 4709. Anos sem estimativa
    são interpolados linearmente; anos após o último disponível repetem o último.
    """
    meta = _get(f"{SIDRA}/t/6579/n1/all/v/9324/p/all").json()[1:]
    est_years = sorted(int(r["D3C"]) for r in meta)
    cols = {}
    for y in range(C.START_YEAR, last_year + 1):
        if y == 2022:
            cols[y] = _sidra_mun(4709, 93, 2022)
        elif y in est_years:
            cols[y] = _sidra_mun(6579, 9324, y)
        print(f"  população {y}: {'ok' if y in cols else 'interpolar'}")
    df = pd.DataFrame(cols)
    df = df.reindex(columns=range(C.START_YEAR, last_year + 1))
    df = df.T.interpolate(method="index", limit_area="inside").ffill().bfill().T
    df = df.round().astype("Int64")
    df.index.name = "mun"
    df.columns = [str(c) for c in df.columns]
    df.sort_index().to_csv(POP_CSV)
    return df


def load_population() -> pd.DataFrame:
    df = pd.read_csv(POP_CSV, dtype={"mun": str}).set_index("mun")
    df.columns = [int(c) for c in df.columns]
    return df


def update_geo() -> None:
    """Malhas (TopoJSON) de municípios e UFs + lista de nomes de municípios."""
    C.WEB_DATA.mkdir(parents=True, exist_ok=True)
    for level, fname in (("municipio", "municipios.topo.json"), ("UF", "ufs.topo.json")):
        r = _get(MALHAS, {"formato": "application/json", "intrarregiao": level,
                          "qualidade": "minima"})
        (C.WEB_DATA / fname).write_bytes(r.content)
    muns = _get(LOCALIDADES).json()
    out = []
    for m in muns:
        try:
            uf = m["microrregiao"]["mesorregiao"]["UF"]["sigla"]
        except (TypeError, KeyError):
            uf = m["regiao-imediata"]["regiao-intermediaria"]["UF"]["sigla"]
        out.append({"id": str(m["id"])[:6], "nome": m["nome"], "uf": uf})
    out.sort(key=lambda x: x["id"])
    (C.DATA / "municipios.json").write_text(json.dumps(out, ensure_ascii=False, indent=0))
