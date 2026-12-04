// ═══════════════════════════════════════════════════════════════════
// Nodo · costo-ia.js — cuánta plata de IA consumió UN chat y la matemática de su pedido (4-dic-2026).
//
// Rodrigo: «¿se podrá ver cuánta plata en IA consume un chat? ponlo también al probar» y «sería bonito un
// apartado de matemática, con la matemática de ese pedido, que ahí esté el costo de IA».
// El motor suma cada llamada a la IA de un turno al contacto (contact_ia_costo, migración 0158). Acá se lee y se
// muestra: una fila en el panel del contacto (Bandeja y Probar) y el apartado «Números del pedido».
// Archivo aparte a propósito (no en contact-extras.js): una página con contact-extras.js viejo en caché no se rompe.
// ═══════════════════════════════════════════════════════════════════

let _penPorUsd = null;   // cuánto vale 1 USD en soles (tipos_cambio, lo baja el scheduler cada día)

// { usd, local, moneda, llamadas } del chat, o null si la IA todavía no gastó nada en él.
export async function cargarCostoIa(supa, contactId, moneda = "PEN") {
  if (!contactId) return null;
  try {
    const { data } = await supa.from("contact_ia_costo").select("costo_usd,llamadas").eq("contact_id", contactId).maybeSingle();
    if (!data) return null;
    const usd = Number(data.costo_usd) || 0;
    const cod = String(moneda || "PEN").toUpperCase();
    let factor = cod === "USD" ? 1 : null;
    if (factor == null) {
      if (cod === "PEN" && _penPorUsd) factor = _penPorUsd;
      else {
        const { data: tc } = await supa.from("tipos_cambio").select("por_usd").eq("moneda", cod).order("fecha", { ascending: false }).limit(1).maybeSingle();
        factor = Number(tc?.por_usd) || null;
        if (cod === "PEN" && factor) _penPorUsd = factor;
      }
    }
    return { usd, local: factor ? usd * factor : null, moneda: factor ? cod : "USD", llamadas: Number(data.llamadas) || 0 };
  } catch (_) { return null; }
}

const fmt = (v, cur) => {
  try { return new Intl.NumberFormat("es-PE", { style: "currency", currency: cur || "PEN", minimumFractionDigits: 2, maximumFractionDigits: v < 1 ? 3 : 2 }).format(Number(v || 0)); }
  catch { return (cur || "PEN") + " " + Number(v || 0).toFixed(v < 1 ? 3 : 2); }
};
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// El texto del gasto: «S/ 0.021 · 14 respuestas de IA (US$ 0.0056)».
export function costoIaTexto(ia) {
  if (!ia) return "S/ 0.00 · todavía nada";
  const local = ia.local != null ? fmt(ia.local, ia.moneda) : fmt(ia.usd, "USD");
  const usd = ia.moneda !== "USD" ? ` (US$ ${ia.usd.toFixed(4)})` : "";
  return `${local} · ${ia.llamadas} ${ia.llamadas === 1 ? "llamada" : "llamadas"} a la IA${usd}`;
}

// La fila del panel del contacto (mismo formato .kv que las demás).
export function costoIaFila(ia) {
  return `<div class="kv"><span class="k">IA de este chat</span><span class="v" title="Lo que gastó la IA en este chat: respuestas, leer sus datos, comprobantes y audios.">${esc(costoIaTexto(ia))}</span></div>`;
}

// 🧮 La matemática del pedido: venta − producto − envío − empaque − IA = lo que te queda.
// Lo que falta cargar se dice («falta»), no se inventa: así se ve qué completar para saber la ganancia real.
export function numerosPedidoHtml(o, ia) {
  if (!o) return "";
  const s = o.shipping || {}, cur = o.currency || "PEN";
  const bumps = (o.order_bumps || []).reduce((a, b) => a + (Number(b?.precio) || 0), 0);
  const venta = (Number(o.amount) || 0) + bumps;
  const fisico = !!(s.zona || s.sede || s.direccion || s.ciudad);
  const filas = [];
  let queda = venta, falta = [];
  const fila = (k, v, extra = "") => filas.push(`<div class="kv"><span class="k">${esc(k)}</span><span class="v">${v}${extra}</span></div>`);
  fila("Venta", `<b>${esc(fmt(venta, cur))}</b>`);
  const cp = s.costo_producto;
  if (cp != null && cp !== "") { queda -= Number(cp) || 0; fila("Producto (lo que te costó)", `− ${esc(fmt(Number(cp) || 0, cur))}`); }
  else { falta.push("costo del producto"); fila("Producto (lo que te costó)", `<span style="color:var(--amber)">falta</span>`); }
  if (fisico) {
    if (s.flete != null && s.flete !== "") { queda -= Number(s.flete) || 0; fila("Envío", `− ${esc(fmt(Number(s.flete) || 0, cur))}`); }
    else { falta.push("envío"); fila("Envío", `<span style="color:var(--faint)">se carga al despachar</span>`); }
    const emp = Number(s.empaque) || 0;
    if (emp > 0) { queda -= emp; fila("Empaque", `− ${esc(fmt(emp, cur))}`); }
  }
  const iaLocal = ia ? (ia.local != null && ia.moneda === cur ? ia.local : (cur === "USD" ? ia.usd : null)) : 0;
  if (ia && iaLocal != null) { queda -= iaLocal; fila("IA de este chat", `− ${esc(fmt(iaLocal, cur))}`, ` <span style="color:var(--faint)">(${ia.llamadas} llamadas)</span>`); }
  else if (ia) fila("IA de este chat", `− US$ ${ia.usd.toFixed(4)}`);
  else fila("IA de este chat", `${esc(fmt(0, cur))}`);
  const color = queda >= 0 ? "var(--green)" : "var(--red)";
  filas.push(`<div class="kv" style="border-top:1px solid var(--border);margin-top:4px;padding-top:6px"><span class="k"><b>Te queda${falta.length ? " (aprox.)" : ""}</b></span><span class="v"><b style="color:${color}">${esc(fmt(queda, cur))}</b></span></div>`);
  if (falta.length) filas.push(`<div style="font-size:11px;color:var(--faint);margin-top:4px">Falta cargar: ${esc(falta.join(" y "))}. Con eso sale tu ganancia real (Editar pedido).</div>`);
  return filas.join("");
}
