/**
 * Model-based testing for Effect.
 *
 * You describe the expected behaviour as a model: a pure function from a state and a command to the next state.
 * The runner sends the same commands to the model and to a fresh system under test, and after every command
 * checks that what the system shows equals what the model says.
 *
 * Commands come from two phases:
 *
 * 1. Paths. A breadth-first search of the model finds the shortest command sequence to every transition (and
 *    every rejected command, with `rejected: "unchanged"`). Each one runs, so a bug in one rule is found every
 *    time, already at its shortest.
 * 2. Random. Effect's `Arbitrary` generates longer sequences and shrinks a failing one. This finds bugs that
 *    depend on history the path search merges away.
 *
 * @since 0.1.0
 */
import type { Schema } from "effect"
import { Arbitrary, Cause, Data, Effect, Equal, Formatter, Predicate, Scope } from "effect"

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
}

/**
 * @since 0.1.0
 */
export interface Options {
  /** Runs the path search first. Default `true`; ignored when `replay` is set. */
  readonly paths?: boolean | undefined
  /** Distinct keyed states the path search visits before it stops. Default 1000. */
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
  /** Replays a random-phase failure from its `Replay` token, skipping the path search. */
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
 * @since 0.1.0
 */
export type Failure<E> = Divergence | SystemFailure<E>

/**
 * @since 0.1.0
 */
export interface Report<Cmd, E> {
  /** The first failure: from a path, or the shrunk random sequence. */
  readonly failure: Failure<E> | undefined
  readonly foundBy: "paths" | "random" | undefined
  readonly paths: {
    /** Sequences the path search produced and ran (up to and including a failing one). */
    readonly ran: number
    /** The search stopped at `maxStates` before it had explored the model. */
    readonly truncated: boolean
  }
  /** The random phase; `undefined` when a path already failed. Its `replay` token reproduces a failure. */
  readonly random: Arbitrary.CheckResult<ReadonlyArray<ReadonlyArray<Cmd>>, Failure<E>> | undefined
  /** Every `from --command--> to` taken, by key, sorted. */
  readonly covered: ReadonlyArray<string>
}

/**
 * Thrown by {@link assert}, with the formatted failure as its message.
 *
 * @since 0.1.0
 */
export class ModelTestFailure<Cmd, E> extends Data.TaggedError("ModelTestFailure")<{
  readonly message: string
  readonly report: Report<Cmd, E>
}> {}

const isInterruptOnly = <E>(cause: Cause.Cause<E>): boolean =>
  cause.reasons.length > 0 && cause.reasons.every(Cause.isInterruptReason)

/** One command of a sequence as the model sees it, before the system runs. */
interface Planned<State, Cmd, Obs> {
  readonly cmd: Cmd
  readonly step: Step<State>
  readonly label: string
  /** The transition taken, for coverage; undefined for a rejected command. */
  readonly edge: string | undefined
  /** What the system should show after the command. */
  readonly expected: Obs
}

/** The model with its defaults filled in, and the coverage it records as sequences run. */
interface Runner<State, Cmd, E, R> {
  readonly label: (cmd: Cmd) => string
  readonly key: (state: State) => string
  readonly sendRejected: boolean
  readonly command: Arbitrary.Arbitrary<Cmd>
  readonly edge: (from: State, cmd: Cmd, to: State) => string
  readonly covered: Set<string>
  /** One sequence against a fresh system. Fails with the first divergence or system failure. */
  readonly runSequence: (steps: ReadonlyArray<ReadonlyArray<Cmd>>) => Effect.Effect<true, Failure<E>, R>
}

const makeRunner = <State, Cmd, Sut, Obs, E, R>(model: Model<State, Cmd, Sut, Obs, E, R>): Runner<State, Cmd, E, R> => {
  const equals = model.equals ?? Equal.equals

  // A bare tagged command is named by its tag; anything else, and every state, by Effect's formatter (a string
  // as itself), which, unlike JSON, handles bigint, undefined and cycles.
  const label = model.label ??
    ((cmd: Cmd) =>
      Predicate.hasProperty(cmd, "_tag") && Object.keys(cmd).length === 1 ? String(cmd._tag) : Formatter.format(cmd))

  const key = model.key ?? ((state: State) => (Predicate.isString(state) ? state : Formatter.format(state)))
  const sendRejected = model.rejected === "unchanged"
  const covered = new Set<string>()
  const edge = (from: State, cmd: Cmd, to: State) => `${key(from)} --${label(cmd)}--> ${key(to)}`

  // Each step is a pool of candidates: the first one the model accepts runs. With none, the first one runs as a
  // rejected command when rejected is "unchanged", and is left out otherwise.
  const choose = (state: State, pool: ReadonlyArray<Cmd>) => {
    for (const cmd of pool) {
      const after = model.next(state, cmd)

      if (after !== undefined) {
        return { cmd, after }
      }
    }

    return sendRejected && pool[0] !== undefined ? { cmd: pool[0], after: undefined } : undefined
  }

  // What the model expects of one sequence, worked out before the system runs.
  const plan = (steps: ReadonlyArray<ReadonlyArray<Cmd>>) => {
    const planned: Array<Planned<State, Cmd, Obs>> = []
    let state = model.initial

    for (const pool of steps) {
      const choice = choose(state, pool)

      if (choice === undefined) {
        continue
      }

      const { cmd, after } = choice

      planned.push({
        cmd,
        step: { accepted: after !== undefined, state },
        label: after === undefined ? `${label(cmd)} (rejected)` : label(cmd),
        edge: after === undefined ? undefined : edge(state, cmd, after),
        expected: model.project(after ?? state)
      })

      state = after ?? state
    }

    return planned
  }

  const runSequence = (steps: ReadonlyArray<ReadonlyArray<Cmd>>): Effect.Effect<true, Failure<E>, R> =>
    Effect.suspend(() => {
      // The model runs first, so a throw from it dies and is never attributed to the system.
      const planned = plan(steps)
      const initial = model.project(model.initial)
      let ran = 0
      const path = () => planned.slice(0, ran).map((p) => p.label)

      // Wraps the system's own effects only, so a throw from equals dies. The thunk also catches a run or observe
      // that throws when called.
      const system = <A>(effect: () => Effect.Effect<A, E, R>): Effect.Effect<A, SystemFailure<E>, R> =>
        Effect.catchCause(
          Effect.suspend(effect),
          (cause) => isInterruptOnly(cause) ? Effect.interrupt : Effect.fail(new SystemFailure({ path: path(), cause }))
        )

      const compare = (sut: Sut, expected: Obs) =>
        Effect.flatMap(
          system(() => model.observe(sut)),
          (actual) =>
            equals(expected, actual) ? Effect.void : Effect.fail(new Divergence({ path: path(), expected, actual }))
        )

      // Only the sequence can be interrupted, so the system is released whatever happens.
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function*() {
          const scope = yield* Scope.make()

          const sequence = yield* Effect.exit(restore(Effect.gen(function*() {
            const sut = yield* system(() => Scope.provide(model.sut, scope))

            yield* compare(sut, initial)

            for (const p of planned) {
              ran++
              yield* system(() => model.run(sut, p.cmd, p.step))

              if (p.edge !== undefined) {
                covered.add(p.edge)
              }

              yield* compare(sut, p.expected)
            }
          })))

          // The report shows the first failure, so the sequence's exit comes before the release's.
          const released = yield* Effect.exit(system(() => Scope.close(scope, sequence)))

          yield* sequence
          yield* released

          return true as const
        })
      )
    })

  const command = Arbitrary.isArbitrary(model.commands) ? model.commands : Arbitrary.schema(model.commands)

  return { label, key, sendRejected, command, edge, covered, runSequence }
}

/** The shortest command sequence to every transition, and to every rejected command when they are sent. */
const shortestPaths = <State, Cmd>({ model, runner, alphabet, maxStates }: {
  readonly model: Pick<Model<State, Cmd, unknown, unknown>, "initial" | "next">
  readonly runner: Pick<Runner<State, Cmd, unknown, unknown>, "label" | "key" | "edge" | "sendRejected">
  readonly alphabet: ReadonlyArray<Cmd>
  readonly maxStates: number
}) => {
  const paths: Array<ReadonlyArray<Cmd>> = []
  const seenEdges = new Set<string>()
  const seenStates = new Set([runner.key(model.initial)])

  const queue: Array<{ readonly state: State; readonly path: ReadonlyArray<Cmd> }> = [
    { state: model.initial, path: [] }
  ]

  let truncated = false

  const visit = (state: State, path: ReadonlyArray<Cmd>, cmd: Cmd) => {
    const after = model.next(state, cmd)

    if (after === undefined && !runner.sendRejected) {
      return
    }

    const id = after === undefined ? `${runner.key(state)} --${runner.label(cmd)}--x` : runner.edge(state, cmd, after)

    if (seenEdges.has(id)) {
      return
    }

    seenEdges.add(id)
    paths.push([...path, cmd])

    if (after === undefined || seenStates.has(runner.key(after))) {
      return
    }

    if (seenStates.size >= maxStates) {
      truncated = true

      return
    }

    seenStates.add(runner.key(after))
    queue.push({ state: after, path: [...path, cmd] })
  }

  // The array iterator picks up the states visit appends, which makes this breadth-first.
  for (const { state, path } of queue) {
    for (const cmd of alphabet) {
      visit(state, path, cmd)
    }
  }

  return { paths, truncated }
}

/** Runs each path until one fails. */
const runPaths = <State, Cmd, E, R>(
  runner: Pick<Runner<State, Cmd, E, R>, "runSequence">,
  paths: ReadonlyArray<ReadonlyArray<Cmd>>
): Effect.Effect<{ readonly ran: number; readonly failure: Failure<E> | undefined }, never, R> =>
  Effect.gen(function*() {
    for (const [index, path] of paths.entries()) {
      const outcome = yield* Effect.result(runner.runSequence(path.map((c) => [c])))

      if (outcome._tag === "Failure") {
        return { ran: index + 1, failure: outcome.failure }
      }
    }

    return { ran: paths.length, failure: undefined }
  })

/** Phase 1: the shortest path to every transition, each run until one fails. */
const pathPhase = <State, Cmd, Sut, Obs, E, R>(
  model: Model<State, Cmd, Sut, Obs, E, R>,
  runner: Runner<State, Cmd, E, R>,
  options: Options
) =>
  Effect.gen(function*() {
    // A command Schema that cannot be sampled is a test setup error, so it dies.
    const sampled = yield* Effect.orDie(
      Arbitrary.sampleEffect(runner.command, { count: options.alphabet ?? 200, seed: options.seed })
    )

    const alphabet = [...new Map(sampled.map((c) => [runner.label(c), c])).values()]
    const search = shortestPaths({ model, runner, alphabet, maxStates: options.maxStates ?? 1000 })
    const result = yield* runPaths(runner, search.paths)

    return { paths: { ran: result.ran, truncated: search.truncated }, failure: result.failure }
  })

/** Phase 2: random sequences, shrunk on failure. */
const randomPhase = <State, Cmd, E, R>(runner: Runner<State, Cmd, E, R>, options: Options) => {
  const sequences = Arbitrary.array(
    Arbitrary.array(runner.command, { minLength: 1, maxLength: options.candidates ?? 4 }),
    { maxLength: options.maxCommands ?? 50 }
  )

  return Arbitrary.checkEffect(sequences, runner.runSequence, {
    runs: options.runs,
    seed: options.seed,
    size: options.size ?? 100,
    maxShrinks: options.maxShrinks ?? 1000,
    maxDiscards: options.maxDiscards,
    concurrency: options.concurrency,
    replay: options.replay
  })
}

/**
 * Runs the path search, then the random sequences. The `Report` holds any failure of the system under test.
 * Test setup errors die: `commands` that cannot be sampled, a `next`, `key`, `label`, `project` or `equals`
 * that throws, invalid options such as `candidates: 0`, or a malformed `replay` token.
 *
 * @since 0.1.0
 */
export const check = <State, Cmd, Sut, Obs, E, R>(
  model: Model<State, Cmd, Sut, Obs, E, R>,
  options: Options = {}
): Effect.Effect<Report<Cmd, E>, never, R> =>
  Effect.gen(function*() {
    const runner = makeRunner(model)
    const covered = () => [...runner.covered].toSorted()

    const searched = options.paths === false || options.replay !== undefined
      ? { paths: { ran: 0, truncated: false }, failure: undefined }
      : yield* pathPhase(model, runner, options)

    if (searched.failure !== undefined) {
      return {
        failure: searched.failure,
        foundBy: "paths",
        paths: searched.paths,
        random: undefined,
        covered: covered()
      }
    }

    const random = yield* randomPhase(runner, options)

    const failure = random._tag === "Falsified" && random.failure._tag === "PropertyError"
      ? random.failure.error
      : undefined

    return {
      failure,
      foundBy: failure === undefined ? undefined : "random",
      paths: searched.paths,
      random,
      covered: covered()
    } satisfies Report<Cmd, E>
  })

const whereFound = <Cmd, E>({ paths, random }: Report<Cmd, E>): string =>
  random?._tag === "Falsified"
    ? `Found by a random sequence after ${random.runs} run(s), shrunk ${random.shrinks} time(s).\nReplay: ${random.replay}`
    : `Found on path ${paths.ran} of the model's path search.`

/**
 * A readable failure for a test runner, or `undefined` when the model held.
 *
 * @since 0.1.0
 */
export const formatFailure = <Cmd, E>(report: Report<Cmd, E>): string | undefined => {
  const { failure, random } = report

  if (failure === undefined) {
    return random === undefined || random._tag === "Passed" ? undefined : Arbitrary.formatCheckFailure(random)
  }

  const steps = failure.path.length === 0 ? "(before any command)" : failure.path.join(" → ")

  const detail = failure._tag === "Divergence"
    ? `expected ${Formatter.format(failure.expected)}, got ${Formatter.format(failure.actual)}`
    : Cause.pretty(failure.cause)

  const headline = failure._tag === "Divergence" ? "The system left the model:" : "The system failed:"

  return [headline, `  ${steps}`, `  ${detail.replaceAll("\n", "\n  ")}`, whereFound(report)].join("\n")
}

/**
 * Like {@link check}, but fails with a {@link ModelTestFailure} when the model does not hold. For tests:
 * `it.effect("checkout", () => assert(model))`, or `Effect.runPromise(assert(model))` in any runner.
 *
 * @since 0.1.0
 */
export const assert = <State, Cmd, Sut, Obs, E, R>(
  model: Model<State, Cmd, Sut, Obs, E, R>,
  options?: Options
): Effect.Effect<Report<Cmd, E>, ModelTestFailure<Cmd, E>, R> =>
  Effect.flatMap(check(model, options), (report) => {
    const message = formatFailure(report)

    return message === undefined ? Effect.succeed(report) : Effect.fail(new ModelTestFailure({ message, report }))
  })
