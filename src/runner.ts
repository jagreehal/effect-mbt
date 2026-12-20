import { Arbitrary, Cause, Effect, Equal, Formatter, Predicate, Scope } from "effect"
import type { Failure, Model, Step } from "./model.ts"
import { Divergence, SystemFailure } from "./model.ts"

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

/** A fresh system part-way through a sequence. */
export interface Session<Sut, Obs, E, R> {
  readonly sut: Sut
  /** The commands sent so far, for failures. */
  readonly path: Array<string>
  /** Runs one of the system's own effects, so its failure becomes a SystemFailure with the path so far. */
  readonly system: <A>(effect: () => Effect.Effect<A, E, R>) => Effect.Effect<A, SystemFailure<E>, R>
  readonly observe: Effect.Effect<Obs, SystemFailure<E>, R>
}

/** The model with its defaults filled in, and the coverage it records as sequences run. */
export interface Runner<State, Cmd, Sut, Obs, E, R> {
  readonly label: (cmd: Cmd) => string
  readonly key: (state: State) => string
  readonly equals: (expected: Obs, actual: Obs) => boolean
  readonly sendRejected: boolean
  readonly command: Arbitrary.Arbitrary<Cmd>
  readonly edge: (from: State, cmd: Cmd, to: State) => string
  readonly covered: Set<string>
  /** One sequence against a fresh system, then `after` on that system. Fails with the first failure. */
  readonly runSequence: <A>(
    steps: ReadonlyArray<ReadonlyArray<Cmd>>,
    after: (session: Session<Sut, Obs, E, R>) => Effect.Effect<A, Failure<E>, R>
  ) => Effect.Effect<A, Failure<E>, R>
}

export const makeRunner = <State, Cmd, Sut, Obs, E, R>(
  model: Model<State, Cmd, Sut, Obs, E, R>
): Runner<State, Cmd, Sut, Obs, E, R> => {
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

  const runSequence = <A>(
    steps: ReadonlyArray<ReadonlyArray<Cmd>>,
    after: (session: Session<Sut, Obs, E, R>) => Effect.Effect<A, Failure<E>, R>
  ): Effect.Effect<A, Failure<E>, R> =>
    Effect.suspend(() => {
      // The model runs first, so a throw from it dies and is never attributed to the system.
      const planned = plan(steps)
      const initial = model.project(model.initial)
      const path: Array<string> = []

      // Wraps the system's own effects only, so a throw from equals dies. The thunk also catches a run or observe
      // that throws when called.
      const system = <B>(effect: () => Effect.Effect<B, E, R>): Effect.Effect<B, SystemFailure<E>, R> =>
        Effect.catchCause(
          Effect.suspend(effect),
          (cause) =>
            isInterruptOnly(cause) ? Effect.interrupt : Effect.fail(new SystemFailure({ path: [...path], cause }))
        )

      const compare = (session: Session<Sut, Obs, E, R>, expected: Obs) =>
        Effect.flatMap(
          session.observe,
          (actual) =>
            equals(expected, actual) ? Effect.void : Effect.fail(new Divergence({ path: [...path], expected, actual }))
        )

      // Only the sequence can be interrupted, so the system is released whatever happens.
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function*() {
          const scope = yield* Scope.make()

          const sequence = yield* Effect.exit(restore(Effect.gen(function*() {
            const sut = yield* system(() => Scope.provide(model.sut, scope))
            const session = { sut, path, system, observe: system(() => model.observe(sut)) }

            yield* compare(session, initial)

            for (const p of planned) {
              path.push(p.label)
              yield* system(() => model.run(sut, p.cmd, p.step))

              if (p.edge !== undefined) {
                covered.add(p.edge)
              }

              yield* compare(session, p.expected)
            }

            return yield* after(session)
          })))

          // The report shows the first failure, so the sequence's exit comes before the release's.
          const released = yield* Effect.exit(system(() => Scope.close(scope, sequence)))
          const result = yield* sequence

          yield* released

          return result
        })
      )
    })

  const command = Arbitrary.isArbitrary(model.commands) ? model.commands : Arbitrary.schema(model.commands)

  return { label, key, equals, sendRejected, command, edge, covered, runSequence }
}
