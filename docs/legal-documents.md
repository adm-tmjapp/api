# Documentos no TMJ

Quatro posições fixas: Política de Uso e Termo de Uso, cada um para
`passenger` e `driver`. Isso não substitui o fluxo já existente de Política
de Privacidade. Não há carga automática, exclusão nem desativação dos textos.

## API v2

Prefixo público `/api/v2/legal-documents/:audience/:kind`, com `kind` igual
a `usage-policy` ou `terms`.

- `GET`: retorna `{document: null}` antes de existir uma publicação ou
  `{document: {version, publishedAt, blocks}}`. Pode ser utilizado sem login.
  Não expõe rascunho, identidade de quem publicou ou versões anteriores.
- As rotas administrativas usam o prefixo
  `/api/v2/admin/legal-documents/:audience/:kind`. Exigem um token administrativo
  e conta ativa com a função atual de administrador.
- `GET`: `{draft, published, history}`. Rascunho inclui `blocks`, `revision` e
  `updatedAt`; a publicação inclui `publishedBy`. O histórico contém metadados
  em ordem decrescente de publicação, incluindo a publicação atual.
- `PUT /draft` com `{blocks, expectedRevision}`: salva e retorna `{draft}`.
  Usar revisão zero somente na ausência de rascunho.
- `POST /publish` com `{expectedRevision}`: publica a revisão exata, limpa o
  rascunho e retorna `{document}`. Uma página desatualizada recebe 409 e
  deve recarregar antes de salvar ou publicar novamente.
- `GET /versions/:version`: lê o texto completo de uma versão já publicada,
  sem mudar o estado.

Os blocos são parágrafos, títulos ou itens de lista (`p`, `h1`, `h2`, `ul`,
`ol`) com alinhamento opcional e partes de texto (`runs`). A formatação é
estruturada, não HTML. Aceita 500 blocos, 5.000 partes e até 80 KiB do
conteúdo JSON normalizado; fontes `sans`, `serif`, `mono`, tamanho inteiro de
8 a 48 e links HTTPS sem credenciais. Rascunhos vazios não podem ser publicados.

A troca da versão pública e a limpeza do rascunho são uma única atualização
condicional no MongoDB. O texto de uma versão é armazenado separadamente e
permanece inacessível até entrar no histórico pela mesma atualização.
Uma falha com confirmação incerta não deve remover o texto possivelmente
publicado. Nenhuma versão publicada é alterada ou excluída.

Teste local sem banco ou dados reais:
`npm run build && node --test test/legalDocuments.test.cjs`.

A Política de Privacidade geral usa a combinação única `all/privacy-policy`, com o mesmo fluxo de rascunho, publicação e histórico dos termos. As rotas legadas de Política de Uso são mantidas por compatibilidade; nenhuma é renomeada ou migrada.
