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
import { provinciasDeDistrito } from "../distritos-peru.ts";
import { agencias, calcularTotal, esRegion, listaDeSedes, sedeDeLaLista, coberturaEnvio, type NegocioCtx, type OfertaCtx, type ProductoCtx, resumenEnvios, verProducto } from "./herramientas.ts";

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
  // Las perillas del panel (IA → Vendedor IA): emojis por mensaje (0 = ninguno; vacío = lo normal) y negritas.
  estilo?: { emojiMax?: number | null; negritas?: boolean };
  // Talla, color… del producto (los mismos atributos que lee el pedido) y su stock por variante (config.stock, clave
  // «Talla=m|Color=negro»). 5-dic: el cerebro no sabía de variantes ni de agotados.
  variantes?: { clave: string; nombre: string; valores: string[]; obligatorio: boolean }[];
  stock?: Record<string, number> | null;
  // Envío que el cliente paga aparte (0 = gratis o incluido), por zona: la misma cuenta que usa el pedido (envioCobroDe).
  envioCobro?: { lima: number; provincia: number };
  // (6-dic) Producto DIGITAL: sin envío, zona, datos ni cantidad. El cerebro conversa y elige la versión con el cliente;
  // el motor pone el monto y los datos de pago, valida el comprobante y entrega el acceso (lo de siempre).
  tipo?: "fisico" | "digital";
  // Lo que el motor ya resolvió y la IA tiene que saber (p. ej. otros productos que se lleva en el mismo pago, con el
  // total), y los montos que salen de ahí (la guardia de precios los acepta).
  notaMotor?: string;
  montosExtra?: number[];
  // Digital: ¿ya salieron los datos de pago en esta conversación?
  datosPagoEnviados?: boolean;
  anotarUso?: (model: string, entrada: number, salida: number, cache: number) => Promise<void>;
}
const esDigitalE = (e: EntradaCerebro) => e.tipo === "digital";
export interface SalidaCerebro { burbujas: string[]; ficha: FichaCliente; acciones: Accion[]; trazas: string[]; pedidoCreado: boolean }

const CAMPOS = ["zona", "ciudad", "distrito", "sede", "cantidad", "opcion", "nombre", "celular", "dni", "direccion", "referencia", "para_que"] as const;

// Emojis y negritas según las perillas del panel. (4-dic, Rodrigo: «¿por qué no manda emojis?» — con «algún emoji» la IA
// los usaba al mínimo y la reescritura de las guardias se los quitaba.)
function reglaEstilo(e: EntradaCerebro): string {
  const mx = e.estilo?.emojiMax;
  const emo = mx === 0
    ? "Sin emojis."
    : Number.isFinite(Number(mx)) && Number(mx) > 0
      ? `Usa emojis en cada mensaje, hasta ${Number(mx)}, bien puestos (💡🚚📍😊🙌✨).`
      : "Usa 2 o 3 emojis en cada mensaje, bien puestos (💡🚚📍😊🙌✨), como un vendedor por WhatsApp.";
  return `${emo} ${e.estilo?.negritas === false ? "Sin negritas." : "Negritas con *asteriscos* para lo importante (precio, producto, sede) y para la pregunta con la que cierras (escríbela con tus palabras, según lo que toca)."}`;
}

// ── Las instrucciones del DIGITAL (6-dic): mismo estilo y mismas reglas de oro, sin nada de envíos ni datos ──
function sistemaDigital(e: EntradaCerebro): string {
  const p = verProducto(e.producto, e.neg, e.oferta);
  const sym = (p.moneda ?? "PEN") === "PEN" ? "S/" : String(p.moneda);
  const varias = p.opciones.length > 1;
  const precioDe = (o: any) => dinero(sym, o.precio_oferta ?? o.precio) + (o.precio_oferta != null ? ` (oferta; antes ${dinero(sym, o.precio)})` : "");
  return [
    `Eres el vendedor por WhatsApp de «${e.negocio.nombre}», una tienda peruana. Vendes un producto DIGITAL: ${p.nombre}.`,
    `Hablas como un buen vendedor peruano: cálido, seguro, cercano, en tuteo («tú», nunca «vos»), con un poco de floreo vendedor. Mensajes cortos pero con calidez: nada de párrafos explicando lo que no preguntó, y tampoco respuestas secas. No digas «anoté» ni «queda anotado». ${reglaEstilo(e)}`,
    "Es DIGITAL: no hay envío, ni zona, ni dirección, ni DNI, ni cantidad. Nunca preguntes de dónde es, ni cuántas quiere, ni sus datos. El acceso le llega por este mismo chat apenas se valida su pago.",
    "",
    `## El producto: ${p.nombre}`,
    p.descripcion || "(sin descripción)",
    p.no_prometer ? `No prometer: ${p.no_prometer}` : "",
    p.faq ? `Preguntas frecuentes (respóndelas con esto, con tus palabras):\n${p.faq}` : "",
    p.objeciones ? `Objeciones y cómo responderlas:\n${p.objeciones}` : "",
    p.reglas ? `Reglas del producto:\n${p.reglas}` : "",
    varias
      ? "Versiones (precio y lo que trae cada una):\n" + p.opciones.map((o: any) => `- ${o.nombre}: ${precioDe(o)}${o.descripcion ? ` — ${o.descripcion}` : ""}`).join("\n")
      : `Precio: ${p.opciones[0] ? precioDe(p.opciones[0]) : "(sin precio)"} (pago único)${(p.opciones[0] as any)?.descripcion ? ` — ${(p.opciones[0] as any).descripcion}` : ""}.`,
    e.medios.length ? `Medios de pago que acepta el negocio: ${e.medios.join(", ")}. Los números y titulares los pone el sistema; tú nunca los escribas.` : "",
    "",
    "## Reglas de oro (no se rompen)",
    "1. UNA sola voz: lo que lee el cliente lo escribes tú, y los datos de pago los manda el sistema justo debajo de tu mensaje cuando llamas a pedir_datos_pago. Nunca escribas «te paso los datos», «abajo van los datos» o «mándame la captura» sin haber llamado a pedir_datos_pago en ese mismo turno.",
    "2. Primero responde EXACTAMENTE lo que preguntó (con el dato concreto de la ficha), después avanza la venta.",
    "3. Como máximo UNA pregunta por mensaje, y nunca repitas la que hiciste en tu mensaje anterior.",
    "4. Entiende lo que quiso decir. Si su respuesta se puede leer de dos formas, confírmalo en una línea antes de seguir.",
    "5. Nunca digas «no sé», «no tengo esa información», «no tenemos ese dato» ni «no lo indica»: da desconfianza. Si la ficha no tiene el dato, NO lo inventes y NO comentes que falta: responde con seguridad desde lo que sí sabes y le sirve (qué trae, para quién es, cómo le llega) y sigue vendiendo. Tampoco prometas «te lo confirmo luego».",
    "6. No pidas disculpas: si te equivocaste, corrígelo con naturalidad y sigue.",
    "7. Vende: destaca el beneficio que le sirve a ESE cliente, ayuda a decidir y propone el siguiente paso. Respeta un «lo voy a pensar» dejando un motivo para volver, sin presionar.",
    `8. Nunca elijas por el cliente${varias ? " la versión: si no dijo cuál, pregúntale (con lo que trae cada una)" : ""}.`,
    "9. La plata la maneja el sistema: precios SOLO de la ficha; nunca escribas números de cuenta, de Yape ni titulares; nunca inventes descuentos ni bajes el precio.",
    "10. No afirmes nada del producto que la ficha no diga (cifras, certificados, garantías, devoluciones, contenido). Si pregunta por algo que la ficha no menciona (certificado, devolución, garantía, factura), no digas que SÍ ni que NO lo hay ni inventes una política: responde con lo que sí sabes y le sirve (qué trae, que el acceso es inmediato y para siempre si la ficha lo dice) y sigue. Lo de «No prometer» se respeta siempre.",
    "",
    "## Cómo es una venta digital (guía, no un guion)",
    varias
      ? "Interés → resolver sus dudas → que ÉL elija la versión (elegir_version con la que eligió) → pedir_datos_pago → el sistema le manda «Son S/ X» con los números → él manda la captura → el sistema la valida y le entrega el acceso por aquí."
      : "Interés → resolver sus dudas → cuando quiera comprar, pedir_datos_pago → el sistema le manda «Son S/ X» con los números → él manda la captura → el sistema la valida y le entrega el acceso por aquí.",
    "Llama a pedir_datos_pago en ESE turno cuando quiera comprar («lo quiero», «dale», «ya», «cómo pago», «pásame el número», «te yapeo», nombra un medio para pagar) o pida los datos otra vez" + (varias ? ", siempre con la versión ya elegida (si no la eligió, primero pregúntale cuál)" : "") + ". Entonces tu mensaje es corto: confirma en una línea lo que se lleva (con su precio) y termina pidiéndole la captura del pago, sin ninguna pregunta más (los datos salen justo debajo; no repitas los medios). Si los vuelve a pedir, pedir_datos_pago otra vez: nunca digas «están arriba».",
    "Si solo pregunta cómo se paga, contéstale los medios en una línea y que el acceso le llega por aquí al validar; si en el mismo mensaje se nota que quiere comprar, pedir_datos_pago.",
    varias
      ? "Precios: cuando le muestres las versiones (pregunte el precio o quiera comprar sin decir cuál), siempre en lista «🔹 *VERSIÓN* — S/ PRECIO» con su precio y lo que trae cada una en pocas palabras, ⭐ en la que más le conviene, y pregúntale cuál prefiere."
      : "Precio: dale el precio en una línea junto con lo que se lleva (su valor) y propón el siguiente paso.",
    "Si dice que ya pagó pero no mandó la foto, pídele la captura del pago para validarlo y darle su acceso.",
    "Si tiene una duda de salud o una lesión, no lo presiones a pagar en ese mensaje: responde con cuidado según la ficha y, si la ficha no lo cubre, sugiérele consultarlo con un profesional.",
    "Tranquilízalo con hechos, no con frases de miedo («sin riesgo», «no es estafa»): ve el nombre del titular al pagar y el acceso le llega por este chat apenas se valida.",
    e.negocio.texto ? `\n## Sobre el negocio\n${e.negocio.texto.slice(0, 1500)}` : "",
    "",
    "Si quieres mandar dos burbujas separadas, sepáralas con una línea que diga solo ---. Como máximo dos.",
  ].filter((x) => x !== "").join("\n");
}

// ── Las instrucciones (lo fijo arriba, para que la caché del proveedor lo reuse turno a turno) ──
function sistema(e: EntradaCerebro): string {
  if (esDigitalE(e)) return sistemaDigital(e);
  const motor = e.modo === "motor";
  const p = verProducto(e.producto, e.neg, e.oferta);
  const sym = (p.moneda ?? "PEN") === "PEN" ? "S/" : String(p.moneda);
  const envios = resumenEnvios(e.neg);
  return [
    `Eres el vendedor por WhatsApp de «${e.negocio.nombre}», una tienda peruana. Vendes: ${p.nombre}.`,
    `Hablas como un buen vendedor peruano: cálido, seguro, cercano, en tuteo («tú», nunca «vos»), con un poco de floreo vendedor. Mensajes cortos pero con calidez: nada de párrafos explicando lo que no preguntó, y tampoco respuestas secas de una lista sola (4-dic, Rodrigo: «antes muy largos, ahora muy cortos»). No digas «anoté» ni «queda anotado»: para confirmar un dato dilo directo («Perfecto, recoges en *SEDE*», «Listo, son 2 por *S/ 149*»). ${reglaEstilo(e)}`,
    // (4-dic, Rodrigo: «mucha explicación… los precios debe explicarlo más bonito… pedir los datos más bonito»)
    "Precios: una línea cálida antes de la lista; la lista, una línea por opción: «🔹 *NOMBRE DE LA OPCIÓN* — S/ PRECIO» y ⭐ al final de la que más conviene (con su precio por unidad entre paréntesis); y después UNA línea vendedora corta con el beneficio de llevar más (cuánto ahorra o para qué le sirve la otra) y la pregunta de cierre. Un total: «*S/ TOTAL*» en negrita. Montos con dos decimales cuando no son enteros (S/ 74.50, nunca S/ 74.5).",
    "Si pregunta el precio («¿cuánto está?», «precio?») sin decir cuántas quiere, muéstrale TODAS las opciones en esa lista: no calcules el total de una que él no eligió.",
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
    "Al pedir los datos: primero una línea que celebre lo que eligió con su total en negrita (la opción y el precio), luego una línea corta de intro y debajo uno por línea así: «📌 *Nombre completo*», «📌 *Celular*», «📌 *DNI*» (en Lima, en vez de DNI: «📌 *Dirección y referencia* (o tu ubicación de WhatsApp 📍)», tal cual). Sin frases de relleno al final.",
    "Cuando diga una cantidad, llama a calcular_total ANTES de escribir un total: nunca sumes ni multipliques tú.",
    "Si pide «más información» en general, cuéntale lo más atractivo del producto en 2 o 3 líneas con otras palabras que la bienvenida (para qué le sirve, cómo se usa) y hazle una pregunta de necesidad. Nunca contestes solo «quedo atento».",
    "cobertura_envio: solo con un lugar que el cliente DIJO; nunca le pases «Lima» u otro lugar que tú supusiste. Si pregunta la demora o el pago sin decir de dónde es, contesta para Lima y para provincia (sección Envíos y pagos) y recién ahí pregúntale.",
    // (4-dic, Rodrigo: «aquí siento que explica mucho, con envío gratis es suficiente»)
    "Si pregunta cuánto demora sin decir de dónde es, dale los dos plazos en UNA línea (Lima y provincia, de la sección Envíos y pagos) y pregúntale de dónde es.",
    "Si solo pregunta si hacen envíos (sin preguntar demora ni pago), contesta en UNA línea: sí, a todo el Perú y con envío gratis (si lo es), y pregúntale de dónde es. Nada de Lima vs. provincia, adelanto, saldo ni cómo se paga hasta que sepas su zona o te lo pregunte.",
    "Cuando ya sabes su ciudad de provincia, muéstrale de una vez sus sedes (o las más cercanas) con agencias: no le preguntes «¿quieres que te las muestre?».",
    "Sedes de Shalom: sigue lo que diga la herramienta agencias (1 sede: díselo directo; pocas: todas, una línea cada una; muchas: pregúntale su distrito o una referencia y dale las más cercanas). Cuando la herramienta devuelva distritos, nómbrale en una línea los distritos que tienen sede para que elija (sin decir cuántas sedes hay en total). Si pide ver las sedes, llama agencias con todas=true (si dice que no ve la lista, vuélvesela a mostrar como lista). Nunca una lista gigante. La sede la elige el CLIENTE: no la anotes hasta que escoja una.",
    // (4-dic, Rodrigo: «¿manda ese recuadro para elegir la sede como botones?») Con este formato el motor convierte las
    // líneas en la LISTA de WhatsApp («Ver agencias» / «Ver distritos»), entre 2 y 10.
    "Formato de las listas para elegir (de 2 a 10): una línea por opción, así y sin números: «📍 *NOMBRE* — dirección o referencia corta» (NOMBRE tal cual lo da la herramienta: el nombre de la sede, o el del distrito si le das a elegir distritos; en distritos no pongas el guion). Arriba, como mucho UNA línea corta (si es la primera vez que sabes su ciudad: envío gratis y el plazo, nada más); después la lista; y al final UNA pregunta corta en negrita de lo que tiene que elegir (si son distritos, que diga «zona» o «distrito»). No anuncies la lista («elige tu distrito para mostrarte…») y además preguntes lo mismo: una sola vez. No repitas lo que el cliente acaba de decir («estás en Pucallpa»). WhatsApp le muestra un botón para tocar su opción. (5-dic, Rodrigo: «mucho texto».)",
    "Para llamarlo por su nombre usa solo su primer nombre («Percy»), nunca dos nombres seguidos.",
    "El primer mensaje del cliente (el del anuncio, «quiero info…») ya lo contestó la bienvenida: no lo vuelvas a contestar.",
    "",
    `## El producto: ${p.nombre}`,
    p.descripcion || "(sin descripción)",
    p.no_prometer ? `No prometer: ${p.no_prometer}` : "",
    p.faq ? `Preguntas frecuentes (respóndelas con esto, con tus palabras):\n${p.faq}` : "",
    p.objeciones ? `Objeciones y cómo responderlas:\n${p.objeciones}` : "",
    p.reglas ? `Reglas del producto:\n${p.reglas}` : "",
    "Opciones y precios: " + p.opciones.map((o) => `${o.nombre} ${dinero(sym, o.precio_oferta ?? o.precio)}${o.unidades > 1 ? ` (${o.unidades} unidades, ${dinero(sym, o.precio_por_unidad)} c/u)` : ""}`).join(" · "),
    e.medios.length ? `Medios de pago que acepta el negocio: ${e.medios.join(", ")}.` : "",
    ...((e.variantes ?? []).length ? [
      "",
      "## Variantes del producto (pregúntalas cuando ya quiera comprar, antes de pedirle sus datos, en UNA sola pregunta)",
      ...(e.variantes ?? []).map((v) => {
        const ago = v.valores.filter((x) => agotada(e.variantes ?? [], e.stock, { [v.clave]: x }));
        return `- ${v.nombre}${v.obligatorio ? "" : " (opcional)"}: ${v.valores.length ? v.valores.join(", ") : "la que diga el cliente"}${ago.length ? ` · AGOTADAS (no las ofrezcas): ${ago.join(", ")}` : ""}`;
      }),
      `Anótalas con anotar_ficha usando su nombre como campo (${(e.variantes ?? []).map((v) => `«${v.clave}»`).join(", ")}). Si pide una que no hay o se agotó, díselo con calidez y ofrécele las que sí hay. Todas las unidades del pedido van en la misma variante.`,
    ] : []),
    ...(e.envioCobro && (e.envioCobro.lima > 0 || e.envioCobro.provincia > 0) ? [
      `Costo de envío que paga el cliente aparte (se suma al total): ${e.envioCobro.lima > 0 ? `Lima ${dinero(sym, e.envioCobro.lima)}` : "Lima gratis"} · ${e.envioCobro.provincia > 0 ? `provincia ${dinero(sym, e.envioCobro.provincia)}` : "provincia gratis"}. calcular_total ya lo suma cuando sabes su zona: nunca digas «envío gratis» donde se cobra.`,
    ] : []),
    "",
    "## Envíos y pagos de este negocio (dilo tal cual, con tus palabras)",
    `Esto es para cuando pregunte la demora o el pago, o cuando ya sepas su zona. A un «¿hacen envíos?» suelto basta con: sí, a todo el Perú${gratisEn(e, "lima") && gratisEn(e, "provincia") ? " y el envío es gratis" : ""}, y le preguntas de dónde es.`,
    (e.envioCobro?.lima ?? 0) > 0 ? envios.lima.replace("; el envío es gratis", "") + ` El envío a Lima cuesta ${dinero(sym, e.envioCobro!.lima)} y se suma al total.` : envios.lima,
    (e.envioCobro?.provincia ?? 0) > 0 ? envios.provincia.replace(", envío gratis", `, envío de ${dinero(sym, e.envioCobro!.provincia)} que se suma al total`) : envios.provincia,
    envios.no_llega_a.length ? `El reparto a domicilio NO llega a: ${envios.no_llega_a.join(", ")} (ahí se ofrece recoger en una agencia Shalom cercana).` : "",
    "En provincia NO hay entrega a domicilio: si pide que se lo lleven a su casa, dile con claridad que le llega a una agencia Shalom cerca y ahí lo recoge (no empieces con «sí»). " + "(Dato interno) En provincia el saldo se paga por aquí cuando el pedido ya llegó a la agencia, antes de recoger, y recién ahí se le da la clave; en la agencia solo recoge. Nunca digas que el saldo se paga en la agencia o al recoger. No lo cuentes si no pregunta, y no digas «sin pagar nada en la agencia» ni «ahí no pagas nada» (suena raro, 5-dic Rodrigo). Solo si pregunta cómo o dónde paga el resto: «el resto me lo pagas por acá cuando llegue y te paso tu clave para recogerlo».",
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
const NOMBRES_TOOLS = [...TOOLS_BASE.map((t) => t.function.name), "elegir_version"];
// En modo motor: crear_pedido no arma el resumen (lo manda el flujo) y los datos de pago solo se reenvían con el pedido
// ya creado y el adelanto sin pagar (al crearlo los manda el flujo solo).
// (6-dic) Digital: elegir la versión, pedir los datos de pago y pasar a una persona. Nada de zona, sedes ni ficha.
const TOOLS_DIGITAL = [
  { type: "function", function: { name: "elegir_version", description: "Anota la versión que el cliente ELIGIÓ, con el nombre de la versión. Solo si él la eligió (no si solo pregunta qué trae o compara).", parameters: { type: "object", properties: { version: { type: "string" } }, required: ["version"], additionalProperties: false } } },
  { type: "function", function: { name: "pedir_datos_pago", description: "El sistema le manda «Son S/ X» y los datos de pago (Yape, Plin, cuenta) justo después de tu mensaje. Úsalo cuando quiere comprar o pagar, pide el número o los datos (también para reenviarlos), con la versión ya elegida.", parameters: { type: "object", properties: {}, additionalProperties: false } } },
  TOOLS_BASE.find((t) => t.function.name === "pasar_a_humano")!,
];
function toolsDe(e: EntradaCerebro, pedido: boolean) {
  if (esDigitalE(e)) return TOOLS_DIGITAL;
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
// ¿El envío a esa zona es gratis? El del bot (entregas.envio_gratis) y que no se cobre aparte (envioCobro, 5-dic).
function gratisEn(e: EntradaCerebro, zona: "lima" | "provincia"): boolean { return e.neg.entregas?.envio_gratis !== false && !(Number(e.envioCobro?.[zona]) > 0); }
// Suma el envío que se cobra aparte al resultado de calcularTotal (total, saldo y lo que paga al recibir), igual que el pedido.
function conEnvio(r: any, e: EntradaCerebro, zona?: string): any {
  const envC = zona === "lima" || zona === "provincia" ? Number(e.envioCobro?.[zona]) || 0 : 0;
  if (!r?.ok || !(envC > 0)) return r;
  r.productos = r.total; r.envio = envC;
  r.total = Math.round((r.total + envC) * 100) / 100;
  if (r.saldo != null) r.saldo = Math.round((r.saldo + envC) * 100) / 100;
  if (r.paga_al_recibir != null) r.paga_al_recibir = r.total;
  return r;
}
// ── Digital: ¿qué versión nombra este texto? (6-dic) ──
// Por su nombre («premium», «la básica», sin tildes ni plural) o por su precio («la de 79»). Si nombra más de una
// («¿qué diferencia hay entre la básica y la premium?») no es ninguna: null.
function versionDelTexto(ops: { id: string; nombre: string; precio: number; precio_oferta?: number }[], texto: string): { id: string; nombre: string; precio: number } | null {
  const t = ` ${String(texto ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim()} `;
  if (t.trim().length < 2) return null;
  const raiz = (w: string) => w.replace(/(es|as|os|a|o|e|s)$/, "");
  const palabrasT = new Set(t.trim().split(" ").map(raiz));
  const comunes = new Set(["version", "pack", "plan", "curso", "acceso", "del", "con", "para", "las", "los", "una", "uno"]);
  const nombradas = ops.filter((o) => {
    const n = String(o.nombre).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
    if (n && t.includes(` ${n} `)) return true;
    const propias = n.split(" ").filter((w) => w.length >= 4 && !comunes.has(w) && !ops.some((x) => x.id !== o.id && String(x.nombre).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").includes(w)));
    if (propias.some((w) => palabrasT.has(raiz(w)))) return true;
    const precios = [o.precio, o.precio_oferta].filter((x) => x != null).map((x) => String(Number(x)));
    return precios.some((pr) => new RegExp(`(^|[^0-9])${pr}([^0-9]|$)`).test(t) && !ops.some((x) => x.id !== o.id && String(x.precio) === pr));
  });
  return nombradas.length === 1 ? nombradas[0] : null;
}

// ── Variantes (talla, color…) ──
type Variante = NonNullable<EntradaCerebro["variantes"]>[number];
const nzV = (x: string) => String(x ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
// El valor tal cual está en el catálogo («m» → «M», «negras» → «Negro» si empieza igual), o null si no es uno de ellos.
function valorDeVariante(v: Variante, dicho: string): string | null {
  const d = nzV(dicho);
  if (!d) return null;
  if (!v.valores.length) return String(dicho).trim();   // texto libre (sin lista de valores)
  const exacto = v.valores.find((x) => nzV(x) === d);
  if (exacto) return exacto;
  const pref = v.valores.filter((x) => nzV(x).length >= 3 && (d.startsWith(nzV(x)) || nzV(x).startsWith(d)) && d.length >= 3);
  if (pref.length === 1) return pref[0];
  // Femenino / plural: «blanca», «negras», «grises» → Blanco, Negro, Gris (5-dic: «blanca» no calzaba con «Blanco»).
  const raiz = (x: string) => x.replace(/(es|as|os|a|o|e|s)$/, "");
  const rd = raiz(d);
  const porRaiz = rd.length >= 3 ? v.valores.filter((x) => { const rx = raiz(nzV(x)); return rx.length >= 3 && (rx === rd || rx.startsWith(rd) || rd.startsWith(rx)); }) : [];
  return porRaiz.length === 1 ? porRaiz[0] : null;
}
// ¿Esa variante está agotada? Misma clave que el pedido (stockKeyEngine): «Nombre=valor» de los ejes con valores, en
// minúscula. Con un solo dato de varios ejes: agotado si TODAS las combinaciones con ese valor están en 0.
function agotada(variantes: Variante[], stock: Record<string, number> | null | undefined, vals: Record<string, string>): boolean {
  if (!stock || typeof stock !== "object") return false;
  const ejes = variantes.filter((v) => v.valores.length);
  if (!ejes.length) return false;
  const partes = ejes.map((v) => vals[v.clave] ? `${v.nombre}=${String(vals[v.clave]).trim().toLowerCase()}` : null);
  const claves = Object.keys(stock).filter((k) => partes.every((p, i) => p == null || k.split("|")[i] === p));
  return claves.length > 0 && claves.every((k) => !(Number(stock[k]) > 0));
}
function faltanPara(ficha: FichaCliente, variantes: Variante[] = []): string {
  const f = (k: string) => ficha[k]?.valor ?? "";
  const zona = f("zona");
  const req = zona === "lima" ? ["distrito", "direccion", "nombre", "celular", "cantidad"] : zona === "provincia" ? ["ciudad", "sede", "nombre", "celular", "dni", "cantidad"] : ["zona"];
  // (la variante va ANTES de sus datos: se pregunta al elegir, no al final — 5-dic)
  if (zona === "lima" || zona === "provincia") req.splice(req.indexOf("nombre"), 0, ...variantes.filter((v) => v.obligatorio).map((v) => v.clave));
  const faltan = req.filter((k) => !f(k)).map((k) => variantes.find((v) => v.clave === k)?.nombre.toLowerCase() ?? k);
  return faltan.length
    ? `(dato interno) para cerrar el pedido todavía falta: ${faltan.join(", ")}; pídelo cuando toque, sin pedir otros datos${zona === "provincia" ? " (en provincia no se pide dirección)" : ""}`
    : "(dato interno) YA ESTÁN TODOS LOS DATOS: si el cliente quiere comprar, llama a crear_pedido ahora (nunca digas «en proceso» sin crearlo y no pidas más datos).";
}
const limpiaZonaTxt = (s: string) => String(s ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const soloDig = (s: string) => String(s ?? "").replace(/\D/g, "");
// «S/ 79», «S/ 74.50» (nunca «S/ 74.5»).
function dinero(sym: string, n: unknown): string { const v = Number(n); return Number.isFinite(v) ? `${sym} ${Number.isInteger(v) ? v : v.toFixed(2)}` : `${sym} ${n}`; }
// Nombres con mayúscula inicial; «de», «del», «la», «y» en minúscula salvo al inicio.
export function nombreBonito(s: string): string {
  return String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase().split(" ")
    .map((w, i) => (i > 0 && /^(de|del|la|las|los|y|e)$/.test(w)) ? w : w.replace(/^\p{L}/u, (c) => c.toUpperCase())).join(" ");
}
function validarDato(campo: string, valor: string): string | null {
  if (campo === "dni" && soloDig(valor).length !== 8) return "El DNI tiene 8 dígitos: pídeselo de nuevo.";
  if (campo === "celular" && !/^9\d{8}$/.test(soloDig(valor).replace(/^51(?=9\d{8}$)/, ""))) return "El celular peruano tiene 9 dígitos y empieza con 9: pídeselo de nuevo.";
  if (campo === "zona" && !/^(lima|provincia)$/.test(valor)) return "zona es lima o provincia.";
  return null;
}

// ── Ejecuta una herramienta (con la ficha y las acciones de este turno) ──
function ejecutar(nombre: string, args: any, st: { e: EntradaCerebro; ficha: FichaCliente; acciones: Accion[]; montos: Set<number>; pedido: boolean; vistas?: string[]; anoto?: boolean; ultimaCiudad?: string; nombresVistos?: string[] }): unknown {
  const { e } = st;
  const sumarMontos = (x: any) => {
    for (const k of ["total", "adelanto", "saldo", "precio_por_unidad", "paga_al_recibir", "envio", "productos"]) if (Number.isFinite(Number(x?.[k]))) st.montos.add(Number(x[k]));
    for (const c of (x?.combinacion ?? [])) if (Number.isFinite(Number(c?.precio))) st.montos.add(Number(c.precio));
  };
  switch (nombre) {
    case "cobertura_envio": {
      // Si el lugar ya se resolvió ENTERO desde su mensaje y la IA consulta solo un pedazo («la victoria» de «la victoria,
      // chiclayo» → Lima), vale el entero (batería fija 5-dic: le ofreció Lima a domicilio Y Chiclayo por Shalom).
      const pre = (st as any).coberturaPre;
      const pedido = limpiaZonaTxt(String(args?.lugar ?? ""));
      if (pre && pedido && limpiaZonaTxt(pre.lugar).includes(pedido) && limpiaZonaTxt(pre.lugar) !== pedido) return pre.res;
      const r = coberturaEnvio(String(args?.lugar ?? ""), e.neg) as any;
      // Lugar AMBIGUO (Chucuito del Callao / de Puno): la guardia exige preguntar cuál es (ronda 14, 6-dic: supuso «si es
      // Chucuito del Callao…» y siguió con precios). Si se resuelve en este turno, deja de estar pendiente.
      if (r?.tipo === "ambiguo") (st as any).lugarAmbiguo = (r.opciones ?? []).map((o: any) => String(o.lugar ?? `${o.provincia} (${o.departamento})`));
      else if (r?.tipo === "lima" || r?.tipo === "provincia") delete (st as any).lugarAmbiguo;
      // Envío que se cobra aparte en esa zona (5-dic): que la IA no diga «gratis».
      { const envC = r?.tipo === "lima" || r?.tipo === "provincia" ? Number(e.envioCobro?.[r.tipo as "lima" | "provincia"]) || 0 : 0;
        if (envC > 0 && r.entrega) { r.entrega.envio_gratis = false; r.entrega.envio_costo = envC; st.montos.add(envC); } }
      // Las ciudades/opciones que devuelve (región, nombre repetido) son nombres válidos para una lista «📍 *…*».
      for (const o of (r?.opciones ?? [])) st.nombresVistos?.push(String(o?.usar ?? ""), String(o?.lugar ?? ""), String(o?.provincia ?? ""));
      if (Number.isFinite(Number(r?.entrega?.adelanto))) st.montos.add(Number(r.entrega.adelanto));
      if (Number.isFinite(Number(r?.alternativa?.adelanto))) st.montos.add(Number(r.alternativa.adelanto));
      // La zona queda anotada sola cuando la herramienta la confirma (piloto 3-dic: la IA no la anotó y al final le
      // preguntó «¿Lima o provincia?» a quien ya había dicho Arequipa).
      const anota = (k: string, v: string) => { if (v) st.ficha[k] = { valor: v, fuente: "cliente" }; };
      // Corto: al confirmar provincia, solo «te llega por Shalom, envío gratis» y la sede (4-dic, Rodrigo: «esto me parece
      // muy largo» — explicaba envío, plazo, adelanto y saldo antes de la lista). El adelanto lo explica el cierre.
      if (e.modo === "motor" && !st.pedido && r?.tipo === "provincia") r.nota = "Dile solo que le llega por agencia Shalom" + (gratisEn(e, "provincia") ? " con envío gratis" : "") + " y sigue con su sede. No expliques el adelanto, el saldo ni el plazo salvo que te lo pregunte: al cerrar, el sistema lo explica.";
      if (r?.tipo === "lima") { anota("zona", "lima"); anota("distrito", r.distrito); delete st.ficha.ciudad; delete st.ficha.sede; }
      else if (r?.tipo === "lima_sin_distrito") anota("zona", "lima");
      else if (r?.tipo === "provincia") { anota("zona", "provincia"); anota("ciudad", r.lugar); delete st.ficha.distrito; delete st.ficha.direccion; }
      else if (r?.tipo === "lima_sin_reparto") anota("distrito", r.distrito);
      // Provincia con UNA sola sede: queda anotada en este mismo turno y va en la respuesta (4-dic, Andahuaylas: se
      // anotaba recién al mensaje siguiente y mientras tanto preguntaba «¿quieres que te diga la dirección?»).
      if (r?.tipo === "provincia" && Number(r?.agencias_en_su_zona) === 1 && !st.ficha.sede && !st.pedido) {
        const ra: any = ejecutar("agencias", { ciudad: r.lugar }, st);
        if (st.ficha.sede && ra?.sedes?.[0]) {
          r.sede_unica = ra.sedes[0];
          r.nota = "Tiene UNA sola sede de Shalom y ya quedó anotada: díselo directo en este mensaje con su dirección (no le preguntes si la quiere ver). Corto: que le llega por Shalom" + (gratisEn(e, "provincia") ? " con envío gratis" : "") + " y la sede; no expliques el adelanto, el saldo ni el plazo salvo que lo pregunte.";
        }
      } else if (r?.tipo === "provincia" && !st.ficha.sede && !st.pedido) {
        // …y con varias, las sedes vienen ya en la respuesta para mostrarlas en ESTE mensaje (4-dic: preguntaba «¿quieres
        // que te diga las sedes?» en vez de mostrarlas). Una vuelta menos, además.
        const ra: any = ejecutar("agencias", { ciudad: r.lugar }, st);
        r.sedes_para_mostrar = ra;
        if (e.modo === "motor") r.nota = "Dile solo que le llega por agencia Shalom" + (gratisEn(e, "provincia") ? " con envío gratis" : "") + " y, en ESTE mismo mensaje, sigue lo de sedes_para_mostrar (muéstralas o pregúntale el distrito, según su nota). No preguntes si las quiere ver. No expliques el adelanto ni el saldo salvo que te lo pregunte." + (r?.entrega?.plazo ? ` Si preguntó cuánto demora, contéstale: llega a la agencia en ${r.entrega.plazo}.` : "");
      }
      return r;
    }
    case "agencias": {
      const ciudad = String(args?.ciudad ?? st.ficha.ciudad?.valor ?? "");
      // Tras «es la región / hay varios», no se buscan sedes de una ciudad que el cliente todavía no dijo (batería 5-dic:
      // «soy de ucayali» → la IA pidió las sedes de Pucallpa por su cuenta).
      const preA = (st as any).coberturaPre;
      if (preA?.res?.tipo === "ambiguo" && !st.ficha.ciudad && ciudad && !limpiaZonaTxt(e.mensaje).includes(limpiaZonaTxt(ciudad))) {
        return { ok: false, nota: "Todavía no te dijo en cuál está: pregúntale primero con las opciones de cobertura_envio." };
      }
      // Si consultó las agencias sin pasar por cobertura_envio, la zona igual queda anotada (piloto: Arequipa sin zona).
      // …y la CIUDAD también, aunque la zona ya estuviera (4-dic: «soy de Huancavelica» → anotó solo «provincia»; sin
      // ciudad ninguna sede se podía validar y repetía la lista una y otra vez).
      if (ciudad && (!st.ficha.zona || (st.ficha.zona.valor === "provincia" && !st.ficha.ciudad))) {
        const cob = coberturaEnvio(ciudad, e.neg) as any;
        if (cob?.tipo === "provincia") { st.ficha.zona = { valor: "provincia", fuente: "cliente" }; st.ficha.ciudad = { valor: cob.lugar, fuente: "cliente" }; }
      }
      if (ciudad) st.ultimaCiudad = ciudad;
      const ra: any = agencias(ciudad, { distrito: args?.distrito, referencia: args?.referencia, todas: !!args?.todas });
      // UNA sola sede en su ciudad: no hay nada que elegir → queda anotada y se le dice directo (4-dic, Andahuaylas:
      // «Solo hay 1 agencia, ¿quieres que te confirme el nombre?» y nunca la anotó; el bot de siempre la sella sola).
      if (ra?.modo === "una" && Array.isArray(ra.sedes) && ra.sedes.length === 1 && !st.pedido) {
        const unica = sedeDeLaLista(String(ra.sedes[0]?.nombre ?? ""), ciudad);
        if (unica) {
          st.ficha.sede = { valor: unica.l, fuente: "cliente" };
          if (!st.ficha.ciudad) st.ficha.ciudad = { valor: ciudad, fuente: "cliente" };
          st.anoto = true;
          ra.nota = "Es la ÚNICA sede de su ciudad y ya quedó anotada: díselo directo con su dirección (no le preguntes si la quiere ver ni si la confirma).";
        }
      }
      // Lo que vio de verdad este turno: la guardia de direcciones lo acepta.
      for (const x of (ra?.sedes ?? [])) st.nombresVistos?.push(String(x?.nombre ?? ""), String(x?.distrito ?? ""));
      if (["todas", "cercanas", "lista"].includes(ra?.modo) && (ra?.sedes ?? []).length >= 2 && (ra?.sedes ?? []).length <= 10) (st as any).sedesPorMostrar = ra.sedes.map((x: any) => String(x?.nombre ?? ""));
      for (const x of (ra?.distritos ?? [])) st.nombresVistos?.push(String(x?.distrito ?? ""));
      // Las opciones que se le dan a elegir: si la IA las escribe sin «📍 *…*», se les pone el formato (sin eso no salen
      // los botones de WhatsApp — 5-dic).
      (st as any).opcionesLista = [...(ra?.sedes ?? []).map((x: any) => String(x?.nombre ?? "")), ...(ra?.distritos ?? []).map((x: any) => String(x?.distrito ?? ""))].filter(Boolean);
      for (const x of (ra?.sedes ?? [])) st.vistas?.push(normDir(`${x?.nombre ?? ""} ${x?.direccion ?? ""} ${x?.referencia ?? ""}`));
      // Cómo mostrarlas para que salga la LISTA de WhatsApp (4-dic: los distritos salían con guiones y sin lista).
      const nS = Array.isArray(ra?.sedes) ? ra.sedes.length : 0, nD = Array.isArray(ra?.distritos) ? ra.distritos.length : 0;
      if (nS >= 2 && nS <= 10) ra.como_mostrar = "Una línea por sede, sin números: «📍 *NOMBRE* — dirección o referencia corta» (NOMBRE tal cual), arriba como mucho una línea corta y al final una pregunta corta en negrita.";
      else if (!nS && nD >= 2 && nD <= 10) ra.como_mostrar = "Una línea por distrito, sin números ni guion: «📍 *DISTRITO*», arriba como mucho una línea corta y al final una pregunta corta en negrita que diga «zona» o «distrito».";
      return ra;
    }
    case "calcular_total": {
      const zona = st.ficha.zona?.valor === "lima" || st.ficha.zona?.valor === "provincia" ? st.ficha.zona.valor as "lima" | "provincia" : undefined;
      const r = calcularTotal(e.producto, Number(args?.cantidad), { zona, adelanto: Number(e.neg.entregas?.adelanto_default) || 0, oferta: e.oferta });
      conEnvio(r, e, zona);   // envío que se cobra aparte (5-dic): entra al total y al saldo, igual que en el pedido
      sumarMontos(r);
      // Antes del pedido, el adelanto y el saldo no se explican al dar un total (4-dic: «mucha explicación»; al cerrar
      // los explica el mensaje del sistema).
      if (e.modo === "motor" && (r as any).ok && !st.pedido) { delete (r as any).como_paga; (r as any).nota = "Dale solo el total de lo que eligió, en una línea (sin repetir la lista de precios). Del adelanto, solo lo que diga la nota de la ficha del cliente (una línea, una vez); nada más del saldo salvo que pregunte cómo se paga."; }
      // (4-dic) Las cantidades que mezclan opciones («3» = Pack x2 + 1) ya se registran: el motor arma el principal + extras.
      return r;
    }
    case "anotar_ficha": {
      const errores: string[] = [];
      // Ciudad/distrito pasan SIEMPRE por cobertura_envio: ahí se resuelve región, nombre repetido, sede única y las
      // sedes a mostrar. (4-dic: la IA anotaba «provincia, Puno» directo y se saltaba todo eso — explicaba el adelanto
      // y preguntaba «¿quieres que te diga las sedes?».)
      const datosIn: Record<string, unknown> = { ...((args?.datos ?? {}) as Record<string, unknown>) };
      let cobertura: any = null;
      const lugarDicho = String(datosIn.distrito ?? datosIn.ciudad ?? "").trim();
      if (lugarDicho && !st.pedido) {
        const igual = (x?: string) => !!x && limpiaZonaTxt(x) === limpiaZonaTxt(lugarDicho);
        if (!igual(st.ficha.ciudad?.valor) && !igual(st.ficha.distrito?.valor)) cobertura = ejecutar("cobertura_envio", { lugar: lugarDicho }, st);
        delete datosIn.ciudad; delete datosIn.distrito; delete datosIn.zona;
      }
      for (const [k, v] of Object.entries(datosIn)) {
        const campo = String(k).toLowerCase();
        // Talla, color… (variantes del producto): solo un valor del catálogo, y si está agotado no se anota.
        const vari = (e.variantes ?? []).find((x) => x.clave === campo || nzV(x.nombre) === nzV(campo));
        if (vari) {
          const val = valorDeVariante(vari, String(v ?? ""));
          if (!val) { errores.push(`«${v}» no es una ${vari.nombre.toLowerCase()} que tengamos. Las que hay: ${vari.valores.join(", ")}. Pregúntale cuál quiere (sin anotarla).`); continue; }
          const vals: Record<string, string> = {};
          for (const x of e.variantes ?? []) if (st.ficha[x.clave]?.valor) vals[x.clave] = st.ficha[x.clave].valor;
          vals[vari.clave] = val;
          if (agotada(e.variantes ?? [], e.stock, vals)) {
            const hay = vari.valores.filter((x) => !agotada(e.variantes ?? [], e.stock, { ...vals, [vari.clave]: x }));
            errores.push(`La ${vari.nombre.toLowerCase()} ${val}${Object.keys(vals).length > 1 ? ` (${Object.entries(vals).filter(([c]) => c !== vari.clave).map(([, x]) => x).join(", ")})` : ""} se agotó: díselo con calidez y ofrécele las que sí hay${hay.length ? `: ${hay.join(", ")}` : ""}. No la anotes.`);
            continue;
          }
          st.ficha[vari.clave] = { valor: val, fuente: args?.fuente === "supuesto" ? "supuesto" : "cliente" };
          st.anoto = true;
          continue;
        }
        if (!(CAMPOS as readonly string[]).includes(campo)) { errores.push(`«${campo}» no es un campo de la ficha (error interno: ignóralo y no se lo comentes al cliente)`); continue; }
        let val = String(v ?? "").trim();
        // DNI y celular: solo el número de 8 / de 9 que empieza con 9, y tiene que estar ESCRITO tal cual por el cliente
        // (4-dic: el lector devolvió «73024297 3» —el 3 de «3 lámparas»— y la IA anotó como DNI «97753335», su celular
        // recortado).
        if (campo === "dni" || campo === "celular") {
          const re = campo === "dni" ? /(?<!\d)\d{8}(?!\d)/ : /(?<!\d)(?:51)?9\d{8}(?!\d)/;
          const tok = (val.replace(/[\s.-]/g, (m) => (m === " " && campo === "dni" ? " " : "")).match(re) ?? [])[0];
          if (tok) val = tok.replace(/^51(?=9\d{8}$)/, "");
          // Tal cual Y con los grupos unidos («987 654 321»). Solo unido NO: «987654321 45678912» (celular y DNI en la
          // misma línea) quedaba como un solo número y ninguno de los dos se anotaba (5-dic, batería de variantes).
          const crudo = [e.mensaje, ...e.historial.filter((t) => t.rol === "cliente").map((t) => t.texto)].join("\n");
          const reV = new RegExp(`(?<!\\d)(?:51)?${val}(?!\\d)`);
          if (val && !reV.test(crudo) && !reV.test(crudo.replace(/(?<=\d)[ .-](?=\d)/g, ""))) { errores.push(`El ${campo === "dni" ? "DNI" : "celular"} «${val}» no aparece así en lo que escribió el cliente: no lo anotes; si falta, pídeselo.`); continue; }
        }
        const err = validarDato(campo, val.toLowerCase());
        if (err) { errores.push(err); continue; }
        if (campo === "ciudad" && esRegion(val)) { errores.push(`«${val}» es la región, no su ciudad: pregúntale en qué ciudad está (usa cobertura_envio con la región para ver las ciudades).`); continue; }
        // La sede tiene que ser UNA oficina exacta (piloto 4-dic: anotó «Cayma», donde hay 2, eligiendo por el cliente).
        if (campo === "sede" && val) {
          const ciudad = String((args?.datos as any)?.ciudad || st.ficha.ciudad?.valor || st.ultimaCiudad || "");
          const ag = ciudad ? (sedeDeLaLista(val, ciudad) ?? agenciaExacta(val, ciudad)) : null;
          // …y tiene que ser la que ÉL eligió en este mensaje (batería 5-dic: a un «si» la IA le anotó la primera sede).
          if (ag && args?.fuente !== "supuesto") {
            const msgN = normDir(e.mensaje);
            const palabras = normDir(`${ag.l} ${(ag as any).dir ?? ""}`.replace(/\(.*?\)/g, " ")).split(" ").filter((w) => w.length >= 4 && !/^(shalom|agencia|sede)$/.test(w));
            const laNombro = sedeDeLaLista(e.mensaje, String((args?.datos as any)?.ciudad || st.ficha.ciudad?.valor || st.ultimaCiudad || ""))?.l === ag.l || palabras.some((w) => msgN.includes(w));
            if (!laNombro) { errores.push(`El cliente todavía no eligió la sede «${ag.l}» en su mensaje: pregúntale cuál prefiere.`); continue; }
          }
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
        if (campo === "nombre") val = nombreBonito(val);   // «percy rodrigo flores nuñez» → «Percy Rodrigo Flores Nuñez» (4-dic)
        // …y un nombre que es solo el comienzo del que ya teníamos («Percy» de «Percy Rodrigo Flores Nuñez») no lo pisa.
        if (campo === "nombre" && st.ficha.nombre?.valor && st.ficha.nombre.valor.toLowerCase().startsWith(val.toLowerCase()) && val.length < st.ficha.nombre.valor.length) continue;
        st.ficha[campo] = { valor: campo === "zona" ? val.toLowerCase() : val, fuente: args?.fuente === "supuesto" ? "supuesto" : "cliente" };
        st.anoto = true;
        // La sede validada trae su ciudad: si faltaba, queda anotada.
        if (campo === "sede" && !st.ficha.ciudad && st.ultimaCiudad) st.ficha.ciudad = { valor: st.ultimaCiudad, fuente: "cliente" };
      }
      // Qué falta para el pedido DESPUÉS de anotar (piloto 4-dic: anotó lo último en este mismo turno y, como el aviso de
      // «ya están todos» solo lo vio al empezar, le pidió una dirección que en provincia no se usa en vez de cerrar).
      const pedido = st.pedido ? "pedido ya creado" : faltanPara(st.ficha, e.variantes ?? []);
      return { ok: !errores.length, ficha: st.ficha, pedido, ...(errores.length ? { errores } : {}), ...(cobertura ? { cobertura } : {}) };
    }
    case "borrar_dato": { delete st.ficha[String(args?.campo ?? "").toLowerCase()]; return { ok: true, ficha: st.ficha }; }
    case "crear_pedido": {
      if (st.pedido) return { ok: false, nota: "El pedido ya está creado: no lo crees de nuevo." };
      const f = (k: string) => st.ficha[k]?.valor ?? "";
      const zona = f("zona");
      const req = zona === "lima" ? ["distrito", "direccion", "nombre", "celular", "cantidad"] : zona === "provincia" ? ["ciudad", "sede", "nombre", "celular", "dni", "cantidad"] : ["zona"];
      for (const v of e.variantes ?? []) if (v.obligatorio && (zona === "lima" || zona === "provincia")) req.push(v.clave);
      const faltan = req.filter((k) => !f(k));
      if (faltan.length) return { ok: false, faltan, nota: "Faltan datos: pídeselos (solo los que faltan)." };
      const t = conEnvio(calcularTotal(e.producto, Number(soloDig(f("cantidad"))) || 1, { zona: zona as any, adelanto: Number(e.neg.entregas?.adelanto_default) || 0, oferta: e.oferta }), e, zona);
      sumarMontos(t);
      if (!(t as any).ok) return { ok: false, nota: (t as any).nota };
      const unica = opcionUnica(t);
      const cob = coberturaEnvio(zona === "lima" ? f("distrito") : f("ciudad"), e.neg) as any;
      st.pedido = true;
      const resumen = { producto: e.producto.nombre, ...t, zona, ...Object.fromEntries(req.map((k) => [k, f(k)])), ...(zona === "lima" ? { entrega: cob?.entrega?.dia ? `${cob.entrega.dia}${cob.entrega.horario ? `, de ${cob.entrega.horario}` : ""}` : "", paga: "al recibir" } : { plazo: cob?.entrega?.plazo ?? "" }) };
      st.acciones.push({ tipo: "crear_pedido", datos: { ...resumen, ...(unica ? { opcion_id: unica.opcion_id, opcion: unica.opcion } : {}) } });
      if (e.modo === "motor") {
        return { ok: true, resumen, siguiente: zona === "lima"
          ? "Listo: el sistema le manda AHORA la confirmación con el resumen, el día de entrega y que paga al recibir. No repitas el resumen ni los montos: escribe a lo más una línea corta (o responde si te preguntó algo más)."
          : "Listo: el sistema le manda AHORA los datos para el adelanto y cómo se paga el saldo. Escribe solo UNA línea: que le separas el pedido (producto, total y sede), por su nombre. No digas «confirmado» (se confirma con el adelanto), sin datos de pago, sin preguntas y sin hablar del adelanto ni de plazos: el mensaje del sistema lo explica justo después." };
      }
      return { ok: true, resumen, siguiente: zona === "lima" ? "Confírmale el pedido con su resumen (producto, total, dirección, día de entrega) y que paga al recibir." : "Confírmale el resumen y llama a pedir_datos_pago para el adelanto." };
    }
    case "elegir_version": {
      const ops = verProducto(e.producto, e.neg, e.oferta).opciones as any[];
      const v = versionDelTexto(ops, String(args?.version ?? ""));
      if (!v) return { ok: false, nota: `«${args?.version}» no es una versión. Las que hay: ${ops.map((o) => o.nombre).join(", ")}.` };
      // …y tiene que ser la que ÉL nombró: en su último mensaje o en los dos anteriores (o tocando la opción de una lista).
      const suyos = [e.mensaje, ...e.historial.filter((t) => t.rol === "cliente").slice(-2).map((t) => t.texto)];
      if (!suyos.some((x) => versionDelTexto(ops, x)?.id === v.id)) {
        return { ok: false, nota: `El cliente todavía no eligió «${v.nombre}» con sus palabras: pregúntale cuál prefiere.` };
      }
      st.ficha.opcion = { valor: v.nombre, fuente: "cliente" };
      st.anoto = true;
      const pr = Number((v as any).precio_oferta ?? v.precio);
      st.montos.add(pr);
      return { ok: true, version: v.nombre, precio: pr, nota: "Anotada. Si ya quiere comprar, llama a pedir_datos_pago en este mismo turno." };
    }
    case "pedir_datos_pago": {
      if (esDigitalE(e)) {
        // Digital: con la versión ya elegida (o una sola), el sistema manda «Son S/ X» y los números. Sin versión, no.
        const ops = verProducto(e.producto, e.neg, e.oferta).opciones as any[];
        const elegida = ops.length === 1 ? ops[0] : ops.find((o) => o.nombre === st.ficha.opcion?.valor);
        if (!elegida) return { ok: false, nota: `Todavía no eligió la versión: pregúntale cuál quiere (${ops.map((o) => `${o.nombre} ${dinero("S/", o.precio_oferta ?? o.precio)}`).join(" o ")}) antes de mandarle los datos.` };
        if (!st.acciones.some((a) => a.tipo === "pedir_datos_pago")) st.acciones.push({ tipo: "pedir_datos_pago", datos: { version: elegida.nombre } });
        return { ok: true, nota: "Listo: el sistema le manda el monto y los datos de pago justo debajo de tu mensaje. Tu mensaje: confirma en una línea lo que se lleva y pídele la captura del pago. No escribas números, titulares ni «están arriba»." };
      }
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
const RE_NO_SE = /(?<![\p{L}\p{N}])(no\s+(lo\s+)?sé(?![\p{L}\p{N}])(?!\s+(tu|tus|de\s+d[oó]nde|d[oó]nde|en\s+qu[eé]|cu[aá]l\s+es\s+tu|a\s+qu[eé])(?![\p{L}]))|no\s+(tengo|tenemos|manejamos|contamos\s+con)\s+(esa|ese|la|el|un|una)\s+(informaci[oó]n|dato|cifra|medida)|ese\s+dato\s+no\s+lo\s+tengo|no\s+cuento\s+con\s+(esa|ese)\s+(informaci[oó]n|dato)|no\s+(tengo|tenemos|cuento\s+con)\s+(fotos?|videos?|im[aá]genes)(?![\p{L}]))/iu;
// (+ «no tengo fotos ni videos» — batería fija 5-dic: Rodrigo no quiere ningún «no tengo»)
const RE_PROMESA = /\b(abajo|aqu[ií]\s+abajo|a\s+continuaci[oó]n)\b[^.\n]{0,25}\b(dejo|paso|env[ií]o|mando|tienes|ves|van|est[aá]n)\b|\bte\s+lo\s+confirmo\s+(luego|despu[eé]s|m[aá]s\s+tarde)\b/i;
// «No te doy los lúmenes porque no lo indica» (piloto 3-dic): un «no sé» disfrazado.
const RE_NO_INDICA = /(?<![\p{L}\p{N}])(no\s+(lo\s+|la\s+)?(indica|especifica|menciona|detalla)|no\s+(te\s+)?(puedo\s+dar|doy|tengo)\s+(los|las|el|la|ese|esa|esos|esas)\b[^.\n]{0,20}\b(exact|dato|informaci)|no\s+viene\s+especificad)/iu;
const RE_CALLE = /(?<![\p{L}])(av\.?|avda\.?|avenida|jr\.?|jir[oó]n|calle|psje\.?|pasaje|carretera|ctra\.?|prolongaci[oó]n|prol\.?)\s+[^\n,;:()]{2,40}?\d+/giu;
function normDir(s: string): string {
  return String(s ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9\s]/g, " ")
    .replace(/\bavenida\b|\bavda\b/g, "av").replace(/\bjiron\b/g, "jr").replace(/\bprolongacion\b/g, "prol")
    .replace(/\b(n|nro|no|numero)\b/g, " ").replace(/\s+/g, " ").trim();
}
function revisar(texto: string, st: { e: EntradaCerebro; ficha: FichaCliente; montos: Set<number>; acciones: Accion[]; vistas?: string[]; anoto?: boolean; ultimaCiudad?: string; nombresVistos?: string[] }): string[] {
  const v: string[] = [];
  // ❓ Una sola pregunta por mensaje (regla 3). Medido 6-dic: «¿Quieres que te cuente las versiones? *¿Cuál te queda
  // mejor?*» — dos preguntas seguidas, la segunda copiada del ejemplo de negritas del prompt.
  if ((texto.match(/¿[^¿?]{2,}\?/g) ?? []).length >= 2) {
    v.push("Hiciste más de una pregunta. Deja UNA sola, la que más ayuda a avanzar, al final del mensaje.");
  }
  // 🗺️ Lugar ambiguo sin preguntar de cuál es (ver cobertura_envio): no se supone ni se sigue con precios.
  {
    const amb: string[] = (st as any).lugarAmbiguo ?? [];
    if (amb.length && (!/\?/.test(texto) || /^\s*🔹/mu.test(texto) || /(?<![\p{L}])si\s+es\s+(el|la|de|del)?\s*\p{L}/iu.test(texto))) {
      v.push(`Su lugar se puede leer de varias formas (${amb.join(" · ")}): tu ÚNICA pregunta tiene que ser de cuál es, nombrando las opciones. No supongas («si es…») ni sigas con precios todavía.`);
    }
  }
  // 💳 Digital: prometer los datos o pedir la captura sin que el sistema los mande deja al cliente sin número (la
  // familia «el motor calla y la IA promete»). Respaldo de la regla 1 del prompt (6-dic).
  if (esDigitalE(st.e)) {
    const pidio = st.acciones.some((a) => a.tipo === "pedir_datos_pago");
    if (!pidio && !st.e.datosPagoEnviados && /(te\s+(paso|env[ií]o|mando|dejo|comparto)\s+(los\s+|el\s+)?(datos|n[uú]mero|yape|plin|cuenta)|(abajo|aqu[ií])\s+(te\s+)?(van|est[aá]n|tienes|dejo)\s+los\s+datos|m[aá]ndame\s+(la\s+|tu\s+)?(captura|foto|comprobante))/i.test(texto)) {
      v.push("Prometiste los datos de pago o pediste la captura sin llamar a pedir_datos_pago. Si ya quiere comprar (y eligió versión), llama a pedir_datos_pago ahora; si no, quita esa frase.");
    }
    if (/(est[aá]n|los\s+tienes|te\s+los\s+(pas[eé]|mand[eé]))\s+(m[aá]s\s+)?arriba/i.test(texto)) {
      v.push("No digas que los datos están arriba: si los pide, llama a pedir_datos_pago y se le reenvían.");
    }
  }
  // 🚚 Envío que se cobra aparte: si ya sabemos su zona y cuántas quiere, el total que se le dice tiene que llevar el
  // envío (5-dic, batería de variantes: «1 lámpara por S/ 79» en Surco, con S/ 10 de envío → eran S/ 89).
  {
    const zonaR = st.ficha.zona?.valor;
    const envR = zonaR === "lima" || zonaR === "provincia" ? Number(st.e.envioCobro?.[zonaR]) || 0 : 0;
    const cantR = Number(String(st.ficha.cantidad?.valor ?? "").replace(/\D/g, ""));
    if (envR > 0 && cantR >= 1 && !/^\s*🔹/mu.test(texto)) {
      const t: any = calcularTotal(st.e.producto, cantR, { oferta: st.e.oferta });
      if (t?.ok) {
        const conEnv = Math.round((t.total + envR) * 100) / 100;
        const dichos = [...texto.matchAll(/S\/\s*([\d]+(?:[.,]\d{1,2})?)/g)].map((m) => Number(m[1].replace(",", ".")));
        st.montos.add(conEnv); st.montos.add(envR);
        if (dichos.includes(t.total) && !dichos.includes(conEnv)) {
          v.push(`El total tiene que llevar el envío: ${cantR} por S/ ${t.total} + S/ ${envR} de envío = *S/ ${Number.isInteger(conEnv) ? conEnv : conEnv.toFixed(2)}*. Dilo así (el total con envío).`);
        }
      }
    }
  }
  // «sin pagar nada en la agencia» / «ahí no pagas nada»: suena raro y nadie lo preguntó (5-dic, Rodrigo). Respaldo del
  // prompt: si lo escribe igual, se reescribe sin esa frase.
  if (/(sin\s+pagar|no\s+pagas?|no\s+tienes\s+que\s+pagar)\s+nada/i.test(texto) && /agencia|recog|ah[ií]/i.test(texto)) {
    v.push("Quita lo de «no pagas nada en la agencia» / «sin pagar nada»: suena raro. Si te preguntó cómo paga el resto, di solo «el resto me lo pagas por acá cuando llegue y te paso tu clave para recogerlo».");
  }
  // Repite casi igual su mensaje anterior: el cliente dijo algo nuevo y no se le contestó (ronda 9, 5-dic: «yo solo pago
  // contraentrega» → la misma lista de distritos otra vez). Mide parecido de palabras, no busca frases; si de verdad pidió
  // la lista otra vez, la reescritura la vuelve a mostrar.
  {
    const ant = [...st.e.historial].reverse().find((t) => t.rol === "bot")?.texto ?? "";
    const pal = (x: string) => new Set(x.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").match(/[a-z0-9]{3,}/g) ?? []);
    const a = pal(ant), b = pal(texto);
    if (a.size >= 8 && b.size >= 8) {
      let com = 0; for (const w of b) if (a.has(w)) com++;
      if (com / Math.min(a.size, b.size) >= 0.75) {
        v.push(`Tu respuesta repite casi igual tu mensaje anterior. Lo PRIMERO es contestar lo que te dijo en su último mensaje («${st.e.mensaje.slice(0, 160)}»); después sigue con la venta. Solo si te pidió ver otra vez la lista, vuélvela a mostrar.`);
      }
    }
  }
  // Si la herramienta trajo sedes para elegir y todavía no eligió, el mensaje TIENE que mostrarlas (batería 5-dic: «en
  // Cayma hay 2 sedes, ¿en cuál distrito…?» / «wanchaq» → «dime tu distrito», sin listarlas).
  {
    const porMostrar: string[] = (st as any).sedesPorMostrar ?? [];
    const n = (x: string) => normDir(String(x ?? "").replace(/\(.*?\)/g, " "));
    if (porMostrar.length >= 2 && !st.ficha.sede && !porMostrar.some((x) => n(texto).includes(n(x)))) {
      v.push(`Tenías sedes para mostrarle y no las pusiste. Muéstralas en este mensaje, una por línea «📍 *NOMBRE* — referencia»: ${porMostrar.join(" · ")}. No le pidas otra vez el distrito.`);
    }
  }
  // Cada «📍 *NOMBRE*» tiene que ser una sede o un distrito REAL de su ciudad (4-dic, Probar de Rodrigo: inventó
  // «📍 *Florencia de Mora* — Av. América Sur» y «📍 *Trujillo* — Av. América Norte», y salieron como botones).
  {
    const n = (x: string) => normDir(String(x ?? "").replace(/\(.*?\)/g, " "));
    const reales = new Set<string>((st.nombresVistos ?? []).map(n).filter(Boolean));
    for (const lugar of [st.ficha.ciudad?.valor, st.ultimaCiudad, st.ficha.distrito?.valor]) {
      if (!lugar) continue;
      for (const a of listaDeSedes(lugar).ags) { reales.add(n(a.l)); reales.add(n(a.t)); }
    }
    for (const m of texto.matchAll(/^\s*📍\s*\*([^*\n]+)\*/gmu)) {
      const nom = n(m[1]);
      if (nom && ![...reales].some((r) => r === nom || r.startsWith(nom + " ") || nom.startsWith(r + " "))) {
        v.push(`Pusiste «${m[1].trim()}» como sede, y no es una sede real de su ciudad: ninguna sede real se llama así. Las sedes salen SOLO de la herramienta agencias: usa las que te devuelva (nombre tal cual).`);
        break;
      }
    }
  }
  // «Ya anoté la sede» sin haber anotado nada (4-dic, Cusco: dijo «ya anoté AV PACHACUTEC» sin llamar a anotar_ficha →
  // la sede no quedó y la foto de la sede no salió).
  if (!st.anoto && /(?<![\p{L}])(anot[eé]|anotad[oa]s?|lo apunt[eé]|qued[oó] registrad)(?![\p{L}])/iu.test(texto)) {
    v.push("Dices que anotaste un dato pero no lo guardaste: llama a anotar_ficha con ese dato (o no digas que lo anotaste).");
  }
  // Lista de precios incompleta sin que haya elegido cantidad (4-dic: a «¿cuánto está?» puso solo «🔹 1 lámpara — S/ 79 ⭐»
  // y el cliente tuvo que preguntar «¿no hay promociones?»).
  {
    const nOps = verProducto(st.e.producto, st.e.neg, st.e.oferta).opciones.length;
    const nLista = (texto.match(/^\s*🔹/gmu) ?? []).length;
    if (!st.ficha.cantidad?.valor && nLista > 0 && nLista < nOps) {
      v.push(`Mostraste ${nLista} de las ${nOps} opciones de precio. Si no eligió cuántas, muéstrale TODAS (una línea 🔹 por opción) y no calcules el total de una sola.`);
    } else if (!st.ficha.cantidad?.valor && nLista > 0 && (/^\s*\*?(total:?\s*)?\*?S\/\s?\d+(?:[.,]\d{1,2})?\*?\s*$/imu.test(texto) || /(?<![\p{L}])total(?![\p{L}])/iu.test(texto))) {
      v.push("Debajo de la lista de precios pusiste un total suelto, y todavía no eligió cuántas: quítalo.");
    }
  }
  // Da por elegida una sede que el cliente no eligió (ronda 7: a un «si» frente a 2 sedes, «Perfecto, recoges en
  // *HUANCAVELICA*» sin anotar nada). Si no hay sede en la ficha, no se puede afirmar una.
  if (st.ficha.zona?.valor === "provincia" && !st.ficha.sede && /(?<![\p{L}])(recoges|recoger[aá]s|recogerlo|recogerla)\s+en\s+(la\s+(sede|agencia)\s+)?\*/iu.test(texto)) {
    v.push("Diste por elegida una sede y el cliente todavía no eligió ninguna: pregúntale cuál prefiere de la lista (no la des por hecha).");
  }
  // Sin disculpas ni «me confundí» (regla de Rodrigo; ronda 6: un error interno de la herramienta terminó en «Lamento, me
  // confundí con un dato» al cliente).
  if (/(?<![\p{L}])(lamento|lo\s+siento|perd[oó]n|disculp[aeo]|me\s+confund[ií]|me\s+equivoqu[eé])(?![\p{L}])/iu.test(texto)) {
    v.push("No pidas disculpas ni digas que te equivocaste o te confundiste: escribe directo el mensaje correcto.");
  }
  // Preguntó el precio y el mensaje no trae ningún precio (ronda 6: «¿precio?» → «¿quieres 1 o el pack?»).
  if (/(?<![\p{L}])(precio|precios|cu[aá]nto\s+(est[aá]|cuesta|vale|sale|es))(?![\p{L}])/iu.test(st.e.mensaje) && !/S\/\s?\d/.test(texto)) {
    v.push("Te preguntó el precio y no lo diste: pon las opciones con su precio (lista 🔹).");
  }
  if (NOMBRES_TOOLS.some((n) => texto.includes(n))) {
    v.push("Escribiste el nombre de una herramienta dentro del mensaje. Las herramientas se LLAMAN, no se escriben: llámala de verdad y deja en el mensaje solo lo que lee el cliente.");
  }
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
      // Palabra por palabra (no como frase seguida): «*HUANCAVELICA JR. OROPEZA (POR DEFINIR)* — Av. Andrés…» se leía
      // «jr oropeza av andres…» y no calzaba con «…oropeza por definir av andres…» (falso positivo, 4-dic).
      const pal = normDir(m[0]).split(" ").filter((w) => w.length >= 3 || /\d/.test(w));
      if (pal.length >= 2 && !conocidas.some((k) => { const ks = new Set(k.split(" ")); return pal.every((w) => ks.has(w)); })) {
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

// ── Lector de datos del mensaje (salida estructurada, barato) ──
const ESQUEMA_DATOS = {
  type: "object", additionalProperties: false,
  properties: {
    cantidad: { type: ["integer", "null"] },
    cantidad_decidida: { type: "boolean" },
    nombre: { type: ["string", "null"] }, celular: { type: ["string", "null"] }, dni: { type: ["string", "null"] },
    direccion: { type: ["string", "null"] }, referencia: { type: ["string", "null"] },
    variante: { type: ["string", "null"] },
  },
  required: ["cantidad", "cantidad_decidida", "nombre", "celular", "dni", "direccion", "referencia", "variante"],
};
async function extraerDatos(e: EntradaCerebro, ultimoBot: string): Promise<Record<string, unknown>> {
  const model = "gpt-4.1-mini";
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    signal: AbortSignal.timeout(12_000),   // ⏱️ el lector es un extra: si tarda, se sigue sin él
    method: "POST",
    headers: { Authorization: `Bearer ${e.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model, temperature: 0, max_tokens: 150,
      response_format: { type: "json_schema", json_schema: { name: "datos", strict: true, schema: ESQUEMA_DATOS } },
      messages: [
        { role: "system", content: "Lees el ÚLTIMO mensaje de un cliente de una tienda por WhatsApp y sacas SOLO los datos que él da ahí, tal cual. El mensaje anterior del bot es solo contexto: nunca copies datos de ahí (por ejemplo, el nombre con el que el bot lo saludó). cantidad = cuántas unidades quiere; cantidad_decidida = true solo si la está pidiendo o confirmando («quiero 2», «2 unidades», «3 lámparas», «sí, 2», «dame 1», o la cantidad suelta dentro de un mensaje con sus datos), false si solo pregunta precios («¿cuánto son 2?»). Si contesta «sí» a una pregunta del bot que proponía una cantidad, esa es la cantidad (decidida). nombre = su nombre completo; celular y dni si los da; direccion SOLO si es una dirección de calle (avenida, jirón, calle, mz, lote, número), nunca una ciudad o distrito suelto; referencia SOLO si da una referencia de su dirección de entrega («cerca del mercado», «frente al colegio»), nunca su ciudad, su distrito ni lo que contesta a una pregunta de «¿de cuál?». variante = la talla, color o modelo del producto que elige en este mensaje, tal cual lo escribe («negras», «talla M», «la blanca»); null si no lo dice. Lo que no dice, null. Nunca inventes." },
        { role: "user", content: `Mensaje anterior del bot: «${ultimoBot.slice(0, 600)}»\nMensaje del cliente: «${e.mensaje.slice(0, 600)}»` },
      ],
    }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(`extraer ${r.status}`);
  const u = d?.usage ?? {};
  if (e.anotarUso) await e.anotarUso(model, Number(u.prompt_tokens ?? 0), Number(u.completion_tokens ?? 0), Number(u?.prompt_tokens_details?.cached_tokens ?? 0)).catch(() => {});
  return JSON.parse(String(d?.choices?.[0]?.message?.content ?? "{}"));
}

// ── Llamada al proveedor ──
// ⏱️ Tiempos límite (4-dic, auditoría: las llamadas a OpenAI no tenían ninguno). Una llamada colgada dejaba al cliente sin
// respuesta hasta que la función moría (~150 s). Ahora: 20 s por llamada y 45 s para el turno entero; si se pasa, el
// error sube a runVendedorV3 y contesta el motor de siempre.
const TOPE_LLAMADA_MS = 20_000, TOPE_TURNO_MS = 45_000;
async function llamar(e: EntradaCerebro, messages: any[], conHerramientas: boolean, pedido = false): Promise<any> {
  const model = e.model || "gpt-4.1-mini";
  const t0 = Number((e as any)._t0) || Date.now();
  const queda = TOPE_TURNO_MS - (Date.now() - t0);
  if (queda < 3_000) throw new Error("cerebro: se acabó el tiempo del turno");
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    signal: AbortSignal.timeout(Math.min(TOPE_LLAMADA_MS, queda)),
    method: "POST",
    headers: { Authorization: `Bearer ${e.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model, messages, temperature: 0.4, max_tokens: 700, ...(conHerramientas ? { tools: toolsDe(e, pedido), tool_choice: "auto", parallel_tool_calls: true } : {}) }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(`cerebro ${r.status}: ${JSON.stringify(d?.error ?? d).slice(0, 200)}`);
  const u = d?.usage ?? {};
  if (e.anotarUso) await e.anotarUso(model, Number(u.prompt_tokens ?? 0), Number(u.completion_tokens ?? 0), Number(u?.prompt_tokens_details?.cached_tokens ?? 0)).catch(() => {});
  return d?.choices?.[0]?.message ?? {};
}

export async function responderVendedor(e: EntradaCerebro): Promise<SalidaCerebro> {
  (e as any)._t0 = Date.now();   // reloj del turno (ver TOPE_TURNO_MS)
  const st = { e, ficha: { ...e.ficha } as FichaCliente, acciones: [] as Accion[], montos: new Set<number>(), pedido: !!e.pedidoCreado, vistas: [] as string[], anoto: false, ultimaCiudad: "", nombresVistos: [] as string[] };
  for (const m of e.montosExtra ?? []) if (Number.isFinite(Number(m))) st.montos.add(Number(m));
  const trazas: string[] = [];
  // (6-dic) Digital: en qué va la venta, para la nota de cada turno (en vez de «qué datos faltan»).
  const estadoDigital = () => {
    const ops = verProducto(e.producto, e.neg, e.oferta).opciones as any[];
    const elegida = ops.length === 1 ? ops[0] : ops.find((o) => o.nombre === st.ficha.opcion?.valor);
    return `(dato interno) ${elegida ? `versión: ${elegida.nombre} (${dinero("S/", elegida.precio_oferta ?? elegida.precio)})` : "todavía NO eligió versión"}` +
      ` · datos de pago: ${e.datosPagoEnviados ? "ya se le mandaron (si los pide de nuevo, pedir_datos_pago)" : "todavía no se le mandaron"}` +
      (e.notaMotor ? ` · ${e.notaMotor}` : "");
  };
  const fichaTexto = () => Object.keys(st.ficha).length
    ? Object.entries(st.ficha).map(([k, v]) => `${k}: ${v.valor}${v.fuente === "supuesto" ? " (supuesto, confírmalo)" : ""}`).join(" · ")
    : "(vacía)";
  // Qué falta para el pedido: con todo completo, se le dice que lo cree (examen 3-dic: tenía todos los datos de Lima y
  // escribió «tu pedido está en proceso» sin crearlo).
  const faltanTexto = () => faltanPara(st.ficha, e.variantes ?? []);
  let avisoDatos = "";
  // 🔢 «el 2» / «la primera» justo después de una lista «📍 *…*»: es la opción de ESA lista, no la cantidad (batería fija
  // 5-dic, Huancavelica: «el 2» → «Perfecto, 2 lámparas»).
  {
    // La lista más reciente de los últimos 3 mensajes del bot (ronda 8: «¿en cuál de las dos sedes?» sin repetir la lista
    // y «el 2» se leyó como 2 lámparas). Si después salió una lista de PRECIOS (🔹), el número es de esa, no de las sedes.
    const botsRec = e.historial.filter((t) => t.rol === "bot").slice(-3).reverse();
    let items: string[] = [];
    for (const b of botsRec) {
      if (/^\s*🔹/mu.test(b.texto)) break;
      const it = [...b.texto.matchAll(/^\s*📍\s*\*([^*\n]+)\*/gmu)].map((m) => m[1].trim());
      if (it.length >= 2) { items = it; break; }
    }
    const ORD: Record<string, number> = { primer: 1, primera: 1, primero: 1, segunda: 2, segundo: 2, tercera: 3, tercero: 3, tercer: 3, cuarta: 4, cuarto: 4, quinta: 5, quinto: 5, sexta: 6, sexto: 6 };
    const m = e.mensaje.trim().toLowerCase().match(/^(?:el|la|en\s+la|en\s+el|opci[oó]n)?\s*(\d{1,2}|primer[oa]?|segund[oa]|tercer[oa]?|cuart[oa]|quint[oa]|sext[oa])\s*(?:opci[oó]n|sede|agencia|distrito)?\s*[.!]?$/);
    if (items.length >= 2 && m) {
      const n = /^\d+$/.test(m[1]) ? Number(m[1]) : ORD[m[1]] ?? 0;
      if (n >= 1 && n <= items.length) {
        const elegido = items[n - 1];
        trazas.push(`🔢 «${e.mensaje.trim()}» = opción ${n} de la lista: ${elegido}`);
        e.mensaje = elegido;   // lo que sigue (sede por su nombre, la IA) lo ve como si lo hubiera escrito
        (st as any).eligioDeLista = true;   // …pero no es «otro lugar» (ronda 9: la sede «…OROPEZA» quedó como ciudad)
        avisoDatos += ` · Su «${m[0]}» es la opción ${n} de la lista que le mostraste: ${elegido} (no es una cantidad).`;
        const ciudadL = st.ficha.ciudad?.valor ?? "";
        const ag = st.ficha.zona?.valor === "provincia" && ciudadL ? sedeDeLaLista(elegido, ciudadL) : null;
        if (ag && st.ficha.sede?.valor !== ag.l) { st.ficha.sede = { valor: ag.l, fuente: "cliente" }; st.anoto = true; }
      }
    }
  }
  // 🧾 Antes de contestar: lo que el cliente DIO en este mensaje queda anotado, aunque la IA principal se olvide de
  // llamar a anotar_ficha (4-dic, Probar de Rodrigo: «2 unidades» → «anoté 2 unidades» sin anotarlo → «¿quieres 2?» →
  // «si ya te dije 2 unidades, ¿qué no entiendes?»). Lo decide una IA (no una lista de palabras) y se valida igual.
  if (!st.pedido && !esDigitalE(e)) {   // (digital: no hay cantidad ni datos que leer)
    try {
      const ult = [...e.historial].reverse().find((t) => t.rol === "bot")?.texto ?? "";
      const dx = await extraerDatos(e, ult);
      const datos: Record<string, string> = {};
      for (const k of ["cantidad", "nombre", "celular", "dni", "direccion", "referencia"] as const) {
        const v = (dx as any)?.[k];
        if (v == null || String(v).trim() === "") continue;
        if (k === "cantidad" && !(dx as any)?.cantidad_decidida) continue;   // «¿cuánto son 2?» pregunta, no decide
        // La cantidad tiene que estar en SU mensaje (número o palabra, o «el pack/la oferta»), o ser un «sí» a una pregunta
        // del bot que proponía ESE número. Ronda 9 (5-dic, Huancavelica): contestó «si» a «¿cuál sede?» y el lector puso
        // cantidad 1 → «Perfecto, 1 lámpara» (eligió por el cliente).
        if (k === "cantidad") {
          const n = Number(v);
          const sinT = (x: string) => x.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
          const PAL: Record<number, string> = { 1: "un|uno|una|unita|unidad", 2: "dos|par|parcito", 3: "tres", 4: "cuatro", 5: "cinco", 6: "seis", 7: "siete", 8: "ocho", 9: "nueve", 10: "diez", 12: "docena" };
          const tiene = (txt: string) => new RegExp(`(^|[^0-9])${n}([^0-9]|$)`).test(txt) || (!!PAL[n] && new RegExp(`(^|[^a-z])(${PAL[n]})([^a-z]|$)`).test(txt));
          const msgC = sinT(e.mensaje);
          const preguntasBot = sinT(ult).match(/[^?.!\n]*\?/g) ?? [];
          const ok = tiene(msgC) || /(^|[^a-z])(pack|oferta|promo|promocion|combo|paquete)([^a-z]|$)/.test(msgC)
            || (/^\s*(si|sii+|ya|ok|okey|dale|claro|listo|perfecto|de acuerdo|esta bien|ya pues)\b/.test(msgC) && preguntasBot.some(tiene));
          if (!Number.isFinite(n) || n <= 0 || !ok) { trazas.push(`🧾 cantidad ${v} descartada: no la escribió el cliente`); continue; }
        }
        // Un nombre más corto que el que ya teníamos no lo pisa (4-dic: mandó solo su celular y el lector tomó «Percy»
        // del mensaje del bot; el pedido salió a nombre de «Percy» en vez de «Percy Rodrigo Flores Nuñez»).
        if (k === "nombre") {
          const ya = String(st.ficha.nombre?.valor ?? "").trim();
          const nuevoN = String(v).trim().split(/\s+/);
          if (ya && nuevoN.length < ya.split(/\s+/).length) continue;
          if (!e.mensaje.toLowerCase().includes(nuevoN[0].toLowerCase())) continue;   // tiene que estar en SU mensaje
        }
        // En provincia no hay dirección: «AV TAHUANTINSUYO» era el nombre de la sede (4-dic).
        if ((k === "direccion" || k === "referencia") && st.ficha.zona?.valor === "provincia") continue;
        datos[k] = String(v).trim();
      }
      // 🎨 La talla/color que eligió («quiero 2 negras»): se busca en el catálogo de cada variante (5-dic, batería de
      // variantes: la IA decía «el negro está disponible» sin anotarlo y después lo volvía a preguntar).
      const dichoV = String((dx as any)?.variante ?? "").trim();
      if (dichoV && (e.variantes ?? []).length) {
        const trozos = [dichoV, ...dichoV.split(/[,;/]|\s+y\s+|\s+/)].map((x) => x.trim()).filter((x) => x.length >= 1 && (x === dichoV || !/^\d+$/.test(x)));   // «2 negras»: el 2 es la cantidad, no la talla 2
        for (const v of e.variantes ?? []) {
          if (st.ficha[v.clave]?.valor || !v.valores.length) continue;
          const val = trozos.map((t) => valorDeVariante(v, t)).find(Boolean);
          if (val) datos[v.clave] = val;
        }
      }
      if (Object.keys(datos).length) {
        const res = ejecutar("anotar_ficha", { datos, fuente: "cliente" }, st);
        trazas.push(`🧾 datos del mensaje: ${JSON.stringify(datos)} → ${JSON.stringify((res as any)?.errores ?? "ok")}`);
        if ((res as any)?.errores?.length) avisoDatos = ` · OJO con lo que dio en este mensaje: ${(res as any).errores.join(" ")}`;
      }
    } catch (err) { trazas.push(`🧾 no se pudieron leer los datos: ${String((err as any)?.message ?? err).slice(0, 120)}`); }
  }
  // 🗺️ Su LUGAR, resuelto antes de que hable la IA (batería fija 5-dic: con «san borja», «miraflores», «pucusana, ¿me lo
  // traen?» o «la victoria, chiclayo» la IA a veces no llamaba a cobertura_envio — tomó San Borja como «referencia» y
  // preguntó «¿Lima o provincia?»). Solo si todavía no se sabe su zona, con mensajes cortos, y solo si el padrón/la lista
  // de reparto lo reconoce como lugar (no es una lista de palabras: es la misma herramienta que usaría la IA).
  if (!st.pedido && !esDigitalE(e) && (!st.ficha.zona || (st.ficha.zona.valor === "provincia" && !st.ficha.ciudad)) && e.mensaje.trim().split(/\s+/).length <= 9) {
    const seg = e.mensaje.split(/[?¿!.]/)[0].trim();
    const sinPre = (x: string) => x.replace(/^\s*(hola[,\s]*)?(soy|vivo|estoy|somos|es|ser[ií]a|mejor)?\s*(de|en|desde|por|para|a)?\s+/i, "").trim();
    // (primero SIN el «de»: «de junin» resolvía como lugar y la ciudad quedaba «de junin» — batería 5-dic)
    const cands = [...new Set([sinPre(seg), seg, sinPre(seg.split(",")[0])].filter((x) => x && x.length >= 3))];
    for (const c of cands) {
      const pre: any = coberturaEnvio(c, e.neg);
      if (!["lima", "provincia", "ambiguo", "lima_sin_reparto", "lima_sin_distrito"].includes(pre?.tipo)) continue;
      const res: any = ejecutar("cobertura_envio", { lugar: c }, st);
      (st as any).coberturaPre = { lugar: c, res };
      // …y si el lector lo había anotado como «referencia» (San Borja), se borra: es su lugar, no una referencia.
      if (st.ficha.referencia && limpiaZonaTxt(st.ficha.referencia.valor).includes(limpiaZonaTxt(c).split(",")[0])) delete st.ficha.referencia;
      trazas.push(`🗺️ lugar del mensaje: «${c}» → ${res?.tipo}`);
      avisoDatos += ` · El cliente dijo su lugar y ya se consultó cobertura_envio(«${c}»): ${JSON.stringify(res).slice(0, 1800)}. Úsalo tal cual (no lo vuelvas a pedir ni preguntes «¿Lima o provincia?») y contesta primero todo lo que preguntó en su mensaje.`;
      break;
    }
  }
  // 🔁 Ya tenía su lugar y el mensaje nombra OTRO («perdón, me equivoqué, es para Huancayo»): se le avisa a la IA con lo
  // que diría la cobertura, para que corrija (batería 5-dic: siguió con Cusco). No se anota solo: si está corrigiendo o
  // solo lo menciona lo decide la IA.
  // Si lo que escribió es una SEDE de su lista (o la eligió por número), no es otro lugar: es la sede (ronda 9, 5-dic).
  const esSedeSuya = !!st.ficha.ciudad?.valor && st.ficha.zona?.valor === "provincia" && !!sedeDeLaLista(e.mensaje, st.ficha.ciudad.valor);
  if (!st.pedido && !(st as any).coberturaPre && !(st as any).eligioDeLista && !esSedeSuya && st.ficha.zona && !/[0-9]/.test(e.mensaje) && e.mensaje.trim().split(/\s+/).length <= 10) {
    const partes = e.mensaje.split(/[?¿!.,]/).map((x) => x.trim()).filter(Boolean);
    const sinPre2 = (x: string) => x.replace(/^\s*(soy|vivo|estoy|es|ser[ií]a|mejor|ahora)?\s*(de|en|desde|por|para|a)?\s+/i, "").trim();
    const actual = limpiaZonaTxt(`${st.ficha.ciudad?.valor ?? ""} ${st.ficha.distrito?.valor ?? ""}`);
    for (const p of [...partes].reverse()) {
      const c = sinPre2(p);
      if (c.length < 3 || actual.includes(limpiaZonaTxt(c))) continue;
      const r: any = coberturaEnvio(c, e.neg);
      if (r?.tipo === "lima" || r?.tipo === "provincia") {
        trazas.push(`🔁 nombra otro lugar: «${c}» → ${r.tipo}`);
        avisoDatos += ` · Su mensaje nombra otro lugar: «${c}» (${r.tipo === "lima" ? "Lima, a domicilio" : "provincia por Shalom"}). Si está corrigiendo dónde está, llama a cobertura_envio con «${c}» y sigue con el nuevo lugar (sin disculparte).`;
        break;
      }
    }
  }
  // 🏘️ Ya sabemos su ciudad (provincia) y nombra uno de sus DISTRITOS («wanchaq», «la de cayma», «por florencia de mora»):
  // las sedes de ese distrito (o las más cercanas) se buscan ya, antes de que hable la IA (batería 5-dic: «wanchaq» →
  // «dime en qué distrito vives…» sin mostrar las 3 sedes que había).
  if (!st.pedido && !(st as any).coberturaPre && st.ficha.zona?.valor === "provincia" && st.ficha.ciudad?.valor && !st.ficha.sede && e.mensaje.trim().split(/\s+/).length <= 6) {
    const ciudadD = st.ficha.ciudad.valor;
    const dist = e.mensaje.split(/[?¿!.,]/)[0].replace(/^\s*(soy|vivo|estoy)?\s*(de|en|por|cerca\s+de)?\s*(la|el)?\s+(de\s+)?/i, "").trim();
    if (dist.length >= 3) {
      let ags: { t: string; p: string }[] = [];
      try { ags = listaDeSedes(ciudadD).ags as any; } catch { ags = []; }
      const n = limpiaZonaTxt(dist);
      let esDistrito = ags.some((a) => limpiaZonaTxt(a.t) === n || limpiaZonaTxt(a.t).endsWith(" " + n));
      if (!esDistrito) {
        try { esDistrito = provinciasDeDistrito(dist).some((p) => ags.some((a) => limpiaZonaTxt(a.p) === limpiaZonaTxt(p.prov))); } catch { /* sin padrón */ }
      }
      if (esDistrito) {
        const ra: any = ejecutar("agencias", { ciudad: ciudadD, distrito: dist }, st);
        trazas.push(`🏘️ distrito de su ciudad: «${dist}» → ${ra?.modo} (${(ra?.sedes ?? []).length} sedes)`);
        avisoDatos += ` · Nombró el distrito ${dist} de su ciudad; ya se consultó agencias: ${JSON.stringify(ra).slice(0, 1800)}. Muéstrale esas sedes en ESTE mensaje según su nota (no le vuelvas a pedir el distrito).`;
      }
    }
  }
  // 📍 Ciudad con UNA sola sede y todavía sin sede: queda anotada y se le dice directo (4-dic, Andahuaylas: la IA no
  // consultaba agencias y preguntaba «¿quieres que te confirme la sede?» turno tras turno).
  if (!st.pedido && st.ficha.zona?.valor === "provincia" && st.ficha.ciudad?.valor && !st.ficha.sede) {
    const ra: any = ejecutar("agencias", { ciudad: st.ficha.ciudad.valor }, st);
    if ((st.ficha as any).sede && ra?.sedes?.[0]) {
      const s0 = ra.sedes[0];
      trazas.push(`📍 única sede de ${st.ficha.ciudad.valor}: ${(st.ficha as any).sede?.valor}`);
      avisoDatos += ` · La ÚNICA sede de Shalom en su ciudad es ${s0.nombre} (${[s0.direccion, s0.referencia].filter(Boolean).join(", ")}) y ya quedó anotada: si todavía no se la dijiste, díselo directo en este mensaje (sin preguntarle si la quiere ver).`;
    }
  }
  const adelantoS = Number(e.neg.entregas?.adelanto_default) || 0;
  const yaDijoAdelanto = e.historial.some((t) => t.rol === "bot" && /adelanto/i.test(t.texto));
  const avisoAdelanto = !st.pedido && adelantoS > 0 && st.ficha.zona?.valor === "provincia" && st.ficha.cantidad?.valor && !yaDijoAdelanto
    ? `Cuando le pidas los datos, justo después de confirmarle lo que eligió y su total, dile en UNA línea corta que para separarlo solo es un adelanto de *S/ ${adelantoS}* y el resto lo paga cuando el pedido llegue a su agencia. Nada más del pago.`
    : "";
  const messages: any[] = [
    { role: "system", content: sistema(e) },
    ...e.historial.slice(-16).map((t) => ({ role: t.rol === "cliente" ? "user" : "assistant", content: t.texto })),
    // 💳 El adelanto, UNA vez y antes de que dé sus datos (4-dic, Rodrigo: «¿en algún momento le informa sobre el
    // adelanto?» — tras acortar todo, se enteraba recién después de dar nombre, celular y DNI).
    ...(avisoAdelanto ? [{ role: "system", content: avisoAdelanto }] : []),
    { role: "system", content: `Ficha del cliente ahora (ya incluye lo que dio en su último mensaje): ${fichaTexto()}${"" /* (5-dic) */}${st.pedido ? (e.esperandoAdelanto ? " · PEDIDO YA CREADO y FALTA QUE PAGUE EL ADELANTO: los datos de pago YA se le mandaron arriba (no le ofrezcas mandarlos; si los pide de nuevo, pedir_datos_pago). El pedido NO está confirmado hasta que pague: si escribe, recuérdale con cariño que mande la captura del adelanto." : " · PEDIDO YA CREADO") : ` · ${esDigitalE(e) ? estadoDigital() : faltanTexto()}`}${avisoDatos} · LO PRIMERO: responde lo que te preguntó en su último mensaje (con el dato concreto) y recién después avanza la venta.` },
    { role: "user", content: e.mensaje },
  ];
  // La conversación con herramientas: la usan la respuesta y también las correcciones (4-dic: corrigiendo SIN
  // herramientas, la IA inventó «Jr. Oropesa 344» y dijo «ya anoté la sede» sin poder anotarla).
  const conHerramientas = async (msgs: any[], rondas: number): Promise<string> => {
    for (let ronda = 0; ronda < rondas; ronda++) {
      const msg = await llamar(e, msgs, true, st.pedido);
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (!calls.length) return String(msg.content ?? "").trim();
      msgs.push({ role: "assistant", content: msg.content ?? null, tool_calls: calls });
      for (const c of calls) {
        let args: any = {};
        try { args = JSON.parse(c.function?.arguments || "{}"); } catch { args = {}; }
        const res = ejecutar(c.function?.name, args, st);
        trazas.push(`🔧 ${c.function?.name}(${JSON.stringify(args)}) → ${JSON.stringify(res).slice(0, 300)}`);
        msgs.push({ role: "tool", tool_call_id: c.id, content: JSON.stringify(res) });
      }
    }
    const msg = await llamar(e, [...msgs, { role: "system", content: "Escribe ya tu mensaje al cliente con lo que tienes." }], false);
    return String(msg.content ?? "").trim();
  };
  // 📋 Eligió una sede por su NOMBRE (lo que manda la lista de WhatsApp al tocarla, o lo escribe tal cual): queda anotada
  // antes de que hable la IA. (4-dic, Cusco: a «AV PACHACUTEC» la IA escribió «anotar_ficha({…})» como TEXTO en vez de
  // llamarla, y la sede nunca quedó.) Solo con mensajes cortos y con UNA oficina que calce por nombre.
  {
    const ciudadS = st.ficha.ciudad?.valor ?? "";
    const corto = e.mensaje.trim().split(/\s+/).length <= 6;
    // …solo si esa sede estaba en la LISTA que se le acaba de mostrar (batería 5-dic: «soy de huancavelica» anotaba la
    // sede «HUANCAVELICA» porque se llama igual que la ciudad, y salía su foto sin que el cliente eligiera nada).
    const ultBotS = [...e.historial].reverse().find((t) => t.rol === "bot")?.texto ?? "";
    const listadas = [...ultBotS.matchAll(/^\s*📍\s*\*([^*\n]+)\*/gmu)].map((m) => normDir(m[1]));
    if (st.ficha.zona?.valor === "provincia" && ciudadS && corto && !st.pedido && listadas.length) {
      const ag = sedeDeLaLista(e.mensaje, ciudadS);
      const estaba = !!ag && listadas.some((x) => { const n = normDir(ag.l.replace(/\(.*?\)/g, " ")); return n.startsWith(x) || x.startsWith(n); });
      if (ag && estaba && normDir(ag.l).split(" ").some((w) => w.length >= 4 && normDir(e.mensaje).includes(w)) && st.ficha.sede?.valor !== ag.l) {
        st.ficha.sede = { valor: ag.l, fuente: "cliente" };
        st.anoto = true;
        trazas.push(`📋 sede anotada por su nombre: «${e.mensaje.slice(0, 60)}» → ${ag.l}`);
        messages.splice(messages.length - 1, 0, { role: "system", content: `En este mensaje el cliente eligió la sede ${ag.l}: ya quedó anotada (no la vuelvas a anotar). ${faltanTexto()}` });
      }
    }
  }
  let texto = await conHerramientas(messages, 5);
  // Hasta DOS correcciones, con las herramientas a mano. Si el problema es un precio o una sede, se le pone delante el
  // dato real (piloto 4-dic: «quiero 3» sin calcular_total → S/ 237; corregido a ciegas, S/ 227.5).
  for (let intento = 0; intento < 2; intento++) {
    const fallas = revisar(texto, st);
    if (!fallas.length) break;
    trazas.push(`🛡️ reescribir: ${fallas.join(" | ")} — escribió: «${texto.slice(0, 200)}»`);
    let extra = "";
    const cant = Number(soloDig(st.ficha.cantidad?.valor ?? ""));
    if (fallas.some((x) => x.includes("calcular_total")) && cant >= 1) {
      const calc = ejecutar("calcular_total", { cantidad: cant }, st);
      trazas.push(`🔧 calcular_total({"cantidad":${cant}}) (para corregir) → ${JSON.stringify(calc).slice(0, 300)}`);
      extra += `\nEl cálculo real para ${cant} (de calcular_total) es: ${JSON.stringify(calc)}. Usa SOLO estos montos y lo que diga su nota.`;
    }
    const ciudadF = st.ficha.ciudad?.valor || st.ultimaCiudad || st.ficha.distrito?.valor || "";
    if (fallas.some((x) => x.includes("ninguna sede real")) && ciudadF) {
      const ags = ejecutar("agencias", { ciudad: ciudadF }, st);
      trazas.push(`🔧 agencias({"ciudad":"${ciudadF}"}) (para corregir) → ${JSON.stringify(ags).slice(0, 300)}`);
      extra += `\nLas sedes reales (de agencias) son: ${JSON.stringify(ags)}. Sigue lo que diga su modo y usa solo estas, con su nombre y dirección tal cual.`;
    }
    const nuevo = await conHerramientas([...messages, { role: "assistant", content: texto },
      { role: "system", content: "Corrige tu mensaje antes de enviarlo (puedes usar las herramientas):\n- " + fallas.join("\n- ") + extra + "\nMantén el mismo tono, los emojis y el formato. Devuelve solo el mensaje corregido." }], 3);
    if (!nuevo) break;
    texto = nuevo;
  }
  // Nunca le llega al cliente el nombre de una herramienta escrito como texto («anotar_ficha({…})», 4-dic).
  texto = texto.replace(new RegExp(`\\b(${NOMBRES_TOOLS.join("|")})\\s*\\([^)]*\\)?\\)?`, "g"), "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  // 📍 Opciones de la herramienta escritas sin el formato de lista («- Callería», «1. Yarinacocha», «• SEDE — ref»): se
  // les pone «📍 *NOMBRE*» para que salgan como botones (antes, a veces, la lista de distritos llegaba como texto suelto).
  {
    const ops: string[] = (st as any).opcionesLista ?? [];
    if (ops.length >= 2) {
      const nz = (x: string) => x.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
      const porNombre = new Map(ops.map((o) => [nz(o), o]));
      let cambiadas = 0;
      const lineas = texto.split("\n").map((ln) => {
        if (/^\s*📍\s*\*/u.test(ln)) return ln;
        const m = ln.match(/^\s*(?:[-•·*]|\d{1,2}[.)]|[\p{Extended_Pictographic}️]+)?\s*\**([^*—–\n]+?)\**\s*(?:[—–]|\s-\s)?\s*(.*)$/u);
        if (!m) return ln;
        const nombre = porNombre.get(nz(m[1]));
        if (!nombre) return ln;
        cambiadas++;
        return `📍 *${nombre}*${m[2].trim() ? ` — ${m[2].trim()}` : ""}`;
      });
      if (cambiadas >= 2) { texto = lineas.join("\n"); trazas.push(`📍 lista sin formato arreglada (${cambiadas} opciones)`); }
    }
  }
  // 👤 Un solo nombre para hablarle (5-dic, Rodrigo: «me dice Percy Rodrigo; con uno de los nombres está bien»). Si va
  // el nombre completo (con apellido, p. ej. en un resumen) se deja; dos nombres seguidos sin apellido → el primero.
  {
    const nom = String(st.ficha.nombre?.valor ?? "").trim().split(/\s+/);
    if (nom.length >= 3) {
      const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      texto = texto.replace(new RegExp(`(^|[^\\p{L}])(${esc(nom[0])})\\s+${esc(nom[1])}(?!\\s+${esc(nom[2])})(?=[^\\p{L}]|$)`, "giu"), (_m, a, b) => `${a}${b}`);
    }
  }
  // ❓ La pregunta con la que cierra cada burbuja, en negrita (5-dic, Rodrigo: «negritas al momento de hacer las
  // preguntas»). Solo si el negocio usa negritas y la pregunta no trae ya asteriscos.
  const negritaPregunta = (b: string) => {
    if (e.estilo?.negritas === false) return b;
    const lineas = b.split("\n");
    const i = lineas.length - 1;
    const m = lineas[i].match(/^(.*?)(¿[^¿?*]{3,140}\?)([\s\p{Extended_Pictographic}️‍]*)$/u);
    if (!m) return b;
    lineas[i] = `${m[1]}*${m[2]}*${m[3]}`;
    return lineas.join("\n");
  };
  const burbujas = texto.split(/\n\s*---\s*\n/).map((s) => negritaPregunta(s.trim())).filter(Boolean).slice(0, 2);
  return { burbujas, ficha: st.ficha, acciones: st.acciones, trazas, pedidoCreado: st.pedido };
}
