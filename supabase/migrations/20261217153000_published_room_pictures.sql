-- Persist the public room photo independently of its compressed map.
-- NULL is an older room whose photo has never been set; '' is an explicit removal.
alter table public.lira_published_rooms
  add column if not exists picture text
  check (picture is null or picture = '' or (length(picture) <= 65536
    and picture ~ '^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$'));
