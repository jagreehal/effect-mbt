/**
 * Model-based testing for Effect.
 *
 * You describe the expected behaviour as a model: a pure function from a state and a command to the next state.
 * `check` sends the same commands to the model and to a fresh system under test, and after every command checks
 * that what the system shows equals what the model says. It works in phases:
 *
 * 1. Rules. Tries the model's own `rules` on every state the model reaches.
 * 2. Paths. A breadth-first search of the model finds the shortest command sequence to every transition (and
 *    every rejected command, with `rejected: "unchanged"`), and runs each one.
 * 3. Random. Effect's `Arbitrary` generates longer sequences and shrinks a failing one. This finds bugs that
 *    depend on history the path search merges away.
 * 4. Concurrent, with `concurrent: true`. Runs pairs of commands at the same time, at every interleaving that
 *    stops one of them once.
 *
 * @since 0.1.0
 */
import { Arbitrary, Cause, Effect, Formatter } from "effect"
import { concurrentPhase } from "./concurrent.ts"
import type { Failure, Model, Options, Report } from "./model.ts"
import { BrokenSystemsMissed, ModelTestFailure } from "./model.ts"
import type { Runner } from "./runner.ts"
import { makeRunner } from "./runner.ts"
import type { Search } from "./search.ts"
import { checkRules, shortestPaths } from "./search.ts"

export { fromLayer } from "./from-layer.ts"
export type { LayerModel } from "./from-layer.ts"
export { BrokenSystemsMissed, Divergence, ModelTestFailure, Race, RuleBroken, SystemFailure } from "./model.ts"
export type { Failure, Model, Options, Report, Step } from "./model.ts"

/** What one phase adds to the report. */
type Phase<Cmd, E, R> = Effect.Effect<Partial<Report<Cmd, E>>, never, R>

/** Runs each path until one fails. */
const pathPhase = <State, Cmd, Sut, Obs, E, R>(
  runner: Runner<State, Cmd, Sut, Obs, E, R>,
  { paths, truncated }: Pick<Search<State, Cmd>, "paths" | "truncated">
): Phase<Cmd, E, R> =>
  Effect.gen(function*() {
    for (const [index, path] of paths.entries()) {
      const outcome = yield* Effect.result(runner.runSequence(path.map((c) => [c]), () => Effect.void))

      if (outcome._tag === "Failure") {
        return { failure: outcome.failure, foundBy: "paths", paths: { ran: index + 1, truncated } }
      }
    }

    return { paths: { ran: paths.length, truncated } }
  })

/** Random sequences, shrunk on failure. */
const randomPhase = <State, Cmd, Sut, Obs, E, R>(
  runner: Runner<State, Cmd, Sut, Obs, E, R>,
  options: Options
): Phase<Cmd, E, R> => {
  const sequences = Arbitrary.array(
    Arbitrary.array(runner.command, { minLength: 1, maxLength: options.candidates ?? 4 }),
    { maxLength: options.maxCommands ?? 50 }
  )

  const result = Arbitrary.checkEffect(sequences, (steps) => runner.runSequence(steps, () => Effect.succeed(true)), {
    runs: options.runs,
    seed: options.seed,
    size: options.size ?? 100,
    maxShrinks: options.maxShrinks ?? 1000,
    maxDiscards: options.maxDiscards,
    concurrency: options.concurrency,
    replay: options.replay
  })

  return Effect.map(result, (random) =>
    random._tag === "Falsified" && random.failure._tag === "PropertyError"
      ? { random, failure: random.failure.error, foundBy: "random" }
      : { random })
}

/** The phases of a check, cheapest first. Each runs only when the ones before it passed. */
const allPhases = <State, Cmd, Sut, Obs, E, R>(
  model: Model<State, Cmd, Sut, Obs, E, R>,
  runner: Runner<State, Cmd, Sut, Obs, E, R>,
  options: Options
): Effect.Effect<ReadonlyArray<Phase<Cmd, E, R>>> =>
  Effect.gen(function*() {
    const { maxStates = 1000, maxSchedules = 10_000 } = options

    // A command Schema that cannot be sampled is a test setup error, so it dies.
    const sampled = yield* Effect.orDie(
      Arbitrary.sampleEffect(runner.command, { count: options.alphabet ?? 200, seed: options.seed })
    )

    const alphabet = [...new Map(sampled.map((c) => [runner.label(c), c])).values()]
    const search = () => shortestPaths({ model, runner, alphabet, maxStates })

    return [
      Effect.sync(() => checkRules({ model, label: runner.label, alphabet, maxStates })),
      ...(options.paths === false ? [] : [Effect.suspend(() => pathPhase(runner, search()))]),
      randomPhase(runner, options),
      ...(options.concurrent === true
        ? [Effect.suspend(() => concurrentPhase({ model, runner, states: search().states, alphabet, maxSchedules }))]
        : [])
    ]
  })

/**
 * Checks the system against the model. The `Report` holds any failure of the model's rules or of the system.
 * Test setup errors die: `commands` that cannot be sampled, a `next`, `key`, `label`, `project`, `equals` or rule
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

    const phases = options.replay === undefined
      ? yield* allPhases(model, runner, options)
      : [randomPhase(runner, options)]

    const report: Report<Cmd, E> = {
      failure: undefined,
      foundBy: undefined,
      rules: { states: 0, truncated: false },
      paths: { ran: 0, truncated: false },
      random: undefined,
      concurrent: { ran: 0, truncated: false },
      covered: []
    }

    for (const phase of phases) {
      Object.assign(report, yield* phase)

      // A random phase that gave up (too many discards) has no failure, but the check did not pass either.
      if (report.failure !== undefined || (report.random !== undefined && report.random._tag !== "Passed")) {
        break
      }
    }

    return { ...report, covered: [...runner.covered].toSorted() }
  })

const whereFound = <Cmd, E>({ foundBy, paths, random, concurrent }: Report<Cmd, E>): string => {
  if (foundBy === "rules") {
    return "Found by checking the model's rules. The system did not run."
  }

  if (foundBy === "concurrent") {
    return `Found by running two commands at the same time, on schedule ${concurrent.ran}.`
  }

  return random?._tag === "Falsified"
    ? `Found by a random sequence after ${random.runs} run(s), shrunk ${random.shrinks} time(s).\nReplay: ${random.replay}`
    : `Found on path ${paths.ran} of the model's path search.`
}

/** A headline and the detail of a failure. */
const describe = <E>(failure: Failure<E>): readonly [headline: string, detail: string] => {
  const { format } = Formatter

  switch (failure._tag) {
    case "RuleBroken":
      return [`The model breaks its rule "${failure.rule}":`, `${format(failure.previous)} → ${format(failure.state)}`]
    case "Divergence":
      return ["The system left the model:", `expected ${format(failure.expected)}, got ${format(failure.actual)}`]
    case "SystemFailure":
      return ["The system failed:", Cause.pretty(failure.cause)]
    case "Race": {
      const allowed = [...new Set(failure.allowed.map((value) => format(value)))].join(" or ")

      const when = failure.step === undefined
        ? `${failure.during} ran after ${failure.paused} finished`
        : `${failure.during} ran while ${failure.paused} was stopped at step ${failure.step}`

      return ["The system raced:", `expected ${allowed}, got ${format(failure.actual)}\n${when}`]
    }
  }
}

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
  const [headline, detail] = describe(failure)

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

/** Whether the system failed a check. A broken rule is the model's own failure, and stops the check before the system runs. */
const caught = <Cmd, E>({ failure }: Report<Cmd, E>): boolean => failure !== undefined && failure._tag !== "RuleBroken"

/**
 * Tests the model: runs {@link check} on systems you broke on purpose, and fails with {@link BrokenSystemsMissed} when
 * one of them passes. Use it beside `assert` on the working system, with the same options.
 *
 * @since 0.2.0
 */
export const assertCatches = <State, Cmd, Sut, Obs, E, R>(
  broken: Readonly<Record<string, Model<State, Cmd, Sut, Obs, E, R>>>,
  options?: Options
): Effect.Effect<Readonly<Record<string, Report<Cmd, E>>>, BrokenSystemsMissed<Cmd, E>, R> =>
  Effect.gen(function*() {
    const checked = yield* Effect.forEach(
      Object.entries(broken),
      ([name, model]) => Effect.map(check(model, options), (report) => ({ name, report }))
    )

    const reports = Object.fromEntries(checked.map(({ name, report }) => [name, report]))
    const missed = checked.filter(({ report }) => !caught(report))

    if (missed.length === 0) {
      return reports
    }

    const lines = missed.map(({ name, report: { failure } }) =>
      failure?._tag === "RuleBroken"
        ? `  ${name} (did not run: the model breaks its rule "${failure.rule}")`
        : `  ${name}`
    )

    return yield* new BrokenSystemsMissed({
      message: [`The model missed ${missed.length} of ${checked.length} broken system(s):`, ...lines].join("\n"),
      missed: missed.map(({ name }) => name),
      reports
    })
  })
