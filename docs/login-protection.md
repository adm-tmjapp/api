# Proteção de login da TMJ

## Uma proteção para as três superfícies

- Administrativo (CRM): `POST /api/auth/login`.
- Passageiro e Motorista: `POST /api/v2/auth/login`.
- As duas rotas passam pelo mesmo controller e pelo mesmo verificador de senha. O legado `/users/auth-phone` em JavaScript não é montado pelo servidor TypeScript e fica fora do escopo. Não há mudança na emissão de tokens, nos convites nem na recuperação de senha. As rotas de recuperação pública por e-mail (/forgot-password, /forgot-password/verify, /reset-password) e de confirmação autenticada por e-mail/SMS (/email/send-code, /email/verify, /phone/send-code, /phone/verify, aliases /validate e /resend-code) compartilham o controller entre as versões. Não são um segundo caminho de login por senha, mas devem receber política própria de expiração, reenvio e verificação em uma rodada separada.

O limite temporário é aplicado antes de consultar usuários e verificar senhas. Uma segunda verificação, após a consulta e antes do bcrypt, associa aliases do mesmo usuário (telefone e e-mail) ao mesmo orçamento. O HTTP 429 vem com `Retry-After` e a mensagem que as versões atuais dos clientes já leem em respostas 4xx. A API não inclui credenciais ou identificadores nas chaves de armazenamento nem registra tentativas individuais.

Os orçamentos iniciais são 90 verificações por minuto por origem, 5 falhas em cinco minutos por combinação identificador/origem, 10 por identificador em cinco minutos e 10 para a conta em cinco minutos, além de oito verificações concorrentes por processo. Eles expiram automaticamente. Os contadores são limitados e em memória; não há bloqueio persistente de conta.

## Antes de publicar

1. Em homologação, confirmar o caminho de entrada do Cloud Run ou do proxy, sem assumir que o endereço de conexão é o do cliente. Por padrão, nenhum cabeçalho de encaminhamento é confiável. Só definir `TMJ_LOGIN_TRUSTED_PROXY_IPS` (lista de endereços exatos do salto imediato) se o proxy sanitiza o cabeçalho, anexa o cliente por último e não pode ser contornado. Cloud Run (K_SERVICE) ou TMJ_LOGIN_BEHIND_PROXY=true omite os limites dependentes da origem se não puder determinar com segurança o cliente real. Os limites por identificador e conta e o teto de concorrência continuam ativos. Se a topologia não permitir confiança explícita, aplicar o limite complementar por origem na borda compartilhada antes de homologar a proteção nesse ambiente.
2. Verificar duas origens, dois clientes na mesma rede e os fluxos de login dos builds suportados dos apps e do CRM. Ajustar limites com dados de homologação. Não usar contas ou tráfego de produção no teste.
3. Em mais de uma réplica os limites locais são independentes. Adicionar limites compartilhados no ingresso ou armazenamento comum antes de depender de cotas globais. CAPTCHA, MFA e limitação de envio de códigos não foram implementados nesta entrega.

Rode `npm run test:login-guard` com Node 22. O teste usa apenas loopback, dados inventados e dependências externas simuladas.
