# 03 — Normas e Alvos por Destino

Aplica a Lei 7. Voltar ao [SKILL.md](../SKILL.md).
Os perfis abaixo são os padrões desta skill. As notas de cada perfil dizem o que a norma publicada pede, para o relatório citar a fonte certa.

## Tabela de entrega

| Destino | Loudness integrado | True peak | Ceiling do HardLimit | LRA | Dinâmica |
|---|---|---|---|---|---|
| YouTube / Reels / TikTok / VSL | `-14,0` a `-16,0 LUFS` (padrão `-16,0`, salvo pedido de `-14`) | `≤ -1,0 dBTP` | `-1,5 dBFS` | `5 a 8,5 LU` | Compressor `2:1–2.5:1` |
| Podcast / Spotify / Aulas | `-16,0 LUFS (±0,5)` | `≤ -1,0 a -1,5 dBTP` | `-1,5` a `-2,0 dBFS` | `6 a 9 LU` | Compressor `2:1` |
| Documentário / Streaming / TV Broadcast | `-23,0 LUFS (±0,5)` (EBU R128) ou `-24,0 LKFS` (ATSC A/85) | `≤ -2,0 dBTP` (ATSC A/85 e streaming; a R128 pede ≤ -1) | `-2,4 dBFS` | `9 a 15 LU` | Natural preservada |
| Audiobook (ACX / Audible) | `-18 a -23 dB RMS` (`~-20 LUFS`) | Sample/True Peak `≤ -3,0 dBFS` | `-3,5 dBFS` | — | Piso `≤ -60 dB RMS`; room tone `0,5–1,0 s` no início e `1,5–3,0 s` no final |

Ceiling = limite de true peak menos 0,4 a 0,5 dB (Lei 5).

## Como conferir cada perfil com o MCP

Meça o **arquivo exportado** (`audition_analyze { path, detail: "full" }`), não a sessão. Aprovado só se todos os itens passam:

| Item | Campo |
|---|---|
| Loudness | `levels.integratedLufs` dentro do alvo e da tolerância |
| True peak | `levels.truePeakDbtp` ≤ limite; `timeline.overs.count = 0` |
| Clipagem | `timeline.clipped.count = 0` |
| LRA | `levels.loudnessRangeLu` na faixa do destino |
| ACX RMS | `levels.rmsDbfs` entre -18 e -23 |
| ACX pico | `levels.samplePeakDbfs` e `levels.truePeakDbtp` ≤ -3,0 |
| ACX piso | `timeline.roomTone.floorDb` ≤ -60 (meça o room tone do início e do fim) |

## Notas por destino

### YouTube / Reels / TikTok / VSL
- O YouTube normaliza a reprodução perto de -14 LUFS e só abaixa o que está acima. Entregar a -16 LUFS faz tocar cerca de 2 dB abaixo de vídeos a -14. É o padrão desta skill; use -14 quando pedido ou quando o vídeo for competir em volume.

### Podcast / Spotify / Aulas
- O Spotify publica -14 LUFS para normalização de música e -16 LUFS (±1,5) com -2,0 dBTP para anúncios em podcast; não há especificação oficial separada para episódios. A Apple recomenda cerca de -16 LKFS e true peak até -1 dBFS. O alvo -16 desta skill segue esse consenso.

### Documentário / Streaming / TV
- EBU R128: -23,0 LUFS ±0,5 LU e true peak máximo de **-1 dBTP**. O limite de -2,0 dBTP do perfil é mais rígido; ele vem da ATSC A/85 (-24 LKFS, -2 dBTP) e de várias especificações de streaming.
- A R128 não fixa faixa de LRA. Os 9 a 15 LU são alvo estético para dinâmica natural.
- Brasil: o perfil cita ABNT; a norma brasileira aplicável não foi conferida nesta versão. Se o canal enviar uma especificação técnica, ela manda sobre esta tabela.
- Se a emissora pedir -24, siga a especificação dela; sem especificação, use -23 (R128).

### Audiobook (ACX / Audible)
- Requisitos ACX: RMS de -23 a -18 dB, pico ≤ -3 dB, piso ≤ -60 dB RMS, room tone no início e no fim de cada arquivo (ACX aceita de 1 a 5 s no fim; o perfil usa 1,5–3,0 s).
- A convenção de RMS muda 3 dB conforme a referência (seno ou onda quadrada). O `rmsDbfs` do MCP usa onda quadrada = 0 dB. Mire o centro (-20) para ter margem dos dois lados e, na dúvida, confira no ACX Check.
- O envio à ACX é em MP3 a 192 kbps ou mais, 44,1 kHz, um arquivo por capítulo. Entregue o master WAV da Lei 1 e gere o MP3 só como derivado de envio.
- Para audiobook, compressão leve e sem AutoGate (Lei 4). O piso de -60 dB vem do DeNoise e do room tone, não de gate.

## Fontes
- EBU R128 e ATSC A/85 (resumo na ITU-R BS.2434): https://www.itu.int/dms_pub/itu-r/opb/rep/R-REP-BS.2434-2018-PDF-E.pdf
- EBU R128: https://en.wikipedia.org/wiki/EBU_R_128
- Spotify, normalização: https://support.spotify.com/artists/article/loudness-normalization/
- Spotify, anúncios em podcast: https://ads.spotify.com/en-US/guide-to-creating-audio-ads/podcast-ads-minimum-requirements/
- ACX, requisitos de áudio: https://help.acx.com/s/article/acx-audio-submission-requirements
- Audacity, masterização de audiobook: https://support.audacityteam.org/audio-editing/audiobook-mastering
