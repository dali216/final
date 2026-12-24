alter table rk_shifts add column coming text check(coming in('yes','no'));
create table rk_news(id bigint generated always as identity primary key, body text not null);
create table rk_counts(id bigint generated always as identity primary key, day date not null, stand_id bigint not null references rk_stands on delete cascade, meals int not null check(meals>=0), unique(day,stand_id));
alter table rk_news enable row level security;
alter table rk_counts enable row level security;
create policy r on rk_news for select using(rk_role() in('member','admin'));
create policy a on rk_news for all using(rk_role()='admin') with check(rk_role()='admin');
create policy r on rk_counts for select using(rk_role() in('member','admin'));
create policy a on rk_counts for all using(rk_role()='admin') with check(rk_role()='admin');
create function rk_rsvp(shift bigint, ans text) returns void language sql security definer set search_path=public as $$
update rk_shifts set coming=ans where id=shift and member_id=auth.uid() and rk_role() in('member','admin') $$;
