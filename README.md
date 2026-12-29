# Mapa da Saúde Mental no Brasil

[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.25422431.svg)](https://doi.org/10.5281/zenodo.25422431)

**Acesse: [mapadasaudemental.app.br](https://www.mapadasaudemental.app.br)**

Um produto da [MintisLab](https://mintislab.com.br), ao lado do [Perguntas Abertas](https://perguntas-abertas.vercel.app).

Mapa interativo com indicadores de saúde mental por **estado e município**, a partir de dados abertos do SUS (DATASUS) e do IBGE, atualizado automaticamente.

## Indicadores

| Indicador | Fonte | Detalhamento |
|---|---|---|
| Internações por transtornos mentais | SIH/SUS (arquivos RD) | 10 grupos da CID-10, F00–F99; onde os moradores foram internados e tipo de leito |
| Internações por álcool e outras drogas | SIH/SUS | F10 e F11–F19 |
| Internações por lesão autoprovocada | SIH/SUS | X60–X84 e Y87.0 em qualquer diagnóstico, por meio utilizado |
| Mortalidade por suicídio | SIM (arquivos DO) | meio utilizado (X60–X84, Y87.0) |
| Mortalidade por transtornos mentais | SIM | causa básica F00–F99, 10 grupos |
| Mortalidade por álcool e outras drogas | SIM | causa básica F10 e F11–F19 |
| Pessoas acompanhadas nos CAPS | SIA/SUS (RAAS psicossocial, arquivos PS) | média mensal de pessoas distintas, por diagnóstico |
| Atendimentos nos CAPS | SIA/SUS (RAAS psicossocial) | quantidade aprovada de procedimentos, por diagnóstico |
| Depressão diagnosticada, assistência, psicoterapia, medicamento e limitação (só estados e capitais) | PNS 2013 e 2019 (IBGE, tabelas do SIDRA) | estimativa amostral com intervalo de confiança de 95%; quadro "Contexto do estado" |
| Notificações de lesão autoprovocada | SINAN (arquivos VIOL) | violência autoprovocada, por meio utilizado |
| Intoxicações com intenção suicida | SINAN (arquivos IEXO) | circunstância "tentativa de suicídio", por agente tóxico |
| Cobertura de CAPS | CNES (ST e HB) | indicador CAPS/100 mil do Ministério da Saúde, ponderado por tipo |
| Leitos de saúde mental no SUS | CNES (LT) | psiquiatria, saúde mental em hospital geral, hospital-dia |
| Psiquiatras e psicólogos que atendem pelo SUS | CNES (PF) | por 100 mil habitantes |

Taxas por 100 mil habitantes por ano, por município de **residência**. No nível municipal existe a opção de **taxa suavizada** (bayesiana empírica de Marshall, com média e variância do próprio estado), para reduzir o ruído em municípios pequenos.

> Esses indicadores medem uso de serviços e desfechos graves. **Não** são incidência ou prevalência de transtornos mentais. Veja a seção "Como ler este mapa" no site.

## Cruzar, comparar e exportar

- **Cruzar com**: escolha um segundo indicador e o mapa vira **bivariado** (3 × 3 terços de cada taxa). Abaixo do mapa aparece o **gráfico de dispersão** de estados ou municípios, com a **correlação de Spearman** e filtros por estado (selecione-o no mapa) e por porte populacional.
- **Comparar**: adicione até 4 municípios ou estados com "+ Comparar" no painel e veja as séries e taxas lado a lado.
- **Baixar dados (CSV)**: exporta o recorte atual (estados, ou municípios do Brasil ou do estado selecionado), com casos e taxas dos indicadores escolhidos.

> Cruzamentos são ecológicos: mostram associação entre territórios, não causa, nem valem para indivíduos.

Próximas fontes e cruzamentos planejados: [ROADMAP.md](ROADMAP.md).

## Como funciona

```
GitHub Actions (todo dia)  →  pipeline/ (Python)  →  data/ + web/public/data/  →  commit  →  Vercel publica
```

- `pipeline/update.py` lista o FTP do DATASUS, baixa só os arquivos novos ou alterados (comparando o tamanho com `data/manifest.json`), agrega cada um em `data/agg/<fonte>/*.csv.gz` e apaga o microdado.
- `pipeline/build.py` junta os agregados com a população (`data/populacao.csv`, do SIDRA/IBGE) e gera os JSON que o site lê.
- Na **carga inicial** (2015 até hoje, mais de 4 mil arquivos) cada execução processa até 5 h de downloads e dispara a seguinte, até a fila acabar. Os anos mais recentes vêm primeiro.
- `web/` é um site estático (Vite + MapLibre GL), publicado no Vercel com **Root Directory = `web`**.

## Rodar localmente

```bash
pip install -r pipeline/requirements.txt
python -m pipeline.update --budget-min 30   # precisa de acesso ao ftp.datasus.gov.br
cd web && npm install && npm run dev
```

Opções: `--only-build` (regenera os JSON sem baixar nada), `--refresh-ibge` (rebaixa malhas e população), `--max-files N` (para testes).

## Configuração (`pipeline/config.py`)

- `START_YEAR`: primeiro ano da série (padrão 2015).
- `CID_F_GROUPS` e `SUICIDE_METHODS`: agrupamentos da CID-10.

## Como citar

O código está arquivado no Zenodo com DOI [10.5281/zenodo.25422431](https://doi.org/10.5281/zenodo.25422431). A página do registro no Zenodo traz a referência completa em vários formatos (ABNT, APA, BibTeX etc.).

> Mapa da Saúde Mental no Brasil. MintisLab. Disponível em: https://www.mapadasaudemental.app.br. DOI: https://doi.org/10.5281/zenodo.25422431.

## Licença

Código sob [licença MIT](LICENSE). Dados públicos do Ministério da Saúde (DATASUS) e do IBGE. Nenhum dado individual é publicado: só contagens agregadas por município.
