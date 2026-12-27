create type public.profile_role as enum ('USER', 'WATCHER', 'ADMIN');
create type public.road_status as enum ('OPEN', 'SLOW', 'BLOCKED');
create type public.report_state as enum ('PENDING', 'APPROVED', 'REJECTED');

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text not null default 'Community member',
  role public.profile_role not null default 'USER',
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

alter table public.profiles enable row level security;
alter table public.corridors enable row level security;
alter table public.segments enable row level security;
alter table public.reports enable row level security;

create policy "Profiles are publicly readable"
  on public.profiles for select to anon, authenticated
  using (true);

create policy "Corridors are publicly readable"
  on public.corridors for select to anon, authenticated
  using (true);

create policy "Segments are publicly readable"
  on public.segments for select to anon, authenticated
  using (true);

create policy "Reports are publicly readable"
  on public.reports for select to anon, authenticated
  using (true);

create policy "Signed-in users can submit pending reports"
  on public.reports for insert to authenticated
  with check (reporter_id = (select auth.uid()) and state = 'PENDING');

grant select (id, display_name, approved_reports_count) on public.profiles
  to anon, authenticated;
grant select (role) on public.profiles to authenticated;
grant select on public.corridors, public.segments, public.reports to anon, authenticated;
grant insert (segment_id, observed_status, description) on public.reports to authenticated;

create function public.approve_report(p_report_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  report_row public.reports%rowtype;
  reviewer_name text;
  reviewer_role public.profile_role;
begin
  select role, display_name
    into reviewer_role, reviewer_name
    from public.profiles
    where id = (select auth.uid());

  if reviewer_role is null or reviewer_role not in ('WATCHER', 'ADMIN') then
    raise exception 'Only watchers and admins can approve reports';
  end if;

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
declare
  reviewer_role public.profile_role;
begin
  select role
    into reviewer_role
    from public.profiles
    where id = (select auth.uid());

  if reviewer_role is null or reviewer_role not in ('WATCHER', 'ADMIN') then
    raise exception 'Only watchers and admins can reject reports';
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
revoke all on function public.approve_report(uuid) from public, anon;
revoke all on function public.reject_report(uuid, text) from public, anon;
grant execute on function public.approve_report(uuid), public.reject_report(uuid, text)
  to authenticated;
