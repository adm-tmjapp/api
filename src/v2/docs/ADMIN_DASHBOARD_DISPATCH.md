# Indicadores de despacho no Dashboard administrativo

Adição compatível com o portal anterior na resposta de GET /api/v2/admin/dashboard.
O middleware administrativo não muda. Nenhum endereço, coordenada, placa ou
identificador de motorista é retornado pelo novo bloco.

- **Aceite:** corridas com aceite cronometrado entre primeira rodada de despacho
  e instante da consulta, dividido pelas corridas que entraram no despacho.
- **Cancelamento:** corridas da mesma coorte cujo status atual é cancelado,
  dividido pelo mesmo total. Uma corrida pode entrar nas duas contagens.
- **Tempo:** p50 e p90 por ordem observada, com resolução de segundos, do
  primeiro despacho ao aceite. Corridas sem datas válidas não entram na amostra.
- **Online:** contas ativas de motorista, declaradas disponíveis, com atualização
  GPS dentro da janela do despacho. Não significa que o motorista esteja ocioso.
  A janela segue DRIVER_MATCHING_LOCATION_FRESHNESS_MS (padrão 120 segundos).
- **Regiões:** configuração opcional TMJ_DASHBOARD_OPERATIONAL_REGIONS, JSON com
  id, label e bounds na ordem oeste, sul, leste, norte (WGS84). Usar áreas
  operacionais aprovadas, sem sobreposição. Limites leste e norte são exclusivos.
  Sem configuração válida, a API oferece apenas o total geral. Pontos que não
  pertencem a uma área configurada ficam no grupo fora das áreas; nenhuma
  localização individual sai do servidor. Não usar endereços cadastrais.
- Consultas complementares têm limite de execução e degradação independente;
  erro resulta em null, não zero. Antes de produção, verificar planos de
  execução no Mongo de homologação com volume representativo e definir áreas.

Testes locais: npm run build && node --test scripts/dashboard-dispatch.test.cjs.

Teste integrado: execute com Mongo descartável no loopback 127.0.0.1:18971 e rode node scripts/dashboard-dispatch.integration.cjs.
