-- ═══════════════════════════════════════════════════════════════════
-- Nodo · 0157 — Interruptor del NUEVO BOT VENDEDOR (cerebro con herramientas) por canal.
--
-- Con `vendedor_v3 = true` el nodo «La IA vende» de la venta FÍSICA de ese canal lo contesta el cerebro nuevo
-- (_shared/vendedor/cerebro.ts): una sola IA con herramientas (cobertura, sedes, total, ficha) y guardias.
-- El flujo sigue igual: crea el pedido, manda la confirmación y pide el adelanto como siempre.
-- Apagado por defecto: se prende bot por bot y se apaga al instante si algo sale mal.
-- ═══════════════════════════════════════════════════════════════════
alter table public.channels add column if not exists vendedor_v3 boolean not null default false;
grant select (vendedor_v3) on public.channels to authenticated, anon;
notify pgrst, 'reload schema';

-- …y `vendedor_v3_prueba`: el cerebro nuevo SOLO en el chat de Probar (webchat-test) y el simulador, para probarlo
-- sin tocar a los clientes reales del bot. `vendedor_v3` lo prende para todos.
alter table public.channels add column if not exists vendedor_v3_prueba boolean not null default false;
grant select (vendedor_v3_prueba) on public.channels to authenticated, anon;
notify pgrst, 'reload schema';
