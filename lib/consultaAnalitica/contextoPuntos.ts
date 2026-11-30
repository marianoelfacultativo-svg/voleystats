// ============================================================
// CONTEXTO DE PUNTOS — variables del partido para el pipeline LLM
// ============================================================
// v1.0 (v53). Calcula, para cada punto, el contexto del partido
// AL COMENZAR el punto (marcador, cierre de set, rachas, rotación...)
// usando calcularVariablesPunto. El motor (pipelineEngine) copia
// estos campos a cada fila de punto y a cada acción de ese punto,
// así el LLM puede filtrar "cuando íbamos perdiendo", "con racha
// de 3", "cerrando el set", etc.
//
// Todos los campos son DESDE LA PERSPECTIVA DE MI EQUIPO y reflejan
// el estado ANTES de jugarse el punto.
// ============================================================

import type { PuntoConAcciones } from "../../app/equipo/adaptadorUnificadoV2";
import { puntosParaCerrarSet } from "../contextoRally";
import { calcularVariablesPunto } from "./variablesPunto";

type Formato = "bo3" | "bo5";

function partidoDe(p: PuntoConAcciones): string {
  return p.acciones.find((a) => a.partido_id)?.partido_id ?? "";
}

export function calcularContextoPuntos(
  puntos: PuntoConAcciones[] | undefined
): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  if (!puntos || puntos.length === 0) return out;

  // Agrupar por partido. Formato: bo5 si hay algún set 4 o 5.
  const porPartido = new Map<string, PuntoConAcciones[]>();
  for (const p of puntos) {
    const pid = partidoDe(p);
    const l = porPartido.get(pid);
    if (l) l.push(p);
    else porPartido.set(pid, [p]);
  }

  for (const grupo of porPartido.values()) {
    const formato: Formato = grupo.some((p) => p.set_numero > 3)
      ? "bo5"
      : "bo3";
    const vars = calcularVariablesPunto(grupo, { formatoPartido: formato });

    // Las rachas se calculan acá (en orden de juego, de cero en cada
    // set) porque las de calcularVariablesPunto pierden la racha
    // previa cuando el punto la corta.
    const lista = [...vars.values()].sort(
      (a, b) => a.setNumero - b.setNumero || a.puntoNumero - b.puntoNumero
    );
    let setActual = -1;
    let rachaG = 0;
    let rachaP = 0;

    for (const v of lista) {
      if (v.setNumero !== setActual) {
        setActual = v.setNumero;
        rachaG = 0;
        rachaP = 0;
      }
      const rachaGAlComenzar = rachaG;
      const rachaPAlComenzar = rachaP;
      if (v.ganador === "propio") {
        rachaG += 1;
        rachaP = 0;
      } else if (v.ganador === "rival") {
        rachaP += 1;
        rachaG = 0;
      }

      // calcularVariablesPunto devuelve el marcador YA con el punto
      // sumado. Restamos el punto para obtener el estado al comenzar.
      const propios = v.puntosPropios - (v.ganador === "propio" ? 1 : 0);
      const rivales = v.puntosRivales - (v.ganador === "rival" ? 1 : 0);

      out.set(v.clave, {
        marcador_propio: propios,
        marcador_rival: rivales,
        diferencia_marcador: propios - rivales,
        puntos_para_cerrar_propio: puntosParaCerrarSet(
          propios,
          rivales,
          v.setNumero,
          formato
        ),
        puntos_para_cerrar_rival: puntosParaCerrarSet(
          rivales,
          propios,
          v.setNumero,
          formato
        ),
        objetivo_set: v.target,
        punto_cierra_set: v.setTerminado,
        sets_propios: v.setsPropios,
        sets_rivales: v.setsRivales,
        racha_ganados: rachaGAlComenzar,
        racha_perdidos: rachaPAlComenzar,
        rotacion_propia: v.rotacionPropia,
        rotacion_rival: v.rotacionRival,
        inicio_punto: v.inicioPunto,
        toques_propios: v.toquesPropios,
        toques_rivales: v.toquesRivales,
      });
    }
  }

  return out;
}
