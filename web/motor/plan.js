// Port of the /api/plan handler of badabus/server.py.
// prepararDatos(ficheros) prepares the network once. planificarRuta(params, datos) answers one query.
// params holds the query parameters as text: origen or origen_lat + origen_lon, and the same for destino.
// The answer is {rutas, aviso?, a_pie?}, as /api/plan returned it.
import { refinarEnVivo } from "./api.js";
import { tipoDiaActual } from "./dia.js";
import { lineasDeDatos } from "./frecuencias.js";
import { planificarMuchos } from "./planner.js";
import {
  FACTOR_CALLEJEO,
  LIMITE_RUTAS,
  decimalPy,
  distanciaKm,
  distanciasPorTramo,
  minutosAndando,
  paradasCercanas,
  paradasDeDatos,
  puntuar,
  redondear,
  vecindad,
  verdadPy,
} from "./ranking.js";

export const DISTANCIA_MISMO_SITIO_KM = 0.15;

const PARADA_VALIDA = /^[0-9]+$/;

// An error that the server answered with an HTTP status: 400 for bad parameters, 502 for a failed plan.
export class ErrorPlan extends Error {
  constructor(estado, mensaje) {
    super(mensaje);
    this.estado = estado;
  }
}

// Prepares the data files for planificarRuta. A file that did not load is null.
// paradas, red and dias are the content of their JSON files. shapes and frecuencias are optional.
export function prepararDatos({ paradas = null, red = null, dias = null, shapes = null, frecuencias = null }) {
  const datos = {
    paradas: Array.isArray(paradas) ? paradasDeDatos(paradas) : new Map(),
    red,
    dias,
    horarios: lineasDeDatos(frecuencias),
    vecinas: null,
    reales: null,
    errorReales: null,
  };
  if (datos.paradas.size === 0 || !red) return datos;
  datos.vecinas = Object.fromEntries(vecindad(datos.paradas));
  try {
    datos.reales = distanciasPorTramo(red, datos.paradas, verdadPy(shapes) ? shapes : {});
  } catch (error) {
    datos.errorReales = error;
  }
  return datos;
}

// Returns the text of one query parameter, or "" when it is not there.
function parametro(params, clave) {
  const valor = params[clave];
  return valor == null ? "" : String(valor);
}

// Returns [candidate stops, Map {stop: km walked}] for one endpoint. Throws ErrorPlan 400 on bad parameters.
function resolverExtremo(params, prefijo, paradas) {
  const ident = parametro(params, prefijo);
  let lat;
  let lon;
  if (ident) {
    if (!PARADA_VALIDA.test(ident)) throw new ErrorPlan(400, `${prefijo} must be a stop id`);
    const aqui = paradas.get(ident);
    if (aqui === undefined) return [[ident], new Map()];
    [lat, lon] = aqui;
  } else {
    const textoLat = parametro(params, `${prefijo}_lat`);
    const textoLon = parametro(params, `${prefijo}_lon`);
    if (!textoLat || !textoLon) throw new ErrorPlan(400, `${prefijo} is missing`);
    lat = decimalPy(textoLat);
    lon = decimalPy(textoLon);
    if (lat === null || lon === null) throw new ErrorPlan(400, `${prefijo} is not a number`);
  }
  const cercanas = paradasCercanas(lat, lon, paradas);
  return [cercanas.map(([parada]) => parada), new Map(cercanas)];
}

// Returns [lat, lon] of one endpoint, or null when it is not known.
function puntoDeExtremo(params, prefijo, paradas) {
  const ident = parametro(params, prefijo);
  if (ident) return paradas.get(ident) ?? null;
  const lat = decimalPy(parametro(params, `${prefijo}_lat`));
  const lon = decimalPy(parametro(params, `${prefijo}_lon`));
  return lat === null || lon === null ? null : [lat, lon];
}

// Returns the direct walk {minutos, metros} between two points.
function aPie(origen, destino) {
  const km = distanciaKm(origen, destino);
  return { minutos: redondear(minutosAndando(km)), metros: redondear(km * FACTOR_CALLEJEO * 1000) };
}

// Plans a trip and returns {rutas, aviso?, a_pie?}. Throws ErrorPlan.
// Options: pedir and reloj for api.js, ahora (a Date) for the timetables, tipoDia(opciones) for the day type.
export async function planificarRuta(params, datos, opciones = {}) {
  const { ahora = new Date(), tipoDia = tipoDiaActual, ...opcionesRed } = opciones;
  const { paradas } = datos;
  const [origenIds, andandoOrigen] = resolverExtremo(params, "origen", paradas);
  const [destinoIds, andandoDestino] = resolverExtremo(params, "destino", paradas);
  if (!origenIds.length || !destinoIds.length) {
    return { rutas: [], aviso: paradas.size ? "fuera de la red" : "sin datos de paradas" };
  }

  const origenId = parametro(params, "origen");
  const puntoO = puntoDeExtremo(params, "origen", paradas);
  const puntoD = puntoDeExtremo(params, "destino", paradas);
  let mismoSitio = Boolean(origenId) && origenId === parametro(params, "destino");
  if (!mismoSitio && puntoO && puntoD) mismoSitio = distanciaKm(puntoO, puntoD) < DISTANCIA_MISMO_SITIO_KM;
  if (mismoSitio) {
    const respuesta = { rutas: [], aviso: "ya_estas_ahi" };
    if (puntoO && puntoD) respuesta.a_pie = aPie(puntoO, puntoD);
    return respuesta;
  }

  const { red, dias } = datos;
  let rutas;
  let tipo;
  try {
    if (!red || !dias) throw new Error("the network data did not load");
    ({ tipo_dia: tipo } = await tipoDia(opcionesRed));
    const lista = Object.hasOwn(dias, tipo) ? dias[tipo] : null;
    const activas = verdadPy(lista) ? lista : new Set(Object.values(dias).flat());
    rutas = planificarMuchos(origenIds, destinoIds, red, activas, 2, datos.vecinas);
  } catch (error) {
    throw new ErrorPlan(502, `could not work out a route: ${error.message}`);
  }

  try {
    const ahoraMin = ahora.getHours() * 60 + ahora.getMinutes();
    const puntuarRutas = (candidatas, esperas) => {
      if (datos.errorReales) throw datos.errorReales;
      return puntuar(
        candidatas, red, paradas, esperas, andandoOrigen, andandoDestino, datos.horarios, tipo, ahoraMin, datos.reales,
      );
    };
    ({ elegidas: rutas } = await refinarEnVivo(rutas, red, andandoOrigen, puntuarRutas, opcionesRed));
  } catch {
    rutas = rutas.slice(0, LIMITE_RUTAS).map((ruta) => ({
      tramos: ruta,
      total_min: null,
      viaje_min: null,
      espera_min: null,
      espera_max_min: null,
      andando_min: null,
    }));
  }

  const respuesta = { rutas };
  if (puntoO && puntoD) respuesta.a_pie = aPie(puntoO, puntoD);
  return respuesta;
}
