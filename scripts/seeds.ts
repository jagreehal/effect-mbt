import { Effect } from "effect"
import type { Bug } from "../examples/checkout.ts"
import { checkoutModel } from "../examples/checkout.ts"
import { check } from "../src/index.ts"

// Random sequences alone (no path search): how often each bug is caught across 200 seeds, and how often the
// failure shrinks to the shortest sequence. Usage: node scripts/seeds.ts [runs] [candidates] [size] [maxCommands]
const [runs = 100, candidates = 4, size = 100, maxCommands = 50, maxShrinks] = process.argv.slice(2).map(Number)

const shortest: ReadonlyArray<readonly [Bug, string]> = [
  ["retry-stays-declined", "Pay,Decline,Retry"],
  ["retry-charges-twice", "Pay,Decline,Retry"],
  ["cancel-while-paying", "Pay,Cancel (rejected)"],
  ["third-attempt-stuck", "Pay,Decline,Retry,Decline,Retry"]
]

for (const [bug, expected] of shortest) {
  let caught = 0
  let minimal = 0

  for (let seed = 1; seed <= 200; seed++) {
    const { failure } = await Effect.runPromise(
      check(checkoutModel([bug]), { seed, runs, candidates, size, maxCommands, maxShrinks, paths: false })
    )

    if (failure === undefined) { continue }

    caught++

    if (failure.path.join(",") === expected) { minimal++ }
  }

  console.log(
    JSON.stringify({
      bug,
      runs,
      candidates,
      size,
      maxCommands,
      maxShrinks,
      caught: `${caught}/200`,
      minimal: `${minimal}/${caught}`
    })
  )
}
