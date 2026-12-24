-- ============================================================================
-- IFTAR SAEM 15 — complete database schema (fresh install)
-- Run this whole file once in Supabase → SQL Editor on a NEW project.
-- Existing databases: run only offline-checkpoints.sql, donations.sql and
-- staff-signup.sql (each is safe to run more than once).
-- Contents:
--   1. Base tables, RLS policies and functions (iftar/schema.sql)
--   2. 12-hour delivery guard trigger (iftar/12-hour-delivery-log.sql)
--   3. Offline sync + GPS handover checkpoints (offline-checkpoints.sql)
--   4. Donation receipts + offline sync (donations.sql)
--   5. Volunteer sign-up + team management (staff-signup.sql)
-- ============================================================================


-- ############################################################################
-- 1) BASE SCHEMA (iftar/schema.sql)
-- ############################################################################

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


-- ############################################################################
-- 2) 12-HOUR DELIVERY GUARD (iftar/12-hour-delivery-log.sql)
-- ############################################################################

-- Server-side protection: a second handover cannot be saved within 12 hours.
create or replace function public.iftar_enforce_12h_delivery()
returns trigger language plpgsql security definer set search_path=public as $$
begin
 if new.last_delivery_at is distinct from old.last_delivery_at
    and old.last_delivery_at is not null
    and old.last_delivery_at > now() - interval '12 hours' then
   raise exception 'هذا المنتفع تسلّم خلال آخر 12 ساعة. لا يمكن تسجيل تسليم جديد الآن.';
 end if;
 return new;
end;
$$;
drop trigger if exists iftar_delivery_12h_guard on public.iftar_people;
create trigger iftar_delivery_12h_guard
before update of last_delivery_at on public.iftar_people
for each row execute function public.iftar_enforce_12h_delivery();


-- ############################################################################
-- 3) OFFLINE SYNC + GPS CHECKPOINTS (offline-checkpoints.sql)
-- ############################################################################

-- ============================================================================
-- IFTAR SAEM 15 — offline sync + GPS handover checkpoints
-- Run this once in Supabase → SQL Editor on an existing database that already
-- has the tables/functions from iftar/schema.sql (iftar_staff, iftar_people,
-- iftar_qr_pool, iftar_delivery_log, register_iftar_person, record_iftar_delivery).
-- It is safe to run more than once.
-- ============================================================================

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- 1) Delivery log: store the device operation id and the captured checkpoint
-- ---------------------------------------------------------------------------
alter table public.iftar_delivery_log add column if not exists client_id uuid;
alter table public.iftar_delivery_log add column if not exists lat double precision;
alter table public.iftar_delivery_log add column if not exists lng double precision;
alter table public.iftar_delivery_log add column if not exists accuracy double precision;
alter table public.iftar_delivery_log add column if not exists checkpoint_label text;
alter table public.iftar_delivery_log add column if not exists source text;

create unique index if not exists iftar_delivery_log_client_id_uidx
  on public.iftar_delivery_log(client_id) where client_id is not null;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'iftar_delivery_log_lat_check') then
    alter table public.iftar_delivery_log add constraint iftar_delivery_log_lat_check
      check (lat is null or lat between -90 and 90);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'iftar_delivery_log_lng_check') then
    alter table public.iftar_delivery_log add constraint iftar_delivery_log_lng_check
      check (lng is null or lng between -180 and 180);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'iftar_delivery_log_accuracy_check') then
    alter table public.iftar_delivery_log add constraint iftar_delivery_log_accuracy_check
      check (accuracy is null or accuracy >= 0);
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 2) Checkpoints: one row for every meal handover location
-- ---------------------------------------------------------------------------
create table if not exists public.iftar_checkpoints (
  id uuid primary key,
  person_id uuid not null references public.iftar_people(id) on delete cascade,
  person_name text not null,
  quantity integer not null check (quantity > 0),
  lat double precision,
  lng double precision,
  accuracy double precision,
  recorded_at timestamptz not null default now(),
  label text,
  kind text not null default 'meal_handover' check (kind in ('meal_handover', 'delivery', 'pickup', 'checkpoint')),
  source text,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  constraint iftar_checkpoints_lat_check check (lat is null or lat between -90 and 90),
  constraint iftar_checkpoints_lng_check check (lng is null or lng between -180 and 180),
  constraint iftar_checkpoints_pair_check check ((lat is null) = (lng is null)),
  constraint iftar_checkpoints_accuracy_check check (accuracy is null or accuracy >= 0)
);

create index if not exists iftar_checkpoints_recorded_at_idx on public.iftar_checkpoints(recorded_at desc);
create index if not exists iftar_checkpoints_person_idx on public.iftar_checkpoints(person_id, recorded_at desc);

alter table public.iftar_checkpoints enable row level security;

drop policy if exists iftar_checkpoints_staff_select on public.iftar_checkpoints;
create policy iftar_checkpoints_staff_select on public.iftar_checkpoints
for select to authenticated using (
  exists (select 1 from public.iftar_staff s where s.user_id = auth.uid() and s.active = true)
);

drop policy if exists iftar_checkpoints_staff_insert on public.iftar_checkpoints;
create policy iftar_checkpoints_staff_insert on public.iftar_checkpoints
for insert to authenticated with check (
  created_by = auth.uid()
  and exists (select 1 from public.iftar_staff s where s.user_id = auth.uid() and s.active = true)
);

grant select, insert on public.iftar_checkpoints to authenticated;

-- ---------------------------------------------------------------------------
-- 3) Idempotent registration for the offline app
--    - p_id is generated on the device, so a retry never creates a duplicate.
--    - p_qr_payload is a locally generated QR (used while offline). When it is
--      null/empty the server assigns the next unused preprinted QR card.
--    - p_created_at keeps the real registration time from the device.
-- ---------------------------------------------------------------------------
create or replace function public.register_iftar_person_offline(
  p_id uuid,
  p_qr_payload text,
  p_full_name text,
  p_phone text,
  p_meals_allocated integer,
  p_zone text,
  p_created_at timestamptz default now()
)
returns public.iftar_people
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_staff boolean;
  v_code text;
  v_requested text := nullif(trim(coalesce(p_qr_payload, '')), '');
  v_person public.iftar_people;
begin
  if p_id is null then
    raise exception 'معرّف المستفيد غير صالح';
  end if;

  select exists (
    select 1 from public.iftar_staff where user_id = auth.uid() and active = true
  ) into v_staff;
  if not v_staff then
    raise exception 'حسابك غير مفعّل للتسجيل';
  end if;

  -- Idempotency: the same device retry returns the already-created person.
  select * into v_person from public.iftar_people where id = p_id;
  if found then
    if v_person.created_by is distinct from auth.uid() then
      raise exception 'معرّف المستفيد مستخدم مسبقًا';
    end if;
    return v_person;
  end if;

  if nullif(trim(coalesce(p_full_name, '')), '') is null then
    raise exception 'اسم المستفيد إجباري';
  end if;
  if p_meals_allocated is null or p_meals_allocated < 1 or p_meals_allocated > 5000 then
    raise exception 'عدد الوجبات غير صالح';
  end if;

  if v_requested is not null then
    if exists (select 1 from public.iftar_people where qr_payload = v_requested) then
      raise exception 'رمز QR مستخدم مسبقًا. أعد حفظ المستفيد ليُولَّد رمز جديد.';
    end if;
    v_code := v_requested;
  else
    select qr_payload into v_code
      from public.iftar_qr_pool
     where person_id is null
     order by sort_order
     for update skip locked
     limit 1;
    if v_code is null then
      raise exception 'انتهت رموز QR الجاهزة. أضف دفعة جديدة من الرموز.';
    end if;
  end if;

  insert into public.iftar_people
    (id, qr_payload, full_name, phone, meals_allocated, meals_delivered, zone, created_by, created_at)
  values
    (p_id, v_code, trim(p_full_name), nullif(trim(coalesce(p_phone, '')), ''), p_meals_allocated, 0,
     nullif(trim(coalesce(p_zone, '')), ''), auth.uid(), least(coalesce(p_created_at, now()), now()))
  returning * into v_person;

  -- If the supplied QR came from the printed card pool, reserve it too.
  update public.iftar_qr_pool
     set person_id = v_person.id, assigned_at = now()
   where qr_payload = v_code and person_id is null;

  return v_person;
end;
$func$;

revoke all on function public.register_iftar_person_offline(uuid, text, text, text, integer, text, timestamptz) from public;
grant execute on function public.register_iftar_person_offline(uuid, text, text, text, integer, text, timestamptz) to authenticated;

-- ---------------------------------------------------------------------------
-- 4) Idempotent delivery + location checkpoint
--    - p_client_id is the device-generated delivery id.
--    - A retry after a lost response returns the current person, never a
--      second delivery.
--    - The 12-hour rule is evaluated against the real handover time
--      (p_delivered_at), while the server date can never be exceeded.
--    - Coordinates are optional (GPS unavailable) but always recorded when
--      supplied. Both coordinates must be present together.
-- ---------------------------------------------------------------------------
create or replace function public.record_iftar_delivery_offline(
  p_client_id uuid,
  p_person_id uuid,
  p_quantity integer,
  p_delivered_at timestamptz default now(),
  p_lat double precision default null,
  p_lng double precision default null,
  p_accuracy double precision default null,
  p_label text default null
)
returns public.iftar_people
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_person public.iftar_people;
  v_staff boolean;
  v_now timestamptz := now();
  v_time timestamptz;
  v_existing public.iftar_delivery_log;
  v_label text;
begin
  if p_client_id is null then
    raise exception 'معرّف عملية التسليم غير صالح';
  end if;

  select exists (
    select 1 from public.iftar_staff where user_id = auth.uid() and active = true
  ) into v_staff;
  if not v_staff then
    raise exception 'حسابك غير مفعّل للتوزيع';
  end if;

  -- Idempotency: this device operation was already saved.
  select * into v_existing from public.iftar_delivery_log where client_id = p_client_id;
  if found then
    select * into v_person from public.iftar_people where id = v_existing.person_id;
    return v_person;
  end if;

  if p_person_id is null then
    raise exception 'المستفيد غير موجود';
  end if;
  if p_quantity is null or p_quantity < 1 then
    raise exception 'الكمية غير صالحة';
  end if;
  if (p_lat is null) <> (p_lng is null) then
    raise exception 'إحداثيات الموقع غير مكتملة';
  end if;
  if p_lat is not null and (p_lat < -90 or p_lat > 90) then
    raise exception 'خط عرض الموقع غير صالح';
  end if;
  if p_lng is not null and (p_lng < -180 or p_lng > 180) then
    raise exception 'خط طول الموقع غير صالح';
  end if;
  if p_accuracy is not null and p_accuracy < 0 then
    raise exception 'دقة الموقع غير صالحة';
  end if;

  v_time := least(coalesce(p_delivered_at, v_now), v_now);

  select * into v_person from public.iftar_people where id = p_person_id for update;
  if not found then
    raise exception 'المستفيد غير موجود';
  end if;

  if v_person.last_delivery_at is not null
     and v_person.last_delivery_at > v_time - interval '12 hours' then
    raise exception 'تم تسجيل تسليم خلال آخر 12 ساعة';
  end if;
  if v_person.last_delivery_at is not null and v_time < v_person.last_delivery_at then
    raise exception 'يوجد تسليم أحدث مسجّل لهذا المستفيد. حدّث البيانات قبل إعادة المحاولة.';
  end if;
  if v_person.meals_delivered + p_quantity > v_person.meals_allocated then
    raise exception 'الكمية تتجاوز الرصيد المتبقي';
  end if;

  update public.iftar_people
     set meals_delivered = meals_delivered + p_quantity,
         last_delivery_at = v_time
   where id = p_person_id
  returning * into v_person;

  v_label := coalesce(nullif(trim(coalesce(p_label, '')), ''), nullif(trim(coalesce(v_person.zone, '')), ''), 'نقطة استلام الوجبة');

  insert into public.iftar_delivery_log
    (client_id, person_id, quantity, delivered_at, delivered_by, lat, lng, accuracy, checkpoint_label, source)
  values
    (p_client_id, p_person_id, p_quantity, v_time, auth.uid(), p_lat, p_lng, p_accuracy, v_label, 'offline-sync');

  insert into public.iftar_checkpoints
    (id, person_id, person_name, quantity, lat, lng, accuracy, recorded_at, label, kind, source, created_by)
  values
    (p_client_id, p_person_id, v_person.full_name, p_quantity, p_lat, p_lng, p_accuracy, v_time, v_label, 'meal_handover', 'offline-sync', auth.uid())
  on conflict (id) do nothing;

  return v_person;
end;
$func$;

revoke all on function public.record_iftar_delivery_offline(uuid, uuid, integer, timestamptz, double precision, double precision, double precision, text) from public;
grant execute on function public.record_iftar_delivery_offline(uuid, uuid, integer, timestamptz, double precision, double precision, double precision, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 5) Keep the original 12-hour trigger in place if it was already installed.
--    (The SQL above also enforces the rule when the trigger is absent.)
-- ---------------------------------------------------------------------------
-- After running this file:
--   * Reload the web app.
--   * Existing pending offline operations will sync automatically.
--   * New checkpoints appear in Table Editor → iftar_checkpoints.
-- ============================================================================


-- ############################################################################
-- 4) DONATION RECEIPTS (donations.sql)
-- ############################################################################

-- ============================================================================
-- IFTAR SAEM 15 — donation receipts + offline sync
-- Run this once in Supabase → SQL Editor on an existing database that already
-- has the tables/functions from iftar/schema.sql (iftar_staff, …).
-- It is safe to run more than once. No existing table is modified.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1) Donations received from donors (one row = one printed receipt)
--    - id is generated on the device, so a retry never creates a duplicate.
--    - photo_data is a small JPEG (data URL, ~100–250 KB) captured on the phone.
--      It is optional; receipts without a photo work the same way.
-- ---------------------------------------------------------------------------
create table if not exists public.iftar_donations (
  id uuid primary key,
  receipt_no text not null,
  donor_name text not null,
  donor_phone text,
  donation_type text not null default 'cash'
    check (donation_type in ('cash', 'food', 'clothes', 'supplies', 'other')),
  amount numeric(12, 3),
  description text,
  photo_data text,
  donated_at timestamptz not null default now(),
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  constraint iftar_donations_receipt_no_uidx unique (receipt_no),
  constraint iftar_donations_donor_name_check check (length(trim(donor_name)) > 0),
  constraint iftar_donations_amount_check check (amount is null or amount >= 0),
  constraint iftar_donations_cash_amount_check check (donation_type <> 'cash' or amount > 0),
  constraint iftar_donations_inkind_desc_check check (donation_type = 'cash' or length(trim(coalesce(description, ''))) > 0),
  constraint iftar_donations_photo_size_check check (photo_data is null or length(photo_data) <= 650000)
);

create index if not exists iftar_donations_donated_at_idx on public.iftar_donations(donated_at desc);
create index if not exists iftar_donations_type_idx on public.iftar_donations(donation_type);

alter table public.iftar_donations enable row level security;

drop policy if exists iftar_donations_staff_select on public.iftar_donations;
create policy iftar_donations_staff_select on public.iftar_donations
for select to authenticated using (
  exists (select 1 from public.iftar_staff s where s.user_id = auth.uid() and s.active = true)
);

drop policy if exists iftar_donations_staff_insert on public.iftar_donations;
create policy iftar_donations_staff_insert on public.iftar_donations
for insert to authenticated with check (
  created_by = auth.uid()
  and exists (select 1 from public.iftar_staff s where s.user_id = auth.uid() and s.active = true)
);

grant select, insert on public.iftar_donations to authenticated;

-- ---------------------------------------------------------------------------
-- 2) Idempotent donation + receipt save used by the offline app
--    - Retrying the same p_id returns the stored row instead of a copy.
--    - p_created_at keeps the real moment the receipt was issued on the device.
--    - Validation mirrors the app: cash needs an amount, in-kind needs a
--      description, photos are capped at 650,000 characters (data URL).
-- ---------------------------------------------------------------------------
create or replace function public.record_iftar_donation_offline(
  p_id uuid,
  p_receipt_no text,
  p_donor_name text,
  p_donor_phone text,
  p_donation_type text,
  p_amount numeric default null,
  p_description text default null,
  p_photo text default null,
  p_created_at timestamptz default now()
)
returns public.iftar_donations
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_staff boolean;
  v_existing public.iftar_donations;
  v_type text := coalesce(nullif(trim(coalesce(p_donation_type, '')), ''), 'cash');
  v_receipt text := nullif(trim(coalesce(p_receipt_no, '')), '');
  v_row public.iftar_donations;
begin
  if p_id is null then
    raise exception 'معرّف التبرع غير صالح';
  end if;

  select exists (
    select 1 from public.iftar_staff where user_id = auth.uid() and active = true
  ) into v_staff;
  if not v_staff then
    raise exception 'حسابك غير مفعّل لتسجيل التبرعات';
  end if;

  -- Idempotency: the same device retry returns the already-saved receipt.
  select * into v_existing from public.iftar_donations where id = p_id;
  if found then
    if v_existing.created_by is distinct from auth.uid() then
      raise exception 'معرّف التبرع مستخدم مسبقًا';
    end if;
    return v_existing;
  end if;

  if nullif(trim(coalesce(p_donor_name, '')), '') is null then
    raise exception 'اسم المتبرع إجباري';
  end if;
  if length(trim(p_donor_name)) > 120 then
    raise exception 'اسم المتبرع طويل جدًا';
  end if;
  if v_type not in ('cash', 'food', 'clothes', 'supplies', 'other') then
    raise exception 'نوع التبرع غير معروف';
  end if;
  if p_amount is not null and (p_amount < 0 or p_amount >= 1000000000) then
    raise exception 'المبلغ غير صالح';
  end if;
  if v_type = 'cash' and (p_amount is null or p_amount <= 0) then
    raise exception 'المبلغ المستلم إجباري في التبرع النقدي';
  end if;
  if v_type <> 'cash' and nullif(trim(coalesce(p_description, '')), '') is null then
    raise exception 'وصف التبرع إجباري للتبرعات العينية';
  end if;
  if p_photo is not null and length(p_photo) > 650000 then
    raise exception 'الصورة كبيرة جدًا';
  end if;
  if p_photo is not null and p_photo not like 'data:image/%' then
    raise exception 'صيغة الصورة غير صالحة';
  end if;

  if v_receipt is null then
    v_receipt := 'REC-' || to_char(least(coalesce(p_created_at, now()), now()), 'YYMMDD') || '-' || upper(substr(replace(p_id::text, '-', ''), 1, 6));
  end if;
  if exists (select 1 from public.iftar_donations where receipt_no = v_receipt) then
    raise exception 'رقم الوصل مستخدم مسبقًا. أعد حفظ التبرع ليُولَّد رقم جديد.';
  end if;

  insert into public.iftar_donations
    (id, receipt_no, donor_name, donor_phone, donation_type, amount, description, photo_data, donated_at, created_by)
  values
    (p_id, v_receipt, trim(p_donor_name), nullif(trim(coalesce(p_donor_phone, '')), ''), v_type,
     round(p_amount, 3), nullif(trim(coalesce(p_description, '')), ''), p_photo,
     least(coalesce(p_created_at, now()), now()), auth.uid())
  returning * into v_row;

  return v_row;
end;
$func$;

revoke all on function public.record_iftar_donation_offline(uuid, text, text, text, text, numeric, text, text, timestamptz) from public;
grant execute on function public.record_iftar_donation_offline(uuid, text, text, text, text, numeric, text, text, timestamptz) to authenticated;

-- ---------------------------------------------------------------------------
-- After running this file:
--   * Reload the web app and open «التبرعات» → «تسجيل تبرع وإصدار وصل».
--   * Set the association's real details from «معلومات الجمعية» so they print
--     on every receipt (name, address, phone, e-mail, registration number).
--   * Donations appear in Table Editor → iftar_donations, with their receipt
--     number, amount, description and photo.
-- ============================================================================


-- ############################################################################
-- 5) VOLUNTEER SIGN-UP + TEAM MANAGEMENT (staff-signup.sql)
-- ############################################################################

-- ============================================================================
-- IFTAR SAEM 15 — volunteer sign-up + team management (admin panel)
-- Run this once in Supabase → SQL Editor AFTER schema.sql / offline-checkpoints.sql.
-- It is safe to run more than once and does not change any existing table.
--
-- How it works:
--   * Anyone can create an Auth account from the app («إنشاء حساب متطوّع»).
--   * The first time that account signs in, the app calls
--     request_iftar_staff_access(...) which creates a PENDING row in
--     iftar_staff (active = false, role = 'volunteer'). Pending accounts can
--     not read or write any association data (all RLS policies check
--     active = true).
--   * An active admin opens «الفريق» in the app and activates / deactivates
--     members and changes their role (admin <-> volunteer).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1) Join request: creates a pending staff row for the signed-in user.
--    If the row already exists it just returns its current state.
--    Returns: {"status":"pending"|"active","role":"...","full_name":"..."}
-- ---------------------------------------------------------------------------
create or replace function public.request_iftar_staff_access(p_full_name text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_uid uuid := auth.uid();
  v_row public.iftar_staff;
  v_name text;
begin
  if v_uid is null then
    raise exception 'يلزم تسجيل الدخول أولًا';
  end if;

  select * into v_row from public.iftar_staff where user_id = v_uid;
  if found then
    return jsonb_build_object(
      'status', case when v_row.active then 'active' else 'pending' end,
      'role', v_row.role,
      'full_name', v_row.full_name
    );
  end if;

  v_name := nullif(trim(coalesce(p_full_name, '')), '');
  if v_name is null then
    select nullif(trim(coalesce(raw_user_metadata->>'full_name', '')), '') into v_name
    from auth.users where id = v_uid;
  end if;
  if v_name is null then
    select nullif(split_part(coalesce(email, ''), '@', 1), '') into v_name
    from auth.users where id = v_uid;
  end if;
  v_name := left(coalesce(v_name, 'متطوع'), 120);

  insert into public.iftar_staff (user_id, full_name, role, active)
  values (v_uid, v_name, 'volunteer', false)
  on conflict (user_id) do nothing;

  return jsonb_build_object('status', 'pending', 'role', 'volunteer', 'full_name', v_name);
end;
$func$;

-- ---------------------------------------------------------------------------
-- 2) Team list for admins (active members only can call it).
--    Returns a JSON array: [{user_id,email,full_name,role,active,created_at}]
-- ---------------------------------------------------------------------------
create or replace function public.list_iftar_staff()
returns jsonb
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_list jsonb;
begin
  if not exists (
    select 1 from public.iftar_staff s
    where s.user_id = auth.uid() and s.active = true and s.role = 'admin'
  ) then
    raise exception 'هذه القائمة متاحة للمسؤولين فقط';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
      'user_id', t.user_id, 'email', t.email, 'full_name', t.full_name,
      'role', t.role, 'active', t.active, 'created_at', t.created_at
    ) order by t.active asc, t.created_at desc), '[]'::jsonb)
  into v_list
  from (
    select s.user_id, s.full_name, s.role, s.active, s.created_at, u.email::text as email
    from public.iftar_staff s
    left join auth.users u on u.id = s.user_id
  ) t;

  return v_list;
end;
$func$;

-- ---------------------------------------------------------------------------
-- 3) Activate / deactivate a team member (admins only, not yourself).
-- ---------------------------------------------------------------------------
create or replace function public.set_iftar_staff_active(p_user_id uuid, p_active boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_row public.iftar_staff;
begin
  if not exists (
    select 1 from public.iftar_staff s
    where s.user_id = auth.uid() and s.active = true and s.role = 'admin'
  ) then
    raise exception 'هذه العملية متاحة للمسؤولين فقط';
  end if;
  if p_user_id is null then
    raise exception 'العضو غير محدّد';
  end if;
  if p_user_id = auth.uid() then
    raise exception 'ما تنجّمش توقّف حسابك بنفسك';
  end if;

  update public.iftar_staff
  set active = coalesce(p_active, false)
  where user_id = p_user_id
  returning * into v_row;
  if not found then
    raise exception 'العضو غير موجود';
  end if;

  return jsonb_build_object('user_id', v_row.user_id, 'active', v_row.active, 'role', v_row.role);
end;
$func$;

-- ---------------------------------------------------------------------------
-- 4) Change a team member's role: 'admin' or 'volunteer' (admins only).
-- ---------------------------------------------------------------------------
create or replace function public.set_iftar_staff_role(p_user_id uuid, p_role text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_row public.iftar_staff;
  v_role text := trim(coalesce(p_role, ''));
begin
  if not exists (
    select 1 from public.iftar_staff s
    where s.user_id = auth.uid() and s.active = true and s.role = 'admin'
  ) then
    raise exception 'هذه العملية متاحة للمسؤولين فقط';
  end if;
  if v_role not in ('admin', 'volunteer') then
    raise exception 'الصلاحية غير معروفة';
  end if;
  if p_user_id = auth.uid() then
    raise exception 'ما تنجّمش تبدّل صلاحيتك بنفسك';
  end if;

  update public.iftar_staff
  set role = v_role
  where user_id = p_user_id
  returning * into v_row;
  if not found then
    raise exception 'العضو غير موجود';
  end if;

  return jsonb_build_object('user_id', v_row.user_id, 'active', v_row.active, 'role', v_row.role);
end;
$func$;

-- ---------------------------------------------------------------------------
-- 5) Permissions: only signed-in accounts can call these functions, and every
--    admin-only check is repeated inside the function body.
-- ---------------------------------------------------------------------------
revoke all on function public.request_iftar_staff_access(text) from public;
revoke all on function public.list_iftar_staff() from public;
revoke all on function public.set_iftar_staff_active(uuid, boolean) from public;
revoke all on function public.set_iftar_staff_role(uuid, text) from public;

grant execute on function public.request_iftar_staff_access(text) to authenticated;
grant execute on function public.list_iftar_staff() to authenticated;
grant execute on function public.set_iftar_staff_active(uuid, boolean) to authenticated;
grant execute on function public.set_iftar_staff_role(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- After running this file:
--   * Make sure you (the owner) already have an active admin row in iftar_staff
--     (see README: «إضافة حساب الدخول إلى فريق التوزيع»).
--   * A volunteer creates an account from the login screen
--     («إنشاء حساب متطوّع»), confirms the e-mail if Supabase asks for it,
--     then signs in once → their request appears in «الفريق» on your account.
--   * Activate them from «الفريق» → «تفعيل». They can now sign in and work.
-- ============================================================================
