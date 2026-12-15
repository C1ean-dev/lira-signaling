-- Teste das RPCs do mercado num Postgres descartável (NÃO rodar em produção).
-- Da raiz do repo, num banco vazio:
--   psql -h <host> -p <porta> -U postgres -f supabase/tests/pokemon_market.test.sql
-- Cria stubs de auth.users/auth.uid(), aplica as migrations de conta e
-- mercado e exercita publish/buy/cancel/claim_expired/RLS com asserts.
\set ON_ERROR_STOP on
create role anon nologin;
create role authenticated nologin;
create schema auth;
create table auth.users (id uuid primary key);
create function auth.uid() returns uuid language sql stable as
$$ select nullif(current_setting('test.uid', true), '')::uuid $$;
grant usage on schema auth to anon, authenticated;
grant execute on function auth.uid() to anon, authenticated;

\i supabase/migrations/20261207120932_account_sync.sql
\i supabase/migrations/20261214210000_pokemon_market.sql

insert into auth.users values
 ('11111111-1111-1111-1111-111111111111'),
 ('22222222-2222-2222-2222-222222222222'),
 ('33333333-3333-3333-3333-333333333333');

-- Vendedor (111): coleção com Mew exótica x2 e Pikachu comum x1; sem item digimon
insert into public.lira_account_items (owner_id, item_key, payload) values
 ('11111111-1111-1111-1111-111111111111','pokemon',
  '{"version":2,"boostersOpened":10,"boostersByPack":{"sv03.5":10},"pityCounter":3,"cards":{
    "sv03.5-205":{"count":2,"setId":"sv03.5","name":"Mew","rarity":"Special illustration rare","rank":"exotic","localId":"205","image":"https://assets.tcgdex.net/en/sv/sv03.5/205","firstObtainedAt":1000},
    "sv03.5-062":{"count":1,"setId":"sv03.5","name":"Pikachu","rarity":"Common","rank":"common","localId":"062","firstObtainedAt":2000}}}');
-- Comprador (222): 500 Bits, sem coleção
insert into public.lira_account_items (owner_id, item_key, payload) values
 ('22222222-2222-2222-2222-222222222222','digimon',
  '{"tamer":{"id":"buyer-game","name":"Comprador","bits":500,"starterClaimed":true,"digimons":[]}}');
-- Pobre (333): 10 Bits
insert into public.lira_account_items (owner_id, item_key, payload) values
 ('33333333-3333-3333-3333-333333333333','digimon','{"tamer":{"id":"poor","bits":10}}');

-- 1) publish Mew por 300 (escrow: count 2->1)
set test.uid = '11111111-1111-1111-1111-111111111111';
select * from lira_market_publish('sv03.5-205', 300, '  Clean  ') \gset
\echo listing1=:id status=:status seller_name=:seller_name price=:price
select payload #>> '{cards,sv03.5-205,count}' as mew_count_after_publish
from public.lira_account_items where owner_id='11111111-1111-1111-1111-111111111111' and item_key='pokemon';

-- 2) publish carta que não tem -> market_card_not_owned
do $$ begin
  perform public.lira_market_publish('sv10-001', 50, 'Clean');
  raise exception 'FALHOU: publish sem carta passou';
exception when others then
  if sqlerrm <> 'market_card_not_owned' then raise; end if;
  raise notice 'ok publish sem carta: %', sqlerrm;
end $$;

-- 3) preço inválido
do $$ begin
  perform public.lira_market_publish('sv03.5-062', 0, 'Clean');
  raise exception 'FALHOU: preco 0 passou';
exception when others then
  if sqlerrm <> 'market_invalid_price' then raise; end if;
  raise notice 'ok preco invalido: %', sqlerrm;
end $$;

-- 4) comprar o próprio anúncio -> market_own_listing
do $$ declare v_id uuid; begin
  select id into v_id from public.lira_market_listings where status='active';
  perform public.lira_market_buy(v_id);
  raise exception 'FALHOU: compra propria passou';
exception when others then
  if sqlerrm <> 'market_own_listing' then raise; end if;
  raise notice 'ok compra propria: %', sqlerrm;
end $$;

-- 5) pobre tenta comprar -> market_insufficient_bits, sem efeito
set test.uid = '33333333-3333-3333-3333-333333333333';
do $$ declare v_id uuid; begin
  select id into v_id from public.lira_market_listings where status='active';
  perform public.lira_market_buy(v_id);
  raise exception 'FALHOU: compra sem saldo passou';
exception when others then
  if sqlerrm <> 'market_insufficient_bits' then raise; end if;
  raise notice 'ok sem saldo: %', sqlerrm;
end $$;
select payload #>> '{tamer,bits}' as poor_bits, (select status from public.lira_market_listings limit 1) as listing_status
from public.lira_account_items where owner_id='33333333-3333-3333-3333-333333333333' and item_key='digimon';

-- 6) comprador compra: 500->200, vendedor (sem digimon) ganha {tamer:{bits:300}}, carta vai p/ comprador
set test.uid = '22222222-2222-2222-2222-222222222222';
select (lira_market_buy(id)).status as bought_status from public.lira_market_listings where status='active';
select payload #>> '{tamer,bits}' as buyer_bits from public.lira_account_items
 where owner_id='22222222-2222-2222-2222-222222222222' and item_key='digimon';
select payload as seller_digimon_payload from public.lira_account_items
 where owner_id='11111111-1111-1111-1111-111111111111' and item_key='digimon';
select payload #> '{cards,sv03.5-205}' as buyer_mew from public.lira_account_items
 where owner_id='22222222-2222-2222-2222-222222222222' and item_key='pokemon';

-- 7) venda dupla: comprar de novo -> market_listing_unavailable
do $$ declare v_id uuid; begin
  select id into v_id from public.lira_market_listings where status='sold';
  perform public.lira_market_buy(v_id);
  raise exception 'FALHOU: venda dupla passou';
exception when others then
  if sqlerrm <> 'market_listing_unavailable' then raise; end if;
  raise notice 'ok venda dupla: %', sqlerrm;
end $$;

-- 8) publish Pikachu (count1 -> sai do álbum) e cancel devolve
set test.uid = '11111111-1111-1111-1111-111111111111';
select (lira_market_publish('sv03.5-062', 25, 'Clean')).id as pika_listing \gset
select payload -> 'cards' ? 'sv03.5-062' as pika_in_album_during_listing
from public.lira_account_items where owner_id='11111111-1111-1111-1111-111111111111' and item_key='pokemon';
-- outro usuário não cancela
set test.uid = '22222222-2222-2222-2222-222222222222';
do $$ declare v_id uuid; begin
  select id into v_id from public.lira_market_listings where status='active';
  perform public.lira_market_cancel(v_id);
  raise exception 'FALHOU: cancel de outro passou';
exception when others then
  if sqlerrm <> 'market_not_owner' then raise; end if;
  raise notice 'ok cancel de outro: %', sqlerrm;
end $$;
set test.uid = '11111111-1111-1111-1111-111111111111';
select (lira_market_cancel(:'pika_listing')).status as cancelled_status;
select payload #> '{cards,sv03.5-062}' as pika_back
from public.lira_account_items where owner_id='11111111-1111-1111-1111-111111111111' and item_key='pokemon';

-- 9) expirado: publish Mew de novo, força expiração, claim devolve (count 1->2)
select (lira_market_publish('sv03.5-205', 999, 'Clean')).id as mew2_listing \gset
update public.lira_market_listings set expires_at = now() - interval '1 hour' where id = :'mew2_listing';
select public.lira_market_claim_expired() as claimed;
select public.lira_market_claim_expired() as claimed_again;
select payload #>> '{cards,sv03.5-205,count}' as mew_count_final,
       (select status from public.lira_market_listings where id=:'mew2_listing') as expired_status
from public.lira_account_items where owner_id='11111111-1111-1111-1111-111111111111' and item_key='pokemon';

-- 10) limite de 10 anúncios ativos
insert into public.lira_market_listings (seller_id, seller_name, card_id, set_id, card_name, rarity, rank, price)
select '11111111-1111-1111-1111-111111111111','Clean','sv03.5-062','sv03.5','Pikachu','Common','common',25
from generate_series(1,10);
do $$ begin
  perform public.lira_market_publish('sv03.5-062', 25, 'Clean');
  raise exception 'FALHOU: 11o anuncio passou';
exception when others then
  if sqlerrm <> 'market_listing_limit' then raise; end if;
  raise notice 'ok limite 10: %', sqlerrm;
end $$;
delete from public.lira_market_listings where status='active';

-- 11) sem auth -> 42501
set test.uid = '';
do $$ begin
  perform public.lira_market_claim_expired();
  raise exception 'FALHOU: sem auth passou';
exception when insufficient_privilege then
  raise notice 'ok sem auth: %', sqlerrm;
end $$;

-- 12) RLS: authenticated só lê vitrine + próprios; escrita direta negada
set role authenticated;
set test.uid = '22222222-2222-2222-2222-222222222222';
select count(*) as buyer_visible_listings from public.lira_market_listings;
do $$ begin
  insert into public.lira_market_listings (seller_id, seller_name, card_id, set_id, card_name, rarity, rank, price)
  values ('22222222-2222-2222-2222-222222222222','X','sv03.5-062','sv03.5','Pikachu','Common','common',1);
  raise exception 'FALHOU: insert direto passou';
exception when insufficient_privilege then
  raise notice 'ok insert direto negado';
end $$;
reset role;
\echo TODOS OS TESTES SQL PASSARAM

-- 13) RLS vitrine: anúncio ativo de outro aparece; anon não lê nada
insert into public.lira_market_listings (seller_id, seller_name, card_id, set_id, card_name, rarity, rank, price)
values ('11111111-1111-1111-1111-111111111111','Clean','sv03.5-062','sv03.5','Pikachu','Common','common',25);
set role authenticated;
set test.uid = '22222222-2222-2222-2222-222222222222';
select count(*) as buyer_sees_active from public.lira_market_listings where status='active';
set role anon;
do $$ begin
  perform count(*) from public.lira_market_listings;
  raise exception 'FALHOU: anon leu listings';
exception when insufficient_privilege then
  raise notice 'ok anon sem leitura';
end $$;
reset role;
