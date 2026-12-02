import json
import os
import random
import shutil
import subprocess
import tempfile
import unittest
from itertools import product
from pathlib import Path

from badabus import frecuencias, planner, ranking

BASE_DIR = Path(__file__).resolve().parent.parent
RUNNER = BASE_DIR / "tests" / "paridad.mjs"
DATA_DIR = BASE_DIR / "data"
SEMILLA = 20261202
CASOS_CON_DATOS = 30

# Synthetic network. Each line covers one case of the planner.
RED = {
    "1": ["A", "B", "C", "D", "E"],
    "2": ["C", "F", "G", "H"],
    "3": ["H", "I", "J"],
    "6": ["A", "F"],
    "7": ["E", "D", "C", "B", "A"],
    "C1": ["K", "L", "M", "K"],
    "R": ["P", "Q", "R", "Q", "S"],
    "4": ["X", "Y"],
    "5": ["Z", "W"],
    "10": ["200", "30", "1000", "5"],
    "11": ["1000", "7", "200"],
    "a": ["S1", "pa", "qa"],
    "b": ["pa", "qa", "E1"],
    "t": ["T", "U"],
    **{f"h{i}": ["O", f"m{i}", f"n{i}", "T"] for i in range(10)},
    "h7": ["O", "T"],
}
TODAS = sorted(RED)
INVERSAS = sorted(RED, reverse=True)
VECINAS = {"Y": [["Z", 0.1]], "Z": [["Y", 0.1]], "C": [["B", 0.2]], "B": [["C", 0.2]]}

CASOS = [
    ("planificar", ["A", "D", RED, TODAS]),
    ("planificar", ["A", "H", RED, TODAS]),
    ("planificar", ["A", "J", RED, TODAS]),
    ("planificar", ["A", "J", RED, TODAS, 1]),
    ("planificar", ["A", "H", RED, TODAS, 0]),
    ("planificar", ["A", "X", RED, TODAS]),
    ("planificar", ["A", "A", RED, TODAS]),
    ("planificar", ["L", "K", RED, TODAS]),
    ("planificar", ["P", "S", RED, TODAS]),
    ("planificar", ["R", "Q", RED, TODAS]),
    ("planificar", ["E", "A", RED, TODAS]),
    ("planificar", ["O", "U", RED, TODAS]),
    ("planificar", ["S1", "E1", RED, TODAS]),
    ("planificar", ["O", "U", RED, INVERSAS]),
    ("planificar_muchos", [["A", "P", "X", "O"], ["J", "S", "W", "U"], RED, INVERSAS, 2, VECINAS]),
    ("planificar", ["200", "5", RED, TODAS]),
    ("planificar", ["A", "H", RED, ["1", "3", "99", "1"]]),
    ("planificar", ["A", "H", RED, []]),
    ("planificar_muchos", [["K"], ["K"], RED, TODAS]),
    ("planificar_muchos", [["X"], ["W"], RED, TODAS]),
    ("planificar_muchos", [["X"], ["W"], RED, TODAS, 2, VECINAS]),
    ("planificar_muchos", [["X"], ["W"], RED, TODAS, 2, {}]),
    ("planificar_muchos", [["A"], ["G"], RED, TODAS, 2, VECINAS]),
    ("planificar_muchos", [["A", "P", "X"], ["J", "S", "W"], RED, TODAS, 2, VECINAS]),
    ("planificar_muchos", [["200", "1000"], ["5", "7", "30"], RED, TODAS]),
    ("planificar_muchos", [["O"], ["T", "U"], RED, TODAS]),
    ("planificar_muchos", [[], ["A"], RED, TODAS]),
    ("tramo_en_secuencia", [["P", "Q", "R", "Q", "S"], "Q", "S"]),
    ("tramo_en_secuencia", [["K", "L", "M", "K"], "K", "M"]),
    ("tramo_en_secuencia", [["A", "B"], "B", "A"]),
    ("tramo_en_secuencia", [["A", "B"], "A", "A"]),
]


# Timetables. Each line covers one form or one malformed value.
HORARIOS = {
    "FIJA": {"LV": {"desde": "07:00", "hasta": "23:20", "frecuencia_min": 20}},
    "LISTA": {"LV": {"desde": "07:00", "hasta": "23:00", "frecuencia_min": [15, 20, 12]}},
    "TRAMOS": {"LV": {
        "desde": "07:00", "hasta": "23:00", "frecuencia_min": [15, 20],
        "tramos": {
            "Norte": [
                {"desde": "07:00", "hasta": "13:00", "minutos": [0, 15, 30, 45]},
                {"desde": "13:00", "hasta": "18:00", "minutos": [0, 20, 40]},
                {"desde": "18:00", "hasta": "20:00"},
                {"desde": "18:00", "hasta": "21:00", "salidas": ["18:00", "18:50", "21:00"]},
            ],
            "Sur": [
                "not a band",
                None,
                {"desde": "07:00", "hasta": "23:00", "minutos": [5, 12, 19, 26, 33, 40, 47]},
            ],
        },
    }},
    "TRAMOS_FUERA": {"LV": {
        "desde": "07:00", "hasta": "23:00", "frecuencia_min": 30,
        "tramos": {"Norte": [{"desde": "20:00", "hasta": "21:00", "minutos": [0]}], "Sur": "x"},
        "salidas": {"Norte": ["07:00", "07:40"]},
    }},
    "SALIDAS": {"LV": {
        "desde": "06:30", "hasta": "22:45",
        "salidas": {
            "Sur": ["07:00", "07:25"],
            "Norte": ["09:30", "06:30", "08:00", "bad", None, "22:45"],
            "Una": ["10:00"],
            "Rara": "08:00",
        },
    }},
    "MAL": {"LV": {"desde": "7h", "hasta": "23:00", "frecuencia_min": "20"}},
    "SIN_HASTA": {"LV": {"desde": "07:00", "frecuencia_min": 10}},
    "VACIO": {"LV": {}},
    "NO_OBJETO": "x",
    "BOOL": {"LV": {"desde": "00:00", "hasta": "23:59", "frecuencia_min": True}},
    "LISTA_VACIA": {"LV": {"desde": "07:00", "hasta": "23:00", "frecuencia_min": []}},
    "RARA": {"LV": {"desde": " 7:0 ", "hasta": "+23:1_0", "frecuencia_min": 7.5}},
}
MINUTOS_DEL_DIA = [0, 389, 420, 430, 450, 470, 779, 780, 781, 1080, 1110, 1200, 1380, 1400, 1439]
HORAS = [
    "07:30", "7:5", " 07 : 30 ", "+1:-5", "1_0:00", "07:30:00", "", ":", "abc", None, 450,
    "07.30", "-1:30", ["07", "30"], {"a": 1}, True, "1__0:00", "_1:00",
]
CASOS_FRECUENCIAS = [
    (f"frecuencias.{fn}", [HORARIOS, linea, tipo, ahora])
    for fn, linea, tipo, ahora in product(
        ("en_servicio", "intervalo_min"),
        [*HORARIOS, "NADA", "constructor"],
        ("LV", "SAB", "constructor"),
        MINUTOS_DEL_DIA,
    )
] + [("frecuencias._minutos", [h]) for h in HORAS] + [
    ("frecuencias._intervalo_de_tramo", ["x", 450]),
    ("frecuencias._intervalo_de_tramo", [[], 450]),
    ("frecuencias._hueco_entre_salidas", [None, 450]),
    ("frecuencias._hueco_entre_salidas", [["08:00", "08:00", "09:00"], 480]),
    ("frecuencias._hueco_entre_salidas", [["08:00", "08:10", "09:00"], 600]),
    ("frecuencias.en_servicio", [{}, "FIJA", "LV", 450]),
] + [
    ("frecuencias.cargar_datos", [datos])
    for datos in ({"lineas": HORARIOS}, {"otra": 1}, [], "x", None, {"lineas": [1]}, {"lineas": None}, {"lineas": 0})
]


def _barrido(lineas, nombres, tipos, minutos_del_dia):
    """Calls en_servicio and intervalo_min for each line, day type and minute, in that order."""
    return [
        [
            frecuencias.en_servicio(lineas, linea, tipo, m),
            frecuencias.intervalo_min(lineas, linea, tipo, m),
        ]
        for linea, tipo, m in product(nombres, tipos, minutos_del_dia)
    ]


def _cargar_datos(datos):
    """Writes the data to a file and reads it back with frecuencias.cargar."""
    with tempfile.TemporaryDirectory() as d:
        Path(d, frecuencias.FICHERO).write_text(json.dumps(datos), encoding="utf-8")
        return frecuencias.cargar(Path(d))


MODULOS = {"frecuencias": frecuencias, "planner": planner}


def ejecutar_js(llamadas: list) -> list:
    """Runs the calls in Node and returns the results."""
    salida = subprocess.run(
        ["node", str(RUNNER)],
        input=json.dumps(llamadas),
        capture_output=True,
        text=True,
        check=True,
        timeout=300,
    )
    return json.loads(salida.stdout)


def ejecutar_py(fn: str, args: list):
    """Runs one call in Python."""
    if fn == "frecuencias.cargar_datos":
        return _cargar_datos(*args)
    if fn == "frecuencias.barrido":
        return _barrido(*args)
    modulo, _, nombre = fn.rpartition(".")
    return getattr(MODULOS[modulo or "planner"], nombre)(*args)


def _enteros(valor):
    """Converts floats with an integer value to int, also inside lists and dicts."""
    if isinstance(valor, float) and valor.is_integer():
        return int(valor)
    if isinstance(valor, list):
        return [_enteros(v) for v in valor]
    if isinstance(valor, dict):
        return {k: _enteros(v) for k, v in valor.items()}
    return valor


def como_json(valor) -> str:
    """Serializes a value with key order and list order included. 20.0 and 20 give the same text."""
    return json.dumps(_enteros(valor), ensure_ascii=False)


class ParidadJS(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if shutil.which("node") is None:
            if os.environ.get("CI"):
                raise RuntimeError("Node is not installed")
            raise unittest.SkipTest("Node is not installed")

    def comparar(self, casos: list) -> None:
        llamadas = [{"fn": fn, "args": args} for fn, args in casos]
        resultados_js = ejecutar_js(llamadas)
        self.assertEqual(len(resultados_js), len(casos))
        for indice, ((fn, args), resultado_js) in enumerate(zip(casos, resultados_js, strict=True)):
            with self.subTest(fn=fn, caso=indice, args=json.dumps(args)[-80:]):
                self.assertEqual(como_json(ejecutar_py(fn, args)), como_json(resultado_js))


class TestParidadFrecuencias(ParidadJS):
    def test_horarios(self):
        self.comparar(CASOS_FRECUENCIAS)

    @unittest.skipUnless((DATA_DIR / frecuencias.FICHERO).exists(), "data/frecuencias.json is not on disk")
    def test_horarios_reales(self):
        lineas = frecuencias.cargar(DATA_DIR)
        self.assertTrue(lineas)
        args = [lineas, list(lineas), ["LV", "SAB", "DOM"], list(range(24 * 60))]
        filas_py = _barrido(*args)
        (filas_js,) = ejecutar_js([{"fn": "frecuencias.barrido", "args": args}])
        self.assertEqual(len(filas_js), len(filas_py))
        diferencias = [
            (linea, tipo, m, py, js)
            for (linea, tipo, m), py, js in zip(product(*args[1:]), filas_py, filas_js, strict=True)
            if como_json(py) != como_json(js)
        ]
        self.assertEqual(diferencias[:5], [])

    def test_los_horarios_cubren_cada_rama(self):
        intervalo = frecuencias.intervalo_min
        self.assertEqual(intervalo(HORARIOS, "TRAMOS", "LV", 450), 60 / 4)
        self.assertEqual(intervalo(HORARIOS, "TRAMOS", "LV", 800), 60 / 3)
        self.assertEqual(intervalo(HORARIOS, "TRAMOS", "LV", 1110), 50.0)
        self.assertEqual(intervalo(HORARIOS, "TRAMOS", "LV", 1380), 60 / 7)
        self.assertEqual(intervalo(HORARIOS, "TRAMOS_FUERA", "LV", 430), 40.0)
        self.assertEqual(intervalo(HORARIOS, "TRAMOS_FUERA", "LV", 1200), 60.0)
        self.assertEqual(intervalo(HORARIOS, "SALIDAS", "LV", 1439), 795.0)
        self.assertEqual(intervalo(HORARIOS, "BOOL", "LV", 0), 1.0)
        self.assertEqual(intervalo(HORARIOS, "RARA", "LV", 0), 7.5)


class TestParidadPlanner(ParidadJS):

    def test_red_sintetica(self):
        self.comparar(CASOS)

    def test_la_red_sintetica_cubre_los_topes_y_el_empate(self):
        # Line h7 is the eighth line that reaches T and the shortest one.
        self.assertEqual(planner.CAMINOS_POR_PARADA, 8)
        rutas = planner.planificar("O", "U", RED, TODAS)
        self.assertEqual(len(rutas), 6)
        self.assertEqual(rutas[0][0]["linea"], "h7")
        # The transfers at pa and qa cost the same. The first one found stays.
        rutas = planner.planificar("S1", "E1", RED, TODAS)
        self.assertEqual([t["bajar"] for t in rutas[0]], ["pa", "E1"])

    @unittest.skipUnless(
        all((DATA_DIR / n).exists() for n in ("red.json", "dias.json", "paradas.json")),
        "data/ is not on disk",
    )
    def test_datos_reales(self):
        red, dias = planner.cargar_datos(DATA_DIR)
        paradas = ranking.cargar_paradas(DATA_DIR)
        vecinas = {p: [list(v) for v in vs] for p, vs in ranking.vecindad(paradas).items()}
        activas = sorted(dias.get("LV") or {lin for lins in dias.values() for lin in lins})
        ids = sorted(paradas)
        azar = random.Random(SEMILLA)
        casos = []
        for _ in range(CASOS_CON_DATOS):
            origen, destino = azar.sample(ids, 2)
            origenes = [p for p, _ in ranking.paradas_cercanas(*paradas[origen], paradas)]
            destinos = [p for p, _ in ranking.paradas_cercanas(*paradas[destino], paradas)]
            casos.append(("planificar_muchos", [origenes, destinos, red, activas, 2, vecinas]))
        self.comparar(casos)


if __name__ == "__main__":
    unittest.main()
