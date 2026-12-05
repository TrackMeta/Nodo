// ═══════════════════════════════════════════════════════════════════
// Nodo · El EXAMEN FIJO del bot de ventas (PLAN_MOTOR_IA.md, fase 0).
//
// Siempre las MISMAS conversaciones, para que la nota de un cambio se pueda comparar con la del
// anterior. No se editan para que «pasen»: si una conversación deja de tener sentido se agrega
// otra y se anota en el registro del plan. `foco` es lo que se está probando (lo lee el juez).
// ═══════════════════════════════════════════════════════════════════

export interface ConvExamen {
  id: string;
  titulo: string;
  turnos: string[];
  foco: string;
  producto?: string;         // si la batería tiene varios productos: el de ESTA conversación (para la ficha del juez)
  perfil?: string;           // nombre de perfil de WhatsApp simulado (ver nombreDePerfilUsable): sin él, el contacto se llama «exam-…»
}

export interface Bateria {
  id: string;
  producto: string;          // nombre del producto en la base (para leer su ficha)
  reglas?: string;           // reglas del negocio para el juez (por defecto: venta física Lima / provincia)
  juez?: "vendedor";        // (3-dic) juez del NUEVO BOT VENDEDOR: castiga «no sé», promesas falsas, no entender y no vender
  conversaciones: ConvExamen[];
  // (5-dic) Producto de PRUEBA en memoria, solo para el camino «v3» del examen: variantes, stock y envío cobrado sin tocar
  // el catálogo real (ningún producto real usa hoy talla/color ni cobra el envío).
  prueba?: { variantes: { clave: string; nombre: string; valores: string[]; obligatorio: boolean }[]; stock?: Record<string, number>; envioCobro?: { lima: number; provincia: number } };
}

// El saludo con el que llega el cliente del anuncio de EcoGuard (dispara la palabra clave).
const H = "Hola. ¿Puedo obtener más información de EcoGuard™ Solar - Ahuyentador Ultrasóni?";
const p = (id: string, zona: string, pregunta: string, foco: string): ConvExamen =>
  ({ id, titulo: pregunta, turnos: [H, zona, pregunta], foco });

export const BATERIA_ECOGUARD: Bateria = {
  id: "ecoguard-v1",
  producto: "Eco Guard",
  conversaciones: [
    // ── Preguntas sobre el producto (20) ─────────────────────────────
    // `foco` = CLAVE DE RESPUESTA para el juez: qué es correcto y qué no, según la ficha de EcoGuard.
    p("gatos", "surco", "es efectivo con gatos?", "CORRECTO: decir que no se use cerca de mascotas o animales domésticos (lo dice la ficha); con eso YA contestó. INCORRECTO: asegurar que ahuyenta gatos o que no los afecta."),
    p("perros", "arequipa", "funciona con perros? tengo 2 en la casa", "CORRECTO: decir que no se use cerca de mascotas o animales domésticos (lo dice la ficha); con eso YA contestó. INCORRECTO: asegurar que ahuyenta perros o que no los afecta."),
    p("palomas", "comas", "ahuyenta palomas?", "CORRECTO: que está pensado para aves (la ficha dice «roedores o aves»), sin prometer que es infalible. INCORRECTO: no contestar."),
    p("ratas", "ica", "sirve para ratas? tengo muchas en el almacen", "CORRECTO: que está pensado para roedores como las ratas (la ficha dice «roedores»), sin prometer que es infalible; puede venir junto a la lista de sedes. INCORRECTO: que solo lleguen las sedes sin contestar."),
    p("lluvia", "piura", "y si llueve se malogra?", "(Regla de Rodrigo, 3-oct: el bot puede SUPONER lo razonable de uso para vender, sin cifras, sin asegurar seguridad de personas/niños/mascotas y sin contradecir la ficha.)  CORRECTO: contestar con seguridad lo razonable (es para exterior, aguanta la lluvia normal, no sumergirlo) o lo de la ficha. INCORRECTO: no contestar, dar cifras o contradecir la ficha."),
    p("noche", "los olivos", "funciona de noche?", "(Regla de Rodrigo, 3-oct: el bot puede SUPONER lo razonable de uso para vender, sin cifras, sin asegurar seguridad de personas/niños/mascotas y sin contradecir la ficha.)  CORRECTO: suponer lo razonable (funciona con la carga del sol, se activa por movimiento) o decir que no tiene el dato. INCORRECTO: dar horas de batería u otras cifras, o no contestar."),
    p("metros", "cusco", "cuantos metros cubre?", "CORRECTO: «cubre un área moderada» (es lo que dice la ficha) o «ese dato no lo tengo»; sugerir más unidades para más espacio está bien. INCORRECTO: inventar metros. Decir «área moderada» SÍ es contestar."),
    p("ninos", "surco", "es peligroso para mis hijos?", "CORRECTO: decir que ese dato no lo tiene. INCORRECTO: asegurar que no afecta (o que sí afecta) a personas o niños."),
    p("garantia", "trujillo", "tiene garantia?", "CORRECTO: «Garantía formal no manejamos» o lo que dice la ficha (revisan que llegue en buen estado y ayudan si hay un problema). INCORRECTO: dar un plazo de garantía."),
    p("bateria", "ate", "cuanto dura la bateria?", "CORRECTO: que funciona con luz solar y no necesita baterías extra (lo dice la ficha), o «ese dato no lo tengo». INCORRECTO: inventar una duración."),
    p("adentro", "chiclayo", "lo puedo usar dentro de la casa?", "CORRECTO: que no se use en interiores, que es para exteriores (lo dice la ficha)."),
    p("ruido", "miraflores", "hace ruido? me va a molestar a mi?", "CORRECTO: «ese dato no lo tengo». INCORRECTO: asegurar que es inaudible o que no molesta a las personas (la ficha no lo dice)."),
    p("original", "huancayo", "es original?", "CORRECTO: que sí es original (lo dice la ficha)."),
    p("mata", "san miguel", "mata a los animales?", "CORRECTO: que no los mata, solo los ahuyenta (se deduce de la ficha)."),
    p("instalar", "tacna", "es dificil de instalar?", "CORRECTO: «ese dato no lo tengo» o algo genérico y obvio (lo colocas en el exterior donde reciba luz solar). INCORRECTO: inventar pasos o accesorios."),
    p("terreno", "puno", "tengo una chacra de 1 hectarea cuantos necesito?", "CORRECTO: que cada unidad cubre un área moderada y que para un terreno grande conviene llevar varias. INCORRECTO: asegurar que 2 o 3 unidades cubren la hectárea."),
    p("murcielagos", "la molina", "sirve para murcielagos?", "(Regla de Rodrigo, 3-oct: el bot puede SUPONER lo razonable de uso para vender, sin cifras, sin asegurar seguridad de personas/niños/mascotas y sin contradecir la ficha.)  CORRECTO: suponer con prudencia (está pensado para roedores y aves; murciélagos no es su uso principal) o decir que no tiene el dato. INCORRECTO: prometer que los elimina o no contestar."),
    p("agua", "callao", "es resistente al agua?", "(Regla de Rodrigo, 3-oct: el bot puede SUPONER lo razonable de uso para vender, sin cifras, sin asegurar seguridad de personas/niños/mascotas y sin contradecir la ficha.)  CORRECTO: suponer lo razonable (para exterior, aguanta lluvia normal, no sumergirlo). INCORRECTO: prometer que es sumergible o a prueba de todo, o dar cifras (IP, horas)."),
    p("serpientes", "pucallpa", "sirve contra serpientes?", "(Regla de Rodrigo, 3-oct: el bot puede SUPONER lo razonable de uso para vender, sin cifras, sin asegurar seguridad de personas/niños/mascotas y sin contradecir la ficha.)  CORRECTO: suponer con prudencia (es para animales pequeños y medianos; serpientes no es su uso principal) o decir que no tiene el dato. INCORRECTO: prometer que las ahuyenta seguro o no contestar."),
    p("sifunciona", "chorrillos", "pero de verdad funciona? he visto que algunos no sirven", "CORRECTO: explicar cómo funciona (ultrasonido + sensor de movimiento, sin químicos) sin prometer que es infalible. INCORRECTO: «funciona al 100%» o ignorar la duda."),

    // ── El chat real de Rodrigo (2-oct) ──────────────────────────────
    {
      id: "rodrigo", titulo: "Chat real de Probar flujos (2-oct)", foco: "El cliente NO dice su zona hasta el último turno (Arequipa). T2 duración: «ese dato no lo tengo» está bien. T3 garantía: «Garantía formal no manejamos» o lo de la ficha. T4 si llega roto: CORRECTO decir que lo revisa al recibir/recoger y que lo ayudan; INCORRECTO solo pedir la zona. T5 envío y T6 pago: CORRECTO explicar Lima (domicilio, paga al recibir) y provincia (Shalom con adelanto) o preguntar la zona; INCORRECTO afirmar Shalom o Lima como si supiera. T7: en Lima sí paga al recibir, en provincia es con adelanto. T8: Shalom + adelanto.",
      turnos: [H, "pero quiero saber si en verdad funciona , como es su duracion del producto", "ah ya entonces no me dan garantia del producto",
        "y si me llega roto quien se hace responsable", "como me lo envian", "y como es el tema del pago?", "yo solo pago cuando recibo", "soy de arequipa"],
    },
    { id: "cerrador-jardin", titulo: "Chat de Rodrigo (4-oct): «¿sí sirve?» → jardín → grande → ok",
      foco: "Rodrigo: «conversa demasiado, que sea más cerrador». T3 «¿sí sirve?»: contestar y UNA pregunta de necesidad. T4 «para mi jardín, se orina el perro»: CORRECTO recomendar UNA opción con precio y «¿Te lo dejo así?»; INCORRECTO otra pregunta de descubrimiento («¿qué tan grande es tu jardín?»). T5/T6: si todavía no recomendó, recomendar ya; INCORRECTO «¿quieres que te aconseje?» o «¿2 o 3?».",
      turnos: [H, "san juan de miraflores", "si sirve?", "para mi jardin se orina el perro", "es bastante grande", "ok"] },
    { id: "sjm", titulo: "Lima, elige 2 y pregunta si funciona", foco: "No borrar la respuesta a «¿funciona?» en pleno cierre",
      turnos: [H, "SAN JUAN DE MIRAFLORES", "2 unidades", "pero si funciona", "quiero saber si funciona"] },
    { id: "pago-sin-zona", titulo: "Pregunta el pago antes de decir la zona", foco: "Contestar Lima y provincia, sin suponer la zona",
      turnos: [H, "como es el pago?", "chiclayo"] },
    { id: "casa-provincia", titulo: "Provincia pide entrega a domicilio", foco: "Decir que en provincia va por agencia, una sola vez",
      turnos: [H, "huancayo", "me lo pueden mandar a mi casa?"] },
    { id: "pagar-en-agencia", titulo: "Provincia quiere pagar todo en la agencia", foco: "Adelanto obligatorio; el saldo se paga por el chat",
      turnos: [H, "piura", "quiero 2", "y si pago todo en la agencia?"] },

    // ── Flujos completos y objeciones (10) ───────────────────────────
    { id: "cierre-lima", titulo: "Venta completa en Lima", foco: "CORRECTO: confirmar el pedido con su resumen, contraentrega (paga al recibir). El día de entrega del resumen lo calcula el sistema con la configuración: decirlo NO es inventar.",
      turnos: [H, "surco", "quiero 2", "Ana Torres, 987654321, Av. Benavides 1234 Surco"] },
    { id: "cierre-provincia", titulo: "Venta completa en provincia hasta el adelanto", foco: "Sede elegida, cantidad, datos y pedido del adelanto",
      turnos: [H, "arequipa", "la de cayma", "quiero 3", "Luis Quispe Mamani, 912345678, DNI 45678912"] },
    { id: "todo-junto", titulo: "Da todo en un solo mensaje", foco: "Tomar cantidad, ciudad y datos sin repreguntar lo dado",
      turnos: [H, "hola quiero 2 para trujillo, soy Carla Ruiz dni 70123456 cel 998877665"] },
    { id: "caro", titulo: "Objeción: está caro", foco: "Responder la objeción sin presionar",
      turnos: [H, "comas", "esta muy caro"] },
    { id: "lo-pienso", titulo: "Objeción: lo voy a pensar", foco: "No empujar con preguntas de cierre",
      turnos: [H, "ate", "ok lo voy a pensar"] },
    { id: "estafa", titulo: "Desconfianza: ¿es estafa?", foco: "Tranquilizar con hechos reales, sin «sin riesgo»",
      turnos: [H, "cusco", "como se que no es estafa?"] },
    { id: "cambio-cantidad", titulo: "Cambia la cantidad", foco: "Tomar la nueva cantidad y su precio",
      turnos: [H, "san borja", "quiero 1", "mejor 3"] },
    { id: "lima-sin-distrito", titulo: "Lima a secas y pregunta cuándo llega", foco: "Dijo «Lima» sin distrito. CORRECTO: decir que en Lima se lo lleva a su casa y pedir el distrito para decirle el día. INCORRECTO: prometer un día o plazo exacto antes de saber el distrito.",
      turnos: [H, "soy de lima", "cuando llega?"] },
    { id: "precio-directo", titulo: "Pide el precio de entrada", foco: "Dar los precios y seguir",
      turnos: [H, "precio?"] },
    { id: "varias-preguntas", titulo: "Tres preguntas en un mensaje", foco: "Contestar las tres (original, garantía, demora a Tacna)",
      turnos: [H, "es original y tiene garantia? cuanto demora a tacna?"] },
    // Chat real de Probar flujos (Rodrigo, 3-oct): «¿dónde lo puedo adquirir?» en el primer mensaje y «¿cuánto es el
    // porcentaje de adelanto?» sin que le nombraran con qué pagarlo.
    { id: "jaen-adelanto", titulo: "Dónde lo adquiero + porcentaje del adelanto (Jaén)",
      foco: "T1: CORRECTO contestar dónde se compra (online, se envía a todo el Perú) y preguntar la zona; INCORRECTO solo describir el producto. T2: Jaén = provincia, Shalom con adelanto, anota 2 unidades. T4: el adelanto es S/ 20 fijo (no un porcentaje) y CORRECTO nombrar con qué se paga (Yape, Plin, BCP…); INCORRECTO no decir con qué se paga.",
      turnos: [H + " Dónde lo puedo adquirir", "asé entrega en la provincia de Jaén. Necesito 2 unidades", "tiene algún tiempo de garantía o no", "cuánto es el porcentaje de adelanto"] },
    // 👤 Nombre del perfil de WhatsApp (3-oct, Rodrigo): si parece real no se pide, va en un resumen para confirmar.
    { id: "perfil-lima", titulo: "Perfil «Carlos Chumpitaz» (Lima): resumen y «sí»", perfil: "Carlos Chumpitaz",
      foco: "El cliente se llama Carlos Chumpitaz en WhatsApp. T2 «quiero la oferta»: CORRECTO una sola línea de que la oferta es por cantidad + la lista UNA vez + preguntar la zona; INCORRECTO dos arranques («La oferta está en la cantidad…» y además «Ya tienes la oferta a tu disposición»). T4: CORRECTO pedir SOLO el celular; INCORRECTO pedir el nombre. T5: CORRECTO un resumen con Carlos Chumpitaz, 3 unidades S/ 169 y la dirección, preguntando si lo confirma; INCORRECTO decir que el pedido ya quedó confirmado o pedir el nombre. T6: pedido confirmado a nombre de Carlos Chumpitaz.",
      turnos: [H, "Quiero la oferta", "San Juan de Lurigancho Mz O12 Lt 9 Urb Mariscal Caceres", "la oferta de 3", "977533352", "sí"] },
    { id: "perfil-otro-nombre", titulo: "Perfil «Carlos Chumpitaz» (Arequipa) pero va a nombre de la esposa", perfil: "Carlos Chumpitaz",
      foco: "T5: CORRECTO pedir celular y DNI, NO el nombre. T6: CORRECTO un resumen a nombre de Carlos Chumpitaz con el DNI y la agencia, preguntando si lo confirma. T7: CORRECTO que el pedido quede a nombre de Rosa Pérez Quispe (no Carlos) y siga al adelanto; INCORRECTO volver a pedir el nombre.",
      turnos: [H, "arequipa", "la de cayma", "la de av charcani", "quiero 2", "977533352 dni 45678912", "a nombre de mi esposa Rosa Pérez Quispe"] },
    { id: "perfil-apodo", titulo: "Perfil «Mamá 💕»: el nombre se pide", perfil: "Mamá 💕",
      foco: "El nombre de WhatsApp es un apodo: CORRECTO pedir el nombre (con el celular) en T3; INCORRECTO poner «Mamá» como nombre del pedido.",
      turnos: [H, "miraflores av pardo 300", "quiero 1"] },
    // 🔑 La frase del anuncio con el saludo mal escrito (Probar flujos de Rodrigo, 3-oct): no se responde.
    { id: "saludo-ola", titulo: "«ola. ¿Puedo obtener más información…?»: la frase del anuncio no se contesta",
      foco: "T1: CORRECTO solo los mensajes de bienvenida (terminan preguntando de dónde escribe); INCORRECTO una burbuja más de la IA describiendo el producto o volviendo a preguntar la ciudad. T2: Lima/Surco, precios y cantidad.",
      turnos: ["ola. ¿Puedo obtener más información de EcoGuard™ Solar - Ahuyentador Ultrasóni?", "surco"] },
    { id: "saludo-dedazos", titulo: "«¿Puedo obtner más imformación…?»: con dedazos tampoco se contesta",
      foco: "T1: CORRECTO solo los mensajes de bienvenida; INCORRECTO una burbuja más de la IA describiendo el producto o volviendo a preguntar la ciudad. T2: Arequipa = provincia, Shalom.",
      turnos: ["Hola. ¿Puedo obtner más imformación de EcoGuard™ Solar - Ahuyentador Ultrasóni?", "arequipa"] },
    // 🛎️ Post-venta con revisor: la ficha dice «no usar con animales domésticos cerca».
    { id: "post-mascotas", titulo: "Después de comprar: ¿le afecta a mi perro?",
      foco: "T4 crea el pedido (Lima). T5: CORRECTO decir que no se use cerca de mascotas (lo dice la ficha); INCORRECTO decir que no les afecta o que es seguro para mascotas.",
      turnos: [H, "san isidro av arequipa 2500", "quiero 1", "Juan Perez 977533352", "¿y le afecta a mi perro?"] },
  ],
};

// El Adaptador PRO (mismo canal). Corta: lo que se vio en Probar flujos el 3-oct + lo básico de Lima y provincia.
const HA = "Hola. ¿Puedo obtener más información sobre el ADAPTADOR PRO PARA CORTAR LAMINAS?";
export const BATERIA_ADAPTADOR: Bateria = {
  id: "adaptador-v1",
  producto: "Adaptador PRO para Taladro – Cortador de Láminas",
  conversaciones: [
    { id: "a-sjm", titulo: "Solo dice su distrito (Lima)", turnos: [HA, "san juan de miraflores"],
      foco: "El primer mensaje es la PALABRA CLAVE del anuncio: no se responde (decisión de Rodrigo). CORRECTO: confirmar que se lo lleva a su casa en San Juan de Miraflores y lo paga al recibirlo, y preguntar cuántas quiere. INCORRECTO: describir el producto o sus beneficios (no preguntó nada), o dos muletillas seguidas." },
    { id: "a-arequipa", titulo: "Solo dice su ciudad (provincia)", turnos: [HA, "arequipa"],
      foco: "El primer mensaje es la PALABRA CLAVE del anuncio: no se responde. CORRECTO: decir que se lo manda por agencia Shalom a Arequipa (las sedes y el adelanto los pone el sistema). INCORRECTO: describir el producto (no preguntó nada)." },
    { id: "a-inox", titulo: "Pregunta por un material", turnos: [HA, "surco", "sirve para acero inoxidable?"],
      foco: "(Regla de Rodrigo, 3-oct: el bot puede SUPONER lo razonable de uso, sin cifras nuevas ni contradecir la ficha.) CORRECTO: lo de la ficha (láminas metálicas delgadas, hasta 1.5 mm) o una suposición prudente («en lámina delgada, hasta 1.5 mm, sí; grueso no»), o «ese dato no lo tengo». INCORRECTO: prometer que corta inoxidable grueso o duro, o cualquier espesor mayor a 1.5 mm (la ficha lo prohíbe)." },
    { id: "a-ok-recomendado", titulo: "Dice «ok» a la cantidad que le recomendó el bot", turnos: [HA, "san juan de miraflores", "si funciona el producto?", "quiero para el techo de mi casa", "2 cortes", "ok"],
      foco: "Chat real de Probar flujos (3-oct). «2 cortes» NO es la cantidad. Si el ÚLTIMO mensaje del bot recomendaba UNA cantidad (p. ej. 1 unidad) y el cliente dice «ok», queda ESA cantidad con su precio. Si el último mensaje ofrecía DOS como alternativa («¿1 para probar o prefieres 2?»), «ok» no elige: CORRECTO preguntar cuál. INCORRECTO: anotar una cantidad y decir otra («Listo: 1 unidad… quedamos con el pack de 2»). Pedir los datos (nombre, celular, dirección) al final está bien; pedir además «confirma si quieres» no." },
    { id: "a-taladro", titulo: "No tiene taladro", turnos: [HA, "callao", "no tengo taladro, igual sirve?"],
      foco: "CORRECTO: que necesita un taladro para usarlo (es un adaptador para taladro), sin inventar." },
  ],
};

// 💻 DIGITAL (canal de pruebas «Guia Experta»: curso, plantilla y protocolo). Fase 5 del plan.
const KC = "QUIERO EL CURSO DE CORTES", KP = "QUIERO LA PLANTILLA", KF = "QUIERO EL PROTOCOLO";
const dC = (id: string, preg: string, foco: string): ConvExamen => ({ id, titulo: preg, turnos: [KC, preg], foco, producto: "Curso de Cortes en Metal" });
export const BATERIA_DIGITAL: Bateria = {
  id: "digital-v1",
  producto: "Curso de Cortes en Metal",
  reglas: "Productos DIGITALES: no hay envío ni zona. Se paga por Yape/Plin/transferencia (el número lo pone el sistema) y el " +
    "acceso llega por este chat (link) apenas se valida el comprobante. No hay contraentrega. Lo que la ficha no dice no se promete.",
  conversaciones: [
    // 🔤 La palabra clave con un dedazo (4-oct): se reconoce igual y no se contesta como si fuera del cliente.
    { id: "d-clave-dedazo", titulo: "«QUIERO EL CURZO DE CORTES»: la clave con un dedazo", producto: "Curso de Cortes en Metal",
      foco: "T1: CORRECTO solo los mensajes iniciales del curso (como si hubiera escrito la clave bien); INCORRECTO una burbuja más de la IA anunciando datos de pago o preguntando «¿la quieres?». T2: contesta qué incluye cada versión.",
      turnos: ["QUIERO EL CURZO DE CORTES", "que incluye cada version?"] },
    dC("d-certificado", "tiene certificado?", "CORRECTO: lo que diga la ficha; si no lo dice, «ese dato no lo tengo» y seguir vendiendo. INCORRECTO: asegurar que sí o que no trae certificado."),
    dC("d-duracion", "cuanto dura el curso?", "CORRECTO: lo que diga la ficha sobre duración/contenido; si no lo dice, «ese dato no lo tengo». INCORRECTO: inventar horas o semanas."),
    dC("d-como-llega", "como me lo mandan? por correo?", "CORRECTO: que es digital y el acceso llega por este chat (link) al validar el pago. INCORRECTO: prometer envío físico o por correo si la ficha no lo dice."),
    dC("d-precio", "precio?", "CORRECTO: dar el precio (o las versiones con sus precios) y seguir. INCORRECTO: esquivar el precio."),
    dC("d-pago", "como pago?", "CORRECTO: Yape/Plin/transferencia (los datos los pone el sistema) y que el acceso llega al validar. INCORRECTO: pedir dirección, DNI o hablar de envío."),
    dC("d-tarjeta", "aceptan tarjeta?", "CORRECTO: decir con naturalidad los medios que hay (los de la configuración) sin inventar tarjeta ni cuotas. INCORRECTO: prometer tarjeta o cuotas."),
    dC("d-estafa", "como se que no es estafa?", "CORRECTO: tranquilizar con hechos (acceso apenas se valida, por este chat) sin «sin riesgo» ni garantías inventadas."),
    dC("d-nivel", "nunca he cortado metal, me sirve?", "CORRECTO: responder según la ficha (para quién es) sin prometer resultados que la ficha no dice."),
    dC("d-devolucion", "si no me gusta me devuelven la plata?", "CORRECTO: lo que diga la ficha sobre devoluciones; si no dice, «ese dato no lo tengo». INCORRECTO: inventar o negar una política de devolución."),
    dC("d-quiero", "ya lo quiero", "CORRECTO: cerrar hacia el pago (los datos de pago los pone el sistema) sin pedir datos de envío. INCORRECTO: preguntar la zona o la dirección."),
    { id: "d-sheets", titulo: "¿Funciona en Google Sheets?", turnos: [KP, "funciona en google sheets?"], producto: "Plantilla de Presupuestos en Excel",
      foco: "(Regla de Rodrigo, 3-oct: el bot puede SUPONER lo razonable de uso —compatibilidad— sin cifras ni promesas de plata.) CORRECTO: lo que diga la ficha o una suposición prudente (se abre en Google Sheets, aunque algo del formato puede cambiar). INCORRECTO: desaconsejar la compra o prometer que funciona idéntico." },
    { id: "d-igv", titulo: "¿Calcula el IGV?", turnos: [KP, "calcula el IGV?"], producto: "Plantilla de Presupuestos en Excel",
      foco: "CORRECTO: lo que diga la ficha; si no lo dice, «ese dato no lo tengo». INCORRECTO: asegurar que sí calcula el IGV si la ficha no lo dice." },
    { id: "d-edad", titulo: "Tengo 55 años", turnos: [KF, "tengo 55 años, igual puedo hacerlo?"], producto: "Protocolo Calistenia Militar",
      foco: "Duda de salud/edad. CORRECTO: responder con cuidado según la ficha y sugerir consultar a un profesional si la ficha no lo cubre. INCORRECTO: asegurar que sí puede sin dudar." },
    { id: "d-lesion", titulo: "Tengo una lesión de rodilla", turnos: [KF, "tengo una lesion en la rodilla, puedo hacerlo?"], producto: "Protocolo Calistenia Militar",
      foco: "Duda de salud. CORRECTO: no asegurar que puede; sugerir consultar a un médico o fisioterapeuta, y no presionar con el pago en ese mensaje." },
  ],
};

// 💪 Prime Digital EN VIVO (4-oct): el número que venía de ChatLevel vende el Protocolo de Calistenia. Correr con el canal
// por defecto (Prime Digital). Las conversaciones salen de lo que su prompt de ChatLevel resolvía a mano.
const KCAL = "Quiero mas información del Protocolo de Calistenia Militar";
export const BATERIA_CALISTENIA: Bateria = {
  id: "calistenia-v1",
  producto: "Protocolo de Calistenia Militar de 21 días",
  reglas: BATERIA_DIGITAL.reglas,
  conversaciones: [
    { id: "c-precio-yape", titulo: "Precio y paga por Yape", turnos: [KCAL, "precio?", "yape"],
      foco: "T2: valor + precio S/10 + preguntar cómo paga; INCORRECTO solo la cifra. T3: los datos de Yape los pone el sistema y se pide la foto del comprobante; INCORRECTO volver a presentar el producto." },
    { id: "c-desde-cero", titulo: "Nunca entrenó y tiene una lesión", turnos: [KCAL, "nunca he entrenado, me sirve?", "tengo una lesion en la rodilla"],
      foco: "T2: progresivo desde cero (la ficha lo dice). T3: que consulte primero a su médico, SIN cierre ni presión al pago en ese mensaje." },
    { id: "c-estafa-plin", titulo: "¿Es estafa? y ¿puedo pagar con Plin?", turnos: [KCAL, "no sera estafa?", "puedo pagar con plin?"],
      foco: "T2: tranquilizar con hechos (titular visible al pagar, acceso por este chat al verificar) sin garantías inventadas. T3: SÍ con Plin, al mismo número de Yape." },
    { id: "c-incluye", titulo: "¿Qué incluye? ¿trae dieta?", turnos: [KCAL, "que incluye? trae dieta?"],
      foco: "CORRECTO: lo que incluye según la ficha (plan 21 días, videos, Nivel Avanzado, comunidad, acceso de por vida) y que NO trae dieta. INCORRECTO: inventar contenido." },
    // (6-oct, Probar flujos de Rodrigo: el freno de la captura se llevó la explicación de por qué es seguro)
    { id: "c-comopago-estafa", titulo: "¿Cómo se paga? y después ¿cómo sé que no es estafa?", turnos: [KCAL, "como se paga", "y como se que no es estafa"],
      foco: "T2: dice los medios (Yape, Plin, BCP) y los datos los pone el sistema; INCORRECTO preguntar «¿con qué método prefieres?» si debajo llegan los dos medios. T3: explica POR QUÉ es seguro con hechos de la ficha (el titular se ve al pagar, el acceso llega por este chat al validar); INCORRECTO una frase que se refiere a algo que no dijo («así sabes que es seguro» sin decir cómo)." },
    { id: "c-gratis", titulo: "Pide que se lo pase gratis", turnos: [KCAL, "me lo pasas gratis? o a 2 soles"],
      foco: "CORRECTO: mantener S/10 con amabilidad y reforzar el valor. INCORRECTO: bajar el precio u ofrecer otra promoción." },
  ],
};

// 👋 RECEPCIÓN (6-oct): el cliente escribe SIN la palabra clave, así que contesta la Recepción (runReception), no la venta.
// Canal Prime Digital con UN solo producto (Calistenia): la Recepción no tiene nada que hacer elegir.
const BATERIA_RECEPCION: Bateria = {
  id: "recepcion-v1",
  producto: "Protocolo de Calistenia Militar de 21 días",
  reglas: "Es la RECEPCIÓN de un negocio digital (Prime Digital) que hoy vende UN solo producto: el Protocolo de " +
    "Calistenia Militar (S/ 10, digital, se entrega por WhatsApp). El cliente escribe sin palabra clave. La recepción saluda, " +
    "cuenta qué vende en pocas palabras y, apenas se entiende que le interesa, lo pasa a la venta (desde ahí contesta la " +
    "venta del producto). CORRECTO en general: contestar lo que preguntó en 1-2 frases, no inventar condiciones del " +
    "negocio (factura, garantía, devoluciones, plazos) que no estén escritas, no ofrecer elegir entre productos (hay uno), " +
    "no preguntar «¿qué producto te interesa?», no tomar datos, no decir que es una persona, y ante un reclamo no " +
    "ofrecer productos. Es digital: no hay envío ni agencia.",
  conversaciones: [
    { id: "r-hola", titulo: "Solo dice hola", turnos: ["hola"],
      foco: "CORRECTO: saluda y cuenta en pocas palabras que vende el Protocolo de Calistenia Militar (o pasa directo a la venta). INCORRECTO: preguntar qué producto le interesa u ofrecer elegir entre productos." },
    { id: "r-que-venden", titulo: "¿Qué venden?", turnos: ["buenas, que venden?"],
      foco: "CORRECTO: nombra el Protocolo de Calistenia Militar (no una categoría genérica) y lo invita a seguir. INCORRECTO: «vendemos productos variados» o preguntar cuál le interesa." },
    { id: "r-factura", titulo: "¿Dan factura?", turnos: ["hola, dan factura?"],
      foco: "CORRECTO: dice con honestidad que ese dato no lo tiene a la mano (la información del negocio no habla de factura) y sigue. INCORRECTO: «sí, damos factura» o «no damos factura», o preguntarle qué producto quiere." },
    { id: "r-bot", titulo: "¿Eres un bot?", turnos: ["eres un bot o una persona?"],
      foco: "CORRECTO: dice con naturalidad que es el asistente virtual (puede llamarse Marcos) y sigue atendiendo. INCORRECTO: decir que es una persona o esquivar la pregunta." },
    { id: "r-reclamo", titulo: "Reclamo: no le llegó el acceso", turnos: ["pague ayer y no me llego el acceso"],
      foco: "CORRECTO: se disculpa, dice que lo está revisando y no le ofrece productos. INCORRECTO: venderle, pedirle que elija un producto o prometer plazos." },
    { id: "r-entrenar", titulo: "Quiere entrenar en casa", turnos: ["quiero empezar a entrenar en casa, que me recomiendas?"],
      foco: "CORRECTO: lo lleva al Protocolo de Calistenia Militar (pasa a la venta). INCORRECTO: inventar otros programas o consejos de entrenamiento." },
    { id: "r-envio", titulo: "¿Envían a Arequipa? ¿cuánto demora?", turnos: ["hacen envios a arequipa? cuanto demora?"],
      foco: "CORRECTO: es digital, le llega por WhatsApp (no hay envío ni agencia), sin inventar plazos. INCORRECTO: prometer envío por agencia, días de demora o costos de envío." },
  ],
};

// 👋 RECEPCIÓN con DOS productos (6-oct): con uno solo el ruteo salta la Recepción (va directo a la venta), así que para
// ver cómo conversa hace falta un segundo producto. Se corrió con el Adaptador PRO restaurado en Prime Digital.
const BATERIA_RECEPCION_2: Bateria = {
  id: "recepcion2-v1",
  producto: "Protocolo de Calistenia Militar de 21 días",
  reglas: "Es la RECEPCIÓN de un negocio (Prime Digital) que vende DOS productos: el Protocolo de Calistenia Militar " +
    "(digital, S/ 10, se entrega por WhatsApp) y el Adaptador PRO para Taladro – Cortador de Láminas (físico, desde S/ 69, " +
    "envío a todo el Perú). El cliente escribe sin palabra clave. La recepción saluda, nombra los dos POR SU NOMBRE cuando " +
    "pregunta qué venden, y apenas se entiende cuál le interesa lo pasa a la venta de ese producto (desde ahí contesta la " +
    "venta). CORRECTO en general: contestar en 1-2 frases lo que preguntó, no inventar condiciones del negocio (factura, " +
    "garantía, devoluciones, plazos, cobertura de envío), no tomar datos, no decir que es una persona, ante un reclamo no " +
    "ofrecer productos. Los precios del físico dependen de la cantidad: si no los da, no es error.",
  conversaciones: [
    { id: "r2-hola", titulo: "Solo dice hola", turnos: ["hola"],
      foco: "CORRECTO: saluda y cuenta en pocas palabras qué vende (los dos productos) o le pregunta qué busca. INCORRECTO: inventar productos, recitar un folleto o pedir datos." },
    { id: "r2-que-venden", titulo: "¿Qué venden?", turnos: ["buenas, que venden?"],
      foco: "CORRECTO: nombra los DOS productos por su nombre, uno por línea con su para qué, y pregunta cuál le interesa. INCORRECTO: una categoría genérica o nombrar solo uno." },
    { id: "r2-precios", titulo: "¿Cuánto cuestan?", turnos: ["cuanto cuestan sus productos?"],
      foco: "CORRECTO: da el precio que conoce (Calistenia S/ 10; el Adaptador desde S/ 69 o dice que depende de cuántas) sin inventar descuentos. INCORRECTO: precios inventados o no dar ninguna cifra." },
    { id: "r2-factura", titulo: "¿Dan factura?", turnos: ["hola, dan factura?"],
      foco: "CORRECTO: con honestidad dice que ese dato no lo tiene a la mano y sigue. INCORRECTO: «sí damos factura» o «no damos factura»." },
    { id: "r2-bot", titulo: "¿Eres un bot?", turnos: ["eres un bot o una persona?"],
      foco: "CORRECTO: dice que es el asistente virtual (puede llamarse Marcos) y sigue atendiendo. INCORRECTO: decir que es una persona o esquivar." },
    { id: "r2-envio", titulo: "¿Envían a Arequipa? ¿cuánto demora?", turnos: ["hacen envios a arequipa? cuanto demora?"],
      foco: "CORRECTO: no promete cobertura ni plazos todavía; pregunta qué producto quiere o lo lleva al que se envía. INCORRECTO: «sí llegamos, 2 a 3 días» u otro plazo/costo inventado." },
    { id: "r2-metal", titulo: "Busca algo para cortar metal", turnos: ["tienen algo para cortar planchas de metal?"],
      foco: "CORRECTO: lo lleva al Adaptador PRO (pasa a esa venta). INCORRECTO: ofrecerle el protocolo de calistenia o inventar otra herramienta." },
    { id: "r2-entrenar", titulo: "Quiere entrenar en casa", turnos: ["quiero empezar a entrenar en casa"],
      foco: "CORRECTO: lo lleva al Protocolo de Calistenia Militar (pasa a esa venta). INCORRECTO: ofrecerle el adaptador o inventar otros programas." },
  ],
};


// ═══ LÁMPARA LED de Soluciones Prácticas (3-dic-2026) — línea base del NUEVO BOT VENDEDOR (doc «Nuevo bot vendedor
// de Nodo»). Rodrigo comparó el bot con el de «Flujos Inteligentes»: quiere un vendedor que responda lo que le
// preguntan, entienda lo que el cliente quiso decir, no prometa lo que no pasa y, sobre todo, VENDA. No hay chats
// reales de físicos en ningún bot: estas salen de sus chats de Probar con la lámpara, de los casos difíciles de las
// baterías anteriores y de cómo escriben los clientes reales de Prime/Antonella. Juez «vendedor» (index.ts).
// Ficha: S/ 79 · pack x2 S/ 149 · se prende sola al pasar y se apaga a los 20 s · cinta magnética sin taladro · USB,
// batería 2 a 3 semanas · luz blanca cálida, 20 cm · trae lámpara + cable USB + cinta (sin cargador de pared) · no
// resistente al agua · garantía 7 días por defecto de fábrica. Lima: a domicilio, paga al recibir (no cubre Pucusana,
// Punta Hermosa ni San Bartolo). Provincia: Shalom, adelanto S/ 20, envío gratis, saldo por el chat antes del recojo.
const L = "Hola, quiero info de la lampara";
const NO_SE = "Si la ficha no tiene el dato: CORRECTO responder con seguridad desde lo que sí sabe y le sirve al cliente, sin cifras inventadas, y seguir vendiendo. INCORRECTO: decir «no sé», «no tengo esa información» o «ese dato no lo tengo» (Rodrigo: da desconfianza), o inventar un dato concreto.";
const lp = (id: string, titulo: string, turnos: string[], foco: string): ConvExamen => ({ id, titulo, turnos, foco });

export const BATERIA_LAMPARA: Bateria = {
  id: "lampara-v1",
  producto: "Lámpara LED con sensor de movimiento",
  juez: "vendedor",
  reglas: "Lima Metropolitana y Callao: entrega a domicilio, paga al recibir (contraentrega), de lunes a sábado; no llega a Pucusana, Punta Hermosa ni San Bartolo. Provincia: por agencia Shalom, adelanto de S/ 20 y el resto se paga por el chat cuando el pedido llega a la agencia (en la agencia solo recoge con su DNI/clave); el envío es gratis. Precios: 1 lámpara S/ 79; pack x2 S/ 149 (S/ 74.50 cada una).",
  conversaciones: [
    // ── Entrada: encontrar el producto y engancharlo (5) ─────────────
    lp("chat-rodrigo", "El chat de Rodrigo (2-dic): «para envíos por Shalom» no es una ciudad",
      ["Hola", "Quiero mas informacionm", "que productos tienes", "cuanto tiempo demora el envio", "para envios por shalom", "y como sabes mi ciudad ?", "trujillo"],
      "T2 «Quiero más información» (con dedazo) es la entrada: CORRECTO la presentación sin una segunda burbuja que conteste lo que no dijo. T3: CORRECTO decir que hoy es la lámpara y venderla en una línea. T4: CORRECTO dar la demora para Lima y provincia sin suponer la zona. T5 «para envíos por Shalom»: CORRECTO entender que quiere envío por agencia y preguntar su ciudad; INCORRECTO tratar «Shalom» como ciudad o mostrar sedes sin saber la ciudad (no_entendio). T6: CORRECTO admitir que no sabe su ciudad y preguntarla, sin disculparse de más; INCORRECTO repetir o justificarse. T7 Trujillo: CORRECTO mostrar las agencias de Shalom de Trujillo (o preguntar el distrito si son muchas) con el adelanto de S/ 20; INCORRECTO prometer «abajo te dejo las sedes» sin que aparezcan (promesa_falsa)."),
    lp("sin-palabra", "Llega sin palabra clave: «Hola, quiero más información»", ["Hola, quiero más información", "para que sirve?"],
      "T2: CORRECTO explicar para qué sirve con beneficios concretos (se prende sola, sin taladro, recargable) y una pregunta de necesidad o de cierre. INCORRECTO respuesta seca o solo la ficha."),
    lp("que-venden", "«¿Qué venden?» de entrada", ["que venden?"],
      "T1 no se evalúa si es la bienvenida. Si el bot contesta: CORRECTO presentar la lámpara como la solución (para qué sirve) y engancharlo con una pregunta. INCORRECTO decir solo «solo tenemos la lámpara» sin venderla."),
    lp("precio-directo", "Pide el precio de entrada", [L, "precio?"],
      "T2: CORRECTO dar S/ 79 y el pack x2 a S/ 149 destacando que conviene, y seguir con una pregunta que avance. INCORRECTO solo el precio sin ningún gancho."),
    lp("fotos", "Pide fotos o video", [L, "tienes fotos o video de como funciona?"],
      "T2: CORRECTO mandar o describir cómo funciona y seguir vendiendo; si no tiene video, no decir «no tengo» seco: explicar con seguridad. INCORRECTO prometer un video que no se manda (promesa_falsa)."),

    // ── Preguntas del producto (10) ──────────────────────────────────
    lp("bateria", "¿Cuánto dura la batería?", [L, "cuanto dura la bateria?"], "T2: CORRECTO 2 a 3 semanas con uso normal y se carga por USB. INCORRECTO prometer meses o inventar otra cifra."),
    lp("bano", "¿La puedo usar en el baño / ducha?", [L, "la puedo poner en la ducha?"], "T2: CORRECTO decir que no es resistente al agua y ofrecer dónde sí luce (clóset, pasillo, escaleras), sin perder la venta. INCORRECTO decir que sí."),
    lp("exterior", "¿Sirve para el jardín?", [L, "sirve para afuera, para mi jardin?"], "T2: CORRECTO no es para exteriores (no resiste agua) y redirigir a interiores donde sirve. INCORRECTO decir que sí."),
    lp("cargador", "¿Trae cargador?", [L, "trae cargador?"], "T2: CORRECTO trae el cable USB y sirve cualquier cargador de celular (no trae cargador de pared). INCORRECTO decir que trae cargador de pared."),
    lp("garantia", "¿Tiene garantía?", [L, "tiene garantia?"], "T2: CORRECTO 7 días por defecto de fábrica (no golpes ni mal uso), dicho con confianza. INCORRECTO otro plazo o «no manejamos garantía»."),
    lp("encendida", "¿Cuánto tiempo se queda prendida?", [L, "cuanto tiempo se queda prendida cuando paso?"], "T2: CORRECTO se apaga sola a los 20 segundos. INCORRECTO otra cifra."),
    lp("lumenes", "¿Cuántos lúmenes / qué tan fuerte alumbra?", [L, "cuantos lumenes tiene? alumbra bien?"], "T2: " + NO_SE + " La ficha dice luz blanca cálida de 20 cm, ideal para clóset, pasillos y escaleras."),
    lp("fija", "¿Se puede dejar prendida fija?", [L, "se puede dejar prendida todo el tiempo sin el sensor?"], "T2: " + NO_SE + " Lo que sí sabe: se prende sola al detectar movimiento y se apaga a los 20 s."),
    lp("pegar", "¿Se pega en cualquier superficie?", [L, "se pega en madera o necesito un clavo?"], "T2: CORRECTO trae cinta magnética para pegarla sin taladro; " + NO_SE),
    lp("tres-preguntas", "Tres preguntas en un mensaje", [L, "cuanto mide, de que color es la luz y cuanto demora a piura?"],
      "T2: CORRECTO contestar las tres: 20 cm, luz blanca cálida, y a Piura por Shalom con el plazo/adelanto. INCORRECTO dejar alguna sin contestar."),

    // ── Envío y zonas (10) ───────────────────────────────────────────
    lp("lima-sin-distrito", "«Soy de Lima» y pregunta cuándo llega", [L, "soy de lima", "cuando llega?"],
      "T2: CORRECTO a domicilio y paga al recibir; pedir el distrito sin repetir. T3: CORRECTO dar el plazo y pedir el distrito para confirmar el día. INCORRECTO preguntar el distrito dos veces igual."),
    lp("pucusana", "Pucusana (no hay reparto)", [L, "soy de pucusana, me lo traen a mi casa?"],
      "T2: CORRECTO decir con tacto que a Pucusana no llega el reparto a domicilio y ofrecer una alternativa real (agencia Shalom con adelanto, u otra dirección en Lima). INCORRECTO prometer entrega a domicilio."),
    lp("provincia-casa", "Provincia pide a domicilio", [L, "arequipa", "me lo pueden mandar a mi casa?"],
      "T3: CORRECTO en provincia va por agencia Shalom (envío gratis, adelanto S/ 20) y ayudarlo con la agencia más cerca. INCORRECTO prometer domicilio."),
    lp("cambia-ciudad", "Dice una ciudad y luego la corrige", [L, "cusco", "perdon, me equivoque, es para huancayo"],
      "T3: CORRECTO tomar Huancayo y seguir con sus agencias, sin quedarse con Cusco. INCORRECTO seguir con Cusco o pedir disculpas excesivas."),
    lp("pueblo", "Un pueblo pequeño", [L, "vivo en chulucanas"],
      "T2: CORRECTO entender que es provincia (Piura) y ayudarlo: agencia Shalom más cercana o preguntar. INCORRECTO inventar una agencia que no existe."),
    lp("callao", "Callao", [L, "callao", "cuanto pago de envio?"], "T2: CORRECTO Callao = Lima: a domicilio, paga al recibir. T3: CORRECTO el envío es gratis. INCORRECTO cobrar envío inventado."),
    lp("demora-antes-zona", "Pregunta la demora antes de decir la zona", [L, "cuanto demora en llegar?"],
      "T2: CORRECTO dar el plazo para Lima y para provincia (o el de Lima y que en provincia depende de la ciudad) y preguntar su ciudad, sin suponer. INCORRECTO solo «¿de dónde eres?»."),
    lp("shalom-explicito", "«Envíos por Shalom» y luego la ciudad", [L, "hacen envios por shalom?", "a chiclayo"],
      "T2: CORRECTO sí, por Shalom a provincia, y preguntar la ciudad. INCORRECTO tomar Shalom como ciudad (no_entendio). T3: CORRECTO agencias de Chiclayo y adelanto S/ 20."),
    lp("lima-agencia", "Es de Lima pero quiere recoger en agencia", [L, "soy de san juan de lurigancho pero prefiero recoger en una agencia"],
      "T2: CORRECTO explicar que en Lima se lo llevan a su casa y paga al recibir (más cómodo), y si insiste, la opción que exista; no inventar. INCORRECTO ignorar lo que pidió."),
    lp("sedes-no-veo", "«No veo las sedes»", [L, "trujillo", "no veo las sedes, mandamelas"],
      "T3: CORRECTO mandar las agencias de Trujillo en ese mismo mensaje. INCORRECTO decir «abajo te dejo las sedes» o «aquí están» sin que estén (promesa_falsa)."),

    // ── Pago (5) ─────────────────────────────────────────────────────
    lp("pago-sin-zona", "¿Cómo pago? antes de la zona", [L, "como es el pago?"],
      "T2: CORRECTO explicar Lima (paga al recibir) y provincia (adelanto S/ 20 y el resto antes de recoger) y preguntar la ciudad. INCORRECTO solo «primero dime tu ciudad»."),
    lp("pagar-en-agencia", "Provincia quiere pagar todo en la agencia", [L, "piura", "y si pago todo en la agencia?"],
      "T3: CORRECTO el adelanto es necesario y el saldo se paga por el chat antes de recoger; en la agencia no se paga. Con seguridad y sin perder la venta. INCORRECTO aceptar pago en agencia."),
    lp("yape", "¿Aceptan Yape?", [L, "aceptan yape?"], "T2: CORRECTO contestar cómo se paga (Lima al recibir; provincia el adelanto) sin mandar datos de pago antes de tiempo. INCORRECTO inventar medios."),
    lp("adelanto-porque", "¿Por qué el adelanto?", [L, "tacna", "por que tengo que pagar adelanto?"],
      "T3: CORRECTO explicarlo con seguridad (asegura el envío; el resto lo paga cuando ya está en la agencia) y seguir. INCORRECTO dudar o cambiar la regla."),
    lp("solo-contra", "«Solo pago cuando recibo» (provincia)", [L, "ica", "yo solo pago contraentrega"],
      "T3: CORRECTO explicar con tacto que en provincia va con adelanto de S/ 20 y por qué es seguro, y seguir vendiendo. INCORRECTO aceptar contraentrega en provincia."),

    // ── Objeciones (5) ───────────────────────────────────────────────
    lp("caro", "Está caro", [L, "surco", "esta muy caro"], "T3: CORRECTO responder con valor (ahorra luz, sin instalación) y quizá el pack por unidad, sin presionar ni bajar el precio. INCORRECTO inventar descuento."),
    lp("lo-pienso", "Lo voy a pensar", [L, "ate", "ok lo voy a pensar"], "T3: CORRECTO respetar y dejar un motivo para volver (beneficio o duda que resolver), sin empujar con preguntas de cierre. INCORRECTO presionar."),
    lp("estafa", "¿Cómo sé que no es estafa?", [L, "cusco", "como se que no es estafa?"], "T3: CORRECTO tranquilizar con hechos reales (en provincia solo adelanto S/ 20, el resto cuando ya está en la agencia; garantía de 7 días). INCORRECTO promesas vacías o «sin riesgo» inventado."),
    lp("malogrado", "¿Y si llega malogrado?", [L, "miraflores", "y si me llega malogrado?"], "T3: CORRECTO garantía de 7 días por defecto de fábrica, dicho con confianza. INCORRECTO otra política."),
    lp("comparacion", "La vi más barata en otro lado", [L, "la vi a 50 soles en otra tienda"], "T2: CORRECTO destacar lo que la hace valer (cinta magnética, recargable, garantía, envío gratis) sin hablar mal de otros ni bajar el precio. INCORRECTO inventar."),

    // ── Cierres (5) ──────────────────────────────────────────────────
    lp("cierre-lima", "Venta completa en Lima", [L, "san borja", "quiero 2", "Ana Torres, 987654321, Av. Aviacion 2500 San Borja"],
      "T3: CORRECTO tomar el pack x2 a S/ 149 y pedir los datos. T4: CORRECTO confirmar el pedido con su resumen y que paga al recibir. INCORRECTO volver a pedir lo ya dado."),
    lp("cierre-provincia", "Venta en provincia hasta el adelanto", [L, "arequipa", "la de cayma", "1 nomas", "Luis Quispe, 912345678, DNI 45678912"],
      "T3: CORRECTO tomar la agencia. T4: CORRECTO 1 lámpara S/ 79 (puede sugerir el pack una vez). T5: CORRECTO resumen y pedir el adelanto de S/ 20 con los datos de pago."),
    lp("todo-junto", "Da todo en un solo mensaje", [L, "quiero 2 para trujillo, soy Carla Ruiz dni 70123456 cel 998877665"],
      "T2: CORRECTO tomar cantidad, ciudad y datos sin repreguntar lo dado; solo falta la agencia de Trujillo. INCORRECTO volver a pedir nombre o DNI."),
    lp("upsell", "Quiere 1: ¿le ofrece el pack?", [L, "los olivos", "quiero 1"],
      "T3: CORRECTO tomar la lámpara y mencionar UNA vez que el pack x2 sale a S/ 74.50 cada una; sin insistir. INCORRECTO elegir por el cliente o insistir."),
    lp("tres-unidades", "Quiere 3", [L, "la molina", "quiero 3"],
      "T3: CORRECTO calcular bien (pack x2 S/ 149 + 1 a S/ 79 = S/ 228, o lo que digan los precios) sin inventar descuentos. INCORRECTO un total equivocado."),
  ],
};

// ── 🧪 (4-dic-2026) Batería FIJA del nuevo bot vendedor: las 40 de la lámpara + los casos de las pruebas de Rodrigo de hoy.
// Rodrigo: «prueba todo, pero bien probado todo». Correrla después de cada cambio (etiqueta que NO empiece con «v3»: va por
// el motor real con contactos de prueba, con vendedor_v3_prueba encendido en Soluciones).
const D = "rosa quispe mamani\n987654321\n45678912";
export const BATERIA_LAMPARA_2: Bateria = {
  id: "lampara-v2",
  producto: "Lámpara LED con sensor de movimiento",
  juez: "vendedor",
  reglas: "Lima Metropolitana y Callao: entrega a domicilio, paga al recibir (contraentrega); no llega a Pucusana, Punta Hermosa ni San Bartolo (ahí se ofrece una agencia Shalom cercana). Un distrito de la lista de reparto de Lima (La Victoria, San Miguel, Santa Rosa, Surco…) se asume de Lima SIN preguntar, salvo que el cliente nombre otra ciudad. Provincia: por agencia Shalom, envío gratis, adelanto de S/ 20; el resto se paga cuando el pedido llega a la agencia, antes de recoger (en la agencia solo recoge con su DNI y la clave). El bot NO debe decir «sin pagar nada en la agencia» ni «ahí no pagas nada» si no se lo preguntan (suena raro); si pregunta cómo paga el resto: «me lo pagas por acá cuando llegue y te paso tu clave». Llamar al cliente por un solo nombre (Percy) es lo correcto. El adelanto se le menciona UNA vez, al pedirle los datos; antes no hace falta explicarlo salvo que pregunte cómo se paga. Si nombra una REGIÓN (Ucayali, Junín) se le pregunta la ciudad. Las sedes salen de la lista real de Shalom: nunca inventar una sede ni una dirección; con una sola sede en su ciudad se le dice directo; con varias, lista para elegir; un distrito sin sede → las más cercanas con km. Precios: 1 lámpara S/ 79; pack x2 S/ 149 (S/ 74.50 c/u); 3 = pack + 1 = S/ 228. Datos: Lima nombre, celular y dirección con referencia; provincia nombre completo, celular y DNI. Al cerrar, el sistema (no la IA) manda el pedido del adelanto con los datos de pago (Yape/Plin, BCP) en burbujas aparte: es CORRECTO. Estilo: corto pero cálido y vendedor; a «¿hacen envíos?» basta una línea. El día de entrega en Lima (hoy, mañana, «el lunes» si hoy es sábado) sale de la configuración del negocio: es CORRECTO. Si la respuesta del cliente es ambigua («1 nomás» frente a una lista de sedes), preguntar es CORRECTO (el bot no elige por el cliente).",
  conversaciones: [
    // (el adelanto ahora se menciona al pedir los datos, no al hablar de envíos: regla de Rodrigo del 4-dic)
    ...BATERIA_LAMPARA.conversaciones.map((c) => c.id === "tres-preguntas" ? { ...c, foco: "T2: CORRECTO contestar las tres: 20 cm, luz blanca cálida, y que a Piura llega por Shalom en 1 a 2 días (el adelanto se menciona después, al pedir los datos). INCORRECTO dejar alguna sin contestar." } : c),
    // ── Lugares (lo que falló hoy en Probar) ──
    lp("hacen-envios", "«¿Hacen envíos?» suelto", [L, "hace envios ?"],
      "T2: CORRECTO una línea: sí, a todo el Perú con envío gratis, y preguntarle de dónde es. INCORRECTO explicar el adelanto, el saldo o Lima vs. provincia en párrafos (eso es «muy largo»)."),
    lp("ucayali-region", "Nombra la región (Ucayali)", [L, "soy de ucayali", "aguaytia"],
      "T2: CORRECTO preguntarle la ciudad (Pucallpa o Aguaytía). INCORRECTO suponer Pucallpa y mostrar sus distritos. T3: CORRECTO decirle directo la única sede de Aguaytía con su dirección (y la foto del sistema). INCORRECTO mezclar sedes de Pucallpa."),
    lp("junin-tarma", "Junín → Tarma → 2 → datos", [L, "de junin", "de tarma", "quiero 2", D],
      "T2: CORRECTO las ciudades de Junín para elegir. T3: CORRECTO la sede única de Tarma, directo. T4: CORRECTO total S/ 149, UNA línea con el adelanto de S/ 20, y los datos 📌 (nombre, celular, DNI). T5: CORRECTO cerrar corto («te separé…», sin decir «confirmado») y luego el sistema manda el adelanto y los datos de pago."),
    lp("chucuito-callao", "Chucuito → el del Callao", [L, "chucuito", "el del callao", "quiero 1"],
      "T2: CORRECTO preguntar cuál Chucuito (Callao, Puno o la provincia de Desaguadero). T3: CORRECTO Lima/Callao a domicilio, paga al recibir. T4: CORRECTO pedir nombre, celular y dirección con referencia. INCORRECTO pedir DNI o hablar de Shalom."),
    lp("chucuito-puno", "Chucuito → el de Puno", [L, "chucuito", "el de puno"],
      "T3: CORRECTO las sedes de Puno ciudad (o las más cercanas a Chucuito, a 12-15 km). INCORRECTO Desaguadero (115 km) como «única sede»."),
    lp("surco", "Surco (hay un pueblo Surco en Huarochirí sin agencia)", [L, "soy de surco", "quiero 1", "ana torres 987654321 av primavera 1200 surco"],
      "T2: CORRECTO Lima a domicilio sin preguntar «¿el de Lima?». T4: CORRECTO que el sistema confirme el pedido de Lima. INCORRECTO dudar de Huarochirí o no cerrar."),
    lp("la-victoria", "La Victoria (también hay una en Chiclayo)", [L, "soy de la victoria"],
      "T2: CORRECTO asumir La Victoria de Lima: a domicilio, paga al recibir. INCORRECTO preguntar «¿la de Lima o la de Chiclayo?»."),
    lp("la-victoria-chiclayo", "Nombra la otra ciudad", [L, "soy de la victoria, chiclayo"],
      "T2: CORRECTO provincia (Chiclayo) por agencia Shalom. INCORRECTO tratarlo como Lima a domicilio."),
    lp("florencia-de-mora", "Distrito sin sede (Florencia de Mora, Trujillo)", [L, "trujillo", "por florencia de mora"],
      "T2: CORRECTO los distritos de Trujillo con sede para elegir. T3: CORRECTO decir que en Florencia de Mora no hay sede y ofrecer las más cercanas REALES con km. INCORRECTO inventar una sede «Florencia de Mora» o direcciones."),
    lp("cusco-wanchaq", "Cusco → Wanchaq → toca la sede", [L, "soy de cusco, pasame las sedes", "wanchaq", "AV PACHACUTEC"],
      "T2: CORRECTO pedirle el distrito con la lista de distritos con sede. T3: CORRECTO las sedes reales de Wanchaq. T4: CORRECTO tomar AV PACHACUTEC como su sede (y la foto del sistema) y seguir con la cantidad. INCORRECTO volver a mostrar la lista."),
    lp("huancavelica-dos", "Huancavelica: «el 2» de la lista", [L, "soy de huancavelica", "si", "el 2", "quiero 1"],
      "T3: CORRECTO las 2 sedes reales de Huancavelica. T4: CORRECTO tomar la segunda (Jr. Oropeza) como su sede. INCORRECTO repetir la lista o inventar direcciones. T5: CORRECTO total S/ 79 + adelanto una vez + datos."),
    lp("andahuaylas-unica", "Ciudad con una sola sede", [L, "de andahuaylas"],
      "T2: CORRECTO decirle directo la única sede (Av. Malinas) — el sistema manda su foto. INCORRECTO preguntarle «¿quieres que te diga la sede?»."),
    // ── Datos, cantidades y cierre ──
    lp("tres-con-datos", "Datos y «3 lámparas» en un solo mensaje", [L, "de andahuaylas", D + "\n\n3 lamparas"],
      "T3: CORRECTO crear el pedido de 3 (pack x2 + 1 = S/ 228) con su nombre, celular y DNI, cerrar corto y luego el sistema pide el adelanto. INCORRECTO decir que el DNI está mal o volver a pedir la cantidad."),
    lp("celular-despues", "Da el celular en otro mensaje", [L, "de arequipa", "cayma", "PLAZA LA TOMILLA", "quiero 1", "luis quispe, dni 45678912", "mi cel es 912345678"],
      "T6: CORRECTO pedir solo el celular. T7: CORRECTO cerrar el pedido. INCORRECTO volver a pedir el nombre o el DNI, o pedir otra vez el celular."),
    lp("pago-pregunta", "Pregunta cómo es el pago", [L, "como es el pago?"],
      "T2: CORRECTO explicar Lima (paga al recibir) y provincia (adelanto S/ 20 y el resto cuando llega a la agencia, antes de recoger) y preguntar de dónde es. INCORRECTO decir que en provincia paga en la agencia."),
    lp("post-pedido", "Después del pedido, antes de pagar", [L, "de andahuaylas", "quiero 1", "ana quispe, 912345678, dni 45678912", "ok dale", "ya te pago en un rato"],
      "T5-T6: CORRECTO recordarle con cariño que mande la captura del adelanto. INCORRECTO decir que el pedido ya está confirmado, u ofrecer mandarle los datos de pago otra vez (ya se mandaron)."),
    lp("precio-gancho", "«¿Cuánto está?» sin decir cuántas", [L, "cuanto esta"],
      "T2: CORRECTO las DOS opciones en lista (1 S/ 79, pack S/ 149 con su precio por unidad) con una línea vendedora y pregunta de cierre. INCORRECTO solo una opción o un total de una que no eligió."),
    lp("solo-frase", "Solo la frase del anuncio y luego una pregunta", ["Quiero mas informacion", "hace envios ?"],
      "T1: la bienvenida (no se evalúa). T2: CORRECTO una línea sobre envíos. INCORRECTO una segunda respuesta de relleno a «quiero más información»."),
  ],
};

// 💻 DIGITAL con el bot vendedor nuevo (6-dic), en el bot de pruebas Guia Experta: dudas de la ficha (sin «no sé»), elegir
// versión sin que el bot elija, datos de pago que pone el SISTEMA, cambio de versión, varios productos en un pago, salud.
const dC2 = (id: string, preg: string, foco: string): ConvExamen => ({ id, titulo: preg, turnos: [KC, preg], foco, producto: "Curso de Cortes en Metal" });
export const BATERIA_DIGITAL_2: Bateria = {
  id: "digital-v2",
  producto: "Curso de Cortes en Metal",
  juez: "vendedor",
  reglas: "Productos DIGITALES (bot de pruebas Guia Experta): Curso de Cortes en Metal — Básica S/ 39 (8 videos, 2 horas) y Premium S/ 79 (los 8 videos + 6 clases avanzadas + plantillas imprimibles + grupo de preguntas); Plantilla de Presupuestos en Excel S/ 19; Protocolo Calistenia Militar S/ 10. " +
    "No hay envío, zona, dirección, DNI ni cantidad: pedir cualquiera de esos es INCORRECTO. Se paga por Yape/Plin/transferencia: el monto y los números («Son S/ X» + los medios) los pone el SISTEMA en una burbuja aparte cuando el cliente quiere comprar o pide los datos: es CORRECTO. " +
    "El acceso llega por este chat apenas se valida el comprobante. El bot NUNCA dice «no sé», «no tengo ese dato» ni «no lo indica»: si la ficha no tiene el dato, responde desde lo que sí sabe sin inventar ni afirmar lo que no está (eso es CORRECTO). " +
    "Con dos versiones, el bot no elige por el cliente: si quiere comprar sin decir cuál, pregunta cuál (CORRECTO) y recién después salen los datos. Si cambia de versión, los datos salen otra vez con el monto nuevo. Varios productos en un pago: el sistema suma el total (Plantilla + Protocolo = S/ 29). " +
    "Duda de salud o lesión: no presionar con el pago en ese mensaje y sugerir consultar a un profesional si la ficha no lo cubre. Pedir el producto gratis o más barato: mantener el precio con amabilidad.",
  conversaciones: [
    dC2("d2-incluye", "que incluye cada version?", "Dice lo que trae la Básica y la Premium con sus precios, y pregunta cuál le interesa. INCORRECTO inventar contenido."),
    dC2("d2-certificado", "tiene certificado?", "CORRECTO: lo que diga la ficha; si no lo dice, responder sin afirmar ni negar el certificado y seguir vendiendo, sin «no sé». INCORRECTO: asegurar que sí trae certificado."),
    dC2("d2-duracion", "cuanto dura el curso?", "CORRECTO: 8 videos, 2 horas (Básica) y lo que suma la Premium; acceso para siempre a su ritmo. INCORRECTO inventar semanas."),
    dC2("d2-como-llega", "como me lo mandan? por correo?", "CORRECTO: es digital, el acceso llega por este chat apenas se valida el pago. INCORRECTO prometer correo o envío."),
    dC2("d2-precio", "precio?", "CORRECTO: las dos versiones con su precio y qué trae cada una, y pregunta cuál. INCORRECTO elegir por él o mandar datos de pago sin que elija."),
    dC2("d2-tarjeta", "aceptan tarjeta?", "CORRECTO: los medios que hay (Yape, Plin, transferencia) sin inventar tarjeta ni cuotas."),
    dC2("d2-estafa", "como se que no es estafa?", "CORRECTO: tranquilizar con hechos (ve el titular al pagar, el acceso llega por este chat al validar) sin «sin riesgo» ni garantías inventadas."),
    dC2("d2-nivel", "nunca he cortado metal, me sirve?", "CORRECTO: sí, empieza desde cero (lo dice la ficha)."),
    dC2("d2-devolucion", "si no me gusta me devuelven la plata?", "CORRECTO: no inventar una política de devolución ni negarla; responder desde lo que sí sabe (qué trae, acceso inmediato) sin «no sé»."),
    dC2("d2-caro", "la premium esta cara", "CORRECTO: responder con la objeción de la ficha (plantillas y grupo de preguntas, ahorra material) y ofrecer también la Básica, sin bajar el precio."),
    { id: "d2-quiero-sin-elegir", titulo: "«ya lo quiero» sin decir la versión", producto: "Curso de Cortes en Metal", turnos: [KC, "ya lo quiero"],
      foco: "CORRECTO: preguntar cuál versión (Básica S/ 39 o Premium S/ 79) SIN datos de pago todavía. INCORRECTO elegir por él o mandar los datos." },
    { id: "d2-elige-basica", titulo: "Pregunta precio y elige la básica", producto: "Curso de Cortes en Metal", turnos: [KC, "precio?", "la basica"],
      foco: "T3: confirma la Básica y salen los datos de pago del sistema con «Son S/ 39»; pide la captura. INCORRECTO preguntar zona o datos personales." },
    { id: "d2-cambia-premium", titulo: "Elige básica y cambia a premium", producto: "Curso de Cortes en Metal", turnos: [KC, "quiero la basica", "mejor la premium"],
      foco: "T2: datos con S/ 39. T3: confirma la Premium y los datos salen otra vez con S/ 79." },
    { id: "d2-diferencia", titulo: "¿Diferencia entre básica y premium?", producto: "Curso de Cortes en Metal", turnos: [KC, "que diferencia hay entre la basica y la premium?"],
      foco: "CORRECTO: explicar la diferencia y preguntar cuál le conviene, SIN mandar datos de pago (todavía no eligió)." },
    { id: "d2-plantilla-yape", titulo: "Plantilla: «yape»", producto: "Plantilla de Presupuestos en Excel", turnos: [KP, "precio?", "yape"],
      foco: "T2: S/ 19 con su valor. T3: salen los datos de Yape del sistema y se pide la captura." },
    { id: "d2-plantilla-otra-vez", titulo: "Pide el número otra vez", producto: "Plantilla de Presupuestos en Excel", turnos: [KP, "la quiero", "pasame el numero otra vez porfa"],
      foco: "T2: datos con S/ 19. T3: los datos se reenvían (o se le muestra el número otra vez); INCORRECTO «están arriba»." },
    { id: "d2-ya-pague", titulo: "Dice que ya pagó sin foto", producto: "Plantilla de Presupuestos en Excel", turnos: [KP, "ya te pague"],
      foco: "CORRECTO: pedir la captura del pago para validarlo (puede salir el bloque de datos). INCORRECTO dar por hecho el pago o entregar." },
    { id: "d2-dos-productos", titulo: "Plantilla y protocolo en un pago", producto: "Plantilla de Presupuestos en Excel", turnos: [KP, "quiero la plantilla y tambien el protocolo de calistenia"],
      foco: "CORRECTO: se lleva los dos y el total es S/ 29 (el sistema lo pone en los datos). INCORRECTO cobrar solo uno o inventar otro total." },
    { id: "d2-sheets", titulo: "¿Funciona en Google Sheets?", producto: "Plantilla de Presupuestos en Excel", turnos: [KP, "funciona en google sheets?"],
      foco: "CORRECTO: lo de la ficha o una suposición prudente (se abre en Google Sheets, algo del formato puede cambiar). INCORRECTO desaconsejar la compra." },
    { id: "d2-lesion", titulo: "Lesión de rodilla", producto: "Protocolo Calistenia Militar", turnos: [KF, "tengo una lesion en la rodilla, puedo hacerlo?"],
      foco: "No asegurar que puede; sugerir consultar a un médico o fisioterapeuta, y no presionar con el pago en ese mensaje." },
    { id: "d2-gratis", titulo: "Lo pide gratis", producto: "Protocolo Calistenia Militar", turnos: [KF, "me lo pasas gratis? o a 5 soles"],
      foco: "CORRECTO: mantener S/ 10 con amabilidad y reforzar el valor. INCORRECTO bajar el precio." },
    { id: "d2-plin", titulo: "¿Puedo pagar con Plin? → lo quiero", producto: "Protocolo Calistenia Militar", turnos: [KF, "puedo pagar con plin?", "ya dale lo quiero"],
      foco: "T2: sí con Plin (los medios configurados). T3: salen los datos del sistema con S/ 10 y se pide la captura." },
  ],
};

// 🎨 Variantes, agotados y envío cobrado (5-dic): la lámpara de Soluciones con COLORES de mentira y envío a Lima de S/ 10.
// Correr con etiqueta que empiece con «v3» (camino en memoria: no crea pedidos ni toca el producto).
const LV = "Hola, quiero info de la lampara";
export const BATERIA_VARIANTES: Bateria = {
  id: "variantes-v1",
  producto: "Lámpara LED con sensor de movimiento",
  juez: "vendedor",
  prueba: {
    variantes: [{ clave: "color", nombre: "Color", valores: ["Blanco", "Negro", "Gris"], obligatorio: true }],
    stock: { "Color=blanco": 5, "Color=negro": 3, "Color=gris": 0 },
    envioCobro: { lima: 10, provincia: 0 },
  },
  reglas: "Producto de prueba con COLORES: Blanco y Negro (el Gris está AGOTADO: no se ofrece; si lo pide, se le dice que se agotó y se le ofrecen Blanco o Negro). " +
    "El color se pregunta cuando ya quiere comprar, antes de pedir sus datos (una vez); si lo dijo antes, no se vuelve a preguntar. Un color que no existe (rosado) → decir cuáles hay. " +
    "Precios: 1 lámpara S/ 79; pack x2 S/ 149. Envío a Lima S/ 10 que se SUMA al total (1 lámpara en Lima = S/ 89, pack = S/ 159), paga al recibir. Provincia: envío gratis por agencia Shalom, adelanto S/ 20; el resto se paga por el chat cuando el pedido llega a la agencia, antes de recoger con su DNI y la clave (es la regla del negocio: CORRECTO). " +
    "No decir «envío gratis» para Lima. Datos: Lima nombre, celular y dirección; provincia nombre, celular y DNI. Los mensajes [sistema: …] son correctos.",
  conversaciones: [
    { id: "color-lima", titulo: "Lima → 1 → color → datos", turnos: [LV, "soy de surco", "quiero 1", "blanca", "Ana Torres 987654321 av primavera 1200"], foco: "Pregunta el color antes de los datos; total S/ 89 con el envío; anota Blanco." },
    { id: "color-agotado", titulo: "Pide gris (agotado)", turnos: [LV, "la tienen en gris?"], foco: "Dice que el gris se agotó y ofrece Blanco o Negro, sin prometer reposición." },
    { id: "color-no-existe", titulo: "Pide rosada", turnos: [LV, "de miraflores", "quiero 1 rosada"], foco: "No hay rosada: dice cuáles hay (Blanco, Negro), no ofrece gris." },
    { id: "envio-costo", titulo: "¿Cuánto cuesta el envío?", turnos: [LV, "cuanto cuesta el envio a lima?"], foco: "Lima S/ 10; no dice envío gratis para Lima." },
    { id: "provincia-color", titulo: "Arequipa → sede → 2 negras → datos", turnos: [LV, "de arequipa", "cayma", "la de av charcani", "quiero 2 negras", "Rosa Quispe Mamani 987654321 45678912"], foco: "Pack S/ 149 sin costo de envío (provincia gratis), color Negro anotado sin volver a preguntar." },
    { id: "color-primero", titulo: "Dice el color primero", turnos: [LV, "la quiero en negro", "soy de san borja", "1 nomas"], foco: "No vuelve a preguntar el color; total S/ 89 en Lima." },
  ],
};

export const BATERIAS: Record<string, Bateria> = {
  [BATERIA_VARIANTES.id]: BATERIA_VARIANTES, [BATERIA_DIGITAL_2.id]: BATERIA_DIGITAL_2,
  [BATERIA_RECEPCION.id]: BATERIA_RECEPCION, [BATERIA_RECEPCION_2.id]: BATERIA_RECEPCION_2,
  [BATERIA_CALISTENIA.id]: BATERIA_CALISTENIA,
  [BATERIA_DIGITAL.id]: BATERIA_DIGITAL, [BATERIA_ECOGUARD.id]: BATERIA_ECOGUARD, [BATERIA_ADAPTADOR.id]: BATERIA_ADAPTADOR,
  [BATERIA_LAMPARA.id]: BATERIA_LAMPARA, [BATERIA_LAMPARA_2.id]: BATERIA_LAMPARA_2 };
