import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase-server";
import { askEngine, parseJsonResponse } from "@/lib/claude";
import { todayISO, nextMonday, mondayOfWeek, weekdayName, daysBetween } from "@/lib/dates";
import { adjustmentsForPrompt, enforceWeekStructure, blankDaysBefore, type BlockPlan } from "@/lib/blockPlan";

interface SessionLogRow {
  rpe: number | null;
  pain_flags: unknown;
  readiness_notes: string | null;
  actual_performance?: unknown;
}

interface LoggedSet {
  reps?: number | null;
  weight?: number | null;
}

interface LoggedExercise {
  name?: string;
  unit?: string;
  sets?: LoggedSet[];
}

interface SessionHistoryRow {
  date: string;
  week_number: number;
  type: string;
  status: string;
  justification: string | null;
  session_logs: SessionLogRow[] | null;
}

// The load table exists because of a bug this caused: `curateSessionsForPrompt`
// strips the movement-by-movement prose from yoga sessions to kill the
// repetition anchor — and that prose was also the ONLY place the engine could
// see what the athlete actually lifted on those days. Block 7 came out with
// every KB accessory dropped to a 12 kg default (Turkish Sit-Up, Halos,
// Woodchops, B-Stance Chops) and Incline DB Press at half the logged load,
// because none of those live in a strength session.
//
// So loads travel separately from vocabulary: this walks EVERY log (yoga
// included) and reports the heaviest set per exercise as plain evidence. It
// carries no session context and no ordering, so it can't act as a "repeat
// this workout" anchor — it's a list of numbers, not a list of ideas.
//
// Second bug, found generating Block 8 (2026-10-06): the table originally read
// only the PREVIOUS block, so any exercise the athlete logged without a weight
// in those four weeks lost its history entirely. Incline DB Press came out at
// 35 lbs/dumbbell because the 60 lbs sits in Block 6 — one block out of reach.
// A four-week window is the wrong memory for load: the athlete's ceiling in a
// movement doesn't expire because he skipped it for a month. Now it reads the
// athlete's whole logged history and marks each entry as recent (last block) or
// historical, with its date — so the engine can tell "this is where he is" from
// "this is where he has been" instead of being handed one number with no age.
// Logged exercise names drift: the same movement shows up as "Cross-Body High
// Pull", "Cross-Body High Pull (KB Finisher — Circuit)" and "Cross-Body High
// Pull (KB Finisher — AMRAP)", and "Tricep"/"Triceps Overhead Extension" split
// one movement into two ceilings (50 and 60 lbs). Reading the full history
// surfaced ~75 rows where ~50 movements exist. Without this, the table hands the
// engine the same exercise twice with contradictory loads — worse than the bug
// it fixes. Strips parenthetical qualifiers and trailing "— ..." descriptors,
// then folds the variants onto the heaviest set of the group.
function canonicalExerciseName(raw: string): string {
  return raw
    .replace(/\s*\([^)]*\)/g, "")
    .replace(/\s*—.*$/, "")
    .replace(/\bTriceps\b/gi, "Tricep")
    .replace(/\s+/g, " ")
    .trim();
}

// Some logged "exercises" are whole conditioning blocks, not movements — e.g.
// "KB Conditioning — EMOM 12 min: Farmer Carry + Swing" or "Benchmark S1 —
// AMRAP 12 min: ...". Their weight belongs to whatever station happened to be
// heaviest, so as a load reference they're meaningless.
function isBlockNameNotExercise(name: string): boolean {
  return /EMOM|AMRAP|Benchmark|Conditioning|Ventana|\d+\s*min/i.test(name);
}

function buildLoadReference(sessions: SessionHistoryRow[], recentSince: string | null): string {
  const best = new Map<string, { weight: number; unit: string; reps: number; date: string }>();
  for (const session of sessions) {
    const logs = Array.isArray(session.session_logs)
      ? session.session_logs
      : session.session_logs
        ? [session.session_logs]
        : [];
    for (const log of logs) {
      const perf = log.actual_performance as { exercises?: LoggedExercise[] } | null | undefined;
      for (const exercise of perf?.exercises ?? []) {
        const rawName = exercise?.name?.trim();
        if (!rawName) continue;
        if (isBlockNameNotExercise(rawName)) continue;
        const name = canonicalExerciseName(rawName);
        if (!name) continue;
        const unit = exercise.unit === "kg" ? "kg" : "lbs";
        for (const set of exercise.sets ?? []) {
          const weight = Number(set?.weight) || 0;
          if (weight <= 0) continue;
          const previous = best.get(name);
          if (!previous || weight > previous.weight) {
            best.set(name, { weight, unit, reps: Number(set?.reps) || 0, date: session.date });
          }
        }
      }
    }
  }
  if (!best.size) return "No hay cargas registradas en el historial del atleta.";
  return [...best.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, r]) => {
      const reps = r.reps ? ` × ${r.reps} reps` : "";
      const edad = recentSince && r.date >= recentSince ? "bloque más reciente" : "histórico";
      return `- ${name}: ${r.weight} ${r.unit}${reps} (${edad}, ${r.date})`;
    })
    .join("\n");
}

// Yoga sessions are where the KB complement kept repeating the exact same
// movements block after block — even after an explicit "use more variety"
// instruction in the docs canon. The specific exercise-by-exercise prose in
// `justification` (e.g. "TGU 3x2 @16kg, Windmill 3x5 @16kg...") anchors the
// model far more strongly than an abstract vocabulary list ever could, because
// it's concrete, recent, and framed as "evidence to use for continuity."
// Strength/running sessions keep full detail — that's where real load-
// progression evidence matters. Yoga sessions are reduced to adherence/RPE/
// pain only, with the movement-by-movement text removed, so there's nothing
// left in the prompt to anchor the KB complement's exercise selection to.
function curateSessionsForPrompt(sessions: SessionHistoryRow[]): unknown[] {
  return sessions.map((s) => {
    if (s.type !== "yoga") return s;
    const logs = Array.isArray(s.session_logs) ? s.session_logs : s.session_logs ? [s.session_logs] : [];
    const rpes = logs.map((l) => l.rpe).filter((r): r is number => r != null);
    const painFlags = logs.flatMap((l) => (l.pain_flags ? [l.pain_flags] : []));
    return {
      date: s.date,
      week_number: s.week_number,
      type: s.type,
      status: s.status,
      summary:
        `Complemento KB completado. RPE: ${rpes.length ? rpes.join(", ") : "sin registro"}.` +
        (painFlags.length ? ` Molestias reportadas: ${JSON.stringify(painFlags)}.` : "") +
        " (Detalle de movimientos omitido a propósito — ver nota en el prompt.)",
    };
  });
}

// Returns the currently active block, if any — so /block can always show the
// full 4-week plan, not just whatever proposal happened to be in memory.
export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "No autenticado" }, { status: 401 });

  const { data: block, error } = await supabase
    .from("blocks")
    .select("*")
    .eq("status", "active")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  return NextResponse.json(block);
}

// Generates a *proposal* for the next block. Does not activate it —
// the athlete confirms via PUT /api/coach/new-block before it goes live,
// matching the "recommendation, athlete decides" rule in the engine docs.
export async function POST(request: Request) {
  const supabase = await createClient();
  const body = await request.json().catch(() => ({}));
  // Explicit athlete choice: start in the week already under way instead of
  // waiting for next Monday (coming back from a break, or restructuring mid-week).
  const startThisWeek = body?.start === "this_week";
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "No autenticado" }, { status: 401 });

  const { data: profile } = await supabase
    .from("athlete_profile")
    .select("data")
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  const { data: lastBlock } = await supabase
    .from("blocks")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  const { data: activeGoal } = await supabase
    .from("athlete_goals")
    .select("goal_text, suggested_program_weeks, program_weeks_reasoning, created_at")
    .eq("status", "active")
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  // Informational only — lets the engine mention where this block sits within
  // the goal's suggested horizon (e.g. "bloque 2 de 2"), no rigid scheduler.
  let goalProgressNote = "";
  if (activeGoal?.suggested_program_weeks) {
    const { count } = await supabase
      .from("blocks")
      .select("id", { count: "exact", head: true })
      .gte("start_date", activeGoal.created_at.slice(0, 10));
    const totalBlocks = activeGoal.suggested_program_weeks / 4;
    const blockNumber = (count ?? 0) + 1;
    goalProgressNote = `Este sería el bloque ${blockNumber} de ~${totalBlocks} sugeridos para esta meta (duración sugerida: ${activeGoal.suggested_program_weeks} semanas — ${activeGoal.program_weeks_reasoning ?? "sin razonamiento adicional guardado"}). Es una referencia orientativa, no una cuenta rígida — ajusta según la evidencia real de progreso.`;
  }

  // What the athlete actually did vs. what was scheduled. This is the only
  // signal the engine has about real availability — a day never trained leaves
  // no session row, so without these adjustments it's invisible and the next
  // block gets planned against a week the athlete doesn't actually have.
  let adjustmentsNote = "El atleta no registró ajustes de día en el bloque anterior.";
  if (lastBlock) {
    const { data: adjustmentRows } = await supabase
      .from("day_adjustments")
      .select("date, kind, moved_to_date, note")
      .eq("block_id", lastBlock.id)
      .order("date", { ascending: true });
    adjustmentsNote = adjustmentsForPrompt(
      (adjustmentRows ?? []).map((a) => ({ ...a, moved_to_date: a.moved_to_date ?? null, note: a.note ?? null }))
    );
  }

  // Pull every real session + log from the block that's closing, so the proposal
  // is grounded in what actually happened (RPE, dolor, sueño, rendimiento real),
  // not just the plan that was originally drawn up.
  let blockHistory: unknown = "No hay bloque anterior, este es el primero.";
  let loadReference = "No hay bloque anterior, así que no hay cargas registradas.";
  if (lastBlock) {
    const { data: sessionsWithLogs } = await supabase
      .from("sessions")
      .select("date, week_number, type, status, justification, session_logs(*)")
      .eq("block_id", lastBlock.id)
      .order("date", { ascending: true });
    let curatedSessions: unknown[];
    try {
      curatedSessions = curateSessionsForPrompt((sessionsWithLogs ?? []) as unknown as SessionHistoryRow[]);
    } catch {
      // Curation is a nice-to-have (removes the yoga anchor bias) — if the data
      // shape is unexpected, fall back to raw sessions rather than failing the
      // whole proposal over it.
      curatedSessions = sessionsWithLogs ?? [];
    }
    blockHistory = {
      focus_notes: lastBlock.focus_notes,
      sessions: curatedSessions,
    };
    // Loads come from the athlete's ENTIRE logged history, not just the block
    // that's closing — see the note on buildLoadReference. Capped so a long
    // history can't blow up the query; the table itself stays small either way
    // because it keeps one row per exercise, not per session.
    const { data: allSessionsWithLogs } = await supabase
      .from("sessions")
      .select("date, week_number, type, status, justification, session_logs(*)")
      .order("date", { ascending: false })
      .limit(400);
    const recentSince = (sessionsWithLogs ?? []).reduce<string | null>(
      (min, row) => (!min || row.date < min ? row.date : min),
      null
    );
    loadReference = buildLoadReference(
      (allSessionsWithLogs ?? []) as unknown as SessionHistoryRow[],
      recentSince
    );
  }

  // Blocks always start on Monday — keeps "Semana N" as a clean Mon-Sun calendar
  // week instead of a partial week anchored to whatever day it's activated on.
  const today = todayISO();
  const assumedStartDate = startThisWeek ? mondayOfWeek(today) : nextMonday(today);
  const daysGone = Math.max(0, daysBetween(assumedStartDate, today));
  const midWeekNote = daysGone
    ? `
OJO — ESTE BLOQUE ARRANCA A MEDIA SEMANA. Hoy es ${weekdayName(today)} ${today}: los primeros
${daysGone} día(s) de la Semana 1 (day_offset 1 a ${daysGone}) ya pasaron y no se entrenaron con este
plan. No pongas ahí nada que importe (medición, sesión clave): la app los marca como fuera del plan.
Arma la Semana 1 con los días que quedan, desde el day_offset ${daysGone + 1}, y si eso obliga a
recortar o reacomodar algo, dilo en "focus_notes".
`
    : "";

  const prompt = `
Genera la propuesta del SIGUIENTE bloque de 4 semanas para este atleta.

El bloque arranca el ${assumedStartDate}, que es lunes. En cada semana el primer
day_offset es lunes y el séptimo es domingo (Semana 1: 1-7, Semana 2: 8-14, Semana 3:
15-21, Semana 4: 22-28).

${midWeekNote}
LA SEMANA LA ARMAS TÚ. No hay una plantilla fija: constrúyela a partir de los compromisos
fijos que declare el perfil y la meta vigente (clases con horario, días en que el atleta
ya corre o sale por su cuenta, equipo disponible, días reales por semana) y del reparto
de capacidades que esa meta pide. Si el perfil y la meta no dicen nada sobre un día,
decide tú con la metodología.

Cómo escribir cada día:
- Una sola entrada por día. Si un día combina dos cosas (una clase de yoga con
  instructora y una sesión de gym; una carrera y un bloque corto de gym), descríbelas
  juntas en el mismo summary, en el orden en que ocurren.
- El "type" es el del trabajo principal que TÚ programas ese día: "fuerza", "atletico"
  (conditioning, potencia, agilidad, coordinación), "running", o "yoga" solo cuando el
  día es la clase más, como mucho, un complemento corto. La clase de yoga nunca se
  programa: se menciona.
- Nombra en el summary la variante concreta de cada patrón de fuerza del día (ej. "Back
  Squat", no "sentadilla"): la sesión diaria usa exactamente la que quede escrita aquí.
- Summary corto: máximo ~90 palabras por día. Di la variante y la carga de arranque de
  cada patrón, el formato y los movimientos del conditioning, los accesorios por nombre, y
  si el día es flexible o de medición. Sin warm-up, sin cooldown, sin "para qué" por
  ejercicio: el detalle serie por serie lo arma la sesión de cada día. Un plan más largo
  no cabe en el tiempo de respuesta y se pierde entero.
- Incluye 1 sesión type "descanso" por semana, en domingo: descanso completo. Nunca
  propongas 7 días de entrenamiento.
- Marca en el summary 1-2 sesiones por semana como flexibles (candidatas a saltarse sin
  penalidad si la semana real da para menos días). NUNCA marques como flexible una
  sesión de medición (benchmark, test cronometrado o cualquier sesión que la meta nombre
  como instrumento del ciclo): esas no se saltan, se mueven de día.

Perfil del atleta (JSON):
${JSON.stringify(profile?.data ?? {}, null, 2)}

${activeGoal?.goal_text ? `Meta vigente del atleta (concreta el ciclo actual, no reemplaza los objetivos de vida del perfil): ${activeGoal.goal_text}\n` : "No hay una meta vigente declarada — usa los objetivos de vida del perfil como referencia.\n"}
${goalProgressNote}

Bloque anterior: lo que se planificó, lo que realmente se hizo, y los logs reales
(RPE, dolor, sueño, rendimiento) de cada sesión registrada. Usa esto como evidencia
real para decidir progresión, mantenimiento o regresión de carga — no asumas que el
bloque anterior salió como se planeó si los logs dicen lo contrario:
${JSON.stringify(blockHistory, null, 2)}

CARGAS DE REFERENCIA REGISTRADAS — el peso más alto que el atleta ha movido en
cada ejercicio, sacado de TODO su historial de logs (no solo del bloque
anterior), incluidos los días de yoga cuyo detalle se omitió arriba. Cada
entrada dice si el registro viene del bloque más reciente o es histórico, con su
fecha:
${loadReference}

Esta lista es evidencia de carga, NO un menú de ejercicios a repetir: que un
movimiento aparezca aquí no es razón para volver a programarlo, y que no
aparezca no lo hace nuevo ni riesgoso. Úsala solo para una cosa: si programas
un ejercicio que está en esta lista, parte de esa carga. Nunca lo programes por
debajo del peso registrado sin decir en el summary de esa sesión por qué bajas
(reentrada tras deload, molestia articular, cambio de tempo o de rango). Un
accesorio que el atleta ya movió a 16 kg no se programa a 12 kg en silencio.
Ojo con las unidades: la lista dice kg o lbs para cada ejercicio, y un peso de
mancuerna es por mancuerna, no el par.

Una entrada marcada "histórico" NO es una carga caducada: el techo del atleta en
un movimiento no expira porque dejó de hacerlo un mes. Es el punto de partida
igual que una reciente — lo que cambia es que conviene declarar en el summary
que se retoma un movimiento sin logs recientes, y dejar margen en la primera
serie. Lo que NUNCA es correcto es programar por debajo del histórico tratándolo
como "primera exposición": si el atleta ya movió ese peso, no es primera
exposición.

${adjustmentsNote}

Los ajustes de arriba son la disponibilidad REAL del atleta, no una falla de adherencia que haya que
regañar. Léelos como patrón, no como incidentes: si un mismo día de la semana aparece repetidamente
movido, sustituido o saltado, ese día no existe en su vida real — reacomoda el plan alrededor de eso
(menos días, o el trabajo pesado en los días que sí sostiene) en vez de reprogramar lo mismo esperando
un resultado distinto. Si el atleta sustituyó sesiones por correr, cuenta esa carga como carga real al
decidir volumen y recuperación. Menciona en "focus_notes" cualquier cambio de estructura que hagas por
esta razón.

Nota sobre las sesiones de yoga en el historial de arriba: el detalle
movimiento-por-movimiento de sus complementos fue omitido a propósito, no es un
error de datos — se quitó para que no lo copies. No repitas por inercia los
movimientos de bloques anteriores.

VARIEDAD Y ROTACIÓN — es la queja principal del atleta: los bloques se sentían
repetidos. Antes de responder, compara tu propuesta contra el bloque anterior y
verifica las reglas de tu metodología ("Cuota mínima de variedad", "Reglas de la
rotación de fuerza"), con los números que ahí aparecen:
- los movimientos nuevos del banco que este bloque introduce, repartidos en toda
  la semana y no concentrados en un solo día;
- ninguna pieza de conditioning con la misma composición que una del bloque
  anterior;
- qué patrones de fuerza cambian de variante (dentro del máximo permitido) y cuáles
  conservan su movimiento testigo.
Si no cumples alguna, corrige el plan antes de responder. Declara en "focus_notes"
qué rotó, qué quedó como testigo y qué movimientos son nuevos.

LO QUE EL ATLETA PIDE POR NOMBRE VA PRIMERO. Si el perfil o la meta nombran una
herramienta o familia de movimientos como preferida (por ejemplo "uso mucho X en
todas sus variantes"), o tu metodología marca movimientos como "los que el atleta
ya usa", esos tienen prioridad sobre el resto del banco al llenar conditioning,
accesorios y, donde aplique, la variante de un patrón: deben aparecer TODAS las
semanas, con variantes DISTINTAS entre días y entre semanas — no la misma una y
otra vez. Usar solo una o dos variantes de una familia que el atleta pidió amplia
es incumplir. En "focus_notes" lista por nombre cuáles variantes de esa familia
usaste y en qué día.

ASESORA. En "focus_notes" incluye además, si aplica: los huecos que ves en lo que
el atleta hace o pide, lo que cambiaste respecto a lo que él esperaría y por qué,
y cualquier decisión suya que convenga revisar. Es una propuesta que él aprueba:
tiene que poder entender tu criterio, no solo recibir un calendario.

Antes de fijar la Semana 1, sigue la sección "Cuándo la Semana 1 no es Reentrada" de
tu metodología de programación: evalúa con la evidencia de arriba (adherencia, dolor
pendiente, tendencia de RPE, experiencia del atleta) Y con la meta vigente si existe
(si la meta pide maximizar algo concreto en este ciclo, eso pesa a favor de saltar
Reentrada cuando el resto de la evidencia lo permite) si la Semana 1 debe ser
Reentrada o si hay evidencia suficiente para proponer que empiece en nivel de Carga.
Cualquiera que sea tu decisión, explica en "focus_notes" la evidencia concreta que la
sostiene — esto se le muestra al atleta como propuesta antes de que decida activarla.
Sé concreto (máximo ~300 palabras en "focus_notes"): evidencia y decisión, no un ensayo —
el resto del presupuesto de la respuesta es para las 4 semanas completas de sesiones.

Responde SOLO con un JSON con esta forma exacta:
{
  "focus_notes": string,
  "weeks": [
    {
      "week_number": 1,
      "label": "Reentrada" | "Carga" | "Intensificación" | "Deload Inteligente",
      "sessions": [{ "day_offset": number, "type": "fuerza"|"atletico"|"running"|"yoga"|"descanso", "summary": string }]
    }
  ]
}
`.trim();

  let plan: BlockPlan;
  try {
    // 4 semanas completas con sesiones muy detalladas (sets, pesos, rehab por
    // ejercicio) pueden acercarse o superar el límite anterior de 16000 tokens,
    // truncando el JSON a la mitad — 32000 da margen real.
    const raw = await askEngine(prompt, 32000);
    plan = parseJsonResponse<BlockPlan>(raw);
    if (!plan?.weeks?.length) {
      throw new Error("La respuesta no incluyó las semanas del bloque.");
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { error: `No se pudo generar la propuesta — respuesta inválida o incompleta del modelo (${message}). Intenta de nuevo.` },
      { status: 502 }
    );
  }

  try {
    enforceWeekStructure(plan, assumedStartDate);
    blankDaysBefore(plan, assumedStartDate, today);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { error: `No se pudo generar la propuesta — error ajustando la estructura de la semana (${message}). Intenta de nuevo.` },
      { status: 500 }
    );
  }

  // Returned as a proposal, NOT inserted into `blocks` yet.
  return NextResponse.json({ proposal: plan, assumedStartDate });
}

// Activates a confirmed block proposal: closes the current active block (if any)
// and creates the new one starting today.
export async function PUT(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "No autenticado" }, { status: 401 });

  const { proposal, start_date } = await request.json();
  const today = todayISO();
  // The client echoes back the start date the proposal was generated for. Only
  // two values are ever valid — this week's Monday or the next one — so anything
  // else falls back to the default instead of being trusted.
  const startDate = start_date === mondayOfWeek(today) ? mondayOfWeek(today) : nextMonday(today);
  // Re-run in case the proposal was generated on a different day than it's being
  // activated on — keeps every session on a real day of its week and Sunday on rest either way.
  enforceWeekStructure(proposal, startDate);
  blankDaysBefore(proposal, startDate, today);

  await supabase.from("blocks").update({ status: "closed" }).eq("status", "active");

  const { data: block, error } = await supabase
    .from("blocks")
    .insert({
      start_date: startDate,
      status: "active",
      focus_notes: proposal.focus_notes,
      raw_plan: proposal,
      user_id: user.id,
    })
    .select()
    .single();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json(block);
}
