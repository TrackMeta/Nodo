// ═══════════════════════════════════════════════════════════════════
// Nodo · costo-ia.js — cuánta plata de IA consumió UN chat y la matemática de su pedido (4-dic-2026).
//
// Rodrigo: «¿se podrá ver cuánta plata en IA consume un chat? ponlo también al probar» y «sería bonito un
// apartado de matemática, con la matemática de ese pedido, que ahí esté el costo de IA».
// El motor suma cada llamada a la IA de un turno al contacto (contact_ia_costo, migración 0158). Acá se lee y se
// muestra: una fila en el panel del contacto (Bandeja y Probar) y el apartado «Números del pedido».
// Archivo aparte a propósito (no en contact-extras.js): una página con contact-extras.js viejo en caché no se rompe.
// ═══════════════════════════════════════════════════════════════════

import { icon } from "./shell.js";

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
// Arriba lo que te queda (grande) con el % de margen; una barra que reparte la venta en colores; y el detalle con el
// mismo color por línea. Lo que falta cargar se dice («falta»), no se inventa. (4-dic, Rodrigo: «hazlo más bonito».)
const NP_CSS = `
.np{display:flex;flex-direction:column;gap:10px}
.np-top{display:flex;align-items:flex-end;justify-content:space-between;gap:10px}
.np-queda-k{font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.np-queda-v{font-size:22px;font-weight:800;line-height:1.1;margin-top:2px}
.np-pill{font-size:11px;font-weight:700;padding:3px 9px;border-radius:999px;white-space:nowrap}
.np-bar{display:flex;height:10px;border-radius:999px;overflow:hidden;background:var(--surface-2)}
.np-bar span{display:block;height:100%}
.np-rows{display:flex;flex-direction:column;gap:7px}
.np-row{display:flex;align-items:center;gap:9px;font-size:13px}
.np-ic{width:26px;height:26px;border-radius:8px;display:flex;align-items:center;justify-content:center;flex:0 0 auto;font-size:14px}
.np-k{flex:1;min-width:0;color:var(--text)}
.np-k small{display:block;font-size:11px;color:var(--faint)}
.np-v{font-variant-numeric:tabular-nums;white-space:nowrap}
.np-falta{font-size:11px;font-weight:600;color:var(--amber);background:color-mix(in srgb,var(--amber) 14%,transparent);padding:2px 8px;border-radius:999px}
.np-nota{font-size:11px;color:var(--faint);line-height:1.4}`;
let _npCss = false;
function cssNp() {
  if (_npCss || typeof document === "undefined") return;
  _npCss = true;
  const st = document.createElement("style"); st.textContent = NP_CSS; document.head.appendChild(st);
}
export function numerosPedidoHtml(o, ia) {
  cssNp();
  // Sin pedido todavía: lo que va gastando la IA en el chat (4-dic, Rodrigo: «no aparecen los números» mientras
  // el cliente todavía elegía). Al crearse el pedido sale la cuenta completa.
  if (!o) {
    const col = "var(--ia, #a855f7)";
    const v = ia ? (ia.local != null ? fmt(ia.local, ia.moneda) : `US$ ${ia.usd.toFixed(4)}`) : fmt(0, "PEN");
    return `<div class="np">
      <div class="np-rows"><div class="np-row"><span class="np-ic" style="color:${col};background:color-mix(in srgb,${col} 14%,transparent)">${icon("robot")}</span><span class="np-k">IA de este chat<small>${esc(ia ? `${ia.llamadas} ${ia.llamadas === 1 ? "llamada" : "llamadas"} a la IA` : "todavía nada")}</small></span><span class="np-v"><b>${esc(v)}</b></span></div></div>
      <div class="np-nota">Todavía no hay pedido. Cuando se cree, aquí sale la venta, los costos y lo que te queda.</div>
    </div>`;
  }
  const s = o.shipping || {}, cur = o.currency || "PEN";
  const bumps = (o.order_bumps || []).reduce((a, b) => a + (Number(b?.precio) || 0), 0);
  const venta = (Number(o.amount) || 0) + bumps;
  const fisico = !!(s.zona || s.sede || s.direccion || s.ciudad);
  const iaLocal = ia ? (ia.local != null && ia.moneda === cur ? ia.local : (cur === "USD" ? ia.usd : null)) : 0;
  // [clave, etiqueta, detalle, monto | null (falta), color, ícono]
  const partes = [];
  const cp = s.costo_producto;
  partes.push(["prod", "Producto", "lo que te costó la mercadería", cp != null && cp !== "" ? Number(cp) || 0 : null, "#64748B", "box"]);
  if (fisico) {
    partes.push(["envio", "Envío", s.flete != null && s.flete !== "" ? "lo que pagaste al courier" : "se carga al despachar", s.flete != null && s.flete !== "" ? Number(s.flete) || 0 : null, "#F59E0B", "truck"]);
    const emp = Number(s.empaque) || 0;
    if (emp > 0) partes.push(["emp", "Empaque", "caja, bolsa, etiqueta", emp, "#A16207", "gift"]);
  }
  partes.push(["ia", "IA de este chat", ia ? `${ia.llamadas} ${ia.llamadas === 1 ? "llamada" : "llamadas"} a la IA` : "todavía nada", iaLocal == null ? null : iaLocal, "var(--ia, #a855f7)", "robot"]);   // color e ícono de la IA del panel (4-dic, Rodrigo)
  const costos = partes.reduce((a, p) => a + (p[3] ?? 0), 0);
  const queda = venta - costos;
  const falta = partes.filter((p) => p[3] == null && p[0] !== "ia").map((p) => p[1].toLowerCase());
  const pct = venta > 0 ? Math.round((queda / venta) * 100) : 0;
  const cQ = queda >= 0 ? "var(--green)" : "var(--red)";
  const seg = (v, col) => venta > 0 && v > 0 ? `<span style="width:${Math.max(1.5, (v / venta) * 100)}%;background:${col}"></span>` : "";
  const barra = partes.map((p) => seg(p[3] ?? 0, p[4])).join("") + seg(Math.max(0, queda), "var(--green)");
  const fila = (ic, col, k, det, v) => `<div class="np-row"><span class="np-ic" style="color:${col};background:color-mix(in srgb,${col} 14%,transparent)">${icon(ic)}</span><span class="np-k">${esc(k)}<small>${esc(det)}</small></span><span class="np-v">${v}</span></div>`;
  const filas = [
    fila("banknote", "var(--green)", "Venta", "lo que paga el cliente", `<b>${esc(fmt(venta, cur))}</b>`),
    ...partes.map((p) => fila(p[5], p[4], p[1], p[2], p[3] == null ? (p[0] === "ia" && ia ? `− US$ ${ia.usd.toFixed(4)}` : `<span class="np-falta">falta</span>`) : `− ${esc(fmt(p[3], cur))}`)),
  ].join("");
  return `<div class="np">
    <div class="np-top">
      <div><div class="np-queda-k">Te queda${falta.length ? " (aprox.)" : ""}</div><div class="np-queda-v" style="color:${cQ}">${esc(fmt(queda, cur))}</div></div>
      <span class="np-pill" style="color:${cQ};background:color-mix(in srgb,${cQ} 14%,transparent)">${pct}% de la venta</span>
    </div>
    <div class="np-bar" title="Cómo se reparte la venta">${barra}</div>
    <div class="np-rows">${filas}</div>
    ${falta.length ? `<div class="np-nota">Falta cargar ${esc(falta.join(" y "))} para la ganancia real (en «Editar pedido»).</div>` : ""}
  </div>`;
}
