import contextlib
import io
import json
import math
import os
import random
import shutil
import subprocess
import tempfile
import unittest
import zlib
from datetime import date, datetime
from itertools import product
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from urllib.parse import urlencode

from badabus import bus_data_api as api
from badabus import dia, frecuencias, geocoder, planner, ranking, server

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


# Encoding of the values that JSON does not have. tests/paridad.mjs uses the same encoding.
INF = "__inf__"
NAN = "__nan__"


def mapa(d: dict) -> dict:
    """Encodes a dict whose key order matters. JS receives a Map."""
    return {"__mapa__": [[k, mapa(v) if isinstance(v, dict) else v] for k, v in d.items()]}


def codificar_reales(reales: dict) -> dict:
    """Encodes the {(line, a, b): km} dict of distancias_por_tramo."""
    return {"__reales__": [[*k, v] for k, v in reales.items()]}


def revivir(valor):
    """Decodes the encoded values, also inside lists and dicts."""
    if valor == INF:
        return math.inf
    if valor == NAN:
        return math.nan
    if isinstance(valor, list):
        return [revivir(v) for v in valor]
    if isinstance(valor, dict):
        if list(valor) == ["__mapa__"]:
            return {k: revivir(v) for k, v in valor["__mapa__"]}
        if list(valor) == ["__conjunto__"]:
            return set(revivir(valor["__conjunto__"]))
        if list(valor) == ["__reales__"]:
            return {(lin, a, b): km for lin, a, b, km in valor["__reales__"]}
        return {k: revivir(v) for k, v in valor.items()}
    return valor


# Synthetic network with coordinates for ranking. The ids are numeric text out of order,
# so a plain JS object would reorder them. Stop "99" has no coordinates.
PARADAS_R = {
    "30": (38.8700, -6.9800),
    "4": (38.8700, -6.9775),
    "115": (38.8700, -6.9750),
    "2": (38.8700, -6.9725),
    "77": (38.8700, -6.9700),
    "9": (38.8720, -6.9750),
    "10": (38.8740, -6.9750),
    "11": (38.8740, -6.9725),
    "12": (38.8721, -6.9726),
    "5": (38.8760, -6.9725),
    "6": (38.8760, -6.9700),
    "40": (38.8680, -6.9790),
    "41": (38.8685, -6.9780),
    "42": (38.8690, -6.9770),
    "60": (38.8710, -6.9790),
    "61": (38.8715, -6.9760),
    "8": (38.8700, -6.9775),
    # Stops on one latitude with dyadic longitudes. The distances between them are exact multiples.
    "300": (38.875, -6.96875),
    "301": (38.875, -6.96875 + 2 ** -7),
    "302": (38.8765, -6.96875),
    "303": (38.8765, -6.96875 + 2 ** -8),
}
RED_R = {
    "1": ["30", "4", "115", "2", "77"],
    "M3": ["4", "115", "2"],
    "2": ["115", "9", "10", "11"],
    "6": ["2", "12", "11", "5"],
    "4": ["77", "6", "5"],
    "N": ["10", "5", "6"],
    "L": ["30", "99", "4", "8", "2"],
    "7": ["2", "11"],
    "Q": ["300", "301"],
    "T": ["302", "303"],
    "E0": ["30", "77"],
    "E1": ["30", "6"],
    "C1": ["40", "41", "4", "42", "40"],
    "R": ["60", "4", "61", "4", "2"],
    "B": ["9", "12", "6"],
}
SHAPES_R = {
    "1": {
        "1": [[38.8700, -6.9800], [38.8702, -6.9788], [38.8700, -6.9775], {"lat": "38.8701", "lon": -6.9762},
              [38.8700, -6.9750], [38.8700, -6.9738], [38.8700, -6.9725], [38.8700, -6.9700]],
        "2": [[38.8700, -6.9700], [38.8700, -6.9725], [38.8700, -6.9750], [38.8700, -6.9775], [38.8700, -6.9800]],
        "3": [[38.8700, -6.9800], [38.8700, -6.9776], [38.8700, -6.9778], [38.8700, -6.9750],
              [38.8700, -6.9738], [38.8700, -6.9725], [38.8700, -6.9700]],
    },
    "L": {"1": [[38.8700, -6.9800], [38.8700, -6.9775], [38.8700, -6.9725]]},
    # Two shape points at the same distance from stop 300: the first one is the hit.
    "Q": {"1": [[38.875, -6.96875 - 2 ** -8], [38.875, -6.96875 - 2 ** -11], [38.875, -6.96875 + 2 ** -11],
                [38.875, -6.96875 + 2 ** -7]]},
    # The road distance is exactly 3 times the straight distance.
    "T": {"1": [[38.8765, -6.96875], [38.8765, -6.96875 - 2 ** -8], [38.8765, -6.96875 + 2 ** -8]]},
    "2": {"1": [[38.8700, -6.9750], [38.8720, -6.9750], None, [1], {"lat": None, "lon": 1},
                ["x", 2], [38.8730, -6.9752], [38.8740, -6.9750], [38.8740, -6.9725]]},
    "6": {"1": [[38.8700, -6.9725]]},
    "R": {"1": [[38.8710, -6.9790], [38.8700, -6.9775], [38.8715, -6.9760], [38.8700, -6.9775],
                [38.8700, -6.9725]]},
    "N": None,
    "C1": {"1": [[38.8680, -6.9790], [38.8685, -6.9780], [38.8700, -6.9775], [38.8690, -6.9770],
                 [38.8680, -6.9790]]},
}
HORARIOS_R = {
    "1": {"LV": {"desde": "07:00", "hasta": "23:00", "frecuencia_min": 10}},
    "M3": {"LV": {"desde": "07:00", "hasta": "09:00", "frecuencia_min": 20}},
    "2": {"LV": {"desde": "06:00", "hasta": "23:59", "frecuencia_min": [15, 20]},
          "SAB": {"desde": "08:00", "hasta": "14:00", "frecuencia_min": 30}},
    "4": {"SAB": {"desde": "07:00", "hasta": "22:00", "frecuencia_min": 12}},
    "B": {"LV": {"desde": "07:00", "hasta": "23:00", "frecuencia_min": 7}},
    "R": {"LV": {"desde": "07:00", "hasta": "23:00", "frecuencia_min": 9}},
    "C1": {"LV": {"desde": "07:00", "hasta": "08:10", "frecuencia_min": 15}},
}
REALES_R = ranking.distancias_por_tramo(RED_R, PARADAS_R, SHAPES_R)
VECINAS_R = {p: [list(v) for v in vs] for p, vs in ranking.vecindad(PARADAS_R).items()}
# Live waits. They cover a wait at the boarding stop, upstream and downstream of it,
# Infinity, an ambiguous stop, a stop off the line, and the ties of round().
ESPERAS_R = [
    {},
    {"30": {"1": 2.5, "L": INF}, "115": {"2": 3.5, "M3": 0.125, "1": 1.0}, "77": {"4": 4.0}},
    {"4": {"1": 6.0, "R": 2.0, "C1": 0.375, "M3": 9.0}, "2": {"6": 1.0, "1": 0.0}, "9": {"B": 12.0, "2": 2.675}},
    {"10": {"N": 3.0, "2": 1.0}, "5": {"4": 0.5}, "60": {"R": 5.0}, "61": {"R": 1.0}, "6": {"B": 30.0}},
    {"2": {"6": 20.0, "1": 17.5, "M3": 1.5}, "12": {"B": 0.0, "6": 8.0}, "11": {"6": INF}},
]
ANDANDO_R = [
    ({}, {}),
    ({"30": 0.0, "4": 0.25, "60": 0.3, "40": 0.2}, {"77": 0.1, "11": 0.0, "5": 0.4, "6": 0.2}),
    ({"115": 0.15, "2": 0.05}, {"11": 0.2, "10": 0.35, "6": 0.0}),
    ({}, {"5": 0.3}),
]
MOMENTOS_R = [("LV", 480), ("LV", 535), ("LV", 1430), ("SAB", 840), ("DOM", 480), (None, 480), ("LV", None)]
VIAJES_R = [
    (["30", "4", "60", "40"], ["77", "11", "5", "6"]),
    (["115", "2"], ["11", "10", "6"]),
    (["4"], ["2"]),
    (["30"], ["5"]),
    (["4"], ["11"]),
]
RUTAS_A_MANO = [
    [{"linea": "R", "subir": "4", "bajar": "2"}, {"linea": "6", "subir": "2", "bajar": "5"}],
    [{"linea": "R", "subir": "60", "bajar": "61"}],
    [{"linea": "C1", "subir": "41", "bajar": "40"}],
    [{"linea": "1", "subir": "30", "bajar": "4"}, {"linea": "L", "subir": "4", "bajar": "2"}],
    [{"linea": "1", "subir": "30", "bajar": "115"}, {"linea": "B", "subir": "9", "bajar": "6"}],
    [{"linea": "M3", "subir": "4", "bajar": "2"}, {"linea": "6", "subir": "12", "bajar": "11"}],
    [{"linea": "L", "subir": "30", "bajar": "2"}],
    [{"linea": "1", "subir": "4", "bajar": "2"}, {"linea": "6", "subir": "2", "bajar": "11"}],
    [{"linea": "M3", "subir": "4", "bajar": "2"}, {"linea": "7", "subir": "2", "bajar": "11"}],
    [{"linea": "R", "subir": "4", "bajar": "2"}, {"linea": "6", "subir": "2", "bajar": "11"}],
]

# Scored routes for the filters, as lists of fields in the order of Puntuada.
# Equal `comparable` values check the tie-breaks of _orden.


def _puntuada(comparable, andando, lineas, paradas_ruta, espera=1.0, aviso=None, alternativas=None):
    ruta = [{"linea": lin, "subir": a, "bajar": b} for lin, (a, b) in zip(lineas, paradas_ruta, strict=True)]
    for i, alt in (alternativas or {}).items():
        ruta[i]["alternativas"] = alt
    return [comparable, comparable, 3.0, espera, None, andando, 0.0, aviso, ruta]


PUNTUADAS_R = [
    _puntuada(20.0, 3.0, ["1", "2"], [("A", "B"), ("B", "C")]),
    _puntuada(20.0, 1.0, ["1"], [("A", "C")]),
    _puntuada(20.0, 2.0, ["M3"], [("A", "C")]),
    _puntuada(20.0, 0.5, ["B"], [("A", "D")]),
    _puntuada(20.0, 2.0, ["7", "2"], [("A", "B"), ("B", "C")]),
    _puntuada(19.0, 4.0, ["6", "4"], [("A", "B"), ("B", "C")], espera=None),
    _puntuada(25.0, 0.5, ["6", "B"], [("A", "B"), ("B", "C")]),
    _puntuada(18.0, 1.0, ["6"], [("A", "C")], aviso="fuera_de_servicio"),
    _puntuada(21.0, 1.0, ["4"], [("A", "C")]),
    _puntuada(22.0, 1.0, ["M3"], [("D", "C")], alternativas={0: ["1"]}),
    _puntuada(21.5, 1.0, ["1"], [("D", "E")], alternativas={0: ["M3"]}),
    _puntuada(20.0, 2.0, ["1", "2", "B"], [("A", "B"), ("B", "C"), ("C", "D")]),
]
CASOS_FILTROS = [
    (f"ranking.{fn}", [filas])
    for fn in ("_fusionar_por_paradas", "_sin_dominadas", "_sin_rodeos", "_una_por_combinacion")
    for filas in (PUNTUADAS_R, PUNTUADAS_R[::-1], PUNTUADAS_R[:1], [])
]


def _horario_empate():
    """Timetables that make `comparable` of one route equal to a target, to test the ties of puntuar.

    Route E1 has no live wait, so its `comparable` is viaje + andando * PESO_ANDANDO + frecuencia / 2.
    The frequency of its line is chosen so that this sum is exactly 1.5 times the best route.
    """
    mejor = ranking.puntuar([RUTAS_EMPATE[0]], RED_R, PARADAS_R, {}, None, None, HORARIOS_EMPATE, "LV", 600, REALES_R)
    assert mejor and mejor[0]["aviso_espera"] == "sin_datos"
    viaje = ranking.minutos_viaje(RUTAS_EMPATE[0], RED_R, PARADAS_R, REALES_R)
    objetivo = (viaje + HORARIOS_EMPATE["E0"]["LV"]["frecuencia_min"] / 2) * ranking.FACTOR_DESCARTE
    viaje_e1 = ranking.minutos_viaje(RUTAS_EMPATE[1], RED_R, PARADAS_R, REALES_R)
    mitad = objetivo - viaje_e1
    assert viaje_e1 + mitad == objetivo
    return {**HORARIOS_EMPATE, "E1": {"LV": {"desde": "07:00", "hasta": "23:00", "frecuencia_min": mitad * 2}}}


HORARIOS_EMPATE = {"E0": {"LV": {"desde": "07:00", "hasta": "23:00", "frecuencia_min": 10}}}
RUTAS_EMPATE = [
    [{"linea": "E0", "subir": "30", "bajar": "77"}],
    [{"linea": "E1", "subir": "30", "bajar": "6"}],
]


def _rutas_r(origenes, destinos, tipo):
    activas = [lin for lin in RED_R if tipo != "DOM" or lin in ("1", "2", "6", "R")]
    return planner.planificar_muchos(origenes, destinos, RED_R, activas, 2, VECINAS_R)


def _casos_puntuar():
    casos = []
    for (origenes, destinos), (ao, ad), esperas, (tipo, ahora) in product(
        VIAJES_R, ANDANDO_R, ESPERAS_R, MOMENTOS_R
    ):
        rutas = _rutas_r(origenes, destinos, tipo)
        casos.append(("ranking.puntuar", [
            rutas, RED_R, mapa(PARADAS_R), mapa(esperas), mapa(ao), mapa(ad),
            HORARIOS_R, tipo, ahora, codificar_reales(REALES_R),
        ]))
    for esperas, (tipo, ahora) in product(ESPERAS_R, MOMENTOS_R):
        casos.append(("ranking.puntuar", [
            RUTAS_A_MANO, RED_R, mapa(PARADAS_R), mapa(esperas), mapa(ANDANDO_R[1][0]), None,
            HORARIOS_R, tipo, ahora, codificar_reales(REALES_R),
        ]))
    rutas = _rutas_r(["30"], ["5"], "LV")
    casos += [
        ("ranking.puntuar", [rutas, RED_R, mapa({}), mapa({}), None, None, None, None, None, None]),
        ("ranking.puntuar", [rutas[:2], RED_R, mapa({}), mapa({})]),
        ("ranking.puntuar", [[], RED_R, mapa(PARADAS_R), mapa({})]),
        ("ranking.puntuar", [RUTAS_EMPATE, RED_R, mapa(PARADAS_R), mapa({}), None, None, _horario_empate(), "LV", 600,
                             codificar_reales(REALES_R)]),
        ("ranking.puntuar", [
            [[{"linea": lin, "subir": a, "bajar": b}] for a, b in (("4", "115"), ("115", "2")) for lin in ("1", "M3")],
            RED_R, mapa(PARADAS_R), mapa({"4": {"1": 1.0, "M3": 9.0}, "115": {"1": 9.0, "M3": 0.5}}),
            None, None, None, None, None, codificar_reales(REALES_R),
        ]),
        ("ranking.puntuar", [[RUTAS_A_MANO[2], RUTAS_A_MANO[5]], RED_R, mapa(PARADAS_R), mapa(ESPERAS_R[2]),
                             None, None, HORARIOS_R, "LV", 600]),
        ("ranking.puntuar", [rutas, RED_R, mapa(PARADAS_R), mapa(ESPERAS_R[1])]),
        ("ranking.puntuar", [rutas, RED_R, mapa(PARADAS_R), mapa(ESPERAS_R[2]), None, None, {}, "LV", 480]),
        ("ranking.puntuar", [rutas, RED_R, mapa(PARADAS_R), mapa(ESPERAS_R[2]), None, None, HORARIOS_R, "", 480]),
    ]
    return casos


VALORES_REDONDEO = [
    0.5, 1.5, 2.5, -0.5, -1.5, -2.5, 0.49999999999999994, 2.5000000000000004, 0.0, -0.0, 7.0,
    0.125, 0.375, 0.625, 0.875, 1.125, 2.675, 1.005, 0.115, -0.125, -2.675, 0.001, -0.001,
    12.345, 1e-9, 1234567.125, 999.995, 0.045, 33.333333333333336,
]
TIEMPOS_R = [
    {"linea": "LÍNEA 2", "tiempo": "4 Minutos."},
    {"linea": "línea   1", "tiempo": "Próximo."},
    {"linea": "Linea\x1c1", "tiempo": "PROXIMO"},
    {"linea": "LıNEA BGM1", "tiempo": "sin datos"},
    {"linea": "LİNEA\x85BGM2", "tiempo": "12 min, 3 min"},
    {"linea": "\ufeffLÍNEA 2", "tiempo": "\u0664\uff15 min"},
    {"linea": "  BGM1  ", "tiempo": "07"},
    {"linea": "LÍNEA 2", "tiempo": "1 minuto"},
    {"tiempo": "2"},
    {"linea": None, "tiempo": None},
    {"linea": 4, "tiempo": True},
    {"linea": "LÍNEAX", "tiempo": "próximo"},
    {"linea": "LÍNEA 2\t", "tiempo": "pRóXiMo"},
    {"linea": "LÍNEA\u3000N", "tiempo": "\U0001d7d9 min"},
    {"linea": "1", "tiempo": "PRÓXİMO"},
    {"linea": "2", "tiempo": "próxımo"},
]
CASOS_RANKING = [
    ("ranking.distancia_km", [a, b])
    for a, b in product(list(PARADAS_R.values())[:6], list(PARADAS_R.values())[3:9])
] + [
    ("ranking._puntos", [SHAPES_R["2"]["1"]]),
    ("ranking._puntos", [[{"lat": " 38.5 ", "lon": "-6_9.5"}, {"lat": "1e1", "lon": "inf"}, ["1.", ".5", 9],
                         [True, False], {"lat": "", "lon": 1}, {"lat": "1__0", "lon": 1}, {"lon": 1},
                         {"lat": "-nan", "lon": "1_0"}, {"lat": "+.5e-1_0", "lon": "\u20031"}]]),
    ("ranking._pasos_en_trazado", [PARADAS_R["4"], SHAPES_R["R"]["1"]]),
    ("ranking._pasos_en_trazado", [PARADAS_R["4"], SHAPES_R["R"]["1"], 0.2]),
    ("ranking._pasos_en_trazado", [PARADAS_R["6"], SHAPES_R["1"]["2"]]),
    ("ranking._pasos_en_trazado", [(38.87, -6.9762), [[38.87, -6.975], [38.87, -6.9774], [38.8701, -6.975]]]),
    ("ranking.distancias_por_tramo", [RED_R, mapa(PARADAS_R), SHAPES_R]),
    ("ranking.distancias_por_tramo", [RED_R, mapa(PARADAS_R), {}]),
    ("ranking.minutos_andando", [0.0]),
    ("ranking.minutos_andando", [0.3]),
    ("ranking.vecindad", [mapa(PARADAS_R)]),
    ("ranking.vecindad", [mapa(PARADAS_R), 0.5]),
    ("ranking.vecindad", [mapa({})]),
    ("ranking.vecindad", [mapa(PARADAS_R), ranking.distancia_km(PARADAS_R["4"], PARADAS_R["115"])]),
    ("ranking.paradas_cercanas", [38.8700, -6.9760, mapa(PARADAS_R)]),
    ("ranking.paradas_cercanas", [38.8701, -6.9775, mapa(PARADAS_R)]),
    ("ranking.paradas_cercanas", [40.0, -3.7, mapa(PARADAS_R)]),
    ("ranking.km_entre_tramos", [RUTAS_A_MANO[5], mapa(PARADAS_R)]),
    ("ranking.km_entre_tramos", [RUTAS_A_MANO[0] + [{"linea": "x", "subir": "99", "bajar": "4"}], mapa(PARADAS_R)]),
    ("ranking.minutos_viaje", [RUTAS_A_MANO[3], RED_R, mapa(PARADAS_R)]),
    ("ranking.minutos_viaje", [RUTAS_A_MANO[3], RED_R, mapa(PARADAS_R), codificar_reales(REALES_R)]),
    ("ranking._km_tramo", ["1", "30", "77", RED_R, mapa(PARADAS_R), codificar_reales(REALES_R)]),
    ("ranking._minutos_tramo", ["R", "4", "2", RED_R, mapa(PARADAS_R), codificar_reales(REALES_R)]),
    ("ranking._minutos_tramo", ["L", "30", "4", RED_R, mapa({"4": PARADAS_R["4"]}), codificar_reales({})]),
    ("ranking.codigo_linea", [""]),
    ("ranking.minutos_espera", [""]),
    ("ranking.esperas_por_linea", [TIEMPOS_R]),
    ("ranking.esperas_por_linea", [[]]),
    ("ranking.paradas_ambiguas", [RED_R["R"]]),
    ("ranking.paradas_ambiguas", [RED_R["C1"]]),
    ("ranking.paradas_ambiguas", [["A", "A"]]),
    ("ranking.paradas_ambiguas", [["A"]]),
    ("ranking.redondear", [VALORES_REDONDEO]),
    ("ranking.redondear2", [VALORES_REDONDEO]),
    ("ranking._resolver_espera", ["1", [], 0.0, False, HORARIOS_R, "LV", 480]),
    ("ranking._resolver_espera", ["M3", [5.6], 0.0, False, HORARIOS_R, "LV", 535]),
    ("ranking._resolver_espera", ["M3", [3.0], 0.0, False, HORARIOS_R, "LV", 600]),
    ("ranking._resolver_espera", ["M3", [1.0, 30.0], 1.0, True, HORARIOS_R, "LV", 535]),
    ("ranking._resolver_espera", ["M3", [1.0, 4.0], 1.0, True, HORARIOS_R, "LV", 535]),
    ("ranking._resolver_espera", ["2", [-1.0, 1.0], 0.5, False, HORARIOS_R, "SAB", 480]),
    ("ranking._resolver_espera", ["2", [1.0], 0.5, True, HORARIOS_R, "SAB", 480]),
    ("ranking._resolver_espera", ["6", [3.0], 0.0, False, {}, "LV", 480]),
    ("ranking._resolver_espera", ["6", [3.0], 0.0, False, HORARIOS_R, None, 480]),
    ("ranking._espera_en_transbordos", [RUTAS_A_MANO[0], RED_R, mapa(PARADAS_R), mapa(ESPERAS_R[4]),
                                        HORARIOS_R, "LV", 480, 1.5]),
    ("ranking._espera_en_transbordos", [RUTAS_A_MANO[4], RED_R, mapa(PARADAS_R), mapa(ESPERAS_R[2]),
                                        HORARIOS_R, "LV", 480, 0.0, codificar_reales(REALES_R)]),
    ("ranking._espera_en_transbordos", [RUTAS_A_MANO[5], RED_R, mapa(PARADAS_R), mapa({}),
                                        {}, "LV", 480, 0.0]),
    ("ranking._espera_en_transbordos", [RUTAS_A_MANO[1], RED_R, mapa(PARADAS_R), mapa({}),
                                        {}, "LV", 480, 0.0]),
] + [
    ("ranking.codigo_linea", [fila.get("linea", "")]) for fila in TIEMPOS_R
] + [
    ("ranking.minutos_espera", [fila.get("tiempo", "")]) for fila in TIEMPOS_R
] + [
    ("ranking.pasadas_en_parada", [linea, parada, mapa(esperas), RED_R, mapa(PARADAS_R), reales, intervalo, indice])
    for linea, parada, indice in [
        ("1", "115", None), ("1", "2", None), ("1", "30", None), ("R", "4", None), ("R", "4", 3),
        ("R", "61", None), ("R", "2", 4), ("C1", "40", None), ("C1", "4", None), ("2", "9", None),
        ("6", "11", None), ("1", "zz", None),
    ]
    for esperas in ESPERAS_R[1:]
    for reales, intervalo in [(codificar_reales(REALES_R), 10), (None, None), (codificar_reales({}), 0)]
] + CASOS_FILTROS + _casos_puntuar()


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


def _distancias_por_tramo(*args):
    """Returns distancias_por_tramo as [[line, a, b, km]], sorted by line, a and b."""
    return sorted([*k, v] for k, v in ranking.distancias_por_tramo(*args).items())


def _filtro(fn):
    """Runs a filter of ranking on scored routes given as lists of fields."""
    return lambda filas: fn([ranking.Puntuada(*fila) for fila in filas])


ENVOLTORIOS = {
    "ranking._fusionar_por_paradas": _filtro(ranking._fusionar_por_paradas),
    "ranking._sin_dominadas": _filtro(ranking._sin_dominadas),
    "ranking._sin_rodeos": _filtro(ranking._sin_rodeos),
    "ranking._una_por_combinacion": _filtro(ranking._una_por_combinacion),
    "ranking.distancias_por_tramo": _distancias_por_tramo,
    "ranking.redondear": lambda valores: [round(x) for x in valores],
    "ranking.redondear2": lambda valores: [round(x, 2) for x in valores],
}

MODULOS = {"frecuencias": frecuencias, "planner": planner, "ranking": ranking}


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
    return revivir(json.loads(salida.stdout))


def ejecutar_py(fn: str, args: list):
    """Runs one call in Python."""
    args = revivir(args)
    if fn in ENVOLTORIOS:
        return ENVOLTORIOS[fn](*args)
    if fn == "frecuencias.cargar_datos":
        return _cargar_datos(*args)
    if fn == "frecuencias.barrido":
        return _barrido(*args)
    modulo, _, nombre = fn.rpartition(".")
    return getattr(MODULOS[modulo or "planner"], nombre)(*args)


def _enteros(valor):
    """Converts floats with an integer value to int, also inside lists and dicts.

    It also converts inf to INF, nan to NAN and a set to a sorted list.
    """
    if valor == math.inf:
        return INF
    if isinstance(valor, float) and math.isnan(valor):
        return NAN
    if isinstance(valor, float) and valor.is_integer():
        return int(valor)
    if isinstance(valor, set):
        return sorted(valor)
    if isinstance(valor, (list, tuple)):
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


class TestParidadRanking(ParidadJS):
    def test_red_sintetica(self):
        self.comparar(CASOS_RANKING)

    def test_la_red_sintetica_cubre_cada_rama(self):
        avisos = set()
        alternativas = 0
        for _, args in _casos_puntuar():
            for r in ranking.puntuar(*revivir(args)):
                avisos.add(r["aviso_espera"])
                alternativas += any("alternativas" in t for t in r["tramos"])
        self.assertEqual(avisos, {None, "sin_datos", "no_llegas", "fuera_de_servicio"})
        self.assertGreater(alternativas, 0)
        # The dyadic stops give exact ties in _pasos_en_trazado and in the 3x limit of distancias_por_tramo.
        self.assertEqual(ranking._pasos_en_trazado(PARADAS_R["300"], ranking._puntos(SHAPES_R["Q"]["1"])), [1])
        recta = ranking.distancia_km(PARADAS_R["302"], PARADAS_R["303"])
        self.assertEqual(REALES_R[("T", "302", "303")], recta * 3)
        # The tie of FACTOR_DESCARTE keeps the route.
        empate = ranking.puntuar(RUTAS_EMPATE, RED_R, PARADAS_R, {}, None, None, _horario_empate(), "LV", 600, REALES_R)
        self.assertEqual(len(empate), 2)
        # round() ties: Python rounds half to even.
        self.assertEqual(round(2.5), 2)
        self.assertEqual(round(0.125, 2), 0.12)

    @unittest.skipUnless(
        all((DATA_DIR / n).exists() for n in ("red.json", "dias.json", "paradas.json", "shapes.json")),
        "data/ is not on disk",
    )
    def test_datos_reales(self):
        red, dias = planner.cargar_datos(DATA_DIR)
        paradas = ranking.cargar_paradas(DATA_DIR)
        shapes = ranking.cargar_shapes(DATA_DIR)
        horarios = frecuencias.cargar(DATA_DIR)
        reales = ranking.distancias_por_tramo(red, paradas, shapes)
        vecinas = ranking.vecindad(paradas)
        casos = [
            ("ranking.distancias_por_tramo", [red, mapa(paradas), shapes]),
            ("ranking.vecindad", [mapa(paradas)]),
        ]
        ids = sorted(paradas)
        azar = random.Random(SEMILLA)
        for n in range(CASOS_CON_DATOS):
            a, b = azar.sample(ids, 2)
            po = (paradas[a][0] + azar.uniform(-0.002, 0.002), paradas[a][1] + azar.uniform(-0.002, 0.002))
            pd = (paradas[b][0] + azar.uniform(-0.002, 0.002), paradas[b][1] + azar.uniform(-0.002, 0.002))
            casos.append(("ranking.paradas_cercanas", [*po, mapa(paradas)]))
            if n >= 6:
                continue
            co = ranking.paradas_cercanas(*po, paradas)
            cd = ranking.paradas_cercanas(*pd, paradas)
            tipo, ahora = [("LV", 480), ("SAB", 840), ("DOM", 1290)][n % 3]
            rutas = planner.planificar_muchos(
                [p for p, _ in co], [p for p, _ in cd], red, dias.get(tipo) or [], vecinas=vecinas)
            # Fake live waits from a hash of stop and line, as in the pass-1 script.
            esperas = {p: {lin: float(zlib.crc32(f"{p}-{lin}".encode()) % 25) for lin in red if p in red[lin]}
                       for p, _ in co[:8]}
            for viva in ({}, esperas):
                casos.append(("ranking.puntuar", [
                    rutas, red, mapa(paradas), mapa(viva), mapa(dict(co)), mapa(dict(cd)),
                    horarios, tipo, ahora, codificar_reales(reales),
                ]))
        self.comparar(casos)


# Fake network for api.js, dia.js and geocoder.js. A case gives a map {url: body}.
# A body of None is a network failure. tests/paridad.mjs builds the same fake.
URL_CONFIG = "/data/config.json"
CONFIG = {URL_CONFIG: json.dumps({"api_base": api.BUS_API_BASE, "dia_linea_id": "002_A"})}
FALLOS_API = (OSError, ValueError, KeyError, TypeError, AttributeError)


def url_api(**params) -> str:
    return f"{api.BUS_API_BASE}?{urlencode(params)}"


def _respondedor(mapa_urls: dict):
    """Returns a fetcher that answers from the map, and the list of the urls it receives."""
    pedidas = []

    def fetcher(url, timeout=10):
        pedidas.append(url)
        if url not in mapa_urls:
            raise AssertionError(f"unexpected url: {url}")
        if mapa_urls[url] is None:
            raise OSError("fake network failure")
        return mapa_urls[url].encode("utf-8")

    return fetcher, pedidas


def _tiempos(parada, mapa_urls):
    fetcher, pedidas = _respondedor(mapa_urls)
    try:
        resultado = api.parse_tiempos(api.fetch_json("tiempos", fetcher=fetcher, parada=parada))
    except FALLOS_API:
        resultado = None
    return [resultado, pedidas]


def _fetch_dia(linea, mapa_urls):
    fetcher, pedidas = _respondedor(mapa_urls)
    try:
        resultado = list(api.fetch_dia(linea, fetcher=fetcher))
    except FALLOS_API:
        resultado = None
    return [resultado, pedidas]


def _esperas_en_vivo(paradas, mapa_urls):
    """Runs esperas_en_vivo with an empty cache. The stops and the urls come back sorted."""
    fetcher, pedidas = _respondedor(mapa_urls)
    original = api.fetch_json
    server.limpiar_cache_esperas()
    try:
        with mock.patch.object(api, "fetch_json", lambda action, **p: original(action, fetcher=fetcher, **p)):
            esperas = server.esperas_en_vivo(set(paradas))
    finally:
        server.limpiar_cache_esperas()
    return [{p: esperas[p] for p in sorted(esperas)}, sorted(pedidas)]


def _con_red(fn):
    def envoltorio(*args):
        fetcher, pedidas = _respondedor(args[-1])
        return [fn(*args[:-1], fetcher=fetcher), pedidas]
    return envoltorio


ENVOLTORIOS.update({
    "api.tiempos": _tiempos,
    "api.fetch_dia": _fetch_dia,
    "api.metros_de": lambda valores: [api.metros_de(v) for v in valores],
    "api.paradas_representativas": lambda rutas, red, andando, limite: server.paradas_representativas(
        rutas, red, andando_origen=andando, limite=limite),
    "api.esperas_en_vivo": _esperas_en_vivo,
    "dia.tipo_dia_local": lambda texto: dia.tipo_dia_local(date.fromisoformat(texto)),
    "geocoder.buscar": _con_red(geocoder.buscar),
    "geocoder.direccion": _con_red(geocoder.direccion),
})


def _cuerpo(**payload) -> str:
    return json.dumps(payload, ensure_ascii=False)


FILAS_TIEMPOS = [
    {"linea": "LÍNEA 2", "distancia": "21795m", "tiempo": "4 Minutos."},
    {"linea": "L9", "distancia": "0m", "tiempo": "Próximo."},
    {"linea": "L9", "distancia": None, "tiempo": "12 Minutos."},
    {"linea": "C1", "distancia": " 1_000 m", "tiempo": ""},
    {"linea": "C2", "distancia": "\u0661\u0662m", "tiempo": "x"},
    {"linea": "M2", "distancia": 12, "tiempo": "2 Minutos."},
]
METROS = [
    "21795m", "0m", "m", "", None, "12.5m", "-3m", "+4mm", " 7 m", "7m ", "1_000m", "1__0m",
    "_1m", "\u0661\u0662m", "\u00b2m", "abc", 12, True, False, "\u00a012\u3000m",
]
URL_201 = url_api(action="tiempos", parada="201")
CASOS_API = [
    ("api.metros_de", [METROS]),
    ("api.tiempos", ["201", {**CONFIG, URL_201: _cuerpo(ok=True, data=FILAS_TIEMPOS)}]),
    ("api.tiempos", ["201", {**CONFIG, URL_201: _cuerpo(ok=True, data=[])}]),
    ("api.tiempos", ["201", {**CONFIG, URL_201: _cuerpo(ok=False, data=[])}]),
    ("api.tiempos", ["201", {**CONFIG, URL_201: _cuerpo(ok=True)}]),
    ("api.tiempos", ["201", {**CONFIG, URL_201: _cuerpo(data=[])}]),
    ("api.tiempos", ["201", {**CONFIG, URL_201: _cuerpo(ok=0, data=[])}]),
    ("api.tiempos", ["201", {**CONFIG, URL_201: _cuerpo(ok="", data=[])}]),
    ("api.tiempos", ["201", {**CONFIG, URL_201: _cuerpo(ok=[], data=[])}]),
    ("api.tiempos", ["201", {**CONFIG, URL_201: _cuerpo(ok=None, data=[])}]),
    ("api.tiempos", ["201", {**CONFIG, URL_201: _cuerpo(ok=[0], data=[])}]),
    ("api.tiempos", ["201", {**CONFIG, URL_201: _cuerpo(ok=1, data=[{"distancia": "1m", "tiempo": ""}])}]),
    ("api.tiempos", ["201", {**CONFIG, URL_201: "not json"}]),
    ("api.tiempos", ["201", {**CONFIG, URL_201: None}]),
    ("api.tiempos", ["0042", {**CONFIG, url_api(action="tiempos", parada="0042"): _cuerpo(ok=True, data=[])}]),
] + [
    ("api.fetch_dia", ["002_A", {**CONFIG, url_api(action="correspondencias", linea="002_A"): cuerpo}])
    for cuerpo in (
        _cuerpo(ok=True, current_tipo_dia="LV", etiqueta_dia="Horario L - V", data={}),
        _cuerpo(ok=True),
        _cuerpo(ok=True, current_tipo_dia=None, etiqueta_dia=""),
        _cuerpo(ok=False, current_tipo_dia="LV"),
        "[]",
        "nope",
        None,
    )
] + [
    ("dia.tipo_dia_local", [f"2026-07-{d}"]) for d in range(20, 27)
] + [
    ("dia.tipo_dia_local", ["2028-02-29"]),
    ("dia.tipo_dia_local", ["2026-12-31"]),
]

# Network for paradas_representativas. "B" repeats in the middle of line 2, so it is ambiguous.
# "G" closes the loop of line 3, so it is not ambiguous.
RED_REP = {
    "1": ["A", "B", "C", "D", "E"],
    "2": ["B", "X", "B", "F"],
    "3": ["G", "H", "I", "G"],
    "4": ["J", "K"],
    "5": ["L", "M"],
    "6": ["N", "P"],
    "7": ["Q", "R"],
    "8": ["S", "T", "U", "T", "V"],
}


def _ruta(*tramos):
    return [{"linea": lin, "subir": s, "bajar": b} for lin, s, b in tramos]


RUTAS_REP = [
    _ruta(("1", "A", "E")),
    _ruta(("1", "C", "E")),
    _ruta(("1", "B", "D"), ("4", "J", "K")),
    _ruta(("2", "B", "F")),
    _ruta(("2", "X", "F")),
    _ruta(("3", "G", "I")),
    _ruta(("3", "H", "I")),
    _ruta(("4", "J", "K")),
    _ruta(("5", "L", "M")),
    _ruta(("6", "N", "P")),
    _ruta(("7", "Q", "R")),
    _ruta(("9", "Z", "Y")),
    _ruta(("8", "S", "V")),
    _ruta(("8", "T", "V")),
    [],
]
ANDANDO_REP = {"A": 0.5, "C": 0.1, "B": 0.4, "X": 0.4, "G": 0.3, "J": 0.2, "L": 0.6, "N": 0.6, "Q": 0.05}
CASOS_REPRESENTATIVAS = [
    ("api.paradas_representativas", [RUTAS_REP, RED_REP, mapa(ANDANDO_REP), limite])
    for limite in (None, 0, 1, 3, 6, 20)
] + [
    ("api.paradas_representativas", [RUTAS_REP, RED_REP, None, 6]),
    ("api.paradas_representativas", [[_ruta(("2", "B", "F"))], RED_REP, None, None]),
    ("api.paradas_representativas", [[], RED_REP, None, 6]),
]
CASOS_ESPERAS = [
    ("api.esperas_en_vivo", [["201", "5", "30", "7"], {
        **CONFIG,
        URL_201: _cuerpo(ok=True, data=FILAS_TIEMPOS),
        url_api(action="tiempos", parada="5"): None,
        url_api(action="tiempos", parada="30"): _cuerpo(ok=False),
        url_api(action="tiempos", parada="7"): _cuerpo(
            ok=True, data=[{"linea": "L1", "distancia": "1m", "tiempo": "No disponible"}]),
    }]),
    ("api.esperas_en_vivo", [[], dict(CONFIG)]),
]


def url_photon(texto: str) -> str:
    query = urlencode({"q": texto, "limit": geocoder.LIMITE, "lat": geocoder.CENTRO_LAT,
                       "lon": geocoder.CENTRO_LON, "bbox": geocoder.BBOX})
    return f"{geocoder.PHOTON}api/?{query}"


def url_carto(texto: str) -> str:
    query = urlencode({"q": f"{texto}, {geocoder.MUNICIPIO}", "limit": geocoder.LIMITE})
    return f"{geocoder.CARTOCIUDAD}candidates?{query}"


def url_photon_inversa(lat, lon) -> str:
    return f"{geocoder.PHOTON}reverse?{urlencode({'lat': lat, 'lon': lon, 'limit': 1})}"


def url_carto_inversa(lat, lon) -> str:
    return f"{geocoder.CARTOCIUDAD}reverseGeocode?{urlencode({'lat': lat, 'lon': lon})}"


def _rasgo(props, coords=(-6.97, 38.88)):
    rasgo = {"properties": props}
    if coords is not None:
        rasgo["geometry"] = {"coordinates": list(coords)}
    return rasgo


MENACHO = {"street": "Calle Menacho", "housenumber": "12", "district": "Centro", "city": "Badajoz",
           "state": "Extremadura"}
RASGOS_PHOTON = [
    _rasgo(MENACHO),
    _rasgo(MENACHO, (-6.9, 38.9)),
    _rasgo({"name": "Plaza Alta", "city": "Badajoz"}, ("-6.971", " 38.881 ")),
    _rasgo({"street": "Avenida", "housenumber": 7, "city": "Badajoz"}, (-6.96, 38.87, 5)),
    _rasgo({"street": "", "name": "", "housenumber": ""}),
    _rasgo({}),
    _rasgo({"name": "Sin geometria"}, None),
    {"properties": {"name": "Geometria nula"}, "geometry": None},
    _rasgo({"name": "Un punto"}, (-6.9,)),
    _rasgo({"name": "Texto"}, ("x", "y")),
    _rasgo({"name": "Nulo"}, (None, None)),
    _rasgo({"name": "Lista"}, ([1], [2])),
    _rasgo({"name": "Bool"}, (True, False)),
    _rasgo({"name": "Guion bajo"}, ("-6_9", "3_8.5")),
    _rasgo({"name": "Cadena"}, "ab"),
    _rasgo({"name": "Ciudad numero", "city": 5}),
    _rasgo({"street": 5, "housenumber": "2"}),
    _rasgo({"name": "Numero cero", "housenumber": 0, "district": None}),
    _rasgo({"name": "  Espacios  ", "housenumber": "  "}),
    {"geometry": {"coordinates": [-6.9, 38.9]}},
]
CANDIDATOS_CARTO = [
    {"address": "CALLE MENACHO 12", "muni": "Badajoz", "lat": 38.878, "lng": -6.971},
    {"address": "CALLE MENACHO 12", "muni": "Badajoz", "lat": 38.879, "lng": -6.972},
    {"address": "RONDA DEL PILAR", "muni": "Badajoz", "lat": 0.0, "lng": 0.0},
    {"address": "RONDA DEL PILAR, BADAJOZ", "muni": "Badajoz", "lat": "38.87", "lng": "-6.97"},
    {"address": "  CALLE X  ", "muni": "  ", "lat": "38.8", "lng": "-6.9"},
    {"address": "", "muni": "Badajoz", "lat": 38.8, "lng": -6.9},
    {"address": "", "muni": "", "lat": 38.8, "lng": -6.9},
    {"address": None, "muni": None, "lat": 38.8, "lng": -6.9},
    {"address": "NAN", "muni": "Badajoz", "lat": "nan", "lng": "-6.9"},
    {"address": "INF", "muni": "Badajoz", "lat": "inf", "lng": "-6.9"},
    {"address": "SIN LAT", "muni": "Badajoz", "lng": "-6.9"},
    {"address": "LAT NULA", "muni": "Badajoz", "lat": None, "lng": "-6.9"},
    {"address": "TEXTO", "muni": "Badajoz", "lat": "abc", "lng": "-6.9"},
    {"address": "SOLO LAT CERO", "muni": "Badajoz", "lat": 0.0, "lng": -6.9},
    "not an object",
    None,
    [1, 2],
    7,
]
TEXTO = "Menacho 12"
VACIO_PHOTON = _cuerpo(features=[])
CASOS_GEOCODER = [
    ("geocoder.buscar", [TEXTO, {url_photon(TEXTO): _cuerpo(features=RASGOS_PHOTON)}]),
    ("geocoder.buscar", [TEXTO, {url_photon(TEXTO): VACIO_PHOTON, url_carto(TEXTO): json.dumps(CANDIDATOS_CARTO)}]),
    ("geocoder.buscar", [TEXTO, {url_photon(TEXTO): None, url_carto(TEXTO): json.dumps(CANDIDATOS_CARTO[:2])}]),
    ("geocoder.buscar", [TEXTO, {url_photon(TEXTO): "<html>", url_carto(TEXTO): json.dumps(CANDIDATOS_CARTO[3:4])}]),
    ("geocoder.buscar", [TEXTO, {url_photon(TEXTO): _cuerpo(otra=1), url_carto(TEXTO): "{}"}]),
    ("geocoder.buscar", [TEXTO, {url_photon(TEXTO): _cuerpo(features=None), url_carto(TEXTO): None}]),
    ("geocoder.buscar", [TEXTO, {url_photon(TEXTO): _cuerpo(features=[_rasgo({})]), url_carto(TEXTO): "nope"}]),
    ("geocoder.buscar", [TEXTO, {url_photon(TEXTO): _cuerpo(features=[{"geometry": {"coordinates": 5}}]),
                                 url_carto(TEXTO): json.dumps(CANDIDATOS_CARTO[:1])}]),
    ("geocoder.buscar", [TEXTO, {url_photon(TEXTO): _cuerpo(features=[
        {"geometry": {"coordinates": {"a": 1}}, "properties": {"name": "Uno"}}, RASGOS_PHOTON[2]])}]),
    ("geocoder.buscar", [TEXTO, {url_photon(TEXTO): _cuerpo(features=[
        {"geometry": {"coordinates": {"a": 1, "b": 2}}, "properties": {"name": "Dos"}}, RASGOS_PHOTON[2]]),
        url_carto(TEXTO): json.dumps(CANDIDATOS_CARTO[:1])}]),
    ("geocoder.buscar", ["   ", {}]),
    ("geocoder.buscar", ["", {}]),
    ("geocoder.buscar", ["\u3000\x1f", {}]),
    ("geocoder.buscar", ["\ud800abc", {}]),
] + [
    ("geocoder.buscar", [texto, {url_photon(texto.strip()): VACIO_PHOTON, url_carto(texto.strip()): "[]"}])
    for texto in (
        "  C/ Menacho, 12 (bis) *~'!  ",
        "Plaza de España ñ €",
        "a+b&c=d?e#f%g/h",
        "\u00a0tab\tx\u00a0",
        "\U0001F68C bus",
    )
] + [
    ("geocoder.direccion", [38.8777, -6.9737, {
        url_photon_inversa(38.8777, -6.9737): _cuerpo(features=RASGOS_PHOTON[:1])}]),
    ("geocoder.direccion", [38.8777, -6.9737, {
        url_photon_inversa(38.8777, -6.9737): VACIO_PHOTON,
        url_carto_inversa(38.8777, -6.9737): json.dumps(CANDIDATOS_CARTO[0])}]),
    ("geocoder.direccion", [38.8777, -6.9737, {
        url_photon_inversa(38.8777, -6.9737): _cuerpo(features=[_rasgo({})]),
        url_carto_inversa(38.8777, -6.9737): json.dumps(CANDIDATOS_CARTO[3])}]),
    ("geocoder.direccion", [38.8777, -6.9737, {
        url_photon_inversa(38.8777, -6.9737): None,
        url_carto_inversa(38.8777, -6.9737): "[]"}]),
    ("geocoder.direccion", [38.8777, -6.9737, {
        url_photon_inversa(38.8777, -6.9737): _cuerpo(features=None),
        url_carto_inversa(38.8777, -6.9737): None}]),
    ("geocoder.direccion", [38.8777, -6.9737, {
        url_photon_inversa(38.8777, -6.9737): "nope",
        url_carto_inversa(38.8777, -6.9737): "nope"}]),
    ("geocoder.direccion", [0.0, 0.0, {url_photon_inversa(0.0, 0.0): VACIO_PHOTON, url_carto_inversa(0.0, 0.0): "{}"}]),
    ("geocoder.direccion", [-0.0, 39.0, {
        url_photon_inversa(-0.0, 39.0): VACIO_PHOTON, url_carto_inversa(-0.0, 39.0): "{}"}]),
    ("geocoder.direccion", [38.1234567890123, -6.5, {
        url_photon_inversa(38.1234567890123, -6.5): _cuerpo(features=RASGOS_PHOTON[2:3])}]),
]


def _planificar_ruta(params, ficheros, tipo, hora, mapa_urls):
    """Runs the /api/plan handler on the given files, with a fake network and a fixed clock.

    Returns [HTTP status, body or None, urls asked sorted].
    """
    fetcher, pedidas = _respondedor(mapa_urls)
    original = api.fetch_json
    ahora = datetime.fromisoformat(hora)
    salida = {}

    def leer(nombre):
        if ficheros.get(nombre) is None:
            raise OSError(f"no {nombre}")
        return ficheros[nombre]

    def tipo_dia_actual():
        if tipo is None:
            raise OSError("fake day type failure")
        return tipo, ""

    manejador = server.Handler.__new__(server.Handler)
    manejador.path = "/api/plan?" + urlencode(params)
    manejador.send_bytes = lambda estado, cuerpo, _tipo: salida.update(estado=estado, cuerpo=json.loads(cuerpo))
    manejador.fail = lambda estado, _mensaje: salida.update(estado=estado, cuerpo=None)
    server.limpiar_cache_esperas()
    with (
        mock.patch.object(api, "fetch_json", lambda action, **p: original(action, fetcher=fetcher, **p)),
        mock.patch.object(ranking, "cargar_paradas",
                          lambda: {p["id"]: (p["lat"], p["lon"]) for p in leer("paradas")}),
        mock.patch.object(planner, "cargar_datos", lambda: (leer("red"), leer("dias"))),
        mock.patch.object(ranking, "cargar_shapes", lambda: ficheros.get("shapes") or {}),
        mock.patch.object(frecuencias, "cargar", lambda: (ficheros.get("frecuencias") or {}).get("lineas", {})),
        mock.patch.object(dia, "tipo_dia_actual", tipo_dia_actual),
        mock.patch.object(dia, "tipo_dia_local", lambda: dia.TIPOS_SEMANA[ahora.weekday()]),
        mock.patch.object(server, "datetime", SimpleNamespace(datetime=SimpleNamespace(now=lambda: ahora))),
        mock.patch.object(server, "_TRAMOS_REALES", None),
        mock.patch.object(server, "_VECINAS", None),
        contextlib.redirect_stdout(io.StringIO()),
    ):
        try:
            manejador.handle_plan()
        finally:
            server.limpiar_cache_esperas()
    return [salida["estado"], salida["cuerpo"], sorted(pedidas)]


ENVOLTORIOS["plan.planificar_ruta"] = _planificar_ruta

FICHEROS_PLAN = {
    "paradas": [{"id": p, "nombre": f"Parada {p}", "lat": lat, "lon": lon} for p, (lat, lon) in PARADAS_R.items()],
    "red": RED_R,
    "dias": {"LV": list(RED_R), "SAB": ["1", "2", "4", "B"], "DOM": ["1", "2", "6", "R"]},
    "shapes": SHAPES_R,
    "frecuencias": {"lineas": HORARIOS_R},
}
# Live arrivals per stop. A stop out of this map fails on the network.
LLEGADAS_PLAN = {
    "30": [("LÍNEA 1", "3 Minutos."), ("LÍNEA L", "Próximo.")],
    "4": [("LÍNEA 1", "6 Minutos."), ("LÍNEA R", "2 Minutos."), ("LÍNEA C1", "12 Minutos.")],
    "115": [("LÍNEA 2", "4 Minutos."), ("LÍNEA M3", "1 Minutos.")],
    "2": [("LÍNEA 6", "1 Minutos."), ("LÍNEA 1", "Próximo."), ("LÍNEA 7", "9 Minutos.")],
    "9": [("LÍNEA B", "12 Minutos."), ("LÍNEA 2", "3 Minutos.")],
    "10": [("LÍNEA N", "3 Minutos.")],
    "12": [("LÍNEA B", "Próximo."), ("LÍNEA 6", "8 Minutos.")],
    "60": [("LÍNEA R", "5 Minutos.")],
    "77": [("LÍNEA 4", "4 Minutos."), ("LÍNEA E0", "20 Minutos.")],
}


def _red_plan(fallan=()):
    """The fake network of the plan cases: the config and the arrivals of every stop."""
    urls = dict(CONFIG)
    for parada in list(PARADAS_R) + ["99"]:
        filas = LLEGADAS_PLAN.get(parada)
        cuerpo = None if filas is None or parada in fallan else _cuerpo(
            ok=True, data=[{"linea": lin, "distancia": "500m", "tiempo": t} for lin, t in filas])
        urls[url_api(action="tiempos", parada=parada)] = cuerpo
    return urls


def _caso_plan(params, tipo="LV", hora="2026-12-02T08:00", ficheros=None, red=None):
    return ("plan.planificar_ruta", [params, FICHEROS_PLAN if ficheros is None else ficheros, tipo, hora,
                                     _red_plan() if red is None else red])


CERCA_30 = {"origen_lat": "38.8701", "origen_lon": "-6.9801"}
CERCA_11 = {"destino_lat": "38.8742", "destino_lon": "-6.9724"}
CASOS_PLAN = [
    _caso_plan({"origen": "30", "destino": "5"}),
    _caso_plan({"origen": "30", "destino": "11"}),
    _caso_plan({"origen": "4", "destino": "11"}, hora="2026-12-02T08:55"),
    _caso_plan({**CERCA_30, **CERCA_11}),
    _caso_plan({**CERCA_30, "destino": "6"}, hora="2026-12-02T23:50"),
    _caso_plan({"origen": "115", "destino": "11"}, tipo="SAB", hora="2026-12-05T13:30"),
    _caso_plan({"origen": "30", "destino": "5"}, tipo="DOM", hora="2026-12-06T10:00"),
    _caso_plan({"origen": "30", "destino": "5"}, tipo=None, hora="2026-12-06T10:00"),
    _caso_plan({"origen": "30", "destino": "5"}, tipo="FESTIVO"),
    _caso_plan(
        {"origen": "30", "destino": "5"},
        ficheros={**FICHEROS_PLAN, "dias": {**FICHEROS_PLAN["dias"], "LV": []}},
    ),
    _caso_plan({"origen": "30", "destino": "5"}, hora="2026-12-02T22:58"),
    _caso_plan({"origen": "30", "destino": "5"}, red=_red_plan(fallan=LLEGADAS_PLAN)),
    _caso_plan({"origen": "40", "destino": "11"}, red=_red_plan(fallan=("4",))),
    _caso_plan({"origen": "30", "destino": "5"}, ficheros={**FICHEROS_PLAN, "shapes": None, "frecuencias": None}),
    _caso_plan({"origen": "30", "destino": "5"}, ficheros={**FICHEROS_PLAN, "shapes": {"1": {"1": 5}}}),
    _caso_plan({"origen": "99", "destino": "5"}),
    _caso_plan({"origen": "4", "destino": "4"}),
    _caso_plan({"origen": "4", "destino": "8"}),
    _caso_plan({"origen": "99", "destino": "99"}),
    _caso_plan({**CERCA_30, "destino_lat": "38.8705", "destino_lon": "-6.9795"}),
    _caso_plan({**CERCA_30, "destino_lat": "38.8716", "destino_lon": "-6.9801"}),
    _caso_plan({"origen_lat": "40.0", "origen_lon": "-3.0", "destino": "5"}),
    _caso_plan({"origen": "30", "destino": "5"}, ficheros={**FICHEROS_PLAN, "paradas": None}),
    _caso_plan({**CERCA_30, "destino": "5"}, ficheros={**FICHEROS_PLAN, "paradas": None}),
    _caso_plan({"origen": "30", "destino": "5"}, ficheros={**FICHEROS_PLAN, "red": None}),
    _caso_plan({"origen": "30", "destino": "5"}, ficheros={**FICHEROS_PLAN, "dias": None}),
    _caso_plan({"origen": "abc", "destino": "5"}),
    _caso_plan({"origen": "\u0663\u0660", "destino": "5"}),
    _caso_plan({"origen_lat": "abc", "origen_lon": "-6.97", "destino": "5"}),
    _caso_plan({"origen_lat": "38.87", "destino": "5"}),
    _caso_plan({"origen": "30"}),
    _caso_plan({"origen_lat": " 38.8701 ", "origen_lon": "-6.980_1", "destino": "5"}),
]


class TestParidadApi(ParidadJS):
    def test_api_y_dia(self):
        self.comparar(CASOS_API)

    def test_paradas_representativas(self):
        self.comparar(CASOS_REPRESENTATIVAS)

    def test_esperas_en_vivo(self):
        self.comparar(CASOS_ESPERAS)


class TestParidadPlan(ParidadJS):
    def test_planificar_ruta(self):
        self.comparar(CASOS_PLAN)

    def test_los_casos_cubren_cada_salida(self):
        resultados = [ejecutar_py(fn, args) for fn, args in CASOS_PLAN]
        estados = {estado for estado, _, _ in resultados}
        cuerpos = [cuerpo for _, cuerpo, _ in resultados if cuerpo]
        avisos = {c.get("aviso") for c in cuerpos}
        self.assertEqual(estados, {200, 400, 502})
        self.assertEqual(avisos, {None, "ya_estas_ahi", "fuera de la red", "sin datos de paradas"})
        self.assertTrue(any(r["total_min"] is None for c in cuerpos for r in c["rutas"]))
        self.assertTrue(any(r["total_min"] is not None for c in cuerpos for r in c["rutas"]))
        self.assertTrue(any(len(urls) > server.MAX_INICIALES_EN_VIVO for _, _, urls in resultados))


class TestParidadGeocoder(ParidadJS):
    def test_geocoder(self):
        self.comparar(CASOS_GEOCODER)


class TestMotorNode(ParidadJS):
    """Runs the Node tests of api.js, dia.js and worker.js: cache, clock, concurrency, passes and messages."""

    def test_node(self):
        salida = subprocess.run(
            ["node", "--test", str(BASE_DIR / "tests" / "motor.test.mjs"), str(BASE_DIR / "tests" / "worker.test.mjs")],
            capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(salida.returncode, 0, salida.stdout + salida.stderr)


if __name__ == "__main__":
    unittest.main()
