alter table rk_members add column phone text;
create table rk_money(id bigint generated always as identity primary key, day date not null, label text not null, amount numeric not null);
create table rk_stock(id bigint generated always as identity primary key, name text not null, qty int not null default 0 check(qty>=0), min int not null default 0);
alter table rk_money enable row level security;
alter table rk_stock enable row level security;
create policy a on rk_money for all using(rk_role()='admin') with check(rk_role()='admin');
create policy r on rk_stock for select using(rk_role() in('member','admin'));
create policy a on rk_stock for all using(rk_role()='admin') with check(rk_role()='admin');
create function rk_phone(p text) returns void language sql security definer set search_path=public as $$
update rk_members set phone=p where id=auth.uid() $$;
