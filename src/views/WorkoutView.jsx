import { useState, useEffect } from 'react'
import { WORKOUTS, WORKOUT_ROTATION, resolveEquipment } from '../data/program'
import {
  getNextWorkoutIndex, getLastSets, saveSession, updateSessionSets, getSession, deleteSession,
  getRepRangeOverrides, saveDraft, loadDraft, clearDraft,
} from '../data/storage'
import { formatElapsed } from '../utils/time'
import ExerciseCard from '../components/ExerciseCard'
import ConfirmButton from '../components/ConfirmButton'

// Apply the chosen equipment, then rep range overrides (keyed by the base id, so both variants share one range)
function resolveExercises(exercises, overrides, equipment) {
  return exercises.map(base => {
    const ex = resolveEquipment(base, equipment[base.id])
    const override = overrides[ex.baseId ?? ex.id]
    return override ? { ...ex, repRange: override } : ex
  })
}

// Cap every exercise at 2 sets for an intensity-focused session; leaves 1- and 2-set exercises untouched.
function applySetCap(exercises, capSets) {
  if (!capSets) return exercises
  return exercises.map(ex => ({ ...ex, sets: Math.min(ex.sets, 2) }))
}

function isBilateral(tracking) {
  return tracking === 'perArm' || tracking === 'perLeg' || tracking === 'timePerSide'
}

function isTimeBased(tracking) {
  return tracking === 'time' || tracking === 'timePerSide'
}

function getSides(tracking) {
  return isBilateral(tracking) ? ['left', 'right'] : ['main']
}

function isAtMaxWeight(ex, weight) {
  return ex.maxWeight != null && weight != null && weight !== '' && Number(weight) >= ex.maxWeight
}

// Pre-fill weight from last session; increment by 5 only if every set last time hit the top of the range.
// The increment is capped at exercise.maxWeight when one is set.
// beforeSessionId: when editing a saved session, only sessions older than it count as "last session".
function buildInitialSets(exercises, beforeSessionId = null) {
  const sets = {}
  for (const ex of exercises) {
    const timeBased = isTimeBased(ex.tracking)
    const [, hi] = ex.repRange
    sets[ex.id] = {}
    for (const side of getSides(ex.tracking)) {
      const history = getLastSets(ex.id, side, beforeSessionId)
      const allHitTop = !timeBased && history?.length > 0 && history.every(s => Number(s.reps) >= hi)
      sets[ex.id][side] = Array.from({ length: ex.sets }, (_, i) => {
        if (timeBased) return { seconds: '' }
        const lastWeight = history?.[i]?.weight ?? ''
        const bumped = Math.min(lastWeight + 5, ex.maxWeight ?? Infinity)
        const weight = lastWeight !== '' && allHitTop && !isAtMaxWeight(ex, lastWeight) ? bumped : lastWeight
        return { weight, reps: '' }
      })
    }
  }
  return sets
}

// Per-set goal values derived from last session performance.
// Time-based: add 5s to last hold, capped at range ceiling.
// Rep-based: hit top of range last time (weight bumps) → back to lo; hit range → push to hi; below range → lo.
// At maxWeight the weight can't bump, so hitting the top of the range → last reps + 1 instead.
function computeGoals(exercises, beforeSessionId = null) {
  const goals = {}
  for (const ex of exercises) {
    const timeBased = isTimeBased(ex.tracking)
    const [lo, hi] = ex.repRange
    goals[ex.id] = {}
    for (const side of getSides(ex.tracking)) {
      const history = getLastSets(ex.id, side, beforeSessionId)
      goals[ex.id][side] = Array.from({ length: ex.sets }, (_, i) => {
        const last = history?.[i]
        if (!last) return lo
        if (timeBased) {
          const secs = Number(last.seconds)
          return secs > 0 ? Math.min(secs + 5, hi) : lo
        }
        const reps = Number(last.reps)
        if (reps >= hi) return isAtMaxWeight(ex, last.weight) ? reps + 1 : lo
        return reps >= lo ? hi : lo
      })
    }
  }
  return goals
}

// A draft entry is only usable if it has every side this exercise tracks, each with the right number of sets.
// Guards against stale drafts saved before an exercise's tracking type or set count changed.
function draftMatchesExercise(exSets, ex) {
  return exSets != null && getSides(ex.tracking).every(side => exSets[side]?.length === ex.sets)
}

function buildExercises(workoutIndex, capSets, equipment) {
  const visible = WORKOUTS[workoutIndex].exercises.filter(ex => !ex.hidden)
  const resolved = resolveExercises(visible, getRepRangeOverrides(), equipment)
  return applySetCap(resolved, capSets)
}

// Any reps/seconds entered for this exercise yet
function hasLoggedSets(exSets) {
  return Object.values(exSets ?? {}).some(rows =>
    rows.some(r => (r.reps ?? '') !== '' || (r.seconds ?? '') !== ''))
}

// Saved session sets (numbers, null for blanks) → editable input state (strings, '' for blanks)
function sessionSetsToInputs(exSets) {
  const out = {}
  for (const [side, rows] of Object.entries(exSets)) {
    out[side] = rows.map(row =>
      'seconds' in row
        ? { seconds: row.seconds ?? '' }
        : { weight: row.weight ?? '', reps: row.reps ?? '' })
  }
  return out
}

// Reopen a saved session: work out which DB/BB variants and set cap it was logged with, then load its sets.
// Exercises missing from the session (or whose shape no longer matches) are built fresh from the
// history before it.
function editStateFromSession(session) {
  const workoutIndex = WORKOUT_ROTATION.indexOf(session.workoutId)
  const equipment = {}
  for (const ex of WORKOUTS[workoutIndex].exercises) {
    if (ex.barbell && session.sets[ex.barbell.id]) equipment[ex.id] = 'barbell'
  }
  const uncapped = buildExercises(workoutIndex, false, equipment)
  const capSets = uncapped.some(ex => {
    const rows = session.sets[ex.id]?.[getSides(ex.tracking)[0]]
    return ex.sets > 2 && rows?.length === 2
  })
  const exercises = applySetCap(uncapped, capSets)
  const sets = {}
  for (const ex of exercises) {
    const saved = session.sets[ex.id]
    sets[ex.id] = draftMatchesExercise(saved, ex)
      ? sessionSetsToInputs(saved)
      : buildInitialSets([ex], session.id)[ex.id]
  }
  return { workoutIndex, capSets, equipment, sets }
}

// Everything the view starts with: the saved draft if it's still valid, a session being edited, or a
// fresh workout from the rotation.
function loadInitialState() {
  const draft = loadDraft()
  const editing = draft?.editingSessionId ? getSession(draft.editingSessionId) : null
  const fresh = { workoutStart: null, lastSetAt: {}, editingSessionId: editing?.id ?? null }

  // Just opened from History / the completion screen — no sets in the draft yet
  if (editing && !draft.sets) return { ...fresh, ...editStateFromSession(editing) }

  // A draft for a session that no longer exists is dropped
  const usable = draft && (!draft.editingSessionId || editing) ? draft : null
  const workoutIndex = usable?.workoutIndex ?? getNextWorkoutIndex()
  const capSets = usable?.capSets ?? false
  const equipment = usable?.equipment ?? {}
  const exercises = buildExercises(workoutIndex, capSets, equipment)
  if (usable?.sets && exercises.every(ex => draftMatchesExercise(usable.sets[ex.id], ex))) {
    return {
      workoutIndex, capSets, equipment, sets: usable.sets,
      workoutStart: usable.workoutStart ?? null,
      lastSetAt: usable.lastSetAt ?? {},
      editingSessionId: fresh.editingSessionId,
    }
  }
  if (editing) return { ...fresh, ...editStateFromSession(editing) }
  return { ...fresh, workoutIndex, capSets, equipment, sets: buildInitialSets(exercises) }
}

// 'YYYY-MM-DD' → 'Mon, Dec 14' (local date, no timezone shift)
function formatSessionDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric',
  })
}

export default function WorkoutView() {
  const nextIndex = getNextWorkoutIndex()
  const [initial] = useState(loadInitialState)
  const [workoutIndex, setWorkoutIndex] = useState(initial.workoutIndex)
  // { id, edited } of the session just saved, shown on the completion screen; null while logging
  const [completed, setCompleted] = useState(null)
  const workout = WORKOUTS[workoutIndex]

  // Id of the saved session being edited, or null for a new workout
  const [editingSessionId, setEditingSessionId] = useState(initial.editingSessionId)
  const editingSession = editingSessionId ? getSession(editingSessionId) : null

  const [capSets, setCapSets] = useState(initial.capSets)
  // { [baseExerciseId]: 'barbell' } — absent means dumbbell
  const [equipment, setEquipment] = useState(initial.equipment)
  const exercises = buildExercises(workoutIndex, capSets, equipment)
  const [sets, setSets] = useState(initial.sets)
  const goals = computeGoals(exercises, editingSessionId)

  // Time since each exercise's last logged set, keyed by exercise id
  const [lastSetAt, setLastSetAt] = useState(initial.lastSetAt)
  const [now, setNow] = useState(() => Date.now())
  const [workoutStart, setWorkoutStart] = useState(initial.workoutStart)
  const [workoutElapsed, setWorkoutElapsed] = useState(
    () => workoutStart ? Math.floor((Date.now() - workoutStart) / 1000) : 0
  )

  // Auto-save in-progress sets so a page refresh doesn't lose data
  useEffect(() => {
    if (completed) return
    saveDraft({ workoutIndex, sets, workoutStart, lastSetAt, capSets, equipment, editingSessionId })
  }, [workoutIndex, sets, workoutStart, lastSetAt, capSets, equipment, editingSessionId, completed])

  // Workout duration timer — starts on first logged set; also drives the per-exercise rest clocks
  useEffect(() => {
    if (!workoutStart) return
    const interval = setInterval(() => {
      const t = Date.now()
      setWorkoutElapsed(Math.floor((t - workoutStart) / 1000))
      setNow(t)
    }, 1000)
    return () => clearInterval(interval)
  }, [workoutStart])

  const today = new Date().toLocaleDateString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric',
  })

  function selectWorkout(index) {
    if (index === workoutIndex) return
    setWorkoutIndex(index)
    setCapSets(false)
    setEquipment({})
    setSets(buildInitialSets(buildExercises(index, false, {})))
    setLastSetAt({})
    setWorkoutStart(null)
    setWorkoutElapsed(0)
  }

  function toggleCapSets() {
    if (workoutStart !== null || editingSessionId) return
    const next = !capSets
    setCapSets(next)
    setSets(buildInitialSets(buildExercises(workoutIndex, next, equipment)))
  }

  // Swap one exercise between dumbbell and barbell. Locked once a set of it is logged.
  // The old variant's entry is dropped so its pre-filled weights aren't saved as a session.
  function toggleEquipment(current) {
    if (lastSetAt[current.id] != null || hasLoggedSets(sets[current.id])) return
    const nextEquipment = { ...equipment, [current.baseId]: current.equipment === 'barbell' ? 'dumbbell' : 'barbell' }
    const swapped = buildExercises(workoutIndex, capSets, nextEquipment).find(ex => ex.baseId === current.baseId)
    setEquipment(nextEquipment)
    setSets(prev => {
      const { [current.id]: _, ...rest } = prev
      return { ...rest, ...buildInitialSets([swapped], editingSessionId) }
    })
  }

  function updateSet(exerciseId, side, setIndex, field, value) {
    setSets(prev => {
      const key = side ?? 'main'
      const updated = prev[exerciseId][key].map((s, i) =>
        i === setIndex ? { ...s, [field]: value } : s
      )
      return { ...prev, [exerciseId]: { ...prev[exerciseId], [key]: updated } }
    })

    if ((field === 'reps' || field === 'seconds') && value !== '') {
      const t = Date.now()
      setLastSetAt(prev => ({ ...prev, [exerciseId]: t }))
      setNow(t)
      if (!workoutStart) setWorkoutStart(t)
    }
  }

  function handleComplete() {
    const normalized = {}
    for (const { id: exId } of exercises) {
      const sides = sets[exId]
      normalized[exId] = {}
      for (const [side, rows] of Object.entries(sides)) {
        normalized[exId][side] = rows.map(row =>
          'seconds' in row
            ? { seconds: row.seconds !== '' ? Number(row.seconds) : null }
            : { weight: row.weight !== '' ? Number(row.weight) : null,
                reps:   row.reps   !== '' ? Number(row.reps)   : null }
        )
      }
    }
    if (editingSessionId && updateSessionSets(editingSessionId, normalized)) {
      setCompleted({ id: editingSessionId, edited: true })
    } else {
      setCompleted({ id: saveSession(workout.id, normalized), edited: false })
    }
    clearDraft()
  }

  function resetTimers() {
    setLastSetAt({})
    setWorkoutStart(null)
    setWorkoutElapsed(0)
  }

  function handleStartNext() {
    const next = getNextWorkoutIndex()
    setWorkoutIndex(next)
    setCapSets(false)
    setEquipment({})
    setSets(buildInitialSets(buildExercises(next, false, {})))
    setEditingSessionId(null)
    setCompleted(null)
    resetTimers()
  }

  // Reopen a saved session to fix or add sets
  function startEditing(sessionId) {
    const session = getSession(sessionId)
    if (!session) return
    const state = editStateFromSession(session)
    setWorkoutIndex(state.workoutIndex)
    setCapSets(state.capSets)
    setEquipment(state.equipment)
    setSets(state.sets)
    setEditingSessionId(session.id)
    setCompleted(null)
    resetTimers()
  }

  // Leave edit mode without saving; the session stays as it was
  function cancelEditing() {
    if (!window.confirm('Discard changes to this workout?')) return
    clearDraft()
    handleStartNext()
  }

  // Throw away the workout in progress (nothing saved) and start this workout over from history
  function discardWorkout() {
    setCapSets(false)
    setEquipment({})
    setSets(buildInitialSets(buildExercises(workoutIndex, false, {})))
    resetTimers()
  }

  // Delete the saved session being edited
  function deleteEditingSession() {
    deleteSession(editingSessionId)
    clearDraft()
    handleStartNext()
  }

  const hasProgress = workoutStart !== null || exercises.some(ex => hasLoggedSets(sets[ex.id]))

  if (completed) {
    const nextWorkout = WORKOUTS[getNextWorkoutIndex()]
    const savedSession = getSession(completed.id)
    const savedDate = savedSession ? formatSessionDate(savedSession.date) : today
    return (
      <div className="workout-complete">
        <div className="complete-message">
          <h2>{completed.edited ? 'Changes Saved' : 'Workout Complete'}</h2>
          <p>{workout.label} {completed.edited ? 'updated' : 'logged'} for {savedDate}</p>
        </div>
        <div className="complete-actions">
          <button className="complete-btn" onClick={handleStartNext}>
            Start {nextWorkout.label}
          </button>
          <button className="secondary-btn" onClick={() => startEditing(completed.id)}>
            Edit Workout
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="workout-view">
      <header className="workout-header">
        {editingSession ? (
          <div className="editing-banner">
            <span>Editing saved workout</span>
            <button className="editing-cancel" onClick={cancelEditing}>Cancel</button>
          </div>
        ) : (
        <div className="workout-selector">
          {WORKOUT_ROTATION.map((id, i) => (
            <button
              key={id}
              className={`selector-pill ${i === workoutIndex ? 'active' : ''} ${i === nextIndex && i !== workoutIndex ? 'is-next' : ''}`}
              onClick={() => selectWorkout(i)}
            >
              {id}
            </button>
          ))}
        </div>
        )}
        <div className="workout-header-bottom">
          <div className="workout-title-row">
            <h1 className="workout-title">{workout.label}</h1>
            <button
              className={`cap-sets-toggle ${capSets ? 'active' : ''}`}
              disabled={workoutStart !== null || editingSession != null}
              onClick={toggleCapSets}
            >
              2-Set Day
            </button>
          </div>
          <div className="workout-meta">
            <span className="workout-date">
              {editingSession ? formatSessionDate(editingSession.date) : today}
            </span>
            {workoutStart !== null && (
              <span className="workout-elapsed">{formatElapsed(workoutElapsed)}</span>
            )}
          </div>
        </div>
      </header>

      <div className="exercise-list">
        {exercises.map(ex => (
          <ExerciseCard
            key={ex.id}
            exercise={ex}
            sets={sets[ex.id]}
            goals={goals[ex.id]}
            restSeconds={lastSetAt[ex.id] != null ? Math.floor((now - lastSetAt[ex.id]) / 1000) : null}
            equipmentLocked={lastSetAt[ex.id] != null || hasLoggedSets(sets[ex.id])}
            onToggleEquipment={() => toggleEquipment(ex)}
            onUpdateSet={(side, setIndex, field, value) =>
              updateSet(ex.id, side, setIndex, field, value)
            }
          />
        ))}
      </div>

      <div className="complete-btn-wrap">
        <button className="complete-btn" onClick={handleComplete}>
          {editingSession ? 'Save Changes' : 'Complete Workout'}
        </button>
        {editingSession ? (
          <ConfirmButton label="Delete Workout" confirmLabel="Confirm Delete" onConfirm={deleteEditingSession} />
        ) : hasProgress && (
          <ConfirmButton label="Discard Workout" confirmLabel="Confirm Discard" onConfirm={discardWorkout} />
        )}
      </div>
    </div>
  )
}
