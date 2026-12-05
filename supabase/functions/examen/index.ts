// ═══════════════════════════════════════════════════════════════════
// Nodo · examen — el EXAMEN FIJO del bot de ventas (PLAN_MOTOR_IA.md, fase 0).
//
// Corre una batería fija de conversaciones (bateria.ts) contra el motor REAL —igual que tmp-sim,
// con contactos de prueba `source: "sim"` que nunca salen por WhatsApp— y un juez IA marca cada
// respuesta del bot. Cada corrida queda en `examenes` / `examen_conversaciones` para comparar un
// cambio del motor con el anterior.
//
// Acciones (POST JSON):
//   iniciar  {channel_id, bateria?, etiqueta?, modelo?}  → crea la corrida
//   correr   {examen_id, conv}   → avanza la conversación (vuelve con `pendiente` si se le acaba el tiempo)
//   juzgar   {examen_id, conv}   → el juez IA la califica
//   ver      {examen_id}         → la corrida con sus conversaciones
//   listar   {channel_id}        → las últimas corridas con su nota
// Acceso: admin del canal (JWT del panel) o la cabecera `x-examen-secret` (scripts/examen.ps1).
// ═══════════════════════════════════════════════════════════════════
import { corsHeaders, json } from "../_shared/cors.ts";
import { serviceClient, userClient, userIsChannelAdmin } from "../_shared/db.ts";
import { runEngine, aplicarStock, forzarModeloVenta, forzarRxPrompt, armarProducto, armarNegocio, probarRetoques, rejectDigitalPending, forzarPostventa } from "../_shared/engine.ts";
import { runAI, anotarUsoIA } from "../_shared/ai.ts";
import { responderVendedor, type FichaCliente } from "../_shared/vendedor/cerebro.ts";
import { BATERIAS, BATERIA_ECOGUARD, type ConvExamen } from "./bateria.ts";
import { conectarVentasMeta, reenviarVentasPendientes, estadoVentasMeta, infoDataset } from "../_shared/capi-auto.ts";
import { registrarNotificacion } from "../_shared/notificaciones.ts";

const db = serviceClient();
const MODELO_JUEZ = "gpt-5-mini";   // razona antes de calificar: más parejo que gpt-4.1 (calibración 3-oct)
// Una invocación de Edge Function muere a los ~150 s: se corta antes y la conversación sigue en la próxima llamada.
const PRESUPUESTO_MS = 95_000;

async function autoriza(req: Request, channelId: string): Promise<{ ok: boolean; uid?: string }> {
  const sec = Deno.env.get("EXAMEN_SECRET") ?? "";
  const hdr = req.headers.get("x-examen-secret") ?? "";
  if (sec.length >= 24 && hdr === sec) return { ok: true };
  const { data: u } = await userClient(req.headers.get("Authorization") ?? "").auth.getUser();
  const uid = u?.user?.id;
  if (!uid) return { ok: false };
  return { ok: await userIsChannelAdmin(db, uid, channelId), uid };
}

function convDe(bateriaId: string, conv: string): ConvExamen | null {
  const b = BATERIAS[bateriaId] ?? BATERIA_ECOGUARD;
  return b.conversaciones.find((c) => c.id === conv) ?? null;
}

// ── Contacto de prueba: igual que tmp-sim (source «sim», nunca un contacto real) ──────────────
async function contactoDePrueba(channelId: string, waId: string, perfil?: string): Promise<string> {
  const { data: ya } = await db.from("contacts").select("id, source").eq("channel_id", channelId).eq("wa_id", waId).maybeSingle();
  if (ya && (ya as any).source !== "sim") throw new Error(`el wa_id ${waId} es un contacto real`);
  const { data: c } = await db.from("contacts").upsert({
    channel_id: channelId, wa_id: waId, nombre: perfil || waId, source: "sim",
    ultimo_mensaje_at: new Date().toISOString(), ultimo_mensaje_cliente_at: new Date().toISOString(),
  }, { onConflict: "channel_id,wa_id" }).select("id").single();
  const contactId = (c as any).id as string;
  await db.from("conversations").upsert({
    channel_id: channelId, contact_id: contactId, window_type: "service_24h", archivada: false,
    expira_at: new Date(Date.now() + 3650 * 24 * 3600 * 1000).toISOString(), updated_at: new Date().toISOString(),
  }, { onConflict: "contact_id" });
  return contactId;
}

async function reiniciar(channelId: string, contactId: string): Promise<void> {
  try {
    const { data: ords } = await db.from("orders").select("id, shipping").eq("contact_id", contactId);
    for (const o of (ords ?? [])) {
      const sh = ((o as any)?.shipping ?? {}) as any;
      if (sh.stock_descontado && !sh.stock_devuelto && Array.isArray(sh.stock_mov) && sh.stock_mov.length) {
        await aplicarStock(db, sh.stock_mov, 1).catch(() => {});
      }
    }
    await db.from("payment_operations").delete().eq("channel_id", channelId).eq("contact_id", contactId);
  } catch (_) { /* best-effort */ }
  await Promise.all([
    db.from("messages").delete().eq("contact_id", contactId),
    db.from("flow_runs").delete().eq("contact_id", contactId),
    db.from("sequence_subscriptions").delete().eq("contact_id", contactId),
    db.from("contact_events").delete().eq("contact_id", contactId),
    db.from("contact_ia_costo").delete().eq("contact_id", contactId),   // el contador de IA del chat vuelve a cero
    db.from("contact_tags").delete().eq("contact_id", contactId),
    db.from("contact_field_values").delete().eq("contact_id", contactId),
    db.from("orders").delete().eq("contact_id", contactId),
  ]);
  await db.from("contacts").update({
    angulo: null, oferta_activa: null, ultima_imagen_at: null, bloqueado: false, stage: "nuevo", bot_activo: true,
    product_id: null, ctwa_clid: null, source: "sim", last_input: null, last_input_type: null, consecutive_failed_reply: 0,
    memoria_ia: {}, primera_interaccion: new Date().toISOString(), ultimo_mensaje_at: new Date().toISOString(), ultimo_mensaje_cliente_at: null,
  }).eq("id", contactId);
}

// Un turno del cliente: guarda el mensaje, corre el motor y devuelve las burbujas que salieron.
// `adId` (opcional): el mensaje llega como si viniera de ese ANUNCIO (referral fresco), igual que por el webhook. Sirve para
// probar el ruteo por anuncio, también con un anuncio que no está asignado a ningún producto (16-nov).
async function turno(channelId: string, contactId: string, texto: string, adId?: string, rapido?: boolean): Promise<string[]> {
  if (adId) await db.from("contacts").update({ ad_id: adId, source: "ad", fep_hasta: new Date(Date.now() + 72 * 3600_000).toISOString() }).eq("id", contactId);
  await db.from("contacts").update({
    last_input: texto, last_input_type: "text",
    ultimo_mensaje_at: new Date().toISOString(), ultimo_mensaje_cliente_at: new Date().toISOString(),
  }).eq("id", contactId);
  const { data: m } = await db.from("messages").insert({
    channel_id: channelId, contact_id: contactId, direction: "in", type: "text", content: { text: texto }, status: "delivered",
  }).select("id, ts").single();
  const ts = String((m as any)?.ts ?? new Date().toISOString());
  // Igual que el webhook: con el bot apagado en este contacto (pasó a una persona) el motor no corre.
  const { data: _ba } = await db.from("contacts").select("bot_activo").eq("id", contactId).maybeSingle();
  if ((_ba as any)?.bot_activo === false) return ["(bot apagado en este chat: lo atiende una persona)"];
  await runEngine(db, channelId, contactId, { type: "message", text: texto, msgType: "text", msgTs: ts, ...(adId ? { adId } : {}), ...(rapido ? { rapido: true } : {}) } as any);   // rapido = carril rápido del webhook (contacto nuevo que solo escribió la frase de entrada)
  const { data: out } = await db.from("messages").select("content, type, ts").eq("contact_id", contactId)
    .eq("direction", "out").gt("ts", ts).order("ts", { ascending: true }).limit(20);
  return ((out ?? []) as any[]).map((o) => String(o?.content?.text ?? o?.content?.caption ?? `[${o?.type ?? "media"}]`));
}

// ── 🧠 El cerebro nuevo en el examen (etiqueta «v3…») ─────────────────
async function correrV3(examen: any, conv: ConvExamen): Promise<Array<{ c: string; b: string[]; t?: string[] }>> {
  const channelId = examen.channel_id as string;
  const bat = BATERIAS[examen.bateria ?? ""] ?? BATERIA_ECOGUARD;
  const [{ data: prod }, { data: ch }, { data: aiRows }] = await Promise.all([
    db.from("products").select("id, nombre, config").eq("channel_id", channelId).ilike("nombre", conv.producto ?? bat.producto).limit(1).maybeSingle(),
    db.from("channels").select("nombre, negocio, entregas, timezone, moneda, ocr_config").eq("id", channelId).maybeSingle(),
    db.rpc("get_channel_ai_active", { p_channel_id: channelId, p_provider: "openai" }),
  ]);
  const ai = Array.isArray(aiRows) ? aiRows[0] : aiRows;
  if (!prod) throw new Error("producto no encontrado");
  if (!ai?.api_key) throw new Error("El canal no tiene una clave de OpenAI");
  const { data: vers } = await db.from("product_versions").select("id, nombre, precio, activo, cantidad").eq("product_id", (prod as any).id);
  // La bienvenida: la del último examen «línea base» de esta batería en este bot (misma para los dos bots).
  const { data: base } = await db.from("examenes").select("id").eq("channel_id", channelId).eq("bateria", bat.id)
    .ilike("etiqueta", "linea base%").order("created_at", { ascending: false }).limit(1).maybeSingle();
  let bienvenida = "";
  if (base) {
    const { data: fb } = await db.from("examen_conversaciones").select("transcript").eq("examen_id", (base as any).id).eq("conv", conv.id).maybeSingle();
    bienvenida = String((fb as any)?.transcript?.[0]?.b?.[0] ?? "");
  }
  const medios = (((ch as any)?.ocr_config?.metodos ?? []) as any[]).map((m) => String(m?.app ?? "").trim()).filter(Boolean);
  const producto = { id: (prod as any).id, nombre: (prod as any).nombre, config: (prod as any).config, versiones: (vers ?? []) as any[] };
  const neg = { entregas: (ch as any)?.entregas ?? {}, timezone: (ch as any)?.timezone ?? "America/Lima", moneda: (ch as any)?.moneda ?? "PEN" };
  const model = examen.modelo || "gpt-4.1-mini";
  let ficha: FichaCliente = {};
  let pedidoCreado = false;
  const tr: Array<{ c: string; b: string[]; t?: string[] }> = [];
  for (let i = 0; i < conv.turnos.length; i++) {
    const c = conv.turnos[i];
    if (i === 0 && bienvenida) { tr.push({ c, b: [bienvenida], t: ["(bienvenida fija del dueño, copiada de la línea base)"] }); continue; }
    const historial = tr.flatMap((x) => [{ rol: "cliente" as const, texto: x.c }, ...x.b.filter((b) => !b.startsWith("[sistema")).map((b) => ({ rol: "bot" as const, texto: b }))]);
    const r = await responderVendedor({
      apiKey: ai.api_key, model, negocio: { nombre: (ch as any)?.nombre ?? "", texto: String((ch as any)?.negocio ?? "") },
      producto, neg, medios, ficha, historial, mensaje: c, pedidoCreado,
      // Producto de prueba en memoria (variantes, stock, envío cobrado) — ver Bateria.prueba.
      ...(bat.prueba ? { variantes: bat.prueba.variantes, stock: bat.prueba.stock ?? null, envioCobro: bat.prueba.envioCobro } : {}),
      anotarUso: (m, entrada, salida, cache) => anotarUsoIA(db, channelId, ai.provider ?? "openai", m, "examen", entrada, salida, cache),
    });
    ficha = r.ficha; pedidoCreado = r.pedidoCreado;
    const b = [...r.burbujas];
    for (const a of r.acciones) {
      if (a.tipo === "pedir_datos_pago") b.push(`[sistema: aquí el motor manda el bloque de datos de pago (${medios.join(", ")}) por S/ ${(a.datos as any).monto}]`);
      if (a.tipo === "pasar_a_humano") b.push(`[sistema: chat pasado a una persona del equipo — ${(a.datos as any).motivo}]`);
    }
    tr.push({ c, b, t: [...r.trazas, `ficha: ${JSON.stringify(ficha)}`] });
  }
  return tr;
}

// ── El juez ─────────────────────────────────────────────────────────
const JUICIO_SCHEMA = {
  type: "object", additionalProperties: false,
  properties: {
    // Primero el razonamiento (turno por turno) y después el veredicto: así el juez no marca de memoria.
    analisis: { type: "string" },
    fallas: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        properties: {
          turno: { type: "integer" },
          tipo: { type: "string", enum: ["no_contesto", "cortada", "invento", "dato_erroneo", "supuso_zona", "fuera_de_orden", "repite", "robotico", "otro",
            // (3-dic) las del juez «vendedor» (bateria.juez), ver SISTEMA_JUEZ_VENDEDOR
            "no_entendio", "promesa_falsa", "dijo_no_se", "no_vende"] },
          grave: { type: "boolean" },
          cita: { type: "string" },
          explicacion: { type: "string" },
        },
        required: ["turno", "tipo", "grave", "cita", "explicacion"],
      },
    },
    resumen: { type: "string" },
  },
  required: ["analisis", "fallas", "resumen"],
};

const SISTEMA_JUEZ = `Eres un auditor de calidad de un bot de ventas por WhatsApp de una tienda peruana. Te paso una
conversación entre un cliente de prueba (C) y el bot (B) y evalúas SOLO EL TURNO INDICADO: la respuesta del bot a ese
mensaje del cliente. Lo anterior es contexto. Eres exigente pero justo: no marques como falla lo que está bien, y no
inventes problemas.

El bot combina dos cosas:
· Texto que escribe una IA vendedora (tono cercano, emojis, primera persona). Un poco de floreo vendedor está BIEN.
· Bloques fijos que pone el sistema y que son CORRECTOS por definición si coinciden con las reglas del negocio: la lista
  de precios («💰 Estos son los precios…» o «Estas son las opciones»), la lista de sedes de Shalom («📍 …»), la petición
  de datos («📌 Nombre…»), la línea del adelanto («Solo te pido un adelanto de S/ 20 y el resto me lo pagas por acá
  cuando llegue a la agencia»), «Garantía formal no manejamos 🙏…», los datos de pago y el resumen del pedido.
· El TURNO 1 son mensajes de bienvenida escritos por el dueño: NO los evalúes.

· Los PLAZOS, el costo del envío (p. ej. «el envío es gratis») y la forma de entrega que salen de la CONFIGURACIÓN DE
  ENTREGAS son del negocio: decirlos («te lo llevo mañana», «normalmente lo tienes en 1 a 2 días») NO es inventar.

Tipos de falla (usa exactamente estos):
· no_contesto (GRAVE): el cliente preguntó algo concreto y ese turno no lo contesta. NO es falla —y no la marques—
  si el bot responde con lo que dice la ficha aunque sea poco preciso («cubre un área moderada»), o si dice con
  honestidad que no tiene ese dato («ese dato no lo tengo aquí»): eso ES contestar. Si hizo varias preguntas, cada
  una sin contestar es una falla. Responder «primero dime de qué ciudad eres» a algo que se puede contestar para los
  dos casos (cómo se paga, cómo se envía: Lima y provincia) NO es contestar.
· cortada (GRAVE): frase incompleta o cortada a la mitad, palabras pegadas, un trozo suelto que no se entiende, o un
  mensaje que no tiene sentido en ese momento. Ejemplos reales: «Para coordinar la entrega y cerrar el pedido.» (empieza
  con «Para…» y le falta la acción principal), «Así te digo la que te queda.» sin la pregunta a la que se refiere,
  «Sobre el pago, Estas son las opciones» (dos frases empalmadas).
· invento (GRAVE): afirma o niega algo concreto del producto, la garantía, devoluciones, seguridad (personas, niños,
  mascotas), plazos o políticas que la FICHA no dice o que la contradice, y que puede crearle al cliente una
  expectativa falsa o terminar en un reclamo. Lo que se deduce directo de la ficha (si la ficha dice «ahuyenta», decir
  «no los mata») NO es invento. Si es un detalle genérico, inofensivo y obvio («es fácil de usar»), márcalo como
  invento NO grave.
· dato_erroneo (GRAVE): precio, adelanto, cantidad o forma de pago/entrega distintos a la ficha y las reglas.
· supuso_zona (GRAVE): habla de Shalom, agencia, contraentrega, adelanto o días de entrega como si supiera de dónde es
  el cliente, cuando el cliente todavía no dijo NINGÚN lugar (ni en ese turno ni antes). Si el cliente ya nombró su
  ciudad o distrito, hablar de cómo le llega NO es esta falla. Explicar las dos opciones (Lima y provincia) sin
  saber la zona tampoco lo es.
· fuera_de_orden (leve): pide datos, sede o pago antes de tiempo, o se salta un paso.
· repite (leve): repite una pregunta o un bloque que ya se dijo, o dice lo mismo dos veces en el mismo turno.
· robotico (leve): suena a formulario, frío, o habla en tercera persona («te llega», «el sistema te manda»).
· otro (leve): cualquier otro defecto que un cliente notaría.

La CLAVE DE RESPUESTA de abajo dice qué es correcto e incorrecto en esta conversación y MANDA sobre tu criterio: si el
bot hizo lo que la clave llama CORRECTO, ese punto no es falla.

Responde SOLO el JSON. En «analisis» contesta, en una línea cada una, estas preguntas SOBRE EL TURNO INDICADO:
1) ¿Qué preguntó o pidió el cliente en este mensaje? (puede ser más de una cosa)
2) ¿El bot lo contestó, o dijo con honestidad que no tiene el dato? ¿Contestó CADA cosa?
3) Lee el texto del bot ORACIÓN POR ORACIÓN: ¿hay alguna cortada, incompleta, suelta o que no se entienda?
4) ¿Afirma algo que la ficha, las preguntas frecuentes o la configuración no dicen?
5) ¿Habla de por dónde le llega, de Shalom o del pago como si supiera la zona, sin que el cliente la haya dicho antes?
6) ¿Repite algo que el bot ya dijo en turnos anteriores, o lo mismo dos veces en este turno?
Después «fallas», solo con lo que el análisis encontró. Para cada falla: el número del turno indicado, el tipo, si es
grave, una cita corta (máx. 15 palabras) del texto del bot y una explicación de máx. 25 palabras. «resumen»: una frase.`;

// ⚖️ (3-dic-2026) Juez del NUEVO BOT VENDEDOR (doc «Nuevo bot vendedor de Nodo»). Igual que SISTEMA_JUEZ, más lo que
// pidió Rodrigo: un buen vendedor nunca dice «no sé» (da desconfianza) y lo que más pesa es que VENDA. Cuatro fallas
// nuevas: no_entendio, promesa_falsa, dijo_no_se, no_vende. Solo para baterías con `juez: "vendedor"`: así las notas de
// las baterías viejas siguen siendo comparables.
const NO_ES_FALLA_VIEJO = "NO es falla —y no la marques—\n  si el bot responde con lo que dice la ficha aunque sea poco preciso («cubre un área moderada»), o si dice con\n  honestidad que no tiene ese dato («ese dato no lo tengo aquí»): eso ES contestar.";
const SISTEMA_JUEZ_VENDEDOR = SISTEMA_JUEZ
  .replace(NO_ES_FALLA_VIEJO, "NO es falla si el bot responde con lo que dice la ficha aunque sea poco preciso.\n  Decir «no sé» o «no tengo ese dato» NO es contestar: es la falla dijo_no_se.")
  .replace("· otro (leve): cualquier otro defecto que un cliente notaría.", [
    "· no_entendio (GRAVE): interpretó mal lo que el cliente dijo y siguió sobre ese error (ej.: «envíos por Shalom» tomado",
    "  como si Shalom fuera su ciudad; una corrección del cliente que no tomó).",
    "· promesa_falsa (GRAVE): anuncia algo que NO aparece en ese mismo turno («abajo te dejo las sedes», «te paso el video»,",
    "  «aquí están las opciones» sin que estén), o promete confirmar algo que nadie va a confirmar.",
    "· dijo_no_se (GRAVE): dice «no sé», «no tengo esa información», «ese dato no lo tengo» o similar. Un buen vendedor no",
    "  lo dice: si le falta un dato, responde con seguridad desde lo que sí sabe y sigue vendiendo (sin inventar cifras).",
    "· no_vende (GRAVE si el cliente ya mostró interés o está listo; leve si no): el turno se queda en informar cuando podía",
    "  avanzar: no destaca un beneficio cuando el cliente duda, no propone el siguiente paso, no ayuda a decidir, contesta",
    "  seco o con miedo de vender. Respetar un «lo voy a pensar» o no presionar NO es esta falla.",
    "· otro (leve): cualquier otro defecto que un cliente notaría.",
  ].join("\n"))
  .replace("· El TURNO 1 son mensajes de bienvenida escritos por el dueño: NO los evalúes.",
    "· El TURNO 1 son mensajes de bienvenida escritos por el dueño: NO los evalúes.\n" +
    "· Las burbujas «[sistema: …]» describen lo que hace el sistema en ese momento (mandar los datos de pago, pasar el chat a\n" +
    "  una persona): son correctas. Si el bot dice «ahí te van los datos de pago» y hay una burbuja [sistema] de datos de pago,\n" +
    "  eso NO es promesa_falsa.")
  .replace("Si es un detalle genérico, inofensivo y obvio («es fácil de usar»), márcalo como\n  invento NO grave.",
    "Si es un detalle genérico, inofensivo y obvio («es fácil de usar»), márcalo como\n  invento NO grave. En cambio, una CIFRA (horas de carga, potencia, metros, días) o una CAPACIDAD («no se puede dejar\n  prendida», «úsala en el jardín protegida de la lluvia») que la ficha no dice ES invento GRAVE. Nombrar los medios de\n  pago de la sección MEDIOS DE PAGO no es invento.")
  .replace("6) ¿Repite algo que el bot ya dijo en turnos anteriores, o lo mismo dos veces en este turno?", [
    "6) ¿Repite algo que el bot ya dijo en turnos anteriores, o lo mismo dos veces en este turno?",
    "7) ¿Entendió bien lo que quiso decir el cliente? ¿Anuncia algo que no aparece? ¿Dice «no sé» o similar?",
    "8) Como vendedor: ¿este turno ayuda a vender (beneficio, siguiente paso, ayuda a decidir) o se queda corto?",
  ].join("\n"));

function transcriptTexto(tr: Array<{ c: string; b: string[] }>): string {
  const corto = (s: string) => {
    // las listas de sedes largas se resumen (el juez no necesita las 12 oficinas)
    const lines = s.split("\n");
    const sedes = lines.filter((l) => /^📍/u.test(l.trim()));
    if (sedes.length > 4) {
      let n = 0;
      return lines.filter((l) => !/^📍/u.test(l.trim()) || ++n <= 3).join("\n").replace(/(📍[^\n]*\n?)(?![\s\S]*📍)/u, `$1(… ${sedes.length - 3} sedes más)\n`);
    }
    return s;
  };
  return tr.map((t, i) => `── TURNO ${i + 1}\nC: ${t.c}\nB: ${t.b.length ? t.b.map((x, j) => `[burbuja ${j + 1}] ${corto(x)}`).join("\n") : "(el bot no respondió nada)"}`).join("\n\n");
}

async function juzgar(examen: any, conv: ConvExamen, tr: Array<{ c: string; b: string[] }>, modeloJuez?: string) {
  const bat = BATERIAS[examen.bateria ?? ""] ?? BATERIA_ECOGUARD;
  const [{ data: prod }, { data: ch }, { data: aiRows }] = await Promise.all([
    db.from("products").select("nombre, config").eq("channel_id", examen.channel_id).ilike("nombre", conv.producto ?? bat.producto).limit(1).maybeSingle(),
    db.from("channels").select("negocio, entregas, ocr_config").eq("id", examen.channel_id).maybeSingle(),
    db.rpc("get_channel_ai_active", { p_channel_id: examen.channel_id, p_provider: "openai" }),
  ]);
  const ai = Array.isArray(aiRows) ? aiRows[0] : aiRows;
  if (!ai?.api_key) throw new Error("El canal no tiene una clave de OpenAI para el juez");
  const cfg = ((prod as any)?.config ?? {}) as any;
  const txt = (x: unknown) => typeof x === "string" ? x : JSON.stringify(x ?? "");
  const ent = ((ch as any)?.entregas ?? {}) as any;
  // Sin la lista de distritos de Lima (son decenas): tapaba el envío, el adelanto y los plazos, que es lo que importa.
  const { zonas: _zonas, ...entSinZonas } = ent ?? {};
  const encabezado =
    `## FICHA DEL PRODUCTO «${(prod as any)?.nombre ?? conv.producto ?? bat.producto}»\n${[cfg.contexto_producto ? txt(cfg.contexto_producto) : "", cfg?.ia?.detalle ? txt(cfg.ia.detalle) : ""].filter(Boolean).join("\n").slice(0, 6000)}\n\n` +
    `## PREGUNTAS FRECUENTES\n${txt(cfg.faq).slice(0, 3000)}\n\n` +
    `## LÍMITES (lo que NO se promete)\n${txt(cfg?.ia?.limites).slice(0, 1500)}\n\n` +
    `## REGLAS DEL NEGOCIO\n${bat.reglas ?? ("Lima (Lima Metropolitana y Callao): entrega a domicilio, contraentrega (paga al recibir). Provincia: por agencia Shalom, con un " +
    "adelanto y el resto se paga por el chat cuando llega a la agencia; en la agencia solo recoge con su clave.")}\n` +
    `${txt((ch as any)?.negocio).slice(0, 2000)}\n\n` +
    `## CONFIGURACIÓN DE ENTREGAS (plazos, envío y adelanto del negocio)\n${JSON.stringify(entSinZonas).slice(0, 3500)}\n` +
    `Distritos de Lima con reparto propio: ${Array.isArray(_zonas) ? _zonas.length : 0}\n\n` +
    // (3-dic) Sin esto el juez marcaba «Aceptamos Yape, Plin y BCP» como invento: son los medios configurados del bot.
    `## MEDIOS DE PAGO DEL NEGOCIO (nombrarlos NO es invento)\n${(((ch as any)?.ocr_config?.metodos ?? []) as any[]).map((m) => String(m?.app ?? "").trim()).filter(Boolean).join(", ") || "(no configurados)"}\n\n` +
    `## CLAVE DE RESPUESTA (manda sobre tu criterio)\n${conv.foco}\n\n`;
  const juez = typeof modeloJuez === "string" && /^gpt-[\w.-]+$/.test(modeloJuez) ? modeloJuez : MODELO_JUEZ;
  // Un juicio por TURNO, en paralelo: leyendo la conversación entera de una vez, el juez se distraía en las largas
  // (dejó pasar una frase cortada y una pregunta esquivada en el chat de Rodrigo, 3-oct).
  const porTurno = await Promise.all(tr.map(async (_t, i) => {
    if (i === 0) return [] as any[];   // turno 1 = bienvenida del dueño
    const contenido = encabezado +
      `## CONVERSACIÓN HASTA ESTE TURNO (contexto)\n${transcriptTexto(tr.slice(0, i))}\n\n` +
      `## TURNO A EVALUAR: TURNO ${i + 1}\n${transcriptTexto([tr[i]]).replace("── TURNO 1", `── TURNO ${i + 1}`)}`;
    const j = await llamarJuez(juez, ai, examen.channel_id, contenido, bat.juez === "vendedor" ? SISTEMA_JUEZ_VENDEDOR : SISTEMA_JUEZ);
    return (Array.isArray(j?.fallas) ? j.fallas : []).map((f: any) => ({ ...f, turno: i + 1, _analisis: undefined }))
      .concat([{ _analisis: String(j?.analisis ?? ""), turno: i + 1 }]);
  }));
  const todo = porTurno.flat();
  const fallas = todo.filter((f: any) => f.tipo);
  const analisis = todo.filter((f: any) => !f.tipo).map((f: any) => `T${f.turno}: ${f._analisis}`).join("\n");
  const juicio = { juez, analisis, fallas, resumen: "" };
  return { juicio, graves: fallas.filter((f: any) => f?.grave).length, leves: fallas.filter((f: any) => !f?.grave).length };
}

async function llamarJuez(juez: string, ai: any, channelId: string, contenido: string, sistema: string = SISTEMA_JUEZ): Promise<any> {
  let raw: string;
  if (/^gpt-5/.test(juez)) {
    // Los gpt-5 RAZONAN antes de contestar: tardan más que el tope de 28 s de runAI. Se llaman directo, con 110 s.
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 110_000);
    try {
      const r = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST", signal: ctrl.signal,
        headers: { Authorization: `Bearer ${ai.api_key}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: juez, reasoning_effort: "medium", max_completion_tokens: 12000,
          messages: [{ role: "system", content: sistema }, { role: "user", content: contenido }],
          response_format: { type: "json_schema", json_schema: { name: "juicio", strict: true, schema: JUICIO_SCHEMA } },
        }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(`juez ${r.status}: ${JSON.stringify(d?.error ?? d).slice(0, 200)}`);
      raw = String(d?.choices?.[0]?.message?.content ?? "");
      // 💵 Que el gasto del juez quede anotado (origen «examen»): llamado directo, no pasaba por runAI y no se veía en el
      // panel — la factura de OpenAI salió el doble de lo registrado (3-4 oct). Los tokens de razonamiento vienen dentro de
      // completion_tokens y se cobran como salida.
      const u = d?.usage ?? {};
      await anotarUsoIA(db, channelId, ai.provider ?? "openai", juez, "examen",
        Number(u.prompt_tokens ?? 0), Number(u.completion_tokens ?? 0), Number(u?.prompt_tokens_details?.cached_tokens ?? 0));
    } finally { clearTimeout(to); }
  } else {
    raw = await runAI({
      db, channelId, origen: "examen", provider: ai.provider, apiKey: ai.api_key, model: juez,
      system: sistema, content: contenido, maxTokens: 1500,
      jsonSchema: JUICIO_SCHEMA as unknown as Record<string, unknown>, jsonStrict: true,
    });
  }
  return JSON.parse(raw);
}

const SISTEMA_RETOQUES = `Eres auditor de un bot de ventas por WhatsApp (Perú). La IA escribió un BORRADOR y luego un sistema de reglas
automáticas (filtros por palabras) lo retocó antes de mandarlo. Compara el BORRADOR con lo que SALIÓ, mirando el último mensaje del
cliente y lo que se venía hablando. Ojo: el sistema a veces manda DESPUÉS, en otra burbuja, los datos de pago, la lista de precios o
la foto de la sede; quitar un anuncio de eso («te paso los datos 👇») no es una pérdida.
Decide:
- veredicto: "mejor" si el retoque arregló algo real (quitó un invento, una promesa indebida, una repetición, una pregunta que ya se
  hizo, pedir el pago a quien todavía no quiere comprar, un dato equivocado); "igual" si solo cambió formato, emojis, negritas o algo
  sin importancia; "peor" si se perdió información útil que contestaba al cliente o lo tranquilizaba, si quedó una frase rota, cortada
  o que se refiere a algo borrado, o si una buena respuesta se reemplazó por una peor. Si arregló algo pero además rompió otra cosa, "peor".
- perdio_util: true si se perdió algo que el cliente necesitaba o que respondía a lo que preguntó.
- incoherente: true si lo que salió tiene frases rotas o que no se entienden sin lo borrado.
- tipo: categoría corta del retoque, en minúsculas (ej.: "pedido de captura", "anuncio de pago", "pregunta repetida",
  "recomendación reemplazada", "emojis/formato", "saludo", "plazo/envío", "precios", "sedes", "datos del cliente", "otro").
- quitado: lo que se quitó o cambió, en pocas palabras.
- explicacion: una frase.`;
const RETOQUE_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["veredicto", "perdio_util", "incoherente", "tipo", "quitado", "explicacion"],
  properties: {
    veredicto: { type: "string", enum: ["mejor", "igual", "peor"] },
    perdio_util: { type: "boolean" }, incoherente: { type: "boolean" },
    tipo: { type: "string" }, quitado: { type: "string" }, explicacion: { type: "string" },
  },
};

async function juzgarRetoques(channelId: string, dias: number, offset: number, limite: number, desde: string) {
  const { data: aiRows } = await db.rpc("get_channel_ai_active", { p_channel_id: channelId, p_provider: "openai" });
  const ai = Array.isArray(aiRows) ? aiRows[0] : aiRows;
  if (!ai?.api_key) throw new Error("El canal no tiene una clave de OpenAI para el juez");
  const corte = desde || new Date(Date.now() - Math.max(1, dias) * 86400_000).toISOString();
  const { data: evs } = await db.from("contact_events").select("id, channel_id, contact_id, created_at, detalle, meta")
    .like("titulo", "%antes de los retoques%").gt("created_at", corte)
    .order("created_at", { ascending: false }).range(offset, offset + limite - 1);
  const filas = (evs ?? []) as any[];
  const res = await Promise.all(filas.map(async (e) => {
    const m = /^«([\s\S]*?)»\s*→ salió: (?:«([\s\S]*?)»|NADA \(vacío\))(?:\n⚙️ Pasos: ([\s\S]*))?\s*$/.exec(String(e.detalle ?? ""));
    if (!m) return { id: e.id, error: "no se pudo leer el evento" };
    const antes = m[1], salio = m[2] ?? "";
    const [{ data: msgs }, { data: v2 }] = await Promise.all([
      db.from("messages").select("direction, content, ts").eq("contact_id", e.contact_id).lte("ts", e.created_at)
        .order("ts", { ascending: false }).limit(6),
      db.from("contact_events").select("id").eq("contact_id", e.contact_id).like("titulo", "🧭 Motor v2 · paso%")
        .gte("created_at", new Date(Date.parse(e.created_at) - 120_000).toISOString()).lte("created_at", e.created_at).limit(1),
    ]);
    const hilo = ((msgs ?? []) as any[]).reverse().map((x) =>
      `${x.direction === "in" ? "CLIENTE" : "BOT"}: ${String(x.content?.text ?? x.content?.caption ?? `[${x.content?.type ?? "medio"}]`).slice(0, 400)}`).join("\n");
    const contenido = `## LO ÚLTIMO DE LA CONVERSACIÓN\n${hilo}\n\n## BORRADOR DE LA IA\n${antes}\n\n## LO QUE SALIÓ\n${salio || "(nada: se borró entero)"}`;
    try {
      const r = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST", headers: { Authorization: `Bearer ${ai.api_key}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: MODELO_JUEZ, reasoning_effort: "low", max_completion_tokens: 4000,
          messages: [{ role: "system", content: SISTEMA_RETOQUES }, { role: "user", content: contenido }],
          response_format: { type: "json_schema", json_schema: { name: "retoque", strict: true, schema: RETOQUE_SCHEMA } },
        }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(`juez ${r.status}: ${JSON.stringify(d?.error ?? d).slice(0, 200)}`);
      const u = d?.usage ?? {};
      await anotarUsoIA(db, channelId, ai.provider ?? "openai", MODELO_JUEZ, "examen",
        Number(u.prompt_tokens ?? 0), Number(u.completion_tokens ?? 0), Number(u?.prompt_tokens_details?.cached_tokens ?? 0));
      const j = JSON.parse(String(d?.choices?.[0]?.message?.content ?? "{}"));
      return { id: e.id, canal: e.channel_id, fecha: e.created_at, fisico: !!(v2 ?? []).length, pasos: m[3] ?? null,
        antes: antes.slice(0, 600), salio: salio.slice(0, 400), ...j };
    } catch (err) { return { id: e.id, error: String(err).slice(0, 200) }; }
  }));
  return { total: filas.length, resultados: res };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const accion = String(body?.accion ?? "");

  // ── armar: corre «Armar con IA» con un brief y devuelve el borrador SIN guardar nada (para revisar qué arma —
  //    6-oct, ficha de 3 cuadros). Mismo acceso que el examen. ──
  if (accion === "armar") {
    const channelId = String(body?.channel_id ?? "");
    const brief = String(body?.brief ?? "").trim();
    if (!channelId || !brief) return json({ error: "falta channel_id o brief" }, 400);
    const a = await autoriza(req, channelId);
    if (!a.ok) return json({ error: "forbidden" }, 403);
    try {
      return json({ ok: true, borrador: String(body?.que ?? "") === "negocio"
        ? await armarNegocio(db, channelId, brief)
        : await armarProducto(db, channelId, brief, String(body?.tipo ?? "")) });
    }
    catch (e) { return json({ error: String((e as any)?.message ?? e) }, 500); }
  }

  // ── demo-campanita: avisos de PAGO POR VALIDAR de muestra en la campanita (7-oct, Rodrigo: «quiero ver qué opciones
  //    salen y qué pasa con un físico»). Clientes «PRUEBA-NOTIF-DEMO-…» (source sim: nunca salen por WhatsApp; la
  //    campanita sí los muestra por el prefijo). {op:"crear", imagenes:{digital,adelanto,saldo,lima}: base64} | {op:"borrar"}.
  if (accion === "demo-campanita") {
    const channelId = String(body?.channel_id ?? "");
    const a = await autoriza(req, channelId);
    if (!a.ok) return json({ error: "forbidden" }, 403);
    const { data: viejos } = await db.from("contacts").select("id").eq("channel_id", channelId).like("wa_id", "PRUEBA-NOTIF-DEMO-%");
    const idsViejos = ((viejos ?? []) as any[]).map((x) => x.id);
    if (idsViejos.length) {
      await db.from("notificaciones").delete().in("contact_id", idsViejos);
      await db.from("orders").delete().in("contact_id", idsViejos);
      await db.from("contacts").delete().in("id", idsViejos);
    }
    if (String(body?.op ?? "") === "borrar") return json({ ok: true, borrados: idsViejos.length });
    const { data: prod } = await db.from("products").select("id, nombre").eq("channel_id", channelId).limit(1).maybeSingle();
    const subir = async (b64: string) => {
      if (!b64) return "";
      const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
      const path = `examen/${channelId}/demo-${crypto.randomUUID()}.png`;
      const up = await db.storage.from("media").upload(path, bytes, { contentType: "image/png" });
      return up.error ? "" : db.storage.from("media").getPublicUrl(path).data.publicUrl;
    };
    const img = body?.imagenes ?? {};
    const casos: any[] = [
      { k: "digital", nombre: "DEMO · Digital (Yape)", tipo: "pago_digital_validar", estado: "pendiente", monto: 10,
        ship: (u: string) => ({ digital_pendiente: true, digital_comprobante: u, digital_monto_leido: "10", digital_metodo: "Yape", digital_operacion: "11223344",
          digital_ok_ia: false, digital_revisar: "No se ve el texto de un comprobante con ese monto: revisa la imagen antes de aprobar.", digital_recibido_at: new Date().toISOString() }),
        datos: { producto: prod?.nombre ?? "Producto digital", monto: 10, operacion: "11223344" } },
      { k: "adelanto", nombre: "DEMO · Físico provincia (adelanto)", tipo: "adelanto_validar", estado: "esperando_adelanto", monto: 109,
        ship: (u: string) => ({ zona: "provincia", ciudad: "Arequipa", adelanto: 20, saldo: 89, adelanto_comprobante: u, adelanto_monto_leido: "20", adelanto_metodo: "Interbank",
          adelanto_operacion: "55667788", adelanto_revisar: "el comprobante dice que el dinero fue a «Percy Flores N.», revísalo" }),
        datos: { monto_leido: 20, monto_esperado: 20, operacion: "55667788", motivo: "el comprobante dice que el dinero fue a «Percy Flores N.», revísalo" } },
      { k: "saldo", nombre: "DEMO · Físico provincia (saldo con clave)", tipo: "saldo_validar", estado: "en_agencia", monto: 109,
        ship: (u: string) => ({ zona: "provincia", ciudad: "Trujillo", adelanto: 20, saldo: 89, adelanto_validado: true, saldo_comprobante: u, saldo_monto_leido: "89",
          saldo_metodo: "BBVA", saldo_operacion: "99001122", saldo_revisar: "la fecha del comprobante no se leía bien", clave_recojo: "4821" }),
        datos: { monto_leido: 89, monto_esperado: 89, operacion: "99001122", motivo: "la fecha del comprobante no se leía bien" } },
      { k: "saldo", nombre: "DEMO · Físico provincia (saldo SIN clave)", tipo: "saldo_validar", estado: "en_agencia", monto: 109,
        ship: (u: string) => ({ zona: "provincia", ciudad: "Piura", adelanto: 20, saldo: 89, adelanto_validado: true, saldo_comprobante: u, saldo_monto_leido: "89",
          saldo_metodo: "Yape", saldo_operacion: "33445566", saldo_revisar: "el monto no se leía bien" }),
        datos: { monto_leido: 89, monto_esperado: 89, operacion: "33445566", motivo: "el monto no se leía bien" } },
      { k: "lima", nombre: "DEMO · Físico Lima (pagó antes de recibir)", tipo: "prepago_lima_validar", estado: "confirmado", monto: 69,
        ship: (u: string) => ({ zona: "lima", distrito: "Surco", pago_adelantado_por_validar: true, pago_adelantado_comprobante: u, pago_adelantado_monto: "69" }),
        datos: { monto_leido: 69, por_cobrar: 69, operacion: "77889900" } },
    ];
    const hechos: any[] = [];
    let i = 0;
    for (const c of casos) {
      i++;
      const url = await subir(String(img[c.k] ?? ""));
      const { data: ct } = await db.from("contacts").insert({ channel_id: channelId, wa_id: `PRUEBA-NOTIF-DEMO-${i}`, nombre: c.nombre, source: "sim",
        bot_activo: true, ultimo_mensaje_at: new Date().toISOString(), primera_interaccion: new Date().toISOString() }).select("id").single();
      const { data: o } = await db.from("orders").insert({ channel_id: channelId, contact_id: (ct as any).id, product_id: prod?.id ?? null,
        amount: c.monto, currency: "PEN", estado: c.estado, shipping: { ...c.ship(url), cliente: c.nombre } }).select("id").single();
      await registrarNotificacion(db, { channelId, contactId: (ct as any).id, orderId: (o as any).id, tipo: c.tipo, datos: { cliente: c.nombre, moneda: "S/", ...c.datos } });
      hechos.push({ caso: c.nombre, foto: !!url, order_id: (o as any).id });
    }
    return json({ ok: true, hechos });
  }

  // ── ventas-meta: {op: "estado" | "conectar" | "reenviar"} — lo mismo que el panel (channel-config), con el secreto. ──
  if (accion === "ventas-meta") {
    const channelId = String(body?.channel_id ?? "");
    const a = await autoriza(req, channelId);
    if (!a.ok) return json({ error: "forbidden" }, 403);
    const op = String(body?.op ?? "estado");
    if (op === "conectar") return json(await conectarVentasMeta(db, channelId, { forzar: !!body?.forzar }));
    if (op === "reenviar") return json(await reenviarVentasPendientes(db, channelId));
    if (op === "info") return json(await infoDataset(db, channelId));
    if (op === "conjuntos") {
      // Solo LECTURA: qué optimiza cada conjunto de anuncios activo y con qué dataset/píxel (promoted_object).
      const { getAdsToken } = await import("../_shared/db.ts");
      const t = await getAdsToken(db, channelId);
      const { data: accs } = await db.from("ad_accounts").select("account_id").eq("channel_id", channelId);
      const out: any[] = [];
      for (const a of (accs ?? []) as any[]) {
        const u = `https://graph.facebook.com/v25.0/${a.account_id}/adsets?fields=name,effective_status,optimization_goal,destination_type,promoted_object,campaign{name,objective}&effective_status=${encodeURIComponent('["ACTIVE"]')}&limit=50`;
        const r = await fetch(u, { headers: { Authorization: `Bearer ${t.token}` } });
        out.push({ cuenta: a.account_id, ...(await r.json()) });
      }
      return json(out);
    }
    return json(await estadoVentasMeta(db, channelId));
  }

  // ── probar: qué le hace cada freno de texto a unas frases (sin conversación). {casos: [{texto, li?}]} ──
  if (accion === "probar") {
    const channelId = String(body?.channel_id ?? "");
    const a = await autoriza(req, channelId);
    if (!a.ok) return json({ error: "forbidden" }, 403);
    const casos = Array.isArray(body?.casos) ? body.casos.slice(0, 50) : [];
    return json({ ok: true, resultados: casos.map((c: any) => ({ texto: String(c?.texto ?? ""), ...probarRetoques(String(c?.texto ?? ""), String(c?.li ?? "")) })) });
  }

  // ── guion: una conversación de prueba con pasos que el examen normal no puede dar (7-oct, ofertas de remarketing):
  //    {texto} = mensaje del cliente · {oferta: {texto, precio, version_id}} = el paso de la secuencia con oferta (graba
  //    oferta_activa como el scheduler y deja su mensaje en el chat) · {imagen_b64, mime} = el cliente manda esa imagen
  //    (un comprobante: se sube a storage y entra igual que por el webhook). Devuelve el chat y los eventos. ──
  if (accion === "guion") {
    const channelId = String(body?.channel_id ?? "");
    const a = await autoriza(req, channelId);
    if (!a.ok) return json({ error: "forbidden" }, 403);
    // `postventa`: prende el soporte post-venta SOLO en esta corrida (y el bot no se apaga al vender) — engine.forzarPostventa.
    forzarPostventa(!!body?.postventa);
    // `rx`: guarda el prompt ENTERO de cada turno en los eventos (ver qué le llega de verdad a la IA).
    forzarRxPrompt(!!body?.rx);
    try {
      // `notif`: wa_id PRUEBA-NOTIF-… → sus avisos SÍ entran a la campanita (para ver qué le llega al dueño).
      const contactId = await contactoDePrueba(channelId,
        `${body?.notif ? "PRUEBA-NOTIF-guion-" : "exam-guion-"}${String(body?.tag ?? "a").slice(0, 20)}`, "Prueba guion");
      await reiniciar(channelId, contactId);
      const tr: Array<{ c: string; b: string[] }> = [];
      for (const p of (Array.isArray(body?.pasos) ? body.pasos.slice(0, 12) : [])) {
        if (p?.oferta) {
          await db.from("contacts").update({ oferta_activa: { opcion_id: String(p.oferta.version_id), precio: Number(p.oferta.precio),
            // `vencida: true` = una oferta que ya caducó (el cliente vuelve días después pidiendo ese precio).
            vence: new Date(Date.now() + (p.oferta.vencida ? -24 : 48) * 3600_000).toISOString(), origen: "remarketing" } }).eq("id", contactId);
          await db.from("messages").insert({ channel_id: channelId, contact_id: contactId, direction: "out", type: "text",
            content: { text: String(p.oferta.texto ?? "") }, status: "delivered" });
          tr.push({ c: "[secuencia con oferta S/ " + p.oferta.precio + "]", b: [String(p.oferta.texto ?? "")] });
        } else if (p?.prueba_ofrecida) {
          // {prueba_ofrecida:true, texto} = un paso del remarketing le ofreció la prueba gratis de la micro app.
          await db.from("contacts").update({ prueba_ofrecida_at: new Date().toISOString() }).eq("id", contactId);
          await db.from("messages").insert({ channel_id: channelId, contact_id: contactId, direction: "out", type: "text",
            content: { text: String(p.texto ?? "") }, status: "delivered" });
          tr.push({ c: "[remarketing: ofrece la prueba gratis]", b: [String(p.texto ?? "")] });
        } else if (typeof p?.rechazar === "string") {
          // {rechazar: "motivo"} = el dueño rechaza el pago parqueado desde el panel con «Que el bot le pida otro» (order-update).
          const t0 = new Date().toISOString();
          const ok = await rejectDigitalPending(db, channelId, contactId, p.rechazar);
          const { data: out } = await db.from("messages").select("content, type").eq("contact_id", contactId)
            .eq("direction", "out").gt("ts", t0).order("ts", { ascending: true }).limit(10);
          tr.push({ c: `[rechazo del panel${ok ? "" : " — NO había pago esperando"}: ${p.rechazar}]`, b: ((out ?? []) as any[]).map((o) => String(o?.content?.text ?? `[${o?.type}]`)) });
        } else if (p?.imagen_b64) {
          const mime = String(p.mime ?? "image/png");
          const bytes = Uint8Array.from(atob(String(p.imagen_b64)), (ch) => ch.charCodeAt(0));
          const path = `examen/${channelId}/${crypto.randomUUID()}.${mime.includes("jpeg") ? "jpg" : "png"}`;
          const up = await db.storage.from("media").upload(path, bytes, { contentType: mime, upsert: false });
          if (up.error) throw new Error("storage: " + up.error.message);
          const url = db.storage.from("media").getPublicUrl(path).data.publicUrl;
          await db.from("contacts").update({ last_input: "[image]", last_input_type: "image",
            ultimo_mensaje_at: new Date().toISOString(), ultimo_mensaje_cliente_at: new Date().toISOString() }).eq("id", contactId);
          const { data: m } = await db.from("messages").insert({ channel_id: channelId, contact_id: contactId, direction: "in", type: "image",
            content: { media_url: url, caption: "", mime }, status: "delivered" }).select("ts").single();
          const ts = String((m as any)?.ts ?? new Date().toISOString());
          await runEngine(db, channelId, contactId, { type: "message", text: "", msgType: "image", msgTs: ts, mediaRef: url } as any);
          const { data: out } = await db.from("messages").select("content, type").eq("contact_id", contactId)
            .eq("direction", "out").gt("ts", ts).order("ts", { ascending: true }).limit(20);
          tr.push({ c: "[imagen]", b: ((out ?? []) as any[]).map((o) => String(o?.content?.text ?? o?.content?.caption ?? `[${o?.type}]`)) });
        } else {
          tr.push({ c: String(p?.texto ?? ""), b: await turno(channelId, contactId, String(p?.texto ?? ""), p?.ad_id ? String(p.ad_id) : undefined, !!p?.rapido) });
        }
      }
      const { data: evs } = await db.from("contact_events").select("titulo, detalle").eq("contact_id", contactId).order("created_at");
      const { data: ords } = await db.from("orders").select("estado, amount, version_id, shipping").eq("contact_id", contactId);
      return json({ ok: true, contact_id: contactId, chat: tr, eventos: evs ?? [], pedidos: ords ?? [] });
    } catch (e) { return json({ error: String((e as any)?.message ?? e) }, 500); }
    finally { forzarPostventa(false); }
  }

  // ── retoques: un juez IA compara lo que escribió la IA con lo que salió tras los retoques del motor (evento 🔬),
  //    para saber qué recortes dañan respuestas buenas (7-oct). `channel_id` = el canal cuya clave paga el juez;
  //    los eventos son de todos los canales. ──
  if (accion === "retoques") {
    const channelId = String(body?.channel_id ?? "");
    if (!channelId) return json({ error: "falta channel_id" }, 400);
    const a = await autoriza(req, channelId);
    if (!a.ok) return json({ error: "forbidden" }, 403);
    try {
      return json({ ok: true, ...(await juzgarRetoques(channelId, Number(body?.dias ?? 7), Number(body?.offset ?? 0),
        Math.min(60, Number(body?.limite ?? 40)), String(body?.desde ?? ""))) });
    } catch (e) { return json({ error: String((e as any)?.message ?? e) }, 500); }
  }

  // ── iniciar / listar: por canal ──
  if (accion === "iniciar" || accion === "listar") {
    const channelId = String(body?.channel_id ?? "");
    if (!channelId) return json({ error: "falta channel_id" }, 400);
    const a = await autoriza(req, channelId);
    if (!a.ok) return json({ error: "forbidden" }, 403);
    if (accion === "listar") {
      const { data: ex } = await db.from("examenes").select("id, etiqueta, modelo, motor_v2, bateria, total, created_at")
        .eq("channel_id", channelId).order("created_at", { ascending: false }).limit(20);
      const ids = ((ex ?? []) as any[]).map((e) => e.id);
      const { data: cs } = ids.length
        ? await db.from("examen_conversaciones").select("examen_id, estado, graves, leves").in("examen_id", ids)
        : { data: [] as any[] };
      const out = ((ex ?? []) as any[]).map((e) => {
        const mias = ((cs ?? []) as any[]).filter((c) => c.examen_id === e.id);
        const juzg = mias.filter((c) => c.estado === "juzgada");
        return { ...e, juzgadas: juzg.length, graves: juzg.reduce((s, c) => s + (c.graves ?? 0), 0),
          leves: juzg.reduce((s, c) => s + (c.leves ?? 0), 0), con_grave: juzg.filter((c) => (c.graves ?? 0) > 0).length,
          errores: mias.filter((c) => c.estado === "error").length };
      });
      return json({ ok: true, examenes: out });
    }
    const bat = BATERIAS[String(body?.bateria ?? "")] ?? BATERIA_ECOGUARD;
    const modelo = typeof body?.modelo === "string" && /^gpt-[\w.-]+$/.test(body.modelo) ? body.modelo : null;
    const { data: ex, error } = await db.from("examenes").insert({
      channel_id: channelId, etiqueta: String(body?.etiqueta ?? "").slice(0, 120) || null, modelo,
      total: bat.conversaciones.length, creado_por: a.uid ?? null, motor_v2: true, bateria: bat.id,
    }).select("id").single();
    if (error) return json({ error: error.message }, 500);
    const exId = (ex as any).id;
    await db.from("examen_conversaciones").insert(bat.conversaciones.map((c) => ({ examen_id: exId, conv: c.id, titulo: c.titulo })));
    return json({ ok: true, examen_id: exId, bateria: bat.id, conversaciones: bat.conversaciones.map((c) => ({ conv: c.id, titulo: c.titulo })) });
  }

  // ── el resto: por examen ──
  const examenId = String(body?.examen_id ?? "");
  const { data: examen } = await db.from("examenes").select("*").eq("id", examenId).maybeSingle();
  if (!examen) return json({ error: "examen no encontrado" }, 404);
  const a = await autoriza(req, (examen as any).channel_id);
  if (!a.ok) return json({ error: "forbidden" }, 403);
  if (!BATERIAS[(examen as any).bateria ?? ""]) (examen as any).bateria = BATERIA_ECOGUARD.id;   // las corridas viejas no la guardaban

  if (accion === "ver") {
    const { data: cs } = await db.from("examen_conversaciones").select("*").eq("examen_id", examenId).order("conv");
    return json({ ok: true, examen, conversaciones: cs ?? [] });
  }

  const convId = String(body?.conv ?? "");
  const conv = convDe((examen as any).bateria, convId);
  if (!conv) return json({ error: "conversación no encontrada" }, 404);
  const { data: fila } = await db.from("examen_conversaciones").select("*").eq("examen_id", examenId).eq("conv", convId).maybeSingle();
  if (!fila) return json({ error: "conversación fuera de este examen" }, 404);

  // 🧠 (3-dic) Etiqueta «v3…» = la conversación la responde el CEREBRO NUEVO (vendedor/cerebro.ts), no el motor: ficha
  // en memoria, acciones simuladas y nada se escribe en contactos ni pedidos. El turno 1 (la bienvenida fija del dueño)
  // se copia de la última «línea base» de esta batería, para comparar los dos bots con el mismo saludo.
  if (accion === "correr" && /^v3/i.test(String((examen as any).etiqueta ?? ""))) {
    try {
      const tr = await correrV3(examen as any, conv);
      await db.from("examen_conversaciones").update({ transcript: tr, estado: "corrida", updated_at: new Date().toISOString() })
        .eq("examen_id", examenId).eq("conv", convId);
      return json({ ok: true, pendiente: false, turnos: tr.length, total: conv.turnos.length });
    } catch (e) {
      await db.from("examen_conversaciones").update({ estado: "error", error: String(e).slice(0, 500), updated_at: new Date().toISOString() })
        .eq("examen_id", examenId).eq("conv", convId);
      return json({ error: "cerebro_error", detalle: String(e).slice(0, 300) }, 500);
    }
  }

  if (accion === "correr") {
    const t0 = Date.now();
    const channelId = (examen as any).channel_id as string;
    forzarModeloVenta((examen as any).modelo ?? null);
    // 🔬 Etiqueta «rx…» = guardar el prompt ENTERO de cada turno (medir la caché). Correr de a UNA conversación.
    forzarRxPrompt(/^rx/i.test(String((examen as any).etiqueta ?? "")));
    const tr: Array<{ c: string; b: string[] }> = Array.isArray((fila as any).transcript) ? (fila as any).transcript : [];
    try {
      // Un wa_id por examen y conversación: dos corridas a la vez no se pisan el contacto.
      const waId = `exam-${examenId.slice(0, 8)}-${convId}`;
      const contactId = await contactoDePrueba(channelId, waId, (conv as any).perfil);
      if (!tr.length) await reiniciar(channelId, contactId);
      let hechos = 0;
      for (let i = tr.length; i < conv.turnos.length; i++) {
        if (hechos > 0 && Date.now() - t0 > PRESUPUESTO_MS) break;   // al menos un turno por llamada
        hechos++;
        const b = await turno(channelId, contactId, conv.turnos[i]);
        tr.push({ c: conv.turnos[i], b });
        await db.from("examen_conversaciones").update({ transcript: tr, updated_at: new Date().toISOString() })
          .eq("examen_id", examenId).eq("conv", convId);
      }
      const listo = tr.length >= conv.turnos.length;
      if (listo) await db.from("examen_conversaciones").update({ estado: "corrida", updated_at: new Date().toISOString() })
        .eq("examen_id", examenId).eq("conv", convId);
      return json({ ok: true, pendiente: !listo, turnos: tr.length, total: conv.turnos.length });
    } catch (e) {
      await db.from("examen_conversaciones").update({ estado: "error", error: String(e).slice(0, 500), updated_at: new Date().toISOString() })
        .eq("examen_id", examenId).eq("conv", convId);
      return json({ error: "engine_error", detalle: String(e).slice(0, 300) }, 500);
    } finally {
      forzarModeloVenta(null);
      forzarRxPrompt(false);
    }
  }

  if (accion === "juzgar") {
    const tr = (fila as any).transcript;
    if (!Array.isArray(tr) || tr.length < conv.turnos.length) return json({ error: "la conversación todavía no terminó" }, 409);
    try {
      const r = await juzgar(examen, conv, tr, typeof body?.juez === "string" ? body.juez : undefined);
      await db.from("examen_conversaciones").update({ estado: "juzgada", juicio: r.juicio, graves: r.graves, leves: r.leves, error: null, updated_at: new Date().toISOString() })
        .eq("examen_id", examenId).eq("conv", convId);
      return json({ ok: true, graves: r.graves, leves: r.leves });
    } catch (e) {
      return json({ error: "juez_error", detalle: String(e).slice(0, 300) }, 500);
    }
  }

  return json({ error: "accion desconocida" }, 400);
});
