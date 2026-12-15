# Supabase

As migrations do Supabase do Lira moram neste repositório (backend), não no
app. O cliente Lira só usa as tabelas e RPCs pelo proxy de conta
(`/account`); ele não roda migration e não tem credencial para isso.

## Como aplicar

As migrations são aplicadas manualmente pelo dono do projeto Supabase.
Elas são **idempotentes**: reaplicar a mesma migration (ou aplicar sobre um
banco onde parte dela já existe) não dá erro nem apaga dados — os objetos
são criados com guardas de existência (`if not exists`,
`drop policy if exists`, `create or replace function`) e colunas/PK/FK
faltantes de uma aplicação parcial são completadas.

- **SQL Editor** do dashboard do Supabase: colar o conteúdo do arquivo em
  `migrations/` e rodar; ou
- **CLI**: `supabase db push` a partir deste repositório.

## Conta e sincronização

`migrations/20261207120932_account_sync.sql` cria a tabela
`lira_account_items` e a RPC `lira_write_account_item`, base do sync de
conta (perfil, Digimon, amigos, coleção de cartas etc.). Ela já está
aplicada em produção há tempos e veio do repositório do Lira só como
registro — não precisa rodar de novo (e, se rodar, é idempotente).

## Mercado de cartas Pokémon

`migrations/20261214210000_pokemon_market.sql` cria a tabela
`lira_market_listings` e as RPCs `lira_market_publish`,
`lira_market_cancel`, `lira_market_buy` e `lira_market_claim_expired`
(escrow e transferência atômica de Bits/carta entre usuários logados).
O teste SQL correspondente fica em `tests/pokemon_market.test.sql`.

Ordem de go-live do mercado:

1. Aplicar esta migration no Supabase.
2. lira-signaling com as rotas do mercado no proxy (mergeado no PR #17 e
   deployado no code.run).
3. Merge do Lira #375 + release — só esse passo libera a vitrine do dia;
   os anúncios entre usuários precisam dos três.
