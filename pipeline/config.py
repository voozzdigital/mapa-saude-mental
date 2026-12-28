"""Configuração central do pipeline: períodos, grupos diagnósticos e caminhos."""
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
AGG = DATA / "agg"
CACHE = ROOT / ".cache"           # downloads temporários (não versionados)
WEB_DATA = ROOT / "web" / "public" / "data"
MANIFEST = DATA / "manifest.json"

START_YEAR = 2015  # primeiro ano incluído na série

# Versão do formato dos agregados, por fonte. Ao mudar o que é extraído dos
# arquivos de uma fonte, aumente o número dela: o pipeline reprocessa (uma vez)
# os arquivos daquela fonte com versão menor.
# sih/sim 1: internações F00-F99; suicídio
# sih/sim 2: + lesão autoprovocada, tipo de leito, fluxo; óbitos F00-F99
# cnes 1: CAPS (estabelecimentos + habilitações), leitos de saúde mental, profissionais
# cnes_pf 2: profissionais distintos pelo CPF (CPF_PROF); CPFUNICO é só um indicador
# Arquivos do CNES usam a chave "cnes_<tipo>" quando houver; senão, "cnes".
# sinan 1: notificações de lesão autoprovocada (VIOL) e intoxicação com intenção suicida (IEXO)
# raas 1: atendimentos e pessoas acompanhadas nos CAPS (RAAS psicossocial, SIA/SUS)
AGG_VERSION = {"sih": 2, "sim": 2, "cnes": 1, "cnes_pf": 2, "sinan": 1, "raas": 1}


def agg_version(source: str, key: str) -> int:
    if source == "cnes":
        return AGG_VERSION.get(f"cnes_{key[:2].lower()}", AGG_VERSION["cnes"])
    return AGG_VERSION[source]

# Agregados gerados a partir de cada fonte (diretórios em data/agg/)
AGG_OUTPUTS = {
    "sih": ["sih", "sih_lesao", "sih_leito", "sih_fluxo"],
    "sim": ["sim", "sim_tm"],
    "raas": ["raas_pac", "raas_atend"],
}
# estabelecimentos, habilitações, leitos, profissionais, serviços especializados
CNES_TIPOS = ["ST", "HB", "LT", "PF", "SR"]


def agg_outputs(source: str, key: str) -> list[str]:
    """Diretórios de agregado que um arquivo de origem gera."""
    if source == "cnes":
        return [f"cnes_{key[:2].lower()}"]
    if source == "sinan":  # VIOLBR24, PRELIM_IEXOBR25
        return [f"sinan_{key.removeprefix('PRELIM_')[:4].lower()}"]
    return AGG_OUTPUTS[source]


# ---------------------------------------------------------------- RAAS (SIA/SUS)
# Diagnóstico principal fora do capítulo F (ou não informado) nas RAAS psicossociais
RAAS_OUTROS = ("outros", "Outros diagnósticos ou não informado")

# ---------------------------------------------------------------- SINAN
# Agravos usados: violência interpessoal/autoprovocada e intoxicação exógena
SINAN_AGRAVOS = ["VIOL", "IEXO"]
# VIOL com LES_AUTOP = 1. Meio pelo primeiro campo AG_* marcado como "1", nesta ordem.
VIOL_MEIOS = [
    ("envenenamento", "Envenenamento ou intoxicação", "AG_ENVEN"),
    ("enforcamento", "Enforcamento", "AG_ENFOR"),
    ("perfurocortante", "Objeto perfurocortante", "AG_CORTE"),
    ("outros", "Outros meios ou não informado", None),
]
# IEXO com CIRCUNSTAN = 10 (tentativa de suicídio), por grupo do agente tóxico (AGENTE_TOX)
IEXO_AGENTES = [
    ("medicamento", "Medicamentos", {"01"}),
    ("agrotoxico", "Agrotóxicos e raticidas", {"02", "03", "04", "05"}),
    ("drogas", "Drogas de abuso", {"11"}),
    ("outros", "Outros agentes ou não informado", None),
]
IEXO_TENTATIVA_SUICIDIO = "10"

# ---------------------------------------------------------------- CNES
# Tipo de estabelecimento (TP_UNID) 70 = Centro de Atenção Psicossocial
CNES_TP_CAPS = "70"
# Habilitações (SGRUPHAB, tabela tbSubGruposHabilitacao do CNES)
CAPS_TIPOS = [
    # (id, rótulo, códigos de habilitação, peso no indicador de cobertura do MS)
    ("caps_i", "CAPS I", {"0616"}, 0.5),
    ("caps_ii", "CAPS II", {"0617"}, 1.0),
    ("caps_iii", "CAPS III", {"0618"}, 1.5),
    ("caps_inf", "CAPS infantil (CAPSi)", {"0620"}, 1.0),
    ("caps_ad", "CAPS álcool e drogas (AD)", {"0619"}, 1.0),
    ("caps_ad3", "CAPS AD III e AD IV", {"0635", "0637"}, 1.5),
]
CAPS_SEM_TIPO = ("caps_outro", "CAPS sem habilitação de tipo", 0.0)
# Serviço especializado 115 (atenção psicossocial), classificação SERV_ESP + CLASS_SR
SERV_RESIDENCIAL = [
    ("srt", "Residências terapêuticas", {"115004", "115005"}),
    ("ua", "Unidades de acolhimento", {"115006", "115007"}),
]
# Leitos (CODLEITO): 47 psiquiatria; 87 saúde mental (clínico, hospital geral); 73 saúde mental (hospital-dia)
CNES_LEITOS = [
    ("psiq", "Leitos de psiquiatria", "47"),
    ("sm_hg", "Leitos de saúde mental em hospital geral", "87"),
    ("hd", "Hospital-dia em saúde mental", "73"),
]
# Ocupações (CBO 2002)
CNES_PROF = [
    ("psiquiatra", "Psiquiatras", lambda cbo: cbo in ("225133", "223153")),
    ("psicologo", "Psicólogos", lambda cbo: cbo.startswith("2515")),
]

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


# Especialidade do leito no SIH (campo ESPEC), agrupada para saúde mental.
# Códigos da tabela de especialidades de leito do SIH/SUS.
LEITO_GROUPS = [
    ("psiq", "Leito de psiquiatria", {"05"}),
    ("sm_hg", "Leito de saúde mental em hospital geral", {"87"}),
    ("hd", "Hospital-dia em saúde mental", {"14"}),
    ("outro", "Outros leitos (clínico, pediátrico, UTI etc.)", None),  # restante
]


def leito_group(espec: str) -> str:
    c = (espec or "").strip()
    c = c.zfill(2) if c.isdigit() else c
    for gid, _, codes in LEITO_GROUPS:
        if codes and c in codes:
            return gid
    return "outro"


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
