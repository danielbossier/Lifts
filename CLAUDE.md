# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev      # start dev server at localhost:5173
npm run build    # production build to dist/
npm run preview  # preview the production build locally
```

No test suite or linter is configured.

## Project Overview

Personal workout tracker — static site deployed to GitHub Pages. No backend. All data persists in `localStorage` under the key `wt-v1`. Single user, no auth.

The program is a fixed 3-workout Upper/Lower rotation: **A1 → B → A2 → repeat**. The workouts are fully hardcoded in `src/data/program.js` and are not user-editable, with the exception of per-exercise rep ranges (stored as overrides in localStorage).

## Architecture

### Data layer (`src/data/program.js`)

Single source of truth for all exercises. Each exercise has a `tracking` field that drives every downstream decision — which set row component renders, how state is shaped, and how localStorage stores logs:

| `tracking` value | Meaning | Set state shape |
|---|---|---|
| `normal` | both sides together, weight + reps | `{ main: [{weight, reps}] }` |
| `perArm` | left/right independently, weight + reps | `{ left: [{weight, reps}], right: [{weight, reps}] }` |
| `perLeg` | same as perArm | same |
| `time` | timed hold, no weight | `{ main: [{seconds}] }` |
| `timePerSide` | timed hold, left/right independently | `{ left: [{seconds}], right: [{seconds}] }` |

`repRange: [lo, hi]` — for time-based exercises this is seconds, not reps. `lo` is the fallback goal when there is no history.

`maxWeight` (optional) — heaviest available load (dumbbell exercises use `DB_MAX_WEIGHT = 100`, i.e. the heaviest dumbbell). Weight auto-increment is capped here, and once at the cap the goal logic progresses reps past the range instead (see `computeGoals`). Note: some ids are legacy and don't match the name (e.g. `incline-db-row` is Cable Row), so `maxWeight` is set explicitly per exercise rather than inferred from the id.

`hidden` (optional) — leaves the exercise out of `WorkoutView` and Settings while keeping it in the data, so old logs still show in History, Records (only if a record exists) and the CSV export. Currently set on Hanging Leg Raise.

`barbell` (optional) — `{ id, name }` for a barbell alternative (currently Flat and Incline Dumbbell Press). `resolveEquipment(ex, equipment)` returns the chosen variant with `baseId` (the dumbbell id) and `equipment` (`'dumbbell'|'barbell'`) set. The barbell variant has its own `id` so its history, goals and PRs are kept apart from the dumbbell numbers (dumbbell weight is per hand, barbell is total), shares the base exercise's rep range override (keyed by `baseId`), and has no `maxWeight`. `getExerciseVariants(ex)` lists every variant, which History/Records/CSV export use to find logged data under either id.

Exercise order in each workout's array is the order shown everywhere (workout, Settings, History, Records). A1 alternates push and pull so the front delts and upper chest aren't hit back-to-back: Flat Press → Pull Up → Seated OHP → Cable Row → Close Grip Pull-Down → Incline Fly → Face Pull → Skull Crushers → planks. Reordering is safe: logs are keyed by `id`, not position, and draft validation doesn't depend on order.

`exercise.id` is stable across workouts — `getLastSets` searches all sessions in reverse so history is shared across days for the same exercise.

### Storage layer (`src/data/storage.js`)

All localStorage access goes through this module. The stored object shape:

```js
{
  nextWorkoutIndex: 0,          // 0–2, index into WORKOUT_ROTATION
  sessions: [
    {
      id: '1718483200000',      // Date.now() string
      workoutId: 'A1',
      date: '2026-06-15',
      sets: {
        'flat-db-press': { main: [{ weight: 135, reps: 7 }, ...] },
        'incline-db-curl': { left: [...], right: [...] },
        'straight-plank': { main: [{ seconds: 45 }, ...] },
      }
    }
  ],
  repRangeOverrides: {          // only present when user has changed a range
    'flat-db-press': [8, 12],
  }
}
```

Key functions:
- `getNextWorkoutIndex()` — which workout is up next in rotation; clamps with `% WORKOUT_ROTATION.length` to guard against stale localStorage values
- `getLastSets(exerciseId, side, beforeSessionId?)` — most recent set entries for an exercise+side, searched newest-first across all sessions. With `beforeSessionId` (edit mode) only sessions older than that one are searched, so an edited session's goals don't come from itself
- `saveSession(workoutId, sets)` — persists the session and advances `nextWorkoutIndex` based on the workout that was *actually completed* (not just `+1`), so manually selecting an out-of-order workout keeps the rotation coherent. Returns the new session id
- `deleteSession(id)` — removes a session; if it was the newest, `nextWorkoutIndex` steps back to that workout so it's up next again. Clears the draft if it was editing that session
- `getSession(id)` / `updateSessionSets(id, sets)` — edit mode: replace a saved session's sets in place (id, date, workout and rotation untouched)
- `getRepRangeOverrides()` / `saveRepRangeOverride(id, [lo, hi])` / `clearRepRangeOverride(id)` — rep range customization
- `importSessions(sessions)` — merges imported sessions, skipping ones already present (same id, or same date + workout when the file had no id; ids are then derived from the date). Re-sorts sessions chronologically (`getLastSets` depends on that order) and sets `nextWorkoutIndex` from the newest session. Returns `{ added, duplicates }`.
- `getPersonalRecords()` — scans all sessions and returns the best set per exercise per side: highest weight (ties broken by reps) for weight-based, longest hold for time-based
- `saveDraft({ workoutIndex, sets, workoutStart, lastSetAt, capSets, equipment, editingSessionId })` / `loadDraft()` / `clearDraft()` — persists in-progress workout state (workout timer start timestamp, per-exercise last-set timestamps, the 2-set toggle, the DB/BB choices, and the session being edited) so a page refresh doesn't lose data
- `beginEditSession(id)` — writes a draft holding only `editingSessionId`; WorkoutView fills in the sets from the session on mount. `draftHasLoggedSets()` lets callers confirm before overwriting an in-progress workout

### Utilities (`src/utils/time.js`)

`src/utils/csv.js` — CSV export/import, used by the Data section in Settings:
- `sessionsToCsv(sessions)` — long-format CSV, one row per set: date, session_id, workout, exercise, exercise_id, muscle_group, side, set, weight, reps, seconds. Every set is written, including unfinished ones (blank reps/seconds), so an import reproduces sessions exactly — the weight bump in `buildInitialSets` depends on *every* set of the last session hitting the top of the range.
- `downloadCsv(filename, csv)` — triggers a browser download.
- `csvToSessions(text)` — parses an export back into sessions. Columns are matched by header name; rows are grouped by `session_id`, or by date + workout for older exports without that column. Set entry shape (`seconds` vs `weight`/`reps`) comes from the exercise's `tracking`. Rows with a bad date, unknown workout, bad side or set number are counted in `skippedRows`; missing required columns throw.

The CSV holds sessions only — rep range overrides are not exported.

`formatElapsed(secs)` — formats a seconds count as `m:ss`, or `h:mm:ss` past an hour. Shared by the workout-duration display and the per-exercise rest badges (both in `WorkoutView`/`ExerciseCard`).

### WorkoutView (`src/views/WorkoutView.jsx`)

Core logic lives here. On each render, exercises are resolved by dropping `hidden` ones, applying the DB/BB choice, merging rep range overrides into the hardcoded data and applying the 2-set cap (`buildExercises` = filter + `resolveExercises` + `applySetCap`), then:

- `buildInitialSets(exercises)` — constructs blank set state, pre-filling weight from the most recent session for that exercise+side; auto-increments weight by 5 only if *every* set in that last session hit the top of the rep range (one missed set withholds the bump for all sets); the bump never exceeds `exercise.maxWeight`
- `computeGoals(exercises)` — per-set goal values derived from last session:
  - Rep-based: last reps ≥ hi (weight just bumped) → goal = lo; last reps ≥ lo → goal = hi; otherwise → lo; no history → lo
  - At `maxWeight` (last weight ≥ cap): last reps ≥ hi → goal = last reps + 1, since the weight can't bump — reps keep progressing past the range
  - Time-based: last seconds + 5, capped at hi; no history → lo
- Goals are computed fresh each render (reads localStorage) — they don't need to be state

**Draft validation:** When loading a draft, the code checks (`draftMatchesExercise`) that every exercise in the current workout has an entry in `draft.sets` with every side its `tracking` requires, each holding exactly `ex.sets` rows. If any don't match (e.g. stale draft from before an exercise's tracking type or set count changed), the draft is discarded and sets are rebuilt from history. This prevents crashes when the program changes.

**2-Set Day toggle:** `capSets` (state in `WorkoutView`) caps every exercise at 2 sets via `applySetCap` — exercises already programmed for 1 or 2 sets are untouched, only 3-set exercises shrink. The toggle button is disabled once `workoutStart` is set (i.e. after the first set of the session is logged), so there's never a mismatch between already-logged data and a reshaped exercise list. It always starts `false` for a fresh session — switching workouts (`selectWorkout`) or starting the next one (`handleStartNext`) resets it.

**DB/BB toggle:** `equipment` (state in `WorkoutView`, `{ [baseId]: 'barbell' }`, absent = dumbbell) is applied in `resolveExercises` before rep range overrides. `ExerciseCard` shows a DB | BB switch for exercises with a `barbell` option. `toggleEquipment` rebuilds only that exercise's sets from the new variant's history and drops the old variant's entry, so its pre-filled weights don't get saved. The switch locks once a set of that exercise is logged. It resets to dumbbell for a new session (`selectWorkout` / `handleStartNext`) and is kept in the draft.

**Workout timer:** Starts when the first set is logged. The start timestamp (`workoutStart`) is persisted in the draft so the timer survives page refreshes. Displayed in the header next to the date. Resets when switching workouts or starting the next workout. The same 1Hz interval also drives the per-exercise rest clocks below (shared `now` state) rather than running a second timer.

**Per-exercise rest timers:** `lastSetAt` (state in `WorkoutView`, `{ [exerciseId]: timestampMs }`) records when each exercise's most recent set was logged, independent of other exercises. Each `ExerciseCard` receives its own `restSeconds` (derived from `now - lastSetAt[ex.id]`) and shows a small "Rest m:ss" badge next to its rep-range label — only while that exercise still has incomplete sets. This replaced an earlier single global rest banner that reset to whichever exercise was touched most recently, which lost track of exercises still resting when alternating between lifts.

**Workout selector:** A pill row in the header lets the user pick any of the 3 workouts. The rotation's suggested next workout is indicated with a green dot. Switching pills resets `sets` state via `selectWorkout(index)`.

**Edit mode:** A saved session can be reopened from the completion screen (Edit Workout) or from an expanded History card (App's `editSession` writes the draft via `beginEditSession` and switches tabs, confirming first if a workout in progress has logged sets). `editingSessionId` (state, kept in the draft) marks edit mode. `editStateFromSession` infers the DB/BB choice (a barbell id in the session's sets) and the 2-set cap (a 3-set exercise saved with 2 rows), then loads the saved sets as input strings; exercises missing from the session are built from the history *before* it. In edit mode the workout pills are replaced by an "Editing saved workout" banner with Cancel (discards changes), the header shows the session's date, the 2-Set toggle is locked, goals/pre-fills use `beforeSessionId`, and the button reads Save Changes, which calls `updateSessionSets` instead of `saveSession`. The DB/BB switch locks for any exercise with logged reps/seconds (not only ones logged this visit).

**Complete Workout:** Normalizes string inputs to numbers (empty → `null`) for the exercises currently shown only (so leftover draft entries, e.g. for a now-hidden exercise or the unselected DB/BB variant, aren't saved), calls `saveSession`, then shows a completion screen with a button to initialize the next workout and an Edit Workout button that reopens the just-saved session (`startEditing`). In edit mode it calls `updateSessionSets` instead.

**Discard / Delete:** Below the Complete button, a red Discard Workout button appears once anything is logged (`hasProgress`); it rebuilds the current workout fresh (sets, timers, 2-set and DB/BB choices reset) without saving. In edit mode the red button is Delete Workout instead, which calls `deleteSession` and returns to the next workout in the rotation. Both use `ConfirmButton` (`src/components/ConfirmButton.jsx`): the first tap swaps the button for Cancel / Confirm, and only Confirm runs the action. No `window.confirm` popups.

### Component routing

`ExerciseCard` receives `exercise`, `sets[ex.id]`, `goals[ex.id]`, and `restSeconds` (nullable, see above), then renders one of four set-row components based on `exercise.tracking`:
- `NormalSetRow` — weight + reps + goal
- `PerSideSetRow` — two rows (L/R) per set, weight + reps + separate L/R goals
- `TimeSetRow` — seconds + goal (no weight)
- `TimePerSideSetRow` — two rows (L/R) per set, seconds + separate L/R goals

Goals flow as `goals[ex.id] = { main: [n, n, n] }` or `{ left: [...], right: [...] }` — a per-set array per side, not a single value.

`ConfirmButton` (`src/components/ConfirmButton.jsx`) — shared two-tap button for destructive actions (`label`, `confirmLabel`, `onConfirm`, optional `className`, `small` for pill-sized buttons). The first tap shows Cancel / Confirm in place; only Confirm calls `onConfirm`. Use it rather than `window.confirm`, which is easy to miss on mobile. The edit-mode Cancel and App's "discard in-progress workout to edit another" prompt still use `window.confirm`.

### Records view (`src/views/PRView.jsx`)

Displays personal records for every exercise, grouped by workout. For each exercise:
- Weight-based: shows best set as `weight × reps` (green) plus an estimated 1RM in blue using the Epley formula: `weight × (1 + reps / 30)`. 1RM is omitted when reps = 1.
- Time-based: shows longest hold in seconds. No 1RM estimate.
- Per-side exercises (perArm, perLeg, timePerSide): shows separate L and R records.

Data sourced from `getPersonalRecords()` in storage.js.

### Settings view (`src/views/SettingsView.jsx`)

A **Data** section at the top has Download CSV (disabled when there are no sessions) and Upload CSV, which merges an exported file via `csvToSessions` + `importSessions` and shows the result (added / already on device / invalid rows) in place of the row's subtext. See `src/utils/csv.js`.

Lists all unique exercises once (deduplicated by `exercise.id`, grouped under their first workout section). Each row shows the exercise name and two number inputs for `[lo, hi]`. Saves to localStorage on blur. Overridden ranges show in blue with a ↺ reset button. Clearing an override restores the hardcoded default.

### History view (`src/views/HistoryView.jsx`)

Lists sessions newest-first via `getAllSessions()`. Each session is a collapsible card showing the workout label and date. Expanding a card iterates `workout.exercises` in order (expanded with `getExerciseVariants`, so barbell sets show as their own entry) and renders any logged sets. An expanded card ends with an Edit Workout button that calls `onEditSession(id)` (from App), which opens that session in edit mode on the Workout tab, next to a Delete `ConfirmButton` (two taps, then `deleteSession`; the list is kept in state so it refreshes).

Set data is formatted by `summariseSets(exSets, tracking)` which returns `[{ label, entries }]` — `label` is `''` for non-sided exercises or `'L'`/`'R'` for bilateral, and `entries` is an array of strings like `'50×7'` (reps) or `'45s'` (time). Exercises with no logged sets (all-null values) are skipped. The `·`-separated entries are rendered in a monospaced numeric font for easy scanning.

### Styling

Single CSS file at `src/index.css`. Dark theme via CSS custom properties on `:root`. Mobile-first, max-width 480px centered. Tab bar is fixed-height at bottom (`--tab-height: 56px`). Set table column grids are defined using CSS `:has()` selectors that target the column class names present in each row.

## Deployment

GitHub Pages via static build. `vite.config.js` sets `base: '/Lifts/'`. The `dist/` folder is the deployable artifact.
