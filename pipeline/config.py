"""Configuração central do pipeline: períodos, grupos diagnósticos e caminhos."""
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
AGG = DATA / "agg"
CACHE = ROOT / ".cache"           # downloads temporários (não versionados)
WEB_DATA = ROOT / "web" / "public" / "data"
MANIFEST = DATA / "manifest.json"

START_YEAR = 2015  # primeiro ano incluído na série

FTP_HOST = "ftp.datasus.gov.br"

UFS = ["AC", "AL", "AM", "AP", "BA", "CE", "DF", "ES", "GO", "MA", "MG", "MS", "MT",
       "PA", "PB", "PE", "PI", "PR", "RJ", "RN", "RO", "RR", "RS", "SC", "SE", "SP", "TO"]

UF_CODES = {"RO": 11, "AC": 12, "AM": 13, "RR": 14, "PA": 15, "AP": 16, "TO": 17,
            "MA": 21, "PI": 22, "CE": 23, "RN": 24, "PB": 25, "PE": 26, "AL": 27,
            "SE": 28, "BA": 29, "MG": 31, "ES": 32, "RJ": 33, "SP": 35, "PR": 41,
            "SC": 42, "RS": 43, "MS": 50, "MT": 51, "GO": 52, "DF": 53}

# Grupos do Capítulo V da CID-10 (F00-F99), usados para internações (SIH).
# (id, rótulo, prefixo inicial, prefixo final) — comparação por 3 caracteres.
CID_F_GROUPS = [
    ("f00_f09", "Transtornos mentais orgânicos (inclui demências)", "F00", "F09"),
    ("f10", "Uso de álcool", "F10", "F10"),
    ("f11_f19", "Uso de outras substâncias psicoativas", "F11", "F19"),
    ("f20_f29", "Esquizofrenia e transtornos psicóticos", "F20", "F29"),
    ("f30_f39", "Transtornos do humor (depressão, bipolar)", "F30", "F39"),
    ("f40_f48", "Ansiedade e transtornos relacionados ao estresse", "F40", "F48"),
    ("f50_f59", "Síndromes comportamentais (alimentares, sono etc.)", "F50", "F59"),
    ("f60_f69", "Transtornos de personalidade", "F60", "F69"),
    ("f70_f79", "Deficiência intelectual", "F70", "F79"),
    ("f80_f99", "Transtornos do desenvolvimento e da infância/adolescência", "F80", "F99"),
]

# Suicídio (SIM): lesão autoprovocada intencionalmente X60-X84 + sequelas Y87.0
SUICIDE_METHODS = [
    ("intoxicacao", "Intoxicação/envenenamento", "X60", "X69"),
    ("enforcamento", "Enforcamento, estrangulamento, sufocação", "X70", "X70"),
    ("arma_fogo", "Arma de fogo", "X72", "X74"),
    ("outros", "Outros meios", "X71", "X84"),  # restante (X71, X75-X84, Y870)
]


def cid_f_group(cid: str):
    c = (cid or "").strip().upper()[:3]
    if len(c) < 3 or not c.startswith("F"):
        return None
    for gid, _, lo, hi in CID_F_GROUPS:
        if lo <= c <= hi:
            return gid
    return None


def suicide_method(cid: str):
    c = (cid or "").strip().upper()
    c3 = c[:3]
    if c[:4] == "Y870":
        return "outros"
    if not ("X60" <= c3 <= "X84"):
        return None
    if "X60" <= c3 <= "X69":
        return "intoxicacao"
    if c3 == "X70":
        return "enforcamento"
    if "X72" <= c3 <= "X74":
        return "arma_fogo"
    return "outros"


def norm_mun(code) -> str | None:
    """Normaliza código de município para 6 dígitos (padrão DATASUS)."""
    s = str(code or "").strip()
    if not s.isdigit() or len(s) < 6:
        return None
    s = s[:6]
    if s.startswith("53"):
        return "530010"  # Distrito Federal (regiões administrativas antigas)
    if s.endswith("0000"):
        return None  # município ignorado
    return s
