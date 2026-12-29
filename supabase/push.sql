-- Run once in the Supabase SQL Editor after replacing PUSH_HOOK_SECRET with
-- the same value configured for the Edge Function.

create table public.push_subscriptions (
  endpoint text primary key,
  p256dh text not null,
  auth text not null,
  user_id uuid references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table public.push_subscriptions enable row level security;

grant select, insert, delete on public.push_subscriptions to authenticated;

create policy "Users can read their own push subscriptions"
  on public.push_subscriptions for select to authenticated
  using (user_id = (select auth.uid()));

create policy "Users can add their own push subscriptions"
  on public.push_subscriptions for insert to authenticated
  with check (user_id = (select auth.uid()));

create policy "Users can remove their own push subscriptions"
  on public.push_subscriptions for delete to authenticated
  using (user_id = (select auth.uid()));

create extension if not exists pg_net with schema extensions;

select vault.create_secret(
  'REPLACE_WITH_PUSH_HOOK_SECRET',
  'push_hook_secret',
  'Shared secret for the KKH Live send-push database trigger'
);

select vault.create_secret(
  'https://bmoqddkizwfokkrcpghi.supabase.co/functions/v1/send-push',
  'send_push_url',
  'KKH Live push delivery Edge Function URL'
);

create or replace function public.notify_push_for_published_segment()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  hook_secret text;
  function_url text;
begin
  select decrypted_secret
    into hook_secret
    from vault.decrypted_secrets
    where name = 'push_hook_secret'
    order by created_at desc
    limit 1;

  select decrypted_secret
    into function_url
    from vault.decrypted_secrets
    where name = 'send_push_url'
    order by created_at desc
    limit 1;

  if hook_secret is null or function_url is null then
    raise exception 'Push notification secrets are not configured in Supabase Vault';
  end if;

  perform net.http_post(
    url := function_url,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-push-hook-secret', hook_secret
    ),
    body := jsonb_build_object(
      'segmentId', new.id,
      'updatedAt', new.updated_at,
      'status', new.status,
      'statusNote', new.status_note
    )
  );

  return new;
end;
$$;

revoke all on function public.notify_push_for_published_segment() from public, anon, authenticated;

create trigger send_push_after_segment_published
  after update on public.segments
  for each row
  when (
    old.status is distinct from new.status
    or old.status_note is distinct from new.status_note
    or old.updated_at is distinct from new.updated_at
  )
  execute function public.notify_push_for_published_segment();
