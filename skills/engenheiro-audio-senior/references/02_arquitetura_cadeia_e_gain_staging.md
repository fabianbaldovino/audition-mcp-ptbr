# 02 — Arquitetura da Cadeia e Gain Staging

Aplica as Leis 1, 4, 5 e 6. Voltar ao [SKILL.md](../SKILL.md).
Fonte: código do `audition-mcp` (`src/session/units.ts`, `preset-chunk.ts`, `effect-defaults.ts`, `tools.ts`) e medições no Audition 27.0.1 de 28 e 29/12/2026.

## 1. Ferramentas do MCP usadas na cadeia

| Ferramenta | Uso |
|---|---|
| `audition_create_session` | sessão estéreo vazia, `sampleRate` = taxa nativa do bruto |
| `audition_open` | abre o bruto (leitura) |
| `audition_add_track` | `kind: "audio"` (`channels` 1 ou 2) e `kind: "bus"` (`channels: 2`) |
| `audition_add_clip` | coloca o waveform aberto na faixa (mesma taxa) |
| `audition_cut_clip` / `audition_move_clip` | bordas e `start: 0` |
| `audition_session_read` | lê volume, pan e parâmetros do arquivo em disco |
| `audition_session_edit` | `insert`, `remove`, `parameter`/`value`, `powered`, `volumeDb`, `pan`, `fadeIn`/`fadeOut` (s), `output` (bus) |
| `audition_analyze` | medição por estágio |
| `audition_mixdown` / `audition_export` / `audition_save` | master e comparativo |

`audition_session_edit` confere cada valor depois de salvar e reabrir. `NOT_KEPT` e `UNVERIFIED` restauram a sessão. O histórico de desfazer se perde; os 10 backups mais novos ficam em `audition-mcp backups`.

## 2. Efeitos inseríveis sem janela (`insert`)

`ParametricEQ`, `HardLimit`, `SingleBandCompressor`, `TubeModeledCompressor`, `DeEsser`, `DeHummer`, `DeNoise`, `DeReverb`, `Dynamics`, `DynamicsProcessing`, `AutoClickRemover`, `AdaptiveNoiseReduction`, `IntraClip`, `NotchFilter`. Rack de 16 slots (`position` 0 a 15). Inserir num slot ocupado empurra os seguintes uma posição.

Nomes que confundem:
- `Dynamics` = processador com **AutoGate, Compressor, Expander e Limiter** (bloco binário).
- `DynamicsProcessing` = processamento por curva.
- `IntraClip` = Speech Volume Leveler.

## 3. Unidades físicas provadas e faixas aceitas

Valor fora da faixa é recusado antes de tocar na sessão.

### ParametricEQ (medido em áudio, 48 e 44,1 kHz)
| Parâmetro | Unidade | Faixa aceita |
|---|---|---|
| `High Pass On` / `Low Pass On` | 0/1 | 0, 1 |
| `High Pass Frequency` / `Low Pass Frequency` | Hz | 20 até metade da taxa; -3 dB na frequência |
| `High Pass Slope` / `Low Pass Slope` | dB/oitava | só `12` ou `24` |
| `Band 1..5 Frequency` | Hz | 20 até metade da taxa |
| `Band 1..5 Gain` | dB | -24 a +24 |
| `Band 1..5 Q` | Q | 0,5 a 50; **só com Constant Q = 1** (índice 25, padrão) |
| `Band 1..5 On` | 0/1 | |
| `Low/High Shelf Frequency` | Hz | 20 até metade da taxa (prateleira de 1ª ordem: na frequência fica 3 dB aquém do ganho) |
| `Low/High Shelf Gain` | dB | -24 a +24 |
| `Low/High Shelf On` | 0/1 | |
| `Output Gain` | dB | -24 a +12 |

### HardLimit (medido)
| `Ceiling` | dBFS | -25 a -0,1 |
|---|---|---|
| `Input Boost` | dB | -50 a +25 |

### SingleBandCompressor e TubeModeledCompressor (bloco binário, medido)
| Parâmetro | Unidade | Regra |
|---|---|---|
| `Threshold` | dB | |
| `Ratio` | x:1 | ≥ 1 |
| `Attack` | ms | ≥ 0; 63 % da redução em 11, 35 e 120 ms para 10, 30 e 100 ms (mede 10 a 20 % acima do nominal) |
| `Release` | ms | ≥ 0; 90 % da recuperação em 83 e 235 ms para 100 e 300 ms |
| `Output Gain` | dB | compensação (Lei 5) |

### DeEsser (bloco, medido)
`Threshold` (dB, padrão -30), `Center Frequency` (Hz, > 0, padrão 5000).

### DeNoise e DeReverb (bloco, medido)
`Amount` de 0 a 1 (a janela mostra %). DeNoise em 0 / metade / máximo: 0 / 12,4 / 39,9 dB de redução no sinal de teste. Depois de tocar, o bloco ganha o perfil aprendido (32.820 bytes); o MCP lê e preserva. Bloco desconhecido → `UNVERIFIED`.

### DeHummer (bloco, medido)
`Frequency` (Hz), `Gain` (dB), `Number of Harmonics` (inteiro ≥ 1).

### NotchFilter (medido)
`Notch 1..6 Frequency` (Hz, ≥ 20), `Notch 1..6 Gain` (-48 a 0 dB), `Notch 1..6 On`.

### Dynamics (bloco, medido)
`AutoGate On/Threshold/Attack/Release/Hold`, `Compressor On/Threshold/Ratio/Attack/Release/Makeup`, `Expander On/Threshold/Ratio`, `Limiter On/Threshold/Release`. Compressor a -30 dB: ratio 4 reduz 7,33 dB (teoria 7,5); ratio 2 reduz 4,89 (teoria 5).

### Escala lida na janela (só o sentido confirmado no áudio)
- `AdaptiveNoiseReduction` → `Reduce Noise By` 0 a 40 dB. Pedidos de 10, 20, 40 dB tiraram 8,2, 11,6, 12,3 dB: o número pedido não é a redução obtida.
- `IntraClip` → `Target Volume Level` -20 a -10 dB RMS; a saída muda menos que o alvo.

### Sem unidade provada
- `AutoClickRemover`: `Threshold` e `Complexity` só como índice 0 a 1 (a janela mostra 1 a 100; conversão conferida só no padrão). Ajuste por índice e meça o resultado.

## 4. Roteamento e ganho (Lei 5)

```
Voz (mono ou estéreo, 0 dB)  ──►  Bus Voz (estéreo, 0 dB)  ──►  Mix
  ParametricEQ (HPF 24 dB/oit.)      SingleBand/TubeCompressor (Output Gain = compensação)
  DeNoise 0,25–0,45                  DeEsser 6.000–7.500 Hz
                                     HardLimit (último slot)
```

Montagem no MCP:
1. `audition_add_track { kind: "audio", channels: 1|2, name: "Voz" }`.
2. `audition_add_track { kind: "bus", channels: 2, name: "Bus Voz" }`.
3. `audition_session_edit { changes: [{ track: "Voz", output: "Bus Voz" }, { track: "Bus Voz", output: "mix" }] }`.
4. Faders em 0 dB. Bus mono ou 5.1 e laços são recusados.

Pan: sessões criadas pelo `audition-mcp` usam `defaultPanModeLogarithmic="true"` e o centro não perde 3 dB (medido: tom mono de -23,01 dBFS sai -23,01 / -23,01 em pan 0). Sessão criada pelo próprio Audition no padrão dele baixa o centro em 3 dB.

### Estágio 1 — Pista `Voz`
1. **High-pass**: `High Pass On = 1`, `High Pass Slope = 24`, frequência de 55 a 85 Hz. Teste de escolha: corte em `sub` sem perder mais de 0,3 dB na fundamental da voz. Prova (gravação de teste real): 60 Hz / 24 dB tirou 6 dB em 50 Hz e custou 0,26 dB em 80 Hz; 70 Hz / 12 dB tirou 0,8 dB em 100 Hz.
2. **EQ tonal**: só com desvio espectral medido frente à referência (ref. 01, seção 3).
3. **DeNoise**: `Amount` 0,25 a 0,45. Medido numa gravação de teste real: 0,20 → pausas 6,5 dB abaixo; 0,40 → 8,4 dB, finais quase intactos (mediana -0,17 dB); 0,60 → 9,2 dB com fundo mais oscilante. Na faixa 0,25–0,45 a redução real nas pausas fica entre 6 e 10 dB (Lei 4). Se o piso pedir mais, registre a decisão e o custo nos finais de frase antes de subir o Amount.

### Estágio 2 — `Bus Voz` (ordem obrigatória)
1. **Compressor antes do DeEsser**, compensação no `Output Gain` do compressor. Ratio 2 a 2,5; Threshold para 3–6 dB de redução típica; Attack 10–20 ms; Release 100–150 ms.
   Prova (versão Nivelada): 2:1, -28 dB, 10/120 ms, saída +6,4 dB. Com a compensação no compressor, 6,3 kHz volta só 1,7 dB; com a compensação no limitador, 4,8 dB; com o compressor depois do DeEsser, 4,2 dB. Redução típica 3,5 dB, p95 7,9 dB, máxima 11,2 dB.
2. **DeEsser**: varra `Center Frequency` de 6.000 a 7.500 Hz e escolha a mais seletiva: máxima queda nos S/X, menos de 1 dB no resto. Prova: 7,1 kHz, -30 dB → 3,6 dB nos sibilantes e 0,95 dB no resto; 6,1 kHz era pior (2,6 e 1,6).
3. **HardLimit** no último slot: `Ceiling` 0,4 a 0,5 dB abaixo do true peak desejado. Loudness final pelo `Input Boost`: comece com `alvo - LUFS atual` e ajuste em passos de 0,1 dB. Atuação abaixo de 6 % do tempo. Prova: teto -1,5 dBFS → -1,4 dBTP, atuação 5,1 % (Natural), mediana 0,5 dB e máxima 5,4 dB (Nivelada).

## 5. Compressor e métricas automáticas (Lei 6)

Julgue a compressão por LRA final (6 a 8,5 LU para web e podcast), bombeamento audível e frases baixas no celular, não por PESQ ou SI-SDR. Caso medido: o compressor derrubou PESQ de 3,47 para 3,16 e SI-SDR de 22,4 para 20,6 e subiu o fundo 6 dB em relação à fala; a versão Nivelada ficou com LRA 8,2 LU e foi a aprovada para web. Com `LRA > 10 LU` no bruto e sem estética pedida, gere Nivelada e Natural.

## 6. Entrega (Lei 1)

1. **Sessão**: `audition_save` da `.sesx` (nunca sobre o bruto), nomes de faixa claros, sem efeitos desligados esquecidos.
2. **Master**: `audition_mixdown` → `audition_export { format: "wav", bitDepth: 24 ou 32, sampleRate: nativa }`. Meça o arquivo exportado, não só a sessão.
3. **Comparativo no mesmo LUFS**: escolha 15 a 20 s do trecho mais crítico. Monte uma sessão de comparação com o trecho bruto, 1 s de silêncio e o mesmo trecho tratado; meça cada trecho isolado e use `volumeDb` para igualar os dois ao mesmo LUFS integrado (diferença ≤ 0,1 LU). Exporte `comparativo-antes-depois.wav` e cite o LUFS dos dois lados.
4. **Tabela Antes vs. Depois**: com o Antes da Passada 2, incluindo o que foi testado e recusado com o número que recusou.
5. **Bruto intacto**: SHA-256 conferido no fim.
