// Port of badabus/dia.py. Resolves the current day type: LV, SAB or DOM.
import { cargarConfig, fetchDia, pedirTexto } from "./api.js";

// Day type by weekday, Monday first. It does not tell holidays apart.
export const TIPOS_SEMANA = ["LV", "LV", "LV", "LV", "LV", "SAB", "DOM"];

// {fecha, tipo_dia, etiqueta} of the last answer of the service, or null.
let cache = null;

// Returns the local date as YYYY-MM-DD.
export function fechaLocal(fecha) {
  const mes = String(fecha.getMonth() + 1).padStart(2, "0");
  const dia = String(fecha.getDate()).padStart(2, "0");
  return `${fecha.getFullYear()}-${mes}-${dia}`;
}

// Returns the day type from the local calendar, without a request. It does not tell holidays apart.
export function tipoDiaLocal(fecha = new Date()) {
  return TIPOS_SEMANA[(fecha.getDay() + 6) % 7];
}

// Returns {tipo_dia, etiqueta} from the service, which tells holidays apart.
// The answer is cached by local date. On a failure the function returns the calendar day type with
// an empty label, and does not cache it.
export async function tipoDiaActual({ pedir = pedirTexto, hoy = new Date() } = {}) {
  const clave = fechaLocal(hoy);
  if (cache && cache.fecha === clave) return { tipo_dia: cache.tipo_dia, etiqueta: cache.etiqueta };
  try {
    const config = await cargarConfig({ pedir });
    if (!config.dia_linea_id) throw new Error("the config has no dia_linea_id");
    const [tipo, etiqueta] = await fetchDia(config.dia_linea_id, { pedir });
    if (!tipo || typeof tipo !== "string") throw new Error("the API returned no current_tipo_dia");
    const etiquetaTexto = typeof etiqueta === "string" ? etiqueta : "";
    cache = { fecha: clave, tipo_dia: tipo, etiqueta: etiquetaTexto };
    return { tipo_dia: tipo, etiqueta: etiquetaTexto };
  } catch {
    return { tipo_dia: tipoDiaLocal(hoy), etiqueta: "" };
  }
}

// Forgets the cached day type (for the tests).
export function limpiarCache() {
  cache = null;
}
