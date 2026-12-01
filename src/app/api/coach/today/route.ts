import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase-server";
import { askEngine, parseJsonResponse } from "@/lib/claude";
import { todayISO, isValidISODate, addDaysISO, weekdayName, dayOfWeek } from "@/lib/dates";
import {
  resolveDay,
  adjustmentsForPrompt,
  type DayAdjustment,
  type ResolvedDay,
} from "@/lib/blockPlan";

interface PlannedExercise {
  name: string;
  measure?: "reps" | "time" | "distance";
  load_type?: "weighted" | "bodyweight" | "band";
  sets?: number;
  reps?: string;
  time_seconds?: number;
  distance_m?: number;
  rest_seconds?: number;
  notes?: string;
}

interface PlannedSession {
  type: "fuerza" | "running" | "yoga" | "otro" | "atletico";
  week_number: number;
  exercises: PlannedExercise[];
  justification: string;
  checkin_recommendation: string | null;
}

interface CheckIn {
  energy: number; // 1-5
  sleep_hours: number | null;
  soreness_pain: string;
  special_context: string;
}

// The check-in is informational, not a lever on the generated session: it never
// changes volume/intensity/exercise selection by itself (that stays driven by the
// block plan + the real logs of the last 14 days). Instead it feeds a separate,
// visible "checkin_recommendation" the athlete can choose to act on.
function checkinBlock(checkin: CheckIn | null): string {
  if (!checkin) return "El atleta no llenó el check-in de hoy — usa el historial reciente como referencia.";
  return `
Check-in de HOY que el atleta acaba de llenar (informativo — ver regla abajo):
- Energía hoy (1-5, 1=muy bajo): ${checkin.energy}
- Horas de sueño anoche: ${checkin.sleep_hours ?? "no las reportó"}
- Dolor/molestias ahora mismo: ${checkin.soreness_pain || "ninguna reportada"}
- Contexto especial de hoy (tiempo disponible, eventos, etc.): ${checkin.special_context || "ninguno"}

REGLA — no uses este check-in de hoy para subir, mantener o bajar automáticamente el volumen,
intensidad o selección de ejercicios de la sesión: eso lo sigue definiendo el plan del bloque activo,
ajustado solo por lo que el HISTORIAL de logs recientes (rendimiento real, no una sola variable del día)
indique que hace falta. En vez de eso, usa el check-in de hoy para escribir "checkin_recommendation":
una recomendación breve, específica y accionable para el atleta (ej. bajar el peso puntualmente en sus
series, poner atención extra a la técnica, priorizar dormir esta noche, vigilar una molestia concreta,
o ninguna si el check-in no amerita una) que el atleta decide si aplicar — nunca la apliques tú a los
ejercicios planeados. Si el check-in no tiene nada que amerite recomendación, responde null en ese campo.
`.trim();
}

// Generating a session for a day other than today is a deliberate catch-up (the
// athlete missed Thursday and is doing it Friday), so the prompt has to say so —
// otherwise the model reasons as if the date were today and mis-frames recovery,
// weekday-specific work, and its own justification.
function catchUpBlock(resolved: ResolvedDay, targetDate: string, today: string): string {
  const parts: string[] = [];
  if (targetDate !== today) {
    parts.push(
      `NOTA: esta sesión corresponde al ${weekdayName(targetDate)} ${targetDate}, pero se está generando el ${today} — el atleta la está recuperando fuera de su día original. Tómalo en cuenta para la recuperación (qué entrenó realmente en los días intermedios, según los logs y los ajustes de abajo), no para cambiar el contenido programado del día.`
    );
  }
  if (resolved.movedFromDate) {
    parts.push(
      `El atleta movió a propósito la sesión del ${resolved.movedFromDate} a este día (${targetDate}). Genera la sesión que le tocaba el ${resolved.movedFromDate}, no la que el calendario marcaba para hoy.`
    );
  }
  return parts.join("\n");
}

interface BlockDaySessionRef {
  day_offset: number;
  type: string;
  summary: string;
}

// Yoga is instructor-led at the gym — the engine doesn't script the class itself,
// it just registers that it happened (or not) for fatigue/mobility context.
function yogaPlaceholderExercise(daySummary: string | undefined): PlannedSession["exercises"][number] {
  return {
    name: "Clase de yoga con instructora",
    notes:
      daySummary ??
      "Sesión guiada en el gimnasio. El motor no programa el contenido; solo la registra como recuperación activa/movilidad para efectos de fatiga del bloque.",
  };
}

// Shared by POST and GET: resolves which date the caller is asking about and
// checks it's one we're willing to serve.
function resolveTargetDate(raw: unknown): { date: string } | { error: string; status: number } {
  const today = todayISO();
  if (raw == null || raw === "") return { date: today };
  if (!isValidISODate(raw)) {
    return { error: "Fecha inválida — usa el formato YYYY-MM-DD.", status: 400 };
  }
  // Future days are deliberately not generatable. The engine calibrates on the
  // logs of the last 14 days, so generating next Tuesday today would bake in
  // stale evidence and then present it as the plan. Upcoming days stay visible
  // as the block's summary in /block, which is the right level of detail for
  // something that hasn't happened yet.
  if (raw > today) {
    return {
      error: "Todavía no puedes generar una sesión a futuro — el coach la arma con tus registros más recientes. Puedes ver el resumen del día en Workouts.",
      status: 400,
    };
  }
  return { date: raw };
}

export async function POST(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "No autenticado" }, { status: 401 });

  const today = todayISO();
  const body = await request.json().catch(() => ({}));
  const checkin: CheckIn | null = body?.checkin ?? null;
  // Explicit opt-in to train on a structural rest day. Recorded as an 'extra'
  // adjustment by the client so the coach sees it in the next block.
  const force: boolean = body?.force === true;

  const target = resolveTargetDate(body?.date);
  if ("error" in target) {
    return NextResponse.json({ error: target.error }, { status: target.status });
  }
  const targetDate = target.date;

  const { data: block } = await supabase
    .from("blocks")
    .select("*")
    .eq("status", "active")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!block) {
    return NextResponse.json(
      { error: "No hay un bloque activo. Genera uno primero en /block." },
      { status: 400 }
    );
  }

  // Idempotent: a date that already has a session returns it instead of burning
  // another engine call and leaving a duplicate row that shadows the first.
  // Scoped to the active block: when a new block is activated mid-week, a
  // session generated earlier for the same date under the previous block must
  // not shadow the new plan's session for that day.
  const { data: existing } = await supabase
    .from("sessions")
    .select("*")
    .eq("date", targetDate)
    .eq("block_id", block.id)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (existing) return NextResponse.json(existing);

  const { data: adjustmentRows } = await supabase
    .from("day_adjustments")
    .select("id, date, kind, moved_to_date, note")
    .eq("block_id", block.id);
  const adjustments: DayAdjustment[] = adjustmentRows ?? [];

  const resolved = resolveDay(targetDate, block.start_date, block.raw_plan, adjustments);

  if (!resolved.isInsideBlock) {
    return NextResponse.json(
      { error: `${targetDate} cae fuera del bloque activo (inició ${block.start_date}).` },
      { status: 400 }
    );
  }

  // Rest day: no engine call at all. Returning early is the whole point — the
  // previous version fell through to the generic branch and produced a full
  // workout on a day the plan marked as rest.
  if (resolved.isRestDay && !force) {
    return NextResponse.json({
      rest_day: true,
      date: targetDate,
      week_number: resolved.weekNumber,
      summary:
        resolved.plannedDay?.summary ??
        "Domingo — descanso completo. Sin entrenamiento programado.",
    });
  }

  const { data: profile } = await supabase
    .from("athlete_profile")
    .select("data")
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  // Window starts 14 days before the session being generated rather than before
  // "now", so a catch-up looks at the training that actually preceded that day.
  // It stays open-ended at the top on purpose: when recovering Thursday on
  // Friday, what the athlete did Thursday (the 5k) is real evidence about
  // recovery and the coach should see it.
  const windowStart = addDaysISO(targetDate, -14);

  const { data: recentLogs } = await supabase
    .from("session_logs")
    .select("*, sessions(date, type, week_number, planned_exercises)")
    .gte("created_at", windowStart)
    .order("created_at", { ascending: false });

  const recentAdjustments = adjustments.filter((a) => a.date >= windowStart && a.date <= targetDate);

  const plannedDay: BlockDaySessionRef | null = resolved.plannedDay;
  const dayOffset = resolved.dayOffset;
  const weekNumber = resolved.weekNumber;
  const catchUp = catchUpBlock(resolved, targetDate, today);

  let planned: PlannedSession;

  if (plannedDay?.type === "yoga") {
    // Yoga itself is instructor-led — never scripted. But every yoga day also
    // gets a short Kettlebell Flow / mobility-strength-endurance complement
    // generated by the engine (athlete request: standing structural rule, not
    // a one-off — covers both "went to class, want more" and "missed class").
    const prompt = `
Esta sesión es del ${weekdayName(targetDate)} ${targetDate} (día ${dayOffset}, semana ${weekNumber}) — día de
yoga con instructora según el bloque activo: ${plannedDay.summary}

${catchUp}

La clase de yoga NO se programa (la da una instructora). Genera el trabajo de gym que el
resumen de arriba indica para este mismo día — ese resumen es el plan del bloque y manda
sobre cualquier ejemplo de la metodología: respeta las partes, el enfoque y el tiempo que
señale. Solo si el resumen no detalla nada, arma un complemento corto de baja-media fatiga
según la sección "Yoga" de tu metodología y lo que el perfil declare.

Toma los movimientos del "Banco de vocabulario de movimiento" de tu metodología. NO te
limites a los que ya aparecen en los logs ni repitas los de la última vez que tocó este día.
Si un movimiento no es de nombre universalmente conocido, incluye en sus "notes" 1-2 líneas
de cómo ejecutarlo (posición inicial → acción → qué cuidar) y de dónde viene o cómo buscarlo.

Si el atleta se pierde la clase, este trabajo funciona como el entrenamiento del día.

${checkinBlock(checkin)}

Perfil del atleta (JSON):
${JSON.stringify(profile?.data ?? {}, null, 2)}

Logs de los últimos 14 días (RPE, dolor, sueño, rendimiento real):
${JSON.stringify(recentLogs ?? [], null, 2)}

${adjustmentsForPrompt(recentAdjustments)}

Para cada ejercicio indica también el tiempo de descanso entre series (rest_seconds) y la forma en que
se mide (measure: "reps" para repeticiones, "time" para tiempo sostenido como planchas/holds, "distance"
para carries/desplazamientos). Usa el campo correspondiente a esa medida (reps, time_seconds o
distance_m) y omite los otros dos.

Indica también load_type según cómo se resiste el ejercicio — esto determina si la app le pide al
atleta un peso o no al registrar:
- "weighted": barra, mancuerna, kettlebell, máquina — el atleta registra el peso de trabajo.
- "bodyweight": el cuerpo es la resistencia principal (pull-up, push-up, dip, plancha) — la app no pide
  peso por defecto; solo permite registrar peso EXTRA opcional (cinto, chaleco, mancuerna colgada).
- "band": banda elástica u otra resistencia no cuantificable en kg/lbs (band pull-apart, band rotation,
  band-resisted row) — la app no pide ningún peso, solo reps/tiempo/distancia.

El campo "name" de cada ejercicio va siempre en su término original en inglés (ej. "Back Squat",
"Turkish Get-Up"), nunca traducido al español — el resto de los campos (notes, justification) sí va
en español.

Responde SOLO con un JSON con esta forma exacta (usa "notes" para indicar a qué parte del
trabajo pertenece cada ejercicio):
{
  "exercises": [{
    "name": string,
    "sets": number,
    "measure": "reps" | "time" | "distance",
    "load_type": "weighted" | "bodyweight" | "band",
    "reps": string,
    "time_seconds": number,
    "distance_m": number,
    "rest_seconds": number,
    "notes": string
  }],
  "justification": string,
  "checkin_recommendation": string | null
}
`.trim();

    let kbFlow: {
      exercises: PlannedSession["exercises"];
      justification: string;
      checkin_recommendation: string | null;
    };
    try {
      // Default 4096 max_tokens truncated responses once session detail grew
      // (same failure mode already fixed in new-block) — give real headroom.
      const raw = await askEngine(prompt, 8000);
      kbFlow = parseJsonResponse(raw);
      if (!kbFlow?.exercises?.length) throw new Error("La respuesta no incluyó ejercicios.");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return NextResponse.json(
        { error: `No se pudo generar el complemento del día — respuesta inválida o incompleta del modelo (${message}). Intenta de nuevo.` },
        { status: 502 }
      );
    }

    planned = {
      type: "yoga",
      week_number: weekNumber,
      exercises: [yogaPlaceholderExercise(plannedDay.summary), ...kbFlow.exercises],
      justification: `Día de yoga con instructora (la clase no se programa). ${kbFlow.justification}`,
      checkin_recommendation: kbFlow.checkin_recommendation ?? null,
    };
  } else {
    // Legacy fallback only: blocks generated before 2026-11-30 left Friday
    // without an entry and relied on this rule. New blocks carry an explicit
    // "atletico" day wherever the coach placed it, and never reach this branch.
    const isFriday = dayOfWeek(targetDate) === 5;
    const isAthleticDay = !plannedDay && isFriday;

    const sessionContext = isAthleticDay
      ? `Esta sesión es del ${targetDate} (día ${dayOffset}, semana ${weekNumber}), un VIERNES — día atlético/conditioning/flow según la estructura semanal del atleta. No hay fuerza pesada. Genera una sesión de tipo "atletico": warm up de movilidad (5-10 min) → bloque principal de 20-25 min (KB flow, movimientos atléticos, trabajo explosivo de bajo impacto, o capacidad aeróbica corta) → cooldown. RPE objetivo: 6-7.`
      : plannedDay
      ? `El bloque activo indica que este día (día ${dayOffset}, semana ${weekNumber}) es una sesión de tipo "${plannedDay.type}": ${plannedDay.summary}`
      : `No hay un día exacto definido en el bloque para esta fecha; usa el contexto general del bloque y la semana ${weekNumber}.`;

    // These used to hardcode five named lifts and forbid rotating them ("NUNCA se
    // omiten, sustituyen ni rotan"), plus a mandatory KB finisher on every
    // strength day. Both overrode the methodology (which rotates the variant per
    // block and places conditioning by day) and the block plan itself, so every
    // strength session came out the same no matter what the block said. The
    // session now follows the plan; the methodology supplies the principles.
    const fuerzaKbReminder =
      plannedDay?.type === "fuerza" || (!plannedDay && !isFriday)
        ? `
CÓMO LEER EL PLAN DE HOY — DÍA DE FUERZA:
- Variantes de los patrones de fuerza: usa exactamente la variante que el plan del bloque nombra
  para cada patrón (sentadilla, bisagra, unilateral, jalón, empuje). La variante se mantiene las 4
  semanas del bloque para poder progresar carga: no la cambies hoy por variedad. Si el plan no
  nombra variante para un patrón, usa la que este bloque ya trae en los logs; si tampoco hay, elige
  una de la tabla de variantes de tu metodología con el equipo que el perfil declara, y dilo.
- Un patrón que le toca a este día no se omite; si falta tiempo se recorta en este orden: warm-up,
  accesorios secundarios, tamaño del conditioning, y al final series (nunca el patrón entero).
- Conditioning, accesorios, hipertrofia dirigida y trabajo de rehab/durabilidad: los que el plan del
  bloque indique para hoy, en la dosis que indique. Si el plan no lo detalla, decide con tu
  metodología, la meta vigente y el perfil — no agregues un bloque por costumbre ni lo quites por
  costumbre.
- Dentro de lo que el plan deja abierto (accesorios, composición del conditioning, warm-up), no
  repitas la misma selección de la última vez que tocó este día: revisa los logs y varía.
- Sin ejercicios repetidos: ningún nombre aparece dos veces en la sesión, sin importar la pieza.
`
        : "";

    const prompt = `
Genera la sesión de entrenamiento del ${weekdayName(targetDate)} ${targetDate} para este atleta.

${sessionContext}
${catchUp}
${fuerzaKbReminder}
${checkinBlock(checkin)}

Perfil del atleta (JSON):
${JSON.stringify(profile?.data ?? {}, null, 2)}

Bloque activo completo (inició ${block.start_date}):
${JSON.stringify(block.raw_plan ?? {}, null, 2)}

Logs de los últimos 14 días (RPE, dolor, sueño, rendimiento real):
${JSON.stringify(recentLogs ?? [], null, 2)}

${adjustmentsForPrompt(recentAdjustments)}

Genera el detalle de todo lo que el resumen del día indique. En un día de carrera, la carrera va
como un ejercicio con su indicación de ritmo, distancia o estructura (intervalos, tempo, suave); y
si el resumen o el perfil incluyen trabajo de gym ese día (complemento corto, accesorios, rehab),
genera también esos ejercicios — no los omitas por ser día de carrera.

Para cada ejercicio indica también el tiempo de descanso entre series (rest_seconds) y la forma en que
se mide (measure: "reps" para repeticiones, "time" para tiempo sostenido como planchas/holds, "distance"
para carries/desplazamientos). Usa el campo correspondiente a esa medida (reps, time_seconds o
distance_m) y omite los otros dos.

Indica también load_type según cómo se resiste el ejercicio — esto determina si la app le pide al
atleta un peso o no al registrar:
- "weighted": barra, mancuerna, kettlebell, máquina — el atleta registra el peso de trabajo.
- "bodyweight": el cuerpo es la resistencia principal (pull-up, push-up, dip, plancha) — la app no pide
  peso por defecto; solo permite registrar peso EXTRA opcional (cinto, chaleco, mancuerna colgada).
- "band": banda elástica u otra resistencia no cuantificable en kg/lbs (band pull-apart, band rotation,
  band-resisted row) — la app no pide ningún peso, solo reps/tiempo/distancia.

El campo "name" de cada ejercicio va siempre en su término original en inglés (ej. "Back Squat",
"Romanian Deadlift"), nunca traducido al español — el resto de los campos (notes, justification) sí
va en español.

Antes de escribir "justification", compara lo planeado en el bloque contra lo que los logs recientes
dicen que realmente pasó (RPE, notas por ejercicio, dolor, sensación reportada) y decide explícitamente
si esta sesión mantiene el plan del bloque intacto o si ajusta algo puntual (peso, volumen, ejercicio) —
di cuál de las dos y por qué, con evidencia concreta de los logs, no una frase genérica. Si ves algo
que el atleta debería saber o cambiar (una carga que ya le queda corta, un patrón que se le está
cayendo, una molestia que se repite), dilo en una línea al final.

Responde SOLO con un JSON con esta forma exacta:
{
  "type": "fuerza" | "running" | "atletico" | "otro",
  "week_number": number,
  "exercises": [{
    "name": string,
    "sets": number,
    "measure": "reps" | "time" | "distance",
    "load_type": "weighted" | "bodyweight" | "band",
    "reps": string,
    "time_seconds": number,
    "distance_m": number,
    "rest_seconds": number,
    "notes": string
  }],
  "justification": string,
  "checkin_recommendation": string | null
}
`.trim();

    try {
      // Same headroom rationale as the KB-flow branch: the prompt now carries the
      // full (much more detailed) block plan, and detailed sessions can overflow
      // the 4096-token default, truncating the JSON mid-response.
      const raw = await askEngine(prompt, 12000);
      planned = parseJsonResponse<PlannedSession>(raw);
      if (!planned?.exercises?.length && planned?.type !== "running") {
        throw new Error("La respuesta no incluyó ejercicios.");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return NextResponse.json(
        { error: `No se pudo generar la sesión — respuesta inválida o incompleta del modelo (${message}). Intenta de nuevo.` },
        { status: 502 }
      );
    }
  }

  // "atletico" is a semantic label from the engine; DB constraint only allows the 4 canonical types.
  const dbType = planned.type === "atletico" ? "otro" : planned.type;

  const { data: session, error } = await supabase
    .from("sessions")
    .insert({
      block_id: block.id,
      date: targetDate,
      // Trust the resolved calendar position over the model's echo: on a moved
      // session the model sees the source day's context and can report its week.
      week_number: weekNumber,
      type: dbType,
      title: defaultTitleFor(planned.type),
      planned_exercises: planned.exercises,
      justification: planned.justification,
      coach_recommendation: planned.checkin_recommendation ?? null,
      status: "planned",
      checkin,
      user_id: user.id,
    })
    .select()
    .single();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json(session);
}

export async function GET(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "No autenticado" }, { status: 401 });

  const requested = new URL(request.url).searchParams.get("date");
  const target = resolveTargetDate(requested);
  if ("error" in target) {
    return NextResponse.json({ error: target.error }, { status: target.status });
  }

  // Same scoping as POST: show the active block's session for the date, not a
  // leftover from a block that was replaced mid-week. Dates outside any active
  // block (history) fall back to whatever session exists for that day.
  const { data: activeBlock } = await supabase
    .from("blocks")
    .select("id")
    .eq("status", "active")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (activeBlock) {
    const { data: inBlock, error: inBlockError } = await supabase
      .from("sessions")
      .select("*")
      .eq("date", target.date)
      .eq("block_id", activeBlock.id)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (inBlockError) return NextResponse.json({ error: inBlockError.message }, { status: 500 });
    if (inBlock) return NextResponse.json(inBlock);
    const { data: blockRow } = await supabase.from("blocks").select("start_date").eq("id", activeBlock.id).maybeSingle();
    // Inside the active block's 28 days with no session of its own: nothing yet.
    if (blockRow?.start_date && target.date >= blockRow.start_date && target.date < addDaysISO(blockRow.start_date, 28)) {
      return NextResponse.json(null);
    }
  }

  const { data, error } = await supabase
    .from("sessions")
    .select("*")
    .eq("date", target.date)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  return NextResponse.json(data);
}

function defaultTitleFor(type: string): string {
  switch (type) {
    case "fuerza":
      return "Fuerza del día";
    case "running":
      return "Running";
    case "yoga":
      return "Yoga + Kettlebell Flow";
    case "atletico":
      return "Día Atlético";
    default:
      return "Sesión del día";
  }
}

// Rename the day's session — purely cosmetic, doesn't affect engine logic.
export async function PATCH(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "No autenticado" }, { status: 401 });

  const { session_id, title } = await request.json();
  if (!session_id || !title) {
    return NextResponse.json({ error: "session_id and title are required" }, { status: 400 });
  }
  const { data, error } = await supabase
    .from("sessions")
    .update({ title })
    .eq("id", session_id)
    .select()
    .single();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  return NextResponse.json(data);
}
