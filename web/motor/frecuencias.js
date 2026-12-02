// Port of badabus/frecuencias.py to plain JavaScript, without dependencies.
// The functions return null when the timetable of a line is not on record.

// Returns true when the value is a JSON object (not an array, not null).
function esObjeto(valor) {
  return valor !== null && typeof valor === "object" && !Array.isArray(valor);
}

// Parses an integer as int() does in Python. Accepts ASCII digits only. Returns null on error.
function entero(texto) {
  const limpio = texto.trim();
  if (!/^[+-]?\d+(?:_\d+)*$/.test(limpio)) return null;
  return Number(limpio.replace(/_/g, ""));
}

// Returns the lines of the timetable file, or {} when the file content is not an object.
export function lineasDeDatos(datos) {
  if (!esObjeto(datos)) return {};
  return Object.hasOwn(datos, "lineas") ? datos.lineas : {};
}

// Converts "07:30" to 450. Returns null when the value is not a time.
export function minutos(hhmm) {
  const partes = String(hhmm).split(":");
  if (partes.length !== 2) return null;
  const h = entero(partes[0]);
  const m = entero(partes[1]);
  if (h === null || m === null) return null;
  return h * 60 + m;
}

// Returns the timetable of a line for a day type, or null.
function horarioDe(frecuencias, linea, tipoDia) {
  if (!esObjeto(frecuencias) || !Object.hasOwn(frecuencias, linea)) return null;
  const entrada = frecuencias[linea];
  if (!esObjeto(entrada) || !Object.hasOwn(entrada, tipoDia)) return null;
  return entrada[tipoDia];
}

// Returns true when the timetable is a non-empty object.
function horarioValido(horario) {
  return esObjeto(horario) && Object.keys(horario).length > 0;
}

// Returns whether the line runs at that minute of the day, or null when it is not on record.
export function enServicio(frecuencias, linea, tipoDia, ahoraMin) {
  const horario = horarioDe(frecuencias, linea, tipoDia);
  if (!horarioValido(horario)) return null;
  const desde = minutos(horario.desde);
  const hasta = minutos(horario.hasta);
  if (desde === null || hasta === null) return null;
  return desde <= ahoraMin && ahoraMin <= hasta;
}

// Returns the minutes between buses of the line at that minute of the day, or null.
// Order of precedence: time bands, then loose departures, then the fixed frequency.
// With several termini, the function returns the largest interval.
export function intervaloMin(frecuencias, linea, tipoDia, ahoraMin) {
  const horario = horarioDe(frecuencias, linea, tipoDia);
  if (!horarioValido(horario)) return null;

  const tramos = horario.tramos;
  if (esObjeto(tramos)) {
    const intervalos = Object.values(tramos)
      .map((lista) => intervaloDeTramo(lista, ahoraMin))
      .filter((i) => i !== null);
    if (intervalos.length > 0) return Math.max(...intervalos);
  }

  const salidas = horario.salidas;
  if (esObjeto(salidas)) {
    const huecos = Object.values(salidas)
      .map((lista) => huecoEntreSalidas(lista, ahoraMin))
      .filter((h) => h !== null);
    if (huecos.length > 0) return Math.max(...huecos);
  }

  const frecuencia = horario.frecuencia_min;
  if (typeof frecuencia === "number" || typeof frecuencia === "boolean") return Number(frecuencia);
  // With no time bands, the function returns the largest frequency of the list.
  if (Array.isArray(frecuencia) && frecuencia.length > 0) return Math.max(...frecuencia.map(Number));
  return null;
}

// Returns the interval of the time band that contains `ahoraMin`, or null.
export function intervaloDeTramo(tramos, ahoraMin) {
  if (!Array.isArray(tramos)) return null;
  for (const tramo of tramos) {
    if (!esObjeto(tramo)) continue;
    const desde = minutos(tramo.desde);
    const hasta = minutos(tramo.hasta);
    if (desde === null || hasta === null || !(desde <= ahoraMin && ahoraMin <= hasta)) continue;
    const lista = tramo.minutos;
    // N departures in one hour give one bus every 60 / N minutes.
    if (Array.isArray(lista) && lista.length > 0) return 60 / lista.length;
    if (Array.isArray(tramo.salidas)) return huecoEntreSalidas(tramo.salidas, ahoraMin);
  }
  return null;
}

// Returns the minutes between the two departures around `ahoraMin`.
// Outside the range of departures, returns the largest gap. Returns null with fewer than 2 departures.
export function huecoEntreSalidas(salidas, ahoraMin) {
  if (!Array.isArray(salidas)) return null;
  const horas = salidas
    .map(minutos)
    .filter((m) => m !== null)
    .sort((a, b) => a - b);
  if (horas.length < 2) return null;
  for (let k = 0; k + 1 < horas.length; k++) {
    if (horas[k] <= ahoraMin && ahoraMin <= horas[k + 1]) return horas[k + 1] - horas[k];
  }
  let mayor = -Infinity;
  for (let k = 0; k + 1 < horas.length; k++) mayor = Math.max(mayor, horas[k + 1] - horas[k]);
  return mayor;
}
