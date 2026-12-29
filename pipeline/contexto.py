"""Contexto por estado: estimativas da Pesquisa Nacional de Saúde (PNS/IBGE).

Pesquisa amostral: só há estimativas para Brasil, estados e capitais, com intervalo
de confiança de 95% e coeficiente de variação. Nunca vira dado municipal no site.
Fonte: API de agregados do IBGE (as mesmas tabelas do SIDRA)."""
from __future__ import annotations

import json
from datetime import date, datetime, timezone

from . import config as C
from .ibge import _get

API = "https://servicodados.ibge.gov.br/api/v3/agregados"
RAW = C.DATA / "contexto.json"
REFRESH_DAYS = 30
UF_BY_CODE = {str(v): k for k, v in C.UF_CODES.items()}

# indicador -> tabelas (uma por edição, quando o IBGE separou) com as variáveis
# [percentual, limite inferior IC95, limite superior IC95, coeficiente de variação]
PNS = [
    {"id": "pns_dep", "titulo": "Depressão diagnosticada",
     "denominador": "dos adultos de 18 anos ou mais",
     "descricao": "Adultos que referem diagnóstico de depressão feito por médico ou profissional de saúde mental",
     "tabelas": [(4694, [4642, 4643, 4644, 4943])]},
    {"id": "pns_dep_assist", "titulo": "Assistência médica para depressão",
     "denominador": "das pessoas com depressão",
     "descricao": "Entre os adultos com diagnóstico de depressão, os que receberam assistência médica para depressão nos últimos 12 meses",
     "tabelas": [(4774, [4660, 4661, 4662, 4949])]},
    {"id": "pns_dep_psico", "titulo": "Psicoterapia para depressão",
     "denominador": "das pessoas com depressão",
     "descricao": "Entre os adultos com diagnóstico de depressão, os que fazem psicoterapia",
     "tabelas": [(4767, [4654, 4655, 4656, 4947])]},
    {"id": "pns_dep_med", "titulo": "Medicamento para depressão",
     "denominador": "das pessoas com depressão",
     "descricao": "Entre os adultos com diagnóstico de depressão, os que usam medicamento para depressão",
     "nota": "Em 2013 a pergunta era se usa medicamento; em 2019, se usou nas duas semanas anteriores à entrevista. Compare as edições com cautela.",
     "tabelas": [(4716, [4648, 4649, 4650, 4945]), (7891, [11157, 11158, 11159, 11160])]},
    {"id": "pns_dep_limit", "titulo": "Limitação intensa por depressão",
     "denominador": "das pessoas com depressão",
     "descricao": "Entre os adultos com diagnóstico de depressão, os que têm limitação intensa ou muito intensa nas atividades habituais por causa da depressão",
     "tabelas": [(4688, [4672, 4673, 4674, 4953])]},
]
SEXO = {"6794": "T", "110095": "M", "110096": "F"}


def _area(loc: dict) -> str | None:
    lvl, lid = loc["nivel"]["id"], str(loc["id"])
    if lvl == "N1":
        return "BR"
    if lvl == "N3":
        return UF_BY_CODE.get(lid)
    if lvl == "N6":
        return "c" + lid[:6]  # capital, código de município com 6 dígitos
    return None


def _num(v: str):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None  # "-", "..." etc.


def fetch_indicator(ind: dict) -> dict:
    valores: dict = {}  # ano -> área -> [p, li, ls, cv]
    sexo: dict = {}     # ano -> área -> {"F": p, "M": p}
    for tab, vars_ in ind["tabelas"]:
        url = (f"{API}/{tab}/periodos/all/variaveis/{'|'.join(map(str, vars_))}"
               f"?localidades=N1[all]|N3[all]|N6[all]&classificacao=2[all]|1[6795]")
        res = _get(url).json()
        for k, v in enumerate(res):
            slot = vars_.index(int(v["id"]))
            for r in v["resultados"]:
                sx = SEXO.get(next(iter(r["classificacoes"][0]["categoria"])), None) if r["classificacoes"] else "T"
                if sx is None:
                    continue
                for s in r["series"]:
                    area = _area(s["localidade"])
                    if not area:
                        continue
                    for ano, val in s["serie"].items():
                        x = _num(val)
                        if sx == "T":
                            valores.setdefault(ano, {}).setdefault(area, [None] * 4)[slot] = x
                        elif slot == 0 and not area.startswith("c"):
                            sexo.setdefault(ano, {}).setdefault(area, {})[sx] = x
    anos = sorted(int(a) for a in valores)
    if not anos or "BR" not in valores[str(anos[-1])]:
        raise ValueError(f"PNS {ind['id']}: resposta sem dados")
    out = {k: ind[k] for k in ("id", "titulo", "denominador", "descricao") if k in ind}
    if "nota" in ind:
        out["nota"] = ind["nota"]
    out.update({"anos": anos, "tabelas": [t for t, _ in ind["tabelas"]], "valores": valores, "sexo": sexo})
    return out


def update(force: bool = False) -> None:
    """Baixa de novo no máximo a cada REFRESH_DAYS; se falhar, mantém o arquivo anterior."""
    if RAW.exists() and not force:
        old = json.loads(RAW.read_text())
        age = (date.today() - date.fromisoformat(old["baixado_em"][:10])).days
        if age < REFRESH_DAYS:
            return
    try:
        inds = [fetch_indicator(i) for i in PNS]
    except Exception as e:  # noqa: BLE001
        if RAW.exists():
            print(f"[aviso] PNS não atualizada, mantendo a anterior: {e!r}")
            return
        print(f"[aviso] PNS indisponível: {e!r}")
        return
    doc = {"baixado_em": datetime.now(timezone.utc).isoformat(timespec="seconds"),
           "fonte": "IBGE, Pesquisa Nacional de Saúde (PNS), tabelas do SIDRA",
           "indicadores": inds}
    RAW.write_text(json.dumps(doc, ensure_ascii=False, indent=1))
    print(f"PNS: {len(inds)} indicadores ({', '.join(str(a) for a in sorted({y for i in inds for y in i['anos']}))}).")
