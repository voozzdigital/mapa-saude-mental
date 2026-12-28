"""Acesso ao FTP do DATASUS e agregação de cada arquivo .dbc.

Cada arquivo de origem (ex.: RDSP2401.dbc) vira um CSV pequeno e agregado em
data/agg/<fonte>/ com contagens por município de residência, ano, grupo, sexo e
faixa etária. Nenhum microdado individual é guardado no repositório.
"""
from __future__ import annotations

import ftplib
import gzip
import io
import re
import time
from dataclasses import dataclass
from pathlib import Path

import pandas as pd
from dbfread import DBF
import pyreaddbc

from . import config as C

SIH_DIR = "/dissemin/publicos/SIHSUS/200801_/Dados"
SIM_FINAL_DIR = "/dissemin/publicos/SIM/CID10/DORES"
SIM_PRELIM_DIR = "/dissemin/publicos/SIM/PRELIM/DORES"
CNES_DIR = "/dissemin/publicos/CNES/200508_/Dados"
SIA_DIR = "/dissemin/publicos/SIASUS/200801_/Dados"
SINAN_FINAL_DIR = "/dissemin/publicos/SINAN/DADOS/FINAIS"
SINAN_PRELIM_DIR = "/dissemin/publicos/SINAN/DADOS/PRELIM"

AGE_BANDS = ["0-14", "15-29", "30-49", "50-69", "70+"]


@dataclass
class RemoteFile:
    source: str      # "sih" | "sim" | "cnes"
    directory: str
    name: str        # nome no FTP
    key: str         # chave no manifest / nome do agregado
    size: int
    year: int
    uf: str
    month: int | None = None
    prelim: bool = False


# ---------------------------------------------------------------- FTP

def connect() -> ftplib.FTP:
    last = None
    for attempt in range(5):
        try:
            ftp = ftplib.FTP(C.FTP_HOST, timeout=120)
            ftp.login()
            ftp.voidcmd("TYPE I")
            return ftp
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(10 * (attempt + 1))
    raise RuntimeError(f"Não foi possível conectar ao FTP do DATASUS: {last}")


def _sizes(ftp: ftplib.FTP, directory: str) -> dict[str, int]:
    """Lista arquivos e tamanhos de um diretório (MLSD, ou LIST como reserva)."""
    out: dict[str, int] = {}
    try:
        for name, facts in ftp.mlsd(directory, facts=["size", "type"]):
            if facts.get("type") == "file":
                out[name] = int(facts.get("size", 0))
        if out:
            return out
    except ftplib.error_perm:
        pass
    lines: list[str] = []
    ftp.retrlines(f"LIST {directory}", lines.append)
    for ln in lines:
        parts = ln.split()
        if len(parts) < 4:
            continue
        name = parts[-1]
        # formato Windows/IIS: 01-15-24  10:00AM  123456 RDSP2401.dbc
        # formato Unix:        -rw-r--r-- 1 ftp ftp 123456 Jan 15 10:00 RDSP2401.dbc
        size = next((int(p) for p in parts[:-1][::-1] if p.isdigit() and len(p) > 2), 0)
        if "<DIR>" in parts:
            continue
        out[name] = size
    return out


def list_remote(ftp: ftplib.FTP) -> list[RemoteFile]:
    files: list[RemoteFile] = []
    rx_sih = re.compile(r"^RD([A-Z]{2})(\d{2})(\d{2})\.DBC$", re.I)
    for name, size in _sizes(ftp, SIH_DIR).items():
        m = rx_sih.match(name)
        if not m:
            continue
        uf, yy, mm = m.group(1).upper(), int(m.group(2)), int(m.group(3))
        year = 2000 + yy
        if uf not in C.UFS or year < C.START_YEAR or not 1 <= mm <= 12:
            continue
        files.append(RemoteFile("sih", SIH_DIR, name, f"RD{uf}{yy:02d}{mm:02d}", size,
                                year, uf, mm))

    rx_sim = re.compile(r"^DO([A-Z]{2})(\d{4})\.DBC$", re.I)
    for directory, prelim in ((SIM_FINAL_DIR, False), (SIM_PRELIM_DIR, True)):
        try:
            listing = _sizes(ftp, directory)
        except ftplib.all_errors as e:  # diretório preliminar pode não existir
            print(f"[aviso] não consegui listar {directory}: {e}")
            continue
        for name, size in listing.items():
            m = rx_sim.match(name)
            if not m:
                continue
            uf, year = m.group(1).upper(), int(m.group(2))
            if uf not in C.UFS or year < C.START_YEAR:
                continue
            key = ("PRELIM_" if prelim else "") + f"DO{uf}{year}"
            files.append(RemoteFile("sim", directory, name, key, size, year, uf,
                                    prelim=prelim))
    files.extend(list_cnes(ftp))
    files.extend(list_sinan(ftp))
    files.extend(list_raas(ftp))
    return files


def list_raas(ftp: ftplib.FTP) -> list[RemoteFile]:
    """RAAS psicossocial do SIA/SUS (PS{UF}{AA}{MM}.dbc), mensal por UF."""
    files: list[RemoteFile] = []
    rx = re.compile(r"^PS([A-Z]{2})(\d{2})(\d{2})\.DBC$", re.I)
    try:
        listing = _sizes(ftp, SIA_DIR)
    except ftplib.all_errors as e:
        print(f"[aviso] não consegui listar {SIA_DIR}: {e}")
        return files
    for name, size in listing.items():
        m = rx.match(name)
        if not m:
            continue
        uf, yy, mm = m.group(1).upper(), int(m.group(2)), int(m.group(3))
        year = 2000 + yy
        if uf not in C.UFS or year < C.START_YEAR or not 1 <= mm <= 12:
            continue
        files.append(RemoteFile("raas", SIA_DIR, name, f"PS{uf}{yy:02d}{mm:02d}", size, year, uf, mm))
    return files


def list_sinan(ftp: ftplib.FTP) -> list[RemoteFile]:
    """Arquivos nacionais anuais do SINAN (ex.: VIOLBR24.dbc); preliminares com prefixo PRELIM_."""
    files: list[RemoteFile] = []
    rx = re.compile(rf"^({'|'.join(C.SINAN_AGRAVOS)})BR(\d{{2}})\.DBC$", re.I)
    for directory, prelim in ((SINAN_FINAL_DIR, False), (SINAN_PRELIM_DIR, True)):
        try:
            listing = _sizes(ftp, directory)
        except ftplib.all_errors as e:
            print(f"[aviso] não consegui listar {directory}: {e}")
            continue
        for name, size in listing.items():
            m = rx.match(name)
            if not m:
                continue
            agravo, year = m.group(1).upper(), 2000 + int(m.group(2))
            if year < C.START_YEAR:
                continue
            key = ("PRELIM_" if prelim else "") + f"{agravo}BR{year % 100:02d}"
            files.append(RemoteFile("sinan", directory, name, key, size, year, "BR", prelim=prelim))
    return files


def list_cnes(ftp: ftplib.FTP) -> list[RemoteFile]:
    """CNES é mensal e cumulativo (retrato do cadastro na competência): basta
    dezembro de cada ano e a competência mais recente do ano corrente."""
    files: list[RemoteFile] = []
    for tipo in C.CNES_TIPOS:
        directory = f"{CNES_DIR}/{tipo}"
        rx = re.compile(rf"^{tipo}([A-Z]{{2}})(\d{{2}})(\d{{2}})\.DBC$", re.I)
        found: dict[str, list[tuple[int, int, str, int]]] = {}
        for name, size in _sizes(ftp, directory).items():
            m = rx.match(name)
            if not m:
                continue
            uf, year, mm = m.group(1).upper(), 2000 + int(m.group(2)), int(m.group(3))
            if uf in C.UFS and year >= C.START_YEAR and 1 <= mm <= 12:
                found.setdefault(uf, []).append((year, mm, name, size))
        for uf, lst in found.items():
            latest = max(lst)[:2]
            for year, mm, name, size in lst:
                if mm == 12 or (year, mm) == latest:
                    files.append(RemoteFile("cnes", directory, name,
                                            f"{tipo}{uf}{year % 100:02d}{mm:02d}", size, year, uf, mm))
    return files


DOWNLOAD_MAX_S = 15 * 60  # um arquivo que não termina em 15 min fica para a próxima execução


def download(ftp: ftplib.FTP, rf: RemoteFile, dest: Path) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(".part")
    deadline = time.monotonic() + DOWNLOAD_MAX_S

    with open(tmp, "wb") as fh:
        def write(chunk: bytes) -> None:
            if time.monotonic() > deadline:  # transferência a conta-gotas
                raise TimeoutError(f"download de {rf.name} passou de {DOWNLOAD_MAX_S // 60} min")
            fh.write(chunk)

        ftp.retrbinary(f"RETR {rf.directory}/{rf.name}", write, blocksize=1 << 16)
    tmp.rename(dest)
    return dest


# ---------------------------------------------------------------- leitura

def read_dbc(path: Path, columns: list[str]) -> pd.DataFrame:
    dbf = path.with_suffix(".dbf")
    pyreaddbc.dbc2dbf(str(path), str(dbf))
    try:
        table = DBF(str(dbf), encoding="latin-1", char_decode_errors="replace",
                    ignore_missing_memofile=True)
        # nomes de campo em maiúsculas ou minúsculas conforme o arquivo
        fields = {f.strip().upper(): f for f in table.field_names}  # há nomes com espaços à direita
        present = [c for c in columns if c.upper() in fields]
        rows = ({c: r.get(fields[c.upper()]) for c in present} for r in table)
        df = pd.DataFrame(rows, columns=present)
    finally:
        dbf.unlink(missing_ok=True)
    for c in columns:
        if c not in df.columns:
            df[c] = None
    return df.astype("string")


def _age_band(years: pd.Series) -> pd.Series:
    bins = [-1, 14, 29, 49, 69, 200]
    return pd.cut(years, bins=bins, labels=AGE_BANDS).astype("string").fillna("ign")


def _sih_age(idade: pd.Series, cod: pd.Series) -> pd.Series:
    n = pd.to_numeric(idade, errors="coerce")
    unit = cod.fillna("").str.strip()
    years = n.where(unit == "4")
    years = years.mask(unit == "5", n + 100)        # 100 anos ou mais
    years = years.mask(unit.isin(["2", "3"]), 0)    # dias / meses
    return _age_band(years)


def _sim_age(idade: pd.Series) -> pd.Series:
    s = idade.fillna("").str.strip().str.zfill(3)
    unit = s.str[0]
    val = pd.to_numeric(s.str[1:], errors="coerce")
    years = val.where(unit == "4")
    years = years.mask(unit == "5", val + 100)
    years = years.mask(unit.isin(["0", "1", "2", "3"]), 0)
    return _age_band(years)


SIH_DIAG_COLS = ["DIAG_PRINC", "DIAG_SECUN"] + [f"DIAGSEC{i}" for i in range(1, 10)]


def aggregate_sih(path: Path, rf: RemoteFile) -> dict[str, pd.DataFrame]:
    """Um arquivo RD gera quatro agregados (ver C.AGG_OUTPUTS["sih"])."""
    df = read_dbc(path, ["MUNIC_RES", "MUNIC_MOV", "SEXO", "IDADE", "COD_IDADE", "IDENT",
                         "DIAS_PERM", "VAL_TOT", "ESPEC"] + SIH_DIAG_COLS)
    # IDENT 5 = AIH de longa permanência (continuação): não é nova internação
    df = df[df["IDENT"].fillna("1").str.strip() != "5"].copy()
    df["mun"] = df["MUNIC_RES"].map(C.norm_mun)
    df = df[df["mun"].notna()].copy()
    sexo = df["SEXO"].fillna("").str.strip()
    df["sexo"] = sexo.map({"1": "M", "2": "F", "3": "F"}).fillna("I")
    df["faixa"] = _sih_age(df["IDADE"], df["COD_IDADE"])
    df["ano"] = rf.year
    df["mes"] = rf.month
    out: dict[str, pd.DataFrame] = {}

    # 1) internações por transtornos mentais (diagnóstico principal F00-F99)
    f = df.assign(grupo=df["DIAG_PRINC"].map(C.cid_f_group))
    f = f[f["grupo"].notna()].copy()
    f["dias"] = pd.to_numeric(f["DIAS_PERM"], errors="coerce").fillna(0)
    f["valor"] = pd.to_numeric(f["VAL_TOT"], errors="coerce").fillna(0)
    sih = (f.groupby(["mun", "ano", "mes", "grupo", "sexo", "faixa"], observed=True)
             .agg(n=("grupo", "size"), dias=("dias", "sum"), valor=("valor", "sum"))
             .reset_index())
    sih["valor"] = sih["valor"].round(2)
    out["sih"] = sih

    # 2) tipo de leito e 3) fluxo residência -> local da internação (mesmo recorte F00-F99)
    f["leito"] = f["ESPEC"].map(C.leito_group)
    out["sih_leito"] = (f.groupby(["mun", "ano", "leito"]).size().rename("n").reset_index())
    f["mov"] = f["MUNIC_MOV"].map(C.norm_mun)
    fl = f[f["mov"].notna()]
    out["sih_fluxo"] = (fl.groupby(["mun", "mov", "ano"]).size().rename("n").reset_index())

    # 4) internações por lesão autoprovocada: X60-X84/Y87.0 em qualquer diagnóstico
    #    (a causa externa costuma vir no diagnóstico secundário)
    meio = pd.Series(pd.NA, index=df.index, dtype="string")
    for col in SIH_DIAG_COLS:
        meio = meio.fillna(df[col].map(C.suicide_method).astype("string"))
    les = df.assign(grupo=meio)
    les = les[les["grupo"].notna()]
    out["sih_lesao"] = (les.groupby(["mun", "ano", "mes", "grupo", "sexo", "faixa"], observed=True)
                          .size().rename("n").reset_index())
    return out


def aggregate_sim(path: Path, rf: RemoteFile) -> dict[str, pd.DataFrame]:
    """Um arquivo DO gera dois agregados: suicídio (por meio) e óbitos F00-F99 (por grupo)."""
    df = read_dbc(path, ["CAUSABAS", "CODMUNRES", "SEXO", "IDADE", "DTOBITO"])
    df["mun"] = df["CODMUNRES"].map(C.norm_mun)
    df = df[df["mun"].notna()].copy()
    df["sexo"] = df["SEXO"].fillna("").str.strip().map({"1": "M", "2": "F"}).fillna("I")
    df["faixa"] = _sim_age(df["IDADE"])
    ano = pd.to_numeric(df["DTOBITO"].fillna("").str[-4:], errors="coerce")
    df["ano"] = ano.fillna(rf.year).astype(int)
    out = {}
    for name, fn in (("sim", C.suicide_method), ("sim_tm", C.cid_f_group)):
        d = df.assign(grupo=df["CAUSABAS"].map(fn))
        d = d[d["grupo"].notna()]
        out[name] = (d.groupby(["mun", "ano", "grupo", "sexo", "faixa"], observed=True)
                       .size().rename("n").reset_index())
    return out


# ---------------------------------------------------------------- RAAS

def _raas_age(dtnasc: pd.Series, year: int, month: int) -> pd.Series:
    """Idade em anos completos na competência, a partir de DTNASC (AAAAMMDD)."""
    s = dtnasc.fillna("").str.strip()
    by = pd.to_numeric(s.str[:4], errors="coerce").astype("float64")
    bm = pd.to_numeric(s.str[4:6], errors="coerce").astype("float64")
    years = year - by - (bm > month).astype("float64")
    years = years.where((by > 1880) & (years >= 0) & (years <= 120))
    return _age_band(years)


def aggregate_raas(path: Path, rf: RemoteFile) -> dict[str, pd.DataFrame]:
    """Pessoas distintas acompanhadas no mês (pelo CNS codificado, nunca guardado) e
    atendimentos aprovados, por município de residência, diagnóstico, sexo e idade."""
    df = read_dbc(path, ["MUNPAC", "CNS_PAC", "SEXOPAC", "DTNASC", "CIDPRI", "PA_QTDAPR"])
    if df.empty:
        raise ValueError("arquivo RAAS vazio")
    df["mun"] = df["MUNPAC"].map(C.norm_mun)
    df = df[df["mun"].notna()].copy()
    df["grupo"] = df["CIDPRI"].map(C.cid_f_group).fillna(C.RAAS_OUTROS[0])
    df["sexo"] = df["SEXOPAC"].fillna("").str.strip().str.upper().map({"M": "M", "F": "F"}).fillna("I")
    df["faixa"] = _raas_age(df["DTNASC"], rf.year, rf.month or 12)
    df["ano"], df["mes"] = rf.year, rf.month
    df["qtd"] = pd.to_numeric(df["PA_QTDAPR"], errors="coerce").fillna(0).astype(int)
    keys = ["mun", "ano", "mes", "grupo", "sexo", "faixa"]
    atend = df.groupby(keys, observed=True)["qtd"].sum().rename("n").reset_index()
    atend = atend[atend["n"] > 0]
    # uma pessoa conta uma vez no mês: fica o registro com mais atendimentos
    cns = df["CNS_PAC"].fillna("").str.strip()
    p = df[cns.str.len() > 0].assign(cns=cns).sort_values("qtd", ascending=False)
    p = p.drop_duplicates("cns")
    pac = p.groupby(keys, observed=True).size().rename("n").reset_index()
    if pac.empty and not df.empty:
        raise ValueError("RAAS sem CNS de paciente: layout mudou?")
    return {"raas_pac": pac, "raas_atend": atend}


# ---------------------------------------------------------------- SINAN

def _sinan_age(idade: pd.Series) -> pd.Series:
    """NU_IDADE_N no formato TNNN: 1 hora, 2 dia, 3 mês, 4 ano."""
    s = idade.fillna("").str.strip().str.zfill(4)
    unit = s.str[0]
    val = pd.to_numeric(s.str[1:], errors="coerce")
    years = val.where(unit == "4")
    years = years.mask(unit.isin(["1", "2", "3"]), 0)
    return _age_band(years)


def aggregate_sinan(path: Path, rf: RemoteFile) -> dict[str, pd.DataFrame]:
    """VIOL: notificações de lesão autoprovocada, por meio. IEXO: intoxicações com
    circunstância tentativa de suicídio, por grupo de agente tóxico."""
    agravo = rf.key.removeprefix("PRELIM_")[:4]
    base = ["ID_MN_RESI", "CS_SEXO", "NU_IDADE_N"]
    if agravo == "VIOL":
        meio_cols = [c for _g, _l, c in C.VIOL_MEIOS if c]
        df = read_dbc(path, base + ["LES_AUTOP"] + meio_cols)
        df = df[df["LES_AUTOP"].fillna("").str.strip() == "1"].copy()
        grupo = pd.Series(pd.NA, index=df.index, dtype="string")
        for gid, _l, col in C.VIOL_MEIOS:
            if col:
                grupo = grupo.mask(grupo.isna() & (df[col].fillna("").str.strip() == "1"), gid)
        df["grupo"] = grupo.fillna("outros")
    elif agravo == "IEXO":
        df = read_dbc(path, base + ["CIRCUNSTAN", "AGENTE_TOX"])
        circ = df["CIRCUNSTAN"].fillna("").str.strip().str.zfill(2)
        df = df[circ == C.IEXO_TENTATIVA_SUICIDIO].copy()
        ag = df["AGENTE_TOX"].fillna("").str.strip().str.zfill(2)
        df["grupo"] = "outros"
        for gid, _l, codes in C.IEXO_AGENTES:
            if codes:
                df.loc[ag.isin(codes), "grupo"] = gid
    else:
        raise ValueError(f"agravo SINAN desconhecido: {rf.key}")
    df["mun"] = df["ID_MN_RESI"].map(C.norm_mun)
    df = df[df["mun"].notna()].copy()
    df["sexo"] = df["CS_SEXO"].fillna("").str.strip().str.upper().map({"M": "M", "F": "F"}).fillna("I")
    df["faixa"] = _sinan_age(df["NU_IDADE_N"])
    df["ano"] = rf.year
    out = (df.groupby(["mun", "ano", "grupo", "sexo", "faixa"], observed=True)
             .size().rename("n").reset_index())
    return {f"sinan_{agravo.lower()}": out}


# ---------------------------------------------------------------- CNES

def _hab_group(code) -> str | None:
    code = str(code or "").strip().zfill(4)
    for gid, _label, codes, _peso in C.CAPS_TIPOS:
        if code in codes:
            return gid
    return None


def _prof_group(cbo) -> str | None:
    cbo = str(cbo or "").strip()
    for gid, _label, test in C.CNES_PROF:
        if test(cbo):
            return gid
    return None


def aggregate_cnes(path: Path, rf: RemoteFile) -> dict[str, pd.DataFrame]:
    """Um arquivo do CNES gera um agregado conforme o tipo (ST, HB, LT ou PF)."""
    tipo = rf.key[:2]
    comp = rf.year * 100 + (rf.month or 12)
    out_name = f"cnes_{tipo.lower()}"
    if tipo == "ST":
        # estabelecimentos do tipo CAPS (códigos CNES: o tipo vem das habilitações)
        df = read_dbc(path, ["CNES", "CODUFMUN", "TP_UNID"])
        df = df[df["TP_UNID"].fillna("").str.strip().str.zfill(2) == C.CNES_TP_CAPS].copy()
        df["mun"] = df["CODUFMUN"].map(C.norm_mun)
        df["cnes"] = df["CNES"].str.strip()
        out = df[df["mun"].notna()][["mun", "cnes"]].drop_duplicates()
        out["n"] = 1
    elif tipo == "HB":
        df = read_dbc(path, ["CNES", "CODUFMUN", "SGRUPHAB", "CMPT_INI", "CMPT_FIM"])
        df["hab"] = df["SGRUPHAB"].map(_hab_group)
        ini = pd.to_numeric(df["CMPT_INI"], errors="coerce").fillna(0)
        fim = pd.to_numeric(df["CMPT_FIM"], errors="coerce").fillna(999999)
        fim = fim.where(fim > 0, 999999)
        df = df[df["hab"].notna() & (ini <= comp) & (fim >= comp)].copy()
        df["mun"] = df["CODUFMUN"].map(C.norm_mun)
        df["cnes"] = df["CNES"].str.strip()
        out = df[df["mun"].notna()][["mun", "cnes", "hab"]].drop_duplicates()
        out["n"] = 1
    elif tipo == "LT":
        df = read_dbc(path, ["CODUFMUN", "CODLEITO", "QT_EXIST", "QT_SUS"])
        codes = {code: gid for gid, _l, code in C.CNES_LEITOS}
        df["leito"] = df["CODLEITO"].fillna("").str.strip().str.zfill(2).map(codes)
        df = df[df["leito"].notna()].copy()
        df["mun"] = df["CODUFMUN"].map(C.norm_mun)
        df = df[df["mun"].notna()]
        df["existentes"] = pd.to_numeric(df["QT_EXIST"], errors="coerce").fillna(0).astype(int)
        df["sus"] = pd.to_numeric(df["QT_SUS"], errors="coerce").fillna(0).astype(int)
        out = df.groupby(["mun", "leito"])[["existentes", "sus"]].sum().reset_index()
    elif tipo == "SR":
        # residências terapêuticas e unidades de acolhimento (serviço 115)
        df = read_dbc(path, ["CNES", "CODUFMUN", "SERV_ESP", "CLASS_SR"])
        serv = df["SERV_ESP"].fillna("").str.strip().str.zfill(3)
        cls = df["CLASS_SR"].fillna("").str.strip()
        code = cls.where(cls.str.len() == 6, serv + cls.str.zfill(3))
        groups = {c: gid for gid, _l, codes in C.SERV_RESIDENCIAL for c in codes}
        df["hab"] = code.map(groups)
        df = df[df["hab"].notna()].copy()
        df["mun"] = df["CODUFMUN"].map(C.norm_mun)
        df["cnes"] = df["CNES"].str.strip()
        out = df[df["mun"].notna()][["mun", "cnes", "hab"]].drop_duplicates()
        out["n"] = 1
    elif tipo == "PF":
        # profissionais que atendem ao SUS, contados uma vez por município e uma vez
        # por estado (mun = "uf" + código da UF). O CPF só serve para não contar a
        # mesma pessoa duas vezes: o agregado guarda apenas as contagens.
        df = read_dbc(path, ["CODUFMUN", "CBO", "CPF_PROF", "CNS_PROF", "PROF_SUS"])
        df["prof"] = df["CBO"].map(_prof_group)
        df = df[df["prof"].notna() & (df["PROF_SUS"].fillna("").str.strip() == "1")].copy()
        df["mun"] = df["CODUFMUN"].map(C.norm_mun)
        ident = df["CPF_PROF"].fillna("").str.strip()
        ident = ident.mask(ident.str.fullmatch(r"0*|9+"), "")
        cns = df["CNS_PROF"].fillna("").str.strip()
        df["pid"] = ident.where(ident != "", "cns" + cns)
        df = df[df["mun"].notna() & (df["pid"] != "cns")]
        if df.empty:
            raise ValueError(f"{rf.key}: nenhum profissional identificável (colunas CPF_PROF/CNS_PROF)")
        per_mun = df.groupby(["mun", "prof"])["pid"].nunique().rename("n").reset_index()
        per_uf = (df.assign(mun="uf" + df["mun"].str[:2])
                    .groupby(["mun", "prof"])["pid"].nunique().rename("n").reset_index())
        out = pd.concat([per_mun, per_uf], ignore_index=True)
    else:
        raise ValueError(f"tipo CNES desconhecido: {rf.key}")
    return {out_name: out.reset_index(drop=True)}


def write_agg(df: pd.DataFrame, dest: Path) -> None:
    """CSV gzip determinístico (mtime=0) para não gerar diffs falsos no git."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    buf = io.StringIO()
    df.sort_values(list(df.columns[:-1])).to_csv(buf, index=False)
    with open(dest, "wb") as fh:
        with gzip.GzipFile(fileobj=fh, mode="wb", mtime=0, filename="") as gz:
            gz.write(buf.getvalue().encode("utf-8"))
