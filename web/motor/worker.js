// Web Worker of the route planner. web/app.js starts it as a module worker.
// The worker loads the network files once and answers these messages:
// - {tipo: "plan", id, params}: the worker posts {id, respuesta}, or {id, error, estado} on a failure.
//   estado is 400 for bad parameters and 502 for a failed plan, as /api/plan answered.
// - {tipo: "tiempos", parada, tiempos}: the worker stores the waits of one stop in its live-wait cache.
//   tiempos is the list of arrivals that fetchTiempos returns on the main thread.
import { guardarEnCacheEsperas } from "./api.js";
import { ErrorPlan, planificarRuta, prepararDatos } from "./plan.js";
import { esperasPorLinea } from "./ranking.js";

export const FICHEROS = {
  paradas: "/data/paradas.json",
  red: "/data/red.json",
  dias: "/data/dias.json",
  shapes: "/data/shapes.json",
  frecuencias: "/data/frecuencias.json",
};
const NECESARIOS = ["paradas", "red", "dias"];

let promesaDatos = null;

// Returns the JSON content of a file, or null when the file does not load.
async function leerJson(url) {
  try {
    const respuesta = await fetch(url);
    return respuesta.ok ? await respuesta.json() : null;
  } catch {
    return null;
  }
}

// Returns the prepared network. The files load once.
// When a necessary file does not load, the next call loads the files again.
export function cargarDatos() {
  if (!promesaDatos) {
    const promesa = Promise.all(Object.entries(FICHEROS).map(async ([clave, url]) => [clave, await leerJson(url)]))
      .then((pares) => {
        const ficheros = Object.fromEntries(pares);
        if (NECESARIOS.some((clave) => ficheros[clave] === null) && promesaDatos === promesa) promesaDatos = null;
        return prepararDatos(ficheros);
      });
    promesaDatos = promesa;
  }
  return promesaDatos;
}

// Forgets the loaded network (for the tests).
export function olvidarDatos() {
  promesaDatos = null;
}

// Answers one message. Returns the reply to post, or null when there is no reply.
export async function atender(mensaje) {
  if (mensaje?.tipo === "tiempos") {
    try {
      guardarEnCacheEsperas(mensaje.parada, esperasPorLinea(mensaje.tiempos));
    } catch {
      // The worker ignores arrivals it cannot read.
    }
    return null;
  }
  if (mensaje?.tipo !== "plan") return null;
  try {
    return { id: mensaje.id, respuesta: await planificarRuta(mensaje.params ?? {}, await cargarDatos()) };
  } catch (error) {
    const estado = error instanceof ErrorPlan ? error.estado : 500;
    return { id: mensaje.id, error: String(error?.message ?? error), estado };
  }
}

self.addEventListener("message", async (evento) => {
  const respuesta = await atender(evento.data);
  if (respuesta) self.postMessage(respuesta);
});

cargarDatos();
