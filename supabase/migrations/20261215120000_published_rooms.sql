-- Persistent server-published rooms and compressed maps for Lira (/published-rooms).
-- Accessed exclusively by lira-signaling using SUPABASE_SECRET_KEY (service role)
-- after verifying P-256 device signatures. Direct client/anon/authenticated access is denied.

create table if not exists public.lira_published_rooms (
  code text primary key check (code ~ '^[A-Z0-9][A-Z0-9_-]{2,63}$'),
  name text not null check (length(name) between 1 and 160),
  description text not null default '' check (length(description) <= 512),
  color text not null default '#4c6ef5' check (length(color) between 1 and 64),
  max_players integer not null default 25 check (max_players between 1 and 1000),
  zones_count integer not null default 0 check (zones_count >= 0),
  furniture_count integer not null default 0 check (furniture_count >= 0),
  channels jsonb check (channels is null or jsonb_typeof(channels) = 'array'),
  owner_public_key text not null check (length(owner_public_key) between 80 and 100),
  owner_key_fp text not null check (length(owner_key_fp) = 64),
  owner_name text not null default 'Anfitrião' check (length(owner_name) between 1 and 160),
  owner_color text not null default '#4c6ef5' check (length(owner_color) between 1 and 64),
  revision integer not null default 1 check (revision >= 1),
  created_at bigint not null,
  updated_at bigint not null,
  map_updated_at bigint not null,
  map_data_gzip text not null
);

create index if not exists idx_lira_published_rooms_updated_at
  on public.lira_published_rooms (updated_at desc);

alter table public.lira_published_rooms enable row level security;
revoke all on table public.lira_published_rooms from public, anon, authenticated;
