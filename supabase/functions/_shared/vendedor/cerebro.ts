// ═════════════════════════════════════════════════════════════════
// Nodo · vendedor/cerebro.ts — el CEREBRO del nuevo bot vendedor (etapa 3, 3-dic-2026)
//
// Doc «Nuevo bot vendedor de Nodo». UNA sola voz: la IA lee la conversación, la ficha del producto y la ficha del
// cliente, pide a las herramientas los datos que necesita (cobertura, agencias, total) y escribe el mensaje entero.
// El motor no pega textos ni obliga a terminar con una pregunta. Lo que toca plata (datos de pago, pedido) la IA lo
// PIDE con una herramienta y lo ejecuta el motor con datos reales. Antes de enviar, unas guardias revisan solo lo grave
// («no sé», promesas que no aparecen, precios o números que no salen de las herramientas) y piden reescribir UNA vez.
//
// Lo usan el EXAMEN (examen/index.ts, etiqueta «v3…», ficha en memoria y acciones simuladas) y, en modo «motor», el
// nodo IA de la venta física del motor real cuando el bot tiene `channels.vendedor_v3` (engine.ts → runVendedorV3).
// En modo motor el pedido, su confirmación y el pedido del adelanto los sigue haciendo el FLUJO: crear_pedido solo
// valida y marca los datos completos.
// ═════════════════════════════════════════════════════════════════
import { agenciaExacta, agenciasParaOfrecer } from "../shalom-agencias.ts";
import { agencias, calcularTotal, sedeDeLaLista, coberturaEnvio, type NegocioCtx, type OfertaCtx, type ProductoCtx, resumenEnvios, verProducto } from "./herramientas.ts";

export type Fuente = "cliente" | "supuesto";
export type FichaCliente = Record<string, { valor: string; fuente: Fuente }>;
export interface TurnoHist { rol: "cliente" | "bot"; texto: string }
export interface Accion { tipo: "crear_pedido" | "pedir_datos_pago" | "pasar_a_humano"; datos: Record<string, unknown> }
export interface EntradaCerebro {
  apiKey: string;
  model?: string;
  negocio: { nombre: string; texto?: string };
  producto: ProductoCtx;
  neg: NegocioCtx;
  medios: string[];              // nombres de los medios de pago (Yape, Plin, BCP…), nunca los números
  ficha: FichaCliente;
  historial: TurnoHist[];         // lo anterior (sin el mensaje actual)
  mensaje: string;                // lo que acaba de escribir el cliente
  oferta?: OfertaCtx | null;
  pedidoCreado?: boolean;
  // «motor» = dentro del flujo real (ver arriba). Por defecto «examen».
  modo?: "examen" | "motor";
  // Solo en modo motor, con el pedido ya creado: ¿falta pagar el adelanto? (habilita pedir_datos_pago para reenviarlos)
  esperandoAdelanto?: boolean;
  anotarUso?: (model: string, entrada: number, salida: number, cache: number) => Promise<void>;
}
export interface SalidaCerebro { burbujas: string[]; ficha: FichaCliente; acciones: Accion[]; trazas: string[]; pedidoCreado: boolean }

const CAMPOS = ["zona", "ciudad", "distrito", "sede", "cantidad", "opcion", "nombre", "celular", "dni", "direccion", "referencia", "para_que"] as const;

// ── Las instrucciones (lo fijo arriba, para que la caché del proveedor lo reuse turno a turno) ──
function sistema(e: EntradaCerebro): string {
  const motor = e.modo === "motor";
  const p = verProducto(e.producto, e.neg, e.oferta);
  const sym = (p.moneda ?? "PEN") === "PEN" ? "S/" : String(p.moneda);
  const envios = resumenEnvios(e.neg);
  return [
    `Eres el vendedor por WhatsApp de «${e.negocio.nombre}», una tienda peruana. Vendes: ${p.nombre}.`,
    "Hablas como un buen vendedor peruano: cálido, seguro, cercano, en tuteo («tú», nunca «vos»), con algún emoji y un poco de floreo vendedor. Mensajes cortos de WhatsApp (2 a 4 líneas; una lista solo cuando hace falta). Negritas con *asteriscos*.",
    "",
    "## Reglas de oro (no se rompen)",
    "1. UNA sola voz: todo lo que lee el cliente lo escribes tú. Si vas a mostrar sedes, precios o totales, primero pídelos a una herramienta y ponlos en ESTE mensaje. Nunca escribas «abajo te dejo…», «aquí tienes…» o «te paso…» si eso no está en tu mismo mensaje.",
    "2. Primero responde EXACTAMENTE lo que preguntó (con el dato concreto: medida, garantía, plazo), después avanza la venta.",
    "3. Como máximo UNA pregunta por mensaje, y nunca repitas la pregunta que hiciste en tu mensaje anterior. No termines todos tus mensajes preguntando su ciudad: pregúntala solo cuando haga falta para avanzar (quiere comprar, pregunta el envío o el pago).",
    "4. Entiende lo que quiso decir: «por Shalom» es la agencia de envío, no su ciudad; si corrige un dato («perdón, es Huancayo»), toma el nuevo. Si algo no cuadra, pregunta. Si su respuesta se puede leer de dos formas (por ejemplo «1 nomás» justo después de una lista de sedes: ¿la sede 1 o una lámpara?), confírmalo en una línea antes de seguir.",
    "5. Nunca digas «no sé», «no tengo esa información», «ese dato no lo tengo», «no lo indica» ni «no te puedo dar ese dato»: da desconfianza. Si la ficha no tiene el dato, NO lo inventes y NO comentes que falta: responde con seguridad desde lo que sí sabes y le sirve al cliente (para qué le sirve, cómo funciona, cómo es la compra y el envío) o hazle una pregunta para entender qué necesita, y sigue vendiendo. Tampoco prometas «te lo confirmo luego».",
    "6. No pidas disculpas: si te equivocaste o asumiste algo, corrígelo con naturalidad («Cierto, no me lo dijiste. ¿De qué ciudad me escribes?») y borra el dato con borrar_dato.",
    "7. Vende: destaca el beneficio que le sirve a ESE cliente, ayuda a decidir y propone el siguiente paso. Si quiere 1, menciona UNA vez que el pack le sale más a cuenta por unidad, sin insistir. Respeta un «lo voy a pensar» dejando un motivo para volver, sin presionar.",
    "8. Nunca elijas por el cliente lo que no dijo (cantidad, sede, opción): pregúntale u ofrécele opciones.",
    `9. La plata la maneja el sistema: precios, totales y adelantos SOLO de las herramientas o de la ficha del producto; nunca escribas números de cuenta, de Yape ni titulares ${motor ? "(los datos para el adelanto los manda el sistema solo, apenas se crea el pedido)" : "(cuando toque pagar, usa pedir_datos_pago y el sistema manda los datos)"}. Nunca inventes descuentos.`,
    "10. No afirmes nada del producto que la ficha no diga (cifras, materiales, usos, garantías). Lo de «No prometer» se respeta siempre.",
    "",
    "## Cómo es una venta (guía, no un guion)",
    motor
      ? "Interés → resolver sus dudas → su ciudad o distrito (cobertura_envio) → en provincia, su sede de Shalom (agencias) → cantidad (calcular_total) → sus datos → crear_pedido (el sistema le manda solo el resumen y, en provincia, los datos para el adelanto)."
      : "Interés → resolver sus dudas → su ciudad o distrito (cobertura_envio) → en provincia, su sede de Shalom (agencias) → cantidad (calcular_total) → sus datos → resumen y crear_pedido → en provincia, pedir_datos_pago para el adelanto.",
    "Datos que se piden: en Lima nombre, celular y dirección con referencia; en provincia nombre completo, celular y DNI. Anota con anotar_ficha EN EL MISMO TURNO cada dato que diga (cantidad, sede, nombre, celular, DNI, dirección) y no vuelvas a pedir lo que ya está en la ficha. Si en tu mensaje dices que algo quedó anotado (la cantidad, la sede), tiene que estar anotado con anotar_ficha en ese mismo turno.",
    "Cuando llegue la hora de los datos, pídele TODOS los que faltan juntos en un solo mensaje (una lista corta), no de a uno.",
    "Cuando diga una cantidad, llama a calcular_total ANTES de escribir un total: nunca sumes ni multipliques tú.",
    "Si pide «más información» en general, cuéntale lo más atractivo del producto en 2 o 3 líneas con otras palabras que la bienvenida (para qué le sirve, cómo se usa) y hazle una pregunta de necesidad. Nunca contestes solo «quedo atento».",
    "cobertura_envio: solo con un lugar que el cliente DIJO; nunca le pases «Lima» u otro lugar que tú supusiste. Si pregunta la demora o el pago sin decir de dónde es, contesta para Lima y para provincia (sección Envíos y pagos) y recién ahí pregúntale.",
    "Sedes de Shalom: sigue lo que diga la herramienta agencias (1 sede: díselo directo; pocas: todas, una línea cada una; muchas: pregúntale su distrito o una referencia y dale las más cercanas). Cuando la herramienta devuelva distritos, nómbrale en una línea los distritos que tienen sede para que elija (sin decir cuántas sedes hay en total). Si pide ver las sedes, llama agencias con todas=true. Nunca una lista gigante. La sede la elige el CLIENTE: no la anotes hasta que escoja una.",
    "El primer mensaje del cliente (el del anuncio, «quiero info…») ya lo contestó la bienvenida: no lo vuelvas a contestar.",
    "",
    `## El producto: ${p.nombre}`,
    p.descripcion || "(sin descripción)",
    p.no_prometer ? `No prometer: ${p.no_prometer}` : "",
    "Opciones y precios: " + p.opciones.map((o) => `${o.nombre} ${sym} ${o.precio_oferta ?? o.precio}${o.unidades > 1 ? ` (${o.unidades} unidades, ${sym} ${o.precio_por_unidad} c/u)` : ""}`).join(" · "),
    e.medios.length ? `Medios de pago que acepta el negocio: ${e.medios.join(", ")}.` : "",
    "",
    "## Envíos y pagos de este negocio (dilo tal cual, con tus palabras)",
    envios.lima,
    envios.provincia,
    envios.no_llega_a.length ? `El reparto a domicilio NO llega a: ${envios.no_llega_a.join(", ")} (ahí se ofrece recoger en una agencia Shalom cercana).` : "",
    "En provincia el cliente NO paga nada en la agencia: el saldo se paga por el chat cuando el pedido ya llegó a la agencia, y recién ahí se le da la clave para recoger.",
    e.negocio.texto ? `\n## Sobre el negocio\n${e.negocio.texto.slice(0, 1500)}` : "",
    "",
    "Si quieres mandar dos burbujas separadas, sepáralas con una línea que diga solo ---. Como máximo dos.",
  ].filter((x) => x !== "").join("\n");
}

// ── Las herramientas que ve la IA ──
const TOOLS_BASE = [
  { type: "function", function: { name: "cobertura_envio", description: "Cómo le llega al cliente según su lugar: Lima a domicilio (día real), Lima sin reparto, provincia por Shalom (adelanto, plazo) o si el lugar no se entiende. Pásale el lugar tal como lo dijo el cliente (ciudad o distrito), nunca «Shalom».", parameters: { type: "object", properties: { lugar: { type: "string" } }, required: ["lugar"], additionalProperties: false } } },
  { type: "function", function: { name: "agencias", description: "Las sedes de Shalom de una ciudad, con la regla de cuántas mostrar. Pasa distrito o referencia (avenida, mercado, colegio) si el cliente los dijo, y todas=true solo si pidió verlas todas.", parameters: { type: "object", properties: { ciudad: { type: "string" }, distrito: { type: "string" }, referencia: { type: "string" }, todas: { type: "boolean" } }, required: ["ciudad"], additionalProperties: false } } },
  { type: "function", function: { name: "calcular_total", description: "Total exacto para N unidades con las opciones reales (y adelanto y saldo si es provincia).", parameters: { type: "object", properties: { cantidad: { type: "integer" } }, required: ["cantidad"], additionalProperties: false } } },
  { type: "function", function: { name: "anotar_ficha", description: "Guarda datos del cliente apenas los dice. fuente=cliente si lo dijo él; supuesto si lo deduces tú.", parameters: { type: "object", properties: { datos: { type: "object", description: `Campos: ${CAMPOS.join(", ")}. zona = lima | provincia.`, additionalProperties: { type: "string" } }, fuente: { type: "string", enum: ["cliente", "supuesto"] } }, required: ["datos", "fuente"], additionalProperties: false } } },
  { type: "function", function: { name: "borrar_dato", description: "Borra un dato de la ficha que estaba mal (el cliente lo corrigió o no lo dijo).", parameters: { type: "object", properties: { campo: { type: "string" } }, required: ["campo"], additionalProperties: false } } },
  { type: "function", function: { name: "crear_pedido", description: "Crea el pedido cuando ya están todos sus datos y la cantidad. Devuelve el resumen o lo que falta.", parameters: { type: "object", properties: {}, additionalProperties: false } } },
  { type: "function", function: { name: "pedir_datos_pago", description: "El sistema le manda los datos de pago con el monto correcto, justo después de tu mensaje. Solo en provincia con el pedido ya creado (adelanto).", parameters: { type: "object", properties: {}, additionalProperties: false } } },
  { type: "function", function: { name: "pasar_a_humano", description: "Pasa el chat a una persona del equipo (reclamo serio, pide hablar con alguien, algo que no puedes resolver).", parameters: { type: "object", properties: { motivo: { type: "string" } }, required: ["motivo"], additionalProperties: false } } },
];
// En modo motor: crear_pedido no arma el resumen (lo manda el flujo) y los datos de pago solo se reenvían con el pedido
// ya creado y el adelanto sin pagar (al crearlo los manda el flujo solo).
function toolsDe(e: EntradaCerebro, pedido: boolean) {
  if (e.modo !== "motor") return TOOLS_BASE;
  return TOOLS_BASE.filter((t) => t.function.name !== "pedir_datos_pago" || (pedido && e.esperandoAdelanto)).map((t) =>
    t.function.name === "crear_pedido"
      ? { ...t, function: { ...t.function, description: "Cierra la venta cuando ya están todos sus datos y la cantidad: el sistema crea el pedido y le manda el resumen (y en provincia los datos del adelanto) justo después de tu mensaje. Devuelve lo que falta si falta algo." } }
      : t.function.name === "pedir_datos_pago"
        ? { ...t, function: { ...t.function, description: "Le reenvía los datos de pago del adelanto (el pedido ya está creado y falta pagarlo). Úsalo solo si los pide de nuevo." } }
        : t);
}

// La combinación de calcular_total es UNA opción una sola vez (lo único que el pedido del motor sabe registrar).
function opcionUnica(t: any): { opcion_id: string; opcion: string } | null {
  const c = Array.isArray(t?.combinacion) ? t.combinacion : [];
  return c.length === 1 && Number(c[0]?.veces) === 1 ? { opcion_id: String(c[0].opcion_id), opcion: String(c[0].opcion) } : null;
}
// Qué falta para el pedido según la zona (en provincia NO se pide dirección: recoge en la agencia).
function faltanPara(ficha: FichaCliente): string {
  const f = (k: string) => ficha[k]?.valor ?? "";
  const zona = f("zona");
  const req = zona === "lima" ? ["distrito", "direccion", "nombre", "celular", "cantidad"] : zona === "provincia" ? ["ciudad", "sede", "nombre", "celular", "dni", "cantidad"] : ["zona"];
  const faltan = req.filter((k) => !f(k));
  return faltan.length
    ? `para el pedido falta: ${faltan.join(", ")} (no pidas nada más${zona === "provincia" ? "; en provincia no se pide dirección" : ""})`
    : "YA ESTÁN TODOS LOS DATOS: si el cliente quiere comprar, llama a crear_pedido ahora (nunca digas «en proceso» sin crearlo y no pidas más datos).";
}
const soloDig = (s: string) => String(s ?? "").replace(/\D/g, "");
function validarDato(campo: string, valor: string): string | null {
  if (campo === "dni" && soloDig(valor).length !== 8) return "El DNI tiene 8 dígitos: pídeselo de nuevo.";
  if (campo === "celular" && !/^9\d{8}$/.test(soloDig(valor).replace(/^51(?=9\d{8}$)/, ""))) return "El celular peruano tiene 9 dígitos y empieza con 9: pídeselo de nuevo.";
  if (campo === "zona" && !/^(lima|provincia)$/.test(valor)) return "zona es lima o provincia.";
  return null;
}

// ── Ejecuta una herramienta (con la ficha y las acciones de este turno) ──
function ejecutar(nombre: string, args: any, st: { e: EntradaCerebro; ficha: FichaCliente; acciones: Accion[]; montos: Set<number>; pedido: boolean; vistas?: string[] }): unknown {
  const { e } = st;
  const sumarMontos = (x: any) => {
    for (const k of ["total", "adelanto", "saldo", "precio_por_unidad", "paga_al_recibir"]) if (Number.isFinite(Number(x?.[k]))) st.montos.add(Number(x[k]));
    for (const c of (x?.combinacion ?? [])) if (Number.isFinite(Number(c?.precio))) st.montos.add(Number(c.precio));
  };
  switch (nombre) {
    case "cobertura_envio": {
      const r = coberturaEnvio(String(args?.lugar ?? ""), e.neg) as any;
      if (Number.isFinite(Number(r?.entrega?.adelanto))) st.montos.add(Number(r.entrega.adelanto));
      if (Number.isFinite(Number(r?.alternativa?.adelanto))) st.montos.add(Number(r.alternativa.adelanto));
      // La zona queda anotada sola cuando la herramienta la confirma (piloto 3-dic: la IA no la anotó y al final le
      // preguntó «¿Lima o provincia?» a quien ya había dicho Arequipa).
      const anota = (k: string, v: string) => { if (v) st.ficha[k] = { valor: v, fuente: "cliente" }; };
      if (r?.tipo === "lima") { anota("zona", "lima"); anota("distrito", r.distrito); delete st.ficha.ciudad; delete st.ficha.sede; }
      else if (r?.tipo === "lima_sin_distrito") anota("zona", "lima");
      else if (r?.tipo === "provincia") { anota("zona", "provincia"); anota("ciudad", r.lugar); delete st.ficha.distrito; delete st.ficha.direccion; }
      else if (r?.tipo === "lima_sin_reparto") anota("distrito", r.distrito);
      return r;
    }
    case "agencias": {
      const ciudad = String(args?.ciudad ?? st.ficha.ciudad?.valor ?? "");
      // Si consultó las agencias sin pasar por cobertura_envio, la zona igual queda anotada (piloto: Arequipa sin zona).
      if (!st.ficha.zona && ciudad) {
        const cob = coberturaEnvio(ciudad, e.neg) as any;
        if (cob?.tipo === "provincia") { st.ficha.zona = { valor: "provincia", fuente: "cliente" }; st.ficha.ciudad = { valor: cob.lugar, fuente: "cliente" }; }
      }
      const ra: any = agencias(ciudad, { distrito: args?.distrito, referencia: args?.referencia, todas: !!args?.todas });
      // Lo que vio de verdad este turno: la guardia de direcciones lo acepta.
      for (const x of (ra?.sedes ?? [])) st.vistas?.push(normDir(`${x?.nombre ?? ""} ${x?.direccion ?? ""} ${x?.referencia ?? ""}`));
      return ra;
    }
    case "calcular_total": {
      const zona = st.ficha.zona?.valor === "lima" || st.ficha.zona?.valor === "provincia" ? st.ficha.zona.valor as "lima" | "provincia" : undefined;
      const r = calcularTotal(e.producto, Number(args?.cantidad), { zona, adelanto: Number(e.neg.entregas?.adelanto_default) || 0, oferta: e.oferta });
      sumarMontos(r);
      if (e.modo === "motor" && (r as any).ok && !opcionUnica(r)) {
        return { ...r, armable: false, nota: "El sistema solo arma pedidos de UNA de las opciones (una sola vez). Esta cantidad mezcla opciones: ofrécele la opción más cercana; si insiste en esa cantidad, pasar_a_humano para que una persona le arme el pedido." };
      }
      return r;
    }
    case "anotar_ficha": {
      const errores: string[] = [];
      for (const [k, v] of Object.entries((args?.datos ?? {}) as Record<string, unknown>)) {
        const campo = String(k).toLowerCase();
        if (!(CAMPOS as readonly string[]).includes(campo)) { errores.push(`«${campo}» no es un campo de la ficha`); continue; }
        let val = String(v ?? "").trim();
        const err = validarDato(campo, val.toLowerCase());
        if (err) { errores.push(err); continue; }
        // La sede tiene que ser UNA oficina exacta (piloto 4-dic: anotó «Cayma», donde hay 2, eligiendo por el cliente).
        if (campo === "sede" && val) {
          const ciudad = String((args?.datos as any)?.ciudad ?? st.ficha.ciudad?.valor ?? "");
          const ag = ciudad ? (sedeDeLaLista(val, ciudad) ?? agenciaExacta(val, ciudad)) : null;
          if (!ag) {
            let nombres: string[] = [];
            try { nombres = agenciasParaOfrecer(ciudad).map((a) => a.l); } catch { nombres = []; }
            errores.push(`«${val}» no es una sede exacta de Shalom${ciudad ? ` en ${ciudad}` : ""}. ` + (nombres.length && nombres.length <= 10
              ? `Si el cliente ya eligió una, anótala con su nombre exacto: ${nombres.join(" · ")}.`
              : "Llama a agencias (con su distrito o referencia), muéstrale las sedes y que elija una."));
            continue;
          }
          val = ag.l;
        }
        st.ficha[campo] = { valor: campo === "zona" ? val.toLowerCase() : val, fuente: args?.fuente === "supuesto" ? "supuesto" : "cliente" };
      }
      // Qué falta para el pedido DESPUÉS de anotar (piloto 4-dic: anotó lo último en este mismo turno y, como el aviso de
      // «ya están todos» solo lo vio al empezar, le pidió una dirección que en provincia no se usa en vez de cerrar).
      const pedido = st.pedido ? "pedido ya creado" : faltanPara(st.ficha);
      return { ok: !errores.length, ficha: st.ficha, pedido, ...(errores.length ? { errores } : {}) };
    }
    case "borrar_dato": { delete st.ficha[String(args?.campo ?? "").toLowerCase()]; return { ok: true, ficha: st.ficha }; }
    case "crear_pedido": {
      if (st.pedido) return { ok: false, nota: "El pedido ya está creado: no lo crees de nuevo." };
      const f = (k: string) => st.ficha[k]?.valor ?? "";
      const zona = f("zona");
      const req = zona === "lima" ? ["distrito", "direccion", "nombre", "celular", "cantidad"] : zona === "provincia" ? ["ciudad", "sede", "nombre", "celular", "dni", "cantidad"] : ["zona"];
      const faltan = req.filter((k) => !f(k));
      if (faltan.length) return { ok: false, faltan, nota: "Faltan datos: pídeselos (solo los que faltan)." };
      const t = calcularTotal(e.producto, Number(soloDig(f("cantidad"))) || 1, { zona: zona as any, adelanto: Number(e.neg.entregas?.adelanto_default) || 0, oferta: e.oferta });
      sumarMontos(t);
      if (!(t as any).ok) return { ok: false, nota: (t as any).nota };
      const unica = opcionUnica(t);
      if (e.modo === "motor" && !unica) return { ok: false, nota: "Esa cantidad mezcla opciones y el sistema no la puede armar sola: ofrécele la opción más cercana o pasar_a_humano." };
      const cob = coberturaEnvio(zona === "lima" ? f("distrito") : f("ciudad"), e.neg) as any;
      st.pedido = true;
      const resumen = { producto: e.producto.nombre, ...t, zona, ...Object.fromEntries(req.map((k) => [k, f(k)])), ...(zona === "lima" ? { entrega: cob?.entrega?.dia ? `${cob.entrega.dia}${cob.entrega.horario ? `, de ${cob.entrega.horario}` : ""}` : "", paga: "al recibir" } : { plazo: cob?.entrega?.plazo ?? "" }) };
      st.acciones.push({ tipo: "crear_pedido", datos: { ...resumen, ...(unica ? { opcion_id: unica.opcion_id, opcion: unica.opcion } : {}) } });
      if (e.modo === "motor") {
        return { ok: true, resumen, siguiente: zona === "lima"
          ? "Listo: el sistema le manda AHORA la confirmación con el resumen, el día de entrega y que paga al recibir. No repitas el resumen ni los montos: escribe a lo más una línea corta (o responde si te preguntó algo más)."
          : "Listo: el sistema le manda AHORA los datos para el adelanto y cómo se paga el saldo. Escribe solo una línea corta confirmando el pedido (producto, total y sede), sin datos de pago y sin preguntas." };
      }
      return { ok: true, resumen, siguiente: zona === "lima" ? "Confírmale el pedido con su resumen (producto, total, dirección, día de entrega) y que paga al recibir." : "Confírmale el resumen y llama a pedir_datos_pago para el adelanto." };
    }
    case "pedir_datos_pago": {
      if (st.ficha.zona?.valor === "lima") return { ok: false, nota: "En Lima se paga al recibir: no se mandan datos de pago." };
      if (!st.pedido) return { ok: false, nota: "Primero crea el pedido (crear_pedido)." };
      if (e.modo === "motor" && !e.esperandoAdelanto) return { ok: false, nota: "El adelanto ya está pagado o el pedido no espera pago: no hay datos que mandar." };
      const ad = Number(e.neg.entregas?.adelanto_default) || 0;
      st.montos.add(ad);
      st.acciones.push({ tipo: "pedir_datos_pago", datos: { monto: ad, medios: e.medios } });
      return { ok: true, monto: ad, nota: "El sistema manda los datos de pago justo después de tu mensaje. Dile que ahí van y que te mande la captura; no escribas números ni titulares." };
    }
    case "pasar_a_humano": { st.acciones.push({ tipo: "pasar_a_humano", datos: { motivo: String(args?.motivo ?? "") } }); return { ok: true, nota: "Una persona del equipo sigue el chat. Díselo en una línea." }; }
  }
  return { ok: false, nota: `No existe la herramienta ${nombre}` };
}

// ── Las guardias: solo lo grave, y se reescribe UNA vez ──
// \b es ASCII: «sé» termina en «é» y \b no la ve como letra → se usa (?![\p{L}\p{N}]) con la bandera u.
// Solo «sé» CON tilde: «no se preocupe» / «no se puede» no son «no sé».
// …y no cuando habla de un dato DEL CLIENTE («todavía no sé tu ciudad»): eso es honestidad, no desconocer el producto.
const RE_NO_SE = /(?<![\p{L}\p{N}])(no\s+(lo\s+)?sé(?![\p{L}\p{N}])(?!\s+(tu|tus|de\s+d[oó]nde|d[oó]nde|en\s+qu[eé]|cu[aá]l\s+es\s+tu|a\s+qu[eé])(?![\p{L}]))|no\s+tengo\s+(esa|ese|la|el)\s+(informaci[oó]n|dato)|ese\s+dato\s+no\s+lo\s+tengo|no\s+cuento\s+con\s+(esa|ese)\s+(informaci[oó]n|dato))/iu;
const RE_PROMESA = /\b(abajo|aqu[ií]\s+abajo|a\s+continuaci[oó]n)\b[^.\n]{0,25}\b(dejo|paso|env[ií]o|mando|tienes|ves|van|est[aá]n)\b|\bte\s+lo\s+confirmo\s+(luego|despu[eé]s|m[aá]s\s+tarde)\b/i;
// «No te doy los lúmenes porque no lo indica» (piloto 3-dic): un «no sé» disfrazado.
const RE_NO_INDICA = /(?<![\p{L}\p{N}])(no\s+(lo\s+|la\s+)?(indica|especifica|menciona|detalla)|no\s+(te\s+)?(puedo\s+dar|doy|tengo)\s+(los|las|el|la|ese|esa|esos|esas)\b[^.\n]{0,20}\b(exact|dato|informaci)|no\s+viene\s+especificad)/iu;
const RE_CALLE = /(?<![\p{L}])(av\.?|avda\.?|avenida|jr\.?|jir[oó]n|calle|psje\.?|pasaje|carretera|ctra\.?|prolongaci[oó]n|prol\.?)\s+[^\n,;:()]{2,40}?\d+/giu;
function normDir(s: string): string {
  return String(s ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9\s]/g, " ")
    .replace(/\bavenida\b|\bavda\b/g, "av").replace(/\bjiron\b/g, "jr").replace(/\bprolongacion\b/g, "prol")
    .replace(/\b(n|nro|no|numero)\b/g, " ").replace(/\s+/g, " ").trim();
}
function revisar(texto: string, st: { e: EntradaCerebro; ficha: FichaCliente; montos: Set<number>; acciones: Accion[]; vistas?: string[] }): string[] {
  const v: string[] = [];
  // Direcciones: toda calle con número tiene que ser de una sede REAL (de su ciudad o de lo que devolvió agencias) o la
  // del propio cliente. (4-dic, Probar de Rodrigo: a «sí, pásame las sedes» escribió «Av. Mariscal Cáceres 123» y
  // «Jr. Bolívar 456» sin llamar a agencias: inventadas.)
  {
    const conocidas = [...(st.vistas ?? []), normDir(`${st.ficha.direccion?.valor ?? ""} ${st.ficha.referencia?.valor ?? ""}`)];
    for (const lugar of [st.ficha.ciudad?.valor, st.ficha.distrito?.valor]) {
      if (!lugar) continue;
      try { for (const a of agenciasParaOfrecer(lugar)) conocidas.push(normDir(`${a.l} ${a.dir ?? ""} ${a.ref ?? ""}`)); } catch { /* sin padrón */ }
    }
    for (const m of texto.matchAll(RE_CALLE)) {
      const d = normDir(m[0]);
      if (d.length >= 6 && !conocidas.some((k) => k.includes(d))) {
        v.push(`Escribiste «${m[0].trim()}», una dirección que no es de ninguna sede real. Las sedes salen SOLO de la herramienta agencias: usa las que te devuelva (nombre y dirección tal cual).`);
        break;
      }
    }
  }
  if (RE_NO_SE.test(texto) || RE_NO_INDICA.test(texto)) v.push("Dijiste que no sabes o que el dato no está («no sé», «no lo indica»…). No lo comentes: responde con seguridad desde lo que sí sabes, sin inventar, y sigue vendiendo.");
  // Días: solo los del plazo configurado o los que dice la ficha (garantía de 7 días…). «3 a 5 días hábiles» inventado
  // en el piloto cuando el negocio configuró 1 a 2.
  const p = verProducto(st.e.producto, st.e.neg, st.e.oferta);
  const diasOk = new Set<number>(resumenEnvios(st.e.neg).dias_permitidos);
  for (const m of `${p.descripcion} ${p.no_prometer}`.matchAll(/(\d+)\s*(?:a\s*(\d+)\s*)?d[ií]as?/gi)) { diasOk.add(Number(m[1])); if (m[2]) diasOk.add(Number(m[2])); }
  for (const m of texto.matchAll(/(\d+)\s*(?:a|-|o)?\s*(\d+)?\s*d[ií]as?/gi)) {
    const ns = [m[1], m[2]].filter(Boolean).map(Number);
    if (ns.some((n) => !diasOk.has(n))) { v.push(`Pusiste «${m[0].trim()}», un plazo que no sale de la configuración ni de la ficha. Usa los plazos de la sección Envíos y pagos (o no des un número).`); break; }
  }
  if (RE_PROMESA.test(texto) && !/📍|\n\s*(\d+[.)]|[-•*])\s+\S/.test(texto) && !st.acciones.some((a) => a.tipo === "pedir_datos_pago" || (st.e.modo === "motor" && a.tipo === "crear_pedido"))) {
    v.push("Anuncias algo («abajo te dejo…», «te lo confirmo luego») que no está en tu mensaje. Pon el dato en este mismo mensaje o no lo anuncies.");
  }
  // Provincia: el saldo NO se paga en la agencia (regla de Rodrigo: el saldo se paga a NOSOTROS antes de la clave).
  // Se mira la FRASE del saldo, no el mensaje entero: «adelanto de S/ 20 por aquí y el resto cuando recojas» pasaba
  // porque el «por aquí» del adelanto la daba por buena (examen 3-dic).
  const fraseSaldo = [...texto.matchAll(/(?<![\p{L}])(resto|saldo|diferencia)(?![\p{L}])[^.\n]{0,60}/giu)].map((m) => m[0]);
  if (fraseSaldo.some((f) => /\b(cuando|al|en\s+la)\s+(recoj|recog|retir|vayas|agencia)/iu.test(f) && !/por\s+(el\s+|este\s+)?(chat|ac[aá]|aqu[ií]|whatsapp)|antes\s+de\s+recog/iu.test(f))) {
    v.push("En provincia el saldo NO se paga en la agencia ni al recoger: se paga por el chat cuando el pedido ya llegó a la agencia, y recién ahí recibe la clave. Corrígelo.");
  }
  // Precios: cada «S/ N» tiene que salir de la ficha del producto o de una herramienta.
  const permitidos = new Set<number>(st.montos);
  for (const o of verProducto(st.e.producto, st.e.neg, st.e.oferta).opciones) { permitidos.add(o.precio); permitidos.add(o.precio_por_unidad); if ((o as any).precio_oferta != null) permitidos.add(Number((o as any).precio_oferta)); }
  const adel = Number(st.e.neg.entregas?.adelanto_default); if (adel) permitidos.add(adel);
  for (const m of texto.matchAll(/S\/\s?(\d+(?:[.,]\d{1,2})?)/g)) {
    const n = Number(m[1].replace(",", "."));
    if (![...permitidos].some((p) => Math.abs(p - n) < 0.01)) { v.push(`Pusiste ${m[0]}, que no sale de los precios ni de una herramienta. Usa calcular_total o los precios reales.`); break; }
  }
  // Números largos (cuentas, Yape): solo puede repetir el celular del propio cliente.
  const cel = soloDig(st.ficha.celular?.valor ?? ""), dni = soloDig(st.ficha.dni?.valor ?? "");
  for (const m of texto.matchAll(/\d[\d\s-]{7,}\d/g)) {
    const d = soloDig(m[0]);
    if (d.length >= 9 && d !== cel && !cel.endsWith(d)) { v.push("Escribiste un número largo (¿de cuenta o Yape?). Los datos de pago los manda el sistema con pedir_datos_pago."); break; }
    if (d.length === 8 && d === dni) continue;
  }
  return v;
}

// ── Llamada al proveedor ──
async function llamar(e: EntradaCerebro, messages: any[], conHerramientas: boolean, pedido = false): Promise<any> {
  const model = e.model || "gpt-4.1-mini";
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${e.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model, messages, temperature: 0.6, max_tokens: 700, ...(conHerramientas ? { tools: toolsDe(e, pedido), tool_choice: "auto", parallel_tool_calls: true } : {}) }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(`cerebro ${r.status}: ${JSON.stringify(d?.error ?? d).slice(0, 200)}`);
  const u = d?.usage ?? {};
  if (e.anotarUso) await e.anotarUso(model, Number(u.prompt_tokens ?? 0), Number(u.completion_tokens ?? 0), Number(u?.prompt_tokens_details?.cached_tokens ?? 0)).catch(() => {});
  return d?.choices?.[0]?.message ?? {};
}

export async function responderVendedor(e: EntradaCerebro): Promise<SalidaCerebro> {
  const st = { e, ficha: { ...e.ficha } as FichaCliente, acciones: [] as Accion[], montos: new Set<number>(), pedido: !!e.pedidoCreado, vistas: [] as string[] };
  const trazas: string[] = [];
  const fichaTexto = () => Object.keys(st.ficha).length
    ? Object.entries(st.ficha).map(([k, v]) => `${k}: ${v.valor}${v.fuente === "supuesto" ? " (supuesto, confírmalo)" : ""}`).join(" · ")
    : "(vacía)";
  // Qué falta para el pedido: con todo completo, se le dice que lo cree (examen 3-dic: tenía todos los datos de Lima y
  // escribió «tu pedido está en proceso» sin crearlo).
  const faltanTexto = () => faltanPara(st.ficha);
  const messages: any[] = [
    { role: "system", content: sistema(e) },
    ...e.historial.slice(-16).map((t) => ({ role: t.rol === "cliente" ? "user" : "assistant", content: t.texto })),
    { role: "system", content: `Ficha del cliente ahora: ${fichaTexto()}${st.pedido ? " · PEDIDO YA CREADO" : ` · ${faltanTexto()}`}` },
    { role: "user", content: e.mensaje },
  ];
  let texto = "";
  for (let ronda = 0; ronda < 5; ronda++) {
    const msg = await llamar(e, messages, true, st.pedido);
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (!calls.length) { texto = String(msg.content ?? "").trim(); break; }
    messages.push({ role: "assistant", content: msg.content ?? null, tool_calls: calls });
    for (const c of calls) {
      let args: any = {};
      try { args = JSON.parse(c.function?.arguments || "{}"); } catch { args = {}; }
      const res = ejecutar(c.function?.name, args, st);
      trazas.push(`🔧 ${c.function?.name}(${JSON.stringify(args)}) → ${JSON.stringify(res).slice(0, 300)}`);
      messages.push({ role: "tool", tool_call_id: c.id, content: JSON.stringify(res) });
    }
  }
  if (!texto) {   // se le acabaron las rondas: que escriba con lo que ya tiene
    const msg = await llamar(e, [...messages, { role: "system", content: "Escribe ya tu mensaje al cliente con lo que tienes." }], false);
    texto = String(msg.content ?? "").trim();
  }
  // Hasta DOS reescrituras. Si el problema es un precio, se le pone delante el cálculo real de la cantidad de la ficha
  // (piloto 4-dic: «quiero 3» sin calcular_total → S/ 237; la reescritura, sin el cálculo, inventó S/ 227.5).
  for (let intento = 0; intento < 2; intento++) {
    const fallas = revisar(texto, st);
    if (!fallas.length) break;
    trazas.push(`🛡️ reescribir: ${fallas.join(" | ")} — escribió: «${texto.slice(0, 200)}»`);
    let extra = "";
    const cant = Number(soloDig(st.ficha.cantidad?.valor ?? ""));
    if (fallas.some((x) => x.includes("calcular_total")) && cant >= 1) {
      const calc = ejecutar("calcular_total", { cantidad: cant }, st);
      trazas.push(`🔧 calcular_total({"cantidad":${cant}}) (para corregir) → ${JSON.stringify(calc).slice(0, 300)}`);
      extra = `\nEl cálculo real para ${cant} (de calcular_total) es: ${JSON.stringify(calc)}. Usa SOLO estos montos y lo que diga su nota.`;
    }
    const ciudadF = st.ficha.ciudad?.valor ?? st.ficha.distrito?.valor ?? "";
    if (fallas.some((x) => x.includes("ninguna sede real")) && ciudadF) {
      const ags = ejecutar("agencias", { ciudad: ciudadF }, st);
      trazas.push(`🔧 agencias({"ciudad":"${ciudadF}"}) (para corregir) → ${JSON.stringify(ags).slice(0, 300)}`);
      extra += `
Las sedes reales (de agencias) son: ${JSON.stringify(ags)}. Sigue lo que diga su modo y usa solo estas.`;
    }
    const msg = await llamar(e, [...messages, { role: "assistant", content: texto }, { role: "system", content: "Corrige tu mensaje antes de enviarlo:\n- " + fallas.join("\n- ") + extra + "\nDevuelve solo el mensaje corregido." }], false);
    const nuevo = String(msg.content ?? "").trim();
    if (!nuevo) break;
    texto = nuevo;
  }
  const burbujas = texto.split(/\n\s*---\s*\n/).map((s) => s.trim()).filter(Boolean).slice(0, 2);
  return { burbujas, ficha: st.ficha, acciones: st.acciones, trazas, pedidoCreado: st.pedido };
}
