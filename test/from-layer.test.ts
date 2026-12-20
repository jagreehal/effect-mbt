import { Clock, Context, Data, Effect, Layer, Ref, Schema } from "effect"
import { TestClock } from "effect/testing"
import { describe, expect, it } from "vitest"
import { check, fromLayer } from "../src/index.ts"

class Expired extends Data.TaggedError("Expired") {}

class Session extends Context.Service<Session, {
  readonly open: Effect.Effect<boolean>
  readonly touch: Effect.Effect<void, Expired>
}>()("Session") {}

/** A session that closes `seconds` after its last touch. */
const sessionLayer = (seconds: number, onBuild: () => void = () => {}) =>
  Layer.effect(
    Session,
    Effect.gen(function*() {
      onBuild()

      const last = yield* Ref.make(yield* Clock.currentTimeMillis)

      const open = Effect.gen(function*() {
        return (yield* Clock.currentTimeMillis) - (yield* Ref.get(last)) < seconds * 1000
      })

      return {
        open,
        touch: Effect.gen(function*() {
          if (!(yield* open)) { return yield* new Expired() }

          yield* Ref.set(last, yield* Clock.currentTimeMillis)
        })
      }
    })
  )

const Command = Schema.Union([Schema.TaggedStruct("Touch", {}), Schema.TaggedStruct("WaitTenSeconds", {})])

/** The model: a session closes 30 seconds after its last touch, and stays closed. */
const sessionModel = (session: Layer.Layer<Session>) =>
  fromLayer({
    commands: Command,
    initial: 0,
    next: (idle: number, cmd) => {
      if (cmd._tag === "WaitTenSeconds") { return Math.min(idle + 10, 30) }

      return idle < 30 ? 0 : undefined
    },
    layer: session.pipe(Layer.provideMerge(TestClock.layer())),
    run: {
      Touch: () => Effect.flatMap(Session, (s) => s.touch),
      WaitTenSeconds: () => TestClock.adjust("10 seconds")
    },
    refusals: ["Expired"],
    observe: Effect.flatMap(Session, (s) => s.open),
    project: (idle) => idle < 30,
    rejected: "unchanged"
  })

describe("fromLayer", () => {
  it("drives time with a command and TestClock", async () => {
    const report = await Effect.runPromise(check(sessionModel(sessionLayer(30)), { seed: 7, runs: 20 }))
    expect(report.failure).toBeUndefined()
    expect(report.covered).toContain("20 --WaitTenSeconds--> 30")
  })

  it("finds a timeout that is too long", async () => {
    const report = await Effect.runPromise(check(sessionModel(sessionLayer(31)), { seed: 7 }))

    expect(report.failure).toMatchObject({
      _tag: "Divergence",
      path: ["WaitTenSeconds", "WaitTenSeconds", "WaitTenSeconds"],
      expected: false,
      actual: true
    })
  })

  it("reports a refusal of a command the model accepts", async () => {
    const report = await Effect.runPromise(
      check(
        { ...sessionModel(sessionLayer(30)), project: () => true, next: () => 0, observe: () => Effect.succeed(true) },
        { seed: 7 }
      )
    )

    expect(report.failure).toMatchObject({ _tag: "SystemFailure" })
  })

  it("builds the layer afresh for each sequence, also inside a surrounding layer", async () => {
    let builds = 0

    const session = sessionLayer(30, () => {
      builds++
    })

    const program = check(sessionModel(session), { seed: 7, runs: 5, maxShrinks: 0 })
    const report = await Effect.runPromise(Effect.provide(program, session))
    expect(builds).toBe(report.paths.ran + 5 + 1)
  })
})
