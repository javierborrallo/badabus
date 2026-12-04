// Port of badabus/geocoder.py. Translates between addresses and coordinates.
// Photon goes first. Cartociudad answers only when Photon finds nothing or fails.
// The browser does not let fetch() set a User-Agent, so the requests go without one.
// Each function takes the options { pedir }, as in api.js.
import { codificarConsulta, numeroPy, pedirTexto } from "./api.js";
import { decimalPy, recortarPy, textoPy, verdadPy } from "./ranking.js";

export const PHOTON = "https://photon.komoot.io/";
export const CARTOCIUDAD = "https://www.cartociudad.es/geocoder/api/geocoder/";
// Badajoz and its surroundings: lon_min,lat_min,lon_max,lat_max.
export const BBOX = "-7.05,38.83,-6.88,38.93";
export const CENTRO_LAT = 38.879;
export const CENTRO_LON = -6.97;
export const MUNICIPIO = "Badajoz";
export const LIMITE = 5;

// Returns true if the value is a JSON object, as a dict in Python.
function esObjeto(valor) {
  return valor !== null && typeof valor === "object" && !Array.isArray(valor);
}

// Returns obj[clave] if the key exists, else `defecto`, as dict.get() does in Python.
function obtener(obj, clave, defecto = null) {
  return Object.hasOwn(obj, clave) ? obj[clave] : defecto;
}

// Returns `a` if it is true in Python, else `b`.
function o(a, b) {
  return verdadPy(a) ? a : b;
}

// Joins the true values with ", ", as ", ".join() does in Python. Throws if a value is not a text.
function unirPy(valores) {
  const partes = valores.filter(verdadPy);
  for (const parte of partes) {
    if (typeof parte !== "string") throw new TypeError("sequence item is not a str");
  }
  return partes.join(", ");
}

// Removes the repeated names. The first entry of each name stays.
function sinRepetidos(sitios) {
  const vistos = new Map();
  for (const sitio of sitios) {
    if (!vistos.has(sitio.nombre)) vistos.set(sitio.nombre, sitio);
  }
  return [...vistos.values()];
}

// Returns the addresses that match the text, bounded to Badajoz: [{nombre, lat, lon}].
export async function buscar(texto, { pedir = pedirTexto } = {}) {
  const consulta = recortarPy(textoPy(texto));
  if (!consulta) return [];
  let sitios;
  try {
    sitios = await photonBuscar(consulta, pedir);
  } catch {
    sitios = [];
  }
  if (sitios.length) return sinRepetidos(sitios);
  try {
    return sinRepetidos(await cartociudadBuscar(consulta, pedir));
  } catch {
    return [];
  }
}

// Returns the name of the place at the coordinates. Returns "" if no provider knows it.
export async function direccion(lat, lon, { pedir = pedirTexto } = {}) {
  let nombre;
  try {
    nombre = await photonInversa(lat, lon, pedir);
  } catch {
    nombre = "";
  }
  if (nombre) return nombre;
  try {
    return await cartociudadInversa(lat, lon, pedir);
  } catch {
    return "";
  }
}

async function photonBuscar(consulta, pedir) {
  const query = codificarConsulta({
    q: consulta,
    limit: LIMITE,
    lat: CENTRO_LAT,
    lon: CENTRO_LON,
    bbox: BBOX,
  });
  const datos = JSON.parse(await pedir(`${PHOTON}api/?${query}`));
  if (!esObjeto(datos)) throw new TypeError("Photon returned no object");
  const salida = [];
  for (const sitio of obtener(datos, "features", [])) {
    if (!esObjeto(sitio)) throw new TypeError("a Photon feature is not an object");
    const geometria = o(obtener(sitio, "geometry"), {});
    if (!esObjeto(geometria)) throw new TypeError("a Photon geometry is not an object");
    const punto = o(obtener(geometria, "coordinates"), []);
    const largo = esObjeto(punto) ? Object.keys(punto).length : punto.length;
    if (typeof largo !== "number") throw new TypeError("Photon coordinates have no length");
    if (largo < 2) continue;
    if (esObjeto(punto)) throw new TypeError("Photon coordinates are an object without index 1");
    const props = o(obtener(sitio, "properties"), {});
    if (!esObjeto(props)) throw new TypeError("Photon properties are not an object");
    let nombre;
    try {
      nombre = nombrePhoton(props);
    } catch {
      continue;
    }
    const lat = decimalPy(punto[1]);
    const lon = decimalPy(punto[0]);
    if (lat === null || lon === null) continue;
    salida.push({ nombre, lat, lon });
  }
  return salida.filter((s) => s.nombre);
}

// Returns a readable name from the parts that Photon returns.
function nombrePhoton(props) {
  const calle = o(obtener(props, "street"), o(obtener(props, "name"), ""));
  const numero = obtener(props, "housenumber");
  const cabeza = verdadPy(numero) ? recortarPy(`${textoPy(calle)} ${textoPy(numero)}`) : calle;
  return unirPy([cabeza, obtener(props, "district"), obtener(props, "city"), obtener(props, "state")]);
}

async function photonInversa(lat, lon, pedir) {
  const query = codificarConsulta({ lat: numeroPy(lat), lon: numeroPy(lon), limit: 1 });
  const datos = JSON.parse(await pedir(`${PHOTON}reverse?${query}`));
  if (!esObjeto(datos)) throw new TypeError("Photon returned no object");
  const rasgos = o(obtener(datos, "features"), []);
  if (!rasgos.length) return "";
  if (!esObjeto(rasgos[0])) throw new TypeError("a Photon feature is not an object");
  const props = o(obtener(rasgos[0], "properties"), {});
  if (!esObjeto(props)) throw new TypeError("Photon properties are not an object");
  return nombrePhoton(props);
}

async function cartociudadBuscar(consulta, pedir) {
  const query = codificarConsulta({ q: `${consulta}, ${MUNICIPIO}`, limit: LIMITE });
  const datos = JSON.parse(await pedir(`${CARTOCIUDAD}candidates?${query}`));
  const salida = [];
  for (const sitio of Array.isArray(datos) ? datos : []) {
    if (!esObjeto(sitio) || !Object.hasOwn(sitio, "lat") || !Object.hasOwn(sitio, "lng")) continue;
    const lat = decimalPy(sitio.lat);
    const lon = decimalPy(sitio.lng);
    if (lat === null || lon === null) continue;
    // Cartociudad returns (0, 0) for street-level entries with no geometry.
    if (!(Number.isFinite(lat) && Number.isFinite(lon)) || (lat === 0 && lon === 0)) continue;
    salida.push({ nombre: nombreCartociudad(sitio), lat, lon });
  }
  return salida.filter((s) => s.nombre);
}

// Returns the address with the municipality added if the address does not contain it.
function nombreCartociudad(sitio) {
  const direccionTexto = recortarPy(o(obtener(sitio, "address"), ""));
  const muni = recortarPy(o(obtener(sitio, "muni"), ""));
  if (muni && !direccionTexto.toLowerCase().includes(muni.toLowerCase())) {
    return `${direccionTexto}, ${muni}`.replace(/^[, ]+|[, ]+$/g, "");
  }
  return direccionTexto;
}

async function cartociudadInversa(lat, lon, pedir) {
  const query = codificarConsulta({ lat: numeroPy(lat), lon: numeroPy(lon) });
  const datos = JSON.parse(await pedir(`${CARTOCIUDAD}reverseGeocode?${query}`));
  return esObjeto(datos) ? nombreCartociudad(datos) : "";
}
