// ============================================================
// PROVIDERS LLM — Groq + Gemini con fallback en cadena
// ============================================================
// v1.0 (v53, Carril B).
//
// Variables de entorno:
//   GROQ_API_KEY            key de Groq (o OPENAI_API_KEY como antes)
//   GROQ_MODEL              default: openai/gpt-oss-120b
//   GROQ_REASONING_EFFORT   default: medium (solo para modelos gpt-oss)
//   GEMINI_API_KEY          key de Google AI Studio
//   GEMINI_MODEL            default: gemini-2.5-flash
//   GEMINI_THINKING_BUDGET  opcional (ej. 0 para apagar el "thinking"
//                           en gemini-2.5-flash)
//   LLM_PROVIDERS           orden de proveedores. Default: groq,gemini
//                           (para probar solo Gemini: LLM_PROVIDERS=gemini)
// ============================================================

export interface MensajeLLM {
  role: string; // "system" | "user" | "assistant"
  content: string;
}

export interface UsoLLM {
  provider: string;
  modelo: string;
  tokensInput: number;
  tokensOutput: number;
}

export type RespuestaProvider =
  | { ok: true; content: string; uso: UsoLLM }
  | { ok: false; error: string; status?: number; retryAfterMs?: number };

export interface ProviderLLM {
  nombre: string;
  modelo: string;
  llamar(messages: MensajeLLM[]): Promise<RespuestaProvider>;
}

const TIMEOUT_MS = 60_000;
const RETRY_DEFAULT_MS = 3000;

// Suma el uso de varias llamadas. Provider y modelo son los de la
// última llamada que respondió (el que generó la respuesta final).
export function sumarUso(
  a: UsoLLM | undefined,
  b: UsoLLM | undefined
): UsoLLM | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    provider: b.provider,
    modelo: b.modelo,
    tokensInput: a.tokensInput + b.tokensInput,
    tokensOutput: a.tokensOutput + b.tokensOutput,
  };
}

function aNumero(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

// ------------------------------------------------------------
// GROQ (API compatible con OpenAI)
// ------------------------------------------------------------

function crearProviderGroq(): ProviderLLM | null {
  const apiKey = process.env.GROQ_API_KEY || process.env.OPENAI_API_KEY;
  if (!apiKey) return null;

  const usaOpenAI =
    !!process.env.OPENAI_API_KEY && !process.env.GROQ_API_KEY;
  const url =
    process.env.GROQ_URL ||
    (usaOpenAI
      ? "https://api.openai.com/v1/chat/completions"
      : "https://api.groq.com/openai/v1/chat/completions");
  const modelo =
    process.env.GROQ_MODEL ||
    (usaOpenAI ? "gpt-4o-mini" : "openai/gpt-oss-120b");
  const nombre = usaOpenAI ? "openai" : "groq";

  return {
    nombre,
    modelo,
    async llamar(messages) {
      const body: Record<string, unknown> = {
        model: modelo,
        messages,
        temperature: 0,
        max_completion_tokens: 1500,
        top_p: 1,
        response_format: { type: "json_object" },
      };

      // reasoning_effort es específico de gpt-oss: con otros da error 400.
      if (modelo.includes("gpt-oss")) {
        body.reasoning_effort =
          process.env.GROQ_REASONING_EFFORT || "medium";
        body.max_completion_tokens = 4096;
      }

      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (e) {
        return {
          ok: false,
          error: `[${nombre}/${modelo}] error de red o timeout: ${
            e instanceof Error ? e.message : "desconocido"
          }`,
        };
      }

      if (!res.ok) {
        const texto = await res.text().catch(() => "");
        let retryAfterMs: number | undefined;
        if (res.status === 429) {
          retryAfterMs = RETRY_DEFAULT_MS;
          const m = texto.match(/try again in (\d+(?:\.\d+)?)s/);
          if (m) retryAfterMs = Math.ceil(parseFloat(m[1]) * 1000) + 800;
        }
        return {
          ok: false,
          error: `[${nombre}/${modelo}] respondió ${res.status}: ${texto.slice(
            0,
            300
          )}`,
          status: res.status,
          retryAfterMs,
        };
      }

      const data = await res.json().catch(() => null);
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== "string" || !content.trim()) {
        return {
          ok: false,
          error: `[${nombre}/${modelo}] devolvió una respuesta vacía.`,
        };
      }

      return {
        ok: true,
        content,
        uso: {
          provider: nombre,
          modelo,
          tokensInput: aNumero(data?.usage?.prompt_tokens),
          tokensOutput: aNumero(data?.usage?.completion_tokens),
        },
      };
    },
  };
}

// ------------------------------------------------------------
// GEMINI (Google AI Studio, REST)
// ------------------------------------------------------------

function crearProviderGemini(): ProviderLLM | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  const modelo = process.env.GEMINI_MODEL || "gemini-2.5-flash";
  const base =
    process.env.GEMINI_BASE_URL ||
    "https://generativelanguage.googleapis.com/v1beta";
  const url = `${base}/models/${encodeURIComponent(modelo)}:generateContent`;
  const nombre = "gemini";

  return {
    nombre,
    modelo,
    async llamar(messages) {
      // Gemini separa el system prompt de la conversación.
      const system = messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n\n");
      const contents = messages
        .filter((m) => m.role !== "system")
        .map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        }));

      const generationConfig: Record<string, unknown> = {
        temperature: 0,
        responseMimeType: "application/json",
        maxOutputTokens: 8192,
      };
      const budget = process.env.GEMINI_THINKING_BUDGET;
      if (budget !== undefined && budget.trim() !== "") {
        const n = Number(budget);
        if (Number.isFinite(n)) {
          generationConfig.thinkingConfig = { thinkingBudget: n };
        }
      }

      const body: Record<string, unknown> = { contents, generationConfig };
      if (system) {
        body.systemInstruction = { parts: [{ text: system }] };
      }

      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: {
            "x-goog-api-key": apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (e) {
        return {
          ok: false,
          error: `[${nombre}/${modelo}] error de red o timeout: ${
            e instanceof Error ? e.message : "desconocido"
          }`,
        };
      }

      if (!res.ok) {
        const texto = await res.text().catch(() => "");
        let retryAfterMs: number | undefined;
        if (res.status === 429) {
          retryAfterMs = RETRY_DEFAULT_MS;
          const m = texto.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);
          if (m) retryAfterMs = Math.ceil(parseFloat(m[1]) * 1000) + 500;
        }
        return {
          ok: false,
          error: `[${nombre}/${modelo}] respondió ${res.status}: ${texto.slice(
            0,
            300
          )}`,
          status: res.status,
          retryAfterMs,
        };
      }

      const data = await res.json().catch(() => null);
      const parts: Array<{ text?: unknown; thought?: unknown }> =
        data?.candidates?.[0]?.content?.parts ?? [];
      const content = parts
        .filter((p) => !p.thought && typeof p.text === "string")
        .map((p) => p.text as string)
        .join("");

      if (!content.trim()) {
        const motivo =
          data?.promptFeedback?.blockReason ??
          data?.candidates?.[0]?.finishReason ??
          "sin detalle";
        return {
          ok: false,
          error: `[${nombre}/${modelo}] devolvió una respuesta vacía (${motivo}).`,
        };
      }

      const um = data?.usageMetadata;
      return {
        ok: true,
        content,
        uso: {
          provider: nombre,
          modelo,
          tokensInput: aNumero(um?.promptTokenCount),
          tokensOutput:
            aNumero(um?.candidatesTokenCount) + aNumero(um?.thoughtsTokenCount),
        },
      };
    },
  };
}

// ------------------------------------------------------------
// CADENA DE FALLBACK
// ------------------------------------------------------------

function obtenerProviders(): ProviderLLM[] {
  const orden = (process.env.LLM_PROVIDERS || "groq,gemini")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const lista: ProviderLLM[] = [];
  for (const nombre of orden) {
    let p: ProviderLLM | null = null;
    if (nombre === "groq" || nombre === "openai") p = crearProviderGroq();
    else if (nombre === "gemini") p = crearProviderGemini();
    if (p) lista.push(p);
  }
  return lista;
}

export type ResultadoCadena =
  | { ok: true; content: string; uso: UsoLLM }
  | {
      ok: false;
      error: string;
      todosRateLimit: boolean;
      retryAfterMs?: number;
    };

// Prueba los proveedores en orden. Cualquier fallo de un proveedor
// (413, 429, 404, 5xx, timeout, respuesta vacía, key inválida) pasa
// al siguiente. Si fallan todos, devuelve el detalle de cada uno.
export async function llamarConFallback(
  messages: MensajeLLM[]
): Promise<ResultadoCadena> {
  const providers = obtenerProviders();
  if (providers.length === 0) {
    return {
      ok: false,
      error:
        "No hay proveedores LLM configurados. Cargá GROQ_API_KEY y/o GEMINI_API_KEY en el entorno.",
      todosRateLimit: false,
    };
  }

  const errores: string[] = [];
  const esperas: number[] = [];
  let todosRateLimit = true;

  for (const p of providers) {
    const r = await p.llamar(messages);
    if (r.ok) {
      if (errores.length > 0) {
        console.warn(
          `[llm] respondió ${p.nombre} tras fallar: ${errores.join(" || ")}`
        );
      }
      return { ok: true, content: r.content, uso: r.uso };
    }
    errores.push(r.error);
    if (r.status === 429) {
      if (r.retryAfterMs !== undefined) esperas.push(r.retryAfterMs);
    } else {
      todosRateLimit = false;
    }
  }

  return {
    ok: false,
    error: errores.join(" || "),
    todosRateLimit,
    retryAfterMs: esperas.length > 0 ? Math.min(...esperas) : undefined,
  };
}