// Port of badabus/ranking.py to plain JavaScript, without dependencies.
// The results are bit-identical to Python. The rules for that:
// - The functions use only + - * / and Math.sqrt on floats. These are correctly rounded in both languages.
// - The sums run in the same order as in Python.
// - Rounding is half-to-even, as round() in Python.
// - Stop-keyed dictionaries are Map objects. A plain object reorders numeric keys.
// Data types:
// - paradas: Map {stop: [lat, lon]}.
// - esperas: Map {stop: Map {line: minutes}}. A missing wait is Infinity.
// - andandoOrigen, andandoDestino: Map {stop: km}.
// - reales: Map {claveTramo(line, a, b): km}.
// - red, shapes, horarios: plain objects, as JSON.parse returns them.
import * as frec from "./frecuencias.js";
import { compararTexto, tramoEnSecuencia } from "./planner.js";

export const VELOCIDAD_CRUCERO_KMH = 35;
export const TIEMPO_POR_PARADA_MIN = 0.7;
export const FACTOR_SINUOSIDAD = 1.3;
export const FACTOR_DESCARTE = 1.5;
export const LIMITE_RUTAS = 4;

export const VELOCIDAD_ANDANDO_KMH = 4.5;
export const FACTOR_CALLEJEO = 1.3;
export const PESO_ANDANDO = 1.3;
export const PENALIZACION_TRANSBORDO_MIN = 5;
export const RADIO_PARADAS_KM = 1.0;
export const RADIO_TRANSBORDO_KM = 0.3;
export const MARGEN_LLEGADA_MIN = 2;
export const ESPERA_TRANSBORDO_MIN = 5;
export const ESPERA_SIN_DATO_MIN = 15;

export const RADIO_TIERRA_KM = 6371.0;
export const GRADOS_A_RADIANES = Math.PI / 180;
// Cosine of 38.88 degrees, the latitude of Badajoz, written as a literal.
export const COS_LATITUD = 0.7784623015670233;

// The characters that str.isspace() accepts in Python. The JS class \s is a different set.
const ESPACIO = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
// The characters that re.IGNORECASE matches in Python for each letter of the patterns.
const PREFIJO_LINEA = new RegExp(`^[Ll][IiÍí\\u0130\\u0131][Nn][Ee][Aa][${ESPACIO}]+`);
const PROXIMO = /[Pp][Rr][ÓóOo][Xx][Iiİı][Mm][Oo]/;
const DIGITOS = /\p{Nd}+/u;
const BORDES = new RegExp(`^[${ESPACIO}]+|[${ESPACIO}]+$`, "g");
const DIGITO = /^\p{Nd}$/u;
const ENTERO = /^[+-]?\p{Nd}(_?\p{Nd})*$/u;
const ALIAS_LINEA = new Map([["BGM1", "BG1"], ["BGM2", "BG2"]]);

// Returns the key of a leg in `reales`.
export function claveTramo(linea, a, b) {
  return `${linea}\u0000${a}\u0000${b}`;
}

// Returns the value as str() does in Python, for the JSON types.
export function textoPy(valor) {
  if (valor === null || valor === undefined) return "None";
  if (valor === true) return "True";
  if (valor === false) return "False";
  return String(valor);
}

// Returns the truth value of the value as bool() does in Python, for the JSON types and Map.
export function verdadPy(valor) {
  if (valor instanceof Map || valor instanceof Set) return valor.size > 0;
  if (Array.isArray(valor)) return valor.length > 0;
  if (valor !== null && typeof valor === "object") return Object.keys(valor).length > 0;
  return Boolean(valor);
}

// Converts a value to a float as float() does in Python. Accepts ASCII digits only. Returns null on error.
export function decimalPy(valor) {
  if (typeof valor === "number") return valor;
  if (typeof valor === "boolean") return valor ? 1 : 0;
  if (typeof valor !== "string") return null;
  const limpio = valor.replace(BORDES, "");
  if (/^[+-]?(inf|infinity)$/i.test(limpio)) return limpio[0] === "-" ? -Infinity : Infinity;
  if (/^[+-]?nan$/i.test(limpio)) return NaN;
  const numero = /^[+-]?(\d(_?\d)*(\.(\d(_?\d)*)?)?|\.\d(_?\d)*)([eE][+-]?\d(_?\d)*)?$/;
  if (!numero.test(limpio)) return null;
  return Number(limpio.replace(/_/g, ""));
}

// Removes the leading and trailing whitespace as str.strip() does in Python.
export function recortarPy(texto) {
  return texto.replace(BORDES, "");
}

// Converts a text to an integer as int() does in Python. Accepts Unicode digits. Returns null on error.
export function enteroPy(texto) {
  const limpio = recortarPy(texto);
  if (!ENTERO.test(limpio)) return null;
  let cifras = "";
  for (const caracter of limpio) {
    if (caracter !== "+" && caracter !== "-" && caracter !== "_") cifras += String(valorDigito(caracter));
  }
  const numero = Number(cifras);
  return limpio[0] === "-" && numero !== 0 ? -numero : numero;
}

// Returns the value of a Unicode decimal digit. Each block of digits holds 0 to 9 in order.
function valorDigito(caracter) {
  if (caracter >= "0" && caracter <= "9") return caracter.charCodeAt(0) - 48;
  let punto = caracter.codePointAt(0);
  let cuenta = 0;
  while (DIGITO.test(String.fromCodePoint(punto - 1))) {
    punto -= 1;
    cuenta += 1;
  }
  return cuenta % 10;
}

// Rounds to the nearest integer. A tie goes to the even integer, as round(x) in Python.
export function redondear(x) {
  const piso = Math.floor(x);
  const resto = x - piso;
  if (resto < 0.5) return piso;
  if (resto > 0.5) return piso + 1;
  return piso % 2 === 0 ? piso : piso + 1;
}

// Rounds to 2 decimals as round(x, 2) in Python.
// Python rounds the exact binary value, and a tie goes to the even digit.
// toFixed also rounds the exact binary value, but a tie goes up.
// A tie occurs only when 8 * x is an odd integer.
export function redondear2(x) {
  const signo = x < 0 || Object.is(x, -0) ? -1 : 1;
  const absoluto = Math.abs(x);
  const octavos = absoluto * 8;
  let texto;
  if (Number.isInteger(octavos) && octavos % 2 === 1) {
    const centesimas = Math.floor(absoluto * 100);
    texto = ((centesimas % 2 === 0 ? centesimas : centesimas + 1) / 100).toFixed(2);
  } else {
    texto = absoluto.toFixed(2);
  }
  return signo * Number(texto);
}

// Returns the straight-line distance between two [lat, lon] points, in kilometres.
// The function uses an equirectangular projection at the latitude of Badajoz.
export function distanciaKm(a, b) {
  const dy = (b[0] - a[0]) * GRADOS_A_RADIANES;
  const dx = (b[1] - a[1]) * GRADOS_A_RADIANES * COS_LATITUD;
  return RADIO_TIERRA_KM * Math.sqrt(dx * dx + dy * dy);
}

// Returns the stops of paradas.json as a Map {id: [lat, lon]}.
export function paradasDeDatos(datos) {
  const paradas = new Map();
  for (const p of datos) paradas.set(p.id, [p.lat, p.lon]);
  return paradas;
}

// Returns the points of a shape direction as [[lat, lon]]. Skips the points that are not valid.
export function puntos(sentido) {
  const salida = [];
  for (const p of sentido) {
    let lat;
    let lon;
    if (Array.isArray(p)) {
      if (p.length < 2) continue;
      [lat, lon] = p;
    } else if (p !== null && typeof p === "object") {
      lat = Object.hasOwn(p, "lat") ? p.lat : null;
      lon = Object.hasOwn(p, "lon") ? p.lon : null;
    } else {
      continue;
    }
    const x = decimalPy(lat);
    if (x === null) continue;
    const y = decimalPy(lon);
    if (y === null) continue;
    salida.push([x, y]);
  }
  return salida;
}

// Returns the local nearest indices of `pts` within `radioKm` of `coord`.
// Without a hit, the function returns the global nearest index.
export function pasosEnTrazado(coord, pts, radioKm = 0.08) {
  let hits = [];
  let mejor = null;
  for (let k = 0; k < pts.length; k++) {
    const d = distanciaKm(coord, pts[k]);
    if (d < radioKm) {
      if (mejor === null || d < mejor[0]) mejor = [d, k];
    } else if (mejor !== null) {
      hits.push(mejor[1]);
      mejor = null;
    }
  }
  if (mejor !== null) hits.push(mejor[1]);
  if (hits.length === 0) {
    let minimo = 0;
    let dMinimo = distanciaKm(coord, pts[0]);
    for (let i = 1; i < pts.length; i++) {
      const d = distanciaKm(coord, pts[i]);
      if (d < dMinimo) {
        dMinimo = d;
        minimo = i;
      }
    }
    hits = [minimo];
  }
  return hits;
}

// Returns the road distance between consecutive stops as a Map {claveTramo(line, a, b): km}.
export function distanciasPorTramo(red, paradas, shapes) {
  const reales = new Map();
  for (const [linea, seq] of Object.entries(red)) {
    const sentidos = Object.hasOwn(shapes, linea) && verdadPy(shapes[linea]) ? shapes[linea] : {};
    for (const sentido of Object.values(sentidos)) {
      const pts = puntos(sentido);
      if (pts.length < 2) continue;
      const pasos = new Map();
      for (const p of new Set(seq)) {
        if (paradas.has(p)) pasos.set(p, pasosEnTrazado(paradas.get(p), pts));
      }
      const acum = [0.0];
      for (let k = 0; k < pts.length - 1; k++) {
        acum.push(acum[acum.length - 1] + distanciaKm(pts[k], pts[k + 1]));
      }
      for (let n = 0; n + 1 < seq.length; n++) {
        const a = seq[n];
        const b = seq[n + 1];
        if (!pasos.has(a) || !pasos.has(b)) continue;
        const recta = distanciaKm(paradas.get(a), paradas.get(b));
        if (recta <= 0) continue;
        let mejorKm = null;
        for (const ia of pasos.get(a)) {
          for (const ib of pasos.get(b)) {
            if (ib <= ia) continue;
            const km = acum[ib] - acum[ia];
            if (recta <= km && km <= recta * 3 && (mejorKm === null || km < mejorKm)) mejorKm = km;
          }
        }
        if (mejorKm !== null) {
          const clave = claveTramo(linea, a, b);
          const prev = reales.get(clave);
          if (prev === undefined || mejorKm < prev) reales.set(clave, mejorKm);
        }
      }
    }
  }
  return reales;
}

// Returns [km, stops] of the line between positions `i` and `j`. The km are road distance.
function kmYParadasEntreIndices(linea, i, j, red, paradas, reales) {
  const entre = red[linea].slice(i, j + 1).filter((s) => paradas.has(s));
  if (entre.length < 2) return [0.0, 0];
  let km = 0.0;
  for (let n = 0; n + 1 < entre.length; n++) {
    const a = entre[n];
    const b = entre[n + 1];
    const medida = reales.get(claveTramo(linea, a, b));
    km += medida !== undefined ? medida : distanciaKm(paradas.get(a), paradas.get(b)) * FACTOR_SINUOSIDAD;
  }
  return [km, entre.length - 1];
}

// Returns the ride minutes of the line between positions `i` and `j`.
function minutosEntreIndices(linea, i, j, red, paradas, reales) {
  const [km, nParadas] = kmYParadasEntreIndices(linea, i, j, red, paradas, reales);
  if (nParadas <= 0) return 0.0;
  return (km / VELOCIDAD_CRUCERO_KMH) * 60 + nParadas * TIEMPO_POR_PARADA_MIN;
}

// Returns the indices of a leg. Throws an error when the line does not go from `subir` to `bajar`.
function indicesTramo(linea, subir, bajar, red) {
  const indices = tramoEnSecuencia(red[linea], subir, bajar);
  if (indices === null) throw new Error(`line ${linea} does not go from ${subir} to ${bajar}`);
  return indices;
}

// Returns the road km of a leg.
export function kmTramo(linea, subir, bajar, red, paradas, reales) {
  const [i, j] = indicesTramo(linea, subir, bajar, red);
  return kmYParadasEntreIndices(linea, i, j, red, paradas, reales)[0];
}

// Returns the ride minutes of a leg.
export function minutosTramo(linea, subir, bajar, red, paradas, reales) {
  const [i, j] = indicesTramo(linea, subir, bajar, red);
  return minutosEntreIndices(linea, i, j, red, paradas, reales);
}

// Returns the ride minutes of a route: cruising speed plus a dwell time per stop.
export function minutosViaje(ruta, red, paradas, reales = null) {
  const medidas = reales || new Map();
  let total = 0.0;
  for (const tramo of ruta) total += minutosTramo(tramo.linea, tramo.subir, tramo.bajar, red, paradas, medidas);
  return total;
}

// Returns the walking minutes for a straight-line distance in km.
export function minutosAndando(km) {
  return ((km * FACTOR_CALLEJEO) / VELOCIDAD_ANDANDO_KMH) * 60;
}

// Returns the km walked at the transfers where the next leg boards at another stop.
export function kmEntreTramos(ruta, paradas) {
  let total = 0.0;
  for (let n = 0; n + 1 < ruta.length; n++) {
    const anterior = ruta[n];
    const siguiente = ruta[n + 1];
    if (anterior.bajar === siguiente.subir) continue;
    const a = paradas.get(anterior.bajar);
    const b = paradas.get(siguiente.subir);
    if (verdadPy(a) && verdadPy(b)) total += distanciaKm(a, b);
  }
  return total;
}

// Returns the stops within `radioKm` of each stop: Map {stop: [[other, km]]}.
export function vecindad(paradas, radioKm = RADIO_TRANSBORDO_KM) {
  const ids = [...paradas.keys()];
  const vecinas = new Map(ids.map((p) => [p, []]));
  for (let i = 0; i < ids.length; i++) {
    const a = ids[i];
    for (let j = i + 1; j < ids.length; j++) {
      const b = ids[j];
      const km = distanciaKm(paradas.get(a), paradas.get(b));
      if (km <= radioKm) {
        vecinas.get(a).push([b, km]);
        vecinas.get(b).push([a, km]);
      }
    }
  }
  return vecinas;
}

// Returns the stops within RADIO_PARADAS_KM of a point as [[id, km]], nearest first.
export function paradasCercanas(lat, lon, paradas) {
  const cerca = [];
  for (const [parada, coords] of paradas) {
    const km = distanciaKm([lat, lon], coords);
    if (km <= RADIO_PARADAS_KM) cerca.push([parada, km]);
  }
  cerca.sort((x, y) => x[1] - y[1]);
  return cerca;
}

// Converts a line name of the arrivals feed to a line code.
// The function removes the "LÍNEA " prefix in any case and applies the BGM1 and BGM2 aliases.
export function codigoLinea(texto) {
  const codigo = textoPy(texto).replace(PREFIJO_LINEA, "").replace(BORDES, "");
  return ALIAS_LINEA.has(codigo) ? ALIAS_LINEA.get(codigo) : codigo;
}

// Returns the minutes to the next bus: "4 Minutos." gives 4, "Próximo." gives 0, no number gives Infinity.
export function minutosEspera(texto) {
  const cadena = textoPy(texto);
  const encontrado = DIGITOS.exec(cadena);
  if (encontrado) {
    let cifras = "";
    for (const caracter of encontrado[0]) cifras += String(valorDigito(caracter));
    return Number(cifras);
  }
  if (PROXIMO.test(cadena)) return 0.0;
  return Infinity;
}

// Returns the shortest wait of each line from the arrivals response of one stop: Map {line: minutes}.
export function esperasPorLinea(tiempos) {
  const esperas = new Map();
  for (const fila of tiempos) {
    const codigo = codigoLinea(Object.hasOwn(fila, "linea") ? fila.linea : "");
    const espera = minutosEspera(Object.hasOwn(fila, "tiempo") ? fila.tiempo : "");
    if (!esperas.has(codigo) || espera < esperas.get(codigo)) esperas.set(codigo, espera);
  }
  return esperas;
}

// Creates a scored route. `total` is the shown floor. `comparable` is the generalized cost.
function puntuada(total, comparable, viaje, espera, tope, andando, transbordo, aviso, ruta) {
  return { total, comparable, viaje, espera, tope, andando, transbordo, aviso, ruta };
}

// Returns the expected wait for the comparison. An unknown wait is never zero.
function esperaEstimada(espera, tope) {
  if (espera !== null) return espera;
  return tope ? tope / 2 : ESPERA_SIN_DATO_MIN;
}

// Orders by generalized cost, then by fewer legs, then by less walking.
function compararOrden(p, q) {
  return p.comparable - q.comparable || p.ruta.length - q.ruta.length || p.andando - q.andando;
}

function circula(p) {
  return p.aviso !== "fuera_de_servicio";
}

// Merges the routes that board and alight at the same stops and differ in the line of one leg.
export function fusionarPorParadas(puntuadas) {
  const grupos = new Map();
  for (const p of puntuadas) {
    const clave = JSON.stringify([p.ruta.map((t) => [t.subir, t.bajar]), p.aviso === "fuera_de_servicio"]);
    if (!grupos.has(clave)) grupos.set(clave, []);
    grupos.get(clave).push(p);
  }
  const salida = [];
  for (const miembros of grupos.values()) {
    let base = miembros[0];
    const lineasBase = base.ruta.map((t) => t.linea);
    const otras = new Map();
    for (const otro of miembros.slice(1)) {
      const lineas = otro.ruta.map((t) => t.linea);
      const distintas = [];
      lineasBase.forEach((a, i) => {
        if (a !== lineas[i]) distintas.push(i);
      });
      if (distintas.length === 1) {
        if (!otras.has(distintas[0])) otras.set(distintas[0], new Set());
        otras.get(distintas[0]).add(lineas[distintas[0]]);
      } else {
        salida.push(otro);
      }
    }
    if (otras.size > 0) {
      const tramos = base.ruta.map((t) => ({ ...t }));
      for (const [i, lineas] of otras) tramos[i].alternativas = [...lineas].sort(compararTexto);
      base = { ...base, ruta: tramos };
    }
    salida.push(base);
  }
  salida.sort(compararOrden);
  return salida;
}

// Removes the transfer routes that another accepted route equals or beats
// on generalized cost, walking and number of legs.
export function sinDominadas(puntuadas) {
  const aceptadas = [];
  for (const p of puntuadas) {
    const saltos = p.ruta.length;
    const dominada =
      saltos > 1 &&
      aceptadas.some(
        (q) =>
          q.comparable <= p.comparable &&
          q.andando <= p.andando &&
          q.ruta.length <= saltos &&
          !(q.espera === null && p.espera !== null),
      );
    if (!dominada) aceptadas.push(p);
  }
  return aceptadas;
}

// Removes the routes whose lines start with the lines of an accepted route.
export function sinRodeos(puntuadas) {
  const aceptadas = [];
  const lineasOk = [];
  for (const p of puntuadas) {
    const lineas = p.ruta.map((t) => t.linea);
    const rodeo = lineasOk.some(
      (corta) => corta.length <= lineas.length && corta.every((linea, i) => linea === lineas[i]),
    );
    if (rodeo) continue;
    aceptadas.push(p);
    lineasOk.push(lineas);
  }
  return aceptadas;
}

// Keeps the first route of each combination of line sets.
export function unaPorCombinacion(puntuadas) {
  const vistas = new Map();
  for (const p of puntuadas) {
    const clave = JSON.stringify(
      p.ruta.map((t) => [...new Set([t.linea, ...(t.alternativas || [])])].sort(compararTexto)),
    );
    if (!vistas.has(clave)) vistas.set(clave, p);
  }
  return [...vistas.values()];
}

// Returns the sum of the waits at the transfers of a route.
// The function uses the live arrivals at the transfer stop when a bus can be reached.
// Else it uses half the interval, and else ESPERA_TRANSBORDO_MIN.
export function esperaEnTransbordos(
  ruta, red, paradas, esperas, horarios, tipoDia, ahoraMin, desdeMin,
  reales = null, viajeTramo = null, pasadasFn = null, intervaloFn = null,
) {
  let total = 0.0;
  let reloj = desdeMin;
  for (let n = 0; n + 1 < ruta.length; n++) {
    const anterior = ruta[n];
    const tramo = ruta[n + 1];
    if (viajeTramo !== null) reloj += viajeTramo(anterior);
    else reloj += minutosViaje([anterior], red, paradas, reales);
    if (anterior.bajar !== tramo.subir) reloj += minutosAndando(kmEntreTramos([anterior, tramo], paradas));
    const linea = tramo.linea;
    let intervalo = null;
    if (intervaloFn !== null) {
      intervalo = intervaloFn(linea);
    } else if (verdadPy(horarios) && verdadPy(tipoDia) && ahoraMin != null) {
      intervalo = frec.intervaloMin(horarios, linea, tipoDia, ahoraMin);
    }
    let pasos;
    if (pasadasFn !== null) {
      pasos = pasadasFn(linea, tramo.subir, indiceSubida(tramo, red));
    } else {
      pasos = pasadasEnParada(linea, tramo.subir, esperas, red, paradas, reales, intervalo, indiceSubida(tramo, red));
    }
    const alcanzables = pasos.filter((t) => t >= reloj + MARGEN_LLEGADA_MIN);
    let espera;
    if (alcanzables.length > 0) espera = Math.min(...alcanzables) - reloj;
    else espera = intervalo ? intervalo / 2 : ESPERA_TRANSBORDO_MIN;
    total += espera;
    reloj += espera;
  }
  return total;
}

// Returns the position in the line sequence where the leg boards, or null.
function indiceSubida(tramo, red) {
  const seq = Object.hasOwn(red, tramo.linea) && verdadPy(red[tramo.linea]) ? red[tramo.linea] : [];
  const indices = tramoEnSecuencia(seq, tramo.subir, tramo.bajar);
  return indices ? indices[0] : null;
}

// Returns the stops that the line serves more than once before the loop-closing terminal, as a Set.
export function paradasAmbiguas(seq) {
  const sinCierre = seq.length >= 2 && seq[0] === seq[seq.length - 1] ? seq.slice(0, -1) : seq;
  const cuenta = new Map();
  for (const p of sinCierre) cuenta.set(p, (cuenta.get(p) || 0) + 1);
  const ambiguas = new Set();
  for (const [p, n] of cuenta) if (n > 1) ambiguas.add(p);
  return ambiguas;
}

// Returns the minutes from now at which each bus of the line calls at `parada`, sorted.
// `indice` selects the pass when `parada` repeats mid-route.
// Without `indice`, an ambiguous stop gives an empty list.
// The function ignores the observations at the ambiguous stops.
export function pasadasEnParada(linea, parada, esperas, red, paradas, reales = null, intervalo = null, indice = null) {
  const seq = Object.hasOwn(red, linea) && verdadPy(red[linea]) ? red[linea] : [];
  if (!seq.includes(parada)) return [];
  const ambiguas = paradasAmbiguas(seq);
  if (indice === null && ambiguas.has(parada)) return [];
  const aqui = indice === null ? seq.indexOf(parada) : indice;
  const medidas = reales || new Map();
  const vistas = [];
  for (const [otra, lineas] of esperas) {
    const observada = lineas.get(linea);
    if (observada == null || observada === Infinity || !seq.includes(otra) || ambiguas.has(otra)) continue;
    const alli = seq.indexOf(otra);
    if (alli === aqui) vistas.push(observada);
    else if (alli < aqui) vistas.push(observada + minutosEntreIndices(linea, alli, aqui, red, paradas, medidas));
    else vistas.push(observada - minutosEntreIndices(linea, aqui, alli, red, paradas, medidas));
  }
  if (vistas.length === 0) return [];
  const salida = new Set();
  for (const t of vistas) {
    salida.add(redondear2(t));
    if (intervalo) {
      for (let n = 1; n < 4; n++) salida.add(redondear2(t + intervalo * n));
    }
  }
  return [...salida].sort((a, b) => a - b);
}

// Returns [espera, tope, aviso] for the first bus of a route.
// `espera` is the minutes when a number can be supported.
// `tope` is the interval when the wait is unknown and the interval is known.
// `aviso` tells why there is no closed number.
export function resolverEspera(
  linea, pasadas, hastaLaParada, camina, horarios, tipoDia, ahoraMin,
  intervaloFn = null, enServicioFn = null,
) {
  let intervalo = null;
  if (verdadPy(horarios) && verdadPy(tipoDia) && ahoraMin != null) {
    const activo = enServicioFn !== null
      ? enServicioFn(linea, ahoraMin)
      : frec.enServicio(horarios, linea, tipoDia, ahoraMin);
    if (activo === false) return [null, null, "fuera_de_servicio"];
    intervalo = intervaloFn !== null ? intervaloFn(linea) : frec.intervaloMin(horarios, linea, tipoDia, ahoraMin);
  }
  if (pasadas.length === 0) return [null, intervalo, "sin_datos"];
  const listo = hastaLaParada + (camina ? MARGEN_LLEGADA_MIN : 0);
  const alcanzables = pasadas.filter((t) => t >= listo);
  if (alcanzables.length === 0) return [null, intervalo, "no_llegas"];
  const primera = Math.min(...alcanzables);
  if (ahoraMin != null && verdadPy(horarios)) {
    const minutoSubida = Math.trunc(ahoraMin + primera);
    const activoSubida = enServicioFn !== null
      ? enServicioFn(linea, minutoSubida)
      : frec.enServicio(horarios, linea, tipoDia, minutoSubida);
    if (activoSubida === false) return [null, null, "fuera_de_servicio"];
  }
  const perdido = pasadas.some((t) => t >= 0 && t < listo);
  return [primera - hastaLaParada, null, perdido ? "no_llegas" : null];
}

// Orders the routes by generalized cost and drops the much worse ones.
// Each route comes back as {tramos, total_min, viaje_min, espera_min, espera_max_min,
// espera_transbordo_min, andando_min, aviso_espera}. The minutes are rounded. null marks an unknown value.
export function puntuar(
  rutas, red, paradas, esperas, andandoOrigen = null, andandoDestino = null,
  horarios = null, tipoDia = null, ahoraMin = null, reales = null,
) {
  const origen = andandoOrigen || new Map();
  const destino = andandoDestino || new Map();
  const hayCaminata = origen.size > 0 || destino.size > 0;

  if (!paradas || paradas.size === 0) {
    return rutas.slice(0, LIMITE_RUTAS).map((ruta) => ({
      tramos: ruta, total_min: null, viaje_min: null,
      espera_min: null, espera_max_min: null,
      espera_transbordo_min: null,
      andando_min: null, aviso_espera: null,
    }));
  }

  const realesMap = reales || new Map();
  const horariosMap = verdadPy(horarios) ? horarios : {};
  const memoria = new Map();
  const memoKmTramo = new Map();
  const memoIntervalo = new Map();
  const memoServicio = new Map();
  const hayHorarios = verdadPy(horariosMap) && verdadPy(tipoDia);

  const intervaloLinea = (linea) => {
    if (!(hayHorarios && ahoraMin != null)) return null;
    if (!memoIntervalo.has(linea)) memoIntervalo.set(linea, frec.intervaloMin(horariosMap, linea, tipoDia, ahoraMin));
    return memoIntervalo.get(linea);
  };

  const servicioLinea = (linea, minuto) => {
    if (!hayHorarios) return null;
    const clave = `${linea}\u0000${minuto}`;
    if (!memoServicio.has(clave)) memoServicio.set(clave, frec.enServicio(horariosMap, linea, tipoDia, minuto));
    return memoServicio.get(clave);
  };

  const viajeTramo = (tramo) => {
    const clave = claveTramo(tramo.linea, tramo.subir, tramo.bajar);
    if (!memoKmTramo.has(clave)) {
      memoKmTramo.set(clave, minutosTramo(tramo.linea, tramo.subir, tramo.bajar, red, paradas, realesMap));
    }
    return memoKmTramo.get(clave);
  };

  const pasadas = (linea, parada, indice) => {
    const clave = `${linea}\u0000${parada}\u0000${indice}`;
    if (!memoria.has(clave)) {
      memoria.set(clave, pasadasEnParada(linea, parada, esperas, red, paradas, realesMap, intervaloLinea(linea), indice));
    }
    return memoria.get(clave);
  };

  let puntuadas = [];
  for (const ruta of rutas) {
    const subir = ruta[0].subir;
    const bajar = ruta[ruta.length - 1].bajar;
    let viaje = 0.0;
    for (const t of ruta) viaje += viajeTramo(t);
    const km = (origen.get(subir) ?? 0.0) + (destino.get(bajar) ?? 0.0) + kmEntreTramos(ruta, paradas);
    const andando = minutosAndando(km);
    const hastaLaParada = minutosAndando(origen.get(subir) ?? 0.0);
    const [espera, tope, aviso] = resolverEspera(
      ruta[0].linea,
      pasadas(ruta[0].linea, subir, indiceSubida(ruta[0], red)),
      hastaLaParada,
      origen.has(subir),
      horariosMap, tipoDia, ahoraMin,
      intervaloLinea, servicioLinea,
    );
    const transbordo = esperaEnTransbordos(
      ruta, red, paradas, esperas, horariosMap, tipoDia, ahoraMin,
      hastaLaParada + (espera || 0), realesMap,
      viajeTramo, pasadas, intervaloLinea,
    );
    const total = viaje + andando + (espera || 0) + transbordo;
    const comparable =
      viaje + andando * PESO_ANDANDO + esperaEstimada(espera, tope) + transbordo
      + PENALIZACION_TRANSBORDO_MIN * (ruta.length - 1);
    puntuadas.push(puntuada(total, comparable, viaje, espera, tope, andando, transbordo, aviso, ruta));
  }

  if (puntuadas.length === 0) return [];
  const circulan = puntuadas.filter(circula);
  puntuadas = circulan.length > 0 ? circulan : puntuadas;
  puntuadas.sort(compararOrden);
  puntuadas = sinDominadas(sinRodeos(unaPorCombinacion(fusionarPorParadas(puntuadas))));
  const mejor = puntuadas[0].comparable;
  const aceptables = puntuadas.filter((p) => p.comparable <= mejor * FACTOR_DESCARTE);
  return aceptables.slice(0, LIMITE_RUTAS).map((p) => ({
    tramos: p.ruta,
    total_min: redondear(p.total),
    viaje_min: redondear(p.viaje),
    espera_min: p.espera !== null ? redondear(p.espera) : null,
    espera_max_min: p.tope !== null ? redondear(p.tope) : null,
    espera_transbordo_min: p.transbordo ? redondear(p.transbordo) : null,
    andando_min: hayCaminata ? redondear(p.andando) : null,
    aviso_espera: p.aviso,
  }));
}
