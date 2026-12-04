// ═════════════════════════════════════════════════════════════════
// Nodo · panel/subir-archivo.js — subir un archivo a Supabase SIN pasarlo por base64 (3-dic-2026)
//   Antes cada pantalla leía el archivo como texto (dataURL) y se lo mandaba a la función media-upload, que lo rearmaba
//   byte por byte: con un video de 13,5 MB (Antonella, «Mensajes iniciales») se pasaba del tiempo de cálculo y daba
//   error 546. Ahora: 1) la función da un «pase» (revisa canal, tipo y peso), 2) el navegador sube el archivo DIRECTO
//   al bucket privado `subidas`, 3) la función lo revisa y lo publica en `media`. Devuelve lo mismo que antes:
//   { data: { ok, url, path, kind }, error } — así cada pantalla solo cambia la llamada.
//   Lo usan el panel y la app del celular (que pasa su propio cliente de Supabase).
// ═════════════════════════════════════════════════════════════════

// Mensaje legible de un error de la función (functions.invoke devuelve el cuerpo en error.context).
async function detalleDe(error, data) {
  if (data && (data.detalle || data.error)) return data.detalle || data.error;
  try { const j = await error?.context?.json?.(); if (j && (j.detalle || j.error)) return j.detalle || j.error; } catch (_) { /* */ }
  return error?.message || "No se pudo subir el archivo";
}

/**
 * @param {object} o
 * @param {any} o.supa          cliente de Supabase con sesión
 * @param {string} o.channelId  bot al que pertenece el archivo
 * @param {Blob} o.file         el archivo (File o Blob)
 * @param {string} [o.filename]
 * @param {string} [o.contentType]
 */
export async function subirArchivo({ supa, channelId, file, filename, contentType }) {
  const ct = String(contentType || file?.type || "").toLowerCase().split(";")[0].trim();
  const nombre = filename || file?.name || "archivo";
  try {
    // 1) El pase
    const r1 = await supa.functions.invoke("media-upload", { body: { modo: "firmar", channel_id: channelId, filename: nombre, content_type: ct, size: file.size } });
    if (r1.error || !r1.data?.ok) return { data: null, error: { message: await detalleDe(r1.error, r1.data) } };
    const { bucket, path, token } = r1.data;
    // 2) El archivo, directo a Supabase (sin pasar por la función)
    const r2 = await supa.storage.from(bucket).uploadToSignedUrl(path, token, file, { contentType: r1.data.content_type || ct, upsert: false });
    if (r2.error) return { data: null, error: { message: "No se pudo subir el archivo: " + (r2.error.message || r2.error) } };
    // 3) Revisión y publicación
    const r3 = await supa.functions.invoke("media-upload", { body: { modo: "confirmar", channel_id: channelId, path } });
    if (r3.error || !r3.data?.ok) return { data: null, error: { message: await detalleDe(r3.error, r3.data) } };
    return { data: r3.data, error: null };
  } catch (e) {
    return { data: null, error: { message: (e && e.message) || "No se pudo subir el archivo" } };
  }
}
