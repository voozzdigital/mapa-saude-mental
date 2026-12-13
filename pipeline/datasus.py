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

AGE_BANDS = ["0-14", "15-29", "30-49", "50-69", "70+"]


@dataclass
class RemoteFile:
    source: str      # "sih" | "sim"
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
        present = [c for c in columns if c in table.field_names]
        rows = ({c: r.get(c) for c in present} for r in table)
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


def aggregate_sih(path: Path, rf: RemoteFile) -> pd.DataFrame:
    df = read_dbc(path, ["MUNIC_RES", "DIAG_PRINC", "SEXO", "IDADE", "COD_IDADE",
                         "IDENT", "DIAS_PERM", "VAL_TOT"])
    # IDENT 5 = AIH de longa permanência (continuação): não é nova internação
    df = df[df["IDENT"].fillna("1").str.strip() != "5"]
    df["grupo"] = df["DIAG_PRINC"].map(C.cid_f_group)
    df = df[df["grupo"].notna()].copy()
    df["mun"] = df["MUNIC_RES"].map(C.norm_mun)
    df = df[df["mun"].notna()]
    sexo = df["SEXO"].fillna("").str.strip()
    df["sexo"] = sexo.map({"1": "M", "2": "F", "3": "F"}).fillna("I")
    df["faixa"] = _sih_age(df["IDADE"], df["COD_IDADE"])
    df["dias"] = pd.to_numeric(df["DIAS_PERM"], errors="coerce").fillna(0)
    df["valor"] = pd.to_numeric(df["VAL_TOT"], errors="coerce").fillna(0)
    df["ano"] = rf.year
    df["mes"] = rf.month
    out = (df.groupby(["mun", "ano", "mes", "grupo", "sexo", "faixa"], observed=True)
             .agg(n=("grupo", "size"), dias=("dias", "sum"), valor=("valor", "sum"))
             .reset_index())
    out["valor"] = out["valor"].round(2)
    return out


def aggregate_sim(path: Path, rf: RemoteFile) -> pd.DataFrame:
    df = read_dbc(path, ["CAUSABAS", "CODMUNRES", "SEXO", "IDADE", "DTOBITO"])
    df["grupo"] = df["CAUSABAS"].map(C.suicide_method)
    df = df[df["grupo"].notna()].copy()
    df["mun"] = df["CODMUNRES"].map(C.norm_mun)
    df = df[df["mun"].notna()]
    df["sexo"] = df["SEXO"].fillna("").str.strip().map({"1": "M", "2": "F"}).fillna("I")
    df["faixa"] = _sim_age(df["IDADE"])
    ano = pd.to_numeric(df["DTOBITO"].fillna("").str[-4:], errors="coerce")
    df["ano"] = ano.fillna(rf.year).astype(int)
    out = (df.groupby(["mun", "ano", "grupo", "sexo", "faixa"], observed=True)
             .size().rename("n").reset_index())
    return out


def write_agg(df: pd.DataFrame, dest: Path) -> None:
    """CSV gzip determinístico (mtime=0) para não gerar diffs falsos no git."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    buf = io.StringIO()
    df.sort_values(list(df.columns[:-1])).to_csv(buf, index=False)
    with open(dest, "wb") as fh:
        with gzip.GzipFile(fileobj=fh, mode="wb", mtime=0, filename="") as gz:
            gz.write(buf.getvalue().encode("utf-8"))
