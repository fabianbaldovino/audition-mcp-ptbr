# audition-mcp-ptbr

**Português** · [English](README.en.md)

Servidor MCP que controla o Adobe Audition aberto no Windows. Ele abre, edita, mede e exporta áudio, monta sessões multipista, insere efeitos sem abrir janela, roteia faixas para bus e ajusta volume, pan, fades e efeitos em unidades reais (Hz, dB, Q, ms). Testado no Audition 27.0.1 em português. Funciona com qualquer cliente MCP (Claude Desktop, Claude Code, Cursor e outros).

## Em resumo

Cada item abaixo pode ser conferido no código, nos testes ou nas medições descritas neste README.

| Recurso | Como é comprovado |
|---|---|
| Efeitos inseridos no rack sem abrir janela (14 efeitos, em qualquer slot) | Gravados no `.sesx`, reabertos pelo Audition e relidos valor por valor |
| Ajustes de efeito em unidades reais (Hz, dB, Q, ms), com checagem de faixa | Cada ajuste traz a sua prova (`proof`): `audio` (escala medida num mixdown) ou `window` (lida na janela do efeito) |
| Loudness e diagnóstico: LUFS integrado, LRA, true peak, piso de ruído, bandas, zumbido, clipagem, fase | Medições com FFmpeg, também em documento aberto não salvo e em sessão |
| Recusa os 126 comandos que abrem janela e os 132 sem prova | Classificados pelo dicionário de comandos do próprio Audition; uma janela travaria os pedidos seguintes |
| Nunca sobrescreve arquivo nem fecha documento alterado sem pedido | Exige `overwrite: true` ou `discard: true` |
| Edição inválida de sessão não muda nada; valor que o Audition não guardou é desfeito | Responde `NOT_KEPT` ou `UNVERIFIED`; as 10 cópias mais novas ficam ao lado da sessão |
| Faixa mono em bus estéreo, lei de pan e ganho do bus | Medido por canal no mixdown (tabela abaixo) |
| Testes | 57 testes de unidade (`npm test`) e um teste completo no Audition aberto (`node e2e/run.mjs`) |
| Skill para o Claude: engenheiro de áudio sênior | [`skills/engenheiro-audio-senior`](skills/engenheiro-audio-senior) |

## Como funciona

Cada pedido vira um script ExtendScript, entregue ao Audition já aberto (`Adobe Audition.exe /C es.processFile`). A resposta volta por arquivo. O que os scripts não alcançam (volume, pan, fades, efeitos do rack e roteamento) é lido e gravado direto no arquivo `.sesx`: tudo é conferido antes, a sessão é salva, fechada, editada, aberta de novo e salva pelo Audition, e cada valor é relido. As medições usam o FFmpeg.

## Instalação

Precisa de Windows, Node 20 ou mais novo, Adobe Audition aberto e FFmpeg no PATH (ou em `AUDITION_MCP_FFMPEG`).

```powershell
npm ci
npm run build
```

O servidor é `node dist/index.js` (stdio). Para registrar num cliente MCP, aponte o comando para esse arquivo. Depois de `npm run build`, feche e abra de novo o cliente (o Claude, por exemplo) para ele carregar a versão nova. `npm test` roda os testes de unidade, e `node e2e/run.mjs` testa tudo no Audition aberto, em arquivos que o próprio teste cria (`E2E_ONLY="trecho do nome"` roda só os passos que casam).

## Ferramentas

- **Documentos:** `audition_status`, `audition_document`, `audition_open`, `audition_activate`, `audition_save`, `audition_export` (wav, mp3, flac, aiff, ogg, aac, wma, mp2, ape, com conversão de taxa, bits e canais), `audition_close`.
- **Edição:** `audition_commands` (os mais de 600 comandos do Audition), `audition_invoke` (veja abaixo quais comandos ele recusa), `audition_select`, `audition_add_marker`, `audition_favorites`, `audition_apply_favorite`.
- **Transporte:** `audition_transport`.
- **Multipista:** `audition_create_session`, `audition_add_track`, `audition_update_track`, `audition_remove_track`, `audition_add_clip`, `audition_move_clip`, `audition_cut_clip`, `audition_remove_clip`, `audition_mixdown`, `audition_add_effect`, `audition_session_read`, `audition_session_edit`.
- **Medição ("ouvidos"):** `audition_analyze`, num arquivo, num documento aberto (mesmo com edições não salvas) ou numa sessão (por um mixdown temporário).
  - `detail: "levels"`: LUFS integrado, LRA, true peak, pico, RMS, piso de ruído e DC.
  - `detail: "full"` acrescenta: energia por banda (sub, grave, lama, médios, presença, presença alta, sibilância, brilho, ar); tons estreitos com frequência exata em Hz, nível, Q e se são estáveis; zumbido de 50/60 Hz com seus harmônicos; mapa de tempo com silêncios, room tone, picos, clipagens e overs; correlação de fase e balanço estéreo; loudness momentâneo e de curto prazo, com a curva no tempo.
  - Clipagem é topo plano a −6 dBFS ou mais: 3 amostras iguais, ou 6 que não variam mais que 0,001 entre si (o clipe que passou por dither ou reamostragem fica oscilando dezenas de LSB no trilho). Uma crista lisa não passa: numa parábola, um trecho de n amostras dentro dessa tolerância só é alcançado ou deixado por um degrau maior que ela com n até 5. No fundo de escala basta um degrau numa das bordas; abaixo dele, as duas bordas são degraus e o nível tem de se repetir em 3 topos ou mais no canal, porque uma crista de programa denso pode ser tão plana quanto um clipe uma vez, e o clipe repete o teto. Sai por canal: quantos topos, quantas amostras e o mais longo.
  - Na gravação bruta de teste (16 bits, clipada e reamostrada): 116 e 118 topos nos dois canais, o mais longo com 46 e 38 amostras; o detector antigo, que exigia amostras idênticas, achava 2. Trechos de 3 a 5 amostras quase iguais ficam de fora: não se distinguem de uma crista que encosta no fundo de escala.
- **Resto:** `audition_script` roda ExtendScript livre dentro do Audition.

## Efeitos no rack, sem janela

`audition_session_edit` com `insert` põe no rack de uma faixa ou de um clipe, em qualquer posição (`position`), com os ajustes padrão do Audition e sem abrir janela: ParametricEQ, HardLimit, SingleBandCompressor, TubeModeledCompressor, DeEsser, DeHummer, DeNoise, DeReverb, Dynamics (AutoGate, compressor, expansor e limitador), DynamicsProcessing (a curva), AutoClickRemover, AdaptiveNoiseReduction, IntraClip (nivelador de volume de fala) e NotchFilter. `remove` tira um efeito; `output` manda a faixa para um bus ou de volta para o mix (faixa estéreo ou mono em bus estéreo; laço é recusado com `LOOP`).

As mudanças valem na ordem do pedido, e um slot é nomeado como está naquele ponto: um `insert` empurra uma posição para baixo os efeitos a partir dele. A conferência compara cada rack tocado com o rack que o pedido inteiro deixa, efeito por efeito e slot por slot, e cada ajuste no efeito em que foi feito, onde quer que ele tenha ido parar. Inserir o EQ no slot 1, ajustá-lo e depois pôr um limitador no slot 0 é conferido como `0:HardLimit 1:… 2:ParametricEQ`, com o ajuste no slot 2.

## Faixa mono num bus estéreo

O Audition grava a saída de uma faixa mono do mesmo jeito que a de uma estéreo, e a saída de uma faixa mono para o Mix já vem assim. Medido por canal no mixdown, numa sessão criada por este servidor, com um tom mono de 1 kHz a −23,01 dBFS RMS:

| Caminho | Pan −100 (E / D) | Pan 0 (E / D) | Pan +100 (E / D) |
|---|---|---|---|
| Direto ao Mix | −23,01 / silêncio | −23,01 / −23,01 | silêncio / −23,01 |
| Bus a 0 dB | −23,01 / silêncio | −23,01 / −23,01 | silêncio / −23,01 |
| Bus a −6 dB | −29,01 / silêncio | −29,01 / −29,01 | silêncio / −29,01 |

"Silêncio" é −138 dBFS ou menos, mais de 100 dB abaixo do outro canal. A lei de pan dessas sessões (logarítmica) não atenua o centro: centrada, a faixa chega a cada canal no próprio nível, e por isso soa 3 dB acima de quando está toda num lado. Uma sessão criada pelo Audition com o padrão dele baixa o centro em 3 dB. O bus a 0 dB não muda nada; a −6 dB tira exatamente 6 dB. Seguem recusados com `NOT_SUPPORTED`, por não estarem medidos: 5.1 em estéreo, e qualquer faixa num bus mono ou 5.1.

## Comandos que abrem janela

Uma janela do Audition espera uma pessoa e trava todos os pedidos seguintes. `audition_invoke` classifica os 613 comandos do Audition 27 pelo que o próprio Audition traz (`scripts/modal-commands.mjs`, sem abrir nenhuma janela):

- **126 abrem janela** e são recusados com `MODAL_COMMAND`: o item de menu termina em "...", a descrição fala de caixa de diálogo, o comando pede um arquivo, é um efeito (abre a janela dele) ou é um painel das Preferências. Entram aqui File.NewSession, File.NewAudioFile, Effects.GenerateTones, Effects.GenerateNoise, Effects.Stretch, Multitrack.TrackColorDialog, Clip.ClipColorDialog, os 18 painéis de Preferences e File.Save (um arquivo nunca salvo pergunta onde salvar).
- **355 não abrem**, pelo item de menu sem "...", pela descrição (zoom, rolagem, cursor, alternâncias) ou por família de comandos de vista, medidor, ferramenta e modo; e os 10 que o servidor e os testes já rodam sem janela.
- **132 sem prova** de um lado nem do outro são recusados com `UNVERIFIED_COMMAND`.

`allowDialog: true` libera os dois casos, só com alguém no Audition para fechar a janela. A recusa aponta a ferramenta que faz o mesmo sem janela, quando existe (`audition_create_session`, `audition_open`, `audition_save`, `audition_mixdown`, `audition_export`, `audition_add_track`, `audition_session_edit`, `audition_analyze`). Para os outros efeitos do Audition há `audition_add_effect`, que usa o menu e esconde a janela depois.

## Ajustes em unidades reais

`audition_session_read` lista, em `settings`, os ajustes de cada efeito na unidade da tela. `audition_session_edit` aceita esses nomes (em inglês, iguais em qualquer idioma do Audition) e recusa valor fora da faixa medida antes de tocar na sessão. Cada ajuste diz como é conhecido (`proof`):

- `audio`: escala medida em áudio, no mixdown (`e2e/run.mjs`, passos "unit:").
- `window`: escala lida na janela do efeito (os dois extremos do controle e o valor padrão que o Audition grava), o valor é salvo de volta igual, e o áudio confirma o sentido, mas não o tamanho.

| Efeito | Ajustes | Prova |
|---|---|---|
| ParametricEQ | Band 1–5 Frequency (Hz), Q, Gain (−24 a +24 dB), On; Low/High Shelf Frequency, Gain, On; High/Low Pass On, Frequency (−3 dB no corte), Slope (12 ou 24 dB/oitava); Output Gain | audio, a 48 e a 44,1 kHz. O Q vale só no modo Q constante (o padrão); fora dele é recusado com `NOT_PROVEN` |
| HardLimit | Ceiling (−25 a −0,1 dBFS), Input Boost (−50 a +25 dB) | audio |
| NotchFilter | Notch 1–6 Frequency (Hz), Gain (−48 a 0 dB), On | audio, a 48 e a 44,1 kHz |
| SingleBandCompressor, TubeModeledCompressor | Output Gain, Threshold (dB), Ratio, Attack, Release (ms) | audio |
| Dynamics | AutoGate On, Threshold, Attack, Release, Hold; Compressor On, Threshold, Ratio, Attack, Release, Makeup; Expander On, Threshold, Ratio; Limiter On, Threshold, Release | audio (curvas estáticas e degrau de nível) |
| DeEsser | Threshold (dB), Center Frequency (Hz) | audio |
| DeHummer | Frequency (Hz), Gain (dB), Number of Harmonics | audio |
| DeNoise, DeReverb | Amount (0 a 1, mostrado como %) | audio |
| AdaptiveNoiseReduction | Reduce Noise By (0 a 40 dB) | window: pedidos 10, 20 e 40 dB tiraram 8,2, 11,6 e 12,3 dB de ruído estacionário |
| IntraClip | Target Volume Level (−20 a −10 dB RMS) | window: num tom constante, alvo mais baixo deu saída mais baixa, mas menos do que o alvo mudou |

Ficam sem unidade, só por índice na escala do arquivo (0 a 1): os demais parâmetros do AdaptiveNoiseReduction e do IntraClip, o AutoClickRemover (Threshold e Complexity, de 1 a 100 na janela) e a curva do DynamicsProcessing. Nos efeitos de bloco binário, os campos não listados são recusados com `NOT_EDITABLE`; só `powered` funciona neles.

Depois que a sessão toca (o mixdown não faz isso), o Audition 27 grava o bloco do DeNoise e do DeReverb numa forma mais longa: os 36 bytes de sempre, com o Amount no mesmo lugar, mais o que o efeito aprendeu do áudio (um contador de 4098 valores de 64 bits, 32.820 bytes ao todo). O servidor lê e grava o Amount nas duas formas e mantém a parte aprendida como está. Medido: na voz real, Amount 0,2 → 0,8 baixou as pausas em 6,7 dB com o bloco curto e 6,4 dB com o longo (DeNoise), e 4,2 dB nas duas formas (DeReverb). Os outros efeitos de bloco binário (DeEsser, DeHummer, os dois compressores e o Dynamics) mantiveram o tamanho depois de tocar. Se o Audition gravar um bloco numa forma ainda não comprovada, a edição é desfeita e o erro é `UNVERIFIED` (não foi possível conferir), e não `NOT_KEPT`.

Tempos medidos num degrau de nível (compressor a −30 dB, 10:1): a redução chega a 63 % em 11, 35 e 120 ms com attack de 10, 30 e 100 ms, e se recupera 90 % em 83 e 235 ms com release de 100 e 300 ms.

## Garantias

- Não sobrescreve arquivo sem `overwrite: true`, e recusa uma extensão que o formato não usa (o Audition trocaria o nome calado).
- Não fecha documento com alterações sem `discard: true`.
- `audition_session_edit` confere tudo antes: um pedido inválido não muda nada e mantém o histórico de desfazer. Depois relê cada valor; se o Audition não guardou um, restaura a sessão e responde `NOT_KEPT`; se gravou o bloco de um efeito numa forma que o servidor não sabe ler, também restaura e responde `UNVERIFIED`. As 10 cópias mais novas ficam em `audition-mcp backups`, ao lado da sessão.
- O processo do Audition é conferido com `process.kill(pid, 0)`, sem `tasklist`; a busca completa só acontece na primeira chamada ou depois de uma falha.

## Limites conhecidos

- Só Windows, e o Audition precisa estar aberto.
- `audition_session_edit` perde o histórico de desfazer da sessão quando aplica uma mudança válida, porque ela é fechada e aberta de novo.
- Um clipe mono numa sessão estéreo toca nos dois canais como mono duplo: o mixdown e `audition_analyze` numa sessão medem 3 LU acima do arquivo mono.
- O Audition lê arquivos Opus limitados a 0 dBFS; o FFmpeg mede o pico original.
- O MP3 exportado pelo Audition sai de 0,2 a 0,26 dB mais baixo que a fonte (é o codificador dele).
- O Audition não deixa ClickPopEliminator, Doppler, GraphicPhaseShifter e PitchBender entrarem no rack de uma faixa.
- Se o cliente MCP for um app empacotado (MSIX), como o Claude Desktop da Microsoft Store, as pastas de troca ficam em `%TEMP%\audition-mcp`, porque o Windows esconde do Audition o que o app grava em AppData.

## Skill para o Claude: engenheiro de áudio sênior

A pasta [`skills/engenheiro-audio-senior`](skills/engenheiro-audio-senior) traz uma skill que ensina o Claude a usar este servidor como um engenheiro de pós-produção: mede antes de mexer, escolhe a cadeia de efeitos pela medição, mira o loudness de cada destino (YouTube, podcast, audiobook, broadcast) e entrega sessão, master e comparativo antes e depois.

Para instalar no Claude Code, copie a pasta para `~/.claude/skills/engenheiro-audio-senior` (ou para `.claude/skills/` do seu projeto). No claude.ai, compacte a pasta em .zip e envie na área de Skills das configurações. A referência à norma da ABNT ainda não foi conferida.

## Contribuir

Issues e pull requests são bem-vindos. O passo a passo e as regras estão em [CONTRIBUTING.md](CONTRIBUTING.md).

## Licença

[MIT](LICENSE). Projeto independente, sem ligação com a Adobe. Adobe e Audition são marcas da Adobe Inc.
