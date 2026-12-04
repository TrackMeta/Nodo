-- ═══════════════════════════════════════════════════════════════════
-- Nodo · 0158 — Cuánta plata de IA consumió CADA chat (4-dic-2026, Rodrigo: «¿se podrá ver cuánta plata en IA
-- consume un chat? ponlo también al probar» + «un apartado de matemática del pedido con el costo de IA»).
--
-- ai_usage suma por bot y por día; esto suma por CONTACTO. Lo escribe el motor en cada llamada a la IA hecha para
-- ese chat (ai.ts → registraUso, con el contacto del turno). El panel lo muestra en el contacto y en el pedido.
-- ═══════════════════════════════════════════════════════════════════
create table if not exists public.contact_ia_costo (
  contact_id  uuid primary key references public.contacts(id) on delete cascade,
  channel_id  uuid not null references public.channels(id) on delete cascade,
  costo_usd   numeric not null default 0,
  llamadas    integer not null default 0,
  tokens_in   bigint  not null default 0,
  tokens_out  bigint  not null default 0,
  updated_at  timestamptz not null default now()
);
create index if not exists contact_ia_costo_channel on public.contact_ia_costo (channel_id);
alter table public.contact_ia_costo enable row level security;
drop policy if exists contact_ia_costo_ver on public.contact_ia_costo;
create policy contact_ia_costo_ver on public.contact_ia_costo for select using (public.owns_channel(channel_id));
grant select on public.contact_ia_costo to authenticated;

create or replace function public.ia_costo_contacto_add(
  p_contact_id uuid, p_channel_id uuid, p_costo numeric, p_in bigint, p_out bigint
) returns void
language sql
security definer
set search_path = public
as $fn$
  insert into contact_ia_costo as c (contact_id, channel_id, costo_usd, llamadas, tokens_in, tokens_out, updated_at)
  values (p_contact_id, p_channel_id, greatest(coalesce(p_costo, 0), 0), 1, greatest(coalesce(p_in, 0), 0), greatest(coalesce(p_out, 0), 0), now())
  on conflict (contact_id) do update set
    costo_usd  = c.costo_usd + excluded.costo_usd,
    llamadas   = c.llamadas + 1,
    tokens_in  = c.tokens_in + excluded.tokens_in,
    tokens_out = c.tokens_out + excluded.tokens_out,
    updated_at = now();
$fn$;
revoke all on function public.ia_costo_contacto_add(uuid, uuid, numeric, bigint, bigint) from public, anon, authenticated;
grant execute on function public.ia_costo_contacto_add(uuid, uuid, numeric, bigint, bigint) to service_role;
