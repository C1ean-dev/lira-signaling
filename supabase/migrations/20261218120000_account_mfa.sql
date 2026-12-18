-- Opt-in MFA for the Lira account and market. Apply after account + market migrations.
-- The Auth service issues the signed aal claim; the current verified factors live in auth.mfa_factors.
begin;

create or replace function public.lira_account_mfa_allowed()
returns boolean
language sql stable security definer set search_path = ''
as $$
  select auth.uid() is not null and (
    coalesce(auth.jwt()->>'aal', 'aal1') = 'aal2'
    or not exists (
      select 1 from auth.mfa_factors
      where user_id = auth.uid() and status = 'verified'
    )
  );
$$;
revoke all on function public.lira_account_mfa_allowed() from public, anon, authenticated;
grant execute on function public.lira_account_mfa_allowed() to authenticated;

-- Raise instead of returning an empty result: the sync must never mistake an
-- unverified login for an empty account. No factor secret is exposed.
create or replace function public.lira_require_account_mfa()
returns boolean
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not public.lira_account_mfa_allowed() then
    raise exception 'lira_mfa_required' using errcode = '42501';
  end if;
  return true;
end;
$$;
revoke all on function public.lira_require_account_mfa() from public, anon, authenticated;
grant execute on function public.lira_require_account_mfa() to authenticated;

drop policy if exists lira_account_mfa_opt_in on public.lira_account_items;
create policy lira_account_mfa_opt_in on public.lira_account_items
  as restrictive for all to authenticated
  using ((select public.lira_require_account_mfa()))
  with check ((select public.lira_require_account_mfa()));

drop policy if exists lira_market_mfa_opt_in on public.lira_market_listings;
create policy lira_market_mfa_opt_in on public.lira_market_listings
  as restrictive for select to authenticated
  using ((select public.lira_require_account_mfa()));

-- Guard the RPC entry points explicitly; the market functions are SECURITY
-- DEFINER and do not rely on RLS. Business logic below is unchanged.

create or replace function public.lira_write_account_item(
  p_owner uuid, p_key text, p_revision uuid, p_payload jsonb
) returns uuid
language plpgsql security invoker set search_path = ''
as $$
declare next_revision uuid;
begin
  if auth.uid() is null or auth.uid() is distinct from p_owner then
    raise insufficient_privilege;
  end if;
  perform public.lira_require_account_mfa();
  if p_revision is null then
    insert into public.lira_account_items (owner_id, item_key, payload)
    values (p_owner, p_key, p_payload)
    on conflict (owner_id, item_key) do nothing
    returning revision into next_revision;
  else
    update public.lira_account_items
    set payload = p_payload, revision = gen_random_uuid()
    where owner_id = p_owner and item_key = p_key and revision = p_revision
    returning revision into next_revision;
  end if;
  return next_revision;
end;
$$;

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
  perform public.lira_require_account_mfa();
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
  perform public.lira_require_account_mfa();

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
  perform public.lira_require_account_mfa();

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
  perform public.lira_require_account_mfa();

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

commit;
