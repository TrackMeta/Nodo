// ═════════════════════════════════════════════════════════════════
// Nodo · vendedor/herramientas.ts — las HERRAMIENTAS del nuevo bot vendedor (etapa 2, 3-dic-2026)
//
// Doc «Nuevo bot vendedor de Nodo». En el bot nuevo la IA escribe todo el mensaje y, cuando necesita un dato, se lo
// pide a una herramienta: así nunca inventa una sede, un precio o un plazo, y nunca promete algo que no llega
// («abajo te dejo las sedes»). Cada herramienta devuelve DATOS REALES ya calculados con las mismas reglas que el
// motor de hoy (zonas de reparto, día de entrega, plazo a provincia, adelanto, agencias de Shalom), nunca texto para
// el cliente: la IA lo cuenta con sus palabras.
//
// Estas cuatro son de solo lectura y no tocan la base: reciben lo que ya cargó el motor (config del producto y del
// negocio). Las que escriben (anotar en la ficha, datos de pago, crear pedido…) se cuelgan de las acciones que ya
// existen en el motor, en la etapa 3.
// ═════════════════════════════════════════════════════════════════
import {
  type Agencia, agenciasCercanasAlDistrito, agenciasDeCiudad, agenciasDeDistritoEn, agenciaPorReferencia,
  agenciasParaOfrecer, esSoloDepartamento, kmEntre, nombreDeVariasProvincias, porCercania, provinciasDeDepartamento,
} from "../shalom-agencias.ts";
import { provinciasDeDistrito } from "../distritos-peru.ts";
import { puntoDeDistrito } from "../distritos-geo.ts";
import { demoraProvincia, entregaHoy, esLimaGenerica, limpiaZona, matchZona, proximaEntrega, type Zona } from "../engine.ts";

// ── Lo que el motor ya tiene cargado ────────────────────────────────
export interface VersionProducto { id: string; nombre: string; precio: number | null; activo?: boolean; cantidad?: number | null; descripcion?: string | null }
export interface ProductoCtx { id?: string; nombre: string; config?: any; versiones: VersionProducto[] }
export interface NegocioCtx { entregas?: any; timezone?: string | null; moneda?: string | null }
export interface OfertaCtx { opcion_id: string; precio: number; vence?: string | null }

// Una sede como la ve la IA: lo justo para nombrarla y ubicarla.
export interface SedeIA { nombre: string; distrito: string; provincia: string; direccion?: string; referencia?: string; km?: number }
// Las que no atienden al público (mismas que NO_OFRECER de shalom-agencias.ts, que no la exporta).
const NO_OFRECER = new Set(["area shalom empresas", "almacenes bsf", "caja distribucion lima", "caja transporte mexico"]);
const ofrecible = (a: Agencia) => !NO_OFRECER.has(limpiaZona(a.l));
const sedeIA = (a: Agencia, km?: number): SedeIA => ({
  nombre: a.l, distrito: a.t, provincia: a.p,
  ...(a.dir ? { direccion: a.dir } : {}), ...(a.ref ? { referencia: a.ref } : {}),
  ...(km != null && Number.isFinite(km) ? { km: Math.round(km * 10) / 10 } : {}),
});

// ═════════════════════════════════════════════════════════════════
// 1) VER PRODUCTO — precios, opciones y la ficha (lo que se puede afirmar y lo que NO se promete)
// ═════════════════════════════════════════════════════════════════
// Texto o lista ([{q,a}] / [{objecion,respuesta}]) → «P: … / R: …», recortado.
function textoDeItems(txt: unknown, items: unknown, max: number): string {
  if (Array.isArray(items) && items.length) {
    return items.map((it: any) => {
      const q = String(it?.q ?? it?.pregunta ?? it?.objecion ?? it?.o ?? "").trim(), r = String(it?.a ?? it?.respuesta ?? it?.r ?? "").trim();
      return q && r ? `P: ${q}\nR: ${r}` : "";
    }).filter(Boolean).join("\n").slice(0, max);
  }
  return String(txt ?? "").trim().slice(0, max);
}
export function verProducto(p: ProductoCtx, neg: NegocioCtx, oferta?: OfertaCtx | null) {
  const ia = p.config?.ia ?? {};
  const opciones = (p.versiones ?? []).filter((v) => v.activo !== false && v.precio != null)
    .map((v) => {
      const unidades = Math.max(1, Number(v.cantidad) || 1);
      const precio = Number(v.precio);
      const conOferta = oferta && oferta.opcion_id === v.id && Number.isFinite(Number(oferta.precio)) ? Number(oferta.precio) : null;
      return {
        id: v.id, nombre: v.nombre, precio, unidades, ...(String(v.descripcion ?? "").trim() ? { descripcion: String(v.descripcion).trim().slice(0, 300) } : {}),
        precio_por_unidad: Math.round((precio / unidades) * 100) / 100,
        ...(conOferta != null ? { precio_oferta: conOferta, oferta_vence: oferta?.vence ?? null } : {}),
      };
    })
    .sort((a, b) => a.unidades - b.unidades);
  return {
    nombre: p.nombre,
    moneda: neg.moneda ?? "PEN",
    descripcion: String(ia.detalle ?? p.config?.contexto_producto ?? "").trim(),
    no_prometer: String(ia.limites ?? "").trim(),
    // (6-dic) Preguntas frecuentes, objeciones y reglas de la ficha: el cerebro solo veía la descripción, y en digital
    // («¿tiene certificado?», «¿cómo me llega?», «está caro») la respuesta vive acá.
    faq: textoDeItems(p.config?.faq, p.config?.faq_items, 2500),
    objeciones: textoDeItems(ia.objeciones, ia.objeciones_items, 1500),
    reglas: [ia.proceso, ia.reglas_producto, ia.reglas_precio].map((x) => String(x ?? "").trim()).filter(Boolean).join("\n").slice(0, 1500),
    opciones,
  };
}

// ═════════════════════════════════════════════════════════════════
// 2) COBERTURA DE ENVÍO — a un lugar YA interpretado por la IA («Trujillo», «San Juan de Lurigancho», «Pucusana»):
//    ¿Lima con reparto, Lima sin reparto o provincia? Cómo llega, cómo paga, cuándo, y cuánto de adelanto.
// ═════════════════════════════════════════════════════════════════
const ES_AGENCIA = /\b(shalom|olva|marvisur|agencia|agencias|courier|oficina|sede|terminal)\b/;
export type Cobertura =
  | { tipo: "no_es_lugar"; dicho: string; nota: string }
  | { tipo: "desconocido"; dicho: string; nota: string }
  | { tipo: "ambiguo"; dicho: string; opciones: ({ provincia: string; departamento: string } | { lugar: string; como_llega: string; usar: string })[]; nota: string }
  | { tipo: "lima_sin_distrito"; dicho: string; entrega: EntregaLima; nota: string }
  | { tipo: "lima"; dicho: string; distrito: string; entrega: EntregaLima; confirmar?: string }
  | { tipo: "lima_sin_reparto"; dicho: string; distrito: string; alternativa: EntregaProvincia & { sedes_cercanas: SedeIA[] }; nota: string }
  | { tipo: "provincia"; dicho: string; lugar: string; provincia: string; departamento: string; entrega: EntregaProvincia; agencias_en_su_zona: number };
export interface EntregaLima { modo: "domicilio"; paga: "al_recibir"; dia: string; motivo_no_hoy?: string; envio_gratis: boolean; horario?: string }
export interface EntregaProvincia { modo: "agencia_shalom"; adelanto: number; saldo: string; plazo: string; envio_gratis: boolean; recojo: string }

function entregaLima(neg: NegocioCtx, zona?: Zona | null): EntregaLima {
  const e = neg.entregas ?? {};
  const tz = neg.timezone || "America/Lima";
  let dia = proximaEntrega({ entregas: e }, tz) || "";
  let motivo: string | undefined;
  if (zona) {
    const h = entregaHoy({ entregas: e, timezone: tz }, zona);
    if (h.hoy) dia = "hoy"; else if (zona.mismo_dia) motivo = h.motivo;
  }
  const hor = e.horario?.desde && e.horario?.hasta ? `${e.horario.desde} a ${e.horario.hasta}` : undefined;
  return { modo: "domicilio", paga: "al_recibir", dia, ...(motivo ? { motivo_no_hoy: motivo } : {}), envio_gratis: e.envio_gratis !== false, ...(hor ? { horario: hor } : {}) };
}
function entregaProvincia(neg: NegocioCtx, ciudad: string): EntregaProvincia {
  const e = neg.entregas ?? {};
  return {
    modo: "agencia_shalom",
    adelanto: Number(e.adelanto_default) > 0 ? Number(e.adelanto_default) : 0,
    saldo: "el resto lo paga por el chat cuando el pedido ya llegó a la agencia, antes de recoger",
    // Vacío = el negocio no configuró el plazo (Negocio → Entrega). La IA NO debe poner un número por su cuenta.
    plazo: demoraProvincia(e, ciudad) || "no configurado: no des un número de días; dile que apenas llegue a la agencia le avisas",
    envio_gratis: e.envio_gratis !== false,
    recojo: "(dato interno) en la agencia solo recoge con su DNI y la clave que le pasas cuando llega; no le digas «ahí no pagas nada»",
  };
}

// Lo general de los envíos (sin saber todavía de dónde es), para las instrucciones de la IA: así contesta «¿cuánto
// demora?» o «¿cómo se paga?» para Lima y para provincia sin suponer la zona ni inventar plazos.
export function resumenEnvios(neg: NegocioCtx): { lima: string; provincia: string; no_llega_a: string[]; dias_permitidos: number[] } {
  const e = neg.entregas ?? {};
  const l = entregaLima(neg);
  const d = e.provincia_demora;
  const prov = entregaProvincia(neg, "");
  const noLlega = (Array.isArray(e.zonas) ? e.zonas : []).filter((z: any) => z?.cubro === false).map((z: any) => String(z.nombre));
  return {
    lima: `Lima y Callao: se lo llevamos a su casa y paga al recibir${l.dia ? `; si pide hoy, llega ${l.dia}` : ""}${l.horario ? ` (de ${l.horario})` : ""}${l.envio_gratis ? "; el envío es gratis" : ""}.`,
    provincia: `Provincia: por agencia Shalom${prov.envio_gratis ? ", envío gratis" : ""}; adelanto de S/ ${prov.adelanto} y ${prov.saldo}; ${prov.recojo}.` +
      (d?.min ? ` Demora: ${d.max && d.max > d.min ? `${d.min} a ${d.max}` : d.min} días hasta que está en la agencia.` : " El plazo a provincia no está configurado: no des un número de días."),
    no_llega_a: noLlega,
    dias_permitidos: [d?.min, d?.max].filter((n: any) => Number(n) > 0).map(Number),
  };
}

// ── Barrios de Lima y Callao que la gente nombra en vez de su distrito (DATOS, no reglas): el cliente dice «Chucuito»,
//    no «Callao». Sirven para ubicarlo en su distrito y para notar cuándo el nombre TAMBIÉN es un lugar de provincia
//    (4-dic, Rodrigo: «existe un Chucuito en el Callao, ¿y si el cliente se refería a ese?»).
const BARRIOS_LIMA: Record<string, string> = {
  "chucuito": "CALLAO", "huaycan": "ATE", "salamanca": "ATE", "santa clara": "ATE", "chosica": "LURIGANCHO",
  "zarate": "SAN JUAN DE LURIGANCHO", "canto grande": "SAN JUAN DE LURIGANCHO", "mangomarca": "SAN JUAN DE LURIGANCHO",
  "caja de agua": "SAN JUAN DE LURIGANCHO", "collique": "COMAS", "monterrico": "SANTIAGO DE SURCO", "manchay": "PACHACAMAC",
};
// ¿El nombre es a la vez un DISTRITO (de la provincia X) y el nombre de OTRA provincia con agencias? «Chucuito» es un
// distrito de Puno (a 12 km de Puno ciudad) y también la provincia de Juli y Desaguadero (a 115 km). Sin preguntar, el
// buscador iba por la provincia y lo mandaba a Desaguadero.
function choqueDistritoProvincia(dicho: string): { provDistrito: string; depDistrito: string; distritosProvincia: string[] } | null {
  const t = limpiaZona(dicho);
  let provs: { prov: string; dep: string }[] = [];
  try { provs = provinciasDeDistrito(dicho); } catch { provs = []; }
  if (!provs.length) return null;
  let ags: Agencia[] = [];
  try { ags = agenciasParaOfrecer(dicho).filter(ofrecible); } catch { ags = []; }
  const deEsaProvincia = ags.filter((a) => limpiaZona(a.p) === t);
  if (!deEsaProvincia.length || ags.some((a) => limpiaZona(a.t) === t)) return null;
  const otra = provs.find((p) => limpiaZona(p.prov) !== t);
  if (!otra) return null;
  return { provDistrito: otra.prov, depDistrito: otra.dep, distritosProvincia: [...new Set(deEsaProvincia.map((a) => a.t))] };
}
const enTitulo = (s: string) => String(s ?? "").toLowerCase().replace(/(^|\s)\p{L}/gu, (m) => m.toUpperCase());

export function coberturaEnvio(lugar: string, neg: NegocioCtx): Cobertura {
  const dicho = String(lugar ?? "").trim();
  const t = limpiaZona(dicho);
  if (t.length < 3) return { tipo: "desconocido", dicho, nota: "No se entiende el lugar: pregúntale su ciudad o distrito." };
  // «envíos por Shalom»: es la AGENCIA, no un lugar (el error del chat de Rodrigo del 2-dic).
  const RELLENO = /\b(envio|envios|envian|mandan|hacen|por|para|de|del|a|al|la|el|los|las|con|en|mediante|via|si|quiero|que|me|lo)\b/g;
  if (ES_AGENCIA.test(t) && limpiaZona(t.replace(ES_AGENCIA, " ").replace(RELLENO, " ")).length < 3) {
    return { tipo: "no_es_lugar", dicho, nota: `«${dicho}» es la agencia de envío, no una ciudad. Todavía no sabes de dónde es: pregúntale.` };
  }
  if (esLimaGenerica(dicho)) {
    return { tipo: "lima_sin_distrito", dicho, entrega: entregaLima(neg), nota: "Es Lima: se le lleva a su casa. Falta su distrito para confirmar el día." };
  }
  const zonas = (Array.isArray(neg.entregas?.zonas) ? neg.entregas.zonas : []) as Zona[];
  // 🗺️ Nombró la REGIÓN, no su ciudad («soy de Ucayali»): que elija entre las ciudades con agencia. (4-dic, Probar de
  // Rodrigo: el bot supuso Pucallpa y le mostró solo los distritos de Pucallpa.)
  const deRegion = (() => { try { return esSoloDepartamento(dicho) ? provinciasDeDepartamento(dicho) : []; } catch { return []; } })();
  if (deRegion.length > 1) {
    const ciudadDe = (prov: string, entera = false) => {
      let ags: Agencia[] = [];
      try { ags = agenciasParaOfrecer(prov).filter((a) => limpiaZona(a.p) === limpiaZona(prov)); } catch { ags = []; }
      const ts = ags.map((a) => limpiaZona(a.t));
      const primera = ts.length ? ts[0].split(" ")[0] : "";
      if (!entera && primera.length >= 4 && ts.every((x) => x.split(" ")[0] === primera)) return primera;   // «pucallpa callería / manantay» → Pucallpa
      const cuenta = new Map<string, number>(); for (const x of ts) cuenta.set(x, (cuenta.get(x) ?? 0) + 1);
      return [...cuenta.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? limpiaZona(prov);
    };
    const nAg = (p: string) => { try { return agenciasParaOfrecer(p).filter((a) => limpiaZona(a.p) === limpiaZona(p)).length; } catch { return 0; } };
    deRegion.sort((x, y) => nAg(y) - nAg(x));   // la ciudad con más agencias primero (Huancayo antes que Jauja)
    const cortos = deRegion.map((p) => ciudadDe(p));
    const opciones = deRegion.slice(0, 8).map((p, i) => { const c = enTitulo(cortos.filter((x) => x === cortos[i]).length > 1 ? ciudadDe(p, true) : cortos[i]); return { lugar: limpiaZona(c) === limpiaZona(p) ? c : `${c} (provincia ${enTitulo(p)})`, como_llega: "por agencia Shalom", usar: c }; });
    return { tipo: "ambiguo", dicho, opciones, nota: `«${enTitulo(dicho)}» es la región: una línea corta y cálida SIN pregunta, las ciudades como lista para tocar, una por línea «📍 *CIUDAD*» (el «usar» de cada opción, sin la provincia), y al final UNA sola pregunta corta en negrita («*¿En cuál estás?*»). Cuando conteste, llama a cobertura_envio con su «usar».` };
  }
  if (deRegion.length === 1) return coberturaEnvio(deRegion[0], neg);
  // Barrio de Lima/Callao («Chucuito», «Huaycán»…) y, si el nombre también es un lugar de provincia, que elija.
  const barrio = BARRIOS_LIMA[t];
  const choque = choqueDistritoProvincia(dicho);
  let provsFuera: { prov: string; dep: string }[] = [];
  try { provsFuera = provinciasDeDistrito(dicho).filter((p) => !/^(lima|callao)$/i.test(limpiaZona(p.prov))); } catch { provsFuera = []; }
  const nom = enTitulo(dicho);
  if (barrio && (provsFuera.length || choque)) {
    const zB = matchZona(zonas, barrio);
    const opciones: { lugar: string; como_llega: string; usar: string }[] = [
      { lugar: `${nom} del ${barrio === "CALLAO" ? "Callao" : `distrito de ${enTitulo(barrio)} (Lima)`}`, como_llega: zB && zB.cubro !== false ? "a domicilio, paga al recibir" : "por agencia Shalom", usar: enTitulo(barrio) },
      ...provsFuera.slice(0, 2).map((p) => ({ lugar: `${nom} de ${enTitulo(p.prov)} (${enTitulo(p.dep)})`, como_llega: "por agencia Shalom", usar: enTitulo(p.prov) })),
      ...(choque
        ? [{ lugar: `la provincia de ${nom} (${choque.distritosProvincia.map(enTitulo).join(", ")})`, como_llega: "por agencia Shalom", usar: enTitulo(choque.distritosProvincia[0] ?? nom) }] : []),
    ];
    return { tipo: "ambiguo", dicho, opciones, nota: `Hay más de un «${nom}». Pregúntale en una línea de cuál es, nombrando las opciones (sin explicar todavía cómo le llega). Cuando elija, llama a cobertura_envio con el «usar» de esa opción.` };
  }
  if (barrio) {
    const zB = matchZona(zonas, barrio);
    if (zB) return zB.cubro === false ? limaSinReparto(dicho, zB.nombre, neg) : { tipo: "lima", dicho, distrito: zB.nombre, entrega: entregaLima(neg, zB) };
  }
  if (choque) {
    return {
      tipo: "ambiguo", dicho,
      opciones: [
        { lugar: `el distrito de ${nom}, en la provincia de ${enTitulo(choque.provDistrito)} (cerca de ${enTitulo(choque.provDistrito)} ciudad)`, como_llega: "por agencia Shalom", usar: enTitulo(choque.provDistrito) },
        { lugar: `la provincia de ${nom} (${choque.distritosProvincia.map(enTitulo).join(", ")})`, como_llega: "por agencia Shalom", usar: enTitulo(choque.distritosProvincia[0] ?? nom) },
      ],
      nota: `«${nom}» es un distrito y también una provincia, en lugares distintos. Pregúntale en una línea de cuál es. Cuando elija, llama a cobertura_envio con el «usar» de esa opción.`,
    };
  }
  const z = matchZona(zonas, dicho);
  if (z) {
    // «La Victoria», «San Miguel», «Santa Rosa»… también existen en provincia, pero si está en la lista de reparto de
    // Lima se ASUME Lima, sin preguntar (4-dic, Rodrigo: «si alguien dice soy de La Victoria o de San Miguel, se refiere
    // al de Lima»). Solo si NOMBRA la otra ciudad («La Victoria, Chiclayo») es provincia.
    let otros: { prov: string; dep: string }[] = [];
    try { otros = provinciasDeDistrito(z.nombre).filter((p) => !/^(lima|callao)$/i.test(limpiaZona(p.prov))); } catch { otros = []; }
    // Lo que dijo ADEMÁS del distrito («la victoria, chiclayo» → «chiclayo»): ahí se busca la otra ciudad. (Sin quitar el
    // distrito, «San Miguel, Cajamarca» volvía a calzar con la provincia San Miguel y se llamaba a sí misma sin fin.)
    const resto = ` ${t} `.replace(` ${limpiaZona(z.nombre)} `, " ").replace(` ${limpiaZona(dicho.split(/[,(]/)[0])} `, " ").replace(/\s+/g, " ");
    const nombroOtra = resto.trim() ? otros.find((p) => {
      const pr = limpiaZona(p.prov), dp = limpiaZona(p.dep);
      return (pr.length >= 4 && resto.includes(` ${pr} `)) || (dp.length >= 4 && dp !== "lima" && resto.includes(` ${dp} `));
    }) : undefined;
    if (nombroOtra && limpiaZona(nombroOtra.prov) === limpiaZona(z.nombre)) {
      // La provincia se llama igual que el distrito de Lima («San Miguel, Cajamarca» = provincia San Miguel, con su sede):
      // antes caía a la capital del departamento (Cajamarca ciudad, a horas de ahí) — 5-dic.
      const prov = enTitulo(nombroOtra.prov);
      return {
        tipo: "provincia", dicho, lugar: prov, provincia: nombroOtra.prov, departamento: nombroOtra.dep,
        entrega: entregaProvincia(neg, prov), agencias_en_su_zona: (() => { try { return agencias(prov).total_en_su_ciudad; } catch { return 0; } })(),
      };
    }
    // Nombró otra ciudad que no tiene un distrito con ese nombre («San Miguel, Piura», «San Miguel de Piura»): es esa
    // ciudad, no Lima (5-dic). Solo con algo corto que no sea una dirección («san isidro av arequipa 2500» sigue siendo Lima).
    if (!nombroOtra) {
      const restoL = resto.replace(/\b(de|del|en|soy|desde|la|el|provincia|departamento|region|ciudad|peru)\b/g, " ").replace(/\s+/g, " ").trim();
      if (restoL.length >= 4 && restoL.split(" ").length <= 3 && !/\d/.test(restoL) && !/\b(av|avenida|jr|jiron|calle|psje|pasaje|mz|lt|lote|urb|cerca|frente|altura|espalda|costado)\b/.test(restoL)) {
        const r2: any = coberturaEnvio(restoL, neg);
        if (r2?.tipo === "provincia") return { ...r2, dicho };
      }
    }
    if (nombroOtra) {
      // A la ciudad de esa provincia, con el distrito si es otro nombre (para no volver a calzar con Lima).
      const prov = enTitulo(nombroOtra.prov), dep = enTitulo(nombroOtra.dep);
      const r: any = coberturaEnvio(limpiaZona(prov) === limpiaZona(z.nombre) ? dep : prov, neg);
      if (r?.tipo === "provincia") return { ...r, dicho, lugar: limpiaZona(prov) === limpiaZona(z.nombre) ? dep : prov };
      if (r?.tipo !== "lima") return r;
    }
    if (z.cubro === false) return limaSinReparto(dicho, z.nombre, neg);
    return { tipo: "lima", dicho, distrito: z.nombre, entrega: entregaLima(neg, z) };
  }
  // Fuera de la lista de reparto: el padrón dice a qué provincia y departamento pertenece.
  let provs: { prov: string; dep: string }[] = [];
  try { provs = provinciasDeDistrito(dicho); } catch { provs = []; }
  // Un distrito de Lima o del Callao que el negocio no tiene en su lista de reparto = Lima sin reparto.
  const deLima = provs.find((p) => /^(lima|callao)$/i.test(limpiaZona(p.prov)));
  if (deLima && provs.every((p) => /^(lima|callao)$/i.test(limpiaZona(p.prov)))) return limaSinReparto(dicho, dicho, neg);
  const ags = (() => { try { return agenciasParaOfrecer(dicho); } catch { return [] as Agencia[]; } })();
  const deps = [...new Set(provs.map((p) => limpiaZona(p.dep)))];
  // (solo si hay oficinas en más de un sitio: «Barranca» existe en Lima y en Loreto, pero Shalom solo está en la de Lima)
  if (provs.length > 1 && deps.length > 1 && nombreDeVariasProvincias(dicho)) {
    return {
      tipo: "ambiguo", dicho, nota: `Hay varios lugares llamados «${dicho}»: pregúntale de qué departamento es.`,
      opciones: provs.slice(0, 5).map((p) => ({ provincia: p.prov, departamento: p.dep })),
    };
  }
  if (!provs.length && !ags.length) {
    return { tipo: "desconocido", dicho, nota: `No encuentro «${dicho}» en el Perú: pregúntale el distrito o la ciudad más cercana.` };
  }
  const prov = provs[0]?.prov ?? ags[0]?.p ?? dicho;
  const dep = provs[0]?.dep ?? ags[0]?.d ?? "";
  return {
    tipo: "provincia", dicho, lugar: dicho, provincia: prov, departamento: dep,
    entrega: entregaProvincia(neg, dicho), agencias_en_su_zona: (() => { try { return agencias(dicho).total_en_su_ciudad; } catch { return ags.filter(ofrecible).length; } })(),
  };
}
function limaSinReparto(dicho: string, distrito: string, neg: NegocioCtx): Cobertura {
  // Las agencias más cercanas a su distrito (Pucusana no tiene ninguna: salen Punta Hermosa, Lurín…, con los km).
  const cerca = agencias(distrito).sedes;
  return {
    tipo: "lima_sin_reparto", dicho, distrito,
    nota: "Es Lima pero el reparto a domicilio no llega ahí. No le prometas entrega en casa: ofrécele recoger en una agencia Shalom cercana (con adelanto) o una dirección de otro distrito donde sí llegue.",
    alternativa: { ...entregaProvincia(neg, distrito), sedes_cercanas: cerca },
  };
}

// ═════════════════════════════════════════════════════════════════
// 3) AGENCIAS — la regla de sedes que decidió Rodrigo (3-dic). Nunca una lista gigante:
//    1 sede → directo · 2 a 6 → todas · 7+ → preguntar por dónde vive y dar las 2 o 3 más cercanas
//    · si pide todas → lista de WhatsApp (hasta 10); si son más, primero el distrito.
// ═════════════════════════════════════════════════════════════════
export const MAX_SEDES_TODAS = 6;
export const MAX_LISTA_WHATSAPP = 10;
export const SEDES_CERCANAS = 3;
export type ModoSedes = "sin_agencia" | "una" | "todas" | "preguntar_zona" | "cercanas" | "lista" | "elegir_distrito";
export interface ResultadoAgencias {
  modo: ModoSedes; ciudad: string; total_en_su_ciudad: number;
  sedes: SedeIA[]; distritos?: { distrito: string; sedes: number }[]; nota: string;
}

export function agencias(ciudad: string, opts: { referencia?: string; distrito?: string; todas?: boolean } = {}): ResultadoAgencias {
  const c = String(ciudad ?? "").trim();
  // Una REGIÓN no es su ciudad: mezclaba las sedes de Pucallpa con las de Aguaytía (3 h de distancia) — 4-dic.
  if (esRegion(c)) {
    const cob: any = coberturaEnvio(c, { entregas: {} });
    return { modo: "preguntar_zona", ciudad: c, total_en_su_ciudad: 0, sedes: [], nota: `«${c}» es la región, no su ciudad. Pregúntale en qué ciudad está: ${(cob?.opciones ?? []).map((o: any) => o.usar).join(", ")}.` } as any;
  }
  // Las de TODA su ciudad (el distrito primero y el resto de la provincia por cercanía): «Trujillo» son 18 sedes,
  // no las 7 del distrito Trujillo; «Cusco» 12, no 2. Es lo que el cliente entiende por su ciudad.
  let suyas: Agencia[] = [];
  try { suyas = agenciasParaOfrecer(c).filter(ofrecible); } catch { suyas = []; }
  // 📍 El nombre es un DISTRITO sin oficina y lo que calzó fue OTRA cosa: una provincia que se llama igual («Chucuito»
  // → Desaguadero, 115 km; su distrito está a 12 km de Puno) o una oficina con un nombre parecido («Juli» → Juliaca).
  // Entonces mandan las más cercanas a SU distrito, con los km (4-dic, Probar de Rodrigo). Nunca se anotan solas.
  if (suyas.length && !opts.distrito && !opts.referencia) {
    const tc = limpiaZona(c);
    let provsD: { prov: string; dep: string }[] = [];
    try { provsD = provinciasDeDistrito(c); } catch { provsD = []; }
    const calzaDistrito = suyas.some((a) => limpiaZona(a.t) === tc);
    const calzaSuProvincia = suyas.some((a) => provsD.some((p) => limpiaZona(p.prov) === limpiaZona(a.p)));
    if (provsD.length && !calzaDistrito && !calzaSuProvincia) {
      let cerca: { prov: string; agencias: Agencia[] } | null = null;
      try { cerca = agenciasCercanasAlDistrito(c); } catch { cerca = null; }
      const p = (() => { try { return puntoDeDistrito(c, cerca?.prov); } catch { return null; } })();
      const lista = (cerca?.agencias ?? []).filter(ofrecible).slice(0, SEDES_CERCANAS)
        .map((a) => sedeIA(a, p && a.y != null && a.x != null ? kmEntre(p.y, p.x, a.y, a.x) : undefined));
      if (lista.length) {
        return {
          modo: "cercanas", ciudad: c, total_en_su_ciudad: 0, sedes: lista,
          nota: `En el distrito «${c}» no hay agencia Shalom. Estas son las más cercanas (con los km): ofrécelas sin esconder la distancia y que elija.`,
        };
      }
    }
  }
  // En Lima la «ciudad» son 175 sedes: si nombró su distrito («San Juan de Lurigancho»), las de ESE distrito (15).
  if (suyas.length > 30) {
    let estricto: Agencia[] = [];
    try { estricto = agenciasDeCiudad(c).filter(ofrecible); } catch { estricto = []; }
    if (estricto.length) suyas = estricto;
  }
  const total = suyas.length;
  const distritosDe = (ags: Agencia[]) => {
    const m = new Map<string, number>();
    for (const a of ags) m.set(a.t, (m.get(a.t) ?? 0) + 1);
    return [...m.entries()].map(([distrito, sedes]) => ({ distrito, sedes }));
  };

  // Sin oficina en su ciudad: las más cercanas aunque sean de otra provincia (con los km, para que lo sepa).
  if (!total) {
    let cerca: { agencias: Agencia[] } | null = null;
    try { cerca = agenciasCercanasAlDistrito(c); } catch { cerca = null; }
    const p = (() => { try { return puntoDeDistrito(c); } catch { return null; } })();
    const lista = (cerca?.agencias ?? []).filter(ofrecible).slice(0, SEDES_CERCANAS)
      .map((a) => sedeIA(a, p && a.y != null && a.x != null ? kmEntre(p.y, p.x, a.y, a.x) : undefined));
    return {
      modo: "sin_agencia", ciudad: c, total_en_su_ciudad: 0, sedes: lista,
      nota: lista.length
        ? `En «${c}» no hay agencia Shalom. Estas son las más cercanas (con los km): ofrécelas sin esconder la distancia.`
        : `No encuentro agencias para «${c}». Pregúntale una ciudad cercana donde pueda recoger.`,
    };
  }

  // Dijo su distrito: las de ese distrito (acotadas a su provincia).
  let base = suyas;
  if (opts.distrito) {
    let delDistrito: Agencia[] = [];
    try { delDistrito = agenciasDeDistritoEn(opts.distrito, c); } catch { delDistrito = []; }
    if (delDistrito.length) base = delDistrito;
    else {
      // Su distrito no tiene oficina («Florencia de Mora», Trujillo): las más cercanas a ESE distrito, con los km.
      // (4-dic, Probar de Rodrigo: sin esto la IA inventó «📍 Florencia de Mora — Av. América Sur».)
      const punto = (() => { try { return puntoDeDistrito(opts.distrito!, suyas[0]?.p) ?? puntoDeDistrito(opts.distrito!); } catch { return null; } })();
      if (punto) {
        const orden = porCercania(suyas, punto.y, punto.x).slice(0, SEDES_CERCANAS);
        return {
          modo: "cercanas", ciudad: c, total_en_su_ciudad: total,
          sedes: orden.map((x) => sedeIA(x, x.y != null && x.x != null ? kmEntre(punto.y, punto.x, x.y, x.x) : undefined)),
          nota: `En ${opts.distrito} no hay sede de Shalom. Estas son las más cercanas (con los km): ofrécelas tal cual, sin esconder la distancia, y que elija.`,
        };
      }
    }
  }

  // Dio una referencia (avenida, mercado, colegio) o un distrito: las más cercanas a ese punto.
  let refNoUbicada = false;
  if (opts.referencia && base.length > MAX_SEDES_TODAS) {
    let a: Agencia | null = null;
    try { a = agenciaPorReferencia(opts.referencia, c); } catch { a = null; }
    const punto = a?.y != null && a?.x != null ? { y: a.y, x: a.x }
      : (() => { try { return puntoDeDistrito(opts.referencia!, suyas[0]?.p); } catch { return null; } })();
    if (punto) {
      const orden = porCercania(base, punto.y, punto.x).slice(0, SEDES_CERCANAS);
      return {
        modo: "cercanas", ciudad: c, total_en_su_ciudad: total,
        sedes: orden.map((x) => sedeIA(x, x.y != null && x.x != null ? kmEntre(punto.y, punto.x, x.y, x.x) : undefined)),
        nota: "Las más cercanas a lo que te dijo: recomiéndale la primera y que elija.",
      };
    }
    refNoUbicada = true;
  }

  if (base.length === 1) return { modo: "una", ciudad: c, total_en_su_ciudad: total, sedes: [sedeIA(base[0])], nota: "Es su sede: díselo directo, con la dirección y la referencia." };
  if (base.length <= MAX_SEDES_TODAS) return { modo: "todas", ciudad: c, total_en_su_ciudad: total, sedes: base.map((a) => sedeIA(a)), nota: "Muéstrale todas, una línea cada una, y que elija." };

  // Pidió verlas todas: lista de WhatsApp (hasta 10). Si son más, primero el distrito.
  if (opts.todas) {
    if (base.length <= MAX_LISTA_WHATSAPP) {
      return { modo: "lista", ciudad: c, total_en_su_ciudad: total, sedes: base.map((a) => sedeIA(a)), nota: "Mándaselas como lista de WhatsApp para que elija tocando una." };
    }
    return {
      modo: "elegir_distrito", ciudad: c, total_en_su_ciudad: total, sedes: [], distritos: distritosDe(base),
      nota: `Son ${base.length} sedes: que primero elija su distrito (lista de WhatsApp) y luego le muestras las de ese distrito.`,
    };
  }
  return {
    modo: "preguntar_zona", ciudad: c, total_en_su_ciudad: total, sedes: [], distritos: distritosDe(base),
    nota: refNoUbicada
      ? `No ubiqué «${opts.referencia}» en el mapa. Hay ${base.length} sedes: pregúntale su distrito (estos son los que tienen sede) o una avenida conocida, y le das las más cercanas.`
      : `Son muchas sedes: no se las listes ni le digas cuántas son. Pregúntale en qué distrito vive o cerca de qué avenida, mercado o colegio, y le das las más cercanas.`,
  };
}

// ═════════════════════════════════════════════════════════════════
// 4) CALCULAR TOTAL — cuánto paga por N unidades con las opciones REALES (la combinación más barata que da justo
//    esas unidades), y qué es adelanto y qué saldo si es provincia. «Quiero 3» con 1 y pack x2 → pack x2 + 1.
// ═════════════════════════════════════════════════════════════════
export function calcularTotal(
  p: ProductoCtx, cantidad: number, opts: { zona?: "lima" | "provincia"; adelanto?: number; oferta?: OfertaCtx | null } = {},
) {
  const n = Math.floor(Number(cantidad));
  if (!(n >= 1) || n > 50) return { ok: false as const, motivo: "cantidad_invalida", nota: "Pregúntale cuántas quiere." };
  const ops = (p.versiones ?? []).filter((v) => v.activo !== false && v.precio != null).map((v) => ({
    id: v.id, nombre: v.nombre, unidades: Math.max(1, Number(v.cantidad) || 1),
    precio: opts.oferta && opts.oferta.opcion_id === v.id && Number.isFinite(Number(opts.oferta.precio)) ? Number(opts.oferta.precio) : Number(v.precio),
  }));
  if (!ops.length) return { ok: false as const, motivo: "sin_precios", nota: "El producto no tiene precios cargados: pásalo a una persona." };
  // Mochila exacta: el precio más bajo para justo n unidades.
  const mejor: ({ costo: number; uso: number[] } | null)[] = Array(n + 1).fill(null);
  mejor[0] = { costo: 0, uso: ops.map(() => 0) };
  for (let u = 1; u <= n; u++) {
    for (let i = 0; i < ops.length; i++) {
      const prev = u - ops[i].unidades;
      if (prev < 0 || !mejor[prev]) continue;
      const costo = mejor[prev]!.costo + ops[i].precio;
      if (!mejor[u] || costo < mejor[u]!.costo - 1e-9) {
        const uso = [...mejor[prev]!.uso]; uso[i]++;
        mejor[u] = { costo, uso };
      }
    }
  }
  const m = mejor[n];
  if (!m) {
    return { ok: false as const, motivo: "no_se_arma", nota: `Con las opciones que hay no se arman justo ${n} unidades: ofrécele la cantidad más cercana.` };
  }
  const total = Math.round(m.costo * 100) / 100;
  const adelanto = opts.zona === "provincia" ? Math.min(total, Math.max(0, Number(opts.adelanto) || 0)) : 0;
  return {
    ok: true as const, cantidad: n,
    combinacion: ops.map((o, i) => ({ opcion_id: o.id, opcion: o.nombre, veces: m.uso[i], precio: o.precio })).filter((x) => x.veces > 0),
    total, precio_por_unidad: Math.round((total / n) * 100) / 100,
    ...(opts.zona === "provincia" ? {
      adelanto, saldo: Math.round((total - adelanto) * 100) / 100,
      // Explícito: con solo el número, la IA rellenaba «el resto lo pagas al retirar en la agencia» (piloto 3-dic).
      como_paga: `ahora un adelanto de S/ ${adelanto}; el saldo de S/ ${Math.round((total - adelanto) * 100) / 100} lo paga por el chat cuando el pedido ya llegó a la agencia, y recién ahí recibe la clave (en la agencia solo recoge: no le digas «ahí no pagas nada»; si pregunta, «el resto me lo pagas por acá cuando llegue y te paso tu clave»)`,
    } : {}),
    ...(opts.zona === "lima" ? { paga_al_recibir: total } : {}),
  };
}

// ═════════════════════════════════════════════════════════════════
// 5) LA SEDE QUE ELIGIÓ — de la MISMA lista que se le muestra (agenciasParaOfrecer de su ciudad), por nombre o dirección.
//    (4-dic, Probar de Rodrigo: «HUANCAVELICA JR. OROPEZA (POR DEFINIR)» — la IA escribía el nombre sin el paréntesis
//    y `agenciaExacta` veía «Huancavelica» en las dos oficinas → «hay 2 que calzan»; por la dirección, «no está en la
//    lista». Eligió la 2 seis veces y nunca se le anotó.) Devuelve null si no hay UNA sola que calce.
// ═════════════════════════════════════════════════════════════════
export function sedeDeLaLista(dicho: string, ciudad: string): Agencia | null {
  const sinRelleno = (s: string) => limpiaZona(s).replace(/\b(por definir|nuevo|nueva)\b/g, " ").replace(/\s+/g, " ").trim();
  const t = sinRelleno(dicho);
  if (t.length < 3 || !ciudad) return null;
  // La MISMA lista que se le muestra (4-dic: con la ciudad «Chucuito» buscaba en la provincia homónima y anotó
  // DESAGUADERO cuando tocó ALTO PUNO, de Puno).
  const lista = listaDeSedes(ciudad).ags;
  const una = (xs: Agencia[]) => (xs.length === 1 ? xs[0] : null);
  // 1) el nombre tal cual (sin «(POR DEFINIR)»)
  const porNombre = una(lista.filter((a) => sinRelleno(a.l) === t));
  if (porNombre) return porNombre;
  // 2) la dirección: la que dijo está dentro de la de la oficina (o al revés), con algo de largo para no calzar «av»
  const porDir = t.length >= 8 && /\d/.test(t) ? una(lista.filter((a) => { const d = sinRelleno(String(a.dir ?? "")); return !!d && (d.includes(t) || (d.length >= 8 && t.includes(d))); })) : null;
  if (porDir) return porDir;
  // 3) el nombre de la oficina dentro de lo que dijo: la de nombre más largo («huancavelica jr oropeza» gana a «huancavelica»)
  const dentro = lista.map((a) => ({ a, n: sinRelleno(a.l) })).filter((x) => x.n.length >= 4 && t.includes(x.n)).sort((x, y) => y.n.length - x.n.length);
  if (dentro.length && (dentro.length === 1 || dentro[0].n.length > dentro[1].n.length)) return dentro[0].a;
  // 4) lo que dijo dentro del nombre de UNA sola oficina («oropeza»)
  return una(lista.filter((a) => sinRelleno(a.l).includes(t)));
}

// Las sedes que le corresponden a lo que dijo, como se las muestra la herramienta agencias: las de su ciudad o, si el
// nombre es un distrito sin oficina y lo que calza es OTRA cosa (provincia homónima, oficina de nombre parecido), las
// de su provincia ordenadas por cercanía a su distrito.
export function listaDeSedes(ciudad: string): { ags: Agencia[]; cercanas: boolean; prov?: string } {
  const c = String(ciudad ?? "").trim();
  if (!c) return { ags: [], cercanas: false };
  let suyas: Agencia[] = [];
  try { suyas = agenciasParaOfrecer(c).filter(ofrecible); } catch { suyas = []; }
  if (suyas.length > 30) { try { const e = agenciasDeCiudad(c).filter(ofrecible); if (e.length) suyas = e; } catch { /* sigue */ } }
  const tc = limpiaZona(c);
  let provsD: { prov: string; dep: string }[] = [];
  try { provsD = provinciasDeDistrito(c); } catch { provsD = []; }
  const calzaDistrito = suyas.some((a) => limpiaZona(a.t) === tc);
  const calzaSuProvincia = suyas.some((a) => provsD.some((p) => limpiaZona(p.prov) === limpiaZona(a.p)));
  if (!suyas.length || (provsD.length && !calzaDistrito && !calzaSuProvincia)) {
    let cerca: { prov: string; agencias: Agencia[] } | null = null;
    try { cerca = agenciasCercanasAlDistrito(c); } catch { cerca = null; }
    const ags = (cerca?.agencias ?? []).filter(ofrecible);
    if (ags.length) return { ags, cercanas: true, prov: cerca?.prov };
  }
  return { ags: suyas, cercanas: false };
}

// ¿Es el nombre de una REGIÓN con agencias en más de una provincia («Ucayali», «Loreto», «Junín»)?
export function esRegion(nombre: string): boolean {
  try { return esSoloDepartamento(nombre) && provinciasDeDepartamento(nombre).length > 1; } catch { return false; }
}
