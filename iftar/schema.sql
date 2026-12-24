-- IFTAR SAEM 15 — dedicated schema for QR beneficiaries and distribution staff
create extension if not exists pgcrypto;

create table if not exists public.iftar_staff (
  user_id uuid primary key references auth.users(id) on delete cascade,
  full_name text,
  role text not null default 'volunteer' check (role in ('admin','volunteer')),
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.iftar_people (
  id uuid primary key default gen_random_uuid(),
  qr_payload text not null unique,
  full_name text not null,
  phone text,
  zone text,
  meals_allocated integer not null check (meals_allocated > 0),
  meals_delivered integer not null default 0 check (meals_delivered >= 0),
  last_delivery_at timestamptz,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  constraint iftar_delivery_limit check (meals_delivered <= meals_allocated)
);

-- Preprinted QR card inventory. Each code can be assigned once only.
create table if not exists public.iftar_qr_pool (
  card_number text not null unique,
  qr_payload text primary key,
  sort_order integer not null unique,
  person_id uuid unique references public.iftar_people(id) on delete set null,
  assigned_at timestamptz
);

create table if not exists public.iftar_delivery_log (
  id uuid primary key default gen_random_uuid(),
  person_id uuid not null references public.iftar_people(id) on delete cascade,
  quantity integer not null check (quantity > 0),
  delivered_at timestamptz not null default now(),
  delivered_by uuid references auth.users(id)
);

alter table public.iftar_staff enable row level security;
alter table public.iftar_people enable row level security;
alter table public.iftar_delivery_log enable row level security;
alter table public.iftar_qr_pool enable row level security;

drop policy if exists iftar_staff_read_self on public.iftar_staff;
create policy iftar_staff_read_self on public.iftar_staff
for select to authenticated using (user_id = auth.uid());

drop policy if exists iftar_people_staff_select on public.iftar_people;
create policy iftar_people_staff_select on public.iftar_people
for select to authenticated using (exists (
  select 1 from public.iftar_staff s where s.user_id = auth.uid() and s.active = true
));
drop policy if exists iftar_people_staff_insert on public.iftar_people;
create policy iftar_people_staff_insert on public.iftar_people
for insert to authenticated with check (
  created_by = auth.uid() and exists (
    select 1 from public.iftar_staff s where s.user_id = auth.uid() and s.active = true
  )
);
drop policy if exists iftar_people_staff_update on public.iftar_people;
create policy iftar_people_staff_update on public.iftar_people
for update to authenticated using (exists (
  select 1 from public.iftar_staff s where s.user_id = auth.uid() and s.active = true
)) with check (exists (
  select 1 from public.iftar_staff s where s.user_id = auth.uid() and s.active = true
));

drop policy if exists iftar_log_staff_select on public.iftar_delivery_log;
create policy iftar_log_staff_select on public.iftar_delivery_log
for select to authenticated using (exists (
  select 1 from public.iftar_staff s where s.user_id = auth.uid() and s.active = true
));
drop policy if exists iftar_log_staff_insert on public.iftar_delivery_log;
create policy iftar_log_staff_insert on public.iftar_delivery_log
for insert to authenticated with check (delivered_by = auth.uid() and exists (
  select 1 from public.iftar_staff s where s.user_id = auth.uid() and s.active = true
));

-- Register a beneficiary and atomically reserve the next unused preprinted QR code.
create or replace function public.register_iftar_person(
  p_full_name text, p_phone text, p_meals_allocated integer, p_zone text
)
returns public.iftar_people
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_staff boolean;
  v_code text;
  v_person public.iftar_people;
begin
  select exists (select 1 from public.iftar_staff where user_id = auth.uid() and active = true) into v_staff;
  if not v_staff then raise exception 'حسابك غير مفعّل للتسجيل'; end if;
  if nullif(trim(p_full_name), '') is null then raise exception 'اسم المستفيد إجباري'; end if;
  if p_meals_allocated is null or p_meals_allocated < 1 then raise exception 'عدد الوجبات غير صالح'; end if;
  select qr_payload into v_code from public.iftar_qr_pool
   where person_id is null order by sort_order for update skip locked limit 1;
  if v_code is null then raise exception 'انتهت رموز QR الجاهزة. أضف دفعة جديدة من الرموز.'; end if;
  insert into public.iftar_people(qr_payload, full_name, phone, meals_allocated, meals_delivered, zone, created_by)
  values (v_code, trim(p_full_name), nullif(trim(coalesce(p_phone,'')),''), p_meals_allocated, 0, nullif(trim(coalesce(p_zone,'')),''), auth.uid())
  returning * into v_person;
  update public.iftar_qr_pool set person_id = v_person.id, assigned_at = now() where qr_payload = v_code;
  return v_person;
end;
$func$;

revoke all on function public.register_iftar_person(text,text,integer,text) from public;
grant execute on function public.register_iftar_person(text,text,integer,text) to authenticated;

create or replace function public.record_iftar_delivery(p_person_id uuid, p_quantity integer)
returns public.iftar_people
language plpgsql
security definer
set search_path = public
as $$
declare
  v_person public.iftar_people;
  v_staff boolean;
  v_now timestamptz := now();
begin
  select exists (select 1 from public.iftar_staff
    where user_id = auth.uid() and active = true) into v_staff;
  if not v_staff then raise exception 'حسابك غير مفعّل للتوزيع'; end if;
  if p_quantity is null or p_quantity < 1 then raise exception 'الكمية غير صالحة'; end if;
  select * into v_person from public.iftar_people where id = p_person_id for update;
  if not found then raise exception 'المستفيد غير موجود'; end if;
  if v_person.last_delivery_at is not null
     and v_person.last_delivery_at > v_now - interval '12 hours' then
    raise exception 'تم تسجيل تسليم خلال آخر 12 ساعة';
  end if;
  if v_person.meals_delivered + p_quantity > v_person.meals_allocated then
    raise exception 'الكمية تتجاوز الرصيد المتبقي';
  end if;
  update public.iftar_people
  set meals_delivered = meals_delivered + p_quantity, last_delivery_at = v_now
  where id = p_person_id returning * into v_person;
  insert into public.iftar_delivery_log(person_id, quantity, delivered_at, delivered_by)
  values (p_person_id, p_quantity, v_now, auth.uid());
  return v_person;
end;
$$;

revoke all on function public.record_iftar_delivery(uuid, integer) from public;
grant execute on function public.record_iftar_delivery(uuid, integer) to authenticated;

create index if not exists iftar_people_created_at_idx on public.iftar_people(created_at desc);
create index if not exists iftar_people_zone_idx on public.iftar_people(zone);
create index if not exists iftar_delivery_log_person_time_idx on public.iftar_delivery_log(person_id, delivered_at desc);

-- Create an auth user first, then register that account as staff:
-- insert into public.iftar_staff(user_id, full_name, role)
-- select id, 'Admin', 'admin' from auth.users where email = 'YOUR_LOGIN_EMAIL'
-- on conflict (user_id) do update set role = 'admin', active = true;
