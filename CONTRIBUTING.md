# Como contribuir

Toda ajuda é bem-vinda: correção de bug, ferramenta nova, efeito novo no rack, medição, documentação ou só um relato de problema.

## Relatar um problema

Abra uma issue dizendo a versão do Audition, o idioma dele, a versão do Node, a ferramenta chamada, os argumentos e a resposta (ou o erro) que voltou. Não anexe gravações com voz de outras pessoas sem autorização.

## Mandar uma mudança

1. Faça um fork e crie um branch a partir de `main`.
2. `npm ci` e `npm run build`.
3. `npm test` precisa passar. Se a mudança mexe com o Audition, rode também `node e2e/run.mjs` com o Audition aberto (`E2E_ONLY="trecho do nome"` roda só os passos que casam).
4. Abra um pull request explicando o que muda e como você conferiu.

## Regras do projeto

- Nada é dado como funcionando sem prova: um ajuste novo de efeito entra com a escala medida em áudio ou lida na janela do efeito, como descrito no README.
- Não sobrescrever arquivo nem fechar documento com alterações sem a opção explícita para isso.
- Comandos que abrem janela continuam recusados por padrão.
- Não inclua arquivos internos da Adobe, o `introspect/dom-dump.json`, áudios ou caminhos da sua máquina.

Ao contribuir, você concorda que a sua contribuição sai sob a mesma licença do projeto.
