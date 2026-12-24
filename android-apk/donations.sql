-- Donation receipts for Iftar Saem 15
create sequence if not exists public.iftar_donation_receipt_seq;

create table if not exists public.iftar_donations (
  id uuid primary key default gen_random_uuid(),
  receipt_no text not null unique default (
    'RAK-' || to_char(current_date, 'YYYY') || '-' ||
    lpad(nextval('public.iftar_donation_receipt_seq')::text, 5, '0')
  ),
  donor_name text not null default 'فاعل خير',
  donation_type text not null check (donation_type in ('مالي','عيني')),
  amount_tnd numeric(12,3),
  goods_description text,
  quantity integer,
  received_by uuid not null references auth.users(id),
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  constraint iftar_donation_fields_check check (
    (donation_type = 'مالي' and amount_tnd is not null and amount_tnd > 0
      and goods_description is null and quantity is null)
    or
    (donation_type = 'عيني' and amount_tnd is null
      and nullif(trim(goods_description), '') is not null
      and quantity is not null and quantity > 0)
  )
);

alter table public.iftar_donations enable row level security;

drop policy if exists iftar_donations_insert_staff on public.iftar_donations;
create policy iftar_donations_insert_staff on public.iftar_donations
for insert to authenticated with check (
  created_by = auth.uid()
  and received_by = auth.uid()
  and exists (
    select 1 from public.iftar_staff s
    where s.user_id = auth.uid() and s.active = true
  )
);

drop policy if exists iftar_donations_select_own_or_admin on public.iftar_donations;
create policy iftar_donations_select_own_or_admin on public.iftar_donations
for select to authenticated using (
  created_by = auth.uid()
  or exists (
    select 1 from public.iftar_staff s
    where s.user_id = auth.uid() and s.active = true and s.role = 'admin'
  )
);

grant select, insert on public.iftar_donations to authenticated;
grant usage, select on sequence public.iftar_donation_receipt_seq to authenticated;

create index if not exists iftar_donations_created_at_idx
  on public.iftar_donations(created_at desc);
create index if not exists iftar_donations_created_by_idx
  on public.iftar_donations(created_by);
