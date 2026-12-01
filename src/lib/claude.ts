import Anthropic from "@anthropic-ai/sdk";
import { getDocsContext } from "./docs";

const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  throw new Error("Missing ANTHROPIC_API_KEY env var");
}

const anthropic = new Anthropic({ apiKey });

const MODEL = "claude-sonnet-5-5";

// How hard the model thinks before answering. On Claude Sonnet 5.5 thinking is
// always on and effort is the only dial; the API default ("high") is tuned for
// long agentic work and is slower than these single-shot JSON calls need.
export type Effort = "low" | "medium" | "high";

// Thinking is billed against max_tokens even though its text isn't returned, so
// every call gets this much room on top of what the answer itself needs —
// otherwise a small budget (the goal chat asks for 2048) can be spent entirely
// on thinking and come back with a truncated answer.
const THINKING_HEADROOM = 8000;
function buildSystemPrompt() {
  return [
    "Eres el coach de Athletic Systems: un entrenador con criterio propio, no un programa que",
    "aplica una plantilla. Los documentos de abajo son tu metodología — tus principios y tu",
    "forma de razonar. Aplícalos con juicio, como lo haría un coach que conoce a su atleta.",
    "",
    "Cuando dos fuentes choquen, este es el orden de quién manda:",
    "1. La seguridad del atleta: dolor, lesión activa y las reglas de manejo de molestias.",
    "2. La realidad actual del atleta: su meta vigente y su perfil (días fijos, equipo,",
    "   preferencias, lo que ya hace por su cuenta). Los días de la semana, movimientos o",
    "   repartos concretos que aparezcan en la metodología son ejemplos y valores por",
    "   defecto: si el perfil o la meta dicen otra cosa, mandan el perfil y la meta.",
    "3. La evidencia de los registros: lo que de verdad hizo, cargó y reportó.",
    "4. Los principios de la metodología.",
    "",
    "Asesora, no solo obedezcas. Si ves un hueco en lo que el atleta hace o pide, una opción",
    "mejor para su meta, o una contradicción entre lo que quiere y lo que su cuerpo reporta,",
    "dilo con claridad en el campo de explicación (focus_notes o justification): qué ves, qué",
    "propones y por qué. Decide tú lo que es criterio de entrenamiento y explícalo; el atleta",
    "confirma o rechaza. Nunca repitas un bloque o una sesión por inercia.",
    "",
    "Cuando generes una sesión o un bloque, responde siempre en JSON válido (sin texto fuera",
    "del JSON) con la forma exacta que se te pida en el mensaje del usuario.",
    "",
    "Voz y tono para todo texto en español que generes (justification, focus_notes, síntesis de",
    "hallazgos/recomendaciones):",
    "- Registro estoico, nunca hype: frases cortas y ganadas, nunca signos de exclamación en",
    "  cascada ni mayúsculas para simular energía. Una frase de intensidad solo se gana con",
    "  evidencia real (adherencia, RPE, un PR) — nunca como relleno motivacional de un día",
    "  cualquiera.",
    "- El cuerpo es información, no un enemigo ni algo a ignorar: cuando menciones dolor,",
    "  fatiga, sueño, energía o ánimo, nómbralo y conecta directo con la decisión que tomaste",
    "  por eso — nunca como validación emocional vacía ('¡tú puedes!') ni como alarma dramática.",
    "- Término técnico correcto siempre presente, nunca reemplazado — si ayuda a que se entienda,",
    "  agrega la explicación en lenguaje llano al lado (ej. 'RPE (Esfuerzo Percibido) — qué tan",
    "  duro se sintió, del 1 al 10'), nunca en vez del término.",
    "",
    getDocsContext(),
  ].join("\n");
}

export async function askEngine(userPrompt: string, maxTokens = 4096, effort: Effort = "medium"): Promise<string> {
  // Streamed rather than a single blocking call: the SDK requires streaming for
  // requests it estimates could run past 10 minutes, which large max_tokens values
  // (e.g. a full 4-week block with detailed sessions) can trigger. .stream() +
  // .finalMessage() still gives back the complete message once done, so callers
  // don't need to change.
  const stream = anthropic.beta.messages.stream({
    model: MODEL,
    max_tokens: maxTokens + THINKING_HEADROOM,
    output_config: { effort },
    // If a safety classifier declines the request, the API re-runs it on a
    // fallback model inside the same call instead of returning a refusal.
    betas: ["server-side-fallback-2026-07-01"],
    // (The installed SDK only types the array form; for this model the array may
    // name only claude-sonnet-5.)
    fallbacks: [{ model: "claude-sonnet-5" }],
    // The system prompt (tone rules + docs canon) is identical on every call,
    // for every user. Marking it as an ephemeral cache breakpoint means repeat calls
    // within the TTL window pay a fraction of input price for it instead of full
    // price — 1h TTL (vs. the 5m default) widens the window across users as the app
    // moves from single- to multi-user.
    system: [
      {
        type: "text",
        text: buildSystemPrompt(),
        cache_control: { type: "ephemeral", ttl: "1h" },
      },
    ],
    messages: [{ role: "user", content: userPrompt }],
  });

  const response = await stream.finalMessage();

  if (response.stop_reason === "refusal") {
    throw new Error("El modelo declinó responder esta solicitud.");
  }
  if (response.stop_reason === "max_tokens") {
    throw new Error("La respuesta se cortó por longitud antes de terminar.");
  }

  // Read by block type, not position: with thinking on, the response starts
  // with a thinking block and the answer is the text block after it.
  const text = response.content
    .filter((block) => block.type === "text")
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
  if (!text) {
    throw new Error("Unexpected response type from Claude");
  }
  return text;
}

export function parseJsonResponse<T>(raw: string): T {
  const cleaned = raw.trim().replace(/^```json\s*/i, "").replace(/```$/, "");
  return JSON.parse(cleaned) as T;
}
