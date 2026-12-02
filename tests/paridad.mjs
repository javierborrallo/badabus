// Runs the JS engine for the parity tests.
// Reads a JSON list of calls {fn, args} from stdin and writes a JSON list of results to stdout.
import { readFileSync } from "node:fs";
import * as planner from "../web/motor/planner.js";

const FUNCIONES = {
  planificar: planner.planificar,
  planificar_muchos: planner.planificarMuchos,
  tramo_en_secuencia: planner.tramoEnSecuencia,
};

const llamadas = JSON.parse(readFileSync(0, "utf8"));
const resultados = llamadas.map(({ fn, args }) => FUNCIONES[fn](...args));
process.stdout.write(JSON.stringify(resultados));
