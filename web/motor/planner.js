// Port of badabus/planner.py to plain JavaScript, without dependencies.
// Ordered dictionaries use Map. A plain object reorders numeric keys.

export const CAMINOS_POR_PARADA = 8;

// Indexes the active network: sequences, lines per stop and positions of each stop in each line.
function indexar(red, activas) {
  const seq = new Map();
  for (const lin of new Set(activas)) {
    if (Object.hasOwn(red, lin)) seq.set(lin, red[lin]);
  }
  const porParada = new Map();
  const pos = new Map();
  for (const [lin, paradas] of seq) {
    paradas.forEach((parada, i) => {
      if (!porParada.has(parada)) porParada.set(parada, new Set());
      porParada.get(parada).add(lin);
      const clave = lin + "\u0000" + parada;
      if (!pos.has(clave)) pos.set(clave, []);
      pos.get(clave).push(i);
    });
  }
  const ordenadas = new Map();
  for (const [parada, lins] of porParada) ordenadas.set(parada, [...lins].sort(compararTexto));
  return { seq, porParada: ordenadas, pos };
}

// Compares two strings by code point, as sorted() does in Python.
export function compararTexto(a, b) {
  const pa = [...a];
  const pb = [...b];
  const n = Math.min(pa.length, pb.length);
  for (let k = 0; k < n; k++) {
    const d = pa[k].codePointAt(0) - pb[k].codePointAt(0);
    if (d !== 0) return d;
  }
  return pa.length - pb.length;
}

// Returns the shortest forward leg from `subir` to `bajar` as [i, j], or null.
// On a tie, the smallest `i` wins.
export function tramoEnSecuencia(seq, subir, bajar) {
  if (subir === bajar) return null;
  let mejor = null;
  let ultimoSubir = null;
  for (let j = 0; j < seq.length; j++) {
    const parada = seq[j];
    if (parada === subir) {
      ultimoSubir = j;
    } else if (parada === bajar && ultimoSubir !== null) {
      if (mejor === null || j - ultimoSubir < mejor[1] - mejor[0]) mejor = [ultimoSubir, j];
    }
  }
  return mejor;
}

// Returns the boarding stops after alighting here: this stop and the stops within walking distance.
// Drops the neighbour stops where the line of the last leg calls.
function puntosDeSubida(parada, camino, vecinas, pos) {
  const puntos = [parada];
  if (!vecinas || camino.length === 0) return puntos;
  const linea = camino[camino.length - 1].linea;
  for (const [otra] of vecinas[parada] || []) {
    if (!pos.has(linea + "\u0000" + otra)) puntos.push(otra);
  }
  return puntos;
}

function tramo(linea, subir, bajar) {
  return { linea, subir, bajar };
}

// Returns the routes from any of `origenes` to any of `destinos`.
// Each round adds one bus. Each route is a list of legs {linea, subir, bajar}.
export function planificarMuchos(origenes, destinos, red, activas, maxTransbordos = 2, vecinas = null) {
  const { seq, porParada, pos } = indexar(red, activas);
  // An empty vecinas object is the same as null, as in Python.
  if (vecinas && Object.keys(vecinas).length === 0) vecinas = null;
  const destinosSet = new Set(destinos);
  const hallado = new Map();
  let etiquetas = new Map();
  for (const origen of origenes) etiquetas.set(origen, [[origen, []]]);

  const anotar = (origen, bajada, ruta) => {
    const clave = origen + "\u0000" + bajada;
    if (!hallado.has(clave)) hallado.set(clave, []);
    hallado.get(clave).push(ruta);
  };

  for (let ronda = 0; ronda <= maxTransbordos; ronda++) {
    const ultimaRonda = ronda === maxTransbordos;
    const siguiente = new Map();
    for (const [parada, llegadas] of etiquetas) {
      for (const [origen, camino] of llegadas) {
        const usadas = new Set(camino.map((t) => t.linea));
        for (const punto of puntosDeSubida(parada, camino, vecinas, pos)) {
          for (const lin of porParada.get(punto) || []) {
            // The search does not take the same line twice in one trip.
            if (usadas.has(lin)) continue;
            // Holds the alighting stops already emitted from this boarding stop on this line.
            const vistas = new Set();
            const secuencia = seq.get(lin);
            for (const i of pos.get(lin + "\u0000" + punto) || []) {
              for (let k = i + 1; k < secuencia.length; k++) {
                const bajada = secuencia[k];
                // The search drops a return to the starting stop (circular lines).
                if (bajada === origen || bajada === punto || vistas.has(bajada)) continue;
                vistas.add(bajada);
                const esDestino = destinosSet.has(bajada);
                if (ultimaRonda) {
                  if (esDestino) anotar(origen, bajada, [...camino, tramo(lin, punto, bajada)]);
                  continue;
                }
                const cola = siguiente.get(bajada);
                const cabe = cola === undefined || cola.length < CAMINOS_POR_PARADA;
                if (!esDestino && !cabe) continue;
                const ruta = [...camino, tramo(lin, punto, bajada)];
                if (esDestino) anotar(origen, bajada, [...ruta]);
                if (cabe) {
                  if (cola === undefined) siguiente.set(bajada, [[origen, ruta]]);
                  else cola.push([origen, ruta]);
                }
              }
            }
          }
        }
      }
    }
    etiquetas = siguiente;
    if (etiquetas.size === 0) break;
  }

  const salida = [];
  for (const rutas of hallado.values()) salida.push(...mejores(rutas, seq));
  return salida;
}

// Returns the routes from the origin stop to the destination stop with <= maxTransbordos.
export function planificar(origen, destino, red, activas, maxTransbordos = 2) {
  if (origen === destino) return [];
  return planificarMuchos([origen], [destino], red, activas, maxTransbordos);
}

function paradasTramo(t, seq) {
  const [i, j] = tramoEnSecuencia(seq.get(t.linea), t.subir, t.bajar);
  return j - i;
}

// Returns the best routes between one origin and one destination.
// Keeps the minimum number of transfers and one route per combination of lines and transfer type.
// Sorts by number of legs, then by stops ridden.
function mejores(rutas, seq, limite = 6) {
  if (rutas.length === 0) return [];
  const minimo = Math.min(...rutas.map((r) => r.length));
  const mejor = new Map();
  for (const ruta of rutas) {
    if (ruta.length > minimo) continue;
    const lineas = ruta.map((t) => t.linea);
    const andando = [];
    for (let k = 0; k + 1 < ruta.length; k++) andando.push(ruta[k].bajar !== ruta[k + 1].subir);
    const clave = JSON.stringify([lineas, andando]);
    let coste = 0;
    for (const t of ruta) coste += paradasTramo(t, seq);
    const previo = mejor.get(clave);
    if (previo === undefined || coste < previo[0]) mejor.set(clave, [coste, ruta]);
  }
  const ordenadas = [...mejor.values()].sort(
    (a, b) => a[1].length - b[1].length || a[0] - b[0],
  );
  return ordenadas.slice(0, limite).map(([, ruta]) => ruta);
}
