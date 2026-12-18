-- Run only against an empty/disposable Postgres database from the repository root.
\set ON_ERROR_STOP on
create role anon nologin;
create role authenticated nologin;
create schema auth;
create table auth.users (id uuid primary key);
create table auth.mfa_factors (id uuid primary key default gen_random_uuid(), user_id uuid references auth.users(id), status text not null);
create function auth.uid() returns uuid language sql stable as
$$ select nullif(current_setting('test.uid', true), '')::uuid $$;
create function auth.jwt() returns jsonb language sql stable as
$$ select jsonb_build_object('aal', nullif(current_setting('test.aal', true), '')) $$;
grant usage on schema auth to anon, authenticated;
grant execute on function auth.uid(), auth.jwt() to anon, authenticated;

\i supabase/migrations/20261207120932_account_sync.sql
\i supabase/migrations/20261214210000_pokemon_market.sql
\i supabase/migrations/20261218120000_account_mfa.sql
\i supabase/migrations/20261218120000_account_mfa.sql

insert into auth.users values ('11111111-1111-4111-8111-111111111111'), ('22222222-2222-4222-8222-222222222222');
insert into auth.mfa_factors(user_id, status) values
  ('11111111-1111-4111-8111-111111111111', 'verified'),
  ('22222222-2222-4222-8222-222222222222', 'unverified');
insert into public.lira_account_items(owner_id, item_key, payload) values
  ('11111111-1111-4111-8111-111111111111', 'profile', '{"name":"MFA"}'),
  ('22222222-2222-4222-8222-222222222222', 'profile', '{"name":"Optional"}');
insert into public.lira_market_listings(seller_id, seller_name, card_id, set_id, card_name, rarity, rank, price)
values ('11111111-1111-4111-8111-111111111111', 'MFA', 'sv03.5-062', 'sv03.5', 'Pikachu', 'Common', 'common', 25);

set role authenticated;
set test.aal = 'aal1';
set test.uid = '22222222-2222-4222-8222-222222222222';
do $$ begin
  assert public.lira_account_mfa_allowed();
  assert (select count(*) from public.lira_account_items) = 1;
  assert public.lira_write_account_item(auth.uid(), 'new', null, '{}') is not null;
  assert (select count(*) from public.lira_market_listings) = 1;
  assert public.lira_market_claim_expired() = 0;
end $$;

set test.uid = '11111111-1111-4111-8111-111111111111';
do $$ begin
  assert not public.lira_account_mfa_allowed();
end $$;
do $$ begin
  perform count(*) from public.lira_account_items;
  raise exception 'MFA bypass: account read';
exception when insufficient_privilege then
  if sqlerrm <> 'lira_mfa_required' then raise; end if;
end $$;
do $$ begin
  insert into public.lira_account_items(owner_id,item_key,payload) values (auth.uid(),'blocked','{}');
  raise exception 'MFA bypass: account insert';
exception when insufficient_privilege then
  if sqlerrm <> 'lira_mfa_required' then raise; end if;
end $$;
do $$ begin
  perform public.lira_write_account_item(auth.uid(), 'blocked', null, '{}');
  raise exception 'MFA bypass: account write RPC';
exception when insufficient_privilege then
  if sqlerrm <> 'lira_mfa_required' then raise; end if;
end $$;
do $$ begin
  perform count(*) from public.lira_market_listings;
  raise exception 'MFA bypass: market read';
exception when insufficient_privilege then
  if sqlerrm <> 'lira_mfa_required' then raise; end if;
end $$;
do $$ begin
  perform public.lira_market_publish('sv03.5-062', 25, 'MFA');
  raise exception 'MFA bypass: market publish';
exception when insufficient_privilege then
  if sqlerrm <> 'lira_mfa_required' then raise; end if;
end $$;
do $$ begin
  perform public.lira_market_buy(gen_random_uuid());
  raise exception 'MFA bypass: market buy';
exception when insufficient_privilege then
  if sqlerrm <> 'lira_mfa_required' then raise; end if;
end $$;
do $$ begin
  perform public.lira_market_cancel(gen_random_uuid());
  raise exception 'MFA bypass: market cancel';
exception when insufficient_privilege then
  if sqlerrm <> 'lira_mfa_required' then raise; end if;
end $$;
do $$ begin
  perform public.lira_market_claim_expired();
  raise exception 'MFA bypass: market claim';
exception when insufficient_privilege then
  if sqlerrm <> 'lira_mfa_required' then raise; end if;
end $$;

set test.aal = 'aal2';
do $$ begin
  assert public.lira_account_mfa_allowed();
  assert (select count(*) from public.lira_account_items) = 1;
  assert public.lira_write_account_item(auth.uid(), 'new', null, '{}') is not null;
  assert public.lira_market_claim_expired() = 0;
  assert (select count(*) from public.lira_market_listings) = 1;
end $$;

reset role;
delete from auth.mfa_factors where status = 'verified';
set role authenticated;
set test.aal = 'aal1';
do $$ begin
  assert public.lira_account_mfa_allowed();
  assert (select count(*) from public.lira_account_items) = 2;
end $$;
reset role;
\echo MFA SQL tests passed
