"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ArrowLeft, Pencil, PlayCircle, Timer, Lightbulb, Moon, Check, ChevronDown } from "lucide-react";
import { Collapsible, Badge, TYPE_COLORS, TYPE_LABELS } from "@/components/Collapsible";
import { AutoResizeTextarea } from "@/components/AutoResizeTextarea";

type Unit = "kg" | "lbs";
type Measure = "reps" | "time" | "distance";
type LoadType = "weighted" | "bodyweight" | "band";

interface Exercise {
  name: string;
  measure?: Measure;
  load_type?: LoadType;
  sets?: number;
  reps?: string;
  time_seconds?: number;
  distance_m?: number;
  rest_seconds?: number;
  notes?: string;
}

interface Session {
  id: string;
  date: string;
  week_number: number;
  type: string;
  title?: string | null;
  planned_exercises: Exercise[];
  justification: string;
  coach_recommendation?: string | null;
  checkin?: { sleep_hours?: number | null } | null;
  status: string;
}

interface SetEntry {
  reps: number;
  weight: number;
  // Client-only: the athlete confirmed this set. Never persisted — an
  // unconfirmed set is saved as 0/0, which every reader already treats as
  // "not done" (they filter on weight > 0 / reps > 0).
  done?: boolean;
}

interface PerformanceExercise {
  name: string;
  done: boolean;
  skip_reason?: string;
  notes?: string;
  unit: Unit;
  sets: SetEntry[];
}

interface RunningPerformance {
  distance_km?: number;
}

interface ExistingLog {
  id: string;
  rpe: number | null;
  sleep_hours: number | null;
  pain_flags: { notes?: string } | null;
  readiness_notes: string | null;
  actual_performance:
    | ({ exercises?: PerformanceExercise[] } & RunningPerformance & {
        benchmark_name?: string;
        result?: string;
        notes?: string;
      })
    | null;
  duration_min: number | null;
  calories: number | null;
}

interface StatsData {
  liftProgression: Record<string, Array<{ date: string; unit?: Unit; sets: SetEntry[] }>>;
}

function defaultUnitFor(name: string): Unit {
  return /kettlebell|\bkb\b/i.test(name) ? "kg" : "lbs";
}

function lastEntryFor(stats: StatsData | null, exerciseName: string) {
  const entries = stats?.liftProgression[exerciseName];
  if (!entries || entries.length === 0) return null;
  const last = entries[entries.length - 1];
  const maxSet = last.sets.reduce((max, s) => (s.weight > max ? s.weight : max), 0);
  if (!maxSet) return null;
  return { weight: maxSet, unit: last.unit ?? defaultUnitFor(exerciseName) };
}

function valueLabelFor(measure: Measure): string {
  return measure === "time" ? "seg" : measure === "distance" ? "m" : "reps";
}

function targetLabelFor(ex: Exercise): string | null {
  if (!ex.sets) return null;
  const measure = ex.measure ?? "reps";
  if (measure === "time" && ex.time_seconds) return `${ex.sets} × ${ex.time_seconds}s`;
  if (measure === "distance" && ex.distance_m) return `${ex.sets} × ${ex.distance_m}m`;
  if (ex.reps) return `${ex.sets} × ${ex.reps}`;
  return `${ex.sets} series`;
}

function tutorialUrlFor(name: string): string {
  return `https://www.youtube.com/results?search_query=${encodeURIComponent(`${name} tecnica ejercicio`)}`;
}

function EditableTitle({ title, onSave }: { title: string; onSave: (next: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(title);

  if (editing) {
    return (
      <div className="title-edit">
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          autoFocus
          className="heading-impact"
          style={{ fontSize: "1.6rem" }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              setEditing(false);
              onSave(value);
            }
          }}
        />
        <button
          onClick={() => {
            setEditing(false);
            onSave(value);
          }}
        >
          ✓
        </button>
      </div>
    );
  }

  return (
    <button className="title-edit-trigger heading-impact" style={{ fontSize: "1.6rem" }} onClick={() => setEditing(true)}>
      {title} <Pencil size={16} style={{ verticalAlign: "middle", opacity: 0.5 }} />
    </button>
  );
}

// Perceived effort as words instead of a bare 1-10 number. The field used to
// default to 7, so "7" was what got saved in every session and the engine lost
// its only calibration signal. Each option is anchored on reps left in the
// tank and maps to the RPE scale the engine already reads.
const EFFORT_OPTIONS: Array<{ rpe: number; label: string; hint: string }> = [
  { rpe: 3, label: "Suave", hint: "podías mucho más" },
  { rpe: 5, label: "Cómoda", hint: "te sobraron 3 o más reps" },
  { rpe: 7, label: "Exigente", hint: "te sobraron 1-2 reps" },
  { rpe: 9, label: "Muy dura", hint: "casi no sobró nada" },
  { rpe: 10, label: "Al límite", hint: "no podías más" },
];

function effortOptionFor(rpe: number | null) {
  if (rpe == null) return null;
  if (rpe <= 4) return EFFORT_OPTIONS[0];
  if (rpe <= 6) return EFFORT_OPTIONS[1];
  if (rpe <= 8) return EFFORT_OPTIONS[2];
  if (rpe === 9) return EFFORT_OPTIONS[3];
  return EFFORT_OPTIONS[4];
}

function plannedValueFor(ex: Exercise): number {
  const measure = ex.measure ?? "reps";
  if (measure === "time") return ex.time_seconds ?? 0;
  if (measure === "distance") return ex.distance_m ?? 0;
  const n = parseInt(ex.reps ?? "", 10);
  return Number.isFinite(n) ? n : 0;
}

function humanDate(iso: string): string {
  const d = new Date(`${iso}T12:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("es-MX", { weekday: "short", day: "numeric", month: "short" });
}

function setLabel(s: SetEntry, unit: Unit, measure: Measure, loadType: LoadType): string {
  const value =
    measure === "time" ? `${s.reps || "—"} s` : measure === "distance" ? `${s.reps || "—"} m` : `${s.reps || "—"}`;
  if (loadType === "band") return measure === "reps" ? `${value} reps` : value;
  const weight =
    loadType === "bodyweight"
      ? s.weight
        ? `+${s.weight} ${unit}`
        : "peso corporal"
      : s.weight
      ? `${s.weight} ${unit}`
      : `— ${unit}`;
  return `${weight} × ${value}`;
}

function startKey(sessionId: string) {
  return `ast-session-start-${sessionId}`;
}

function ExerciseCard({
  ex,
  stats,
  perf,
  open,
  onOpen,
  onNext,
  onPatch,
  onUpdateSet,
  onToggleSet,
}: {
  ex: Exercise;
  stats: StatsData | null;
  perf?: PerformanceExercise;
  open: boolean;
  onOpen: () => void;
  onNext?: () => void;
  onPatch?: (patch: Partial<PerformanceExercise>) => void;
  onUpdateSet?: (setIdx: number, field: "reps" | "weight", value: number) => void;
  onToggleSet?: (setIdx: number) => void;
}) {
  const [editIdx, setEditIdx] = useState<number | null>(null);
  const [showNote, setShowNote] = useState(false);
  const measure = ex.measure ?? "reps";
  const loadType = ex.load_type ?? "weighted";
  const loggable = typeof ex.sets === "number" && !!perf && !!onPatch && !!onUpdateSet && !!onToggleSet;
  const last = lastEntryFor(stats, ex.name);
  const target = targetLabelFor(ex);
  const skipped = loggable && perf!.skip_reason !== undefined;
  const doneCount = loggable ? perf!.sets.filter((s) => s.done).length : 0;
  const total = loggable ? perf!.sets.length : 0;
  const complete = loggable && total > 0 && doneCount === total;

  if (!open) {
    return (
      <button
        type="button"
        onClick={onOpen}
        className="exercise-card"
        style={{ display: "flex", width: "100%", justifyContent: "space-between", alignItems: "center", gap: 8, textAlign: "left" }}
      >
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{ex.name}</span>
        <span className="muted" style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0, fontSize: "0.85rem" }}>
          {skipped ? (
            "saltado"
          ) : complete ? (
            <Check size={16} color="var(--accent-positive)" />
          ) : loggable && doneCount > 0 ? (
            `${doneCount}/${total}`
          ) : (
            target
          )}
          <ChevronDown size={14} />
        </span>
      </button>
    );
  }

  return (
    <div className="exercise-card" style={{ borderColor: "var(--border-strong)" }}>
      <div className="exercise-card-header">
        <strong style={{ fontSize: "1.1rem" }}>{ex.name}</strong>
        {target && <span className="chip">{target}</span>}
      </div>

      <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", marginTop: 4 }}>
        {loggable && loadType !== "band" && last != null && (
          <span className="chip">
            última vez: {loadType === "bodyweight" ? "+" : ""}
            {last.weight} {last.unit}
          </span>
        )}
        {ex.rest_seconds ? (
          <span className="chip">
            <Timer size={11} style={{ verticalAlign: "middle", marginRight: 3 }} />
            {ex.rest_seconds}s descanso
          </span>
        ) : null}
        <a
          href={tutorialUrlFor(ex.name)}
          target="_blank"
          rel="noopener noreferrer"
          className="muted"
          style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: "0.8rem" }}
        >
          <PlayCircle size={13} /> Ver tutorial
        </a>
      </div>

      {ex.notes &&
        (ex.notes.length > 60 ? (
          <Collapsible label="Cómo hacerlo">
            <p>{ex.notes}</p>
          </Collapsible>
        ) : (
          <p className="muted" style={{ marginTop: 6 }}>
            {ex.notes}
          </p>
        ))}

      {loggable && skipped && (
        <div style={{ marginTop: 10 }}>
          <p className="muted" style={{ marginBottom: 6 }}>
            Se saltó. Queda registrado, no juzgado — el plan sigue con lo que sí pasó.
          </p>
          <input
            placeholder="¿Por qué no lo hiciste? (opcional)"
            value={perf!.skip_reason ?? ""}
            onChange={(e) => onPatch!({ skip_reason: e.target.value })}
          />
          <button type="button" onClick={() => onPatch!({ skip_reason: undefined })} style={{ marginTop: 8 }}>
            Sí lo hice
          </button>
        </div>
      )}

      {loggable && !skipped && (
        <div style={{ marginTop: 10 }}>
          {perf!.sets.map((s, setIdx) => {
            const editing = editIdx === setIdx;
            return (
              <div key={setIdx} style={{ display: "flex", alignItems: "center", gap: 8, padding: "5px 0", minWidth: 0 }}>
                {editing ? (
                  <div style={{ display: "flex", gap: 6, alignItems: "center", flex: 1, minWidth: 0 }}>
                    {loadType !== "band" && (
                      <input
                        type="number"
                        inputMode="decimal"
                        aria-label={`Peso serie ${setIdx + 1}`}
                        placeholder={loadType === "bodyweight" ? `+${perf!.unit}` : perf!.unit}
                        value={s.weight || ""}
                        onChange={(e) => onUpdateSet!(setIdx, "weight", Number(e.target.value))}
                        style={{ flex: "1 1 0", minWidth: 0, padding: "10px 8px" }}
                      />
                    )}
                    {loadType !== "band" && <span className="muted">×</span>}
                    <input
                      type="number"
                      inputMode="numeric"
                      aria-label={`${valueLabelFor(measure)} serie ${setIdx + 1}`}
                      placeholder={valueLabelFor(measure)}
                      value={s.reps || ""}
                      onChange={(e) => onUpdateSet!(setIdx, "reps", Number(e.target.value))}
                      style={{ flex: "1 1 0", minWidth: 0, padding: "10px 8px" }}
                    />
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setEditIdx(setIdx)}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      textAlign: "left",
                      background: "transparent",
                      border: "none",
                      padding: "8px 0",
                      fontWeight: 600,
                      fontVariantNumeric: "tabular-nums",
                      color: s.done ? "var(--foreground)" : "var(--muted)",
                    }}
                  >
                    {setLabel(s, perf!.unit, measure, loadType)}
                  </button>
                )}
                <button
                  type="button"
                  aria-label={s.done ? `Desmarcar serie ${setIdx + 1}` : `Confirmar serie ${setIdx + 1}`}
                  aria-pressed={!!s.done}
                  onClick={() => {
                    // A set with no value yet can't be confirmed blind — open it
                    // for editing instead of saving a meaningless "0 reps".
                    if (!s.done && !s.reps && !editing) {
                      setEditIdx(setIdx);
                      return;
                    }
                    if (!s.done && !s.reps) return;
                    setEditIdx(null);
                    onToggleSet!(setIdx);
                  }}
                  style={{
                    width: 38,
                    height: 38,
                    flexShrink: 0,
                    padding: 0,
                    borderRadius: 999,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    background: s.done ? "rgba(34,197,94,.15)" : "transparent",
                    borderColor: s.done ? "var(--accent-positive)" : "var(--border-strong)",
                    color: s.done ? "var(--accent-positive)" : "var(--muted)",
                  }}
                >
                  <Check size={18} />
                </button>
              </div>
            );
          })}

          {editIdx !== null && loadType !== "band" && (
            <div className="energy-picker" style={{ marginTop: 6, maxWidth: 140 }}>
              {(["kg", "lbs"] as Unit[]).map((u) => (
                <button key={u} type="button" className={perf!.unit === u ? "selected" : ""} onClick={() => onPatch!({ unit: u })}>
                  {u}
                </button>
              ))}
            </div>
          )}
          {editIdx !== null && loadType === "bodyweight" && (
            <p className="muted" style={{ marginTop: 6, fontSize: "0.8rem" }}>
              Solo peso corporal: deja el peso en blanco. Si agregaste cinto, chaleco o mancuerna, pon ese peso extra.
            </p>
          )}
          {editIdx === null && (
            <p className="muted" style={{ marginTop: 4, fontSize: "0.8rem" }}>
              Toca la palomita si la hiciste como está. Toca la serie para cambiar peso o {valueLabelFor(measure)}.
            </p>
          )}

          {showNote || perf!.notes ? (
            <input
              placeholder="Cómo se sintió, técnica, dolor puntual…"
              value={perf!.notes ?? ""}
              onChange={(e) => onPatch!({ notes: e.target.value })}
              style={{ marginTop: 8 }}
            />
          ) : null}

          <div style={{ display: "flex", gap: 14, marginTop: 10 }}>
            {!showNote && !perf!.notes && (
              <button type="button" className="muted" onClick={() => setShowNote(true)} style={{ background: "transparent", border: "none", padding: 0, fontSize: "0.85rem" }}>
                Agregar nota
              </button>
            )}
            <button type="button" className="muted" onClick={() => onPatch!({ skip_reason: "" })} style={{ background: "transparent", border: "none", padding: 0, fontSize: "0.85rem" }}>
              Saltar ejercicio
            </button>
          </div>
        </div>
      )}

      {onNext && (
        <button type="button" className={complete || !loggable || skipped ? "btn-primary" : ""} onClick={onNext} style={{ marginTop: 12, width: "100%" }}>
          Siguiente ejercicio
        </button>
      )}
    </div>
  );
}

interface RestDayInfo {
  rest_day: true;
  date: string;
  week_number: number;
  summary: string;
}

interface AgendaDay {
  date: string;
  isToday: boolean;
  isFuture: boolean;
  type: string | null;
  summary: string | null;
  isRestDay: boolean;
  movedFromDate: string | null;
  weekNumber: number;
}

export default function SessionPage() {
  return (
    <Suspense fallback={<p className="muted">Cargando…</p>}>
      <SessionPageContent />
    </Suspense>
  );
}

function SessionPageContent() {
  const searchParams = useSearchParams();
  // No `date` means today — the home page's "empezar entrenamiento" keeps
  // working unchanged; the agenda passes an explicit date to open any past day.
  const requestedDate = searchParams.get("date");
  const dateQuery = requestedDate ? `?date=${requestedDate}` : "";

  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [agendaDay, setAgendaDay] = useState<AgendaDay | null>(null);
  const [restDay, setRestDay] = useState<RestDayInfo | null>(null);
  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);
  const [existingLog, setExistingLog] = useState<ExistingLog | null>(null);
  const [stats, setStats] = useState<StatsData | null>(null);
  const [editingLog, setEditingLog] = useState(false);

  // No default on purpose: a pre-filled effort is what the athlete ends up saving.
  const [rpe, setRpe] = useState<number | null>(null);
  const [painYes, setPainYes] = useState<boolean | null>(null);
  const [painNotes, setPainNotes] = useState("");
  const [openIdx, setOpenIdx] = useState<number | null>(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [readinessNotes, setReadinessNotes] = useState("");
  const [perfData, setPerfData] = useState<PerformanceExercise[]>([]);
  const [benchmarkName, setBenchmarkName] = useState("");
  const [benchmarkResult, setBenchmarkResult] = useState("");
  const [benchmarkNotes, setBenchmarkNotes] = useState("");
  const [distanceKm, setDistanceKm] = useState("");
  const [durationMin, setDurationMin] = useState("");
  const [calories, setCalories] = useState("");
  const [logSaved, setLogSaved] = useState(false);

  useEffect(() => {
    setSession(undefined);
    fetch(`/api/coach/today${dateQuery}`)
      .then((r) => r.json())
      .then((d) => setSession(d ?? null))
      .catch(() => setSession(null));
    fetch("/api/stats")
      .then((r) => r.json())
      .then(setStats)
      .catch(() => {});
    // The agenda knows what the day is *supposed* to be even when no session row
    // exists yet — without it, an ungenerated rest day is indistinguishable from
    // an ungenerated training day and both render as "todavía no la generaste".
    fetch("/api/agenda")
      .then((r) => r.json())
      .then((a: { today: string; days: AgendaDay[] }) => {
        const target = requestedDate ?? a.today;
        setAgendaDay(a.days?.find((d) => d.date === target) ?? null);
      })
      .catch(() => {});
  }, [dateQuery, requestedDate]);

  // Generates the session for the date being viewed. On a rest day the API
  // returns `rest_day` instead of a session and never calls the engine; `force`
  // is the athlete's explicit "train anyway", which also records the override so
  // the coach sees it when planning the next block.
  async function generateFor(force = false) {
    setGenerating(true);
    setGenError(null);
    try {
      const res = await fetch("/api/coach/today", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date: requestedDate ?? undefined, force }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setGenError(data.error ?? "No se pudo generar la sesión.");
        return;
      }
      if (data?.rest_day) {
        setRestDay(data as RestDayInfo);
        return;
      }
      if (force && requestedDate) {
        await fetch("/api/day-adjustments", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            date: requestedDate,
            kind: "extra",
            note: "Entrené en un día marcado como descanso.",
          }),
        }).catch(() => {});
      }
      setRestDay(null);
      setSession(data);
    } catch {
      setGenError("No se pudo conectar con el servidor.");
    } finally {
      setGenerating(false);
    }
  }

  useEffect(() => {
    if (!session) return;
    const loggable = session.planned_exercises.filter((ex) => typeof ex.sets === "number");
    setPerfData(
      loggable.map((ex) => {
        const last = lastEntryFor(stats, ex.name);
        return {
          name: ex.name,
          done: true,
          unit: last?.unit ?? defaultUnitFor(ex.name),
          // Pre-filled with the plan (reps) and the last real load (weight) so a
          // set done as written costs one tap instead of two typed numbers.
          sets: Array.from({ length: ex.sets ?? 3 }, () => ({
            reps: plannedValueFor(ex),
            weight: (ex.load_type ?? "weighted") === "weighted" ? last?.weight ?? 0 : 0,
            done: false,
          })),
        };
      })
    );

    fetch(`/api/logs?session_id=${session.id}`)
      .then((r) => r.json())
      .then((log: ExistingLog | null) => {
        if (!log) return;
        setExistingLog(log);
        setRpe(log.rpe ?? null);
        setPainNotes(log.pain_flags?.notes ?? "");
        setPainYes(!!log.pain_flags?.notes);
        setReadinessNotes(log.readiness_notes ?? "");
        setDurationMin(log.duration_min != null ? String(log.duration_min) : "");
        setCalories(log.calories != null ? String(log.calories) : "");
        if (log.actual_performance?.exercises) {
          // Saved logs carry no `done` flag: a set with numbers in it was done.
          setPerfData(
            log.actual_performance.exercises.map((e) => ({
              ...e,
              skip_reason: e.done === false ? e.skip_reason ?? "" : undefined,
              sets: e.sets.map((st) => ({ ...st, done: st.reps > 0 || st.weight > 0 })),
            }))
          );
        }
        if (log.actual_performance?.distance_km != null) setDistanceKm(String(log.actual_performance.distance_km));
        if (log.actual_performance?.benchmark_name) {
          setBenchmarkName(log.actual_performance.benchmark_name);
          setBenchmarkResult(log.actual_performance.result ?? "");
          setBenchmarkNotes(log.actual_performance.notes ?? "");
        }
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.id]);

  function patchExercise(name: string, patch: Partial<PerformanceExercise>) {
    setPerfData((prev) => prev.map((ex) => (ex.name !== name ? ex : { ...ex, ...patch })));
  }

  // Editing a set carries the new value forward to the sets below it that
  // aren't confirmed yet — changing the load once is the common case.
  function updateExerciseSet(name: string, setIdx: number, field: "reps" | "weight", value: number) {
    setPerfData((prev) =>
      prev.map((ex) =>
        ex.name !== name
          ? ex
          : {
              ...ex,
              sets: ex.sets.map((s, j) => (j === setIdx || (j > setIdx && !s.done) ? { ...s, [field]: value } : s)),
            }
      )
    );
  }

  function toggleSet(name: string, setIdx: number) {
    if (session) {
      try {
        const key = startKey(session.id);
        if (!localStorage.getItem(key)) localStorage.setItem(key, String(Date.now()));
      } catch {
        // Storage can be unavailable (private mode); duration just stays manual.
      }
    }
    setPerfData((prev) =>
      prev.map((ex) =>
        ex.name !== name ? ex : { ...ex, sets: ex.sets.map((s, j) => (j !== setIdx ? s : { ...s, done: !s.done })) }
      )
    );
  }

  async function renameSession(title: string) {
    if (!session) return;
    setSession({ ...session, title });
    await fetch("/api/coach/today", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: session.id, title }),
    });
  }

  const hasLoggableExercises = perfData.length > 0;

  function buildPerformance(): object | null {
    const parts: Record<string, unknown> = {};
    if (hasLoggableExercises) {
      parts.exercises = perfData.map((ex) => {
        const anyDone = ex.sets.some((s) => s.done);
        const out: PerformanceExercise = {
          name: ex.name,
          done: anyDone,
          unit: ex.unit,
          sets: ex.sets.map((s) => (s.done ? { reps: s.reps, weight: s.weight } : { reps: 0, weight: 0 })),
        };
        if (ex.notes) out.notes = ex.notes;
        if (!anyDone && ex.skip_reason) out.skip_reason = ex.skip_reason;
        return out;
      });
    }
    if (session?.type === "running" && distanceKm) parts.distance_km = Number(distanceKm);
    if (session?.type === "otro" && benchmarkName) {
      parts.benchmark_name = benchmarkName;
      parts.result = benchmarkResult;
      parts.notes = benchmarkNotes;
    }
    return Object.keys(parts).length ? parts : null;
  }

  // Minutes since the first confirmed set, when that's a plausible session length.
  function measuredDuration(): number | null {
    if (!session) return null;
    try {
      const raw = localStorage.getItem(startKey(session.id));
      if (!raw) return null;
      const min = Math.round((Date.now() - Number(raw)) / 60000);
      return min >= 5 && min <= 240 ? min : null;
    } catch {
      return null;
    }
  }

  // The one thing worth seeing after saving: a load that beat the last time,
  // or failing that, what got done.
  function buildHighlight(duration: number | null): string {
    for (const ex of perfData) {
      const last = lastEntryFor(stats, ex.name);
      const best = ex.sets.reduce((m, s) => (s.done && s.weight > m ? s.weight : m), 0);
      if (last && last.unit === ex.unit && best > last.weight) {
        return `${ex.name}: +${Math.round((best - last.weight) * 10) / 10} ${ex.unit} contra la última vez.`;
      }
    }
    const doneExercises = perfData.filter((ex) => ex.sets.some((s) => s.done)).length;
    const base = doneExercises ? `${doneExercises} ejercicios hechos` : "Sesión registrada";
    return duration ? `${base} en ${duration} min.` : `${base}.`;
  }

  const untouched = perfData.filter((ex) => !ex.sets.some((s) => s.done) && ex.skip_reason === undefined).map((ex) => ex.name);

  async function submitLog() {
    if (!session) return;
    setLogSaved(false);
    setSaveError(null);
    if (rpe == null) {
      setSaveError("Falta decir qué tan dura fue.");
      return;
    }
    const duration = durationMin ? Number(durationMin) : measuredDuration();
    setSaving(true);
    try {
      const res = await fetch("/api/logs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: session.id,
          rpe,
          // Sleep is asked once a day, in the check-in. Re-asking it here is
          // what produced a second pre-filled "7".
          sleep_hours: existingLog?.sleep_hours ?? session.checkin?.sleep_hours ?? null,
          pain_flags: painYes && painNotes ? { notes: painNotes } : null,
          readiness_notes: readinessNotes,
          actual_performance: buildPerformance(),
          duration_min: duration,
          calories: calories ? Number(calories) : null,
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setSaveError(
          res.status === 401
            ? "Tu sesión de acceso expiró. Entra de nuevo y guarda otra vez — lo que capturaste sigue aquí."
            : `No se guardó${data?.error ? ` (${data.error})` : ""}. Intenta de nuevo — lo que capturaste sigue aquí.`
        );
        return;
      }
      const log = (await res.json().catch(() => null)) as ExistingLog | null;
      if (log) setExistingLog(log);
      if (duration && !durationMin) setDurationMin(String(duration));
      setHighlight(buildHighlight(duration));
      setLogSaved(true);
      setEditingLog(false);
      setSession({ ...session, status: "completed" });
      try {
        localStorage.removeItem(startKey(session.id));
      } catch {
        // Nothing to clean up if storage is unavailable.
      }
    } catch {
      setSaveError("No se pudo conectar. Revisa tu conexión y guarda otra vez — lo que capturaste sigue aquí.");
    } finally {
      setSaving(false);
    }
  }

  if (session === undefined) return <p className="muted">Cargando…</p>;

  if (session === null) {
    const backHref = requestedDate ? "/block" : "/";
    const isRest = restDay !== null || agendaDay?.isRestDay === true;
    const dayLabel = requestedDate ?? "hoy";

    return (
      <div>
        <Link href={backHref} className="muted" style={{ display: "inline-flex", alignItems: "center", gap: 6, marginBottom: 16 }}>
          <ArrowLeft size={16} /> Volver
        </Link>

        {isRest ? (
          <div className="card">
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
              <Moon size={18} style={{ color: "#94a3b8" }} />
              <h2 style={{ margin: 0 }}>Día de descanso</h2>
            </div>
            <p className="muted">
              {restDay?.summary ?? agendaDay?.summary ?? "Sin entrenamiento programado."}
            </p>
            <p className="muted" style={{ marginTop: 10 }}>
              El domingo es descanso completo. La adaptación pasa aquí, no solo bajo la barra.
            </p>
            {!agendaDay?.isFuture && (
              <button onClick={() => generateFor(true)} disabled={generating} style={{ marginTop: 12 }}>
                {generating ? "Generando…" : "Entrenar de todos modos"}
              </button>
            )}
            {genError && <p className="muted" style={{ color: "#ef4444", marginTop: 10 }}>⚠️ {genError}</p>}
          </div>
        ) : agendaDay?.isFuture ? (
          <div className="card">
            <h2>Todavía no</h2>
            <p className="muted">
              {agendaDay.summary ?? "Sin detalle disponible."}
            </p>
            <p className="muted" style={{ marginTop: 10 }}>
              El desglose de este día se genera con tus registros más recientes, así que se arma el
              mismo día. Por ahora esto es lo que trae el plan del bloque.
            </p>
          </div>
        ) : (
          <div className="card">
            <h2>{requestedDate ? `Sesión del ${dayLabel}` : "Sesión de hoy"}</h2>
            {agendaDay?.movedFromDate && (
              <p className="muted" style={{ marginTop: 4 }}>
                Es la sesión que te tocaba el {agendaDay.movedFromDate}, movida a este día.
              </p>
            )}
            {agendaDay?.summary && (
              <p className="muted" style={{ marginTop: 8 }}>{agendaDay.summary}</p>
            )}
            <p className="muted" style={{ marginTop: 10 }}>
              Todavía no has generado el desglose de este día.
            </p>
            <button onClick={() => generateFor(false)} disabled={generating} style={{ marginTop: 12 }}>
              {generating ? "Generando…" : "Generar el desglose"}
            </button>
            {genError && <p className="muted" style={{ color: "#ef4444", marginTop: 10 }}>⚠️ {genError}</p>}
          </div>
        )}
      </div>
    );
  }

  const showLogForm = session.status !== "completed" || editingLog;

  return (
    <div>
      <Link
        href={requestedDate ? "/block" : "/"}
        className="muted"
        style={{ display: "inline-flex", alignItems: "center", gap: 6, marginBottom: 16 }}
      >
        <ArrowLeft size={16} /> Volver
      </Link>

      {agendaDay?.movedFromDate && (
        <p className="muted" style={{ marginBottom: 10 }}>
          Sesión del {agendaDay.movedFromDate}, hecha el {session.date}.
        </p>
      )}

      <div className="card">
        <div className="exercise-card-header" style={{ marginBottom: 0 }}>
          <EditableTitle title={session.title || TYPE_LABELS[session.type] || session.type} onSave={renameSession} />
          <Badge color={TYPE_COLORS[session.type]}>{TYPE_LABELS[session.type] ?? session.type}</Badge>
        </div>
        <p className="muted" style={{ marginTop: 2 }}>
          {humanDate(session.date)} · Semana {session.week_number}
          {existingLog?.duration_min ? ` · ${existingLog.duration_min} min` : ""}
          {existingLog?.rpe != null ? ` · ${effortOptionFor(existingLog.rpe)?.label}` : ""}
        </p>
      </div>

      {session.coach_recommendation && (
        <div className="card" style={{ borderColor: "var(--border-strong)" }}>
          <div className="exercise-card-header" style={{ marginBottom: 4 }}>
            <strong style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <Lightbulb size={16} /> Recomendación del coach para hoy
            </strong>
          </div>
          <p style={{ margin: 0 }}>{session.coach_recommendation}</p>
          <p className="muted" style={{ marginTop: 6, fontSize: "0.82rem" }}>
            Es una sugerencia, no un ajuste automático — tú decides si la aplicas.
          </p>
        </div>
      )}

      <div className="card">
        {session.planned_exercises.map((ex, i) => {
          const perf = perfData.find((p) => p.name === ex.name);
          const isLast = i === session.planned_exercises.length - 1;
          return (
            <ExerciseCard
              key={i}
              ex={ex}
              stats={stats}
              perf={perf}
              open={openIdx === i}
              onOpen={() => setOpenIdx(i)}
              onNext={isLast ? undefined : () => setOpenIdx(i + 1)}
              onPatch={perf ? (patch) => patchExercise(ex.name, patch) : undefined}
              onUpdateSet={perf ? (setIdx, field, value) => updateExerciseSet(ex.name, setIdx, field, value) : undefined}
              onToggleSet={perf ? (setIdx) => toggleSet(ex.name, setIdx) : undefined}
            />
          );
        })}
        <Collapsible label="¿Por qué esta sesión?">
          <p className="muted">{session.justification}</p>
        </Collapsible>
      </div>

      {session.status === "completed" && !editingLog && (
        <div className="card">
          <h2 style={{ marginBottom: 4 }}>{logSaved ? "Sesión guardada" : "Sesión registrada"}</h2>
          {logSaved && highlight && (
            <p style={{ color: "var(--accent-positive)", margin: "0 0 10px" }}>{highlight}</p>
          )}
          <button onClick={() => setEditingLog(true)}>Editar registro</button>
        </div>
      )}

      {showLogForm && (
        <div className="card">
          <h2>¿Qué tan dura fue?</h2>
          <div role="radiogroup" aria-label="Qué tan dura fue la sesión" style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 16 }}>
            {EFFORT_OPTIONS.map((opt) => {
              const selected = effortOptionFor(rpe)?.rpe === opt.rpe;
              return (
                <button
                  key={opt.rpe}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => {
                    setRpe(opt.rpe);
                    setSaveError(null);
                  }}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 10,
                    textAlign: "left",
                    borderColor: selected ? "var(--foreground)" : "var(--border-strong)",
                    background: selected ? "var(--surface-3)" : "transparent",
                  }}
                >
                  <span style={{ fontWeight: selected ? 600 : 500 }}>{opt.label}</span>
                  <span className="muted" style={{ fontSize: "0.82rem" }}>{opt.hint}</span>
                </button>
              );
            })}
          </div>

          <div className="field">
            <label>¿Algo te dolió?</label>
            <div className="energy-picker" style={{ maxWidth: 200 }}>
              <button type="button" className={painYes === false ? "selected" : ""} onClick={() => setPainYes(false)}>
                No
              </button>
              <button type="button" className={painYes === true ? "selected" : ""} onClick={() => setPainYes(true)}>
                Sí
              </button>
            </div>
            {painYes && (
              <AutoResizeTextarea
                value={painNotes}
                onChange={(e) => setPainNotes(e.target.value)}
                minRows={2}
                placeholder="Dónde y en qué movimiento"
                style={{ marginTop: 8 }}
              />
            )}
          </div>

          {session.type === "running" && (
            <div className="field">
              <label>Distancia (km)</label>
              <input type="number" step="0.1" inputMode="decimal" value={distanceKm} onChange={(e) => setDistanceKm(e.target.value)} placeholder="5.0" />
            </div>
          )}

          {session.type === "otro" && (
            <div>
              <div className="field">
                <label>Nombre de la prueba</label>
                <input value={benchmarkName} onChange={(e) => setBenchmarkName(e.target.value)} placeholder="AMRAP 12 min" />
              </div>
              <div className="field">
                <label>Resultado</label>
                <input value={benchmarkResult} onChange={(e) => setBenchmarkResult(e.target.value)} placeholder="4:32 o 12+7" />
              </div>
            </div>
          )}

          <Collapsible label="Más detalles (opcional)">
            <div className="field">
              <label>Duración (min)</label>
              <input type="number" inputMode="numeric" value={durationMin} onChange={(e) => setDurationMin(e.target.value)} placeholder="Se mide sola desde tu primera serie" />
            </div>
            <div className="field">
              <label>Calorías</label>
              <input type="number" inputMode="numeric" value={calories} onChange={(e) => setCalories(e.target.value)} placeholder="350" />
            </div>
            {session.type === "otro" && (
              <div className="field">
                <label>Notas de la prueba</label>
                <AutoResizeTextarea value={benchmarkNotes} onChange={(e) => setBenchmarkNotes(e.target.value)} minRows={2} />
              </div>
            )}
            <div className="field">
              <label>Nota para el coach</label>
              <AutoResizeTextarea value={readinessNotes} onChange={(e) => setReadinessNotes(e.target.value)} minRows={2} />
            </div>
          </Collapsible>

          {untouched.length > 0 && (
            <p className="muted" style={{ marginTop: 12, fontSize: "0.85rem" }}>
              Sin series marcadas: {untouched.join(", ")}. Se guardan como no hechos.
            </p>
          )}

          {saveError && (
            <p role="alert" style={{ color: "var(--accent-attention)", marginTop: 12 }}>
              {saveError}
            </p>
          )}

          <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
            <button className="btn-primary" onClick={submitLog} disabled={saving} style={{ flex: 1 }}>
              {saving ? "Guardando…" : "Guardar"}
            </button>
            {editingLog && <button onClick={() => setEditingLog(false)}>Cancelar</button>}
          </div>
        </div>
      )}
    </div>
  );
}
