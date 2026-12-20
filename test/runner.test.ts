import { Arbitrary, Cause, Data, Effect, Exit, Ref, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { Model } from "../src/index.ts"
import { assert, check, Divergence, formatFailure, ModelTestFailure } from "../src/index.ts"

// A counter: Inc, Dec (rejected at 0), Reset.
const Command = Schema.Union([
  Schema.TaggedStruct("Inc", {}),
  Schema.TaggedStruct("Dec", {}),
  Schema.TaggedStruct("Reset", {})
])

type Command = typeof Command.Type

const next = (n: number, cmd: Command): number | undefined => {
  switch (cmd._tag) {
    case "Inc":
      return n + 1
    case "Dec":
      return n > 0 ? n - 1 : undefined
    case "Reset":
      return 0
  }
}

interface Bugs {
  readonly incStuckAt?: number
  readonly decBelowZero?: boolean
  readonly throwOnReset?: boolean
  readonly observeFails?: boolean
  readonly acquireFails?: boolean
}

class CounterError extends Data.TaggedError("CounterError")<{ readonly reason?: string }> {}

const counter = (bugs: Bugs = {}, extra: Partial<Model<number, Command, Ref.Ref<number>, number, CounterError>> = {}) =>
  ({
    commands: Command,
    initial: 0,
    next,
    sut: bugs.acquireFails === true ? Effect.fail(new CounterError({})) : Ref.make(0),
    run: (ref, cmd) =>
      Effect.gen(function*() {
        const n = yield* Ref.get(ref)

        switch (cmd._tag) {
          case "Inc":
            return yield* Ref.set(ref, n === bugs.incStuckAt ? n : n + 1)
          case "Dec":
            return yield* Ref.set(ref, n > 0 || bugs.decBelowZero === true ? n - 1 : n)
          case "Reset":
            if (bugs.throwOnReset === true) {
              throw new Error("reset exploded")
            }

            return yield* Ref.set(ref, 0)
        }
      }),
    observe: (ref) => (bugs.observeFails === true ? Effect.fail(new CounterError({})) : Ref.get(ref)),
    project: (n) => n,
    key: (n) => String(Math.min(n, 3)),
    ...extra
  }) satisfies Model<number, Command, Ref.Ref<number>, number, CounterError>

const run = <E>(effect: Effect.Effect<E, never>) => Effect.runPromise(effect)

describe("check", () => {
  it("passes a correct system and reports what it covered", async () => {
    const report = await run(check(counter(), { seed: 1 }))
    expect(report.failure).toBeUndefined()
    expect(report.random?._tag).toBe("Passed")
    expect(report.covered).toContain("1 --Dec--> 0")
    expect(report.paths.ran).toBeGreaterThan(0)
  })

  it("finds a single-rule bug on a path, at its shortest", async () => {
    const report = await run(check(counter({ incStuckAt: 2 }), { seed: 1 }))
    expect(report.foundBy).toBe("paths")
    expect(report.failure).toMatchObject({ _tag: "Divergence", path: ["Inc", "Inc", "Inc"], expected: 3, actual: 2 })
  })

  it("leaves history bugs to random sequences and shrinks them", async () => {
    const report = await run(check(counter({ incStuckAt: 5 }), { seed: 1, runs: 200 }))
    expect(report.foundBy).toBe("random")
    expect(report.failure?.path).toEqual(["Inc", "Inc", "Inc", "Inc", "Inc", "Inc"])
  })

  it("replays a random failure from its token", async () => {
    const first = await run(check(counter({ incStuckAt: 5 }), { seed: 1, runs: 200 }))

    if (first.random?._tag !== "Falsified") {
      throw new Error("expected a random failure")
    }

    const again = await run(check(counter({ incStuckAt: 5 }), { replay: first.random.replay }))
    expect(again.paths.ran).toBe(0)
    expect(again.failure?.path).toEqual(first.failure?.path)
  })

  it("can skip the path search", async () => {
    const report = await run(check(counter({ incStuckAt: 2 }), { seed: 1, paths: false }))
    expect([report.paths.ran, report.foundBy]).toEqual([0, "random"])
  })

  it("sends rejected commands only with rejected: unchanged, and says so to run", async () => {
    const seen: Array<boolean> = []
    const base = counter({ decBelowZero: true })

    const spy = {
      ...base,
      run: (ref: Ref.Ref<number>, cmd: Command, step: { readonly accepted: boolean; readonly state: number }) => {
        seen.push(step.accepted)

        return base.run(ref, cmd, step)
      }
    }

    expect((await run(check(spy, { seed: 1 }))).failure).toBeUndefined()
    expect(seen.every(Boolean)).toBe(true)
    const report = await run(check({ ...spy, rejected: "unchanged" as const }, { seed: 1 }))
    expect(report.failure).toMatchObject({ _tag: "Divergence", path: ["Dec (rejected)"], expected: 0, actual: -1 })
    expect(seen).toContain(false)
  })

  it("reports a defect in the system as a SystemFailure with its path", async () => {
    const report = await run(check(counter({ throwOnReset: true }), { seed: 1 }))
    expect(report.failure).toMatchObject({ _tag: "SystemFailure", path: ["Reset"] })
    expect(report.failure?._tag === "SystemFailure" && Cause.hasDies(report.failure.cause)).toBe(true)
    expect(formatFailure(report)).toContain("reset exploded")
  })

  it("reports typed errors from sut and observe as SystemFailures", async () => {
    for (const bugs of [{ acquireFails: true }, { observeFails: true }]) {
      const report = await run(check(counter(bugs), { seed: 1 }))
      expect(report.failure).toMatchObject({ _tag: "SystemFailure", path: [] })
      const error = report.failure?._tag === "SystemFailure" ? Cause.findErrorOption(report.failure.cause) : undefined
      expect(error).toMatchObject({ _tag: "Some", value: { _tag: "CounterError" } })
    }
  })

  it("acquires a fresh system per sequence and releases every one", async () => {
    let acquired = 0
    let released = 0

    const model = counter(
      {},
      {
        sut: Effect.acquireRelease(
          Effect.sync(() => {
            acquired++

            return Ref.makeUnsafe(0)
          }),
          () => Effect.sync(() => released++)
        )
      }
    )

    await run(check(model, { seed: 1 }))
    expect(acquired).toBeGreaterThan(100)
    expect(released).toBe(acquired)
  })

  it("flags a path search cut short by maxStates", async () => {
    const unbounded = counter({}, { key: String })
    expect((await run(check(unbounded, { seed: 1, runs: 10, maxStates: 5 }))).paths.truncated).toBe(true)
    expect((await run(check(counter(), { seed: 1, runs: 10 }))).paths.truncated).toBe(false)
  })

  it("uses a custom equals", async () => {
    const lenient = counter({ incStuckAt: 2 }, { equals: () => true })
    expect((await run(check(lenient, { seed: 1, runs: 10 }))).failure).toBeUndefined()
  })

  it("accepts an Arbitrary for commands", async () => {
    const onlyInc = counter({ incStuckAt: 2 }, { commands: Arbitrary.Constant({ _tag: "Inc" } as const) })
    const report = await run(check(onlyInc, { seed: 1 }))
    expect(report.failure?.path).toEqual(["Inc", "Inc", "Inc"])
  })

  it("is deterministic for a seed", async () => {
    const a = await run(check(counter({ incStuckAt: 5 }), { seed: 3, runs: 200 }))
    const b = await run(check(counter({ incStuckAt: 5 }), { seed: 3, runs: 200 }))
    expect(a.random?._tag === "Falsified" && a.random.replay).toEqual(b.random?._tag === "Falsified" && b.random.replay)
  })
})

describe("assert", () => {
  it("succeeds with the report", async () => {
    const report = await Effect.runPromise(assert(counter(), { seed: 1 }))
    expect(report.failure).toBeUndefined()
  })

  it("fails with a ModelTestFailure carrying the formatted message", async () => {
    const exit = await Effect.runPromiseExit(assert(counter({ incStuckAt: 2 }), { seed: 1 }))
    const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined
    expect(error?._tag === "Some" && error.value).toBeInstanceOf(ModelTestFailure)
    expect(error?._tag === "Some" && error.value.message).toContain("Inc → Inc → Inc")
  })

  it("Divergence is a tagged error", () => {
    expect(new Divergence({ path: [], expected: 1, actual: 2 })._tag).toBe("Divergence")
  })
})
