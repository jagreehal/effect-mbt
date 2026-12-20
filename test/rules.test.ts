import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { checkoutModel } from "../examples/checkout.ts"
import { check, formatFailure } from "../src/index.ts"

const model = checkoutModel()

describe("rules", () => {
  it("hold in the checkout model", async () => {
    const report = await Effect.runPromise(check(model, { seed: 7 }))
    expect(report.failure).toBeUndefined()
    expect(report.rules.states).toBeGreaterThan(10)
  })

  it("report the shortest commands that break one, before the system runs", async () => {
    const report = await Effect.runPromise(
      check(
        {
          ...model,
          sut: Effect.die("the system ran"),
          rules: { "a cancelled order has no charge": (order) => order.status !== "cancelled" || order.charges === 0 }
        },
        { seed: 7 }
      )
    )

    expect(report.foundBy).toBe("rules")
    expect(report.failure).toMatchObject({ _tag: "RuleBroken", path: ["Pay", "Decline", "Cancel"] })

    expect(formatFailure(report)).toBe(
      [
        "The model breaks its rule \"a cancelled order has no charge\":",
        "  Pay → Decline → Cancel",
        "  {\"status\":\"declined\",\"charges\":1} → {\"status\":\"cancelled\",\"charges\":1}",
        "Found by checking the model's rules. The system did not run."
      ].join("\n")
    )
  })

  it("compare a state with the one before it", async () => {
    const report = await Effect.runPromise(check(
      {
        ...model,
        next: (order, cmd) => {
          const after = model.next(order, cmd)

          return cmd._tag === "Retry" && after !== undefined ? { ...after, charges: after.charges + 1 } : after
        }
      },
      { seed: 7 }
    ))

    expect(report.failure).toMatchObject({
      _tag: "RuleBroken",
      rule: "each attempt charges once",
      path: ["Pay", "Decline", "Retry"]
    })
  })

  it("apply to the initial state", async () => {
    const report = await Effect.runPromise(check({ ...model, rules: { "starts paid": (o) => o.status === "paid" } }))
    expect(report.failure).toMatchObject({ _tag: "RuleBroken", path: [] })
  })

  it("stop at maxStates", async () => {
    const report = await Effect.runPromise(check(model, { seed: 7, maxStates: 6 }))
    expect(report.rules).toEqual({ states: 6, truncated: true })
  })
})
