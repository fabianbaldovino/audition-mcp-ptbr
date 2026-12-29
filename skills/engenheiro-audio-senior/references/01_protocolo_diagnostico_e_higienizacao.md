# 01 — Protocolo de Diagnóstico e Higienização

Aplica as Leis 1, 2, 3 e 4. Voltar ao [SKILL.md](../SKILL.md).

## 1. Onde está cada número no `audition_analyze`

Com `detail: "full"` a resposta tem `levels` (loudness e níveis) e, ao lado, `bands`, `tones`, `timeline`, `stereo` e `loudness`. Com `detail: "levels"` vem só o conteúdo de `levels`, sem o prefixo.

| Leitura | Caminho na resposta | Unidade e definição |
|---|---|---|
| Loudness integrado | `levels.integratedLufs` | LUFS, ITU-R BS.1770 (ffmpeg ebur128) |
| Faixa de loudness | `levels.loudnessRangeLu` | LU |
| True peak | `levels.truePeakDbtp` | dBTP |
| Pico de amostra | `levels.samplePeakDbfs` | dBFS |
| RMS | `levels.rmsDbfs` | dB, 10·log10 da média quadrática: seno em fundo de escala lê `-3,01` |
| Piso (astats) | `levels.noiseFloorDbfs` | dBFS, estatística do ffmpeg, não é o room tone |
| DC offset | `levels.dcOffset` | fração |
| 9 bandas | `bands[]` → `name`, `lowHz`, `highHz`, `db` | `sub 20–60`, `bass 60–250`, `mud 250–500`, `mids 500–2k`, `presence 2–4k`, `upperPresence 4–5k`, `sibilance 5–9k`, `brilliance 9–10k`, `air 10–20k` Hz |
| Tons estreitos | `tones.list[]` → `hz`, `db`, `prominenceDb`, `q`, `variationDb`, `steady`, `hum` | `steady: true` = nível constante do começo ao fim (variação < 1 dB) |
| Zumbido de rede | `tones.hum` | `null` ou `{ mainsHz: 50|60, fundamentalHz, harmonics[], db }`, decidido pelos harmônicos |
| Resolução | `tones.resolutionHz` | Hz por raia |
| Silêncios | `timeline.silences` → `count`, `totalS`, `list[{start,end}]` | abaixo de `silenceDb` (padrão `-90`) por 0,2 s ou mais |
| Room tone | `timeline.roomTone` → `floorDb`, `list[{start,end,db,spreadDb}]` | trechos ≥ 0,5 s a até 6 dB do décimo mais baixo, quando este está 10 dB abaixo da mediana |
| Picos | `timeline.peaks[{time,dbfs}]` | um por segundo, no máximo |
| Clipagem | `timeline.clipped` → `count`, `samples`, `longest`, `channels[]`, `list[]` | topos planos ≥ -6 dBFS (3 amostras iguais ou 6 dentro de 0,001) |
| Overs | `timeline.overs` → `count`, `list[{start,end,maxDbtp}]` | acima de 0 dBTP |
| Fase | `stereo.correlation`, `stereo.minCorrelation.value` (+ `start`, `end`) | -1 a 1 |
| Balanço, M/S | `stereo.balanceDb`, `stereo.midDb`, `stereo.sideDb` | dB |
| Máximos de curto prazo | `loudness.momentaryMax.lufs` / `.time`, `loudness.shortTermMax.lufs` / `.time` | LUFS (400 ms e 3 s) |
| Curva | `loudness.curve[{t,m,s}]` | `curvePoints` pontos (padrão 20, até 500) |

Regras de leitura:
- Use `curvePoints: 200` ou mais na Passada 1 para achar bordas com precisão de fração de segundo.
- Para achar o fim real de cauda morta, meça com `silenceDb: -90`; para achar pausas de fala, `silenceDb` entre `-60` e `-50`.
- Clipe mono em sessão mede **3 LU acima** do arquivo mono (duplo mono). Compare mixdown com mixdown, arquivo com arquivo.
- `levels.noiseFloorDbfs` não substitui `timeline.roomTone.floorDb`. Para piso de sala (e ACX), use o room tone.

## 2. Passada 1 — Macro (arquivo inteiro)

Chamada: `audition_analyze { path: "<bruto>", detail: "full", curvePoints: 200 }`.

Procure, nesta ordem, e anote o tempo de cada achado:
1. **Caudas mortas**: `timeline.silences.list` com trecho longo no fim (ou no começo). Silêncio digital puxa o LRA e o integrado só pelo gate relativo, mas falsifica as bandas e o room tone.
2. **Estouros e clipagem de borda**: `timeline.clipped.list` e `timeline.overs.list` concentrados nos primeiros segundos (pigarro, tosse, batida no microfone).
3. **Fase**: `stereo.minCorrelation.value < 0` → anotar o trecho. Correlação geral perto de 1 em gravação de voz = duplo mono; pode virar faixa mono.
4. **Tons fixos**: `tones.hum` e qualquer `tones.list[].steady === true`. Anotar `hz`, `db`, `prominenceDb`.
5. **Picos impulsivos**: `levels.samplePeakDbfs - loudness.shortTermMax.lufs`. É o teste da Lei 4 para o `AutoClickRemover` (`>= 18 dB`).

O resultado da Passada 1 **não** decide EQ, DeNoise nem compressor (Lei 2). Ele decide só os cortes de borda e se há tom fixo.

## 3. Passada 2 — Micro (voz útil)

1. Determine início e fim da fala clara (primeira e última sílaba com formantes, Lei 3).
2. Meça só esse trecho. Duas formas sem tocar no bruto:
   - Na sessão: o clipe já aparado nas bordas, `audition_analyze { document: "<sessão>", detail: "full" }` (mixdown temporário).
   - Ou exporte uma cópia do trecho para a pasta de trabalho e meça o arquivo.
3. Este é o **Antes** oficial de todas as decisões e da tabela final.

Leituras de decisão na Passada 2:
- **Lama**: compare `bands.mud.db` com `bands.mids.db`. Diferença dentro de ±1,5 dB = equilibrado (Lei 4 proíbe corte em 300–400 Hz). Se houver voz de referência, compare banda a banda no mesmo loudness.
- **Sibilância**: `bands.sibilance.db` frente a `presence` e à referência. Sibilância acima da referência justifica `DeEsser` (Lei 5).
- **Sub e ruído grave**: `bands.sub.db` alto com a voz pouco acima das pausas em 50 Hz justifica o high-pass (Lei 5).
- **Dinâmica**: `levels.loudnessRangeLu > 8` proíbe AutoGate duro; `> 10` dispara a oferta das variantes Nivelada e Natural (Lei 6).
- **Piso**: `timeline.roomTone.floorDb` define o quanto o DeNoise precisa trabalhar.

## 4. Higiene de bordas no Multipista (Lei 3)

Sequência no MCP:
1. `audition_document` → id do clipe.
2. `audition_cut_clip { clip, position: <início da fala - respiro>, action: "trimStart" }`.
3. `audition_cut_clip { clip, position: <fim escolhido>, action: "trimEnd" }`.
4. `audition_move_clip { clip, start: 0 }` — obrigatório depois de `trimStart`.
5. `audition_session_edit { changes: [{ clip, fadeIn: 0.15 }, { clip, fadeOut: 0.3 }] }` — **segundos**.

Regras:
- Corte só bordas. Nenhuma pausa interna é removida sem pedido.
- Deixe de 0,1 a 0,3 s de room tone antes da primeira sílaba e o fade-out inteiro sobre room tone depois da última.
- O corte é posição de clipe (não destrutivo). O arquivo de origem não muda (Lei 1).

## 5. Trava anti-alucinação de ASR (Lei 3)

Antes de manter qualquer som depois da última frase clara:
1. Isole o trecho e meça `detail: "full"` com `curvePoints` alto.
2. **Voz**: energia contínua por mais de 150 ms em `bass`/`mud`/`mids`, com subida em `presence`, e curva momentânea sustentada.
3. **Transiente**: evento seco de menos de 50 ms, pico alto em `levels.samplePeakDbfs` com `loudness.momentaryMax` baixo, sem continuidade nas bandas de formante. É clique, respiração ou batida.
4. Na dúvida, não preserve: termine o clipe antes do evento e diga no relatório o tempo do evento e por quê.
5. Uma palavra que só o ASR "ouviu" não conta como prova. Caso real (gravação de teste): uma frase curta que o ASR transcreveu nos últimos segundos eram cliques de mouse, e o clipe passou a terminar antes dela.

## 6. Decisões proibidas e permitidas (Lei 4) em forma de teste

| Condição medida | Decisão |
|---|---|
| `tones.hum === null` e nenhum `steady: true` | Sem `NotchFilter`, sem `DeHummer` |
| `tones.hum` presente | `DeHummer` em `tones.hum.fundamentalHz`, harmônicos = `tones.hum.harmonics.length` |
| Tom `steady` isolado, não rede | `NotchFilter` no `hz` medido, profundidade só o necessário |
| `mud` equilibrada com `mids` | Sem corte em 300–400 Hz |
| `LRA > 8 LU`, sussurro, finais suaves | Sem AutoGate (`Dynamics` → `AutoGate On`); usar `DeNoise` 0,25–0,45 |
| `samplePeakDbfs - shortTermMax.lufs >= 18 dB` | `AutoClickRemover` permitido |
| Abaixo disso | Sem `AutoClickRemover` |

## 7. Medir cada estágio

Depois de cada `insert` ou ajuste, meça a sessão (`audition_analyze` com `document`) e registre o loudness por estágio. Isso alimenta a tabela Antes vs. Depois e mostra qual estágio custou o quê.
