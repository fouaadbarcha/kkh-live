create type public.road_status as enum ('OPEN', 'SLOW', 'BLOCKED');
create type public.report_state as enum ('PENDING', 'APPROVED', 'REJECTED');

create table public.app_roles (
  email text primary key check (email = lower(btrim(email)) and email <> ''),
  role text not null check (role in ('admin', 'reporter')),
  created_at timestamptz not null default now()
);

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text not null default 'Community member',
  avatar_url text,
  address text not null default '',
  profession text not null default '',
  mobile_number text not null default '',
  approved_reports_count integer not null default 0 check (approved_reports_count >= 0),
  created_at timestamptz not null default now()
);

create table public.corridors (
  id text primary key,
  name text not null,
  description text not null default '',
  sort_order smallint not null default 0
);

create table public.segments (
  id text primary key,
  corridor_id text not null references public.corridors (id),
  name text not null,
  description text not null default '',
  status public.road_status not null default 'OPEN',
  status_note text not null default 'Illustrative demo status; verify locally before travel.',
  verified_by text,
  updated_at timestamptz not null default now()
);

create table public.reports (
  id uuid primary key default gen_random_uuid(),
  segment_id text not null references public.segments (id),
  reporter_id uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  observed_status public.road_status not null,
  description text not null check (char_length(description) between 1 and 1000),
  state public.report_state not null default 'PENDING',
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references public.profiles (id),
  rejection_reason text
);

create index reports_pending_created_at_idx
  on public.reports (created_at desc)
  where state = 'PENDING';
create index reports_reporter_id_idx on public.reports (reporter_id);

create function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, display_name)
  values (
    new.id,
    coalesce(
      nullif(new.raw_user_meta_data ->> 'name', ''),
      nullif(new.raw_user_meta_data ->> 'full_name', ''),
      'Community member'
    )
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

create function public.get_my_profile_private()
returns table (address text, profession text, mobile_number text)
language sql
stable
security definer
set search_path = ''
as $$
  select profile_row.address, profile_row.profession, profile_row.mobile_number
    from public.profiles as profile_row
    where profile_row.id = (select auth.uid());
$$;

create function public.is_app_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.app_roles as role_row
      where role_row.email = lower(btrim(coalesce(auth.jwt() ->> 'email', '')))
        and role_row.role = 'admin'
  );
$$;

create function public.can_publish_updates()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.app_roles as role_row
      where role_row.email = lower(btrim(coalesce(auth.jwt() ->> 'email', '')))
        and role_row.role in ('admin', 'reporter')
  );
$$;

alter table public.profiles enable row level security;
alter table public.app_roles enable row level security;
alter table public.corridors enable row level security;
alter table public.segments enable row level security;
alter table public.reports enable row level security;

create policy "Profiles are publicly readable"
  on public.profiles for select to anon, authenticated
  using (true);

create policy "Users can update their own profile"
  on public.profiles for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

create policy "Corridors are publicly readable"
  on public.corridors for select to anon, authenticated
  using (true);

create policy "Segments are publicly readable"
  on public.segments for select to anon, authenticated
  using (true);

create policy "Team can update segments"
  on public.segments for update to authenticated
  using ((select public.can_publish_updates()))
  with check ((select public.can_publish_updates()));

create policy "Users can read their own role and admins can read the team"
  on public.app_roles for select to authenticated
  using (
    email = lower(btrim(coalesce(auth.jwt() ->> 'email', '')))
    or (select public.is_app_admin())
  );

create policy "Admins can add team roles"
  on public.app_roles for insert to authenticated
  with check ((select public.is_app_admin()));

create policy "Admins can update team roles"
  on public.app_roles for update to authenticated
  using ((select public.is_app_admin()))
  with check ((select public.is_app_admin()));

create policy "Admins can remove team roles"
  on public.app_roles for delete to authenticated
  using ((select public.is_app_admin()));

create policy "Reports are publicly readable"
  on public.reports for select to anon, authenticated
  using (true);

create policy "Signed-in users can submit pending reports"
  on public.reports for insert to authenticated
  with check (reporter_id = (select auth.uid()) and state = 'PENDING');

grant select (id, display_name, approved_reports_count) on public.profiles
  to anon, authenticated;
grant select (avatar_url) on public.profiles to anon, authenticated;
grant update (display_name, avatar_url, address, profession, mobile_number) on public.profiles
  to authenticated;
grant select, insert, update, delete on public.app_roles to authenticated;
grant select on public.corridors, public.segments, public.reports to anon, authenticated;
grant insert (segment_id, observed_status, description) on public.reports to authenticated;
grant update (status, status_note, verified_by, updated_at) on public.segments to authenticated;

insert into storage.buckets (id, name, public)
values ('avatars', 'avatars', true)
on conflict (id) do update set public = excluded.public;

create policy "Users can upload their own avatars"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

create policy "Users can update their own avatars"
  on storage.objects for update to authenticated
  using (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  )
  with check (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

create policy "Users can read their own avatar objects"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

create function public.approve_report(p_report_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  report_row public.reports%rowtype;
  reviewer_name text;
begin
  if not public.is_app_admin() then
    raise exception 'Only admins can approve reports';
  end if;

  select display_name
    into reviewer_name
    from public.profiles
    where id = (select auth.uid());

  select *
    into report_row
    from public.reports
    where id = p_report_id
    for update;

  if not found or report_row.state <> 'PENDING' then
    raise exception 'Report does not exist or is not pending';
  end if;

  update public.segments
    set status = report_row.observed_status,
        status_note = report_row.description,
        verified_by = reviewer_name,
        updated_at = now()
    where id = report_row.segment_id;

  update public.reports
    set state = 'APPROVED',
        reviewed_at = now(),
        reviewed_by = (select auth.uid())
    where id = report_row.id;

  update public.profiles
    set approved_reports_count = approved_reports_count + 1
    where id = report_row.reporter_id;
end;
$$;

create function public.reject_report(p_report_id uuid, p_reason text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_app_admin() then
    raise exception 'Only admins can reject reports';
  end if;

  update public.reports
    set state = 'REJECTED',
        reviewed_at = now(),
        reviewed_by = (select auth.uid()),
        rejection_reason = nullif(left(p_reason, 1000), '')
    where id = p_report_id and state = 'PENDING';

  if not found then
    raise exception 'Report does not exist or is not pending';
  end if;
end;
$$;

revoke all on function public.handle_new_user() from public, anon, authenticated;
revoke all on function public.get_my_profile_private() from public, anon;
revoke all on function public.is_app_admin() from public, anon, authenticated;
revoke all on function public.can_publish_updates() from public, anon, authenticated;
revoke all on function public.approve_report(uuid) from public, anon;
revoke all on function public.reject_report(uuid, text) from public, anon;
grant execute on function public.get_my_profile_private() to authenticated;
grant execute on function public.is_app_admin(), public.can_publish_updates() to authenticated;
grant execute on function public.approve_report(uuid), public.reject_report(uuid, text)
  to authenticated;
