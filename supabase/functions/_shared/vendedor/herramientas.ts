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
  agenciasParaOfrecer, kmEntre, porCercania,
} from "../shalom-agencias.ts";
import { provinciasDeDistrito } from "../distritos-peru.ts";
import { puntoDeDistrito } from "../distritos-geo.ts";
import { demoraProvincia, entregaHoy, esLimaGenerica, limpiaZona, matchZona, proximaEntrega, type Zona } from "../engine.ts";

// ── Lo que el motor ya tiene cargado ────────────────────────────────
export interface VersionProducto { id: string; nombre: string; precio: number | null; activo?: boolean; cantidad?: number | null }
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
export function verProducto(p: ProductoCtx, neg: NegocioCtx, oferta?: OfertaCtx | null) {
  const ia = p.config?.ia ?? {};
  const opciones = (p.versiones ?? []).filter((v) => v.activo !== false && v.precio != null)
    .map((v) => {
      const unidades = Math.max(1, Number(v.cantidad) || 1);
      const precio = Number(v.precio);
      const conOferta = oferta && oferta.opcion_id === v.id && Number.isFinite(Number(oferta.precio)) ? Number(oferta.precio) : null;
      return {
        id: v.id, nombre: v.nombre, precio, unidades,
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
  | { tipo: "ambiguo"; dicho: string; opciones: { provincia: string; departamento: string }[]; nota: string }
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
    recojo: "en la agencia solo recoge con su DNI y la clave; ahí no paga nada",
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
  const z = matchZona(zonas, dicho);
  if (z) {
    if (z.cubro === false) return limaSinReparto(dicho, z.nombre, neg);
    // «Santa Rosa», «San Miguel», «La Victoria»… también son distritos de provincia: que lo confirme.
    let otros: { prov: string; dep: string }[] = [];
    try { otros = provinciasDeDistrito(dicho).filter((p) => !/^(lima|callao)$/i.test(limpiaZona(p.prov))); } catch { otros = []; }
    return {
      tipo: "lima", dicho, distrito: z.nombre, entrega: entregaLima(neg, z),
      ...(otros.length ? { confirmar: `También hay «${dicho}» en ${otros.slice(0, 3).map((p) => `${p.prov} (${p.dep})`).join(", ")}: confírmale que es el de Lima antes de cerrar.` } : {}),
    };
  }
  // Fuera de la lista de reparto: el padrón dice a qué provincia y departamento pertenece.
  let provs: { prov: string; dep: string }[] = [];
  try { provs = provinciasDeDistrito(dicho); } catch { provs = []; }
  // Un distrito de Lima o del Callao que el negocio no tiene en su lista de reparto = Lima sin reparto.
  const deLima = provs.find((p) => /^(lima|callao)$/i.test(limpiaZona(p.prov)));
  if (deLima && provs.every((p) => /^(lima|callao)$/i.test(limpiaZona(p.prov)))) return limaSinReparto(dicho, dicho, neg);
  const ags = (() => { try { return agenciasParaOfrecer(dicho); } catch { return [] as Agencia[]; } })();
  const deps = [...new Set(provs.map((p) => limpiaZona(p.dep)))];
  if (provs.length > 1 && deps.length > 1) {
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
    entrega: entregaProvincia(neg, dicho), agencias_en_su_zona: ags.filter(ofrecible).length,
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
  // Las de TODA su ciudad (el distrito primero y el resto de la provincia por cercanía): «Trujillo» son 18 sedes,
  // no las 7 del distrito Trujillo; «Cusco» 12, no 2. Es lo que el cliente entiende por su ciudad.
  let suyas: Agencia[] = [];
  try { suyas = agenciasParaOfrecer(c).filter(ofrecible); } catch { suyas = []; }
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
      : `Hay ${base.length} sedes: no se las listes. Pregúntale en qué distrito vive o cerca de qué avenida, mercado o colegio, y le das las más cercanas.`,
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
      como_paga: `ahora un adelanto de S/ ${adelanto}; el saldo de S/ ${Math.round((total - adelanto) * 100) / 100} lo paga por el chat cuando el pedido ya llegó a la agencia, y recién ahí recibe la clave; en la agencia NO paga nada`,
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
  let lista: Agencia[] = [];
  try { lista = agenciasParaOfrecer(ciudad).filter(ofrecible); } catch { lista = []; }
  if (lista.length > 60) { try { lista = agenciasDeCiudad(ciudad).filter(ofrecible); } catch { /* sigue */ } }
  const una = (xs: Agencia[]) => (xs.length === 1 ? xs[0] : null);
  // 1) el nombre tal cual (sin «(POR DEFINIR)»)
  const porNombre = una(lista.filter((a) => sinRelleno(a.l) === t));
  if (porNombre) return porNombre;
  // 2) la dirección: la que dijo está dentro de la de la oficina (o al revés), con algo de largo para no calzar «av»
  const porDir = t.length >= 8 ? una(lista.filter((a) => { const d = sinRelleno(String(a.dir ?? "")); return !!d && (d.includes(t) || (d.length >= 8 && t.includes(d))); })) : null;
  if (porDir) return porDir;
  // 3) el nombre de la oficina dentro de lo que dijo: la de nombre más largo («huancavelica jr oropeza» gana a «huancavelica»)
  const dentro = lista.map((a) => ({ a, n: sinRelleno(a.l) })).filter((x) => x.n.length >= 4 && t.includes(x.n)).sort((x, y) => y.n.length - x.n.length);
  if (dentro.length && (dentro.length === 1 || dentro[0].n.length > dentro[1].n.length)) return dentro[0].a;
  // 4) lo que dijo dentro del nombre de UNA sola oficina («oropeza»)
  return una(lista.filter((a) => sinRelleno(a.l).includes(t)));
}
