// Prueba las herramientas del nuevo bot vendedor SOLAS, sin IA ni base (etapa 2 del doc «Nuevo bot vendedor de Nodo»).
// Uso: deno run --allow-read --allow-net --allow-env scripts/vendedor/probar-herramientas.ts fixture.json
// fixture.json = {entregas, timezone, moneda, producto:{id,nombre,config,versiones[]}} de un bot (se arma con una consulta).
import { agencias, calcularTotal, coberturaEnvio, verProducto } from "../../supabase/functions/_shared/vendedor/herramientas.ts";
const fx = JSON.parse(await Deno.readTextFile(Deno.args[0]));
const neg = { entregas: fx.entregas, timezone: fx.timezone, moneda: fx.moneda };
const show = (t: string, x: unknown) => console.log(`\n=== ${t}\n${JSON.stringify(x)}`);
show("verProducto", verProducto(fx.producto, neg));
for (const l of ["Trujillo", "Shalom", "envios por shalom", "lima", "San Borja", "Pucusana", "Chulucanas", "Cusco", "callao", "Santa Rosa", "Juliaca", "xyzabc", "San Juan de Lurigancho"]) show("cobertura " + l, coberturaEnvio(l, neg));
show("agencias Trujillo", agencias("Trujillo"));
show("agencias Trujillo ref 'cerca al mall plaza'", agencias("Trujillo", { referencia: "cerca al mall plaza" }));
show("agencias Trujillo ref 'la esperanza'", agencias("Trujillo", { referencia: "la esperanza" }));
show("agencias Trujillo todas", agencias("Trujillo", { todas: true }));
show("agencias Arequipa distrito Cayma", agencias("Arequipa", { distrito: "Cayma" }));
show("agencias Chulucanas", agencias("Chulucanas"));
show("agencias Tacna todas", agencias("Tacna", { todas: true }));
show("agencias Jaen", agencias("Jaen"));
show("agencias Pucusana", agencias("Pucusana"));
for (const n of [1, 2, 3, 5]) show("total " + n + " provincia", calcularTotal(fx.producto, n, { zona: "provincia", adelanto: fx.entregas.adelanto_default }));
show("total 2 lima", calcularTotal(fx.producto, 2, { zona: "lima" }));
