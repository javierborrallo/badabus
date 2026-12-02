// Runs the JS engine for the parity tests.
// Reads a JSON list of calls {fn, args} from stdin and writes a JSON list of results to stdout.
import { readFileSync } from "node:fs";
import * as frecuencias from "../web/motor/frecuencias.js";
import * as planner from "../web/motor/planner.js";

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

const FUNCIONES = {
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
};

const llamadas = JSON.parse(readFileSync(0, "utf8"));
const resultados = llamadas.map(({ fn, args }) => FUNCIONES[fn](...args));
process.stdout.write(JSON.stringify(resultados));
