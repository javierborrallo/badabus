// Node tests of api.js and dia.js for the parts without a Python function to compare:
// the cache clock, the concurrency cap, the live passes and the day type fallback.
// tests/test_paridad_js.py runs this file with `node --test`.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import * as api from "../web/motor/api.js";
import * as dia from "../web/motor/dia.js";

const BASE = "https://api.example/";
const CONFIG = JSON.stringify({ api_base: BASE, dia_linea_id: "002_A" });

function urlTiempos(parada) {
  return `${BASE}?action=tiempos&parada=${parada}`;
}

function cuerpoTiempos(filas) {
  return JSON.stringify({ ok: true, data: filas.map(([linea, tiempo]) => ({ linea, distancia: "1m", tiempo })) });
}

// Returns a fake network. `respuestas` maps a url to a body, to null (failure) or to a function.
function red(respuestas) {
  const pedidas = [];
  const pedir = async (url) => {
    pedidas.push(url);
    if (url === api.URL_CONFIG && !Object.hasOwn(respuestas, url)) return CONFIG;
    if (!Object.hasOwn(respuestas, url)) throw new Error(`unexpected url: ${url}`);
    const cuerpo = respuestas[url];
    if (cuerpo === null) throw new Error("fake network failure");
    return typeof cuerpo === "function" ? cuerpo() : cuerpo;
  };
  return { pedir, pedidas, deApi: () => pedidas.filter((url) => url !== api.URL_CONFIG) };
}

function relojFalso(inicio = 1000) {
  const reloj = () => reloj.ahora;
  reloj.ahora = inicio;
  return reloj;
}

beforeEach(() => {
  api.limpiarConfig();
  api.limpiarCacheEsperas();
  dia.limpiarCache();
});

test("esperasEnVivo discounts the elapsed minutes, floors at 0 and keeps Infinity", async () => {
  const reloj = relojFalso();
  const { pedir, deApi } = red({ [urlTiempos("1")]: cuerpoTiempos([["L1", "4 Minutos."], ["L2", "x"], ["L3", "Próximo."]]) });
  const primera = await api.esperasEnVivo(new Set(["1"]), { pedir, reloj });
  assert.deepEqual([...primera.get("1")], [["L1", 4], ["L2", Infinity], ["L3", 0]]);
  reloj.ahora += 15 * 1000;
  const segunda = await api.esperasEnVivo(new Set(["1"]), { pedir, reloj });
  assert.deepEqual([...segunda.get("1")], [["L1", 3.75], ["L2", Infinity], ["L3", 0]]);
  assert.equal(deApi().length, 1);
});

test("esperasEnVivo asks again when the entry is 30 s old", async () => {
  const reloj = relojFalso();
  const { pedir, deApi } = red({ [urlTiempos("1")]: cuerpoTiempos([["L1", "4 Minutos."]]) });
  await api.esperasEnVivo(["1"], { pedir, reloj });
  reloj.ahora += 29999;
  await api.esperasEnVivo(["1"], { pedir, reloj });
  assert.equal(deApi().length, 1);
  reloj.ahora += 1;
  const salida = await api.esperasEnVivo(["1"], { pedir, reloj });
  assert.equal(deApi().length, 2);
  assert.deepEqual([...salida.get("1")], [["L1", 4]]);
});

test("esperasEnVivo leaves out a failed stop, does not cache it and keeps the others", async () => {
  const reloj = relojFalso();
  const { pedir, deApi } = red({ [urlTiempos("1")]: cuerpoTiempos([["L1", "3 Minutos."]]), [urlTiempos("2")]: null });
  const salida = await api.esperasEnVivo(["1", "2"], { pedir, reloj });
  assert.deepEqual([...salida.keys()], ["1"]);
  await api.esperasEnVivo(["1", "2"], { pedir, reloj });
  assert.deepEqual(deApi(), [urlTiempos("1"), urlTiempos("2"), urlTiempos("2")]);
});

test("esperasEnVivo makes no request for an empty set", async () => {
  const { pedir, pedidas } = red({});
  assert.equal((await api.esperasEnVivo(new Set(), { pedir })).size, 0);
  assert.equal(pedidas.length, 0);
});

test("esperasEnVivo runs at most 8 requests at a time", async () => {
  let activas = 0;
  let maximo = 0;
  const lenta = async () => {
    activas += 1;
    maximo = Math.max(maximo, activas);
    await new Promise((fin) => setTimeout(fin, 5));
    activas -= 1;
    return cuerpoTiempos([["L1", "2 Minutos."]]);
  };
  const paradas = Array.from({ length: 20 }, (_, i) => String(i + 1));
  const { pedir } = red(Object.fromEntries(paradas.map((p) => [urlTiempos(p), lenta])));
  const salida = await api.esperasEnVivo(paradas, { pedir, reloj: relojFalso() });
  assert.equal(salida.size, 20);
  assert.equal(maximo, api.CONSULTAS_A_LA_VEZ);
});

test("fetchTiempos fills the cache that esperasEnVivo reads", async () => {
  const reloj = relojFalso();
  const { pedir, deApi } = red({ [urlTiempos("201")]: cuerpoTiempos([["LÍNEA 2", "6 Minutos."]]) });
  const tiempos = await api.fetchTiempos("201", { pedir, reloj });
  assert.deepEqual(tiempos, [{ linea: "LÍNEA 2", metros: 1, tiempo: "6 Minutos." }]);
  reloj.ahora += 24 * 1000;
  const esperas = await api.esperasEnVivo(["201"], { pedir, reloj });
  assert.deepEqual([...esperas.get("201")], [["2", 5.6]]);
  assert.equal(deApi().length, 1);
});

test("fetchTiempos rejects a stop id that is not ASCII digits, without a request", async () => {
  const { pedir, pedidas } = red({});
  for (const malo of ["", "12a", "²", "1 2", "../x", "١٢"]) {
    await assert.rejects(api.fetchTiempos(malo, { pedir }));
  }
  assert.equal(pedidas.length, 0);
});

test("cargarConfig asks once, and asks again after a failure", async () => {
  let veces = 0;
  const pedir = async () => {
    veces += 1;
    if (veces === 1) throw new Error("down");
    return CONFIG;
  };
  await assert.rejects(api.cargarConfig({ pedir }));
  assert.deepEqual(await api.cargarConfig({ pedir }), JSON.parse(CONFIG));
  await api.cargarConfig({ pedir });
  assert.equal(veces, 2);
});

test("pedirTexto rejects an HTTP error and returns the text otherwise", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (url, opciones) => {
      assert.ok(opciones.signal instanceof AbortSignal);
      return new Response(url.endsWith("bien") ? "hola" : "no", { status: url.endsWith("bien") ? 200 : 502 });
    };
    assert.equal(await api.pedirTexto("https://x/bien"), "hola");
    await assert.rejects(api.pedirTexto("https://x/mal"), /HTTP 502/);
  } finally {
    globalThis.fetch = original;
  }
});

test("codificarConsulta encodes as Python urlencode", () => {
  assert.equal(api.codificarConsulta({ q: "a b*~'!()", n: 5, x: api.numeroPy(39) }), "q=a+b%2A~%27%21%28%29&n=5&x=39.0");
  assert.equal(api.numeroPy(-0), "-0.0");
  assert.equal(api.numeroPy(38.8777), "38.8777");
});

// Scored routes for refinarEnVivo: each stop in `subidas` is the boarding stop of one leg.
function elegida(...subidas) {
  return { tramos: subidas.map((subir) => ({ linea: "L", subir, bajar: "Z" })) };
}

function redDeParadas(paradas) {
  return Object.fromEntries(paradas.map((p) => [urlTiempos(p), cuerpoTiempos([["L1", "3 Minutos."]])]));
}

test("refinarEnVivo stops when the chosen routes have every stop asked", async () => {
  const rutas = [[{ linea: "1", subir: "10", bajar: "12" }]];
  const { pedir, deApi } = red(redDeParadas(["10", "11"]));
  const vistas = [];
  const puntuar = (rs, esperas) => {
    vistas.push([...esperas.keys()]);
    return vistas.length === 1 ? [elegida("10", "11")] : [elegida("10", "11")];
  };
  const salida = await api.refinarEnVivo(rutas, { 1: ["10", "11", "12"] }, null, puntuar, { pedir, reloj: relojFalso() });
  assert.deepEqual(vistas, [["10"], ["10", "11"]]);
  assert.deepEqual(deApi(), [urlTiempos("10"), urlTiempos("11")]);
  assert.deepEqual([...salida.consultadas], ["10", "11"]);
  assert.deepEqual(salida.elegidas, [elegida("10", "11")]);
});

test("refinarEnVivo asks at most 8 stops, the lowest ids first when the cap cuts", async () => {
  const rutas = [[{ linea: "1", subir: "1", bajar: "2" }]];
  const todas = ["1", "20", "21", "22", "23", "24", "25", "26", "27", "28", "29"];
  const { pedir, deApi } = red(redDeParadas(todas));
  const puntuar = () => [elegida("1", ...todas.slice(1).reverse())];
  const salida = await api.refinarEnVivo(rutas, { 1: ["1", "2"] }, null, puntuar, { pedir, reloj: relojFalso() });
  assert.equal(salida.consultadas.size, api.MAX_CONSULTAS_EN_VIVO);
  assert.deepEqual(deApi(), ["1", "20", "21", "22", "23", "24", "25", "26"].map(urlTiempos));
});

test("refinarEnVivo runs at most 3 passes after the first scoring", async () => {
  const rutas = [[{ linea: "1", subir: "1", bajar: "2" }]];
  const { pedir, deApi } = red(redDeParadas(["1", "2", "3", "4", "5"]));
  let llamadas = 0;
  const puntuar = () => {
    llamadas += 1;
    return [elegida(String(llamadas + 1))];
  };
  await api.refinarEnVivo(rutas, { 1: ["1", "2"] }, null, puntuar, { pedir, reloj: relojFalso() });
  assert.equal(llamadas, 1 + api.MAX_PASADAS_EN_VIVO);
  assert.deepEqual(deApi(), ["1", "2", "3", "4"].map(urlTiempos));
});

test("tipoDiaActual asks once with dia_linea_id and caches by local date", async () => {
  const url = `${BASE}?action=correspondencias&linea=002_A`;
  const { pedir, deApi } = red({ [url]: JSON.stringify({ ok: true, current_tipo_dia: "DOM", etiqueta_dia: "Festivo" }) });
  const lunes = new Date(2026, 6, 20, 9, 0);
  assert.deepEqual(await dia.tipoDiaActual({ pedir, hoy: lunes }), { tipo_dia: "DOM", etiqueta: "Festivo" });
  assert.deepEqual(await dia.tipoDiaActual({ pedir, hoy: new Date(2026, 6, 20, 23, 59) }), { tipo_dia: "DOM", etiqueta: "Festivo" });
  assert.deepEqual(deApi(), [url]);
  await dia.tipoDiaActual({ pedir, hoy: new Date(2026, 6, 21, 0, 0) });
  assert.deepEqual(deApi(), [url, url]);
});

test("tipoDiaActual falls back to the calendar on a failure and does not cache it", async () => {
  const url = `${BASE}?action=correspondencias&linea=002_A`;
  const respuestas = { [url]: null };
  const { pedir, deApi } = red(respuestas);
  const sabado = new Date(2026, 6, 25, 12, 0);
  assert.deepEqual(await dia.tipoDiaActual({ pedir, hoy: sabado }), { tipo_dia: "SAB", etiqueta: "" });
  respuestas[url] = JSON.stringify({ ok: true, current_tipo_dia: "", etiqueta_dia: "x" });
  assert.deepEqual(await dia.tipoDiaActual({ pedir, hoy: sabado }), { tipo_dia: "SAB", etiqueta: "" });
  respuestas[url] = JSON.stringify({ ok: true, current_tipo_dia: "DOM", etiqueta_dia: "Festivo" });
  assert.deepEqual(await dia.tipoDiaActual({ pedir, hoy: sabado }), { tipo_dia: "DOM", etiqueta: "Festivo" });
  assert.equal(deApi().length, 3);
});

test("tipoDiaActual falls back to the calendar without dia_linea_id", async () => {
  const { pedir, deApi } = red({ [api.URL_CONFIG]: JSON.stringify({ api_base: BASE }) });
  assert.deepEqual(await dia.tipoDiaActual({ pedir, hoy: new Date(2026, 6, 26) }), { tipo_dia: "DOM", etiqueta: "" });
  assert.equal(deApi().length, 0);
});
