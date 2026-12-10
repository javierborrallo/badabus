// Runs the JS engine for the parity tests.
// Reads a JSON list of calls {fn, args} from stdin and writes a JSON list of results to stdout.
// Encoding of the values that JSON does not have, in both directions:
// - {"__mapa__": [[key, value], ...]} is a Map.
// - {"__conjunto__": [value, ...]} is a Set.
// - {"__reales__": [[line, a, b, km], ...]} is the Map of ranking.distanciasPorTramo.
// - "__inf__" is Infinity. "__nan__" is NaN.
// plan.planificar_ruta gets the data files, the day type (null: the calendar), the local time and a fake network.
// It returns [HTTP status, body or null, urls asked sorted].
// The functions of api.js, dia.js and geocoder.js get a fake network as the last argument: {url: body}.
// A body of null is a network failure. Those calls return [result, urls asked], without the config url.
import { readFileSync } from "node:fs";
import * as api from "../web/motor/api.js";
import * as dia from "../web/motor/dia.js";
import * as frecuencias from "../web/motor/frecuencias.js";
import * as geocoder from "../web/motor/geocoder.js";
import * as plan from "../web/motor/plan.js";
import * as planner from "../web/motor/planner.js";
import * as ranking from "../web/motor/ranking.js";

function revivir(clave, valor) {
  if (valor === "__inf__") return Infinity;
  if (valor === "__nan__") return NaN;
  if (valor === null || typeof valor !== "object" || Array.isArray(valor)) return valor;
  const claves = Object.keys(valor);
  if (claves.length !== 1) return valor;
  if (claves[0] === "__mapa__") return new Map(valor.__mapa__);
  if (claves[0] === "__reales__") {
    return new Map(valor.__reales__.map(([linea, a, b, km]) => [ranking.claveTramo(linea, a, b), km]));
  }
  return valor;
}

function codificar(clave, valor) {
  if (valor === Infinity) return "__inf__";
  if (Number.isNaN(valor)) return "__nan__";
  if (valor instanceof Map) return { __mapa__: [...valor] };
  if (valor instanceof Set) return { __conjunto__: [...valor] };
  return valor;
}

// Returns the Map of distanciasPorTramo as [[line, a, b, km]], sorted by line, a and b.
function distanciasPorTramo(...args) {
  const filas = [...ranking.distanciasPorTramo(...args)].map(([clave, km]) => [...clave.split("\u0000"), km]);
  const comparar = (x, y) =>
    planner.compararTexto(x[0], y[0]) || planner.compararTexto(x[1], y[1]) || planner.compararTexto(x[2], y[2]);
  return filas.sort(comparar);
}

// Calls enServicio and intervaloMin for each line, day type and minute, in that order.
function barrido(lineas, nombres, tipos, minutosDelDia) {
  const filas = [];
  for (const linea of nombres) {
    for (const tipo of tipos) {
      for (const m of minutosDelDia) {
        filas.push([frecuencias.enServicio(lineas, linea, tipo, m), frecuencias.intervaloMin(lineas, linea, tipo, m)]);
      }
    }
  }
  return filas;
}

const CAMPOS = ["total", "comparable", "viaje", "espera", "tope", "andando", "transbordo", "aviso", "ruta"];

// Runs a filter of ranking on scored routes given as lists of fields, in the order of Puntuada.
function filtro(fn) {
  return (filas) =>
    fn(filas.map((fila) => Object.fromEntries(CAMPOS.map((c, i) => [c, fila[i]])))).map((p) => CAMPOS.map((c) => p[c]));
}

// Returns a fake pedir() that answers from the map, and the list of the urls it receives.
function respondedor(mapaUrls) {
  const pedidas = [];
  const pedir = async (url) => {
    pedidas.push(url);
    if (!Object.hasOwn(mapaUrls, url)) throw new Error(`unexpected url: ${url}`);
    if (mapaUrls[url] === null) throw new Error("fake network failure");
    return mapaUrls[url];
  };
  return { pedir, pedidas };
}

// Runs fn(...args, {pedir}) on the fake network given as the last argument.
function conRed(fn) {
  return async (...args) => {
    api.limpiarConfig();
    api.limpiarCacheEsperas();
    const { pedir, pedidas } = respondedor(args.at(-1));
    const resultado = await fn(...args.slice(0, -1), { pedir });
    return [resultado, pedidas.filter((url) => url !== api.URL_CONFIG)];
  };
}

// Returns null instead of an exception, as the Python wrapper does.
function sinExcepcion(fn) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch {
      return null;
    }
  };
}

// Returns the waits sorted by stop and the urls sorted, as the Python wrapper does.
async function esperasEnVivo(paradas, mapaUrls) {
  const [esperas, pedidas] = await conRed((ps, opciones) => api.esperasEnVivo(new Set(ps), opciones))(paradas, mapaUrls);
  api.limpiarCacheEsperas();
  const ordenadas = new Map([...esperas].sort(([a], [b]) => planner.compararTexto(a, b)));
  return [ordenadas, pedidas.sort(planner.compararTexto)];
}

// Runs planificarRuta on the given files, as the /api/plan handler of badabus/server.py.
async function planificarRuta(params, ficheros, tipo, hora, mapaUrls) {
  api.limpiarCacheEsperas();
  const ahora = new Date(hora);
  const tipoDia = async () => ({ tipo_dia: tipo ?? dia.tipoDiaLocal(ahora), etiqueta: "" });
  const [salida, pedidas] = await conRed(async (opciones) => {
    try {
      return [200, await plan.planificarRuta(params, plan.prepararDatos(ficheros), { ...opciones, ahora, tipoDia })];
    } catch (error) {
      if (!(error instanceof plan.ErrorPlan)) throw error;
      return [error.estado, null];
    }
  })(mapaUrls);
  api.limpiarCacheEsperas();
  return [...salida, pedidas.sort(planner.compararTexto)];
}

const FUNCIONES = {
  "plan.planificar_ruta": planificarRuta,
  "api.tiempos": conRed(sinExcepcion(api.fetchTiempos)),
  "api.fetch_dia": conRed(sinExcepcion(api.fetchDia)),
  "api.metros_de": (valores) => valores.map(api.metrosDe),
  "api.paradas_representativas": api.paradasRepresentativas,
  "api.esperas_en_vivo": esperasEnVivo,
  "dia.tipo_dia_local": (texto) => dia.tipoDiaLocal(new Date(`${texto}T12:00:00`)),
  "geocoder.buscar": conRed(geocoder.buscar),
  "geocoder.direccion": conRed(geocoder.direccion),
  planificar: planner.planificar,
  planificar_muchos: planner.planificarMuchos,
  tramo_en_secuencia: planner.tramoEnSecuencia,
  "frecuencias.cargar_datos": frecuencias.lineasDeDatos,
  "frecuencias.en_servicio": frecuencias.enServicio,
  "frecuencias.intervalo_min": frecuencias.intervaloMin,
  "frecuencias._minutos": frecuencias.minutos,
  "frecuencias._intervalo_de_tramo": frecuencias.intervaloDeTramo,
  "frecuencias._hueco_entre_salidas": frecuencias.huecoEntreSalidas,
  "frecuencias.barrido": barrido,
  "ranking.distancia_km": ranking.distanciaKm,
  "ranking._puntos": ranking.puntos,
  "ranking._pasos_en_trazado": ranking.pasosEnTrazado,
  "ranking.distancias_por_tramo": distanciasPorTramo,
  "ranking._km_tramo": ranking.kmTramo,
  "ranking._minutos_tramo": ranking.minutosTramo,
  "ranking.minutos_viaje": ranking.minutosViaje,
  "ranking.minutos_andando": ranking.minutosAndando,
  "ranking.km_entre_tramos": ranking.kmEntreTramos,
  "ranking.vecindad": ranking.vecindad,
  "ranking.paradas_cercanas": ranking.paradasCercanas,
  "ranking.codigo_linea": ranking.codigoLinea,
  "ranking.minutos_espera": ranking.minutosEspera,
  "ranking.esperas_por_linea": ranking.esperasPorLinea,
  "ranking._espera_en_transbordos": ranking.esperaEnTransbordos,
  "ranking.paradas_ambiguas": ranking.paradasAmbiguas,
  "ranking.pasadas_en_parada": ranking.pasadasEnParada,
  "ranking._resolver_espera": ranking.resolverEspera,
  "ranking.puntuar": ranking.puntuar,
  "ranking._fusionar_por_paradas": filtro(ranking.fusionarPorParadas),
  "ranking._sin_dominadas": filtro(ranking.sinDominadas),
  "ranking._sin_rodeos": filtro(ranking.sinRodeos),
  "ranking._una_por_combinacion": filtro(ranking.unaPorCombinacion),
  "ranking.redondear": (valores) => valores.map(ranking.redondear),
  "ranking.redondear2": (valores) => valores.map(ranking.redondear2),
};

const llamadas = JSON.parse(readFileSync(0, "utf8"), revivir);
const resultados = [];
for (const { fn, args } of llamadas) resultados.push(await FUNCIONES[fn](...args));
process.stdout.write(JSON.stringify(resultados, codificar));
