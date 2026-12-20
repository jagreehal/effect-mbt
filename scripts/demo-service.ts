import { Effect } from "effect"
import { checkoutLayer, checkoutServiceModel } from "../examples/checkout-service.ts"
import { paymentsModel } from "../examples/payments.ts"
import { check, formatFailure } from "../src/index.ts"

const failures = await Effect.runPromise(Effect.all([
  Effect.map(check(checkoutServiceModel(checkoutLayer({ failOnCharge: 2 })), { seed: 7 }), formatFailure),
  Effect.map(
    check(checkoutServiceModel(checkoutLayer({ checkThenCharge: true })), { seed: 7, concurrent: true }),
    formatFailure
  ),
  Effect.map(check(paymentsModel({ claimLate: true }), { seed: 7 }), formatFailure)
]))

console.log(failures.join("\n\n"))
