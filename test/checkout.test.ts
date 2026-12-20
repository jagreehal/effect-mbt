import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { checkoutModel } from "../examples/checkout.ts"
import { assert, check, formatFailure } from "../src/index.ts"

const caught = async (model: ReturnType<typeof checkoutModel>) => {
  const report = await Effect.runPromise(check(model, { seed: 7, runs: 100 }))

  if (report.failure === undefined) { throw new Error("expected the model to catch the bug") }

  return { ...report, failure: report.failure, message: formatFailure(report) }
}

describe("checkout follows its model", () => {
  it("passes, and the paths take every transition the model allows", async () => {
    const report = await Effect.runPromise(assert(checkoutModel(), { seed: 7, runs: 100 }))
    expect(report.covered).toEqual([
      "declined --Cancel--> cancelled",
      "declined --Retry--> paying",
      "paying --Decline--> declined",
      "paying --Succeed--> paid",
      "ready --Cancel--> cancelled",
      "ready --Pay--> paying"
    ])
  })

  it("catches a retry that leaves the checkout stuck, on a model path", async () => {
    const { failure, foundBy } = await caught(checkoutModel(["retry-stays-declined"]))
    expect([foundBy, failure.path]).toEqual(["paths", ["Pay", "Decline", "Retry"]])
  })

  it("catches a retry that charges twice", async () => {
    const { failure, foundBy } = await caught(checkoutModel(["retry-charges-twice"]))
    expect([foundBy, failure.path]).toEqual(["paths", ["Pay", "Decline", "Retry"]])
    expect(failure).toMatchObject({ expected: { charges: 2 }, actual: { charges: 3 } })
  })

  it("catches a cancel the model rejects, when rejected commands are sent", async () => {
    const { failure, foundBy } = await caught(checkoutModel(["cancel-while-paying"], "unchanged"))
    expect([foundBy, failure.path]).toEqual(["paths", ["Pay", "Cancel (rejected)"]])
  })

  it("misses that bug when rejected commands are skipped", async () => {
    await Effect.runPromise(assert(checkoutModel(["cancel-while-paying"], "skip"), { seed: 7, runs: 100 }))
  })

  it("leaves bugs that need history to the random sequences, shrunk", async () => {
    const { failure, foundBy } = await caught(checkoutModel(["third-attempt-stuck"]))
    expect(foundBy).toBe("random")
    expect(failure.path).toEqual(["Pay", "Decline", "Retry", "Decline", "Retry"])
  })
})
