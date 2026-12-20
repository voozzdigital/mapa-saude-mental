# Roteiro de novas fontes e cruzamentos

Plano de implantação das próximas fontes de dados abertos do Mapa da Saúde Mental no Brasil, em ordem de valor e de esforço. As datas são estimativas e podem mudar conforme a disponibilidade e a qualidade de cada base.

**Já no ar (dez/2026):** internações por transtornos mentais (SIH/SUS, CID F00–F99), mortalidade por suicídio (SIM, X60–X84 e Y87.0), por estado e município, de 2015 até hoje, com atualização diária e busca de municípios.

## Princípios

- **Taxa por 100 mil habitantes, por município de residência**, sempre que a base permitir, para que todos os indicadores sejam comparáveis entre si e cruzáveis.
- **Um indicador = um arquivo no site** (`web/public/data/<indicador>.json`), carregado só quando escolhido, para o site continuar leve.
- **Bases municipais entram no mapa**. Inquéritos (PNS, PeNSE) e bases sem detalhe municipal entram como painel de **contexto por estado**, nunca pintados como se fossem municipais.
- **Cruzamentos são ecológicos**: mostram associação entre territórios, não entre pessoas. O site precisa dizer isso onde houver cruzamento.

## Cronograma

| Fase | Quando | Fontes | O que entra no site |
|---|---|---|---|
| 1 | dez/2026 ✔ | SIH e SIM (arquivos já baixados) | Álcool e drogas, lesão autoprovocada internada, fluxo de pacientes, leito psiquiátrico × hospital geral |
| 2 | fev/2027 | CNES | Rede de atenção psicossocial: CAPS, leitos, residências terapêuticas, profissionais |
| 3 | mar/2027 | SINAN | Violência autoprovocada (tentativas) e intoxicação exógena com intenção suicida |
| 4 | abr/2027 | SIA/SUS (RAAS-PSI) | Atendimentos nos CAPS |
| 5 | mai/2027 | — | Ferramenta de cruzamento: mapa bivariado, dispersão, comparação de municípios |
| 6 | jun/2027 em diante | PNS, PeNSE, INSS, SNGPC | Painéis de contexto por estado |

### Fase 1 — Extrair mais dos arquivos que já baixamos (concluída em dez/2026)

> **Situação:** no ar. O percentual de internações fora do município ficou no painel lateral; como camada própria do mapa, entra na Fase 5.

O SIH e o SIM já são baixados todos os dias, mas hoje só aproveitamos parte das colunas. Esta fase não acrescenta downloads novos: exige **um reprocessamento completo** (cerca de 5 horas no GitHub Actions, automático).

| Indicador | Base e critério |
|---|---|
| Óbitos por transtornos ligados a álcool e drogas | SIM, causa básica F10–F19 |
| Óbitos por transtornos mentais (todos) | SIM, causa básica F00–F99 |
| Internações por lesão autoprovocada | SIH, diagnóstico secundário (causa externa) X60–X84 |
| Internações por álcool e drogas | SIH, F10–F19 (já existe como grupo; ganha destaque próprio) |
| Fluxo de pacientes | SIH, município de residência × município de internação (`MUNIC_MOV`): % de internações fora do município, principais destinos |
| Tipo de leito | SIH, especialidade do leito: psiquiátrico × hospital geral |

**Pré-requisito técnico:** generalizar o site, que hoje tem as duas fontes fixas no código, para um **catálogo de indicadores** (nome, fonte, unidade, critérios, anos), de onde o seletor "Indicador" é montado.

**Cruzamentos que ficam possíveis:**
- **Funil de gravidade (parcial):** internação por lesão autoprovocada → óbito por suicídio.
- **Acesso:** municípios cujos moradores são internados majoritariamente em outra cidade.

### Fase 2 — CNES: a rede de cuidado (adiantada: implementada em dez/2026)

> **Situação:** código no ar; os indicadores aparecem no site quando a carga automática dos arquivos do CNES (cerca de 1.300, de 2015 em diante) terminar. Ano a ano, cada retrato só é publicado com as 27 UFs completas. O tipo de CAPS vem das **habilitações** (arquivo HB), que é como o Ministério calcula a cobertura; residências terapêuticas e unidades de acolhimento vêm do arquivo SR (serviço 115). Os cruzamentos abaixo ficam para a Fase 5, junto com as demais sobreposições.

**Arquivos:** estabelecimentos (ST), leitos (LT), serviços especializados (SR, serviço 115 — atenção psicossocial) e profissionais (PF). Para conter o volume, usamos **uma competência por ano** (dezembro) e a mais recente; o arquivo PF é grande e pede leitura só das colunas necessárias.

**Indicadores:**
- CAPS por tipo (I, II, III, AD, AD III, i) e **cobertura de CAPS** (indicador do Ministério da Saúde, ponderado pelo porte).
- Leitos psiquiátricos e leitos de saúde mental em hospital geral, por 100 mil.
- Serviços Residenciais Terapêuticos e Unidades de Acolhimento.
- Psiquiatras e psicólogos por 100 mil (CBO).

**Cruzamentos:**
- **Oferta × uso:** cobertura de CAPS × taxa de internação. Hipótese clássica da reforma psiquiátrica: mais CAPS, menos internação.
- **"Vazios assistenciais":** municípios com taxas altas de suicídio e nenhum CAPS ou psiquiatra no município nem na região.

### Fase 3 — SINAN: tentativas e notificações (mar/2027, ~2 semanas)

**Arquivos:** violência interpessoal/autoprovocada (`VIOL`) e intoxicação exógena (`IEXO`), nacionais por ano, com bases preliminares para os anos recentes.

**Indicadores:**
- Notificações de **lesão autoprovocada**, por sexo, idade e meio.
- Intoxicação exógena com circunstância **tentativa de suicídio**. O código exato será conferido no dicionário de dados.

**Cuidado:** a notificação depende de o serviço notificar. Taxas baixas podem significar **subnotificação**, não menos casos. O site deve mostrar isso explicitamente.

**Cruzamentos:**
- **Funil completo:** notificação (SINAN) → internação (SIH) → óbito (SIM), por município.
- **Indicador de subnotificação:** municípios com óbitos por suicídio e nenhuma notificação de lesão autoprovocada no período.

### Fase 4 — SIA/SUS RAAS-PSI: atendimentos nos CAPS (abr/2027, ~2 semanas)

**Arquivos:** RAAS de atenção psicossocial (`PS`), mensais por UF. O volume é parecido com o do SIH, e a primeira carga levará algumas execuções, como aconteceu com o SIH.

**Indicadores:** pessoas atendidas e ações registradas nos CAPS por CID, sexo e idade, por município de residência.

**Cruzamentos:** cuidado comunitário × internação. Municípios que atendem muito nos CAPS internam menos?

### Fase 5 — Ferramenta de cruzamento na interface (mai/2027, ~3 semanas)

Com 10 ou mais indicadores no catálogo, o site passa a oferecer:

1. **Mapa bivariado** (3 × 3 classes): escolher dois indicadores e ver onde ambos são altos, ambos baixos ou divergem, com legenda em matriz.
2. **Gráfico de dispersão dos municípios:** cada ponto é um município. Inclui correlação de Spearman e destaque do município selecionado. Filtros por estado e porte populacional evitam que municípios pequenos dominem o gráfico.
3. **Comparar municípios:** até 4 municípios lado a lado, com séries e perfil de cada um.
4. **Exportar:** baixar em CSV os dados do recorte atual.

Aviso permanente: *associação entre territórios não implica causa, nem vale para indivíduos (falácia ecológica)*.

### Fase 6 — Contexto por estado (jun/2027 em diante)

| Base | O que traz | Nível | Observação |
|---|---|---|---|
| PNS 2013 e 2019 (IBGE) | Depressão autorreferida, rastreio PHQ-9 (2019), tratamento | UF e capitais | A única estimativa de **prevalência** do conjunto |
| PeNSE (IBGE) | Saúde mental de escolares | UF e capitais | Edições irregulares |
| INSS | Benefícios por incapacidade por CID F | UF | Impacto no trabalho |
| SNGPC (Anvisa) | Venda de psicotrópicos controlados | Município | **Verificar** se a publicação está regular antes de planejar |

**Fora do escopo por enquanto:**
- SISAB/e-SUS APS: só há relatórios agregados, sem microdados estáveis.
- Dados da saúde suplementar (ANS): o acesso é difícil e a cobertura é parcial.

## Riscos e dependências

- **FTP do DATASUS instável:** o pipeline já repete tentativas e adia a atualização sem falhar.
- **Tempo do GitHub Actions:** cada nova fonte grande (CNES PF, RAAS) tem carga inicial em várias execuções. Depois disso, a atualização diária continua leve.
- **Mudanças de layout:** o DATASUS muda colunas sem aviso. Cada fonte terá testes com amostras reais.
- **Tamanho do site:** catálogo com carregamento sob demanda, e arquivos por indicador.
