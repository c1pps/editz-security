-- editz.fun · cloud save: your edits are kept on your account (editz.fun/account) while you work, so turning the
-- computer off loses nothing. Saved: the edit itself (timeline, texts, styles), the part of the recording it uses,
-- your music / trade sounds / PnL card, a thumbnail and every clip you export. Only when signed in with
-- "Save my edits, clips and trades" on in the extension.
-- Private bucket, one folder per account; a file can only be uploaded into a slot reserved by file_slot() (quota check).
-- Run once in Supabase → SQL Editor (after 003_trades.sql). Safe to run again.

-- 1) private bucket (200 MB max per file)
-- file size: also capped by the project's global limit (Supabase Free: 50 MB; raise it in Storage settings on Pro)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('media', 'media', false, 209715200,
        array['video/webm', 'video/mp4', 'image/jpeg', 'image/png', 'image/webp',
              'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/ogg', 'audio/webm', 'audio/flac'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

-- 2) one row per edit
create table if not exists public.projects (
  id uuid primary key,                      -- made by the extension when the recording starts
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title text check (title is null or length(title) <= 160),
  coin text check (coin is null or length(coin) <= 40),
  state jsonb,                              -- the whole edit (timeline, texts, styles, trades, layouts)
  size bigint not null default 0,           -- bytes of its files on the account
  status text not null default 'editing' check (status in ('editing', 'exported')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists projects_user_t on public.projects (user_id, updated_at desc);

-- 3) its files: recording segments, music, sounds, card, thumbnail, exported clips
create table if not exists public.files (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  project_id uuid not null references public.projects(id) on delete cascade,
  kind text not null check (kind in ('seg', 'clip', 'thumb', 'card', 'music', 'sfx')),
  name text not null check (name ~ '^[A-Za-z0-9._-]{1,80}$'),
  path text not null unique,                -- '<user id>/<project id>/<name>' in the media bucket
  size bigint not null check (size > 0 and size <= 209715200),
  status text not null default 'pending' check (status in ('pending', 'ready')),
  meta jsonb,
  created_at timestamptz not null default now()
);
create index if not exists files_project on public.files (project_id);

alter table public.projects enable row level security;
alter table public.files enable row level security;
drop policy if exists "own projects" on public.projects;
create policy "own projects" on public.projects for select using (auth.uid() = user_id);
drop policy if exists "delete own projects" on public.projects;
create policy "delete own projects" on public.projects for delete using (auth.uid() = user_id);
drop policy if exists "own files" on public.files;
create policy "own files" on public.files for select using (auth.uid() = user_id);
drop policy if exists "delete own files" on public.files;
create policy "delete own files" on public.files for delete using (auth.uid() = user_id);
revoke all on public.projects from anon;
revoke all on public.files from anon;
grant select, delete on public.projects to authenticated;
grant select, delete on public.files to authenticated;

-- 4) storage: read / delete your own folder; write only into a reserved slot
drop policy if exists "media read own" on storage.objects;
create policy "media read own" on storage.objects for select to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "media delete own" on storage.objects;
create policy "media delete own" on storage.objects for delete to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "media upload reserved" on storage.objects;
create policy "media upload reserved" on storage.objects for insert to authenticated
  with check (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text
              and exists (select 1 from public.files f where f.path = objects.name and f.user_id = auth.uid() and f.status = 'pending'));
drop policy if exists "media replace reserved" on storage.objects;
create policy "media replace reserved" on storage.objects for update to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text
         and exists (select 1 from public.files f where f.path = objects.name and f.user_id = auth.uid() and f.status = 'pending'))
  with check (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);

-- 5) save the edit (made on its first save, then updated)
create or replace function public.project_save(p_id uuid, p_title text, p_coin text, p_state jsonb) returns json
language plpgsql security definer set search_path = public as $$
declare owner uuid;
begin
  if auth.uid() is null then return json_build_object('ok', false, 'reason', 'signin'); end if;
  if p_id is null then return json_build_object('ok', false, 'reason', 'id'); end if;
  if p_state is not null and pg_column_size(p_state) > 8388608 then return json_build_object('ok', false, 'reason', 'size'); end if;
  select user_id into owner from public.projects where id = p_id;
  if owner is not null and owner <> auth.uid() then return json_build_object('ok', false, 'reason', 'id'); end if;
  insert into public.projects (id, user_id, title, coin, state) values (p_id, auth.uid(), left(p_title, 160), left(p_coin, 40), p_state)
  on conflict (id) do update set title = excluded.title, coin = excluded.coin, state = coalesce(excluded.state, public.projects.state), updated_at = now();
  return json_build_object('ok', true);
end $$;

-- 6) reserve a file of an edit before uploading it (checks the space left: Free 1 GB, Pro 20 GB).
-- A file already there with the same size is not sent again (recording segments never change).
create or replace function public.file_slot(p_project uuid, p_kind text, p_name text, p_size bigint, p_meta jsonb default null) returns json
language plpgsql security definer set search_path = public as $$
declare info json; quota bigint; used bigint; f public.files; p text;
begin
  if auth.uid() is null then return json_build_object('ok', false, 'reason', 'signin'); end if;
  if not exists (select 1 from public.projects where id = p_project and user_id = auth.uid()) then return json_build_object('ok', false, 'reason', 'project'); end if;
  if p_kind not in ('seg', 'clip', 'thumb', 'card', 'music', 'sfx') or p_name !~ '^[A-Za-z0-9._-]{1,80}$' then return json_build_object('ok', false, 'reason', 'name'); end if;
  if p_size is null or p_size <= 0 or p_size > 209715200 then return json_build_object('ok', false, 'reason', 'size'); end if;
  p := auth.uid()::text || '/' || p_project::text || '/' || p_name;
  select * into f from public.files where path = p;
  if f.id is not null and f.status = 'ready' and f.size = p_size then return json_build_object('ok', true, 'exists', true, 'id', f.id, 'path', p); end if;
  info := public.my_plan();
  quota := case when (info->>'pro')::boolean then 21474836480 else 1073741824 end;
  select coalesce(sum(size), 0) into used from public.files where user_id = auth.uid() and path <> p;
  if used + p_size > quota then return json_build_object('ok', false, 'reason', 'full', 'used', used, 'quota', quota); end if;
  if f.id is null then
    insert into public.files (user_id, project_id, kind, name, path, size, meta) values (auth.uid(), p_project, p_kind, p_name, p, p_size, p_meta) returning * into f;
  else
    update public.files set size = p_size, status = 'pending', meta = coalesce(p_meta, meta) where id = f.id returning * into f;
  end if;
  return json_build_object('ok', true, 'id', f.id, 'path', p, 'used', used + p_size, 'quota', quota);
end $$;

-- 7) after the upload
create or replace function public.file_done(p_id uuid) returns json
language plpgsql security definer set search_path = public, storage as $$
declare f public.files;
begin
  if auth.uid() is null then return json_build_object('ok', false, 'reason', 'signin'); end if;
  select * into f from public.files where id = p_id and user_id = auth.uid();
  if f.id is null then return json_build_object('ok', false, 'reason', 'unknown'); end if;
  if not exists (select 1 from storage.objects o where o.bucket_id = 'media' and o.name = f.path) then return json_build_object('ok', false, 'reason', 'nofile'); end if;
  update public.files set status = 'ready' where id = p_id;
  update public.projects set size = (select coalesce(sum(size), 0) from public.files where project_id = f.project_id and status = 'ready'),
                             status = case when f.kind = 'clip' then 'exported' else status end, updated_at = now()
   where id = f.project_id;
  return json_build_object('ok', true);
end $$;

-- 8) space used, for the account page
create or replace function public.my_storage() returns json
language plpgsql security definer set search_path = public as $$
declare info json;
begin
  if auth.uid() is null then return json_build_object('signed_in', false); end if;
  info := public.my_plan();
  return json_build_object('used', (select coalesce(sum(size), 0) from public.files where user_id = auth.uid() and status = 'ready'),
                           'quota', case when (info->>'pro')::boolean then 21474836480 else 1073741824 end);
end $$;

revoke all on function public.project_save(uuid, text, text, jsonb) from public, anon;
revoke all on function public.file_slot(uuid, text, text, bigint, jsonb) from public, anon;
revoke all on function public.file_done(uuid) from public, anon;
revoke all on function public.my_storage() from public, anon;
grant execute on function public.project_save(uuid, text, text, jsonb) to authenticated;
grant execute on function public.file_slot(uuid, text, text, bigint, jsonb) to authenticated;
grant execute on function public.file_done(uuid) to authenticated;
grant execute on function public.my_storage() to authenticated;
