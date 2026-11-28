// ============================================================
// LLM TRANSLATOR — traducción prompt → ConsultaPipeline
// ============================================================
// v2.1: backoff en 429 (rate limit).
// v2.2 (Bloque 3b): `traducirPromptConCorreccion` — una sola llamada
//   extra pasándole al LLM el error exacto de validación.
// v3.0 (v53, Carril B): multi-proveedor. Las llamadas HTTP viven en
//   ./providers (Groq primero, Gemini de respaldo). Este archivo
//   conserva las mismas funciones públicas, y ahora devuelve también
//   `uso` (proveedor, modelo y tokens) para la observabilidad.
// ============================================================

import {
  esConsultaPipelineValida,
  SYSTEM_PROMPT_PIPELINE,
  type ConsultaPipeline,
} from "./pipelineSchema";
import {
  llamarConFallback,
  sumarUso,
  type UsoLLM,
} from "./providers";

const MAX_INTENTOS = 3;
const RETRY_DEFAULT_MS = 3000;
const MAX_ESPERA_MS = 20_000;

export interface MensajeHistorial {
  role: "user" | "assistant";
  content: string;
}

export type ResultadoTraduccion =
  | {
      ok: true;
      pipeline: ConsultaPipeline;
      intentos: number;
      uso?: UsoLLM;
    }
  | {
      ok: false;
      error: string;
      intentos: number;
      raw?: string;
      uso?: UsoLLM;
    };

function parsearYValidar(
  raw: string
): { ok: true; pipeline: ConsultaPipeline } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "El output no es JSON válido." };
  }

  if (!esConsultaPipelineValida(parsed)) {
    return {
      ok: false,
      error: "El JSON no cumple el schema de ConsultaPipeline esperado.",
    };
  }

  return { ok: true, pipeline: parsed };
}

async function esperar(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function traducirPrompt(
  texto: string
): Promise<ResultadoTraduccion> {
  return traducirPromptConHistorial(texto, []);
}

export async function traducirPromptConHistorial(
  texto: string,
  historial: MensajeHistorial[]
): Promise<ResultadoTraduccion> {
  const textoLimpio = texto.trim();
  if (!textoLimpio) {
    return { ok: false, error: "El prompt está vacío.", intentos: 0 };
  }

  let ultimoError = "";
  let ultimoRaw: string | undefined;
  let fueRateLimit = false;
  let uso: UsoLLM | undefined;

  for (let intento = 1; intento <= MAX_INTENTOS; intento++) {
    const messages: Array<{ role: string; content: string }> = [
      { role: "system", content: SYSTEM_PROMPT_PIPELINE },
      ...historial.map((m) => ({ role: m.role, content: m.content })),
      { role: "user", content: textoLimpio },
    ];

    if (intento > 1) {
      messages.unshift({
        role: "system",
        content:
          "ATENCIÓN: en el intento anterior devolviste un JSON inválido. " +
          "Respondé SOLO con JSON que cumpla el schema ConsultaPipeline. " +
          "Sin markdown, sin comentarios.",
      });
    }

    const llamada = await llamarConFallback(messages);

    if (!llamada.ok) {
      ultimoError = llamada.error;
      // Todos los proveedores con rate limit: esperar y reintentar.
      if (llamada.todosRateLimit && intento < MAX_INTENTOS) {
        fueRateLimit = true;
        await esperar(
          Math.min(llamada.retryAfterMs ?? RETRY_DEFAULT_MS, MAX_ESPERA_MS)
        );
        continue;
      }
      // Cualquier otro fallo: ya se probaron todos los proveedores.
      return {
        ok: false,
        error: llamada.todosRateLimit
          ? `Rate limit en todos los proveedores. Esperá un minuto y volvé a intentar. Detalle: ${llamada.error}`
          : `Falló la llamada a los proveedores LLM: ${llamada.error}`,
        intentos: intento,
        raw: ultimoRaw,
        uso,
      };
    }

    fueRateLimit = false;
    uso = sumarUso(uso, llamada.uso);
    ultimoRaw = llamada.content;

    const validado = parsearYValidar(llamada.content);
    if (validado.ok) {
      return {
        ok: true,
        pipeline: validado.pipeline,
        intentos: intento,
        uso,
      };
    }
    ultimoError = validado.error;
  }

  const mensajeFinal = fueRateLimit
    ? `Rate limit alcanzado en todos los proveedores. ` +
      `Esperá 60 segundos y volvé a intentar. ` +
      `Detalle: ${ultimoError}`
    : `No se pudo traducir el prompt después de ${MAX_INTENTOS} intentos. ` +
      `Último error: ${ultimoError}`;

  return {
    ok: false,
    error: mensajeFinal,
    intentos: MAX_INTENTOS,
    raw: ultimoRaw,
    uso,
  };
}

// ------------------------------------------------------------
// v2.2 (Bloque 3b) — RETRY CON ERROR ESPECÍFICO
// ------------------------------------------------------------
// Una SOLA llamada extra. Le pasamos:
//   - el prompt original,
//   - el pipeline que devolvió antes (assistant),
//   - el error exacto que dio la validación (user).
// El LLM corrige lo necesario y devuelve el JSON de nuevo.
//
// NO tiene loop interno: si falla, falla. Cap duro en 1 llamada
// extra para no gastar tokens (plan free).
// ------------------------------------------------------------

export async function traducirPromptConCorreccion(
  textoOriginal: string,
  pipelineAnterior: ConsultaPipeline,
  errorValidacion: string
): Promise<ResultadoTraduccion> {
  const textoLimpio = textoOriginal.trim();
  if (!textoLimpio) {
    return { ok: false, error: "El prompt está vacío.", intentos: 0 };
  }

  const messages: Array<{ role: string; content: string }> = [
    { role: "system", content: SYSTEM_PROMPT_PIPELINE },
    { role: "user", content: textoLimpio },
    { role: "assistant", content: JSON.stringify(pipelineAnterior) },
    {
      role: "user",
      content:
        `Tu respuesta anterior falló la validación con este error: "${errorValidacion}".\n` +
        `Corregí SOLO lo necesario y devolvé únicamente el JSON ConsultaPipeline corregido. ` +
        `Sin markdown, sin explicaciones, sin comentarios fuera del JSON.`,
    },
  ];

  const llamada = await llamarConFallback(messages);

  if (!llamada.ok) {
    return {
      ok: false,
      error: llamada.error,
      intentos: 1,
    };
  }

  const validado = parsearYValidar(llamada.content);
  if (validado.ok) {
    return {
      ok: true,
      pipeline: validado.pipeline,
      intentos: 1,
      uso: llamada.uso,
    };
  }

  return {
    ok: false,
    error: `El retry de corrección devolvió JSON inválido: ${validado.error}`,
    intentos: 1,
    raw: llamada.content,
    uso: llamada.uso,
  };
}