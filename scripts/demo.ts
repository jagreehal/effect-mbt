import { Effect } from "effect"
import { checkoutModel } from "../examples/checkout.ts"
import { check, formatFailure } from "../src/index.ts"

for (const bug of ["retry-charges-twice", "third-attempt-stuck"] as const) {
  console.log(formatFailure(await Effect.runPromise(check(checkoutModel([bug]), { seed: 7 }))) + "\n")
}
