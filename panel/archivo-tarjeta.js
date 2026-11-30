// ═════════════════════════════════════════════════════════════════
// Nodo · panel/archivo-tarjeta.js — la TARJETA de un archivo dentro de una burbuja (30-nov-2026)
//   Rodrigo: «¿se puede mejorar el diseño de cuando se envían archivos?» → «sí, ármala». Antes era un enlace subrayado
//   con un ícono que se perdía entre las burbujas. Ahora, como en WhatsApp: etiqueta de color según el tipo (PDF rojo,
//   DOC azul, XLS verde…), el nombre en hasta dos líneas, «PDF · 2.4 MB» debajo y un botón de descargar.
//   La usan la Bandeja (index.html), Probar flujos (probar.html) y la app del celular (app/chat.js).
//   Sin dependencias: trae su propio CSS.
// ═════════════════════════════════════════════════════════════════

// [cómo se reconoce (nombre o mime), etiqueta del cuadrito (máx. 4 letras), nombre en la línea de abajo, color]
const TIPOS = [
  [/\.pdf$|application\/pdf/i, "PDF", "PDF", "#e5484d"],
  [/\.(docx?|odt|rtf)$|msword|wordprocessing/i, "DOC", "Word", "#2f6feb"],
  [/\.(xlsx?|xlsm|csv|ods)$|spreadsheet|ms-excel|text\/csv/i, "XLS", "Excel", "#1f9d55"],
  [/\.(pptx?|odp)$|presentation|powerpoint/i, "PPT", "PowerPoint", "#e8710a"],
  [/\.(zip|rar|7z|tar|gz)$|zip|rar|compressed/i, "ZIP", "Comprimido", "#7c6cd6"],
  [/\.(mp3|ogg|m4a|wav|aac|opus)$|^audio\//i, "AUD", "Audio", "#0ea5a4"],
  [/\.(mp4|mov|3gp|webm)$|^video\//i, "VID", "Video", "#d6409f"],
  [/\.(jpe?g|png|webp|gif|heic)$|^image\//i, "IMG", "Imagen", "#0b84d9"],
  [/\.(txt|md)$|text\/plain/i, "TXT", "Texto", "#64748b"],
];

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const peso = (b) => { const n = Number(b); if (!(n > 0)) return ""; if (n < 1024) return n + " B"; if (n < 1048576) return Math.round(n / 1024) + " KB"; return (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + " MB"; };
const HOJA = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M7 12h10"/><path d="M7 16.5h6"/></svg>';
const DL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></svg>';

function tipoDe(nombre, mime) {
  for (const [re, etq, txt, color] of TIPOS) if (re.test(String(nombre || "")) || re.test(String(mime || ""))) return { etq, txt, color };
  const ext = (String(nombre || "").match(/\.([a-z0-9]{1,4})$/i) || [])[1];
  return ext ? { etq: ext.toUpperCase(), txt: ext.toUpperCase(), color: "#64748b" } : { etq: "", txt: "Archivo", color: "#64748b" };
}

function css() {
  if (document.getElementById("ntfCss")) return;
  const st = document.createElement("style");
  st.id = "ntfCss";
  st.textContent = `
.ntf{display:flex;align-items:center;gap:11px;width:290px;max-width:100%;padding:9px 10px;border-radius:11px;
  background:rgba(127,127,127,.09);border:1px solid rgba(127,127,127,.16);box-sizing:border-box}
.ntf-a{display:flex;align-items:center;gap:11px;min-width:0;flex:1;color:inherit;text-decoration:none}
.ntf-a:hover .ntf-n{text-decoration:underline}
.ntf-ic{flex:none;width:38px;height:44px;border-radius:7px;background:var(--c);color:#fff;display:flex;align-items:flex-end;
  justify-content:center;padding-bottom:6px;box-sizing:border-box;font-weight:800;font-size:10.5px;line-height:1;letter-spacing:.2px;
  position:relative;box-shadow:inset 0 -1px 0 rgba(0,0,0,.12)}
.ntf-ic.l4{font-size:9px;letter-spacing:0}
.ntf-ic svg{width:20px;height:20px;margin-bottom:2px}
.ntf-ic::before{content:"";position:absolute;top:0;right:0;width:11px;height:11px;border-bottom-left-radius:4px;background:rgba(255,255,255,.35)}
.ntf-tx{min-width:0;display:flex;flex-direction:column;gap:3px}
.ntf-n{font-size:13px;font-weight:600;line-height:1.3;word-break:break-word;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.ntf-m{font-size:11.5px;opacity:.68}
.ntf-dl{flex:none;width:32px;height:32px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:inherit;opacity:.7;
  border:1px solid rgba(127,127,127,.3);background:transparent;text-decoration:none}
.ntf-dl:hover{opacity:1;color:var(--brand,#0b63e5);border-color:var(--brand,#0b63e5)}
.ntf-dl svg{width:16px;height:16px}`;
  document.head.appendChild(st);
}

// HTML de la tarjeta. Solo se aceptan enlaces http/https/data (cualquier otra cosa queda en «#»).
export function tarjetaArchivo({ url, filename, mime, size }) {
  css();
  const nombre = String(filename || "").trim() || "archivo";
  const { etq, txt, color } = tipoDe(nombre, mime);
  const meta = [txt, peso(size)].filter(Boolean).join(" · ");
  const u = esc(/^\s*(https?:|data:)/i.test(String(url || "")) ? String(url) : "#"), fn = esc(nombre);
  return `<div class="ntf"><a class="ntf-a" href="${u}" target="_blank" rel="noopener" title="Abrir ${fn}">` +
    `<span class="ntf-ic${etq.length > 3 ? " l4" : ""}" style="--c:${color}">${etq ? esc(etq) : HOJA}</span>` +
    `<span class="ntf-tx"><span class="ntf-n">${fn}</span><span class="ntf-m">${esc(meta)}</span></span></a>` +
    `<a class="ntf-dl" href="${u}" download="${fn}" target="_blank" rel="noopener" title="Descargar" aria-label="Descargar ${fn}">${DL}</a></div>`;
}
