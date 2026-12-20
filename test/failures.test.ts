import { Cause, Effect, Exit, Fiber, Ref, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { Model } from "../src/index.ts"
import { assert, check, formatFailure, ModelTestFailure } from "../src/index.ts"

const Inc = Schema.TaggedStruct("Inc", {})

type Inc = typeof Inc.Type

// A counter whose system never moves: the model expects 1 after one Inc, the system stays at 0.
const stuck = <A>(zero: A, succ: (a: A) => A, extra: Partial<Model<A, Inc, Ref.Ref<A>, A>> = {}): Model<
  A,
  Inc,
  Ref.Ref<A>,
  A
> => ({
  commands: Inc,
  initial: zero,
  next: succ,
  sut: Ref.make(zero),
  run: () => Effect.void,
  observe: Ref.get,
  project: (a) => a,
  key: () => "one state",
  ...extra
})

describe("failures stay readable and attributed to the first problem", () => {
  it("reports a divergence even when releasing the system fails afterwards", async () => {
    const model = stuck<number>(0, (n) => n + 1, {
      sut: Effect.acquireRelease(Ref.make(0), () => Effect.die("cleanup died"))
    })

    const report = await Effect.runPromise(check(model, { seed: 1, runs: 1 }))

    expect(report.failure).toMatchObject({ _tag: "Divergence", path: ["Inc"], expected: 1, actual: 0 })
  })

  it("reports a failure to release the system when nothing failed before it", async () => {
    const model = stuck<number>(0, (n) => n + 1, {
      run: (ref) => Ref.update(ref, (n) => n + 1),
      sut: Effect.acquireRelease(Ref.make(0), () => Effect.die("cleanup died"))
    })

    const report = await Effect.runPromise(check(model, { seed: 1, runs: 1 }))

    expect(report.failure?._tag).toBe("SystemFailure")
    expect(report.failure?._tag === "SystemFailure" && Cause.pretty(report.failure.cause)).toContain("cleanup died")
  })

  it("releases the system when the check is interrupted mid-sequence", async () => {
    let acquired = 0
    let released = 0

    const model = stuck<number>(0, (n) => n + 1, {
      sut: Effect.acquireRelease(
        Effect.sync(() => {
          acquired++

          return Ref.makeUnsafe(0)
        }),
        () =>
          Effect.sync(() => {
            released++
          })
      ),
      run: () => Effect.never
    })

    const exit = await Effect.runPromise(Effect.gen(function*() {
      const fiber = yield* Effect.forkChild(check(model, { seed: 1, runs: 1 }))

      yield* Effect.sleep("20 millis")

      yield* Fiber.interrupt(fiber)

      return yield* Fiber.await(fiber)
    }))

    expect(Exit.hasInterrupts(exit)).toBe(true)
    expect(acquired).toBe(1)
    expect(released).toBe(1)
  })

  it("reports a run that throws when called as a system failure", async () => {
    const model = stuck<number>(0, (n) => n + 1, {
      run: () => {
        throw new Error("run threw")
      }
    })

    const report = await Effect.runPromise(check(model, { seed: 1, runs: 1 }))

    expect(report.failure).toMatchObject({ _tag: "SystemFailure", path: ["Inc"] })
  })

  it("formats bigint observations instead of throwing", async () => {
    const report = await Effect.runPromise(check(stuck<bigint>(0n, (n) => n + 1n), { seed: 1, runs: 1 }))

    expect(formatFailure(report)).toContain("expected 1n, got 0n")
  })

  it("assert fails with a ModelTestFailure for bigint observations, not a defect", async () => {
    const exit = await Effect.runPromiseExit(assert(stuck<bigint>(0n, (n) => n + 1n), { seed: 1, runs: 1 }))

    const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined

    expect(error?._tag === "Some" && error.value).toBeInstanceOf(ModelTestFailure)
  })

  it("shows undefined fields in expected and actual", async () => {
    const model = stuck<{ readonly x: number | undefined | null }>({ x: null }, () => ({ x: undefined }))
    const report = await Effect.runPromise(check(model, { seed: 1, runs: 1 }))

    expect(formatFailure(report)).toContain("expected {\"x\":undefined}, got {\"x\":null}")
  })
})

describe("the model", () => {
  it("dies when next throws during a sequence, instead of blaming the system", async () => {
    const model = stuck<number>(0, (n) => {
      if (n === 2) {
        throw new Error("model bug")
      }

      return n + 1
    }, { run: (ref) => Ref.update(ref, (n) => n + 1), key: String, rejected: "skip" })

    const exit = await Effect.runPromiseExit(check(model, { seed: 1, paths: false }))

    expect(exit._tag === "Failure" && Cause.pretty(exit.cause)).toContain("model bug")
  })

  it("dies when project throws on a model path, instead of interrupting", async () => {
    const model = stuck<number>(0, (n) => n + 1, {
      run: (ref) => Ref.update(ref, (n) => n + 1),
      project: (n) => {
        if (n === 2) {
          throw new Error("model bug")
        }

        return n
      },
      key: (n) => String(Math.min(n, 3))
    })

    const exit = await Effect.runPromiseExit(check(model, { seed: 1 }))

    expect(exit._tag === "Failure" && Cause.hasDies(exit.cause)).toBe(true)
    expect(exit._tag === "Failure" && Cause.pretty(exit.cause)).toContain("model bug")
  })

  it("dies when equals throws, instead of blaming the system", async () => {
    const model = stuck<number>(0, (n) => n + 1, {
      equals: () => {
        throw new Error("model bug")
      }
    })

    const exit = await Effect.runPromiseExit(check(model, { seed: 1 }))

    expect(exit._tag === "Failure" && Cause.hasDies(exit.cause)).toBe(true)
    expect(exit._tag === "Failure" && Cause.pretty(exit.cause)).toContain("model bug")
  })

  it("calls next once per command the runner sends", async () => {
    let nextCalls = 0
    let sent = 0

    const model = stuck<number>(0, (n) => {
      nextCalls++

      return n + 1
    }, {
      run: (ref) => Ref.update(ref, (n) => n + 1).pipe(Effect.tap(() => Effect.sync(() => sent++))),
      key: String
    })

    // Every candidate is an accepted Inc, so the first of each pool is sent: one next call per command.
    await Effect.runPromise(check(model, { seed: 1, runs: 5, paths: false }))

    expect(sent).toBeGreaterThan(0)
    expect(nextCalls).toBe(sent)
  })
})
