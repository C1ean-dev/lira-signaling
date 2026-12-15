-- Mercado de cartas Pokémon entre usuários.
--
-- A coleção Pokémon sincroniza como item de conta 'pokemon' (payload =
-- coleção v2) e os Bits ficam em payload.tamer.bits do item 'digimon',
-- ambos em public.lira_account_items. Publicar tira a carta da coleção
-- do vendedor (escrow), comprar transfere Bits e carta atomicamente e
-- cancelar/expirar devolve a carta. Toda escrita é via RPC
-- security definer; a tabela só expõe leitura (vitrine pública para
-- usuários logados + os próprios anúncios em qualquer status).
--
-- Erros de negócio usam errcode P0001 com mensagem estável
-- (market_*) para o cliente traduzir.
--
-- Idempotente: pode ser reaplicada sem erro e sem apagar dados
-- (create ... if not exists, drop policy if exists antes de recriar,
-- create or replace function). Se uma aplicação parcial antiga deixou
-- a tabela sem alguma coluna/PK/FK, os guardas abaixo completam.

create table if not exists public.lira_market_listings (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid not null references auth.users(id) on delete cascade,
  seller_name text not null check (length(seller_name) between 1 and 40),
  card_id text not null check (length(card_id) between 1 and 64),
  set_id text not null check (set_id in ('sv03.5', 'sv08.5', 'sv10')),
  card_name text not null check (length(card_name) between 1 and 120),
  rarity text not null check (length(rarity) between 1 and 64),
  rank text not null check (rank in ('common', 'uncommon', 'rare', 'epic', 'legendary', 'exotic')),
  local_id text not null default '' check (length(local_id) <= 16),
  image text check (image is null or image like 'https://%'),
  price int not null check (price between 1 and 100000),
  status text not null default 'active' check (status in ('active', 'sold', 'cancelled', 'expired')),
  buyer_id uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '7 days'),
  sold_at timestamptz,
  -- firstObtainedAt original da carta, para cancelar/expirar devolver
  -- a carta ao álbum como estava.
  first_obtained_at bigint not null default 0
);

-- Convergência para aplicação parcial antiga: completa o que faltar.
-- Colunas obrigatórias sem default natural entram com default que a
-- própria check rejeita, só para preencher linhas existentes; inserts
-- novos continuam tendo que informar o valor válido.
alter table public.lira_market_listings
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists seller_id uuid,
  add column if not exists seller_name text default '',
  add column if not exists card_id text default '',
  add column if not exists set_id text default '',
  add column if not exists card_name text default '',
  add column if not exists rarity text default '',
  add column if not exists rank text default '',
  add column if not exists local_id text default '',
  add column if not exists image text,
  add column if not exists price int default 0,
  add column if not exists status text default 'active',
  add column if not exists buyer_id uuid,
  add column if not exists created_at timestamptz default now(),
  add column if not exists expires_at timestamptz default (now() + interval '7 days'),
  add column if not exists sold_at timestamptz,
  add column if not exists first_obtained_at bigint default 0;
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.lira_market_listings'::regclass and contype = 'p'
  ) then
    alter table public.lira_market_listings add primary key (id);
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.lira_market_listings'::regclass and contype = 'f'
      and conkey = array[
        (select attnum from pg_attribute
         where attrelid = 'public.lira_market_listings'::regclass
           and attname = 'seller_id')
      ]::smallint[]
  ) then
    alter table public.lira_market_listings
      add foreign key (seller_id) references auth.users(id) on delete cascade;
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.lira_market_listings'::regclass and contype = 'f'
      and conkey = array[
        (select attnum from pg_attribute
         where attrelid = 'public.lira_market_listings'::regclass
           and attname = 'buyer_id')
      ]::smallint[]
  ) then
    alter table public.lira_market_listings
      add foreign key (buyer_id) references auth.users(id) on delete set null;
  end if;
end $$;

create index if not exists lira_market_listings_vitrine_idx
  on public.lira_market_listings (status, expires_at);
create index if not exists lira_market_listings_seller_idx
  on public.lira_market_listings (seller_id, status);

alter table public.lira_market_listings enable row level security;
revoke all on table public.lira_market_listings from public, anon, authenticated;
grant select on table public.lira_market_listings to authenticated;

-- Vitrine: anúncios ativos e não expirados de qualquer usuário, mais os
-- próprios em qualquer status (para "meus anúncios" e histórico).
drop policy if exists lira_market_read_listings on public.lira_market_listings;
create policy lira_market_read_listings on public.lira_market_listings
  for select to authenticated using (
    (status = 'active' and expires_at > now())
    or seller_id = (select auth.uid())
  );

-- ---------------------------------------------------------------------
-- Helpers internos (sem grant para authenticated: só as RPCs chamam).
-- ---------------------------------------------------------------------

-- Soma 1 cópia da carta na coleção 'pokemon' do dono, criando o item
-- (coleção v2 vazia) se ainda não existir. p_entry é o snapshot da
-- carta (mesmo formato de cards[card_id] na coleção).
create or replace function public.lira_market_add_card(p_owner uuid, p_card_id text, p_entry jsonb)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_payload jsonb;
  v_cards jsonb;
  v_existing jsonb;
  v_entry jsonb;
  v_count int;
begin
  insert into public.lira_account_items (owner_id, item_key, payload)
  values (p_owner, 'pokemon',
    '{"version":2,"boostersOpened":0,"boostersByPack":{},"pityCounter":0,"cards":{}}'::jsonb)
  on conflict (owner_id, item_key) do nothing;

  select payload into v_payload
  from public.lira_account_items
  where owner_id = p_owner and item_key = 'pokemon'
  for update;

  if v_payload is null or jsonb_typeof(v_payload -> 'cards') is distinct from 'object' then
    v_payload := '{"version":2,"boostersOpened":0,"boostersByPack":{},"pityCounter":0,"cards":{}}'::jsonb;
  end if;
  v_cards := v_payload -> 'cards';
  v_existing := v_cards -> p_card_id;

  if jsonb_typeof(v_existing) = 'object'
     and jsonb_typeof(v_existing -> 'count') = 'number'
     and (v_existing ->> 'count')::numeric >= 1 then
    v_count := floor((v_existing ->> 'count')::numeric)::int + 1;
    v_entry := jsonb_set(v_existing, '{count}', to_jsonb(v_count));
  else
    v_entry := p_entry || jsonb_build_object('count', 1);
    if jsonb_typeof(v_entry -> 'firstObtainedAt') is distinct from 'number' then
      v_entry := jsonb_set(v_entry, '{firstObtainedAt}',
        to_jsonb(floor(extract(epoch from now()) * 1000)::bigint));
    end if;
  end if;

  update public.lira_account_items
  set payload = jsonb_set(v_payload, '{cards}', v_cards || jsonb_build_object(p_card_id, v_entry)),
      revision = gen_random_uuid()
  where owner_id = p_owner and item_key = 'pokemon';
end;
$$;

-- Credita Bits no item 'digimon' do dono. Se o vendedor ainda não tem
-- item 'digimon' (ou payload nulo/sem tamer), cria o mínimo válido
-- {tamer:{bits:N}} — restoreAccountDigimon normaliza o restante.
create or replace function public.lira_market_credit_bits(p_owner uuid, p_amount int)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_payload jsonb;
  v_bits int;
begin
  insert into public.lira_account_items (owner_id, item_key, payload)
  values (p_owner, 'digimon', jsonb_build_object('tamer', jsonb_build_object('bits', 0)))
  on conflict (owner_id, item_key) do nothing;

  select payload into v_payload
  from public.lira_account_items
  where owner_id = p_owner and item_key = 'digimon'
  for update;

  if v_payload is null then
    v_payload := jsonb_build_object('tamer', jsonb_build_object('bits', p_amount));
  elsif jsonb_typeof(v_payload -> 'tamer') is distinct from 'object' then
    v_payload := jsonb_set(v_payload, '{tamer}', jsonb_build_object('bits', p_amount));
  else
    v_bits := case
      when jsonb_typeof(v_payload #> '{tamer,bits}') = 'number'
        then floor((v_payload #>> '{tamer,bits}')::numeric)::int
      else 0
    end;
    v_payload := jsonb_set(v_payload, '{tamer,bits}', to_jsonb(v_bits + p_amount));
  end if;

  update public.lira_account_items
  set payload = v_payload, revision = gen_random_uuid()
  where owner_id = p_owner and item_key = 'digimon';
end;
$$;

revoke execute on function public.lira_market_add_card(uuid, text, jsonb) from public, anon, authenticated;
revoke execute on function public.lira_market_credit_bits(uuid, int) from public, anon, authenticated;

-- Snapshot da carta a partir de uma linha de anúncio, no formato da
-- coleção. p_first_obtained_at nulo mantém o do anúncio (cancelar /
-- expirar devolvem a carta como estava); na compra o cliente do
-- servidor carimba o instante da aquisição.
create or replace function public.lira_market_listing_entry(
  p_listing public.lira_market_listings, p_first_obtained_at bigint
) returns jsonb
language sql immutable set search_path = ''
as $$
  select jsonb_build_object(
    'count', 1,
    'setId', p_listing.set_id,
    'name', p_listing.card_name,
    'rarity', p_listing.rarity,
    'rank', p_listing.rank,
    'localId', p_listing.local_id,
    'firstObtainedAt', coalesce(p_first_obtained_at, p_listing.first_obtained_at)
  ) || case when p_listing.image is null then '{}'::jsonb
            else jsonb_build_object('image', p_listing.image) end
$$;

revoke execute on function public.lira_market_listing_entry(public.lira_market_listings, bigint)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- RPCs públicas do mercado.
-- ---------------------------------------------------------------------

create or replace function public.lira_market_publish(
  p_card_id text, p_price int, p_seller_name text
) returns public.lira_market_listings
language plpgsql security definer set search_path = ''
as $$
declare
  v_seller uuid := auth.uid();
  v_payload jsonb;
  v_cards jsonb;
  v_entry jsonb;
  v_count int;
  v_active int;
  v_name text;
  v_listing public.lira_market_listings;
begin
  if v_seller is null then
    raise exception 'market_not_authenticated' using errcode = '42501';
  end if;
  if p_price is null or p_price < 1 or p_price > 100000 then
    raise exception 'market_invalid_price' using errcode = 'P0001';
  end if;
  if p_card_id is null or length(p_card_id) < 1 or length(p_card_id) > 64 then
    raise exception 'market_card_not_owned' using errcode = 'P0001';
  end if;

  select count(*) into v_active
  from public.lira_market_listings
  where seller_id = v_seller and status = 'active' and expires_at > now();
  if v_active >= 10 then
    raise exception 'market_listing_limit' using errcode = 'P0001';
  end if;

  -- Escrow: a carta sai da coleção do vendedor na mesma transação.
  select payload into v_payload
  from public.lira_account_items
  where owner_id = v_seller and item_key = 'pokemon'
  for update;
  if v_payload is null or jsonb_typeof(v_payload -> 'cards') is distinct from 'object' then
    raise exception 'market_card_not_owned' using errcode = 'P0001';
  end if;
  v_cards := v_payload -> 'cards';
  v_entry := v_cards -> p_card_id;
  if jsonb_typeof(v_entry) is distinct from 'object'
     or jsonb_typeof(v_entry -> 'count') is distinct from 'number'
     or (v_entry ->> 'count')::numeric < 1
     or coalesce(v_entry ->> 'name', '') = ''
     or coalesce(v_entry ->> 'setId', '') not in ('sv03.5', 'sv08.5', 'sv10')
     or coalesce(v_entry ->> 'rank', '') not in
        ('common', 'uncommon', 'rare', 'epic', 'legendary', 'exotic') then
    raise exception 'market_card_not_owned' using errcode = 'P0001';
  end if;

  v_count := floor((v_entry ->> 'count')::numeric)::int;
  if v_count <= 1 then
    v_cards := v_cards - p_card_id;
  else
    v_cards := jsonb_set(v_cards, array[p_card_id, 'count'], to_jsonb(v_count - 1));
  end if;
  update public.lira_account_items
  set payload = jsonb_set(v_payload, '{cards}', v_cards),
      revision = gen_random_uuid()
  where owner_id = v_seller and item_key = 'pokemon';

  v_name := left(nullif(btrim(coalesce(p_seller_name, '')), ''), 40);
  insert into public.lira_market_listings (
    seller_id, seller_name, card_id, set_id, card_name, rarity, rank,
    local_id, image, price, first_obtained_at
  ) values (
    v_seller,
    coalesce(v_name, 'Treinador'),
    p_card_id,
    v_entry ->> 'setId',
    left(v_entry ->> 'name', 120),
    left(coalesce(nullif(v_entry ->> 'rarity', ''), 'Rare'), 64),
    v_entry ->> 'rank',
    left(coalesce(v_entry ->> 'localId', ''), 16),
    case when v_entry ->> 'image' like 'https://%' then v_entry ->> 'image' end,
    p_price,
    case when jsonb_typeof(v_entry -> 'firstObtainedAt') = 'number'
      then floor((v_entry ->> 'firstObtainedAt')::numeric)::bigint else 0 end
  )
  returning * into v_listing;

  return v_listing;
end;
$$;

create or replace function public.lira_market_cancel(p_listing_id uuid)
returns public.lira_market_listings
language plpgsql security definer set search_path = ''
as $$
declare
  v_seller uuid := auth.uid();
  v_listing public.lira_market_listings;
begin
  if v_seller is null then
    raise exception 'market_not_authenticated' using errcode = '42501';
  end if;

  select * into v_listing
  from public.lira_market_listings
  where id = p_listing_id
  for update;
  if not found or v_listing.status <> 'active' then
    raise exception 'market_listing_unavailable' using errcode = 'P0001';
  end if;
  if v_listing.seller_id <> v_seller then
    raise exception 'market_not_owner' using errcode = 'P0001';
  end if;

  perform public.lira_market_add_card(
    v_seller, v_listing.card_id,
    public.lira_market_listing_entry(v_listing, null));

  update public.lira_market_listings
  set status = 'cancelled'
  where id = v_listing.id
  returning * into v_listing;

  return v_listing;
end;
$$;

create or replace function public.lira_market_buy(p_listing_id uuid)
returns public.lira_market_listings
language plpgsql security definer set search_path = ''
as $$
declare
  v_buyer uuid := auth.uid();
  v_listing public.lira_market_listings;
  v_payload jsonb;
  v_bits int;
begin
  if v_buyer is null then
    raise exception 'market_not_authenticated' using errcode = '42501';
  end if;

  -- Lock da linha: venda dupla é impossível, o segundo comprador espera
  -- e enxerga o status já vendido.
  select * into v_listing
  from public.lira_market_listings
  where id = p_listing_id
  for update;
  if not found or v_listing.status <> 'active' or v_listing.expires_at <= now() then
    raise exception 'market_listing_unavailable' using errcode = 'P0001';
  end if;
  if v_listing.seller_id = v_buyer then
    raise exception 'market_own_listing' using errcode = 'P0001';
  end if;

  -- Pré-lock determinístico dos itens tocados (evita deadlock entre
  -- compras cruzadas); itens ausentes são criados pelos helpers.
  perform 1
  from public.lira_account_items
  where (owner_id, item_key) in (
    (v_buyer, 'digimon'), (v_buyer, 'pokemon'), (v_listing.seller_id, 'digimon'))
  order by owner_id, item_key
  for update;

  select payload into v_payload
  from public.lira_account_items
  where owner_id = v_buyer and item_key = 'digimon';
  v_bits := case
    when jsonb_typeof(v_payload #> '{tamer,bits}') = 'number'
      then floor((v_payload #>> '{tamer,bits}')::numeric)::int
    else 0
  end;
  if v_bits < v_listing.price then
    raise exception 'market_insufficient_bits' using errcode = 'P0001';
  end if;

  update public.lira_account_items
  set payload = jsonb_set(v_payload, '{tamer,bits}', to_jsonb(v_bits - v_listing.price)),
      revision = gen_random_uuid()
  where owner_id = v_buyer and item_key = 'digimon';

  perform public.lira_market_credit_bits(v_listing.seller_id, v_listing.price);
  perform public.lira_market_add_card(
    v_buyer, v_listing.card_id,
    public.lira_market_listing_entry(
      v_listing, floor(extract(epoch from now()) * 1000)::bigint));

  update public.lira_market_listings
  set status = 'sold', buyer_id = v_buyer, sold_at = now()
  where id = v_listing.id
  returning * into v_listing;

  return v_listing;
end;
$$;

-- Devolução preguiçosa: o cliente chama ao abrir o mercado e recebe de
-- volta as cartas dos próprios anúncios vencidos. Retorna quantos
-- anúncios expiraram nesta chamada.
create or replace function public.lira_market_claim_expired()
returns int
language plpgsql security definer set search_path = ''
as $$
declare
  v_seller uuid := auth.uid();
  v_listing public.lira_market_listings;
  v_claimed int := 0;
begin
  if v_seller is null then
    raise exception 'market_not_authenticated' using errcode = '42501';
  end if;

  for v_listing in
    select * from public.lira_market_listings
    where seller_id = v_seller and status = 'active' and expires_at <= now()
    order by expires_at
    for update
  loop
    perform public.lira_market_add_card(
      v_seller, v_listing.card_id,
      public.lira_market_listing_entry(v_listing, null));
    update public.lira_market_listings
    set status = 'expired'
    where id = v_listing.id;
    v_claimed := v_claimed + 1;
  end loop;

  return v_claimed;
end;
$$;

revoke execute on function public.lira_market_publish(text, int, text) from public, anon;
grant execute on function public.lira_market_publish(text, int, text) to authenticated;
revoke execute on function public.lira_market_cancel(uuid) from public, anon;
grant execute on function public.lira_market_cancel(uuid) to authenticated;
revoke execute on function public.lira_market_buy(uuid) from public, anon;
grant execute on function public.lira_market_buy(uuid) to authenticated;
revoke execute on function public.lira_market_claim_expired() from public, anon;
grant execute on function public.lira_market_claim_expired() to authenticated;
