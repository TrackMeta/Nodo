// ═══════════════════════════════════════════════════════════════════
// Nodo · ai.ts — puente multi-proveedor de IA (Claude / ChatGPT).
// Cada canal define en Configuraciones su proveedor + API key (cifrada
// en Vault). El nodo "ia" del flow-runner descifra la key por RPC y llama
// aquí. La key nunca vive en el repo ni en el navegador.
// ═══════════════════════════════════════════════════════════════════

import { AsyncLocalStorage } from "node:async_hooks";

// 💸 El CHAT al que pertenece cada llamada a la IA (4-dic-2026: «¿cuánta plata de IA consume un chat?»). runEngine
// corre el turno dentro de `chatDeLaIA.run({ contactId })` y registraUso suma el costo a ese contacto
// (contact_ia_costo, migración 0158), sin pasar el contacto por las decenas de llamadas a runAI.
export const chatDeLaIA = new AsyncLocalStorage<{ contactId: string }>();

// ── Endpoints y modelos por defecto de cada proveedor ──────────────
// 💸 "Sin configurar" tiene que significar BARATO, no caro. Estos defaults solo entran
// cuando no hay modelo en el nodo, ni en el perfil de rol, ni en la perilla del canal —
// o sea, cuando alguien vació la configuración sin querer. Antes eran los modelos tope de
// gama: `gpt-4o` cuesta 2.50 la entrada contra 0.40 de `gpt-4.1-mini`, y `claude-opus`
// cuesta 15.00 contra 3.00 de sonnet. Un descuido de configuración multiplicaba la factura
// por SEIS (o por CINCO) sin un solo aviso, y el dueño lo iba a descubrir a fin de mes.
// El default es una red de seguridad: tiene que atajar barato.
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
// "claude-sonnet-4" a secas no es un id válido de la API (rechazaba la llamada): se usa el
// Sonnet vigente, misma tarifa de la familia.
const ANTHROPIC_DEFAULT = "claude-sonnet-5";

const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
const OPENAI_DEFAULT = "gpt-4.1-mini";

export type Provider = "anthropic" | "openai";

export class AiError extends Error {
  info: { provider?: string; type?: string; status?: number };
  constructor(info: { provider?: string; type?: string; message?: string; status?: number }) {
    super(`IA ${info.provider ?? ""} ${info.status ?? ""} ${info.type ?? ""}: ${info.message ?? ""}`);
    this.info = info;
  }
}

// Contenido de un mensaje de usuario (texto y/o imagen).
export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; url: string; media_type?: string; data?: string };

export interface AiCall {
  provider: Provider;
  apiKey: string;
  model?: string;          // modelo específico; si falta usa el del proveedor
  system?: string;
  content: string | ContentBlock[];
  maxTokens?: number;
  jsonSchema?: Record<string, unknown>; // salida estructurada (modo "extraer")
  // 🔒 Exigir el esquema DE VERDAD, no pedirlo por favor. Con `json_object` a secas OpenAI
  // devuelve «un JSON», no NUESTRO JSON: un campo obligatorio puede no venir, y si ese campo
  // es una defensa (la transcripción del comprobante), la defensa se cae sola de vez en
  // cuando. Medido con dos Yapes reales el 2026-09-22: el mismo validador la trajo en uno y
  // no en el otro, así que un pago legítimo se fue a revisión manual sin motivo.
  // Se activa SOLO donde el esquema está preparado para el modo estricto (todo objeto con
  // additionalProperties:false), porque ahí OpenAI exige además que TODAS las propiedades
  // estén en `required` — se completa acá para no tener que duplicarlo en cada esquema.
  jsonStrict?: boolean;
  // 📊 Para registrar el consumo (ver `registraUso`). Opcionales a propósito: sin ellos
  // la llamada funciona igual y simplemente no se contabiliza, así que ningún call site
  // se rompe por no pasarlos.
  db?: { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<unknown> };
  channelId?: string;
  origen?: string;         // vender | extraer | clasificar | ocr | stt | asistente | otro
}

// 💵 Tarifa por millón de tokens (USD). Es una FOTO de precios públicos, no la factura:
// sirve para que el dueño vea el orden de magnitud en su panel sin salir de Nodo. El
// número exacto siempre manda el del proveedor. Un modelo que no esté acá se registra
// igual (los tokens son el hecho) con costo 0, para no inventar una cifra.
// 💾 `cache`: los proveedores cachean el PREFIJO repetido del prompt y lo facturan mucho
// más barato. Sin este campo, el panel cobraba a precio lleno tokens que el proveedor cobró
// al 25% — y como el 96% del gasto de una venta es entrada, ese era el error de todo el
// módulo. Se pone SOLO donde se conoce la tarifa publicada; si falta, el token cacheado se
// cobra como entrada normal: preferimos quedarnos cortos en el ahorro antes que inventarlo.
const TARIFAS: Record<string, { in: number; out: number; cache?: number }> = {
  "gpt-4.1-mini": { in: 0.40, out: 1.60, cache: 0.10 },
  "gpt-4.1-nano": { in: 0.10, out: 0.40, cache: 0.025 },
  "gpt-4.1": { in: 2.00, out: 8.00, cache: 0.50 },
  "gpt-4o-mini": { in: 0.15, out: 0.60, cache: 0.075 },
  "gpt-4o": { in: 2.50, out: 10.00, cache: 1.25 },
  "claude-3-5-haiku": { in: 0.80, out: 4.00, cache: 0.08 },
  "claude-3-5-sonnet": { in: 3.00, out: 15.00, cache: 0.30 },
  "claude-sonnet-4": { in: 3.00, out: 15.00, cache: 0.30 },
  "claude-opus-4": { in: 15.00, out: 75.00, cache: 1.50 },
  "claude-opus-4-1": { in: 15.00, out: 75.00, cache: 1.50 },
  // Opus 4.5 en adelante bajó a 5/25. Van ANTES por prefijo más largo: "claude-opus-4" solo
  // cobraba el triple a un Opus 4.5.
  "claude-opus-4-5": { in: 5.00, out: 25.00, cache: 0.50 },
  "claude-opus-4-6": { in: 5.00, out: 25.00, cache: 0.50 },
  "claude-haiku-4-5": { in: 1.00, out: 5.00, cache: 0.10 },
  "gpt-5": { in: 1.25, out: 10.00, cache: 0.125 },
  "gpt-5-mini": { in: 0.25, out: 2.00, cache: 0.025 },
  "gpt-5-nano": { in: 0.05, out: 0.40, cache: 0.005 },
};
// Modelo nuevo que la tabla todavía no conoce: se cobra por FAMILIA en vez de 0. Con 0 el gasto
// de IA salía gratis y la ganancia del panel, inflada.
function tarifaPorFamilia(m: string): { in: number; out: number; cache?: number } | null {
  if (!m.includes("claude")) return null;
  if (m.includes("opus")) return { in: 5.00, out: 25.00, cache: 0.50 };
  if (m.includes("sonnet")) return { in: 3.00, out: 15.00, cache: 0.30 };
  if (m.includes("haiku")) return { in: 1.00, out: 5.00, cache: 0.10 };
  return null;
}
function tarifaDe(model: string): { in: number; out: number; cache?: number } | null {
  const m = String(model || "").toLowerCase();
  if (TARIFAS[m]) return TARIFAS[m];
  if (/^claude-opus-4-[5-9]/.test(m)) return tarifaPorFamilia(m);   // 4.5+: no caer en la tarifa de "claude-opus-4"
  // Los modelos traen fecha pegada ("gpt-4.1-mini-2025-04-14"): vale el prefijo más largo.
  let mejor: { in: number; out: number; cache?: number } | null = null, largo = 0;
  for (const [k, v] of Object.entries(TARIFAS)) {
    if (m.startsWith(k) && k.length > largo) { mejor = v; largo = k.length; }
  }
  return mejor ?? tarifaPorFamilia(m);
}

// Suma esta llamada al acumulado del día. Best-effort de verdad: si falla, se traga el
// error. Ninguna venta se puede caer porque no se pudo anotar un contador.
// `tokCache`: cuántos de los tokens de ENTRADA vinieron del caché del proveedor. Viene
// DENTRO de `tokIn` (no se suma aparte): el proveedor reporta el total y detalla cuánto de
// ese total fue cacheado, así que acá se cobran los cacheados a su tarifa y el resto a la
// de entrada. Guardarlo aparte también nos deja ver el % de acierto del caché, que es lo
// que dice si conviene reordenar el prompt.
async function registraUso(
  call: AiCall, model: string, tokIn: number, tokOut: number, tokCache = 0,
): Promise<void> {
  try {
    if (!call.db || !call.channelId) return;
    if (!Number.isFinite(tokIn) && !Number.isFinite(tokOut)) return;
    const t = tarifaDe(model);
    const _in = Math.max(0, Math.round(tokIn || 0));
    const _out = Math.max(0, Math.round(tokOut || 0));
    // Nunca más caché que entrada: si el proveedor devolviera algo raro, el exceso se cobra
    // como entrada normal (que es lo caro) en vez de regalar tokens que sí se pagaron.
    const _cache = Math.min(Math.max(0, Math.round(tokCache || 0)), _in);
    const costo = t
      ? +((((_in - _cache) * t.in + _cache * (t.cache ?? t.in) + _out * t.out)) / 1_000_000).toFixed(6)
      : 0;
    // El error se MIRA: `db.rpc()` no lanza —devuelve `{ error }`—, así que el catch de acá
    // abajo no corría nunca y un fallo del contador se perdía ENTERO. Es el gasto de IA del
    // negocio: lo que no se anota se resta de menos y la ganancia sale inflada, sin rastro.
    // Sigue sin tumbar la llamada: solo deja la línea en el log.
    const { error } = await call.db.rpc("ai_usage_add", {
      p_channel_id: call.channelId,
      p_provider: call.provider,
      p_model: model,
      p_origen: call.origen || "otro",
      p_in: _in,
      p_out: _out,
      p_costo: costo,
      p_cache: _cache,
    });
    if (error) console.error("[ai_usage_add]", error.message);
    // …y al chat del turno, si lo hay (la IA de un turno del motor).
    const _ct = chatDeLaIA.getStore()?.contactId;
    if (_ct) {
      const { error: eC } = await call.db.rpc("ia_costo_contacto_add", {
        p_contact_id: _ct, p_channel_id: call.channelId, p_costo: costo, p_in: _in, p_out: _out,
      });
      if (eC) console.error("[ia_costo_contacto_add]", eC.message);
    }
  } catch (_) { /* el contador nunca tumba una llamada */ }
}

// Para las llamadas que NO pasan por runAI (el juez del examen llama directo a gpt-5-mini porque razona más que el
// tope de 28 s). Sin esto ese gasto no quedaba en ningún lado: el 3 y 4-oct fueron ~2.400 calificaciones y la factura
// de OpenAI le llegó a Rodrigo el doble de lo que mostraba el panel.
export async function anotarUsoIA(
  db: AiCall["db"], channelId: string, provider: string, model: string, origen: string,
  tokIn: number, tokOut: number, tokCache = 0,
): Promise<void> {
  await registraUso({ db, channelId, provider, origen } as AiCall, model, tokIn, tokOut, tokCache);
}

// Tope de tamaño del input de TEXTO (~50k tokens). Las Edge Functions de IA no acotaban
// el input (brief/comando/resumen/texto), así que un miembro podía mandar varios MB y
// quemar el presupuesto de IA de la cuenta. Está MUY por encima de cualquier prompt real
// (hilo 4k + catálogo ≈ 10-20k). NO cuenta las imágenes base64 (el OCR de comprobantes es
// legítimamente grande y ya está topado en media-upload).
const MAX_INPUT_CHARS = 200_000;

// fetch con TIMEOUT: Deno fetch no lo trae por defecto. Un proveedor que acepta la conexión
// pero se cuelga (incidente típico bajo carga) bloquearía TODA la invocación de la Edge
// Function hasta el wall-clock de Supabase (~150s), y un CUELGUE no es un throw → evade la
// degradación con try/catch de los call sites → el flow_run queda con el lock tomado y el
// cliente recibe DEAD-AIR hasta que el reaper de runs zombi lo libere. Al abortar, lanza →
// los call sites ya degradan (rama "fallo"/fallback).
const AI_TIMEOUT_MS = 28_000;
async function fetchAI(url: string, init: RequestInit, timeoutMs = AI_TIMEOUT_MS): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  // El CUERPO se lee dentro del mismo plazo: el reloj se apagaba al llegar los encabezados y un
  // proveedor que mandaba el 200 y se colgaba a mitad del cuerpo dejaba el turno esperando sin fin.
  try {
    const r = await fetch(url, { ...init, signal: ctrl.signal });
    const txt = await r.text();
    return new Response([204, 205, 304].includes(r.status) ? null : txt, { status: r.status, statusText: r.statusText, headers: r.headers });
  }
  finally { clearTimeout(t); }
}

// Despacha al proveedor correcto y devuelve el texto de la respuesta.
export async function runAI(call: AiCall): Promise<string> {
  if (!call.apiKey) throw new AiError({ provider: call.provider, message: "API key no configurada" });
  const textLen = (call.system?.length || 0) + (typeof call.content === "string"
    ? call.content.length
    : call.content.reduce((a, b) => a + (b.type === "text" ? b.text.length : 0), 0));
  if (textLen > MAX_INPUT_CHARS) throw new AiError({ provider: call.provider, type: "input_too_large", message: `input de texto demasiado grande (${textLen} > ${MAX_INPUT_CHARS})` });
  const una = () => call.provider === "openai" ? callOpenAI(call) : callAnthropic(call);
  try {
    return await una();
  } catch (e) {
    // UN reintento, y solo ante los dos estados TRANSITORIOS del proveedor: 429 (límite de
    // tasa) y 529 (sobrecargado). Sin esto, un pico de tráfico del proveedor se traducía en
    // que ESE cliente recibiera el mensaje de respaldo genérico en vez de la respuesta del
    // vendedor — con la venta a medias y sin que nada lo dijera.
    //   · Se reintenta SOLO con un status HTTP: un timeout aborta (AbortError, sin status) y
    //     NO se reintenta, así el peor caso sigue acotado (~1.2 s + el timeout de una llamada)
    //     y no se encadenan dos esperas largas ante un cliente que está esperando respuesta.
    //   · Un 401/400/refusal no se reintenta: reintentar lo que ya falló por configuración
    //     solo gasta tiempo y tokens.
    //   · 🔴 Y los 5xx del proveedor también son transitorios: OpenAI devolvió 503
    //     «service_unavailable_error: Unable to verify model access right now. Please retry» y,
    //     como no estaba en la lista, cuatro clientes en plena venta recibieron «te atiende un
    //     asesor» y el bot se les apagó (D14b, 2026-09-25). El propio mensaje pide reintentar.
    const st = (e as AiError)?.info?.status;
    if (st !== 429 && st !== 529 && !(st >= 500 && st <= 504)) throw e;
    await new Promise((r) => setTimeout(r, 1200));
    return await una();
  }
}

// ── Claude (Anthropic Messages API) ────────────────────────────────
async function callAnthropic(call: AiCall): Promise<string> {
  const userContent = toAnthropicContent(call.content);
  const body: Record<string, unknown> = {
    model: call.model || ANTHROPIC_DEFAULT,
    max_tokens: call.maxTokens ?? 1024,
    messages: [{ role: "user", content: userContent }],
  };
  if (call.system) body.system = call.system;
  if (call.jsonSchema) body.output_config = { format: { type: "json_schema", schema: call.jsonSchema } };

  const res = await fetchAI(ANTHROPIC_URL, {
    method: "POST",
    headers: {
      "x-api-key": call.apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  // Leer como TEXTO y parsear con guarda: bajo carga los gateways devuelven 502/504/529 con
  // HTML (no JSON). `res.json()` directo lanzaba SyntaxError ANTES de armar el AiError → se
  // perdía el status real (429 vs 401 vs 529) y el diagnóstico. Ahora un body no-JSON cae a
  // un AiError con el status y un extracto del cuerpo.
  const raw = await res.text();
  let data: any = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = {}; }
  if (!res.ok || data.type === "error") {
    const e = data.error ?? {};
    throw new AiError({ provider: "anthropic", type: e.type, message: e.message || raw.slice(0, 200), status: res.status });
  }
  if (data.stop_reason === "refusal") {
    throw new AiError({ provider: "anthropic", type: "refusal", message: "el modelo rechazó la solicitud" });
  }
  // Claude llama distinto a los mismos números: input_tokens / output_tokens.
  // 💾 Anthropic reporta el caché aparte: `cache_read_input_tokens` NO viene dentro de
  // `input_tokens`, así que acá sí se suman para tener el total de entrada. Hoy da 0 —el
  // caché de Anthropic exige marcar los bloques con `cache_control` y no se está usando—,
  // pero se cuenta igual para que el número no mienta el día que se active.
  const _cacheAnt = data.usage?.cache_read_input_tokens ?? 0;
  await registraUso(
    call, String(body.model ?? ""),
    (data.usage?.input_tokens ?? 0) + _cacheAnt, data.usage?.output_tokens ?? 0, _cacheAnt,
  );
  return (data.content ?? [])
    .filter((b: any) => b.type === "text").map((b: any) => b.text).join("").trim();
}

function toAnthropicContent(content: string | ContentBlock[]): unknown[] {
  const blocks = typeof content === "string" ? [{ type: "text", text: content } as ContentBlock] : content;
  return blocks.map((b) => {
    if (b.type === "text") return { type: "text", text: b.text };
    // PDF (comprobante enviado como documento): Claude lo lee con un bloque `document`, no `image`.
    if (b.data && b.media_type === "application/pdf") {
      return { type: "document", source: { type: "base64", media_type: "application/pdf", data: b.data } };
    }
    // PDF por URL: Claude también lo lee como `document` con source url. Antes iba como `image`
    // y la API contestaba 400 → el OCR de adelanto/saldo caía a «comprobante a revisar» con
    // TODOS los pagos que llegaban en PDF.
    if (!b.data && b.media_type === "application/pdf" && b.url) {
      return { type: "document", source: { type: "url", url: b.url } };
    }
    // Imagen: base64 si viene data-URI parseado, si no por URL.
    if (b.data && b.media_type) {
      return { type: "image", source: { type: "base64", media_type: b.media_type, data: b.data } };
    }
    return { type: "image", source: { type: "url", url: b.url } };
  });
}

// ── ChatGPT (OpenAI Chat Completions API) ──────────────────────────
async function callOpenAI(call: AiCall): Promise<string> {
  const messages: unknown[] = [];
  if (call.system) messages.push({ role: "system", content: call.system });
  messages.push({ role: "user", content: toOpenAIContent(call.content) });

  const body: Record<string, unknown> = {
    model: call.model || OPENAI_DEFAULT,
    max_tokens: call.maxTokens ?? 1024,
    messages,
  };
  // 💾 OpenAI manda a la misma máquina (= la que tiene la caché) las llamadas con el mismo prefijo Y la misma llave.
  // Por canal y trabajo: un bot no le enfría la caché a otro, y «vender» no se mezcla con «extraer». No cambia la respuesta.
  if (call.channelId) body.prompt_cache_key = `nodo:${call.channelId}:${call.origen || "otro"}`;
  // OpenAI: para "extraer" forzamos objeto JSON.
  if (call.jsonSchema && call.jsonStrict) {
    // Modo estricto: OpenAI obliga el esquema. Pide que TODAS las propiedades estén en
    // `required` (las que puedan faltar se declaran nullable con type:["x","null"], que es
    // como ya están las nuestras), así que se completa acá en vez de repetirlo por esquema.
    const props = (call.jsonSchema as any).properties ?? {};
    body.response_format = {
      type: "json_schema",
      json_schema: { name: "resultado", strict: true, schema: { ...call.jsonSchema, required: Object.keys(props) } },
    };
  } else if (call.jsonSchema) {
    body.response_format = { type: "json_object" };
    // OpenAI responde 400 si NINGÚN mensaje contiene literalmente la palabra "json" con
    // json_object. Los callers internos la incluyen, pero un nodo "extraer" con prompt de
    // usuario (config del producto) podría no tenerla → se garantiza acá.
    const tieneJson = /json/i.test(call.system ?? "") || (typeof call.content === "string" && /json/i.test(call.content));
    if (!tieneJson) messages.unshift({ role: "system", content: "Responde SOLO con un objeto JSON válido." });
  }

  const res = await fetchAI(OPENAI_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${call.apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  // Ver nota en callAnthropic: leer texto + parse con guarda para no perder el status real
  // ante un 5xx no-JSON del gateway.
  const raw = await res.text();
  let data: any = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = {}; }
  if (!res.ok || data.error) {
    const e = data.error ?? {};
    throw new AiError({ provider: "openai", type: e.type, message: e.message || raw.slice(0, 200), status: res.status });
  }
  // 📊 El conteo exacto de tokens viene en la propia respuesta y hasta ahora se tiraba.
  // 💾 `prompt_tokens` es el TOTAL de entrada e incluye lo que salió del caché;
  // `prompt_tokens_details.cached_tokens` dice cuánto de eso fue cacheado, y eso OpenAI lo
  // factura al 25% (gpt-4.1-mini: 0.10 contra 0.40 por millón). Se estaba tirando, así que
  // el panel cobraba a precio lleno tokens que la factura cobró al cuarto.
  await registraUso(
    call, String(body.model ?? ""),
    data.usage?.prompt_tokens ?? 0, data.usage?.completion_tokens ?? 0,
    data.usage?.prompt_tokens_details?.cached_tokens ?? 0,
  );
  return (data.choices?.[0]?.message?.content ?? "").trim();
}

function toOpenAIContent(content: string | ContentBlock[]): unknown {
  if (typeof content === "string") return content;
  // Contenido mixto (texto + imagen) → formato de partes de OpenAI.
  return content.map((b) => {
    if (b.type === "text") return { type: "text", text: b.text };
    // PDF: OpenAI lo acepta como parte `file` (base64), nunca como image_url (400).
    if (b.media_type === "application/pdf") {
      if (b.data) return { type: "file", file: { filename: "comprobante.pdf", file_data: `data:application/pdf;base64,${b.data}` } };
      return { type: "text", text: "[El comprobante llegó como PDF por URL y este proveedor no puede leerlo así: márcalo como no legible]" };
    }
    const url = b.data && b.media_type ? `data:${b.media_type};base64,${b.data}` : b.url;
    return { type: "image_url", image_url: { url } };
  });
}

// ── STT: transcribe una nota de voz a texto (OpenAI Whisper) ───────
// Los clientes en Perú mandan mucho audio; esto lo convierte a texto para
// que los triggers y la IA lo entiendan. Requiere una API key de OpenAI
// (la de visión/conversación del canal sirve). Devuelve el texto o "".
export async function transcribeAudio(
  apiKey: string,
  bytes: Uint8Array,
  mime = "audio/ogg",
  // `db`/`channelId`: para contabilizar el audio en el consumo del canal (ver registraUso).
  opts: {
    model?: string; language?: string; filename?: string;
    db?: { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<unknown> };
    channelId?: string;
  } = {},
): Promise<string> {
  if (!apiKey) throw new AiError({ provider: "openai", message: "falta API key de OpenAI para transcribir" });
  const form = new FormData();
  const ext = mime.includes("mp3") || mime.includes("mpeg") ? "mp3"
    : mime.includes("wav") ? "wav" : mime.includes("m4a") || mime.includes("mp4") ? "m4a"
    : mime.includes("webm") ? "webm" : "ogg";
  form.append("file", new Blob([bytes], { type: mime }), opts.filename || `audio.${ext}`);
  form.append("model", opts.model || "whisper-1");
  form.append("language", opts.language || "es"); // español por defecto (mejora la precisión)
  // 90 s y no los 28 s genéricos: una nota de voz de 8-10 min (la dirección completa con
  // referencias) tarda más en Whisper y con el timeout corto se perdía → «no pude escuchar
  // tu audio» y el cliente tenía que escribirlo todo.
  const res = await fetchAI("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  }, 90_000);
  // Ver nota en callAnthropic: leer texto + parse con guarda para no perder el status real
  // ante un 5xx no-JSON del gateway.
  const raw = await res.text();
  let data: any = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = {}; }
  if (!res.ok || data.error) {
    const e = data.error ?? {};
    throw new AiError({ provider: "openai", type: e.type, message: e.message || raw.slice(0, 200), status: res.status });
  }
  // 🎙️ Whisper no cobra por tokens sino por MINUTO de audio ($0.006/min), así que no hay
  // `usage` que leer: se estima por el tamaño del archivo (~1 minuto por cada 500 KB de
  // ogg/opus de WhatsApp) y se registra como un costo aparte, sin tokens. Es la parte más
  // barata del gasto y lo que importa es que aparezca, no el céntimo exacto.
  try {
    if (opts.db && opts.channelId) {
      const minutos = Math.max(0.1, bytes.byteLength / 500_000);
      const { error: eStt } = await opts.db.rpc("ai_usage_add", {
        p_channel_id: opts.channelId, p_provider: "openai", p_model: opts.model || "whisper-1",
        p_origen: "stt", p_in: 0, p_out: 0, p_costo: +(minutos * 0.006).toFixed(6),
      });
      if (eStt) console.error("[ai_usage_add/stt]", eStt.message);   // no lanza: hay que mirarlo
    }
  } catch (_) { /* el contador nunca tumba una transcripción */ }
  return String(data.text ?? "").trim();
}

// ── Helper: convierte una URL o data-URI base64 en ContentBlock ────
export function imageBlock(src: string, mime?: string): ContentBlock {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(src);
  if (m) return { type: "image", url: "", media_type: m[1], data: m[2] };
  // PDF por URL (el Yape/BCP mandado como documento, archivado en Storage con .pdf): se marca
  // el media_type para que toAnthropicContent lo mande como `document`, no como `image` (400).
  const esPdf = /pdf/i.test(String(mime ?? "")) || /\.pdf(\?|#|$)/i.test(src.split("?")[0] + (src.includes("?") ? "?" : ""));
  if (esPdf) return { type: "image", url: src, media_type: "application/pdf" };
  return { type: "image", url: src };
}
