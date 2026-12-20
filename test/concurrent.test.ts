import { Arbitrary, Effect, Ref, Schema, SynchronizedRef } from "effect"
import { describe, expect, it } from "vitest"
import { checkoutLayer, checkoutServiceModel } from "../examples/checkout-service.ts"
import { checkoutModel } from "../examples/checkout.ts"
import { paymentsModel } from "../examples/payments.ts"
import type { Model } from "../src/index.ts"
import { check, formatFailure } from "../src/index.ts"

const concurrent = { seed: 7, runs: 20, concurrent: true }

/** A counter whose one command is `add`. */
const counter = (
  add: (ref: SynchronizedRef.SynchronizedRef<number>) => Effect.Effect<void>
): Model<number, "Add", SynchronizedRef.SynchronizedRef<number>, number> => ({
  commands: Arbitrary.Constant("Add"),
  initial: 0,
  next: (n) => n + 1,
  sut: SynchronizedRef.make(0),
  run: add,
  observe: SynchronizedRef.get,
  project: (n) => n,
  key: (n) => String(Math.min(n, 1))
})

const readThenWrite = (between: Effect.Effect<void>) =>
  counter((ref) =>
    Effect.gen(function*() {
      const n = yield* SynchronizedRef.get(ref)

      yield* between
      yield* SynchronizedRef.set(ref, n + 1)
    })
  )

describe("concurrent", () => {
  it("finds a double charge in a service that checks, charges, then writes", async () => {
    const model = checkoutServiceModel(checkoutLayer({ checkThenCharge: true }))

    const oneAtATime = await Effect.runPromise(check(model, { seed: 7 }))
    expect(oneAtATime.failure).toBeUndefined()

    const report = await Effect.runPromise(check(model, concurrent))
    expect(report.foundBy).toBe("concurrent")

    expect(report.failure).toMatchObject({
      _tag: "Race",
      path: ["Pay ∥ Pay"],
      allowed: [{ status: "paying", charges: 1 }, { status: "paying", charges: 1 }],
      actual: { status: "paying", charges: 2 }
    })

    expect(formatFailure(report)).toContain("Pay ran while Pay was stopped at step")
  })

  it("passes the service that decides and charges in one step", async () => {
    const report = await Effect.runPromise(check(checkoutServiceModel(checkoutLayer()), concurrent))
    expect(report.failure).toBeUndefined()
    expect(report.concurrent.ran).toBeGreaterThan(100)
    expect(report.concurrent.truncated).toBe(false)
  })

  it("finds the same race every time", async () => {
    const reports = await Promise.all(
      [1, 2, 3].map(() => Effect.runPromise(check(checkoutModel(), { ...concurrent, paths: false })))
    )

    expect(new Set(reports.map((report) => formatFailure(report))).size).toBe(1)
    expect(reports[0]?.failure?._tag).toBe("Race")
  })

  it.each([
    ["no gap", Effect.void],
    ["a yield", Effect.yieldNow],
    ["a promise", Effect.promise(() => Promise.resolve())]
  ])("finds a lost update with %s between the read and the write", async (_, between) => {
    const report = await Effect.runPromise(check(readThenWrite(between), { ...concurrent, runs: 1, maxCommands: 3 }))
    expect(report.failure).toMatchObject({ _tag: "Race", allowed: [2, 2], actual: 1 })
  })

  it("lets a command wait for a lock the stopped one holds", async () => {
    const locked = counter((ref) => SynchronizedRef.updateEffect(ref, (n) => Effect.as(Effect.yieldNow, n + 1)))
    const report = await Effect.runPromise(check(locked, { ...concurrent, runs: 1, maxCommands: 3 }))
    expect(report.failure).toBeUndefined()
  })

  it("stops at maxSchedules", async () => {
    const report = await Effect.runPromise(
      check(checkoutServiceModel(checkoutLayer()), { ...concurrent, maxSchedules: 5 })
    )

    expect(report.concurrent).toEqual({ ran: 5, truncated: true })
  })

  it("does not run unless asked", async () => {
    const report = await Effect.runPromise(check(readThenWrite(Effect.void), { seed: 1 }))
    expect(report.failure).toBeUndefined()
    expect(report.concurrent.ran).toBe(0)
  })

  it("pairs only commands accepted in both orders when the model skips rejected ones", async () => {
    const seen = new Set<string>()

    const toggle: Model<boolean, "On" | "Off", Ref.Ref<boolean>, boolean> = {
      commands: Schema.Literals(["On", "Off"]),
      initial: false,
      next: (on, cmd) => (on === (cmd === "On") ? undefined : !on),
      sut: Ref.make(false),
      run: (ref, cmd, { accepted }) => {
        seen.add(`${cmd} ${accepted}`)

        return Ref.set(ref, cmd === "On")
      },
      observe: Ref.get,
      project: (on) => on
    }

    const report = await Effect.runPromise(check(toggle, concurrent))
    expect(report.concurrent.ran).toBe(0)
    expect([...seen].toSorted()).toEqual(["Off true", "On true"])
  })

  it("reports an error a command hits only when another runs beside it", async () => {
    const busy: Model<number, "Use", Ref.Ref<boolean>, number, string> = {
      commands: Arbitrary.Constant("Use"),
      label: (cmd) => cmd,
      initial: 0,
      next: () => 0,
      sut: Ref.make(false),
      run: (ref) =>
        Effect.gen(function*() {
          if (yield* Ref.getAndSet(ref, true)) { return yield* Effect.fail("busy") }

          yield* Ref.set(ref, false)
        }),
      observe: () => Effect.succeed(0),
      project: (n) => n
    }

    const report = await Effect.runPromise(check(busy, concurrent))
    expect(report.foundBy).toBe("concurrent")
    expect(report.failure).toMatchObject({ _tag: "SystemFailure", path: ["Use ∥ Use"] })
  })
})

describe("a reply as its own command", () => {
  it("finds the payment sent while another waits for the bank", async () => {
    const report = await Effect.runPromise(check(paymentsModel({ claimLate: true }), { seed: 7 }))

    expect(report.failure).toMatchObject({
      _tag: "Divergence",
      path: ["Pay", "Pay (rejected)"],
      expected: { paid: false, charges: 1 },
      actual: { paid: false, charges: 2 }
    })
  })

  it("passes when a payment claims the order first", async () => {
    const report = await Effect.runPromise(check(paymentsModel({ claimLate: false }), concurrent))
    expect(report.failure).toBeUndefined()
    expect(report.covered.length).toBeGreaterThan(2)
  })
})
