import { Cause, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { checkoutLayer, checkoutServiceModel } from "../examples/checkout-service.ts"
import { assert, check } from "../src/index.ts"

describe("the Checkout service follows its model", () => {
  it("passes when built from its real Layer", async () => {
    const report = await Effect.runPromise(assert(checkoutServiceModel(checkoutLayer()), { seed: 7, runs: 100 }))
    expect(report.covered).toContain("declined --Retry--> paying")
  })

  it("catches a cancel the service accepts while paying", async () => {
    const report = await Effect.runPromise(
      check(checkoutServiceModel(checkoutLayer({ cancelWhilePaying: true })), { seed: 7 })
    )

    expect(report.failure).toMatchObject({ _tag: "Divergence", path: ["Pay", "Cancel (rejected)"] })
  })

  it("reports a failing dependency as a typed SystemFailure, not a disagreement", async () => {
    const report = await Effect.runPromise(check(checkoutServiceModel(checkoutLayer({ failOnCharge: 2 })), { seed: 7 }))
    expect(report.failure).toMatchObject({ _tag: "SystemFailure", path: ["Pay", "Decline", "Retry"] })
    const error = report.failure?._tag === "SystemFailure" ? Cause.findErrorOption(report.failure.cause) : undefined
    expect(error).toMatchObject({ _tag: "Some", value: { _tag: "GatewayUnavailable" } })
  })
})
