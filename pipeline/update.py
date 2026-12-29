"""Atualização incremental: baixa do DATASUS só o que é novo ou mudou.

Uso:
    python -m pipeline.update                 # processa novidades e gera o site
    python -m pipeline.update --budget-min 300 --workers 4
    python -m pipeline.update --only-build     # só regenera os JSON do site

O estado fica em data/manifest.json (arquivo -> tamanho no FTP). Arquivos que
mudaram de tamanho (o DATASUS republica dados) são reprocessados.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import traceback
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import date, datetime, timezone

from . import config as C
from . import datasus as D
from . import contexto, ibge
from .build import build



def load_manifest() -> dict:
    if C.MANIFEST.exists():
        return json.loads(C.MANIFEST.read_text())
    return {"arquivos": {}}


def save_manifest(m: dict) -> None:
    # ordena só na escrita: m["arquivos"] não pode ser trocado por outro dict,
    # porque o laço de processamento guarda uma referência a ele
    out = {**m, "arquivos": dict(sorted(m["arquivos"].items()))}
    C.MANIFEST.write_text(json.dumps(out, indent=1, ensure_ascii=False) + "\n")


def process(rf: D.RemoteFile) -> D.RemoteFile:
    ftp = D.connect()
    try:
        path = D.download(ftp, rf, C.CACHE / rf.source / rf.name)
    finally:
        try:
            ftp.quit()
        except Exception:  # noqa: BLE001
            pass
    try:
        agg_fn = {"sih": D.aggregate_sih, "sim": D.aggregate_sim, "cnes": D.aggregate_cnes,
                  "sinan": D.aggregate_sinan, "raas": D.aggregate_raas}[rf.source]
        aggs = agg_fn(path, rf)
        for name, agg in aggs.items():
            D.write_agg(agg, C.AGG / name / f"{rf.key}.csv.gz")
    finally:
        path.unlink(missing_ok=True)
    return rf


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--budget-min", type=float, default=300, help="tempo máximo de downloads")
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--only-build", action="store_true")
    ap.add_argument("--refresh-ibge", action="store_true", help="força baixar população e malhas")
    ap.add_argument("--max-files", type=int, default=0, help="limite de arquivos (teste)")
    args = ap.parse_args()

    agg_dirs = ([n for ns in C.AGG_OUTPUTS.values() for n in ns] + [f"cnes_{t.lower()}" for t in C.CNES_TIPOS]
                + [f"sinan_{a.lower()}" for a in C.SINAN_AGRAVOS])  # raas_* vêm de AGG_OUTPUTS
    for d in (C.DATA, C.CACHE, *(C.AGG / n for n in agg_dirs)):
        d.mkdir(parents=True, exist_ok=True)

    # IBGE: malhas/nomes uma vez; população quando surgir um ano novo
    if args.refresh_ibge or not (C.DATA / "municipios.json").exists():
        print("Baixando malhas e lista de municípios do IBGE…")
        ibge.update_geo()
    pop_ok = ibge.POP_CSV.exists() and str(date.today().year) in ibge.POP_CSV.read_text().splitlines()[0]
    if args.refresh_ibge or not pop_ok:
        print("Atualizando população (SIDRA/IBGE)…")
        try:
            ibge.update_population(date.today().year)
        except Exception as e:  # noqa: BLE001
            if not ibge.POP_CSV.exists():
                raise
            print(f"[aviso] população não atualizada, mantendo a anterior: {e}")

    # contexto por estado (PNS/IBGE): no máximo uma vez por mês
    contexto.update(force=args.refresh_ibge)

    manifest = load_manifest()
    if not args.only_build:
        t0 = time.monotonic()
        print("Listando arquivos no FTP do DATASUS…", flush=True)
        remote = None
        for attempt in range(4):  # o FTP do DATASUS cai com frequência
            try:
                ftp = D.connect()
                remote = D.list_remote(ftp)
                try:
                    ftp.quit()
                except Exception:  # noqa: BLE001
                    pass
                break
            except Exception as e:  # noqa: BLE001
                wait_s = 120 * (attempt + 1)
                print(f"[aviso] falha ao listar o FTP ({e!r}); nova tentativa em {wait_s}s", flush=True)
                time.sleep(wait_s)
        if remote is None:
            # DATASUS fora do ar: o site continua com os dados atuais; tenta amanhã
            print("::warning::FTP do DATASUS indisponível; atualização adiada para a próxima execução.")
            sys.stdout.flush()
            os._exit(0)
        known = manifest["arquivos"]
        # agregado já existe mas o arquivo não está no manifesto (versões antigas
        # perdiam entradas): adota o tamanho atual em vez de baixar de novo
        adopted = 0
        for rf in remote:
            outs = C.agg_outputs(rf.source, rf.key)
            if rf.key not in known and (C.AGG / outs[0] / f"{rf.key}.csv.gz").exists():
                # só conta como formato atual se todos os agregados da fonte existirem
                complete = all((C.AGG / n / f"{rf.key}.csv.gz").exists() for n in outs)
                known[rf.key] = {"tamanho": rf.size,
                                 "versao": C.agg_version(rf.source, rf.key) if complete else 0,
                                 "processado_em": "adotado"}
                adopted += 1
        if adopted:
            print(f"{adopted} arquivos já agregados adotados no manifesto.")
        # novo/alterado no FTP, ou agregado num formato antigo (C.AGG_VERSION)
        todo = [rf for rf in remote
                if known.get(rf.key, {}).get("tamanho") != rf.size
                or known.get(rf.key, {}).get("versao", 1) < C.agg_version(rf.source, rf.key)]
        # mais recentes primeiro: o site ganha os dados novos antes do histórico
        todo.sort(key=lambda r: (r.year, r.month or 0, r.source), reverse=True)
        if args.max_files:
            todo = todo[: args.max_files]
        print(f"{len(remote)} arquivos no FTP, {len(todo)} novos/alterados.")

        done = failed = abandoned = 0
        budget = args.budget_min * 60
        file_max = 25 * 60  # vigia: arquivo preso além disso é abandonado
        ex = ThreadPoolExecutor(max_workers=args.workers)
        pending = iter(todo)
        futures: dict = {}  # future -> (arquivo, início)

        def submit_next():
            if time.monotonic() - t0 > budget:
                return
            rf = next(pending, None)
            if rf is not None:
                futures[ex.submit(process, rf)] = (rf, time.monotonic())

        for _ in range(args.workers):
            submit_next()
        while futures:
            finished, _ = wait(futures, timeout=60, return_when=FIRST_COMPLETED)
            now = time.monotonic()
            for fut in list(futures):
                rf, started = futures[fut]
                if fut in finished:
                    futures.pop(fut)
                    try:
                        fut.result()
                        known[rf.key] = {"tamanho": rf.size, "versao": C.agg_version(rf.source, rf.key),
                                         "processado_em": datetime.now(timezone.utc).date().isoformat()}
                        done += 1
                        if done % 20 == 0:
                            save_manifest(manifest)
                        print(f"  ok   {rf.key} ({rf.size/1e6:.1f} MB)", flush=True)
                    except Exception:  # noqa: BLE001
                        failed += 1
                        print(f"  ERRO {rf.key}\n{traceback.format_exc(limit=2)}", flush=True)
                    submit_next()
                elif now - started > file_max:
                    # a thread não pode ser morta: larga o arquivo e segue com outro
                    futures.pop(fut)
                    abandoned += 1
                    print(f"  PRESO {rf.key}: abandonado após {file_max // 60} min", flush=True)
                    submit_next()
        ex.shutdown(wait=False, cancel_futures=True)
        save_manifest(manifest)
        restante = len(todo) - done - failed
        print(f"Processados: {done}. Falhas: {failed}. Abandonados: {abandoned}. "
              f"Pendentes para a próxima execução: {restante}.")
        manifest["pendentes"] = restante
        save_manifest(manifest)

    print("Gerando dados do site…")
    meta = build()
    print(json.dumps(meta["fontes"], ensure_ascii=False, indent=1))
    sys.stdout.flush()
    # threads presas em downloads abandonados impediriam o processo de sair
    os._exit(0)


if __name__ == "__main__":
    main()
