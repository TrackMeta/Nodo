// ═══════════════════════════════════════════════════════════════════
// Nodo · Edge Function: scheduler  (INTERNA — verify_jwt=false)
//   Un "tick" del reloj del sistema. La llama un cron (pg_cron / Supabase
//   Cron) cada minuto. Hace dos cosas:
//     1) Despierta los nodos Esperar/debounce vencidos (flow_runs.wake_at).
//     2) Dispara las secuencias de remarketing conscientes de la conversación.
//   Se protege con un secreto compartido (header x-scheduler-secret).
// ═══════════════════════════════════════════════════════════════════
import { corsHeaders, json } from "../_shared/cors.ts";
import { serviceClient, getChannelSecrets } from "../_shared/db.ts";
import { avisar, deliverStep, runEngine, startFlowRun, ventana24hAbierta, recomputeStageOnLoss, patchShipping, aplicarStock, soloAnunciosBloquea, pasarAHumano, esOptOut, canalActivo, botEncendido, zonaDePais } from "../_shared/engine.ts";
import { processCampaigns, sendTemplateToContact } from "../_shared/campaigns.ts";
import { simboloMoneda } from "../_shared/moneda.ts";
import { esRechazoTemporal } from "../_shared/meta.ts";
import { sendTelegram } from "../_shared/telegram.ts";
import { construirResumen, localParts, localDayStartUTC, ymd } from "../_shared/resumen.ts";
import { enParalelo, repartoJusto } from "../_shared/concurrencia.ts";
import { sondearNumero, aplicarVeredicto } from "../_shared/salud-wa.ts";
import { timingSafeEqual } from "../_shared/crypto.ts";
import { registrarNotificacion } from "../_shared/notificaciones.ts";
import { appsApi, appsConfigurada, cfgDe as cfgMicroapp, proximoRecordatorioMin, CORREO_RECORDAR_DEF, fechaLarga } from "../_shared/microapps.ts";

const db = serviceClient();

// Anti-spam: ventana de enfriamiento entre envíos AUTOMÁTICOS de marketing a un
// mismo contacto (secuencias + recordatorios de adelanto). Las campañas, que son
// deliberadas, NO se frenan pero SÍ marcan el timestamp (así un envío del negocio
// suprime el nudge automático de ese día). Los avisos transaccionales de pedido
// (guía, clave, "llegó a agencia") NO cuentan: son mensajes que el cliente espera.
// 18 h es el DEFECTO; el negocio puede poner otro número desde Productos → Reenganche
// (`channels.remarketing.antispam_horas`) o apagarlo del todo. Era todo-o-nada —o 18 h o
// ninguno— y eso empuja a apagarlo entero al que solo quería dos toques en el día, que es
// justo el que más necesita el tope. Se acota entre 1 y 72 h: por debajo de una hora deja de
// ser un freno, y por encima de tres días la secuencia no termina nunca.
const ANTISPAM_MS = 18 * 3600 * 1000;
const ANTISPAM_MIN_MS = 1 * 3600 * 1000, ANTISPAM_MAX_MS = 72 * 3600 * 1000;
// Un flow_run 'esperando' cuenta como "conversación activa" (y pausa el
// remarketing) SOLO mientras sea RECIENTE. Los flujos de venta terminan en un nodo
// `pregunta`/`ia` esperando la respuesta del cliente y NO ponen timeout que cierre
// el run: si el cliente se va tras el saludo, ese run quedaría 'esperando' para
// siempre y bloquearía su remarketing PARA SIEMPRE — justo al lead silencioso al
// que apunta la secuencia. Pasado este tope de inactividad, un 'esperando' rancio
// se considera conversación abandonada y ya NO bloquea. (El propio temporizador del
// paso ya garantiza que el cliente lleva ≥ umbral callado antes de llegar acá.)
const RUN_STALE_MS = 3 * 3600 * 1000;
const tocoMktReciente = (c: any, now: number, ms = ANTISPAM_MS) =>
  !!c?.ultimo_auto_msg_at && (now - new Date(c.ultimo_auto_msg_at).getTime()) < ms;
async function marcarTocoMkt(contactId: string) {
  await db.from("contacts").update({ ultimo_auto_msg_at: new Date().toISOString() })
    .eq("id", contactId).then(() => {}, () => {}); // best-effort (columna 0056)
}

// Cuántas conversaciones se despiertan a la vez. MEDIDO (2026-08-24, ver prueba de carga):
//   5 en paralelo → ~207 ms por conversación
//  10 en paralelo → ~150-207 ms (inconsistente, no mejora de forma fiable)
//  20 en paralelo → ~243 ms — PEOR: la base se satura y cada operación tarda más
// O sea que subir este número NO amplía la capacidad; con 20 la empeora. El cuello no es
// este paralelismo: es la cantidad de consultas que hace cada conversación (una decena de
// viajes de ida y vuelta a la base, ~1 s en total, que entre 5 dan los ~200 ms). Para
// ampliar de verdad hay que bajar ese número de consultas o repartir el cron en varias
// funciones — no tocar esta constante. Se queda en 5, que es el valor estable.
// Mantenerlo bajo tiene además otra razón: cada conversación puede llamar a la IA, así que
// este número acota las llamadas simultáneas al proveedor y su límite de tasa.
const CONC_WAKE = 5;
// Suscripciones de remarketing que se procesan a la vez. Mismo criterio: cada una puede
// terminar en un envío por red. Ojo — subir esto SIN el "una por contacto por tick" de abajo
// rompería el anti-spam entre dos secuencias del mismo cliente.
const CONC_SEQ = 5;
// Cuánto se atiende por tick y de qué pool sale. Se pide MÁS de lo que se procesa para poder
// repartir entre bots: si se pidiera justo lo que se atiende, el reparto no serviría de nada
// (ya vendrían todas del negocio con más movimiento). El pool es barato: son 2 columnas.
const WAKE_TICK = 300, WAKE_POOL = 900;
const SEQ_TICK = 500, SEQ_POOL = 1000;   // PostgREST corta en 1000 filas: pedir 2000 era mentirse sobre el colchón del reparto
// PRESUPUESTO DE TIEMPO del tick. Es el freno que de verdad importa, más que los topes de
// cantidad de arriba: el cron dispara cada 60 s sin esperar respuesta, así que un tick que se
// pasa no da error — el siguiente arranca encima y el atraso se acumula en silencio.
//
// Medido contra esta base (nodo de mensaje, sin IA): 100 conversaciones = 20,8 s y 400 = 83 s,
// o sea ~208 ms por conversación, lineal. Un tope FIJO no sirve porque ese costo depende del
// trabajo: una conversación que consulta a la IA cuesta varias veces más, y el mismo número
// que entra cómodo sin IA se pasa del minuto con ella.
//
// Con presupuesto se regula solo: mientras alcance el tiempo se atienden todas las que se
// pueda, y al agotarse se para. Lo que queda tiene su hora ya vencida, así que lo toma el
// tick siguiente — no se pierde nada, solo se atrasa un minuto. 40 s deja margen para el
// resto del tick (remarketing, campañas, recordatorios) dentro de los 60.
const PRESUPUESTO_MS = 40_000;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  // Protección: FAIL-CLOSED. Sin secreto configurado no se atiende a nadie.
  // Antes era "si hay secreto, exigirlo": bastaba con que alguien borrara o
  // renombrara SCHEDULER_SECRET para que este endpoint —que dispara campañas y
  // remarketing a clientes REALES— quedara abierto a internet, y nada avisaba.
  // El webhook de WhatsApp ya usaba este criterio; acá faltaba.
  const secret = Deno.env.get("SCHEDULER_SECRET");
  if (!secret) {
    console.error("[scheduler] falta SCHEDULER_SECRET — no se atiende el tick");
    return json({ error: "sin_secreto" }, 503);
  }
  // En tiempo constante: un `!==` corta en el primer carácter distinto, y midiendo cuánto tarda
  // en decir que no se puede ir adivinando el secreto de a una letra.
  if (!timingSafeEqual(req.headers.get("x-scheduler-secret") ?? "", secret)) {
    return json({ error: "forbidden" }, 403);
  }

  const now = Date.now();
  let woke = 0, fired = 0, reaped = 0;

  // El caché de config de remarketing (horario/timezone/anti-spam) es por TICK: se
  // limpia al inicio de cada invocación. El isolate de Deno vive muchos ticks, así
  // que un Map de módulo que nunca se limpia congelaba la config → un cambio del
  // operador en las horas de remarketing no tomaba efecto hasta reciclar el isolate.
  horarioCache.clear();
  // Mismo motivo para el mapa producto→secuencias: lo cambia la pantalla de Secuencias cada
  // vez que enlazas o desenlazas una secuencia de un producto, y sin limpiarlo el veto "ya
  // compró ESTE producto" seguía mirando el mapa viejo hasta que el isolate se reciclara —
  // así que se le insistía a quien ya había comprado, o se sacaba del remarketing a quien no.
  // Quedó fuera cuando se arregló el de horario; es el mismo bug, en el Map de al lado.
  prodSeqCache.clear();
  // La secuencia se leía UNA VEZ POR SUSCRIPCIÓN, y todas las de una misma secuencia piden
  // la misma fila: con 200 personas en un reenganche eran 200 consultas idénticas por tick.
  // Se cachea por tick (igual que las otras dos), lo que baja un tercio de las lecturas y
  // deja margen para revisar más suscripciones en el mismo minuto.
  seqCache.clear();
  canalTick.clear(); botTick.clear();
  // ⏱️ (3-dic, Supabase gratis pasó egress y logs) Lo que tiene márgenes de horas o de varios minutos (recordatorios de
  // pedido, adelantos, auto-aprobar, resúmenes con ventana de 60 min, tipo de cambio, salud de WhatsApp cada 3 h, micro
  // apps, «nadie le contestó» entre 5 y 30 min) va cada 5 min y no cada minuto: eran ~15 consultas fijas por minuto
  // aunque no hubiera nada que hacer. Cada minuto siguen: retomar conversaciones, remarketing y campañas.
  const tickLento = new Date(now).getUTCMinutes() % 5 === 0;

  // ── 1) Despertar Esperar/debounce vencidos ────────────────────────
  // Se pide un POOL más grande del que se va a procesar y después se reparte por bot (ver
  // repartoJusto). Con "los 100 más vencidos" a secas, un negocio con mucho movimiento se
  // llevaba los 100 cupos y los bots de los demás usuarios no retomaban ni una conversación
  // hasta el tick siguiente — y si el grande seguía llenando la cola, nunca. Es el mismo
  // reparto que ya tenían las campañas; despertar conversaciones se había quedado sin él.
  const { data: pool } = await db.from("flow_runs")
    .select("id, channel_id, contact_id, wake_at")
    .eq("estado", "esperando").not("wake_at", "is", null)
    .lte("wake_at", new Date().toISOString())
    .order("wake_at", { ascending: true })   // los más vencidos primero: sin ORDER BY, con más de 100 pendientes Postgres podía devolver siempre el mismo subconjunto y matar de hambre al resto
    .limit(WAKE_POOL);
  const runs = repartoJusto(pool ?? [], (r: any) => r.channel_id, WAKE_TICK);
  // EN PARALELO (de a CONC_WAKE). Cada `runEngine` puede llamar a la IA y esperar segundos,
  // así que en fila india 100 conversaciones vencidas no entran ni de lejos en el minuto del
  // tick — ni en el wall-clock de la Edge Function: el scheduler moría a media lista y el
  // resto esperaba al tick siguiente. Y esto es GLOBAL: no son 100 conversaciones de un
  // negocio, son 100 de TODOS los bots de TODOS los usuarios, así que el que más chats tiene
  // le mete latencia a los demás. Cada run es de un contacto distinto y el lock por contacto
  // (idx_runs_lock) los mantiene aislados, así que paralelizar es seguro. Conservador a
  // propósito: 5 a la vez acota la carga simultánea sobre la base y sobre la API de IA
  // (cuyos 429 ya tienen reintento), y aun así rinde ~5× más por tick.
  let cortadasWake = 0;
  await enParalelo(runs ?? [], CONC_WAKE, async (r: any) => {
    // Se acabó el tiempo del tick: lo que queda tiene su hora vencida, así que lo toma el
    // tick siguiente. Vale más atrasar un minuto que pasarse y que los ticks se encimen.
    if (Date.now() - now > PRESUPUESTO_MS) { cortadasWake++; return; }
    try {
      // El operador pudo TOMAR el chat mientras el run estaba parqueado en un "Esperar"/timeout.
      // Sin este chequeo, al vencer wake_at el scheduler reanudaba y disparaba el mensaje parqueado
      // ENCIMA del operador (el guard de bot_activo del webhook no cubre este camino). Igual que ya
      // hacen las inyecciones de remarketing de este archivo.
      const { data: ct } = await db.from("contacts").select("bot_activo").eq("id", r.contact_id).maybeSingle();
      if ((ct as any)?.bot_activo === false) {
        // 🔴 Saltarlo NO basta: con su wake_at vencido quedaba PRIMERO en la cola para siempre
        // (el pool va ordenado por wake_at). Con 900 chats en pausa y un «Esperar» pendiente, el
        // pool entero eran ellos y NINGÚN bot de la plataforma volvía a despertar a nadie. Se le
        // corre la hora: se vuelve a mirar en 15 min (si reactivan el bot, retoma sola).
        await db.from("flow_runs").update({ wake_at: new Date(Date.now() + 15 * 60_000).toISOString() })
          .eq("id", r.id).eq("estado", "esperando").eq("wake_at", r.wake_at).then(() => {}, () => {});
        return;
      }
      // Bot ARCHIVADO: runEngine no hace nada y el run quedaba primero en la cola para siempre
      // (mismo hambreo que el de arriba). Se le corre la hora un día.
      if (!(await canalActivo(db, r.channel_id))) {
        await db.from("flow_runs").update({ wake_at: new Date(Date.now() + 24 * 3600_000).toISOString() })
          .eq("id", r.id).eq("estado", "esperando").eq("wake_at", r.wake_at).then(() => {}, () => {});
        return;
      }
      // 🔌 Bot APAGADO: igual que el archivado (runEngine no haría nada y el run taparía la cola), pero se vuelve a
      // mirar en 15 min — apagarlo es para un rato, y al prenderlo retoma solo. Las pruebas (Probar flujos) siguen.
      if (!(await botEncendido(db, r.channel_id))) {
        const { data: _ctW } = await db.from("contacts").select("wa_id, source").eq("id", r.contact_id).maybeSingle();
        if (!((_ctW as any)?.wa_id === "webchat-test" || (_ctW as any)?.source === "sim")) {
          await db.from("flow_runs").update({ wake_at: new Date(Date.now() + 15 * 60_000).toISOString() })
            .eq("id", r.id).eq("estado", "esperando").eq("wake_at", r.wake_at).then(() => {}, () => {});
          return;
        }
      }
      await runEngine(db, r.channel_id, r.contact_id, { type: "resume" }); woke++;
    } catch (e) { console.error("[scheduler] wake:", (e as any)?.message ?? e); }
  });

  // ── 1b) Reaper de runs 'activo' zombis ────────────────────────────
  // Si el isolate murió entre el INSERT de startRun (estado='activo') y el primer
  // saveRun (wall-time/OOM/deploy a mitad), la fila queda 'activo' PARA SIEMPRE: el
  // wake loop de arriba solo mira 'esperando', el índice único idx_runs_lock impide
  // crear un run nuevo, y cada mensaje entrante entra a resumeRun sin `_await` → se
  // descarta (dead-air total) y el remarketing del contacto queda bloqueado sin
  // recuperación automática. Ningún run real dura horas → un 'activo' inactivo hace
  // más de RUN_STALE_MS es un zombi: se cierra para liberar el lock (el próximo
  // mensaje del cliente arranca un run limpio).
  // Un run 'activo' de verdad vive segundos (el candado del contacto lo acota a minutos): con
  // el corte de 3 h el cliente quedaba MUDO hasta 3 h tras un isolate muerto. 15 min alcanza
  // para el turno más largo posible y cierra la ventana de silencio.
  const ACTIVO_ZOMBI_MS = 15 * 60_000;
  const zombieCut = new Date(now - ACTIVO_ZOMBI_MS).toISOString();
  const { data: zombies } = await db.from("flow_runs")
    .select("id, channel_id, contact_id")
    .eq("estado", "activo").lt("updated_at", zombieCut).limit(50);
  for (const z of zombies ?? []) {
    const { data: done } = await db.from("flow_runs")
      .update({ estado: "completado", wake_at: null })
      .eq("id", (z as any).id).eq("estado", "activo").select("id");
    if (done && done.length) { reaped++; console.warn(`[scheduler] run zombi cerrado (contacto ${(z as any).contact_id})`); }
  }

  // ── 2) Secuencias de remarketing ──────────────────────────────────
  // DESPERTADOR (0078): se piden solo las suscripciones cuyo `proximo_at` ya venció, en vez
  // de pasar lista a todas. Antes el trabajo del tick crecía con el TOTAL de suscritos
  // aunque el 99% no tuviera nada que hacer, y una que no podía enviar —de madrugada, con
  // el cliente a mitad de charla, frenada por el anti-spam— se revisaba igual cada minuto
  // toda la noche. Ahora cada una lleva anotado CUÁNDO tiene sentido volver a mirarla, así
  // que el tick depende de a cuántos les toca AHORA, no de cuántos hay.
  //   · `proximo_at` NULL = nunca calculada → cuenta como vencida, para que las que ya
  //     existían entren en la primera pasada y se sellen solas (sin backfill aparte).
  //   · El orden pone primero a las más atrasadas, que es el reparto justo si un pico deja
  //     más vencidas que el tope.
  // Mismo patrón que `flow_runs.wake_at`, que es como el motor duerme las conversaciones.
  const { data: subs } = await db.from("sequence_subscriptions")
    .select("id, channel_id, contact_id, sequence_id, paso_actual, updated_at, suscrito_at")
    .eq("estado", "activa")
    .or(`proximo_at.is.null,proximo_at.lte.${new Date().toISOString()}`)
    .order("proximo_at", { ascending: true, nullsFirst: true })
    // Se pide un pool y luego se reparte por bot. Con el despertador lo normal es que venzan
    // unas pocas por minuto, pero un pico (el cron caído un rato, o una tanda que se
    // suscribió junta) sí llena la cola — y ahí, sin reparto, el negocio del pico se llevaba
    // los 500 cupos y el remarketing de todos los demás usuarios se quedaba esperando.
    .limit(SEQ_POOL);
  // UNA suscripción por contacto y por tick. Un cliente puede estar en varias secuencias a
  // la vez (la de zapatillas y la del curso), y el anti-spam que impide mandarle dos toques
  // juntos funciona LEYENDO su último toque al empezar y MARCÁNDOLO al terminar — o sea que
  // dependía de que las suscripciones se procesaran una tras otra. Al pasarlas en paralelo
  // (abajo) las dos leerían antes de que ninguna marque y el cliente recibiría los dos
  // mensajes a la vez. Como vienen ordenadas por cita más atrasada, se queda la que lleva
  // más esperando y la otra sale en el tick siguiente.
  const vistos = new Set<string>();
  const unaPorContacto = (subs ?? []).filter((s: any) => {
    if (vistos.has(s.contact_id)) return false;
    vistos.add(s.contact_id);
    return true;
  });
  // El reparto va DESPUÉS de quitar las repetidas por contacto: si fuera antes, un bot podría
  // gastar su turno en dos suscripciones del mismo cliente y una de las dos se descartaría.
  const lote = repartoJusto(unaPorContacto, (s: any) => s.channel_id, SEQ_TICK);
  // En paralelo de a CONC_SEQ. Con el despertador, lo que vence son en su mayoría envíos de
  // verdad, y un envío se va por la red a WhatsApp: en fila india, un pico de cientos no
  // entra en el minuto del tick. Conservador (5), igual que al despertar conversaciones:
  // muy por debajo de lo que Meta admite por segundo, y acota la carga sobre la base.
  let cortadasSeq = 0;
  await enParalelo(lote, CONC_SEQ, async (s: any) => {
    // Mismo presupuesto que al despertar, y por el mismo motivo: lo que no entra en el
    // minuto queda con su cita vencida y lo agarra el tick siguiente.
    if (Date.now() - now > PRESUPUESTO_MS + 8_000) { cortadasSeq++; return; }
    try { if (await processSub(s, now)) fired++; }
    catch (e) {
      console.error("[scheduler] seq:", (e as any)?.message ?? e);
      // Un fallo inesperado NO puede volverse un bucle a toda velocidad. Sin esto, la sub
      // conservaba su `proximo_at` vencido, así que el siguiente tick la elegía otra vez —
      // y si el error saltó DESPUÉS de enviar, el cliente recibía el mismo mensaje una y
      // otra vez. Se aparta 10 minutos: el paso no se pierde (se reintenta), pero deja de
      // repetirse cada minuto. El anti-spam del contacto ya frenaba parte de esto, salvo
      // que el canal lo tenga apagado — que es justo cuando más falta hacía.
      await posponer(s.id, 10 * 60_000).catch(() => {});
    }
  });
  // Ya no hace falta sellar un cursor de rotación en lote: cada `processSub` deja anotado su
  // propio `proximo_at` (envió → cuándo toca el siguiente paso; no pudo → cuándo reintentar),
  // así que la ventana avanza sola y sin escrituras extra.

  // ── 3) Campañas / broadcast ───────────────────────────────────────
  // Hasta cuándo pueden enviar. El `Math.max` es un MÍNIMO GARANTIZADO: si despertar
  // conversaciones y el remarketing ya se comieron el presupuesto, sin esto las campañas se
  // quedarían con cero segundos y una campaña grande no avanzaría NUNCA en un sistema con
  // mucha conversación en vivo. Con el mínimo siempre sale un pedacito del lote, y el resto
  // queda pendiente para el tick siguiente. 6 s sobre un tope de 60 no descuadran el minuto.
  const hastaCampanas = Math.max(now + PRESUPUESTO_MS + 12_000, Date.now() + 6_000);
  try { await processCampaigns(db, hastaCampanas); }
  catch (e) { console.error("[scheduler] campaigns:", (e as any)?.message ?? e); }

  // ── 4) Recordatorios anclados a pedido (§6-SEPTIES) ───────────────
  // Trigger tipo `pedido_recordatorio` config { estado, horas }: si un pedido
  // lleva ≥ horas en ese estado, dispara el flujo UNA sola vez (marca en
  // shipping). Ej.: esperando_adelanto sin pago → nudge; en_agencia sin
  // cobrar el saldo → nudge urgente (la agencia devuelve el paquete).
  let nudged = 0;
  if (tickLento) try { nudged = await processOrderReminders(now); }
  catch (e) { console.error("[scheduler] pedidos:", (e as any)?.message ?? e); }

  // ── 5) Adelantos: recordar y vencer ───────────────────────────────
  let recordados = 0, vencidos = 0;
  if (tickLento) try { ({ recordados, vencidos } = await processAdelantos(now)); }
  catch (e) { console.error("[scheduler] adelantos:", (e as any)?.message ?? e); }

  // ── 5b) Pagos digitales por validar que nadie revisó: aprobarlos solos (si el negocio lo prendió) ──
  let autoAprobados = 0;
  if (tickLento) try { autoAprobados = await processAutoAprobar(now); }
  catch (e) { console.error("[scheduler] auto-aprobar:", (e as any)?.message ?? e); }

  // ── 6) Resúmenes diarios a Telegram (mañana / noche) ──────────────
  let resumenes = 0;
  if (tickLento) try { resumenes = await processResumenes(now); }
  catch (e) { console.error("[scheduler] resumenes:", (e as any)?.message ?? e); }

  // ── 6b) Tipo de cambio del día (una vez al día) ───────────────────
  if (tickLento) try { await actualizarTiposDeCambio(); }
  catch (e) { console.error("[scheduler] tipo de cambio:", (e as any)?.message ?? e); }

  // ── 7) Salud del número de WhatsApp (cada 3 h por canal) ──────────
  // Respaldo del webhook: el token vencido o un número baneado/desconectado se detectan acá
  // aunque Meta no mande (o no llegue) el aviso. Pocos por tick para no comerse el minuto.
  if (tickLento) try { await processSaludWA(now); }
  catch (e) { console.error("[scheduler] salud-wa:", (e as any)?.message ?? e); }

  // ── 7b) Micro apps: correo pendiente, renovación y fin de la prueba ──
  if (tickLento) try { await processMicroapps(now); }
  catch (e) { console.error("[scheduler] microapps:", (e as any)?.message ?? e); }

  // ── 8) Vigilante: cliente que escribió y nadie le contestó ─────────
  if (tickLento) try { await processSinRespuesta(now); }
  catch (e) { console.error("[scheduler] sin-respuesta:", (e as any)?.message ?? e); }

  // ── Cuánto tardó el tick ──────────────────────────────────────────
  // El cron dispara cada 60 s sin esperar respuesta, así que un tick que se pase del minuto
  // NO da error: simplemente el siguiente arranca encima. No se procesa nada dos veces (los
  // locks lo impiden), pero el atraso se acumula y los bots tardan cada vez más en retomar
  // conversaciones — y no hay forma de enterarse mirando el cron, que informa "succeeded"
  // igual. Por eso el tick se mide a sí mismo: el número viaja en la respuesta (queda
  // guardado en net._http_response) y pasado el 70% del minuto lo grita en los logs.
  const ms = Date.now() - now;
  const atendidos = {
    despertadas: (runs ?? []).length - cortadasWake,
    remarketing: lote.length - cortadasSeq,
    // Lo que no entró en el minuto. Si esto sale distinto de 0 tick tras tick, el reloj no
    // da abasto: hay que subir la concurrencia o repartir el cron en varias funciones.
    aplazadas: cortadasWake + cortadasSeq,
  };
  if (ms > 42_000) {
    console.warn(`[scheduler] TICK LENTO: ${ms}ms (despertó ${woke}, remarketing ${fired}). Pasado el minuto los ticks se solapan: sube CONC_WAKE/CONC_SEQ o parte el cron.`);
  }
  return json({ ok: true, ms, atendidos, woke, fired, reaped, nudged, recordados, vencidos, autoAprobados, resumenes });
});

// ── 💱 Tipo de cambio del día (29-oct) ──────────────────────────────
// Rodrigo: que no haya que escribir «cuánto vale un dólar». Una vez al día se baja de open.er-api.com (gratis, sin
// clave, se publica cada día) cuánto vale 1 USD en cada moneda, se guarda en tipos_cambio (el historial sirve para
// convertir cada venta con el cambio de su día) y se pone en channels.usd_rate de cada bot según su moneda — lo que
// ya lee el panel para pasar el gasto de IA a la moneda del negocio. Si la fuente falla, queda el valor de ayer.
const MONEDAS_CAMBIO = ["PEN", "MXN", "COP", "CLP", "ARS", "BOB", "EUR", "BRL", "UYU", "PYG", "VES", "GTQ", "CRC", "DOP", "HNL", "NIO", "PAB", "GBP", "CAD"];
let _cambioListoEl = "";   // el día que ya quedó guardado (por isolate: así no se consulta la base cada minuto)
async function actualizarTiposDeCambio(): Promise<void> {
  // El día en hora de Lima: con la fecha UTC, a las 7 p. m. de Perú ya era «mañana» y el panel decía «al 30» un 29.
  const hoy = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Lima", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  if (_cambioListoEl === hoy) return;
  const { data: ya } = await db.from("tipos_cambio").select("fecha").eq("fecha", hoy).eq("moneda", "PEN").maybeSingle();
  if (ya) { _cambioListoEl = hoy; return; }
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);
  let rates: Record<string, number> = {};
  try {
    const r = await fetch("https://open.er-api.com/v6/latest/USD", { signal: ctl.signal });
    const j = await r.json();
    if (j?.result !== "success" || !j?.rates) throw new Error("respuesta sin tipos de cambio");
    rates = j.rates;
  } finally { clearTimeout(t); }
  const filas = MONEDAS_CAMBIO.filter((m) => Number(rates[m]) > 0)
    .map((m) => ({ fecha: hoy, moneda: m, por_usd: +Number(rates[m]).toFixed(6), fuente: "open.er-api.com" }));
  if (!filas.length) return;
  const { error } = await db.from("tipos_cambio").upsert(filas, { onConflict: "fecha,moneda" });
  if (error) throw error;
  // Cada bot, con el de su moneda (un bot en dólares no lleva tipo de cambio).
  for (const f of filas) {
    await db.from("channels").update({ usd_rate: +Number(f.por_usd).toFixed(4) }).eq("moneda", f.moneda).then(() => {}, () => {});
  }
  _cambioListoEl = hoy;
}

// ── Resúmenes diarios ───────────────────────────────────────────────
// Dos avisos que el operador programa (Canales → Avisos): mañana = cómo fue
// AYER, noche = cómo va HOY. Cada tick (por minuto) revisa si toca mandarlos.
// El texto lo arma construirResumen() (compartido con los comandos de Telegram).
async function processResumenes(tickInicio: number): Promise<number> {
  const now = new Date();
  let sent = 0;
  // Paginado, no `.limit(100)`: a diferencia de flow_runs y sequence_subscriptions (que
  // llevan ORDER BY justo para evitar inanición), acá no había orden NI nada que drene, así
  // que con más de 100 canales con resúmenes activos siempre ganaban los mismos y al resto
  // no le llegaba su digest nunca.
  const chans: any[] = [];
  for (let desde = 0; desde < 100000; desde += 1000) {
    const { data, error } = await db.from("channels")
      .select("id, nombre, timezone, moneda, resumenes, resumen_estado, telegram_chat_ids")
      .eq("activo", true).not("resumenes", "is", null).order("id", { ascending: true }).range(desde, desde + 999);
    if (error) break;
    const filas = data ?? [];
    chans.push(...filas);
    if (filas.length < 1000) break;
  }
  for (const ch of chans ?? []) {
    // Corte por tiempo: con muchos negocios este recorrido es largo y va DESPUÉS de todo lo
    // demás del tick. El resumen tiene una ventana de 60 min desde su hora, así que el que
    // no entra en este minuto sale en el siguiente sin perderse.
    if (Date.now() - tickInicio > PRESUPUESTO_MS + 16_000) break;
    try {
      const cfg = (ch as any).resumenes ?? {};
      const chatIds = (ch as any).telegram_chat_ids ?? [];
      if (!chatIds.length) continue;
      const tz = (ch as any).timezone || "America/Lima";
      const lp = localParts(now, tz);
      const hoy = ymd(lp.y, lp.mo, lp.d);
      const nowMin = lp.hh * 60 + lp.mm;
      const estado = (ch as any).resumen_estado ?? {};
      let dirty = false;

      for (const tipo of ["manana", "noche"] as const) {
        const t = cfg[tipo];
        if (!t || t.on !== true || typeof t.hora !== "string") continue;
        const [hh, mm] = t.hora.split(":").map((x: string) => parseInt(x, 10));
        if (!Number.isFinite(hh) || !Number.isFinite(mm)) continue;
        const horaMin = hh * 60 + mm;
        // Ventana de 60 min desde la hora fijada: tolera atrasos del cron sin
        // que activarlo a media tarde dispare el de la mañana al toque.
        if (nowMin < horaMin || nowMin >= horaMin + 60) continue;
        if (estado[tipo] === hoy) continue; // ya se mandó hoy

        // Mañana resume AYER; noche resume HOY (fecha local).
        let diaYmd = hoy;
        if (tipo === "manana") {
          const inicioHoy = localDayStartUTC(lp.y, lp.mo, lp.d, tz);
          const ay = localParts(new Date(inicioHoy.getTime() - 12 * 3600 * 1000), tz);
          diaYmd = ymd(ay.y, ay.mo, ay.d);
        }
        const cual = tipo === "manana" ? "ayer" : "hoy";
        // RECLAMAR antes de enviar (update condicional): dos ticks solapados (el cron corre
        // cada minuto y con muchos canales un tick pasa del minuto) leían el mismo estado y
        // mandaban el resumen DOS veces. Solo el que logra escribir la marca envía.
        const _previo = estado[tipo] ?? null;
        estado[tipo] = hoy; dirty = true;
        const { data: gano } = await db.from("channels").update({ resumen_estado: estado }).eq("id", (ch as any).id)
          .or(`resumen_estado->>${tipo}.is.null,resumen_estado->>${tipo}.neq.${hoy}`).select("id");
        if (!gano?.length) continue; // otro tick ya lo tomó
        // Si armarlo o mandarlo FALLA, se suelta la marca: antes quedaba «enviado hoy» y ese día
        // no salía (construirResumen lanza a propósito cuando no puede leer los pedidos). Dentro
        // de la ventana de 60 min lo reintenta el tick siguiente.
        let llego = 0, sinToken = false;
        try {
          const texto = await construirResumen(db, ch, diaYmd, cual);
          const secrets = await getChannelSecrets(db, (ch as any).id);
          const token = secrets?.telegram_bot_token;
          if (token) llego = await sendTelegram(token, chatIds, texto); else sinToken = true;
        } catch (e) { console.error("[processResumenes] armar/enviar:", (e as any)?.message ?? e); }
        if (llego > 0) sent++;
        else if (!sinToken) { estado[tipo] = _previo; }   // sin bot de Telegram no hay nada que reintentar
      }
      if (dirty) await db.from("channels").update({ resumen_estado: estado }).eq("id", (ch as any).id);
    } catch (e) { console.error("[processResumenes]", (e as any)?.message ?? e); }
  }
  return sent;
}

// (6-nov, Rodrigo: «que se valide automáticamente cuando pase cierto tiempo, activable y personalizable»)
// Un pago DIGITAL que quedó en Pagos por validar (modo manual, o el bot tuvo dudas) y que nadie aprobó ni rechazó en
// las horas que puso el negocio, se aprueba solo: el cliente ya no espera su acceso hasta que alguien despierte
// (medido: uno del 2-nov esperó 16 h). Rodrigo eligió SOLO por tiempo, sin tope de monto ni excepciones.
//   pedidos_config.digital.auto_aprobar = { activo, horas }
// Se aprueba por order-update, el MISMO camino del panel y de Telegram (entrega, Purchase, hoja, candado de
// operación). Queda en el historial de Pagos por validar y se avisa (Telegram + campanita).
async function processAutoAprobar(now: number): Promise<number> {
  let n = 0;
  const { data: chans } = await db.from("channels").select("id, pedidos_config")
    .eq("activo", true).eq("pedidos_config->digital->auto_aprobar->>activo", "true");
  for (const ch of chans ?? []) {
    if (Date.now() - now > PRESUPUESTO_MS + 12_000) break;
    const cfg = (ch as any)?.pedidos_config?.digital?.auto_aprobar ?? {};
    const horas = Number(cfg.horas);
    if (!(horas > 0)) continue;
    const chId = (ch as any).id;
    const corte = now - horas * 3600_000;
    // Solo los comprobantes que llegaron DESPUÉS de prender la opción: los que ya esperaban (en Prime, uno del 7-oct)
    // no se aprueban de golpe un mes después. Sin la marca (config vieja), se toma «ahora» y no se aprueba nada viejo.
    const desdeOn = Date.parse(String(cfg.desde ?? "")) || now;
    const { data: ords } = await db.from("orders")
      .select("id, contact_id, amount, currency, created_at, shipping, contact:contact_id(wa_id, source)")
      .eq("channel_id", chId).eq("estado", "pendiente").eq("shipping->>digital_pendiente", "true")
      .order("created_at", { ascending: true }).limit(10);
    for (const o of (ords ?? []) as any[]) {
      if (Date.now() - now > PRESUPUESTO_MS + 12_000) break;
      const c = o.contact ?? {};
      if (c.wa_id === "webchat-test" || c.source === "sim") continue;   // pruebas: nunca
      // Desde que llegó el comprobante (si se reenvió, desde el último); si no hay marca, desde que nació el pedido.
      const desde = Date.parse(String(o.shipping?.digital_recibido_at ?? o.created_at));
      if (!Number.isFinite(desde) || desde > corte || desde < desdeOn) continue;
      try {
        const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/order-update`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
          body: JSON.stringify({ order_id: o.id, estado: "confirmada", via: "auto" }),
          signal: AbortSignal.timeout(50_000),
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || j?.error) { console.error(`[auto-aprobar] ${o.id}:`, j?.detalle || j?.error || res.status); continue; }
        if (j?.deduped) continue;   // ya lo aprobó alguien en el mismo instante
        n++;
        const h = Math.round(horas * 10) / 10;
        await db.from("contact_events").insert({ channel_id: chId, contact_id: o.contact_id, tipo: "nota",
          titulo: "🧾 Pago aprobado · Pagos por validar",
          detalle: `digital · ${simboloMoneda(o.currency)} ${o.amount ?? ""} · solo: nadie lo revisó en ${h} h`,
          meta: { decision: "ok", tipo: "digital", order_id: o.id, por: "automático" } }).then(() => {}, () => {});
        await avisar(db, chId, o.contact_id, "pago_auto_aprobado",
          { monto: o.amount ?? "", horas: h }, { foto: o.shipping?.digital_comprobante || undefined }).catch(() => {});
      } catch (e) { console.error(`[auto-aprobar] ${o.id}:`, (e as any)?.message ?? e); }
    }
  }
  return n;
}

// Un pedido de provincia se crea apenas el cliente da sus datos (todavía sin
// pagar), así que la columna "Esperando adelanto" se llenaría de gente que
// nunca pagó. Esto la mantiene limpia sola: primero se le recuerda, y si igual
// no paga, el pedido vence. Las dos cosas son activables y configurables — si
// están apagadas, el Kanban se comporta como antes y lo maneja el operador.
//   pedidos_config.adelanto = {
//     nudge:      { activo, horas, mensaje },
//     vencimiento:{ activo, horas }
//   }
async function processAdelantos(now: number): Promise<{ recordados: number; vencidos: number }> {
  let recordados = 0, vencidos = 0;
  // Paginado en vez de `.limit(50)`: ese tope era arbitrario y MUDO — a partir de la cuenta
  // 51 de la plataforma, esos canales dejaban de recibir recordatorios de adelanto y avisos
  // de vencimiento sin que nada lo dijera. (Aparte, PostgREST corta en 1000 por request,
  // así que subir el número tampoco habría bastado.)
  const chans: any[] = [];
  for (let desde = 0; desde < 100000; desde += 1000) {
    const { data, error } = await db.from("channels").select("id, pedidos_config").eq("activo", true)   // archivados: nada
      .order("id", { ascending: true }).range(desde, desde + 999);
    if (error) break;
    const filas = data ?? [];
    chans.push(...filas);
    if (filas.length < 1000) break;
  }
  for (const ch of chans ?? []) {
    // Mismo corte por tiempo. Lo que no se revisa en este tick sigue cumpliendo la condición
    // (el pedido no se movió), así que lo agarra el siguiente: solo se atrasa un minuto.
    if (Date.now() - now > PRESUPUESTO_MS + 16_000) break;
    const cfg = (ch as any)?.pedidos_config?.adelanto;
    if (!cfg) continue;
    const chId = (ch as any).id;
    if (!(await botEncendido(db, chId))) continue;   // 🔌 bot apagado: ni recuerda ni vence adelantos (le avisaría al cliente)

    // Vencer primero: si ya pasó el plazo, no tiene sentido recordarle.
    const venc = cfg.vencimiento ?? {};
    if (venc.activo && Number(venc.horas) > 0) {
      const cutoff = new Date(now - Number(venc.horas) * 3600 * 1000).toISOString();
      const { data: viejos } = await db.from("orders")
        .select("id, contact_id")
        .eq("channel_id", chId).eq("estado", "esperando_adelanto")
        // 🔴 Ya MANDÓ comprobante (en revisión manual o pagando en partes): el pedido sigue en
        // esperando_adelanto hasta que alguien lo apruebe, y el reloj lo cancelaba con la plata
        // adentro. Eso lo decide una persona, no el vencimiento.
        .is("shipping->>adelanto_comprobante", null)
        .lte("created_at", cutoff).order("created_at", { ascending: true }).limit(50);
      for (const o of viejos ?? []) {
        // 🔴 Solo se cancela si SIGUE esperando adelanto. Entre el select de arriba y este
        // update pasan segundos, y en esos segundos el cliente puede estar pagando: el motor
        // valida su Yape, mueve el pedido a `adelanto_validado`… y este update lo devolvía a
        // CANCELADO. Pagó y le matamos el pedido, en silencio. Con el `.eq(estado)` el update
        // no afecta filas y se sale.
        // Y el error se MIRA: si el update falla, abajo se escribía igual «Pedido vencido» y se
        // bajaba la etapa a perdido — con el pedido VIVO. Peor: el próximo tick lo volvía a
        // elegir (sigue en esperando_adelanto) y repetía la nota cada minuto, para siempre.
        const { data: _canc, error: _eCanc } = await db.from("orders")
          .update({ estado: "cancelado", updated_at: new Date().toISOString() })
          .eq("id", (o as any).id).eq("estado", "esperando_adelanto").select("id");
        if (_eCanc) { console.error(`[scheduler] vencer pedido ${(o as any).id}:`, _eCanc.message); continue; }
        if (!_canc || !_canc.length) continue;   // se movió mientras tanto (¿pagó?) → no se toca
        // 📦 Y lo reservado vuelve al inventario, como en cualquier otra caída del pedido
        // (order-update, cancelación del cliente, actualizarPedido): el stock se aparta al CREAR
        // el pedido, así que cada pedido vencido sin adelanto dejaba sus unidades restadas para
        // siempre (el producto se mostraba agotado con el almacén lleno). Idempotente por
        // stock_devuelto, y solo se marca si el +1 aplicó de verdad (si el CAS agotó, no se da
        // por devuelto). Se relee el shipping DESPUÉS del update: es el que vale.
        try {
          const { data: _oc } = await db.from("orders").select("shipping").eq("id", (o as any).id).maybeSingle();
          const _sh = ((_oc as any)?.shipping ?? {}) as any;
          if (_sh.stock_descontado && !_sh.stock_devuelto && Array.isArray(_sh.stock_mov)) {
            const { ok } = await aplicarStock(db, _sh.stock_mov, 1);
            if (ok) await patchShipping(db, (o as any).id, { stock_devuelto: true }, { ship: _sh });
            else console.error(`[scheduler] vencer pedido ${(o as any).id}: devolver stock — CAS agotó reintentos, NO marcado`);
          }
        } catch (e) { console.error(`[scheduler] vencer pedido ${(o as any).id}: devolver stock:`, (e as any)?.message ?? e); }
        // Recalcular la ETAPA del embudo (igual que la cancelación manual en order-update):
        // sin esto el contacto se quedaba en "interesado" (mapeo de esperando_adelanto)
        // aunque su pedido ya venció → el embudo lo mostraba como lead vivo y ofrecía
        // "Reactivar" un pedido muerto. Baja a "perdido" si no le queda otra compra viva.
        await recomputeStageOnLoss(db, chId, (o as any).contact_id).catch(() => {});
        // Y la secuencia «provincia sin adelanto» de ESE pedido se corta (como al cancelar el
        // cliente): le seguía llegando «tu pedido sigue reservado» sobre un pedido ya vencido.
        await db.from("sequence_subscriptions")
          .update({ estado: "cancelada", updated_at: new Date().toISOString() })
          .eq("contact_id", (o as any).contact_id).eq("estado", "activa").eq("segmento", "provincia_sin_adelanto")
          .then(() => {}, () => {});
        await db.from("contact_events").insert({
          channel_id: chId, contact_id: (o as any).contact_id, tipo: "nota",
          titulo: "Pedido vencido", detalle: `Sin adelanto tras ${venc.horas} h`,
        }).then(() => {}, () => {}); // best-effort
        vencidos++;
      }
    }

    // Recordar: una sola vez por pedido (se marca en shipping).
    const nudge = cfg.nudge ?? {};
    if (nudge.activo && Number(nudge.horas) > 0 && String(nudge.mensaje ?? "").trim()) {
      const cutoff = new Date(now - Number(nudge.horas) * 3600 * 1000).toISOString();
      // 🔴 Los YA recordados se filtran EN la consulta: antes venían en el lote y se saltaban
      // abajo, así que con 50 pedidos recordados (y sin vencimiento activo) el lote eran siempre
      // ellos y a ningún pedido nuevo le llegaba el recordatorio. Orden fijo: sin ORDER BY
      // Postgres puede devolver siempre el mismo subconjunto.
      const { data: pend } = await db.from("orders")
        .select("id, contact_id, shipping")
        .eq("channel_id", chId).eq("estado", "esperando_adelanto")
        .is("shipping->>_nudge_adelanto", null)
        .is("shipping->>adelanto_comprobante", null)   // ya pagó (en revisión): no se le cobra de nuevo
        // En rueda (igual que los recordatorios de pedido): los saltados no se marcan y 100 de ellos
        // tapaban para siempre al pedido 101.
        .or(`shipping->>_nudge_adel_visto.is.null,shipping->>_nudge_adel_visto.lt."${new Date(now - 30 * 60_000).toISOString()}"`)
        .lte("created_at", cutoff).order("created_at", { ascending: true }).order("id").limit(100);
      for (const o of pend ?? []) {
        await patchShipping(db, (o as any).id, { _nudge_adel_visto: new Date().toISOString() }, { sinReloj: true });
        const ship = (o as any).shipping ?? {};
        if (ship._nudge_adelanto) continue; // ya se le recordó
        // Respeta al que pidió que no le escriban (mismo criterio que el
        // remarketing: un "no me escriban" vale para todo).
        const { data: c } = await db.from("contacts")
          .select("no_remarketing, bot_activo, ultimo_auto_msg_at").eq("id", (o as any).contact_id).maybeSingle();
        if ((c as any)?.no_remarketing === true) continue;
        if ((c as any)?.bot_activo === false) continue; // lo tomó un humano
        // chId, no o.channel_id: el select no traía channel_id → antispamMs(undefined) fallaba y
        // caía a las 18 h fijas aunque el negocio hubiera apagado o bajado el anti-spam.
        const _asNudge = await antispamMs(chId);
        if (_asNudge && tocoMktReciente(c, now, _asNudge)) continue; // anti-spam (si está activo): ya recibió un envío automático hace poco
        if (!await enHorario(chId)) continue;
        try {
          // Fuera de la ventana de 24h el texto libre lo rechaza Meta (el cliente
          // que no pagó el adelanto suele estar callado → ventana cerrada). Si el
          // negocio configuró una plantilla de recordatorio, esa sí llega (y
          // dentro del FEP, gratis); si no, se POSTERGA sin marcar → se reintenta
          // cuando el cliente reabra la ventana, o el pedido vence solo (arriba).
          // ¿Sigue esperando el adelanto? El select de arriba puede tener segundos, y en ese
          // rato el cliente pudo pagar (el motor valida el Yape solo). Mandarle entonces
          // «recuerda que falta tu adelanto» a quien acaba de pagar es el mensaje que más
          // desconfianza genera de todo el recorrido. Una lectura chica antes de enviar.
          {
            const { data: _oNow } = await db.from("orders").select("estado").eq("id", (o as any).id).maybeSingle();
            if (!_oNow || (_oNow as any).estado !== "esperando_adelanto") continue;
          }
          let enviado = false;
          if (await ventana24hAbierta(db, (o as any).contact_id)) {
            // Se pasa `o.id` para que {{pedido_saldo}}/{{pedido_sede}} resuelvan ESTE pedido
            // (el que espera adelanto). Sin el orderId, buildContext caía al pedido más
            // reciente del contacto → un cliente con un pedido nuevo recibía el recordatorio
            // con el saldo/sede del pedido equivocado.
            // deliverStep da false si Meta lo rechazó: sellar igual `_nudge_adelanto` dejaba ese
            // pedido sin recordatorio para siempre (y sin el cobro del adelanto).
            enviado = await deliverStep(db, chId, (o as any).contact_id, { mensaje: nudge.mensaje }, (o as any).id);
          } else if (nudge.template_name) {
            // Solo cuenta si SALIÓ (wamid): si no, `_nudge_adelanto` se sellaba y ese pedido
            // no se recordaba nunca más aunque el cliente jamás recibió el recordatorio.
            const wamidN = await sendTemplateToContact(db, chId, (o as any).contact_id, {
              name: nudge.template_name, language: nudge.template_lang, params: nudge.template_params,
            });
            enviado = !!wamidN;
          }
          if (enviado) {
            // Patch ESTRECHO: `ship` se leyó ANTES de mandar el mensaje, y mandarlo tarda
            // segundos (Meta + IA). Reescribir el shipping entero con esa copia borraba lo
            // que se hubiera guardado en el medio — por ejemplo el comprobante del adelanto
            // que el cliente acaba de mandar, que es justo lo que este recordatorio provoca.
            await patchShipping(db, (o as any).id, { _nudge_adelanto: new Date().toISOString() }, { ship });
            await marcarTocoMkt((o as any).contact_id); // sella el anti-spam
            recordados++;
          }
        } catch (e) { console.error("[scheduler] nudge adelanto:", (e as any)?.message ?? e); }
      }
    }
  }
  return { recordados, vencidos };
}

async function processOrderReminders(now: number): Promise<number> {
  // Paginado, no `.limit(50)`: esto NO es un lote que se drene (flow_triggers no marca nada
  // como procesado, así que cada corrida traía los MISMOS 50 primeros). Con más de 50
  // disparadores de este tipo en la plataforma, los de la cola de atrás no se procesaban
  // NUNCA y esos recordatorios de pedido no salían jamás. El `.limit(25)` de los pedidos de
  // abajo sí es un lote legítimo: marca `_nudge_<estado>` en shipping y no se repite.
  const trigs: any[] = [];
  for (let desde = 0; desde < 100000; desde += 1000) {
    const { data, error } = await db.from("flow_triggers")
      .select("id, flow_id, channel_id, config, interrumpe, flows!inner(estado)")
      .eq("tipo", "pedido_recordatorio").eq("activo", true)
      // Desempate por id: un mismo flujo puede tener VARIOS recordatorios de pedido (uno a
      // las 24h, otro a las 72h), así que flow_id no ordena de forma única y al paginar se
      // perdía alguno. Esta consulta es global (todos los canales), o sea que las 1000
      // filas se alcanzan sumando los recordatorios de todos los negocios.
      .order("flow_id", { ascending: true }).order("id", { ascending: true }).range(desde, desde + 999);
    if (error) break;
    const filas = data ?? [];
    trigs.push(...filas);
    if (filas.length < 1000) break;
  }
  let n = 0;
  for (const t of trigs ?? []) {
    // Último corte por tiempo del tick. Estos recordatorios miran pedidos que llevan HORAS
    // en un estado, así que atrasarse un minuto no cambia nada; encimar los ticks sí.
    if (Date.now() - now > PRESUPUESTO_MS + 16_000) break;
    if ((t as any).flows?.estado !== "activo") continue;
    if (!(await canalActivo(db, (t as any).channel_id))) continue;   // bot archivado
    if (!(await botEncendido(db, (t as any).channel_id))) continue;  // 🔌 bot apagado: tampoco recuerda pedidos
    const estado = (t as any).config?.estado;
    const horas = Number((t as any).config?.horas ?? 24);
    if (!estado || !(horas > 0)) continue;
    const cutoff = new Date(now - horas * 3600 * 1000).toISOString();
    // Los ya avisados por ESTE disparador fuera de la consulta (misma trampa que el recordatorio
    // de adelanto: los saltados abajo se quedaban en el lote de 25 y el 26° no recibía nunca el
    // «recoge tu paquete»), y orden fijo.
    const { data: ords } = await db.from("orders")
      .select("id, contact_id, shipping")
      .eq("channel_id", (t as any).channel_id).eq("estado", estado)
      .is(`shipping->>_nudge_${estado}_t${(t as any).id}`, null)
      // En RUEDA: los que se saltan abajo (ventana cerrada, bot en pausa, horario) no se marcan, así
      // que con 100 de ellos el lote era siempre el mismo y el pedido 101 nunca recibía su
      // recordatorio. Cada pedido mirado se sella (sin mover su reloj) y no vuelve por 30 min.
      .or(`shipping->>_rec_visto_t${(t as any).id}.is.null,shipping->>_rec_visto_t${(t as any).id}.lt."${new Date(now - 30 * 60_000).toISOString()}"`)
      .lte("updated_at", cutoff).order("updated_at", { ascending: true }).order("id").limit(100);
    for (const o of ords ?? []) {
      if (!(o as any).contact_id) continue;
      await patchShipping(db, (o as any).id, { [`_rec_visto_t${(t as any).id}`]: new Date().toISOString() }, { sinReloj: true });
      // Si un HUMANO tomó la conversación (bot_activo=false), NO inyectar un flujo
      // automático encima del agente — mismo guard que processAdelantos/processSub.
      const { data: ct } = await db.from("contacts").select("bot_activo, bloqueado, ultimo_auto_msg_at, no_remarketing").eq("id", (o as any).contact_id).maybeSingle();
      if ((ct as any)?.bot_activo === false) continue;
      if ((ct as any)?.bloqueado === true) continue;
      // Opt-out: un recordatorio sobre `esperando_adelanto` es marketing («paga el adelanto»);
      // processAdelantos ya lo respetaba y este no. Los estados logísticos no se frenan.
      if ((ct as any)?.no_remarketing === true && estado === "esperando_adelanto") continue;
      const ship = (o as any).shipping ?? {};
      // Marca por estado Y horas: un flujo con dos recordatorios del mismo estado (24 h «llegó
      // tu paquete» y 72 h «mañana lo devuelven») compartía la marca y el segundo nunca salía.
      // La marca vieja (sin horas) se respeta para no re-avisar a los pedidos ya marcados.
      // Por id del disparador (no por horas: si el negocio edita las horas, la marca vieja
      // dejaba de calzar y el pedido recibía el recordatorio otra vez).
      const mark = `_nudge_${estado}_t${(t as any).id}`;
      if (ship[mark] || ship[`_nudge_${estado}_${horas}h`] || ship["_nudge_" + estado]) continue;
      // Mismos frenos que los demás automáticos (antes: ni horario ni anti-spam → tres
      // automáticos la misma tarde, o un recordatorio a las 3 a. m.).
      if (!await enHorario((t as any).channel_id)) continue;
      const _asRec = await antispamMs((t as any).channel_id);
      if (_asRec && tocoMktReciente(ct, now, _asRec)) continue;
      try {
        // El flujo del recordatorio emite texto libre → fuera de la ventana de
        // 24h Meta lo rechaza y el cliente no recibe nada. Si no se le puede
        // alcanzar, se POSTERGA sin marcar (no se pierde: se reintenta cuando
        // reabra la ventana, o el pedido cambia de estado y deja de aplicar).
        if (!await ventana24hAbierta(db, (o as any).contact_id)) continue;
        // La conversación de venta de provincia queda «esperando» hasta el saldo (es un bucle sin
        // Fin), así que sin `interrumpe` el recordatorio NO salía nunca: justo «recoge tu paquete,
        // mañana la agencia lo devuelve» al cliente callado. Si ese run lleva más de 1 h quieto,
        // se reemplaza (el saldo lo sigue atendiendo su validador, no el run).
        let _optsRec: any = { force: !!(t as any).interrumpe };
        if (!_optsRec.force) {
          const { data: _act } = await db.from("flow_runs").select("estado, updated_at, vars")
            .eq("contact_id", (o as any).contact_id).in("estado", ["activo", "esperando"]).maybeSingle();
          if (_act && (_act as any).estado === "esperando" && now - Date.parse((_act as any).updated_at) > 60 * 60_000
            && (_act as any).vars?._await?.type !== "aprobacion_digital") {   // un pago esperando tu OK no se toca
            _optsRec = { reemplazarEsperando: true };
          }
        }
        const ok = await startFlowRun(db, (t as any).channel_id, (o as any).contact_id,
          (t as any).flow_id, _optsRec);
        if (ok) {
          // Patch estrecho, por lo mismo que el recordatorio de adelanto: `ship` se leyó antes
          // de arrancar el flujo y reescribirlo entero pisa lo que se haya guardado mientras.
          // sinReloj: con el reloj reiniciado, el 2.º recordatorio (72 h, «mañana lo devuelven»)
          // salía a las 96 h, después de la devolución.
          await patchShipping(db, (o as any).id, { [mark]: new Date().toISOString() }, { ship, sinReloj: true });
          await marcarTocoMkt((o as any).contact_id); // cuenta para el anti-spam de los demás
          n++;
        }
      } catch (e) { console.error("[scheduler] nudge:", (e as any)?.message ?? e); }
    }
  }
  return n;
}

// ¿El contacto ya compró? Mira la etapa y, por si acaso, un pedido confirmado
// (la etapa se puede mover a mano; la venta real no miente).
// ¿El contacto ya es cliente FIRME? = compró (venta cerrada al 100%) O se
// comprometió (Lima contraentrega confirmada esperando al motorizado, o
// provincia con el adelanto ya validado). En ambos casos NO hay que seguir
// mandándole remarketing: ofrecerle "última oportunidad / descuento" a alguien
// que ya aceptó pagar el precio completo queda mal y quema la marca.
// El embudo mapea todos los estados de compromiso a la etapa "confirmado" y las
// ventas cerradas a "comprado", así que la etapa basta; igual se revisan los
// estados del pedido por si la etapa quedó rezagada.
// OJO: `esperando_adelanto` y el digital `pendiente` NO cuentan (son etapa
// "interesado" = prospecto que aún puede abandonar) → a esos SÍ se les sigue.
const ESTADOS_FIRMES = [
  "confirmada", "entregado_cobrado", "recogido", "saldo_pagado",       // comprado (100%)
  "confirmado", "en_reparto", "reprogramado", "adelanto_validado",     // comprometido
  "por_despachar", "despachado", "en_agencia",
];
async function yaCompro(contactId: string, productId: string | string[] | null): Promise<boolean> {
  try {
    // Veto POR PRODUCTO (decisión de Rodrigo): un contacto SOLO sale del remarketing de ESTE
    // producto si ya lo compró/comprometió — NO de TODO por haber comprado otra cosa. En un
    // negocio de compra repetida eso recupera el re-enganche de otros productos. (Antes era
    // GLOBAL: cualquier compra vetaba todo el remarketing para siempre.) NO se usa el `stage`
    // del contacto (es global, no por producto). Sin product_id (secuencia general/legacy) →
    // veto GLOBAL como antes (cualquier compra firme).
    let q = db.from("orders").select("id").eq("contact_id", contactId).in("estado", ESTADOS_FIRMES);
    // Varios productos que comparten la secuencia (Guia Experta: los tres en la «general»):
    // comprar CUALQUIERA de ellos saca del remarketing de esa secuencia. Antes se miraba solo el
    // primero y quien compró el 2 o el 3 seguía recibiendo «¿sigues interesado?».
    if (Array.isArray(productId)) { if (productId.length) q = q.in("product_id", productId); }
    else if (productId) q = q.eq("product_id", productId);
    const { data } = await q.limit(1).maybeSingle();
    if (data) return true;
    // Digital que YA PAGÓ y espera tu aprobación (pendiente con comprobante): no se le manda
    // «última oportunidad» ni se le graba la oferta rebajada mientras revisas su Yape.
    let qp = db.from("orders").select("id").eq("contact_id", contactId).eq("estado", "pendiente")
      .not("shipping->>digital_comprobante", "is", null);
    if (Array.isArray(productId)) { if (productId.length) qp = qp.in("product_id", productId); }
    else if (productId) qp = qp.eq("product_id", productId);
    const { data: pend } = await qp.limit(1).maybeSingle();
    return !!pend;
  } catch (_) { return false; }
}

// Producto DUEÑO de una secuencia de remarketing: se deriva del mapa
// products.config.remarketing_seqs (segmento→sequence_id) o remarketing_seq_id, porque la
// sub NO guarda product_id y contacts.product_id es LAST-WRITE (markProduct lo pisa con el
// último producto tocado) → usarlo para el veto por-producto daba el producto equivocado
// (spam a un comprador de A, o baja de un lead vivo de A por comprar B). Cacheado por tick.
// Si la secuencia no mapea a ningún producto (general/legacy/enroll manual) → null → yaCompro
// cae al veto GLOBAL (cualquier compra firme), que es el fallback seguro (no spamear).
const prodSeqCache = new Map<string, Array<{ id: string; seqs: Set<string>; pais?: string }>>();
async function productoDeSecuencia(channelId: string, sequenceId: string): Promise<string | null> {
  try {
    if (!sequenceId) return null;
    let prods = prodSeqCache.get(channelId);
    if (!prods) {
      const { data } = await db.from("products").select("id, config").eq("channel_id", channelId);
      prods = (data ?? []).map((p: any) => {
        const cfg = p.config ?? {};
        const seqs = new Set<string>();
        const map = (cfg.remarketing_seqs && typeof cfg.remarketing_seqs === "object") ? cfg.remarketing_seqs : {};
        for (const v of Object.values(map)) if (v) seqs.add(String(v));
        // (2-nov) …y las secuencias propias de sus ángulos: también son de este producto (freno «ya compró», hora del país).
        const angMap = (cfg.remarketing_seqs_angulo && typeof cfg.remarketing_seqs_angulo === "object") ? cfg.remarketing_seqs_angulo : {};
        for (const v of Object.values(angMap)) if (v) seqs.add(String(v));
        if (cfg.remarketing_seq_id) seqs.add(String(cfg.remarketing_seq_id));
        return { id: p.id as string, seqs, pais: cfg.pais ? String(cfg.pais) : undefined };
      });
      prodSeqCache.set(channelId, prods);
    }
    const hit = prods.find((p) => p.seqs.has(String(sequenceId)));
    return hit ? hit.id : null;
  } catch (_) { return null; }
}
// 🌎 (28-oct) La hora del país de la secuencia: la de la versión de México sale con la hora de México. null = la del bot.
async function zonaDeSecuencia(channelId: string, sequenceId: string): Promise<string | null> {
  try {
    await productoDeSecuencia(channelId, sequenceId);   // llena la caché
    const hit = (prodSeqCache.get(channelId) ?? []).find((p) => p.seqs.has(String(sequenceId)) && p.pais);
    return hit ? zonaDePais(hit.pais) : null;
  } catch (_) { return null; }
}
// TODOS los productos que comparten una secuencia (Guia Experta: los tres apuntan a la misma
// «general»). Sirve para no pisarle el producto al contacto cuando el suyo ya es uno de ellos.
async function productosDeSecuencia(channelId: string, sequenceId: string): Promise<string[]> {
  try {
    await productoDeSecuencia(channelId, sequenceId);   // llena la caché
    const prods = prodSeqCache.get(channelId) ?? [];
    return prods.filter((p) => p.seqs.has(String(sequenceId))).map((p) => p.id);
  } catch (_) { return []; }
}

// Horario permitido del remarketing (hora local del negocio). Sin configurar,
// se manda a cualquier hora (lo de antes). Cacheado por tick.
const horarioCache = new Map<string, any>();
async function enHorario(channelId: string, tzCliente?: string | null): Promise<boolean> {
  try {
    let cfg = horarioCache.get(channelId);
    if (cfg === undefined) {
      const { data } = await db.from("channels").select("remarketing, timezone").eq("id", channelId).maybeSingle();
      cfg = data ?? null;
      horarioCache.set(channelId, cfg);
    }
    const r = cfg?.remarketing;
    // 🔴 `activo !== true`, no `activo === false`. El panel pinta ese switch con `rm.activo?'on':''`
    // —o sea, sin el campo se ve APAGADO— y el motor hacía lo contrario: sin el campo, aplicaba la
    // ventana. Los dos leyendo el mismo dato al revés. Se destapó al guardar el anti-spam: ese botón
    // escribe también `desde`/`hasta` con los valores por defecto de sus inputs (09:00–21:00), así
    // que el canal se quedaba con un horario que el dueño VE apagado y el remarketing se callaba de
    // noche sin que nadie lo hubiera pedido. Manda lo que muestra la pantalla.
    if (!r || r.activo !== true || !r.desde || !r.hasta) return true; // sin restricción
    const tz = tzCliente || cfg?.timezone || "America/Lima";
    const hhmm = new Intl.DateTimeFormat("es-PE", {
      timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false,
    }).format(new Date()).replace(/^24/, "00"); // ICU a veces da "24:xx" a medianoche → "00:xx"
    // Comparación lexicográfica de "HH:MM" (funciona con ceros a la izquierda). Si la
    // ventana CRUZA MEDIANOCHE (desde > hasta, p.ej. 20:00–08:00) hay que unir los dos
    // tramos con OR; con AND, como antes, NINGÚN instante caía dentro → el remarketing
    // nocturno quedaba apagado 24h sin error visible.
    const d = String(r.desde), h = String(r.hasta);
    return d <= h ? (hhmm >= d && hhmm <= h) : (hhmm >= d || hhmm <= h);
  } catch (_) { return true; } // ante la duda, no bloquear el remarketing
}

// Minutos que faltan para que ABRA el horario de remarketing de este canal (null si el canal
// no tiene horario configurado). Reusa el mismo caché por tick que `enHorario`.
async function minutosHastaApertura(channelId: string, tzCliente?: string | null): Promise<number | null> {
  try {
    let cfg = horarioCache.get(channelId);
    if (cfg === undefined) {
      const { data } = await db.from("channels").select("remarketing, timezone").eq("id", channelId).maybeSingle();
      cfg = data ?? null;
      horarioCache.set(channelId, cfg);
    }
    const r = cfg?.remarketing;
    if (!r || r.activo !== true || !r.desde) return null;   // mismo criterio que enHorario
    const tz = tzCliente || cfg?.timezone || "America/Lima";
    const hhmm = new Intl.DateTimeFormat("es-PE", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false })
      .format(new Date()).replace(/^24/, "00");
    const aMin = (s: string) => {
      const [h, m] = String(s).split(":").map(Number);
      return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
    };
    let falta = aMin(String(r.desde)) - aMin(hhmm);
    if (falta <= 0) falta += 24 * 60;        // ya pasó hoy → abre mañana
    return Math.min(falta, 24 * 60);         // techo de seguridad
  } catch (_) { return null; }
}

// ¿El anti-spam de 18h está activo en este canal? Recomendado ON (protege el
// número de un baneo por sobre-envío), pero el negocio puede apagarlo. Default
// ON si no está configurado. Reusa el caché de la config de remarketing.
// Milisegundos de enfriamiento de este canal. 0 = el negocio lo apagó (no hay tope).
// Ante cualquier duda se devuelve el defecto: si no se puede leer la config, se protege el
// número, no al revés.
async function antispamMs(channelId: string): Promise<number> {
  try {
    let cfg = horarioCache.get(channelId);
    if (cfg === undefined) {
      const { data } = await db.from("channels").select("remarketing, timezone").eq("id", channelId).maybeSingle();
      cfg = data ?? null;
      horarioCache.set(channelId, cfg);
    }
    if ((cfg?.remarketing?.antispam ?? true) === false) return 0;
    const h = Number(cfg?.remarketing?.antispam_horas);
    if (!Number.isFinite(h) || h <= 0) return ANTISPAM_MS;
    return Math.min(ANTISPAM_MAX_MS, Math.max(ANTISPAM_MIN_MS, h * 3600 * 1000));
  } catch (_) { return ANTISPAM_MS; }
}

// Secuencias leídas en este tick. Se limpia al inicio de cada invocación (ver arriba): dura
// lo que dura el tick, así que un cambio del operador entra en el minuto siguiente.
// Guarda TAMBIÉN el error, para no perder la distinción entre "no existe" y "no pude leerla"
// —de la que depende no dar por completada una suscripción por un hipo de red—.
const seqCache = new Map<string, { data: any; error: any }>();
async function leerSecuencia(sequenceId: string) {
  const hit = seqCache.get(sequenceId);
  if (hit) return hit;
  const { data, error } = await db.from("sequences").select("*").eq("id", sequenceId).maybeSingle();
  const res = { data, error };
  if (!error) seqCache.set(sequenceId, res);   // un fallo NO se cachea: se reintenta en la siguiente
  return res;
}

// "Vuelve a mirar esta suscripción dentro de X". Es lo que hace que el cron no la revise
// cada minuto para nada: cuando algo la frena (horario, anti-spam, el cliente está a mitad
// de charla) se anota CUÁNDO tendría sentido reintentar, en vez de volver a las 60 segundos.
// Piso de 1 minuto para no crear un bucle apretado; no toca `updated_at`, que es el ancla
// del temporizador del paso (y de la que depende el claim atómico).
async function posponer(subId: string, ms: number) {
  const at = new Date(Date.now() + Math.max(60_000, ms)).toISOString();
  await db.from("sequence_subscriptions").update({ proximo_at: at })
    .eq("id", subId).then(() => {}, () => {});
}

// Intentos de un paso (de mensaje o de plantilla) ante un rechazo TEMPORAL de Meta (cada 15 min) antes de
// saltarlo. Tres cubren un rate limit o un bache de Graph sin trabar la secuencia horas.
const SEQ_MAX_INTENTOS = 3;

// (3-dic) ¿Canal activo? ¿Bot encendido? se preguntaba UNA VEZ POR SUSCRIPCIÓN, y todas las de un bot piden la misma
// fila. Por tick, como la secuencia (seqCache): se limpia al empezar cada tick.
const canalTick = new Map<string, Promise<boolean>>(), botTick = new Map<string, Promise<boolean>>();
function canalActivoTick(id: string) { if (!canalTick.has(id)) canalTick.set(id, canalActivo(db, id)); return canalTick.get(id)!; }
function botEncendidoTick(id: string) { if (!botTick.has(id)) botTick.set(id, botEncendido(db, id)); return botTick.get(id)!; }
async function processSub(s: any, now: number): Promise<boolean> {
  // Bot ARCHIVADO: su remarketing no sale (se re-mira en un día por si lo reactivas).
  if (!(await canalActivoTick(s.channel_id))) { await posponer(s.id, 24 * 3600_000); return false; }
  // 🔌 Bot APAGADO: el remarketing espera (se re-mira en 15 min; al prenderlo sigue donde iba).
  if (!(await botEncendidoTick(s.channel_id))) { await posponer(s.id, 15 * 60_000); return false; }
  const { data: seq, error: errSeq } = await leerSecuencia(s.sequence_id);
  // Distinguir "la secuencia ya no existe" de "no pude leerla". Sin esto, un error transitorio
  // dejaba `seq` en null y caía en el branch de abajo, que marca la suscripción COMPLETADA:
  // ese contacto se quedaba fuera del remarketing PARA SIEMPRE por un hipo de red, en silencio.
  // Ante un error se sale sin tocar nada y el próximo tick reintenta.
  if (errSeq) { console.error(`[secuencia] leer la secuencia ${s.sequence_id}: ${errSeq.message} — se reintenta`); return false; }
  const pasos = Array.isArray((seq as any)?.pasos) ? (seq as any).pasos : [];
  // Modo de disparo (0064). 'goteo' = programado: ignora el silencio y NO se
  // reinicia con la respuesta del cliente; corre su calendario desde que se
  // suscribió. 'reenganche' (default) = el de siempre (se ancla al silencio).
  const esGoteo = (seq as any)?.modo === "goteo";
  // Secuencia PAUSADA (existe pero activo=false): NO tocar la sub — se queda 'activa'
  // y se reanuda sola cuando el operador la reactiva. Antes caía en el mismo branch
  // que 'borrada/terminada' y se marcaba 'completada' → al reactivar nadie se
  // reanudaba: los toques en vuelo se perdían para siempre (200 leads a mitad de
  // camino quedaban muertos con un solo toggle). "Pausar" debe ser reversible.
  // Secuencia PAUSADA: no se toca la suscripción, pero se aparta un rato — sin esto se la
  // revisaba cada minuto mientras siguiera pausada, que pueden ser semanas.
  if (seq && (seq as any).activo === false) { await posponer(s.id, 30 * 60_000); return false; }
  if (!seq || s.paso_actual >= pasos.length) {
    await db.from("sequence_subscriptions")
      .update({ estado: "completada", updated_at: new Date().toISOString() }).eq("id", s.id);
    return false;
  }
  const paso = pasos[s.paso_actual];

  const { data: c } = await db.from("contacts")
    .select("ultimo_mensaje_cliente_at, bot_activo, stage, no_remarketing, ultimo_auto_msg_at, product_id").eq("id", s.contact_id).maybeSingle();
  if (!c) { await posponer(s.id, 60 * 60_000); return false; }   // contacto borrado: casi nunca
  // 🔴 (3-dic, Supabase gratis pasó egress y logs) ¿YA COMPRÓ? va PRIMERO, antes de cualquier freno. Al vender, el bot se
  // apaga (pasa a humano) y el freno de «bot apagado» de abajo iba antes que esto: la suscripción nunca se completaba y
  // se revisaba cada 30 min PARA SIEMPRE. Medido: 499 de 540 suscripciones activas eran de clientes que ya compraron
  // (Prime, desde octubre) y eran ~60 % de los pedidos a la API. Mismo veto por producto que el paso 2) de abajo.
  if (await yaCompro(s.contact_id, await productosDeSecuencia(s.channel_id, s.sequence_id))) {
    await db.from("sequence_subscriptions")
      .update({ estado: "completada", updated_at: new Date().toISOString() }).eq("id", s.id);
    return false;
  }
  // El humano tomó el chat: mientras siga así no hay remarketing que valga. Se vuelve a mirar
  // en un rato en vez de cada minuto (3-dic: 2 h en vez de 30 min; al reactivar el bot, el toque sale como mucho 2 h tarde).
  if ((c as any).bot_activo === false) { await posponer(s.id, 2 * 60 * 60_000); return false; }

  // ── Salvaguardas (requisitos 2 y 16) ──
  // 0) 📢 Modo «solo anuncios»: si el canal lo tiene puesto y este contacto NO vino por un
  //    anuncio, tampoco se le hace remarketing. Antes la perilla solo frenaba al bot cuando
  //    el cliente ESCRIBÍA, así que a un orgánico se le seguían mandando toques automáticos:
  //    desde octubre eso es pagar por escribirle a alguien a quien después no le vas a
  //    contestar. Se POSPONE (no se cancela) a propósito: si mañana apagas la perilla, o si
  //    ese contacto entra por un anuncio, su secuencia sigue donde estaba.
  //    El guard es el MISMO que usa el motor (importado, no copiado): dos copias se separan.
  if (await soloAnunciosBloquea(db, s.channel_id, s.contact_id)) {
    await posponer(s.id, 6 * 60 * 60_000);
    return false;
  }
  // 1) Pidió que no le escriban → se cancela, no se reintenta nunca más.
  if ((c as any).no_remarketing === true) {
    await db.from("sequence_subscriptions")
      .update({ estado: "cancelada", updated_at: new Date().toISOString() }).eq("id", s.id);
    return false;
  }
  // 2) Ya compró O se comprometió → sale del remarketing. Mandarle "última
  //    oportunidad" a alguien que ya pagó, o que ya aceptó pagar y espera su
  //    entrega, es vergonzoso y quema la marca.
  // Veto POR PRODUCTO: el producto es el DUEÑO de esta secuencia (derivado de su sequence_id),
  // NO contacts.product_id (last-write, lo pisa markProduct con el último producto tocado).
  const subProductId = await productoDeSecuencia(s.channel_id, s.sequence_id);
  if (await yaCompro(s.contact_id, await productosDeSecuencia(s.channel_id, s.sequence_id))) {
    await db.from("sequence_subscriptions")
      .update({ estado: "completada", updated_at: new Date().toISOString() }).eq("id", s.id);
    return false;
  }
  // ⏸️ PRODUCTO EN PAUSA (Productos → Pausar): la pausa apaga el producto entero —bienvenida y venta— así que su
  // remarketing tampoco sale: le ofrecería algo que nadie atiende si contesta. Espera y sigue solo al reanudarlo.
  // (Solo si TODOS los productos que comparten la secuencia están en pausa; uno sin flujo de venta no cuenta como pausado.)
  {
    const _prods = await productosDeSecuencia(s.channel_id, s.sequence_id);
    if (_prods.length) {
      const { data: _fv } = await db.from("flows").select("product_id, estado")
        .eq("channel_id", s.channel_id).eq("role", "venta").in("product_id", _prods);
      const _filas = (_fv ?? []) as any[];
      const _pausados = _prods.filter((p) => { const f = _filas.filter((x) => x.product_id === p); return f.length > 0 && !f.some((x) => x.estado === "activo"); });
      // (3-dic) 1 h en vez de 15 min: un producto en pausa suele quedarse así días (Aprendo jugando de Antonella).
      if (_pausados.length === _prods.length) { await posponer(s.id, 60 * 60_000); return false; }
    }
  }
  // 3) Fuera del horario permitido → esperar al próximo tick (no se pierde el
  //    paso, solo se posterga hasta una hora decente).
  // Fuera del horario de remarketing. Se aparta hasta que ABRA (antes se la revisaba cada
  // minuto toda la noche sin poder enviar), MÁS un desfase aleatorio de hasta 45 minutos.
  //
  // El desfase no es un detalle: sin él, todo lo que venció durante la noche vuelve a estar
  // listo EXACTAMENTE en el minuto de apertura y sale en ráfaga desde el mismo número —
  // cientos de mensajes de marketing en dos minutos, todos los días a la misma hora. Es justo
  // el patrón que hace que WhatsApp te baje la calidad, o sea lo contrario de para lo que
  // existe el horario. Las campañas ya espacian sus envíos uno a uno; las secuencias no lo
  // necesitaban porque salen desparramadas solas... salvo después de la noche, que es cuando
  // se amontonan. Con el desfase, la misma tanda se reparte a lo largo de tres cuartos de
  // hora y cada cliente recibe su mensaje a una hora distinta, que además parece más humano.
  const _tzSeq = await zonaDeSecuencia(s.channel_id, s.sequence_id);   // 🌎 la versión de otro país, con su hora
  if (!await enHorario(s.channel_id, _tzSeq)) {
    const falta = await minutosHastaApertura(s.channel_id, _tzSeq);
    const desfase = Math.floor(Math.random() * 45);
    await posponer(s.id, ((falta ?? 20) + desfase) * 60_000);
    return false;
  }

  // Temporizador del paso: cuenta desde el MÁS RECIENTE entre (a) cuándo se envió
  // el paso anterior —`updated_at` se sella en cada avance— y (b) el último
  // mensaje del cliente. Así cada paso corre DESDE EL PASO ANTERIOR (el "espera
  // entre toques" que configura el negocio), pero si el cliente RESPONDE su
  // mensaje es más reciente → el temporizador se REINICIA y no se le insiste
  // mientras haya conversación. (El paso 1 no tiene "paso anterior": updated_at
  // ≈ suscrito_at → cuenta desde que mostró interés / su último mensaje.)
  // En 'goteo' el ancla NO incluye el mensaje del cliente → el reloj corre desde
  // la suscripción / el paso anterior, sin reiniciarse si el cliente responde.
  // En silencio también cuenta el ÚLTIMO MENSAJE SALIENTE (operador o bot): si el operador
  // contestó a mano hace una hora sin pausar el bot, el reenganche caía ENCIMA de su respuesta
  // («¿sigues interesado?» a quien acaba de recibir una respuesta humana).
  let ultimoOut: string | null = null;
  if (!esGoteo) {
    try {
      // Solo lo que escribió una PERSONA (sent_by human): los mensajes del propio bot no cuentan,
      // si no el reenganche se pospondría para siempre (el bot casi siempre habla último).
      const { data: lo } = await db.from("messages").select("ts").eq("contact_id", s.contact_id).eq("direction", "out").eq("sent_by", "human")
        .order("ts", { ascending: false }).limit(1).maybeSingle();
      ultimoOut = (lo as any)?.ts ?? null;
    } catch (_) { /* sin dato → como antes */ }
  }
  const marcas = (esGoteo
    ? [s.updated_at, s.suscrito_at]
    : [(c as any).ultimo_mensaje_cliente_at, s.updated_at, s.suscrito_at, ultimoOut])
    .map((t) => (t ? new Date(t).getTime() : NaN))
    .filter((t) => Number.isFinite(t));
  const anchor = marcas.length ? Math.max(...marcas) : now;
  const silenceSec = (now - anchor) / 1000;
  const umbral = Number(paso.umbral_silencio_seg ?? paso.delay_seg ?? 0);
  // Aún no toca. Este es EL caso común, y acá la hora exacta se sabe: falta
  // `umbral - silenceSec`. Se anota y no se la vuelve a mirar hasta entonces — es lo que
  // hace que un paso de "espera 3 días" cueste UNA revisión en tres días en vez de 4.320.
  // Ojo con el ancla: en modo reenganche cuenta también el último mensaje del cliente, así
  // que si contesta el plazo se corre hacia adelante; por eso se recalcula acá cada vez que
  // se la mira, en lugar de fiarse del valor viejo.
  if (silenceSec < umbral) { await posponer(s.id, (umbral - silenceSec) * 1000); return false; }

  // No interrumpir una conversación GENUINAMENTE activa → reintentar en el próximo
  // tick. Un run 'activo' se está ejecutando ahora → siempre espera. Uno 'esperando'
  // bloquea solo si su última actividad es reciente (más nueva que lo que el paso
  // lleva esperando, con tope RUN_STALE_MS); si quedó 'esperando' hace rato (cliente
  // que abandonó tras el saludo, sin timeout que cierre el run) YA NO bloquea, así la
  // secuencia por fin alcanza al silencioso. (Solo puede haber UN run activo/esperando
  // por contacto: índice único parcial idx_runs_lock.)
  const { data: active } = await db.from("flow_runs").select("estado, updated_at")
    .eq("contact_id", s.contact_id).in("estado", ["activo", "esperando"]).maybeSingle();
  if (active) {
    const idleMs = now - new Date((active as any).updated_at).getTime();
    const graceMs = Math.min(umbral * 1000, RUN_STALE_MS);
    // Un run 'activo' se está ejecutando AHORA → nunca lo cortamos (en cualquier
    // modo). El 'esperando' idle solo frena al reenganche (que respeta el
    // silencio); el goteo lo ignora — su gracia es no meterse a mitad de una
    // ejecución viva, no esperar a que el cliente se calle.
    // El cliente está a mitad de una conversación con el bot: no se le encima remarketing.
    // Se vuelve en un rato (antes, cada minuto mientras durara la charla).
    if ((active as any).estado === "activo") { await posponer(s.id, 15 * 60_000); return false; }
    // Conversación reciente pero parada: se espera a que se enfríe lo que falte del margen.
    if (!esGoteo && idleMs < graceMs) { await posponer(s.id, graceMs - idleMs); return false; }
  }

  // Anti-spam: no encimar envíos automáticos. Si ya recibió un toque de marketing
  // (otra secuencia, un nudge, o una campaña) dentro de la ventana de enfriamiento,
  // se posterga al próximo tick — no se pierde el paso, solo espera.
  // Ya recibió un toque automático hace poco. Se sabe exactamente cuándo se libera: cuando
  // el último toque cumpla ANTISPAM_MS.
  const _asMs = await antispamMs(s.channel_id);
  if (_asMs && tocoMktReciente(c, now, _asMs)) {
    const desde = new Date((c as any).ultimo_auto_msg_at).getTime();
    await posponer(s.id, _asMs - (now - desde));
    return false;
  }

  // Claim ATÓMICO del paso: reclama ESTA sub reescribiendo updated_at solo si nadie
  // la tocó desde que la leímos (mismo paso_actual y mismo updated_at). El cron se
  // invoca fire-and-forget; si un tick pasa de 60s, el siguiente arranca solapado y
  // AMBOS seleccionan las mismas subs 'activa' → sin este claim, el mismo paso se
  // enviaba DOS veces (doble toque + doble conversación Meta). Debe ir ANTES de
  // escribir la oferta y de enviar. Si no afecta filas, otro tick ya lo tomó.
  const _claimStamp = new Date().toISOString();
  let _claimQ = db.from("sequence_subscriptions").update({ updated_at: _claimStamp })
    .eq("id", s.id).eq("paso_actual", s.paso_actual);
  _claimQ = s.updated_at ? _claimQ.eq("updated_at", s.updated_at) : _claimQ.is("updated_at", null);
  const { data: _claim } = await _claimQ.select("id");
  if (!_claim || !_claim.length) return false;
  // Si después del claim NO se envía y se va a reintentar (run activo, Meta frenó), hay que
  // devolver el `updated_at` viejo: es el ANCLA del silencio, y con el sello del claim el
  // siguiente intento medía silencio ≈ 0 y reprogramaba el paso casi el umbral entero otra
  // vez (un «reintento en 15 min» que terminaba en 3 días).
  const _desclamar = () => db.from("sequence_subscriptions").update({ updated_at: s.updated_at ?? null })
    .eq("id", s.id).eq("updated_at", _claimStamp).then(() => {}, () => {});

  // Todo lo que sigue va DESPUÉS del claim: si algo revienta acá (un hipo de red leyendo la
  // ventana de 24h, la base que no contesta) la sub se queda RECLAMADA —con `updated_at` sellado
  // recién— y el reintento de 10 minutos mide silencio ≈ 0 contra ese sello: el paso no se
  // pierde, pero se corre el umbral ENTERO (un toque de «3 días» se iba tres días más) y nadie
  // se entera. Si NO llegó a salir nada se devuelve el ancla y el reintento sí manda. Si ya
  // salió, el sello se queda: mejor atrasar un toque que repetírselo al cliente.
  let toco = false;
  let _ofertaEscrita = false;
  let _rebajarPedido: null | (() => Promise<void>) = null;
  // Quita la oferta que este paso grabó si al final el cliente no la vio. Todas las salidas
  // sin envío pasan por acá: antes los `return` de «flujo no arrancó» y «Meta frenó, se
  // pospone» salían sin limpiar y la oferta quedaba viva (y se renovaba en cada reintento).
  const _retirarOferta = async () => {
    try {
      const { data: cOf } = await db.from("contacts").select("oferta_activa").eq("id", s.contact_id).maybeSingle();
      const of = (cOf as any)?.oferta_activa;
      if (of && of.origen === "remarketing" && String(of.opcion_id) === String(paso?.oferta?.version_id)) {
        await db.from("contacts").update({ oferta_activa: null }).eq("id", s.contact_id);
        console.warn(`[secuencia] paso ${s.paso_actual} de ${s.contact_id}: no salió nada → se retira la oferta grabada (evita el descuento fantasma)`);
      }
    } catch (_) { /* best-effort */ }
  };
  let _reintentar = false;   // rechazo temporal de Meta en un paso de mensaje → se pospone sin avanzar
  try {
    // Oferta identificada: el paso puede pegar un DESCUENTO al contacto para una
    // opción concreta. El motor lo lee al validar el pago (precioEsperado), así un
    // "te dejo el X a S/Y" no es solo texto: el OCR valida contra el precio con
    // descuento, y el {{precio}} del mensaje ya sale rebajado. Vence a las N horas.
    // ¿Este paso REALMENTE va a enviar? La plantilla (HSM) sale SIEMPRE; el flujo y el
    // mensaje de texto libre SOLO dentro de la ventana de 24h. Se calcula ANTES de grabar
    // la oferta: si no, el cliente nunca vería "te dejo a S/Y" pero el validador aceptaría
    // igual ese precio rebajado (descuento fantasma / pérdida de margen).
    const enVentana = await ventana24hAbierta(db, s.contact_id);
    // Con contenido REAL: una variante vacía (todas las versiones apagadas) contaba como «va a
    // enviar», grababa la oferta rebajada y el paso avanzaba sin mandar nada → el validador de
    // OCR aceptaba un descuento que el cliente nunca vio.
    const hayVariante = Array.isArray(paso.variantes) && paso.variantes.some((v: any) =>
      v && v.activo !== false && Array.isArray(v.bubbles) && v.bubbles.some((b: any) => String(b?.text ?? "").trim() || b?.media_url));
    const vaAEnviar = !!paso.template_name
      || (!!paso.flow_id && enVentana)
      || (!!(String(paso.mensaje ?? "").trim() || paso.bubbles?.length || hayVariante) && enVentana);
    if (vaAEnviar && paso.oferta && paso.oferta.version_id && paso.oferta.precio != null) {
      _ofertaEscrita = true;
      // SIEMPRE con caducidad: si el paso no configura `vence_horas` (o es 0), antes
      // quedaba `vence=null` = descuento ETERNO → el validador aceptaba el precio rebajado
      // para siempre (y en recompras/extras de esa misma versión). Default de 72h.
      const venceH = Number(paso.oferta.vence_horas);
      // «No caduca» (panel, 13-oct) = 90 días: largo, pero nunca eterno.
      const vh = paso.oferta.no_caduca ? 90 * 24 : Number.isFinite(venceH) && venceH > 0 ? venceH : 72;
      const vence = new Date(now + vh * 3600 * 1000).toISOString();
      await db.from("contacts").update({
        oferta_activa: { opcion_id: paso.oferta.version_id, precio: Number(paso.oferta.precio), vence, origen: "remarketing" },
      }).eq("id", s.contact_id).then(() => {}, () => {}); // best-effort (columna 0030)
      // 🔴 Y si ya tiene un pedido de provincia ESPERANDO ADELANTO de esa misma presentación, se
      // rebaja también el PEDIDO: la oferta solo bajaba el {{precio}} del mensaje, el pedido seguía
      // con el total y el saldo viejos, y en la agencia le cobraban S/79 al que le dijimos S/59.
      // ⏳ Pero RECIÉN cuando el toque salió (ver `_rebajarPedido` abajo): hacerlo acá, antes
      // de enviar, dejaba el pedido rebajado aunque la plantilla fallara o se pospusiera —
      // y la retirada de la oferta solo limpiaba el contacto, nunca el pedido.
      _rebajarPedido = async () => { try {
        const { data: oAd } = await db.from("orders").select("id, amount, shipping")
          .eq("contact_id", s.contact_id).eq("estado", "esperando_adelanto").eq("version_id", paso.oferta.version_id)
          .order("created_at", { ascending: false }).limit(1).maybeSingle();
        const shA = ((oAd as any)?.shipping ?? {}) as any;
        if (oAd && !shA.monto_manual) {
          const mult = Number(shA.cantidad) > 1 ? Number(shA.cantidad) : 1;
          const nuevo = Math.round((Number(paso.oferta.precio) * mult + (Number(shA.envio_cobrado) || 0)) * 100) / 100;
          const delta = Math.round(((Number((oAd as any).amount) || 0) - nuevo) * 100) / 100;
          if (delta > 0.009) {
            await db.from("orders").update({ amount: nuevo }).eq("id", (oAd as any).id).eq("estado", "esperando_adelanto");
            const sv = Number(shA.saldo);
            await patchShipping(db, (oAd as any).id, {
              ...(Number.isFinite(sv) ? { saldo: String(Math.max(0, Math.round((sv - delta) * 100) / 100)) } : {}),
              oferta_aplicada: { antes: Number((oAd as any).amount) || 0, despues: nuevo, at: new Date().toISOString() },
            }, { sinReloj: true });
          }
        }
      } catch (e) { console.error("[secuencia] rebajar pedido con la oferta:", (e as any)?.message ?? e); } };
    }

    // Disparar el paso: flujo, plantilla HSM (fuera de 24h) o mensaje/burbujas.
    // `toco` marca si de verdad salió algo (para sellar el anti-spam solo entonces).
    if (paso.flow_id) {
      // El flujo arranca con texto libre (un saludo) casi siempre → igual que el mensaje,
      // SOLO se corre dentro de la ventana; fuera, se avanza sin correrlo. Antes esta rama
      // NO chequeaba la ventana → emitía texto libre fuera de 24h (violación de política de
      // WhatsApp: degrada/banea el número). Para alcanzar a un silencioso, usa una plantilla.
      // `toco` refleja el RETORNO de startFlowRun: devuelve false si ya hay un run
      // activo/esperando (p.ej. un run rancio que el guard dejó pasar) → el flujo NO
      // corrió, así que NO se debe consumir el paso ni sellar el anti-spam (se reintenta
      // el próximo tick). Antes se marcaba toco=true a ciegas → paso perdido + oferta ya
      // escrita sin que el cliente viera nada (descuento fantasma).
      if (enVentana) {
        // `startFlowRun` devuelve false por DOS motivos muy distintos, y confundirlos deja la
        // secuencia muerta: (a) el cliente está a mitad de otra conversación → hay que
        // reintentar; (b) el flujo está en BORRADOR o lo borraron → no va a arrancar nunca, y
        // reintentar cada tick clava al contacto en este paso para siempre (jamás le llegan los
        // siguientes toques) sin que nadie se entere. El caso (b) se trata como la rama de
        // plantilla de abajo: se registra el motivo y se AVANZA saltándose el toque.
        const { data: fl } = await db.from("flows").select("estado").eq("id", paso.flow_id).maybeSingle();
        const flujoUsable = !!fl && (fl as any).estado === "activo";
        if (!flujoUsable) {
          console.warn(`[secuencia] paso ${s.paso_actual} de ${s.contact_id}: el flujo ${paso.flow_id} ${fl ? `está en "${(fl as any).estado}"` : "ya no existe"} → no puede arrancar; se salta este toque y avanza`);
          // Que quede en la Actividad del contacto, igual que el fallo de plantilla. Antes esto
          // solo iba a la consola: un paso apuntando a un flujo en BORRADOR (o borrado) se
          // saltaba para todos los suscritos, toque tras toque, y el negocio veía la secuencia
          // «corriendo» sin que llegara nunca nada.
          await db.from("contact_events").insert({
            channel_id: s.channel_id, contact_id: s.contact_id, tipo: "nota",
            titulo: "🔕 El flujo de la secuencia no arrancó",
            detalle: `Paso ${s.paso_actual}: el flujo ${fl ? `está en «${(fl as any).estado}»` : "ya no existe"}. Publícalo (o cámbiale el paso a la secuencia) — se saltó este toque.`,
          }).then(() => {}, () => {});
        } else {
          // Si llegó hasta acá con un run «esperando», el filtro de arriba ya lo dio por rancio.
          const ok = await startFlowRun(db, s.channel_id, s.contact_id, paso.flow_id,
            ((active as any)?.estado === "esperando"
              && now - new Date((active as any).updated_at).getTime() >= Math.min(umbral * 1000, RUN_STALE_MS))
              ? { reemplazarEsperando: true } : undefined);   // en Goteo, uno reciente NO se corta
          toco = !!ok;
          if (!ok) {
            // Ya hay un run activo/esperando: el cliente está a mitad de una conversación. NO se
            // consume el paso ni se avanza: se REINTENTA el próximo tick, cuando el run se
            // libere. Antes se caía a avanzar `paso_actual` igual (el `return` faltaba) → el
            // paso de re-enganche se perdía en silencio sin enviar nada.
            console.warn(`[secuencia] paso ${s.paso_actual} de ${s.contact_id}: flujo NO arrancó (run activo/esperando) → se reintenta el próximo tick`);
            if (_ofertaEscrita) await _retirarOferta();
            await _desclamar();
            return false;
          }
        }
      }
      else console.warn(`[secuencia] paso ${s.paso_actual} de ${s.contact_id}: flujo fuera de 24h → no se corre (ponle plantilla al paso)`);
    }
    else if (paso.template_name) {
      // El envío de plantilla puede FALLAR (Meta la rechaza: plantilla no aprobada,
      // pausada, o params inválidos). Sin este try/catch el throw se propagaba fuera
      // de processSub y `paso_actual` NUNCA avanzaba → la secuencia se trababa en un
      // reintento infinito cada tick (y jamás llegaban los pasos siguientes). Ahora se
      // registra y se AVANZA igual (se salta ese toque) para no bloquear la secuencia.
      try {
        // sendTemplateToContact NO lanza cuando no pudo enviar (canal sin token, contacto BSUID
        // sin número): registra el mensaje como `failed` y devuelve "". Contar eso como toque
        // sellaba el anti-spam, dejaba grabada la oferta que el cliente nunca vio y consumía el
        // paso: con un token vencido, las secuencias «recorrían» todos sus toques sin que nadie
        // recibiera nada. Solo cuenta si hay wamid (o "simulado" en un contacto de prueba).
        const wamidSeq = await sendTemplateToContact(db, s.channel_id, s.contact_id, {
          name: paso.template_name, language: paso.template_lang, params: paso.template_params,
          preferirTexto: true,   // con la ventana abierta sale como texto (gratis), no como plantilla cobrada
        });
        toco = !!wamidSeq;
        if (!toco) {
          await db.from("contact_events").insert({
            channel_id: s.channel_id, contact_id: s.contact_id, tipo: "nota",
            titulo: "🔕 Plantilla de la secuencia no salió",
            detalle: `Paso ${s.paso_actual}: «${paso.template_name}» — el canal no pudo enviar (¿WhatsApp desconectado o contacto sin número?). Se saltó este toque.`,
          }).then(() => {}, () => {});
        }
      } catch (e) {
        // Rechazo TEMPORAL de Meta (rate limit del número, 5xx, tope por usuario): no es culpa
        // del paso ni del contacto. Avanzar igual le quitaba el toque a 200 suscriptores por un
        // minuto malo de Graph. Se pospone 15 min sin consumir el paso.
        const meta = (e as any)?.meta;
        const _temporalTpl = !!(meta && esRechazoTemporal(meta));
        if (_temporalTpl) {
          // …pero con TOPE, igual que el paso de mensaje (abajo): sin él, un 131049 (Meta frena el
          // marketing a ese usuario) que dura días dejaba al cliente clavado en este paso,
          // reintentando cada 15 min para siempre y sin llegar nunca a los pasos siguientes.
          // Mismo contador: notas con meta.seq_reintento desde el ancla del paso (sin columna nueva);
          // si no se puede contar se da por agotado (mejor saltar un toque que reintentar sin fin).
          let _intento = SEQ_MAX_INTENTOS;
          const _clave = `${s.sequence_id}:${s.paso_actual}`;
          const { count: _previos, error: _errCnt } = await db.from("contact_events")
            .select("id", { count: "exact", head: true })
            .eq("contact_id", s.contact_id).eq("meta->>seq_reintento", _clave)
            .gte("created_at", new Date(s.updated_at ?? s.suscrito_at ?? 0).toISOString());
          if (!_errCnt) _intento = (_previos ?? 0) + 1;
          if (_intento < SEQ_MAX_INTENTOS) {
            await db.from("sequence_subscriptions").update({ proximo_at: new Date(Date.now() + 15 * 60_000).toISOString() }).eq("id", s.id);
            console.warn(`[secuencia] paso ${s.paso_actual} de ${s.contact_id}: Meta frenó la plantilla "${paso.template_name}" (code ${meta?.code}) → se pospone 15 min (intento ${_intento} de ${SEQ_MAX_INTENTOS})`);
            await db.from("contact_events").insert({ channel_id: s.channel_id, contact_id: s.contact_id, tipo: "nota",
              titulo: "⏳ Un paso del remarketing se reintenta",
              detalle: `Paso ${s.paso_actual + 1}: Meta frenó la plantilla «${paso.template_name}» un rato — se reintenta en 15 min (intento ${_intento} de ${SEQ_MAX_INTENTOS})`,
              meta: { seq_reintento: _clave } }).then(() => {}, () => {});
            if (_ofertaEscrita) await _retirarOferta();
            await _desclamar();
            return false;
          }
          // Agotados: sigue abajo como un fallo firme → nota en la Actividad y el paso avanza.
        }
        console.warn(`[secuencia] paso ${s.paso_actual} de ${s.contact_id}: plantilla "${paso.template_name}" falló (${String((e as any)?.message ?? e)}) → se salta este toque y avanza`);
        // Que quede en la Actividad del contacto: un fallo permanente (variables que no calzan,
        // plantilla borrada) se saltaba en silencio, contacto por contacto, para siempre.
        await db.from("contact_events").insert({
          channel_id: s.channel_id, contact_id: s.contact_id, tipo: "nota",
          titulo: "🔕 Plantilla de la secuencia no salió",
          detalle: `Paso ${s.paso_actual}: «${paso.template_name}» — ${String((e as any)?.message ?? e).slice(0, 160)}${_temporalTpl ? ` (${SEQ_MAX_INTENTOS} intentos)` : ""}. Se saltó este toque.`,
        }).then(() => {}, () => {});
      }
    }
    // Mensaje del paso: texto simple, burbujas multimedia o rotación de variantes.
    // Las secuencias se disparan por silencio → la ventana de 24h casi siempre
    // está cerrada, y el texto libre lo rechaza Meta. Si el paso no tiene
    // plantilla (rama de arriba), solo se envía dentro de la ventana; fuera, se
    // avanza igual para no estancar la secuencia (para alcanzar a un silencioso
    // hay que ponerle una plantilla a este paso).
    else if (paso.mensaje || paso.bubbles?.length || paso.variantes?.length) {
      if (enVentana) {
        // Solo cuenta como "toque de marketing" si REALMENTE salió: deliverStep devuelve false
        // cuando Meta lo rechaza (no lanza). Marcarlo igual le quema al contacto el cooldown de
        // remarketing sin haber recibido nada.
        // Se le pasa de qué secuencia y paso viene: es lo que permite medir después qué
        // variante de copy reenganchó (ver variante_envios).
        // Desde cuándo mirar los mensajes de ESTE intento (2 s de margen por el reloj de la base).
        const _intentoDesde = new Date(Date.now() - 2_000).toISOString();
        if (await deliverStep(db, s.channel_id, s.contact_id, paso, null,
          { sequence_id: s.sequence_id, paso: s.paso_actual })) toco = true;
        else {
          // ¿Fue un rechazo TEMPORAL de Meta (rate limit, 5xx, red) y no salió NADA? Entonces no
          // se consume el paso: se pospone 15 min, igual que la rama de plantilla. Antes se
          // avanzaba igual y un minuto malo de Graph le quitaba el toque al contacto para siempre.
          // deliverStep solo dice sí/no, así que el motivo se lee de lo que emit dejó anotado en
          // `messages` (status failed + error de Meta). Si alguna burbuja SÍ salió no se reintenta:
          // se le repetiría al cliente lo que ya recibió.
          let _temporal = false;
          try {
            const { data: outs } = await db.from("messages").select("status, error")
              .eq("contact_id", s.contact_id).eq("direction", "out").gte("ts", _intentoDesde).limit(20);
            const filas = (outs ?? []) as any[];
            _temporal = filas.length > 0 && filas.every((m) => m.status === "failed")
              && filas.some((m) => esRechazoTemporal(m.error));
          } catch (_) { /* sin dato → como antes: se salta el toque */ }
          // Tope de reintentos: el contador vive en la Actividad del contacto (contact_events.meta),
          // contando los reintentos de ESTE paso desde el ancla del paso anterior — sin columna nueva.
          // Si no se puede contar se da por agotado (mejor saltar un toque que reintentar sin fin).
          let _intento = SEQ_MAX_INTENTOS;
          const _clave = `${s.sequence_id}:${s.paso_actual}`;
          if (_temporal) {
            const { count: _previos, error: _errCnt } = await db.from("contact_events")
              .select("id", { count: "exact", head: true })
              .eq("contact_id", s.contact_id).eq("meta->>seq_reintento", _clave)
              .gte("created_at", new Date(s.updated_at ?? s.suscrito_at ?? 0).toISOString());
            if (!_errCnt) _intento = (_previos ?? 0) + 1;
          }
          if (_temporal && _intento < SEQ_MAX_INTENTOS) {
            console.warn(`[secuencia] paso ${s.paso_actual} de ${s.contact_id}: Meta frenó el envío (temporal) → se pospone 15 min (intento ${_intento} de ${SEQ_MAX_INTENTOS})`);
            await db.from("contact_events").insert({ channel_id: s.channel_id, contact_id: s.contact_id, tipo: "nota",
              titulo: "⏳ Un paso del remarketing se reintenta",
              detalle: `Paso ${s.paso_actual + 1}: Meta frenó el envío un rato — se reintenta en 15 min (intento ${_intento} de ${SEQ_MAX_INTENTOS})`,
              meta: { seq_reintento: _clave } }).then(() => {}, () => {});
            _reintentar = true;
          } else {
            console.warn(`[secuencia] paso ${s.paso_actual} de ${s.contact_id}: Meta rechazó el envío → no cuenta como toque`);
            // …y queda en la Actividad del contacto: antes la secuencia terminaba «completada» sin haber mandado nada y
            // sin rastro fuera de la consola (auditoría 2026-09-30).
            await db.from("contact_events").insert({ channel_id: s.channel_id, contact_id: s.contact_id, tipo: "nota",
              titulo: "🔕 Un paso del remarketing no salió",
              detalle: `Paso ${s.paso_actual + 1}: Meta rechazó el envío${_temporal ? ` (${SEQ_MAX_INTENTOS} intentos)` : ""} — se saltó este toque` }).then(() => {}, () => {});
          }
        }
      } else {
        console.warn(`[secuencia] paso ${s.paso_actual} de ${s.contact_id}: fuera de 24h y sin plantilla → no se envía (ponle plantilla al paso para alcanzarlo)`);
        await db.from("contact_events").insert({ channel_id: s.channel_id, contact_id: s.contact_id, tipo: "nota",
          titulo: "🔕 Un paso del remarketing no salió",
          detalle: `Paso ${s.paso_actual + 1}: ya pasaron las 24 h de WhatsApp y el paso no tiene plantilla — ponle una para alcanzarlo` }).then(() => {}, () => {});
      }
    }
    if (toco) await marcarTocoMkt(s.contact_id);
    // 🎁 Paso que OFRECE la prueba gratis de una micro app: desde ahora (7 días) la IA de venta puede
    // activarla si el cliente dice que sí (ver bloquesMicroappVenta en engine.ts).
    if (toco && (paso as any)?.ofrece_prueba) {
      await db.from("contacts").update({ prueba_ofrecida_at: new Date().toISOString() }).eq("id", s.contact_id).then(() => {}, () => {});
    }
    if (toco && _rebajarPedido) await _rebajarPedido();   // el cliente SÍ vio la oferta: ahora el pedido baja
    // 🔴 Descuento fantasma por la puerta de la plantilla: la oferta se graba ANTES de enviar
    // (`vaAEnviar` da por hecho que la plantilla sale), pero Meta puede rechazarla en firme
    // (no aprobada, pausada, params) y el paso avanza igual → el cliente nunca vio «te dejo a
    // S/Y» y el validador aceptaba ese precio. Si no salió nada, la oferta recién grabada se quita.
    if (_ofertaEscrita && !toco) await _retirarOferta();
    // Rechazo temporal en un paso de mensaje: la oferta ya se retiró arriba (se vuelve a grabar
    // en el reintento), así que se aparta 15 min y se devuelve el ancla sin consumir el paso.
    if (_reintentar) {
      await posponer(s.id, 15 * 60_000);
      await _desclamar();
      return false;
    }
    // 🎯 El toque habla de UN producto: se le deja sellado al contacto para que su RESPUESTA
    // entre a la venta de ese producto. Sin esto el cliente contestaba al reenganche y el bot
    // no sabía de qué le hablaba él mismo un minuto antes — medido: recibió "me quedan pocas
    // en tu talla, ¿te la aparto?", contestó "sí, apártamela, talla 39 negra" y le respondió
    // el saludo de bienvenida preguntándole qué producto quería; a otro que preguntó "¿qué
    // precio tenía?" le contestó "¿qué producto te interesa?". El cliente ya dijo que sí y el
    // bot lo manda al principio: se pierde la venta que el propio remarketing acababa de abrir.
    // Se escribe solo product_id (no markProduct: ese además auto-suscribe a secuencias, y
    // llamarlo desde el propio remarketing lo realimentaría). Solo tras un envío REAL, y el
    // scheduler ya no toca a quien está a mitad de conversación, así que no pisa una venta viva.
    // ⚠️ …salvo que el producto que YA tiene el contacto comparta esta misma secuencia: entonces
    // el toque habla de SU producto y pisarlo con el «dueño» (el primero del mapa) lo cambiaba de
    // producto por debajo. Medido (M-mremarketing-1): lead de la Plantilla → tras el toque quedó
    // como lead del Curso y contestó con los precios del Curso.
    if (toco && subProductId) {
      const _cur = String((c as any).product_id ?? "");
      const _comparten = _cur ? await productosDeSecuencia(s.channel_id, s.sequence_id) : [];
      if (!(_cur && _comparten.includes(_cur))) {
        await db.from("contacts").update({ product_id: subProductId }).eq("id", s.contact_id)
          .then(() => {}, () => {});
      }
    }

  } catch (e) {
    if (!toco) await _desclamar();
    throw e;   // lo agarra el catch del lote, que además la aparta 10 minutos
  }

  const next = s.paso_actual + 1;
  // Cuándo volver a mirarla: la espera del paso QUE SIGUE, contada desde ahora (que es
  // justo el ancla nueva, porque `updated_at` se sella en esta misma escritura). Es una
  // cota INFERIOR y con eso basta: si el cliente responde antes, el ancla se corre hacia
  // adelante y al mirarla se recalcula sola. Nunca puede adelantar un envío, solo atrasarlo.
  const pasoSig = pasos[next];
  const esperaSig = pasoSig ? Number(pasoSig.umbral_silencio_seg ?? pasoSig.delay_seg ?? 0) : 0;
  await db.from("sequence_subscriptions").update({
    paso_actual: next,
    estado: next >= pasos.length ? "completada" : "activa",
    updated_at: new Date().toISOString(),
    proximo_at: new Date(Date.now() + Math.max(60_000, esperaSig * 1000)).toISOString(),
  }).eq("id", s.id);
  return true;
}

async function processSaludWA(now: number) {
  const corte = new Date(now - 3 * 3600_000).toISOString();
  const { data: chans } = await db.from("channels").select("id, phone_number_id")
    .eq("activo", true).not("phone_number_id", "is", null)
    .or(`wa_salud_at.is.null,wa_salud_at.lt.${corte}`)
    .order("wa_salud_at", { ascending: true, nullsFirst: true }).limit(5);
  for (const c of (chans ?? []) as any[]) {
    // Se sella ANTES de preguntar: si Meta tarda o falla, no se reintenta en cada tick.
    await db.from("channels").update({ wa_salud_at: new Date().toISOString() }).eq("id", c.id);
    try { await aplicarVeredicto(db, [c.id], await sondearNumero(db, c.id, String(c.phone_number_id))); }
    catch (e) { console.error("[scheduler] sondeo", c.id, (e as any)?.message ?? e); }
  }
}

// 🚨 Nunca dead air. El motor corre DESPUÉS del 200 a Meta: si la función muere a mitad de
// turno (tiempo, memoria, un PDF enorme), ningún catch se entera — el cliente queda hablando
// solo, Meta no reintenta (ya recibió el 200) y el dueño no sabe nada. Este vigilante mira
// quién escribió hace 5–30 min y no tiene NINGUNA respuesta después (ni del bot ni de una
// persona), y hace lo mismo que el catch del webhook: pasa a una persona y avisa.
const SIN_RESP_MIN_MS = 5 * 60_000, SIN_RESP_MAX_MS = 30 * 60_000;
async function processSinRespuesta(now: number) {
  const { data: cands } = await db.from("contacts")
    .select("id, channel_id, wa_id, source, bot_activo, bloqueado, ultimo_mensaje_cliente_at")
    .gte("ultimo_mensaje_cliente_at", new Date(now - SIN_RESP_MAX_MS).toISOString())
    .lte("ultimo_mensaje_cliente_at", new Date(now - SIN_RESP_MIN_MS).toISOString())
    // Los filtros van EN la consulta: filtrados después del límite, los 50 lugares se llenaban con chats que atiende
    // una persona o de prueba, y el de verdad se revisaba a los ~30 min (o nunca) — auditoría 2026-09-30.
    .or("bot_activo.is.null,bot_activo.eq.true").or("bloqueado.is.null,bloqueado.eq.false")
    .or("source.is.null,source.neq.sim").neq("wa_id", "webchat-test")
    .order("ultimo_mensaje_cliente_at", { ascending: true }).limit(50);
  for (const c of (cands ?? []) as any[]) {
    if (Date.now() - now > PRESUPUESTO_MS + 16_000) break;
    if (c.bot_activo === false || c.bloqueado === true) continue;          // ya lo atiende una persona / bloqueado
    if (c.source === "sim" || c.wa_id === "webchat-test") continue;        // pruebas
    if (!(await canalActivo(db, c.channel_id))) continue;                  // bot archivado
    if (!(await botEncendido(db, c.channel_id))) continue;                 // 🔌 bot apagado: el silencio es a propósito
    // Último mensaje REAL del cliente (un 👍 o un sticker no piden respuesta).
    const { data: ult } = await db.from("messages").select("ts, type, content")
      .eq("contact_id", c.id).eq("direction", "in").not("type", "in", "(system,sticker)")
      .order("ts", { ascending: false }).limit(1).maybeSingle();
    if (!ult) continue;
    const tsIn = new Date((ult as any).ts).getTime();
    // 🔌 Llegó con el bot APAGADO y el bot se prendió después: ese silencio fue a propósito, no un turno cortado.
    // (Dida, 7-oct: escribió con el bot apagado, Rodrigo lo prendió y a los 12 min le llegó «te atiende un asesor».)
    {
      const { data: ch } = await db.from("channels").select("bot_encendido_at").eq("id", c.channel_id).maybeSingle();
      const on = Date.parse(String((ch as any)?.bot_encendido_at ?? ""));
      if (Number.isFinite(on) && tsIn < on) continue;
    }
    if (!(now - tsIn >= SIN_RESP_MIN_MS && now - tsIn <= SIN_RESP_MAX_MS)) continue;
    // ¿Alguien le contestó después? (bot o persona)
    const { data: resp } = await db.from("messages").select("id").eq("contact_id", c.id)
      .eq("direction", "out").gte("ts", (ult as any).ts).limit(1).maybeSingle();
    if (resp) continue;
    // El bot sigue trabajando en este chat (un turno largo: OCR + IA) → todavía no.
    const { data: vivo } = await db.from("flow_runs").select("updated_at").eq("contact_id", c.id).eq("estado", "activo").maybeSingle();
    if (vivo && now - new Date((vivo as any).updated_at).getTime() < SIN_RESP_MIN_MS) continue;
    // Un «Esperar» del flujo que todavía no vence: el silencio es parte del guion.
    const { data: espera } = await db.from("flow_runs").select("id").eq("contact_id", c.id).eq("estado", "esperando")
      .gt("wake_at", new Date(now - 60_000).toISOString()).lt("wake_at", new Date(now + 30 * 60_000).toISOString())
      .limit(1).maybeSingle();
    // (Solo esperas CORTAS: una pregunta con timeout de horas también deja wake_at en el futuro,
    // y ese run es justo el que se queda mudo si el turno murió al contestar.)
    if (espera) continue;
    // Silencios A PROPÓSITO: modo «solo anuncios» (tiene su propio aviso) y el que pidió que no le escriban.
    if (await soloAnunciosBloquea(db, c.channel_id, c.id).catch(() => false)) continue;
    const txt = String((ult as any).content?.text ?? "");
    if ((ult as any).type === "text" && txt && esOptOut(txt)) continue;
    // Una sola vez por mensaje: si ya se escaló después de ese mensaje, no se repite.
    const { data: ya } = await db.from("contact_events").select("id").eq("contact_id", c.id)
      .eq("titulo", "⏰ El bot no respondió").gte("created_at", (ult as any).ts).limit(1).maybeSingle();
    if (ya) continue;
    await db.from("contact_events").insert({
      channel_id: c.channel_id, contact_id: c.id, tipo: "error", titulo: "⏰ El bot no respondió",
      detalle: `El cliente escribió hace ${Math.round((now - tsIn) / 60_000)} min y no recibió respuesta. Se pasó a una persona.`,
    }).then(() => {}, () => {});
    await pasarAHumano(db, c.channel_id, c.id,
      `El cliente escribió hace ${Math.round((now - tsIn) / 60_000)} min y el bot NO le respondió (se cortó a mitad de turno). Escríbele tú.`,
      { aviso: true }).catch(() => {});
  }
}

// ── 📱 Micro apps (8-oct-2026) ──────────────────────────────────────
// A) El correo que falta: el cliente pagó y no lo mandó → recordatorios (cuántos y cada cuánto, en
//    el producto). Salen aunque el post-venta esté apagado: son parte de la venta (decisión de Rodrigo).
// B) Renovación del plan mensual y fin de la prueba gratis: se le pide a la base de Apps quién toca y
//    se avisa con la plantilla elegida en el producto (gratis como texto si la ventana está abierta).
//    El aviso abre la «ventana de renovación» (7 días): con ella el motor valida su Yape aunque el
//    post-venta esté apagado, y si el bot estaba apagado solo por la venta, se vuelve a encender.
let _microUltimaVuelta = 0, _microAlertasDia = "";
// Para {{1}} de las plantillas: el primer nombre, o un saludo neutro (vacío saldría «¡Hola -!»).
const primerNombre = (n: unknown) => String(n ?? "").trim().split(/\s+/)[0] || "👋";
async function processMicroapps(now: number) {
  // A) recordatorios del correo (cada tick: es una consulta indexada y casi siempre vacía)
  const { data: pend } = await db.from("microapp_entregas")
    .select("id, channel_id, contact_id, product_id, recordatorios, estado")
    .in("estado", ["falta_correo", "falta_telefono"]).not("proximo_aviso_at", "is", null)
    .lte("proximo_aviso_at", new Date(now).toISOString()).limit(40);
  for (const e of (pend ?? []) as any[]) {
    try {
      if (!(await canalActivo(db, e.channel_id)) || !(await botEncendido(db, e.channel_id))) {
        await db.from("microapp_entregas").update({ proximo_aviso_at: new Date(now + 15 * 60_000).toISOString() }).eq("id", e.id); continue;
      }
      const { data: p } = await db.from("products").select("config").eq("id", e.product_id).maybeSingle();
      const cfg = cfgMicroapp((p as any)?.config);
      const n = Number(e.recordatorios) || 0;
      if (await ventana24hAbierta(db, e.contact_id)) {
        const txt = e.estado === "falta_telefono"
          ? "Solo me falta tu número de celular para activar tu acceso 🙌"
          : String(cfg.correo?.mensaje || CORREO_RECORDAR_DEF);
        await deliverStep(db, e.channel_id, e.contact_id, { mensaje: txt });
      }
      const sig = proximoRecordatorioMin(cfg, n + 1);
      // Se acabaron los recordatorios y sigue sin correo: a la campanita, para que lo veas tú (Accesos → Dar acceso).
      if (!sig) {
        const { data: pr } = await db.from("products").select("nombre").eq("id", e.product_id).maybeSingle();
        await registrarNotificacion(db, { channelId: e.channel_id, contactId: e.contact_id, tipo: "microapp_sin_correo",
          titulo: "Pagó la app y no dio su correo", detalle: `${(pr as any)?.nombre ?? "La app"}: ya se le recordó ${n + 1} vez/veces. Dale el acceso desde Accesos.`,
          dedupeKey: `microapp_sin_correo:${e.id}` }).catch(() => {});
      }
      await db.from("microapp_entregas").update({ recordatorios: n + 1,
        proximo_aviso_at: sig ? new Date(now + sig * 60_000).toISOString() : null, updated_at: new Date().toISOString() }).eq("id", e.id);
    } catch (err) { console.error("[microapps/correo]", (err as any)?.message ?? err); }
  }

  // B) renovación / prueba: cada 15 minutos basta (son avisos por día, no por minuto)
  if (!appsConfigurada() || now - _microUltimaVuelta < 15 * 60_000) return;
  _microUltimaVuelta = now;
  // Cuentas que parecen compartidas (más de 3 celulares nuevos en 7 días): una vez al día, a la campanita.
  const hoy = new Date(now).toISOString().slice(0, 10);
  if (_microAlertasDia !== hoy) {
    _microAlertasDia = hoy;
    const { data: chs } = await db.from("products").select("channel_id").eq("tipo", "microapp");
    for (const chId of [...new Set(((chs ?? []) as any[]).map((x) => String(x.channel_id)))]) {
      const a = await appsApi("alertas", { channel_id: chId });
      for (const c of ((a?.compartidas ?? []) as any[]).slice(0, 20)) {
        await registrarNotificacion(db, { channelId: chId, contactId: c.contact_id ?? null, tipo: "cuenta_compartida",
          titulo: "Cuenta compartida (posible)", detalle: `${c.nombre || "Un cliente"} entró desde ${c.n} celulares nuevos en 7 días. Míralo en Accesos.`,
          dedupeKey: `cuenta_compartida:${c.acceso_id}:${hoy}` }).catch(() => {});
      }
    }
  }
  const { data: prods } = await db.from("products").select("id, channel_id, nombre, config, product_versions(nombre, precio, activo, config)").eq("tipo", "microapp");
  for (const p of (prods ?? []) as any[]) {
    try {
      if (!(await canalActivo(db, p.channel_id)) || !(await botEncendido(db, p.channel_id))) continue;
      const cfg = cfgMicroapp(p.config);
      const ren = cfg.renovacion ?? {};
      const previo = ren.previo !== false, vencido = ren.vencido !== false, pruebaFin = !!cfg.prueba?.activa;
      if (!previo && !vencido && !pruebaFin) continue;
      const r = await appsApi("pendientes_aviso", { product_id: p.id, previo, dias_previo: Number(ren.dias ?? 3), vencido, prueba_fin: pruebaFin });
      if (!r?.ok) continue;
      const vers = ((p.product_versions ?? []) as any[]).filter((v) => v.activo !== false && v.config?.oculta !== true);
      const { data: ch } = await db.from("channels").select("moneda").eq("id", p.channel_id).maybeSingle();
      const sym = simboloMoneda((ch as any)?.moneda);   // (24-oct) catálogo completo: MXN → «$», no «MXN»
      const mes = vers.find((v) => v.config?.modalidad === "mensual" && (Number(v.config?.meses) || 1) === 1);
      const unico = vers.find((v) => v.config?.modalidad !== "mensual");
      const precioRen = mes ? `${sym} ${mes.precio}` : "";
      const precioApp = [unico ? `${sym} ${unico.precio} (pago único)` : "", mes ? `${sym} ${mes.precio} al mes` : ""].filter(Boolean).join(" o ");
      const tandas: Array<[string, any[], string, (a: any) => string[], (a: any) => string]> = [
        ["previo", r.previo ?? [], String(ren.plantilla_previo || "acceso_por_vencer"),
          (a) => [primerNombre(a.nombre), p.nombre, fechaLarga(a.vence_at), precioRen || "-"],
          (a) => `¡Hola${a.nombre ? " " + primerNombre(a.nombre) : ""}! 📅 Tu acceso a ${p.nombre} vence el ${fechaLarga(a.vence_at)}. Para seguir usándola, renuévalo con ${precioRen}. Escríbeme por aquí y te paso los datos de pago 😊`],
        ["vencido", r.vencido ?? [], String(ren.plantilla_vencido || "acceso_vencido"),
          (a) => [primerNombre(a.nombre), p.nombre, precioRen || "-"],
          (a) => `Hola${a.nombre ? " " + primerNombre(a.nombre) : ""}, hoy venció tu acceso a ${p.nombre}. Tu progreso quedó guardado 💾 Renuévalo con ${precioRen} y sigues donde te quedaste. Escríbeme por aquí 🙌`],
        ["prueba_fin", r.prueba_fin ?? [], String(cfg.prueba?.plantilla_fin || "prueba_terminada"),
          (a) => [primerNombre(a.nombre), p.nombre, precioApp || "-"],
          (a) => `¡Hola${a.nombre ? " " + primerNombre(a.nombre) : ""}! 😊 Terminó tu prueba gratis de ${p.nombre} y tu progreso quedó guardado 💾 Para seguir usándola son ${precioApp}. Escríbeme por aquí y te paso los datos de pago.`],
      ];
      for (const [cual, lista, plantilla, params, textoLibre] of tandas) {
        for (const a of lista.slice(0, 30)) {
          const ct = String(a.nodo_contact_id);
          let salio = false, motivo = "";
          try {
            const w = await sendTemplateToContact(db, p.channel_id, ct, { name: plantilla, params: params(a), preferirTexto: true });
            salio = !!w;
          } catch (err) {
            motivo = String((err as any)?.message ?? err);
            // Sin plantilla (o sin aprobar) pero con la ventana abierta: el mismo aviso como texto.
            if (await ventana24hAbierta(db, ct)) salio = await deliverStep(db, p.channel_id, ct, { mensaje: textoLibre(a) });
          }
          await appsApi("marcar_aviso", { id: a.id, cual });
          if (salio) {
            // Ventana de renovación: el próximo Yape se valida aunque el post-venta esté apagado.
            const { data: c } = await db.from("contacts").select("bot_activo").eq("id", ct).maybeSingle();
            const { data: cv } = await db.from("conversations").select("requiere_humano").eq("contact_id", ct).maybeSingle();
            const patch: Record<string, unknown> = { renovar_app_hasta: new Date(now + 7 * 86_400_000).toISOString(), renovar_app_product: p.id };
            if ((c as any)?.bot_activo === false && (cv as any)?.requiere_humano !== true) patch.bot_activo = true;
            await db.from("contacts").update(patch).eq("id", ct);
          }
          await db.from("contact_events").insert({ channel_id: p.channel_id, contact_id: ct, tipo: salio ? "nota" : "error",
            titulo: salio ? `📱 Aviso de ${cual === "previo" ? "renovación" : cual === "vencido" ? "acceso vencido" : "fin de la prueba"} enviado`
              : `📱 No salió el aviso de ${cual === "previo" ? "renovación" : cual === "vencido" ? "acceso vencido" : "fin de la prueba"}`,
            detalle: salio ? `${p.nombre} · plantilla ${plantilla}` : `${p.nombre}: ${motivo || "sin envío"} — agrega y aprueba la plantilla «${plantilla}» en Plantillas`,
          }).then(() => {}, () => {});
        }
      }
    } catch (err) { console.error("[microapps/avisos]", (err as any)?.message ?? err); }
  }
}
