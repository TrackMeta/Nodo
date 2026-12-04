// ═══════════════════════════════════════════════════════════════════
// Nodo · Edge Function: media-upload  (AUTENTICADA — verify_jwt=true)
//   Recibe un archivo (base64 / dataURL) del panel, lo sube al bucket
//   público `media` con el service_role (bypassa RLS de Storage) y
//   devuelve su URL pública. Crea el bucket la primera vez.
// ═══════════════════════════════════════════════════════════════════
import { corsHeaders, json } from "../_shared/cors.ts";
import { serviceClient, userClient, userOwnsChannel, accountOfChannel } from "../_shared/db.ts";

const db = serviceClient();
const BUCKET = "media";
// 📦 (3-dic-2026, el video de 13,5 MB de Antonella daba error 546) SUBIDA DIRECTA. Con base64 la función tenía que
// rearmar el archivo byte por byte (Uint8Array.from(atob(...), map por carácter): ~14 millones de pasos para 13,5 MB) y
// se pasaba del tiempo de cálculo de Supabase. Ahora el panel pide un «pase» (modo "firmar"), sube el archivo DIRECTO a
// este bucket PRIVADO, y pide revisarlo (modo "confirmar"): recién ahí, si el tipo, el peso y los primeros bytes
// cuadran, se mueve al bucket público `media`. Nadie puede colar en `media` un archivo que no pasó la revisión.
const SUBIDAS = "subidas";
const MAX_BYTES = 16 * 1024 * 1024; // 16 MB
// Solo tipos de MEDIA reales. El bucket es PÚBLICO, así que subir un text/html o
// image/svg+xml (ambos ejecutan <script> al servirse) daría XSS almacenado / phishing
// bajo el dominio de Supabase. Se sirve con el content_type que se sube, así que basta
// con no permitir tipos ejecutables (todo lo que no esté acá se rechaza).
// Y solo lo que la WhatsApp Cloud API acepta por `link`: webp/gif (webp es solo sticker),
// video/quicktime (el .mov por defecto del iPhone), webm y wav subían bien, se veía la
// miniatura, y recién al enviar Meta contestaba 131053 → el cliente no recibía nada.
const ALLOWED_CT = new Set([
  "image/png", "image/jpeg", "image/jpg",
  "audio/mpeg", "audio/mp3", "audio/ogg", "audio/mp4", "audio/aac", "audio/amr", "audio/x-m4a",
  "video/mp4", "video/3gpp",
  // Documentos que WhatsApp entrega por link (docs de Meta): PDF, Office y texto plano.
  "application/pdf", "text/plain",
  "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint", "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);
// Meta: imagen 5 MB, audio/video 16 MB, documento 100 MB (acá el bucket corta en 16).
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const auth = req.headers.get("Authorization") ?? "";
  const { data: u } = await userClient(auth).auth.getUser();
  const uid = u?.user?.id;
  if (!uid) return json({ error: "no_auth" }, 401);
  const { data: member } = await db.from("app_users").select("id").eq("id", uid).eq("activo", true).maybeSingle();
  if (!member) return json({ error: "not_member" }, 403);

  let body: { channel_id?: string; filename?: string; content_type?: string; data?: string };
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const { channel_id, filename, content_type, data } = body;
  const modo = String((body as any).modo ?? "");
  if (modo === "firmar") return await firmar(uid, body as any);
  if (modo === "confirmar") return await confirmar(uid, body as any);
  if (!data) return json({ error: "falta_data" }, 400);
  // Multi-tenant: todo archivo va a la carpeta de un canal de tu cuenta. Sin channel_id se
  // subía a `acct/misc/…`, una carpeta sin dueño ni cuota en un bucket público: cualquier
  // miembro de cualquier cuenta podía usarlo de hosting. Todos los callers del panel (avatar
  // incluido) mandan channel_id.
  if (!channel_id) return json({ error: "falta_channel_id" }, 400);
  if (!(await userOwnsChannel(db, uid, channel_id))) return json({ error: "forbidden_channel" }, 403);
  // Solo tipos de media reales (bucket público → nada de HTML/SVG/JS ejecutables).
  const ct = String(content_type || "").toLowerCase().split(";")[0].trim();
  if (!ALLOWED_CT.has(ct)) return json({ error: "tipo_no_permitido", detalle: "WhatsApp no acepta este formato: usa JPG/PNG, MP3/OGG, MP4 o PDF." }, 415);

  await ensureBucket();

  // data puede venir como dataURL ("data:mime;base64,....") o base64 puro.
  const b64 = data.includes(",") ? data.split(",")[1] : data;
  // Cota ANTES de decodificar: un base64 de ~4/3 del tamaño → si excede el límite se
  // rechaza sin gastar memoria/CPU decodificando cientos de MB (atob + map por carácter).
  if (b64.length > Math.ceil(MAX_BYTES * 4 / 3) + 256) return json({ error: "muy_grande", detalle: "Máx 16 MB" }, 413);
  let bytes: Uint8Array;
  try { bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); }
  catch { return json({ error: "base64_invalido" }, 400); }
  if (bytes.length > MAX_BYTES) return json({ error: "muy_grande", detalle: "Máx 16 MB" }, 413);
  if (ct.startsWith("image/") && bytes.length > MAX_IMAGE_BYTES) return json({ error: "muy_grande", detalle: "Máx 5 MB para imágenes (límite de WhatsApp)" }, 413);
  // Sniff de magic bytes: si se declara IMAGEN o PDF, los bytes deben coincidir con un
  // formato real. Sin esto, un miembro podía subir un HTML/binario etiquetado image/png
  // y quedaba servido bajo el dominio de Supabase (hosting de phishing/malware bajo un
  // dominio confiable). No ejecuta como script (se sirve con su content-type), por eso es
  // baja severidad. Audio/video se saltan (demasiados contenedores para un sniff simple).
  const esImg = ct.startsWith("image/");
  if ((esImg || ct === "application/pdf") && bytes.length >= 12) {
    const b = bytes;
    const png  = b[0]===0x89 && b[1]===0x50 && b[2]===0x4E && b[3]===0x47;
    const jpg  = b[0]===0xFF && b[1]===0xD8 && b[2]===0xFF;
    const gif  = b[0]===0x47 && b[1]===0x49 && b[2]===0x46 && b[3]===0x38;
    const webp = b[0]===0x52 && b[1]===0x49 && b[2]===0x46 && b[3]===0x46 && b[8]===0x57 && b[9]===0x45 && b[10]===0x42 && b[11]===0x50;
    const pdf  = b[0]===0x25 && b[1]===0x50 && b[2]===0x44 && b[3]===0x46; // %PDF
    if ((esImg && !(png || jpg || gif || webp)) || (ct === "application/pdf" && !pdf)) {
      return json({ error: "contenido_no_coincide", detalle: "El archivo no corresponde al tipo declarado." }, 415);
    }
  }

  // La extensión sale del tipo YA validado cuando se conoce; la del nombre solo si no es
  // algo que un navegador ejecute (un «x.html» declarado text/plain quedaba como .html).
  let ext = (guessExt(ct) || (filename?.split(".").pop() ?? "") || "bin").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8);
  if (/^(html?|xhtml|svg|svgz|js|mjs|xml|xsl|php|htaccess)$/.test(ext) || !ext) ext = "bin";
  // Multi-tenant: agrupar por cuenta (acct/{account_id}/chat/{channel_id}/…).
  const acc = channel_id ? await accountOfChannel(db, channel_id) : null;
  const path = `acct/${acc || "misc"}/chat/${channel_id || "misc"}/${crypto.randomUUID()}.${ext}`;
  const { error } = await db.storage.from(BUCKET).upload(path, bytes, {
    // El tipo NORMALIZADO y validado (`ct`), no el crudo del cuerpo.
    contentType: ct || "application/octet-stream", upsert: false,
  });
  if (error) return json({ error: "upload_error", detalle: error.message }, 500);

  const { data: pub } = db.storage.from(BUCKET).getPublicUrl(path);
  return json({ ok: true, url: pub.publicUrl, path, kind: kindOf(content_type) });
});

// Paso 1: valida (canal tuyo, tipo que WhatsApp acepta, peso) y devuelve dónde subir y con qué pase.
async function firmar(uid: string, b: { channel_id?: string; filename?: string; content_type?: string; size?: number }) {
  const { channel_id, filename } = b;
  if (!channel_id) return json({ error: "falta_channel_id" }, 400);
  if (!(await userOwnsChannel(db, uid, channel_id))) return json({ error: "forbidden_channel" }, 403);
  const ct = String(b.content_type || "").toLowerCase().split(";")[0].trim();
  if (!ALLOWED_CT.has(ct)) return json({ error: "tipo_no_permitido", detalle: "WhatsApp no acepta este formato: usa JPG/PNG, MP3/OGG, MP4 o PDF." }, 415);
  const size = Number(b.size);
  if (!(size > 0)) return json({ error: "falta_size" }, 400);
  if (size > MAX_BYTES) return json({ error: "muy_grande", detalle: "Máx 16 MB" }, 413);
  if (ct.startsWith("image/") && size > MAX_IMAGE_BYTES) return json({ error: "muy_grande", detalle: "Máx 5 MB para imágenes (límite de WhatsApp)" }, 413);
  await ensureSubidas();
  let ext = (guessExt(ct) || (filename?.split(".").pop() ?? "") || "bin").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8);
  if (/^(html?|xhtml|svg|svgz|js|mjs|xml|xsl|php|htaccess)$/.test(ext) || !ext) ext = "bin";
  const acc = await accountOfChannel(db, channel_id);
  const path = `acct/${acc || "misc"}/chat/${channel_id}/${crypto.randomUUID()}.${ext}`;
  const { data, error } = await db.storage.from(SUBIDAS).createSignedUploadUrl(path);
  if (error || !data) return json({ error: "firma_error", detalle: error?.message ?? "sin pase" }, 500);
  return json({ ok: true, bucket: SUBIDAS, path: data.path ?? path, token: data.token, content_type: ct });
}

// Paso 2: el archivo ya está en `subidas`. Se revisa (es de un canal tuyo, tipo y peso, y para imagen/PDF que los
// primeros bytes sean de verdad ese formato) y se mueve al bucket público. Si algo no cuadra, se borra.
async function confirmar(uid: string, b: { channel_id?: string; path?: string }) {
  const { channel_id } = b;
  const path = String(b.path || "");
  if (!channel_id || !path) return json({ error: "faltan_datos" }, 400);
  if (!(await userOwnsChannel(db, uid, channel_id))) return json({ error: "forbidden_channel" }, 403);
  const acc = await accountOfChannel(db, channel_id);
  const pref = `acct/${acc || "misc"}/chat/${channel_id}/`;
  if (!path.startsWith(pref) || path.includes("..") || path.slice(pref.length).includes("/")) return json({ error: "ruta_invalida" }, 400);
  const borrar = () => db.storage.from(SUBIDAS).remove([path]).then(() => {}, () => {});
  const nombre = path.slice(pref.length);
  const { data: lista, error: eL } = await db.storage.from(SUBIDAS).list(pref.slice(0, -1), { search: nombre, limit: 5 });
  const obj = (lista ?? []).find((o: any) => o.name === nombre) as any;
  if (eL || !obj) return json({ error: "no_subido", detalle: "El archivo no llegó. Vuelve a intentarlo." }, 404);
  const size = Number(obj.metadata?.size ?? 0);
  const ct = String(obj.metadata?.mimetype ?? "").toLowerCase().split(";")[0].trim();
  if (!ALLOWED_CT.has(ct)) { await borrar(); return json({ error: "tipo_no_permitido", detalle: "WhatsApp no acepta este formato." }, 415); }
  if (!(size > 0) || size > MAX_BYTES || (ct.startsWith("image/") && size > MAX_IMAGE_BYTES)) {
    await borrar(); return json({ error: "muy_grande", detalle: ct.startsWith("image/") ? "Máx 5 MB para imágenes (límite de WhatsApp)" : "Máx 16 MB" }, 413);
  }
  // Mismo sniff que la subida vieja: imagen o PDF deben empezar con los bytes de ese formato (audio/video se saltan).
  const esImg = ct.startsWith("image/");
  if (esImg || ct === "application/pdf") {
    const { data: blob, error: eD } = await db.storage.from(SUBIDAS).download(path);
    if (eD || !blob) { await borrar(); return json({ error: "no_subido" }, 404); }
    const bb = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    const png  = bb[0]===0x89 && bb[1]===0x50 && bb[2]===0x4E && bb[3]===0x47;
    const jpg  = bb[0]===0xFF && bb[1]===0xD8 && bb[2]===0xFF;
    const gif  = bb[0]===0x47 && bb[1]===0x49 && bb[2]===0x46 && bb[3]===0x38;
    const webp = bb[0]===0x52 && bb[1]===0x49 && bb[2]===0x46 && bb[3]===0x46 && bb[8]===0x57 && bb[9]===0x45 && bb[10]===0x42 && bb[11]===0x50;
    const pdf  = bb[0]===0x25 && bb[1]===0x50 && bb[2]===0x44 && bb[3]===0x46;
    if ((esImg && !(png || jpg || gif || webp)) || (ct === "application/pdf" && !pdf)) {
      await borrar(); return json({ error: "contenido_no_coincide", detalle: "El archivo no corresponde al tipo declarado." }, 415);
    }
  }
  await ensureBucket();
  const { error: eM } = await db.storage.from(SUBIDAS).move(path, path, { destinationBucket: BUCKET });
  if (eM) { await borrar(); return json({ error: "upload_error", detalle: eM.message }, 500); }
  const { data: pub } = db.storage.from(BUCKET).getPublicUrl(path);
  return json({ ok: true, url: pub.publicUrl, path, kind: kindOf(ct) });
}
let subidasReady = false;
async function ensureSubidas() {
  if (subidasReady) return;
  const opts = { public: false, fileSizeLimit: MAX_BYTES, allowedMimeTypes: [...ALLOWED_CT] };
  try {
    const { data } = await db.storage.getBucket(SUBIDAS);
    if (!data) await db.storage.createBucket(SUBIDAS, opts);
    else await db.storage.updateBucket(SUBIDAS, opts);
  } catch {
    try { await db.storage.createBucket(SUBIDAS, opts); } catch { /* ya existe */ }
  }
  subidasReady = true;
}

let bucketReady = false;
async function ensureBucket() {
  if (bucketReady) return;
  try {
    const { data } = await db.storage.getBucket(BUCKET);
    if (!data) await db.storage.createBucket(BUCKET, { public: true });
  } catch {
    try { await db.storage.createBucket(BUCKET, { public: true }); } catch { /* ya existe */ }
  }
  bucketReady = true;
}
function kindOf(ct?: string): string {
  if (!ct) return "document";
  if (ct.startsWith("image/")) return "image";
  if (ct.startsWith("audio/")) return "audio";
  if (ct.startsWith("video/")) return "video";
  return "document";
}
function guessExt(ct?: string): string | null {
  const map: Record<string, string> = {
    "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
    "audio/mpeg": "mp3", "audio/ogg": "ogg", "audio/webm": "webm", "audio/wav": "wav",
    "video/mp4": "mp4", "application/pdf": "pdf",
  };
  return ct ? (map[ct] ?? null) : null;
}
