import { Effect } from "effect"
import { checkoutLayer, checkoutServiceModel } from "../examples/checkout-service.ts"
import { check, formatFailure } from "../src/index.ts"

console.log(
  formatFailure(await Effect.runPromise(check(checkoutServiceModel(checkoutLayer({ failOnCharge: 2 })), { seed: 7 })))
)
