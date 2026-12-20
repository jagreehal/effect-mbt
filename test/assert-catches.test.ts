import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { checkoutLayer, checkoutServiceModel } from "../examples/checkout-service.ts"
import { checkoutModel } from "../examples/checkout.ts"
import { assertCatches } from "../src/index.ts"

const broken = {
  "cancels while paying": checkoutServiceModel(checkoutLayer({ cancelWhilePaying: true })),
  "charges before it writes": checkoutServiceModel(checkoutLayer({ checkThenCharge: true }))
}

describe("assertCatches", () => {
  it("passes when each broken system fails a check, and reports how", async () => {
    const reports = await Effect.runPromise(assertCatches(broken, { seed: 7, concurrent: true }))

    expect(reports["cancels while paying"]?.failure?._tag).toBe("Divergence")
    expect(reports["charges before it writes"]?.failure?._tag).toBe("Race")
  })

  it("names the broken systems the options cannot catch", async () => {
    const error = await Effect.runPromise(Effect.flip(assertCatches(broken, { seed: 7 })))

    expect(error.missed).toEqual(["charges before it writes"])
    expect(error.message).toBe("The model missed 1 of 2 broken system(s):\n  charges before it writes")
  })

  it("names a broken system the model cannot see", async () => {
    const blind = checkoutModel(["cancel-while-paying"], "skip")
    const error = await Effect.runPromise(Effect.flip(assertCatches({ blind }, { seed: 7 })))

    expect(error.missed).toEqual(["blind"])
  })

  it("does not count a broken rule, because the system did not run", async () => {
    const model = { ...checkoutModel(["retry-charges-twice"]), rules: { "never pays": () => false } }
    const error = await Effect.runPromise(Effect.flip(assertCatches({ "charges twice": model }, { seed: 7 })))

    expect(error.message).toContain("charges twice (did not run: the model breaks its rule \"never pays\")")
  })
})
