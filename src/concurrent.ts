import { Effect, Exit, Fiber, Scheduler } from "effect"
import type { Failure, Model, Report } from "./model.ts"
import { Race } from "./model.ts"
import type { Runner, Session } from "./runner.ts"
import type { Reached } from "./search.ts"

/**
 * Stops the first fiber it runs before step `at`, and keeps it stopped until `release`. Effect asks a scheduler
 * whether to yield before each step, so this reaches every point where the runtime could switch fibers.
 */
class PausingScheduler implements Scheduler.Scheduler {
  readonly executionMode = "async"
  private readonly base = new Scheduler.MixedScheduler()
  private at: number | undefined
  private target: Fiber.Fiber<unknown, unknown> | undefined
  private steps = 0
  private pausing = false
  private held: (() => void) | undefined

  constructor(at: number) {
    this.at = at
  }

  get paused(): boolean {
    return this.held !== undefined
  }

  shouldYield(fiber: Fiber.Fiber<unknown, unknown>): boolean {
    this.target ??= fiber

    if (fiber === this.target && this.steps++ === this.at) {
      this.pausing = true

      return true
    }

    return this.base.shouldYield(fiber)
  }

  makeDispatcher(): Scheduler.SchedulerDispatcher {
    const dispatcher = this.base.makeDispatcher()

    return {
      flush: () => dispatcher.flush(),
      scheduleTask: (task, priority) => {
        if (this.pausing) {
          this.pausing = false
          this.held = task
        } else {
          dispatcher.scheduleTask(task, priority)
        }
      }
    }
  }

  release(): void {
    const task = this.held

    this.at = undefined
    this.held = undefined
    task?.()
  }
}

/** What the model allows when two commands run at the same time: the result of either order. */
const eitherOrder = <State, Cmd>(
  next: (state: State, cmd: Cmd) => State | undefined,
  state: State,
  [first, second]: readonly [Cmd, Cmd]
) => {
  const inOrder = (a: Cmd, b: Cmd) => {
    const middle = next(state, a)
    const end = next(middle ?? state, b)

    return { accepted: [middle !== undefined, end !== undefined], state: end ?? middle ?? state }
  }

  const forward = inOrder(first, second)
  const backward = inOrder(second, first)

  return {
    states: [forward.state, backward.state],
    any: [...forward.accepted, ...backward.accepted].some(Boolean),
    // Whether the model accepts each command in both orders.
    first: forward.accepted[0] === true && backward.accepted[1] === true,
    second: forward.accepted[1] === true && backward.accepted[0] === true
  }
}

/** Two commands to run at the same time, and what the model allows afterwards. */
interface Pair<State, Cmd, Obs> {
  readonly state: State
  readonly paused: { readonly cmd: Cmd; readonly accepted: boolean }
  readonly during: { readonly cmd: Cmd; readonly accepted: boolean }
  readonly allowed: ReadonlyArray<Obs>
}

/**
 * Runs one command up to step `at`, runs the other while the first is stopped, then lets the first finish.
 * Past `patience` milliseconds, the other command is waiting for something the stopped one holds, such as a lock.
 */
const runPair = <State, Cmd, Sut, Obs, E, R>({ model, runner, session, pair, at, patience }: {
  readonly model: Model<State, Cmd, Sut, Obs, E, R>
  readonly runner: Pick<Runner<State, Cmd, Sut, Obs, E, R>, "label" | "equals">
  readonly session: Session<Sut, Obs, E, R>
  readonly pair: Pair<State, Cmd, Obs>
  readonly at: number
  readonly patience: number
}): Effect.Effect<{ readonly paused: boolean; readonly took: number }, Failure<E>, R> =>
  Effect.gen(function*() {
    const scheduler = new PausingScheduler(at)
    const [paused, during] = [runner.label(pair.paused.cmd), runner.label(pair.during.cmd)]

    const start = ({ cmd, accepted }: Pair<State, Cmd, Obs>["paused"]) =>
      Effect.suspend(() => model.run(session.sut, cmd, { accepted, state: pair.state }))

    session.path.push(`${paused} ∥ ${during}`)

    const first = yield* Effect.forkChild(
      Effect.provideService(start(pair.paused), Scheduler.Scheduler, scheduler),
      { startImmediately: true }
    )

    while (!scheduler.paused && first.pollUnsafe() === undefined) {
      yield* Effect.yieldNow
    }

    const didPause = scheduler.paused
    const started = Date.now()
    const second = yield* Effect.forkChild(start(pair.during), { startImmediately: true })

    for (
      let turn = 0;
      second.pollUnsafe() === undefined && (turn < 10 || Date.now() - started <= patience);
      turn++
    ) {
      yield* Effect.yieldNow
    }

    const took = Date.now() - started

    scheduler.release()

    const exits = yield* Effect.all([Fiber.await(first), Fiber.await(second)])

    yield* session.system(() => Exit.asVoidAll(exits))

    const actual = yield* session.observe

    if (!pair.allowed.some((expected) => runner.equals(expected, actual))) {
      return yield* new Race({
        path: [...session.path],
        paused,
        during,
        step: didPause ? at : undefined,
        allowed: pair.allowed,
        actual
      })
    }

    return { paused: didPause, took }
  })

/** From each state, each pair of commands at the same time, with one of them stopped at each of its steps. */
export const concurrentPhase = <State, Cmd, Sut, Obs, E, R>({ model, runner, states, alphabet, maxSchedules }: {
  readonly model: Model<State, Cmd, Sut, Obs, E, R>
  readonly runner: Runner<State, Cmd, Sut, Obs, E, R>
  readonly states: ReadonlyArray<Reached<State, Cmd>>
  readonly alphabet: ReadonlyArray<Cmd>
  readonly maxSchedules: number
}): Effect.Effect<Pick<Report<Cmd, E>, "failure" | "foundBy" | "concurrent">, never, R> =>
  Effect.gen(function*() {
    let ran = 0

    for (const { pair, path } of pairs({ model, runner, states, alphabet })) {
      // The first schedule stops a command before its first step, when it holds nothing, and so shows how long the
      // other one takes alone. The limit is for a command that waits for the stopped one.
      let patience = 1000

      for (let at = 0, paused = true; paused; at++) {
        if (ran >= maxSchedules) {
          return { failure: undefined, foundBy: undefined, concurrent: { ran, truncated: true } }
        }

        ran++

        const outcome = yield* Effect.result(
          runner.runSequence(
            path.map((cmd) => [cmd]),
            (session) => runPair({ model, runner, session, pair, at, patience })
          )
        )

        if (outcome._tag === "Failure") {
          return { failure: outcome.failure, foundBy: "concurrent", concurrent: { ran, truncated: false } }
        }

        paused = outcome.success.paused
        patience = at === 0 ? 2 * outcome.success.took : patience
      }
    }

    return { failure: undefined, foundBy: undefined, concurrent: { ran, truncated: false } }
  })

/** The pairs worth running: the model accepts one of the commands, or both in either order when it skips rejected ones. */
function* pairs<State, Cmd, Obs>({ model, runner, states, alphabet }: {
  readonly model: Pick<Model<State, Cmd, unknown, Obs>, "next" | "project">
  readonly runner: { readonly sendRejected: boolean }
  readonly states: ReadonlyArray<Reached<State, Cmd>>
  readonly alphabet: ReadonlyArray<Cmd>
}): Generator<{ readonly path: ReadonlyArray<Cmd>; readonly pair: Pair<State, Cmd, Obs> }> {
  for (const { state, path } of states) {
    for (const first of alphabet) {
      for (const second of alphabet) {
        const orders = eitherOrder(model.next, state, [first, second])

        if (runner.sendRejected ? orders.any : orders.first && orders.second) {
          yield {
            path,
            pair: {
              state,
              paused: { cmd: first, accepted: orders.first },
              during: { cmd: second, accepted: orders.second },
              allowed: orders.states.map(model.project)
            }
          }
        }
      }
    }
  }
}
