-- 0156 · gasto_meta_por_origen: el permiso se revisa UNA vez, no fila por fila (30-nov-2026)
--
-- Rodrigo: «¿se puede mejorar el tiempo de carga de la sección Rendimiento?». Medido con su sesión: ~9 s, y casi
-- 5 s eran esta función sola, que además deja esperando al resto de la carga. Corrida desde la base tarda 0,1 s;
-- con el rol `authenticated` 2,9 s. La diferencia es RLS: como era `security invoker`, la política de `messages`
-- (owns_channel / admin_channel) y la de `contacts` (my_channel_ids) se evaluaban por CADA mensaje saliente del
-- periodo — miles de llamadas para contestar una pregunta que es siempre la misma: «¿este bot es tuyo?».
--
-- Ahora es `security definer` y esa pregunta se hace una sola vez, arriba, con la MISMA regla que la política de
-- lectura de messages (owns_channel: miembro activo de la cuenta del bot). Si no es tuyo, devuelve vacío, igual que
-- antes devolvía vacío por RLS. El cálculo es idéntico al de la 0105.
create or replace function public.gasto_meta_por_origen(
  p_channel_id uuid,
  p_desde      date,
  p_hasta      date
) returns table (
  origen           text,
  conversaciones   bigint,
  msgs_gratis      bigint,
  msgs_cobrables   bigint,
  costo_usd        numeric
)
language sql
stable
security definer
set search_path = public
as $fn$
  with ch as (
    select id, tarifa_msg_usd, coalesce(nullif(trim(timezone), ''), 'America/Lima') as tz
    from channels
    where id = p_channel_id
      -- 👇 el permiso, una sola vez. service_role = el MCP de Nodo (mcp/index.ts), que ya validó la llave del dueño.
      and (auth.role() = 'service_role' or public.owns_channel(p_channel_id))
  )
  select
    case when c.ad_id is not null or c.ctwa_clid is not null then 'anuncio' else 'organico' end as origen,
    count(distinct m.contact_id)                                              as conversaciones,
    count(*) filter (where m.ventana = 'fep')                                 as msgs_gratis,
    count(*) filter (where m.ventana in ('servicio', 'plantilla'))            as msgs_cobrables,
    case when ch.tarifa_msg_usd is null then null
         else round(count(*) filter (where m.ventana in ('servicio','plantilla'))
                    * ch.tarifa_msg_usd, 4) end                               as costo_usd
  from messages m
  join contacts c  on c.id  = m.contact_id
  join ch          on ch.id = m.channel_id
  where m.channel_id = p_channel_id
    and m.direction  = 'out'
    and m.ventana is not null
    and m.status is distinct from 'failed'
    and c.wa_id <> 'webchat-test'
    and coalesce(c.source, '') <> 'sim'
    and m.ts >= (p_desde::timestamp at time zone ch.tz)
    and m.ts <  ((p_hasta + 1)::timestamp at time zone ch.tz)
  group by 1, ch.tarifa_msg_usd
  order by 1;
$fn$;

revoke execute on function public.gasto_meta_por_origen(uuid, date, date) from public, anon;
grant execute on function public.gasto_meta_por_origen(uuid, date, date) to authenticated;
