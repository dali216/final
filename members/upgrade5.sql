-- IFTAR SAEM 15: exact map coordinates for distribution points
alter table public.rk_stands
  add column if not exists lat double precision,
  add column if not exists lng double precision;

alter table public.rk_stands
  add constraint rk_stands_lat_check
  check (lat is null or lat between -90 and 90);

alter table public.rk_stands
  add constraint rk_stands_lng_check
  check (lng is null or lng between -180 and 180);
