-- editz.fun · trade log on the account: the extension saves each detected trade (coin, buy/sell, amount, MC, time),
-- and editz.fun/account lists them. Never the videos: they stay on the user's computer.
-- Run once in Supabase → SQL Editor. Safe to run again.

create table if not exists public.trades (
  id bigserial primary key,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  cid text not null,                       -- the trade's id in the extension: a trade sent twice (or corrected) stays one row
  t timestamptz not null,                  -- the click
  side text not null check (side in ('buy', 'sell')),
  sol numeric check (sol is null or (sol >= 0 and sol < 1e9)),
  pct numeric check (pct is null or (pct >= 0 and pct <= 100)),
  token text check (token is null or length(token) <= 40),
  mint text check (mint is null or length(mint) <= 64),
  mc text check (mc is null or length(mc) <= 16),
  site text check (site is null or length(site) <= 16),
  pos jsonb,                               -- the position box right after the trade: [invested, sold, remaining, pnl, pnl %]
  paper boolean not null default false,
  blanks boolean not null default false,
  src text check (src is null or length(src) <= 16),
  created_at timestamptz not null default now(),
  unique (user_id, cid),
  check (length(cid) <= 80)
);
create index if not exists trades_user_t on public.trades (user_id, t desc);

alter table public.trades enable row level security;
-- each account reads and deletes its own trades only; writing goes through save_trades()
drop policy if exists "own trades" on public.trades;
create policy "own trades" on public.trades for select using (auth.uid() = user_id);
drop policy if exists "delete own trades" on public.trades;
create policy "delete own trades" on public.trades for delete using (auth.uid() = user_id);
revoke all on public.trades from anon;
grant select, delete on public.trades to authenticated;

-- the extension sends the trades of the recording (at most 200 per call); a trade already saved is updated
create or replace function public.save_trades(p_trades jsonb) returns json
language plpgsql security definer set search_path = public as $$
declare n int := 0; r jsonb; total int;
begin
  if auth.uid() is null then return json_build_object('ok', false, 'reason', 'signin'); end if;
  if jsonb_typeof(p_trades) <> 'array' or jsonb_array_length(p_trades) > 200 then return json_build_object('ok', false, 'reason', 'size'); end if;
  select count(*) into total from public.trades where user_id = auth.uid();
  if total > 50000 then return json_build_object('ok', false, 'reason', 'full'); end if;
  for r in select * from jsonb_array_elements(p_trades) loop
    if coalesce(r->>'side', '') not in ('buy', 'sell') or coalesce(r->>'cid', '') = '' or (r->>'t') is null then continue; end if;
    insert into public.trades (user_id, cid, t, side, sol, pct, token, mint, mc, site, pos, paper, blanks, src)
    values (auth.uid(), left(r->>'cid', 80), to_timestamp((r->>'t')::numeric / 1000), r->>'side',
            nullif(r->>'sol', '')::numeric, nullif(r->>'pct', '')::numeric,
            left(r->>'token', 40), left(r->>'mint', 64), left(r->>'mc', 16), left(r->>'site', 16),
            case when jsonb_typeof(r->'pos') = 'array' and jsonb_array_length(r->'pos') <= 6 then r->'pos' end,
            coalesce((r->>'paper')::boolean, false), coalesce((r->>'blanks')::boolean, false), left(r->>'src', 16))
    on conflict (user_id, cid) do update set
      t = excluded.t, side = excluded.side, sol = excluded.sol, pct = excluded.pct, token = excluded.token, mint = excluded.mint,
      mc = excluded.mc, site = excluded.site, pos = excluded.pos, paper = excluded.paper, blanks = excluded.blanks, src = excluded.src;
    n := n + 1;
  end loop;
  return json_build_object('ok', true, 'saved', n);
end $$;

revoke all on function public.save_trades(jsonb) from public, anon;
grant execute on function public.save_trades(jsonb) to authenticated;
