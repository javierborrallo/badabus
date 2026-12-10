// Node tests of web/motor/worker.js: the messages, the live-wait cache warm-up and the data loading.
// The tests replace self and fetch, then import the worker.
// tests/test_paridad_js.py runs this file with `node --test`.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import * as api from "../web/motor/api.js";
import * as dia from "../web/motor/dia.js";

const BASE = "https://api.example/";
const PARADAS = [
  { id: "1", nombre: "Uno", lat: 38.87, lon: -6.98 },
  { id: "2", nombre: "Dos", lat: 38.87, lon: -6.97 },
  { id: "3", nombre: "Tres", lat: 38.87, lon: -6.96 },
];
const RED = { L1: ["1", "2", "3"] };
const DIAS = { LV: ["L1"], SAB: ["L1"], DOM: ["L1"] };
const URL_TIEMPOS_1 = `${BASE}?action=tiempos&parada=1`;

// The fake files and the fake bus API. A value of null answers HTTP 404.
let ficheros;
let pedidas;

globalThis.self = new EventTarget();
self.postMessage = (mensaje) => self.enviados.push(mensaje);
self.enviados = [];
globalThis.fetch = async (url) => {
  pedidas.push(url);
  const cuerpo = Object.hasOwn(ficheros, url) ? ficheros[url] : null;
  if (cuerpo === null) return new Response("not found", { status: 404 });
  return new Response(typeof cuerpo === "string" ? cuerpo : JSON.stringify(cuerpo));
};

function ficherosBase() {
  return {
    "/data/paradas.json": PARADAS,
    "/data/red.json": RED,
    "/data/dias.json": DIAS,
    "/data/shapes.json": {},
    "/data/config.json": { api_base: BASE, dia_linea_id: "L1_A" },
    [URL_TIEMPOS_1]: { ok: true, data: [{ linea: "LÍNEA L1", distancia: "1m", tiempo: "4 Minutos." }] },
  };
}

ficheros = ficherosBase();
pedidas = [];
const worker = await import("../web/motor/worker.js");

beforeEach(() => {
  ficheros = ficherosBase();
  pedidas = [];
  self.enviados = [];
  worker.olvidarDatos();
  api.limpiarConfig();
  api.limpiarCacheEsperas();
  dia.limpiarCache();
});

function pedidasDe(prefijo) {
  return pedidas.filter((url) => url.startsWith(prefijo));
}

test("a plan message gets its id and the answer of /api/plan", async () => {
  const salida = await worker.atender({ tipo: "plan", id: 7, params: { origen: "1", destino: "3" } });
  assert.equal(salida.id, 7);
  assert.deepEqual(salida.respuesta.rutas[0].tramos, [{ linea: "L1", subir: "1", bajar: "3" }]);
  assert.equal(salida.respuesta.rutas[0].espera_min, 4);
  assert.ok(salida.respuesta.a_pie);
});

test("a bad query gets an error with HTTP status 400", async () => {
  const salida = await worker.atender({ tipo: "plan", id: 3, params: { origen: "x", destino: "3" } });
  assert.deepEqual(Object.keys(salida).sort(), ["error", "estado", "id"]);
  assert.equal(salida.id, 3);
  assert.equal(salida.estado, 400);
});

test("a failed network file gives HTTP status 502 and loads again on the next plan", async () => {
  ficheros["/data/red.json"] = null;
  const primera = await worker.atender({ tipo: "plan", id: 1, params: { origen: "1", destino: "3" } });
  assert.equal(primera.estado, 502);
  ficheros["/data/red.json"] = RED;
  const segunda = await worker.atender({ tipo: "plan", id: 2, params: { origen: "1", destino: "3" } });
  assert.equal(segunda.respuesta.rutas.length, 1);
  assert.equal(pedidasDe("/data/red.json").length, 2);
});

test("the files load once when the optional files are missing", async () => {
  await worker.atender({ tipo: "plan", id: 1, params: { origen: "1", destino: "3" } });
  await worker.atender({ tipo: "plan", id: 2, params: { origen: "1", destino: "3" } });
  for (const url of Object.values(worker.FICHEROS)) assert.equal(pedidasDe(url).length, 1, url);
});

test("arrivals from the main thread warm the live-wait cache", async () => {
  const tiempos = [{ linea: "LÍNEA L1", metros: 1, tiempo: "9 Minutos." }];
  assert.equal(await worker.atender({ tipo: "tiempos", parada: "1", tiempos }), null);
  const salida = await worker.atender({ tipo: "plan", id: 1, params: { origen: "1", destino: "3" } });
  assert.equal(salida.respuesta.rutas[0].espera_min, 9);
  assert.equal(pedidasDe(URL_TIEMPOS_1).length, 0);
  assert.ok(pedidasDe(BASE).some((url) => url.includes("action=tiempos")));
});

test("unreadable arrivals and unknown messages get no reply", async () => {
  assert.equal(await worker.atender({ tipo: "tiempos", parada: "1", tiempos: null }), null);
  assert.equal(await worker.atender({ tipo: "otro" }), null);
  assert.equal(await worker.atender(null), null);
});

test("the message listener posts the reply", async () => {
  self.dispatchEvent(new MessageEvent("message", { data: { tipo: "plan", id: 5, params: { origen: "1", destino: "3" } } }));
  for (let i = 0; i < 50 && !self.enviados.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(self.enviados.length, 1);
  assert.equal(self.enviados[0].id, 5);
});
