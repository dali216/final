create table rk_members(id uuid primary key references auth.users on delete cascade, name text not null, role text not null default 'member' check(role in('pending','member','admin')), goal int not null default 200);
create table rk_stands(id bigint generated always as identity primary key, name text not null, place text);
create table rk_shifts(id bigint generated always as identity primary key, day date not null, member_id uuid not null references rk_members on delete cascade, stand_id bigint not null references rk_stands on delete cascade, status text not null default 'planned' check(status in('planned','present','absent')), unique(day,member_id));
create table rk_tasks(id bigint generated always as identity primary key, day date not null, member_id uuid not null references rk_members on delete cascade, title text not null, points int not null default 5, status text not null default 'todo' check(status in('todo','done','ok')));

create function rk_new_user() returns trigger language plpgsql security definer set search_path=public as $$
begin insert into rk_members(id,name) values(new.id,coalesce(new.raw_user_meta_data->>'name',new.email)); return new; end $$;
create trigger rk_on_signup after insert on auth.users for each row execute function rk_new_user();

create function rk_role() returns text language sql stable security definer set search_path=public as $$ select role from rk_members where id=auth.uid() $$;

alter table rk_members enable row level security;
alter table rk_stands enable row level security;
alter table rk_shifts enable row level security;
alter table rk_tasks enable row level security;
create policy r on rk_members for select using(id=auth.uid() or rk_role() in('member','admin'));
create policy a on rk_members for all using(rk_role()='admin') with check(rk_role()='admin');
create policy r on rk_stands for select using(rk_role() in('member','admin'));
create policy a on rk_stands for all using(rk_role()='admin') with check(rk_role()='admin');
create policy r on rk_shifts for select using(rk_role() in('member','admin'));
create policy a on rk_shifts for all using(rk_role()='admin') with check(rk_role()='admin');
create policy r on rk_tasks for select using(rk_role() in('member','admin'));
create policy a on rk_tasks for all using(rk_role()='admin') with check(rk_role()='admin');

create function rk_finish(task bigint) returns void language sql security definer set search_path=public as $$
update rk_tasks set status='done' where id=task and member_id=auth.uid() and status='todo' and rk_role() in('member','admin') $$;

-- ba3d ma tsajel fl app, baddel email ou khadem hedhi bch twalli admin:
-- update rk_members set role='admin' where id=(select id from auth.users where email='EMAIL@TE3EK');
