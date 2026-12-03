// ═════════════════════════════════════════════════════════════════
// Nodo · panel/contacto-borrar.js — ELIMINAR un contacto por completo (3-dic-2026)
//   Antes vivía solo en Contactos (contactos.html). Rodrigo: «que exista algo como eliminar contacto en los 3 puntos
//   del chat»: «Eliminar chat» borra los mensajes, pero el contacto sigue con su etapa, su memoria, su oferta y su
//   conversación con el bot a medias, así que al volver a escribir el bot sigue donde se quedó. Eliminar el contacto
//   lo borra TODO (la base se lleva en cascada mensajes, conversación, runs del bot, eventos, etiquetas, secuencias):
//   si vuelve a escribir, entra como uno nuevo. Lo usan Contactos y la Bandeja, con las mismas reglas.
// ═════════════════════════════════════════════════════════════════
import { supa, enTrozos, SUPABASE_URL, SUPABASE_ANON_KEY, conRegion } from "./shell.js";

// Los archivos que mandó el contacto (fotos, audios, comprobantes) viven en Storage y no se van con la cascada de la
// base. Se piden ANTES del DELETE y en modo «chat» (revisa qué sigue en uso): en modo «todo» y después del DELETE se
// iban también los Yapes de sus pedidos REALES —el pedido sobrevive con contact_id nulo y ya no había cómo saber que
// ese archivo era suyo—. Best-effort: si falla, el contacto igual se elimina y se avisa.
export async function borrarArchivosDe(ids, ch) {
  try {
    const { data: { session } } = await supa.auth.getSession();
    // El backend corta a 500 ids por llamada (y no avisa): se manda por trozos y se suma.
    let borrados = 0;
    for (let i = 0; i < ids.length; i += 500) {
      const r = await fetch(conRegion(`${SUPABASE_URL}/functions/v1/channel-config`), {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${session?.access_token || SUPABASE_ANON_KEY}` },
        body: JSON.stringify({ action: "contact_files_delete", channel_id: ch, contact_ids: ids.slice(i, i + 500), modo: "chat" }),
      });
      const o = await r.json().catch(() => null);
      if (!r.ok || !o || !o.ok) return " · sus archivos no se pudieron borrar";
      borrados += Number(o.borrados) || 0;
    }
    return borrados ? ` · ${borrados} archivo(s) borrados` : "";
  } catch (_) { return " · sus archivos no se pudieron borrar"; }
}

// 🔴 `orders.contact_id` es ON DELETE SET NULL: al borrar un contacto su pedido NO se va, se queda HUÉRFANO. Para un
// cliente de verdad eso está bien —la venta ocurrió—, pero para un contacto de PRUEBA es una fuga: el Dashboard y
// Rendimiento descartan los pedidos de prueba comparando contact_id contra la lista de contactos de prueba, y un
// huérfano no está en ninguna lista → la venta de mentira pasa a contar como plata real. Medido: borré un contacto
// simulado y su pedido de S/69 quedó vivo en Prime Digital. Así que los de prueba se borran ANTES que el contacto.
export async function borrarPedidosDePrueba(cs) {
  const ids = (cs || []).filter((c) => c && (c.source === "sim" || c.wa_id === "webchat-test")).map((c) => c.id);
  if (!ids.length) return;
  for (const trozo of enTrozos(ids)) {
    const { error } = await supa.from("orders").delete().in("contact_id", trozo);
    if (error) { console.warn("[contacto-borrar] pedidos de prueba:", error.message); return; }
  }
}

// Elimina UN contacto: pedidos de prueba → archivos → el contacto (y la cascada). Devuelve { ok, msg }.
// 🔴 Un DELETE que la RLS no deja pasar NO da error: afecta 0 filas en silencio. Borrar contactos es solo-admin, así
// que a un operador le salía «Contacto eliminado» y el contacto seguía ahí. Se pide de vuelta lo borrado.
export async function eliminarContacto(c, ch) {
  await borrarPedidosDePrueba([c]);
  const extra = await borrarArchivosDe([c.id], c.channel_id || ch);
  const { data: borrado, error } = await supa.from("contacts").delete().eq("id", c.id).select("id");
  if (error) return { ok: false, msg: error.message };
  if (!(borrado || []).length) return { ok: false, msg: "No se pudo eliminar: borrar contactos es solo para administradores." };
  return { ok: true, msg: "Contacto eliminado" + extra };
}
