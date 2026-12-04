// Port of the bus API client (badabus/bus_data_api.py) and of the live waits of badabus/server.py.
// The browser asks the bus API directly. The API base comes from /data/config.json.
// Each function that makes a request takes the options { pedir, reloj }:
// - pedir(url) returns a Promise of the response text. It rejects on a network or HTTP error.
// - reloj() returns the time in milliseconds.
// Data types: as in ranking.js. esperas is Map {stop: Map {line: minutes}}.
import { compararTexto } from "./planner.js";
import { enteroPy, esperasPorLinea, paradasAmbiguas, recortarPy, textoPy, verdadPy } from "./ranking.js";

export const URL_CONFIG = "/data/config.json";
export const TIEMPO_LIMITE_MS = 10000;
export const CONSULTAS_A_LA_VEZ = 8;
export const MAX_INICIALES_EN_VIVO = 6;
export const MAX_CONSULTAS_EN_VIVO = 8;
export const MAX_PASADAS_EN_VIVO = 3;
export const CACHE_ESPERAS_SEG = 30;

// The characters that encodeURIComponent leaves alone and quote_plus encodes in Python.
const RESERVADOS_PY = /[!'()*]/g;
const PARADA_VALIDA = /^[0-9]+$/;

let promesaConfig = null;
// Map {stop: {guardado, expira, esperas}}. The times are in milliseconds of reloj().
const cacheEsperas = new Map();

// Does a GET and returns the response text. Rejects on a network error, an HTTP error or a timeout.
export async function pedirTexto(url) {
  const respuesta = await fetch(url, { signal: AbortSignal.timeout(TIEMPO_LIMITE_MS) });
  if (!respuesta.ok) throw new Error(`HTTP ${respuesta.status} for ${url}`);
  return respuesta.text();
}

// Returns the current time in milliseconds.
export function relojPorDefecto() {
  return performance.now();
}

// Returns a number as str() does in Python for a float, in the range of coordinates.
export function numeroPy(valor) {
  if (typeof valor !== "number") return textoPy(valor);
  if (Object.is(valor, -0)) return "-0.0";
  if (Number.isInteger(valor) && Math.abs(valor) < 1e16) return `${valor}.0`;
  return String(valor);
}

// Encodes one value as quote_plus does in Python.
function codificarValor(valor) {
  return encodeURIComponent(textoPy(valor))
    .replace(RESERVADOS_PY, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%20/g, "+");
}

// Encodes a query string as urlencode() does in Python. The keys keep their order.
// A number is written as String() does. A value that is a float in Python goes through numeroPy first.
export function codificarConsulta(parametros) {
  return Object.entries(parametros)
    .map(([clave, valor]) => `${codificarValor(clave)}=${codificarValor(valor)}`)
    .join("&");
}

// Returns the config of the deploy: { api_base, dia_linea_id }. The first success is kept.
export function cargarConfig({ pedir = pedirTexto } = {}) {
  if (!promesaConfig) {
    promesaConfig = pedir(URL_CONFIG).then(JSON.parse);
    promesaConfig.catch(() => {
      promesaConfig = null;
    });
  }
  return promesaConfig;
}

// Forgets the config (for the tests).
export function limpiarConfig() {
  promesaConfig = null;
}

// Returns true if the value is a JSON object, as a dict in Python.
function esObjeto(valor) {
  return valor !== null && typeof valor === "object" && !Array.isArray(valor);
}

// Asks the bus API and returns the response object. Throws if `ok` is false.
async function pedirApi(action, parametros, pedir) {
  const config = await cargarConfig({ pedir });
  const consulta = codificarConsulta({ action, ...parametros });
  const respuesta = JSON.parse(await pedir(`${config.api_base}?${consulta}`));
  if (!esObjeto(respuesta)) throw new TypeError(`the API returned no object for action=${action}`);
  if (!verdadPy(respuesta.ok)) throw new Error(`the API answered ok=false for action=${action}`);
  return respuesta;
}

// Asks the bus API and returns the `data` array. Throws if `ok` or `data` is missing.
export async function fetchJson(action, parametros = {}, { pedir = pedirTexto } = {}) {
  const respuesta = await pedirApi(action, parametros, pedir);
  if (!Object.hasOwn(respuesta, "data")) throw new Error(`the API returned no 'data' for action=${action}`);
  return respuesta.data;
}

// Converts a distance text to metres: "21795m" gives 21795. Returns null if it is not a number.
export function metrosDe(distancia) {
  return enteroPy(recortarPy(textoPy(distancia).replace(/m+$/, "")));
}

// Converts the rows of action=tiempos to {linea, metros, tiempo}. Throws if a row has no linea or no distancia.
export function parseTiempos(data) {
  return data.map((fila) => {
    if (!esObjeto(fila)) throw new TypeError("an arrivals row is not an object");
    for (const campo of ["linea", "distancia", "tiempo"]) {
      if (!Object.hasOwn(fila, campo)) throw new Error(`an arrivals row has no '${campo}'`);
    }
    return { linea: fila.linea, metros: metrosDe(fila.distancia), tiempo: fila.tiempo };
  });
}

// Stores the waits of one stop in the cache.
export function guardarEnCacheEsperas(parada, esperasLinea, { reloj = relojPorDefecto } = {}) {
  const guardado = reloj();
  cacheEsperas.set(String(parada), {
    guardado,
    expira: guardado + CACHE_ESPERAS_SEG * 1000,
    esperas: new Map(esperasLinea),
  });
}

// Forgets the cached waits (for the tests).
export function limpiarCacheEsperas() {
  cacheEsperas.clear();
}

// Returns the arrivals of one stop as [{linea, metros, tiempo}] and stores its waits in the cache.
// Throws if the stop id is not ASCII digits, before any request.
export async function fetchTiempos(paradaId, { pedir = pedirTexto, reloj = relojPorDefecto } = {}) {
  const parada = String(paradaId);
  if (!PARADA_VALIDA.test(parada)) throw new Error(`invalid stop id: ${parada}`);
  const tiempos = parseTiempos(await fetchJson("tiempos", { parada }, { pedir }));
  guardarEnCacheEsperas(parada, esperasPorLinea(tiempos), { reloj });
  return tiempos;
}

// Returns [current day type, label] from the connections endpoint of one line.
export async function fetchDia(lineaId, { pedir = pedirTexto } = {}) {
  const respuesta = await pedirApi("correspondencias", { linea: lineaId }, pedir);
  return [
    Object.hasOwn(respuesta, "current_tipo_dia") ? respuesta.current_tipo_dia : "",
    Object.hasOwn(respuesta, "etiqueta_dia") ? respuesta.etiqueta_dia : "",
  ];
}

// Returns the furthest boarding stop of each first-leg line in `rutas`, as a Set.
// The lines with the shortest walk from the origin go first. `limite` caps the number of stops.
export function paradasRepresentativas(rutas, red, andandoOrigen = null, limite = null) {
  const porLinea = new Map();
  for (const ruta of rutas) {
    if (!ruta.length) continue;
    const { linea, subir } = ruta[0];
    if (!porLinea.has(linea)) porLinea.set(linea, new Set());
    porLinea.get(linea).add(subir);
  }
  const caminata = andandoOrigen || new Map();
  const andando = (p) => (caminata.has(p) ? caminata.get(p) : 0.0);
  const clave = ([linea, paradas]) => [Math.min(...[...paradas].map(andando)), linea];
  const lineasOrdenadas = [...porLinea].map((item) => [clave(item), item]);
  lineasOrdenadas.sort(([a], [b]) => a[0] - b[0] || compararTexto(a[1], b[1]));

  const elegidas = new Set();
  for (const [, [linea, paradasSubida]] of lineasOrdenadas) {
    if (limite !== null && elegidas.size >= limite) break;
    const seq = Object.hasOwn(red, linea) && verdadPy(red[linea]) ? red[linea] : [];
    const ambiguas = paradasAmbiguas(seq);
    const pos = new Map();
    seq.forEach((parada, i) => {
      if (!pos.has(parada)) pos.set(parada, i);
    });
    const posicion = (p) => (pos.has(p) ? pos.get(p) : -1);
    const libres = [...paradasSubida].filter((p) => !ambiguas.has(p));
    const candidatas = libres.length ? libres : [...paradasSubida];
    let mejor = candidatas[0];
    for (const p of candidatas) {
      if (posicion(p) > posicion(mejor)) mejor = p;
    }
    elegidas.add(mejor);
  }
  return elegidas;
}

// Runs `tarea` on each item, with at most `limite` tasks at a time. The results keep the order of the items.
async function enParalelo(items, limite, tarea) {
  const resultados = new Array(items.length);
  let siguiente = 0;
  async function trabajador() {
    while (siguiente < items.length) {
      const i = siguiente;
      siguiente += 1;
      resultados[i] = await tarea(items[i]);
    }
  }
  const trabajadores = [];
  for (let k = 0; k < Math.min(limite, items.length); k++) trabajadores.push(trabajador());
  await Promise.all(trabajadores);
  return resultados;
}

// Returns the minutes to the next bus of each line, per stop: Map {stop: Map {line: minutes}}.
// A cached entry is younger than CACHE_ESPERAS_SEG. Its waits lose the elapsed minutes, with a floor of 0.
// A stop that fails is left out. The other stops still come back.
export async function esperasEnVivo(paradas, { pedir = pedirTexto, reloj = relojPorDefecto } = {}) {
  const salida = new Map();
  const faltan = [];
  const ahora = reloj();
  for (const parada of paradas) {
    const entrada = cacheEsperas.get(parada);
    if (entrada && ahora < entrada.expira) {
      const transcurrido = (ahora - entrada.guardado) / 1000 / 60.0;
      const esperas = new Map();
      for (const [linea, espera] of entrada.esperas) esperas.set(linea, Math.max(0.0, espera - transcurrido));
      salida.set(parada, esperas);
    } else {
      faltan.push(parada);
    }
  }
  if (!faltan.length) return salida;

  const consultar = async (parada) => {
    try {
      return esperasPorLinea(parseTiempos(await fetchJson("tiempos", { parada }, { pedir })));
    } catch {
      return null;
    }
  };
  const nuevas = await enParalelo(faltan, CONSULTAS_A_LA_VEZ, consultar);
  const guardado = reloj();
  faltan.forEach((parada, i) => {
    if (nuevas[i] === null) return;
    cacheEsperas.set(parada, { guardado, expira: guardado + CACHE_ESPERAS_SEG * 1000, esperas: nuevas[i] });
    salida.set(parada, new Map(nuevas[i]));
  });
  return salida;
}

// Asks the live waits for the routes and scores them, in passes.
// Pass 1 asks one boarding stop per first-leg line. Each later pass asks the boarding and transfer stops
// of the chosen routes that are not asked yet. The passes stop at MAX_PASADAS_EN_VIVO or MAX_CONSULTAS_EN_VIVO.
// `puntuar(rutas, esperas)` returns the chosen routes, each with `tramos`.
// Returns { elegidas, esperas, consultadas }.
export async function refinarEnVivo(rutas, red, andandoOrigen, puntuar, opciones = {}) {
  const iniciales = paradasRepresentativas(rutas, red, andandoOrigen, MAX_INICIALES_EN_VIVO);
  const consultadas = new Set(iniciales);
  const esperas = await esperasEnVivo(iniciales, opciones);
  let elegidas = puntuar(rutas, esperas);
  for (let pasada = 0; pasada < MAX_PASADAS_EN_VIVO; pasada++) {
    const faltan = new Set();
    for (const ruta of elegidas) {
      for (const tramo of ruta.tramos) {
        if (!consultadas.has(tramo.subir)) faltan.add(tramo.subir);
      }
    }
    if (!faltan.size) break;
    const cupo = Math.max(0, MAX_CONSULTAS_EN_VIVO - consultadas.size);
    const pedir = cupo < faltan.size ? [...faltan].sort(compararTexto).slice(0, cupo) : [...faltan];
    if (!pedir.length) break;
    for (const parada of pedir) consultadas.add(parada);
    for (const [parada, esperasParada] of await esperasEnVivo(pedir, opciones)) esperas.set(parada, esperasParada);
    elegidas = puntuar(rutas, esperas);
  }
  return { elegidas, esperas, consultadas };
}
