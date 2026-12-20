import type { Arbitrary, Cause, Effect, Schema, Scope } from "effect"
import { Data } from "effect"

/**
 * What the runner tells `run` about the command it is sending.
 *
 * @since 0.1.0
 */
export interface Step<State> {
  /** Whether the model accepts the command in the current state. */
  readonly accepted: boolean
  /** The model state before the command. */
  readonly state: State
}

/**
 * A model of the expected behaviour, and how to drive and observe the system under test.
 *
 * @since 0.1.0
 */
export interface Model<State, Cmd, Sut, Obs, E = never, R = never> {
  /** The commands to generate: a Schema (often a union of `TaggedStruct`s) or an `Arbitrary`. */
  readonly commands: Schema.Codec<Cmd, unknown, never, never> | Arbitrary.Arbitrary<Cmd>
  readonly initial: State
  /**
   * The rule: the state after `cmd`, or `undefined` when the model does not accept `cmd` in `state`. Must be pure
   * and return a new state rather than change `state`: each sequence is worked out on the model before it runs.
   */
  readonly next: (state: State, cmd: Cmd) => State | undefined
  /** A fresh system for one sequence. Runs in a Scope that closes when the sequence ends. */
  readonly sut: Effect.Effect<Sut, E, R | Scope.Scope>
  /** Sends `cmd` to the system. */
  readonly run: (sut: Sut, cmd: Cmd, step: Step<State>) => Effect.Effect<void, E, R>
  /** What the system shows from outside. */
  readonly observe: (sut: Sut) => Effect.Effect<Obs, E, R>
  /** What the model says the system should show. */
  readonly project: (state: State) => Obs
  /** Compares the two. Defaults to `Equal.equals`, which compares plain objects and arrays by value. */
  readonly equals?: (expected: Obs, actual: Obs) => boolean
  /**
   * A command the model rejects: `"skip"` (default) leaves it out; `"unchanged"` sends it, and the system must
   * look the same afterwards.
   */
  readonly rejected?: "skip" | "unchanged"
  /** Names a command in failures and coverage. Defaults to the `_tag` of a bare tagged struct, else the command formatted. */
  readonly label?: (cmd: Cmd) => string
  /**
   * The part of the state that makes it distinct, for the path search and coverage: a status without its
   * counters, say. Without it, a state with a counter has no end and the search stops at `maxStates`.
   * Defaults to the state formatted (a string as itself).
   */
  readonly key?: (state: State) => string
  /**
   * Rules the model itself must keep, by name. Each one gets the state after a transition and the state before it
   * (the same state twice for `initial`). `check` tries them on every state of the model before it runs the system.
   */
  readonly rules?: Readonly<Record<string, (state: State, previous: State) => boolean>>
}

/**
 * @since 0.1.0
 */
export interface Options {
  /** Runs the path search first. Default `true`; ignored when `replay` is set. */
  readonly paths?: boolean | undefined
  /** Distinct states the path search and the `rules` check each visit before they stop. Default 1000. */
  readonly maxStates?: number | undefined
  /** Commands sampled from `commands` to search the model with, deduplicated by label. Default 200. */
  readonly alphabet?: number | undefined
  /** Random sequences to run. Default 100. */
  readonly runs?: number | undefined
  /** Longest random sequence. Default 50. */
  readonly maxCommands?: number | undefined
  /** Candidates per random step; the step sends the first one the model accepts. Default 4. */
  readonly candidates?: number | undefined
  readonly seed?: string | number | undefined
  /** How large generated values grow, sequence lengths included. Default 100: smaller sizes keep sequences too short to build up history. */
  readonly size?: number | undefined
  /** Shrink attempts accepted before reporting. Default 1000: Effect's 100 stops early on long sequences. */
  readonly maxShrinks?: number | undefined
  readonly maxDiscards?: number | undefined
  readonly concurrency?: number | undefined
  /**
   * Runs each pair of commands at the same time from each state, pausing one at each of its steps while the other
   * runs. The result must match one of the two orders in the model. Default `false`.
   */
  readonly concurrent?: boolean | undefined
  /** Schedules `concurrent` runs before it stops. Default 10000. */
  readonly maxSchedules?: number | undefined
  /** Replays a random-phase failure from its `Replay` token, skipping the other phases. */
  readonly replay?: Arbitrary.Replay | undefined
}

/**
 * The system stopped matching the model.
 *
 * @since 0.1.0
 */
export class Divergence extends Data.TaggedError("Divergence")<{
  /** The commands that ran, the last one being where the system diverged. Empty: before any command. */
  readonly path: ReadonlyArray<string>
  readonly expected: unknown
  readonly actual: unknown
}> {}

/**
 * The system failed rather than disagreed: a typed error or a defect from `sut`, `run` or `observe`.
 *
 * @since 0.1.0
 */
export class SystemFailure<E> extends Data.TaggedError("SystemFailure")<{
  readonly path: ReadonlyArray<string>
  readonly cause: Cause.Cause<E>
}> {}

/**
 * The model broke one of its own `rules`.
 *
 * @since 0.1.0
 */
export class RuleBroken extends Data.TaggedError("RuleBroken")<{
  readonly rule: string
  /** The shortest commands that break the rule. Empty: the initial state breaks it. */
  readonly path: ReadonlyArray<string>
  readonly state: unknown
  readonly previous: unknown
}> {}

/**
 * Two commands that ran at the same time left the system in a state that neither order of them allows.
 *
 * @since 0.1.0
 */
export class Race extends Data.TaggedError("Race")<{
  /** The commands that ran first, then the pair as `"A ∥ B"`. */
  readonly path: ReadonlyArray<string>
  readonly paused: string
  readonly during: string
  /** The step at which `paused` stopped while `during` ran. Undefined: it finished first. */
  readonly step: number | undefined
  /** What the model says the system may show: one value per order. */
  readonly allowed: ReadonlyArray<unknown>
  readonly actual: unknown
}> {}

/**
 * @since 0.1.0
 */
export type Failure<E> = RuleBroken | Divergence | SystemFailure<E> | Race

/**
 * @since 0.1.0
 */
export interface Report<Cmd, E> {
  /** The first failure. A random sequence is shrunk first. */
  readonly failure: Failure<E> | undefined
  readonly foundBy: "rules" | "paths" | "random" | "concurrent" | undefined
  /** States of the model the `rules` held in. */
  readonly rules: {
    readonly states: number
    /** The check stopped at `maxStates`. */
    readonly truncated: boolean
  }
  readonly paths: {
    /** Sequences the path search produced and ran (up to and including a failing one). */
    readonly ran: number
    /** The search stopped at `maxStates` before it had explored the model. */
    readonly truncated: boolean
  }
  /** The random phase; `undefined` when an earlier phase failed. Its `replay` token reproduces a failure. */
  readonly random: Arbitrary.CheckResult<ReadonlyArray<ReadonlyArray<Cmd>>, Failure<E>> | undefined
  readonly concurrent: {
    /** Schedules run (up to and including a failing one). */
    readonly ran: number
    /** The phase stopped at `maxSchedules`. */
    readonly truncated: boolean
  }
  /** Every `from --command--> to` taken, by key, sorted. */
  readonly covered: ReadonlyArray<string>
}

/**
 * What `assertCatches` fails with: the broken systems that no check caught, by name.
 *
 * @since 0.2.0
 */
export class BrokenSystemsMissed<Cmd, E> extends Data.TaggedError("BrokenSystemsMissed")<{
  readonly message: string
  readonly missed: ReadonlyArray<string>
  readonly reports: Readonly<Record<string, Report<Cmd, E>>>
}> {}

/**
 * What `assert` fails with: the formatted failure as its message, and the report.
 *
 * @since 0.1.0
 */
export class ModelTestFailure<Cmd, E> extends Data.TaggedError("ModelTestFailure")<{
  readonly message: string
  readonly report: Report<Cmd, E>
}> {}
