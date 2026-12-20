# effect-mbt

Model-based testing for [Effect](https://effect.website) v4. You describe what a system should do as a
small pure model. effect-mbt sends the same commands to the model and to your real system, and shows you the
shortest sequence it can find where the two disagree.

One model gives you four checks:

- **Rules**: the model keeps the promises you wrote down for it.
- **Paths**: your system follows the model through each transition.
- **Random**: your system follows it through long sequences too, shrunk when they fail.
- **Concurrent**: two commands at the same time leave your system where one of the two orders would.

```sh
pnpm add -D effect-mbt
```

You need Node.js 24 or newer and `effect` `^4.2.1`. Effect marks `effect/Arbitrary` as unstable, so a minor
Effect release can need a new effect-mbt release.

If you use a coding agent, give it the effect-mbt skill:

```sh
npx skills add jagreehal/effect-mbt
```

## Quick start

This counter stays at zero or above. The implementation sticks at 5:

```ts
import { Effect, Ref, Schema } from "effect"
import { assert, type Model } from "effect-mbt"

const Command = Schema.Union([Schema.TaggedStruct("Inc", {}), Schema.TaggedStruct("Dec", {})])
type Command = typeof Command.Type

const counter: Model<number, Command, Ref.Ref<number>, number> = {
  commands: Command,
  initial: 0,
  // The rule, from the requirements. Return undefined when the model rejects the command.
  next: (n, cmd) => (cmd._tag === "Inc" ? n + 1 : n > 0 ? n - 1 : undefined),
  // A fresh system for every sequence.
  sut: Ref.make(0),
  run: (ref, cmd) => Ref.update(ref, (n) => (cmd._tag === "Inc" ? (n === 5 ? n : n + 1) : n - 1)),
  observe: Ref.get,
  project: (n) => n,
  // The path search treats states with the same key as one, which bounds the counter.
  key: (n) => String(Math.min(n, 3))
}

await Effect.runPromise(assert(counter))
```

```text
ModelTestFailure: The system left the model:
  Inc → Inc → Inc → Inc → Inc → Inc
  expected 6, got 5
Found by a random sequence after … run(s), shrunk … time(s).
Replay: [...]
```

With `@effect/vitest`, `it.effect("counter", () => assert(counter))`.

## Testing a service

`fromLayer` takes your Layer, one handler per command, and what to observe. It builds the layer afresh for each
sequence and releases it at the end. This is the checkout from `examples/checkout-service.ts`:

```ts
const model = fromLayer({
  commands: Command,
  initial: { status: "ready", charges: 0 },
  next,
  layer: checkoutLayer(),
  run: {
    Pay: () => Effect.flatMap(Checkout, (checkout) => checkout.pay),
    Succeed: () => Effect.flatMap(Checkout, (checkout) => checkout.paymentResult("succeeded")),
    Decline: () => Effect.flatMap(Checkout, (checkout) => checkout.paymentResult("declined")),
    Retry: () => Effect.flatMap(Checkout, (checkout) => checkout.retry),
    Cancel: () => Effect.flatMap(Checkout, (checkout) => checkout.cancel)
  },
  refusals: ["InvalidTransition"],
  observe: Effect.all({
    status: Effect.flatMap(Checkout, (checkout) => checkout.status),
    charges: Effect.flatMap(FakeGateway, (gateway) => gateway.charges)
  }),
  project: (s) => s,
  key: (s) => s.status,
  rejected: "unchanged"
})
```

TypeScript checks that each command has a handler and that `refusals` names errors your handlers can fail with.
The service may refuse a command with `InvalidTransition` when the model rejects it too. Any other typed error
becomes a `SystemFailure` with the path that led to it:

```text
The system failed:
  Pay → Decline → Retry
  GatewayUnavailable
Found on path 24 of the model's path search.
```

`node scripts/demo.ts` and `node scripts/demo-service.ts` print real failures from the examples.

## Testing concurrent code

### Two commands at the same time

Set `concurrent: true` and keep the model you have:

```ts
await Effect.runPromise(assert(model, { concurrent: true }))
```

From each state in the path search, effect-mbt runs each pair of commands side by side. It stops one command
before its first step, runs the other, then lets the first finish. On a fresh system it does the same at the
second step, then the third, until the command has no steps left. The result must match one of the two orders in
your model.

Here is a checkout that reads the status, charges, then writes the status. It passes when commands run one at a
time:

```text
The system raced:
  Pay ∥ Pay
  expected {"status":"paying","charges":1}, got {"status":"paying","charges":2}
  Pay ran while Pay was stopped at step 10
Found by running two commands at the same time, on schedule 62.
```

effect-mbt picks the steps through Effect's `Scheduler`, so it does not wait for a lucky run. Over 20 seeds it
found this race each time, within 130 schedules. The version built on `SynchronizedRef` passes all 896 schedules
in about a third of a second.

### A reply that comes later

Some races need more than two commands: a customer pays, pays again while the bank is thinking, and then the bank
answers. Make the answer a command, and the path and random phases try each order. `examples/payments.ts` does
this:

```ts
run: {
  // The payment keeps waiting for the bank after the command returns.
  Pay: () => Effect.flatMap(Payments, (payments) => Effect.forkScoped(payments.pay, { startImmediately: true })),
  Reply: ({ approved }) => Effect.flatMap(FakeBank, (bank) => bank.reply(approved))
}
```

```text
The system left the model:
  Pay → Pay (rejected)
  expected {"paid":false,"charges":1}, got {"paid":false,"charges":2}
Found on path 4 of the model's path search.
```

`fromLayer` gives handlers the sequence's `Scope`, so forked work stops when the sequence ends.

### Time

Add `TestClock` to the layer and make waiting a command:

```ts
layer: sessionLayer.pipe(Layer.provideMerge(TestClock.layer())),
run: {
  Touch: () => Effect.flatMap(Session, (session) => session.touch),
  WaitTenSeconds: () => TestClock.adjust("10 seconds")
}
```

`TestClock` comes from `effect/testing`. `test/from-layer.test.ts` uses this to find a session that expires a
second late.

## Checking the model itself

A mistake in `next` gives you a test that agrees with the wrong behaviour. Write down what must hold, and
effect-mbt tries your `rules` on the model before it runs your system:

```ts
rules: {
  "a paid order has a charge": (order) => order.status !== "paid" || order.charges > 0,
  "paid and cancelled are final": (order, before) =>
    (before.status !== "paid" && before.status !== "cancelled") || order.status === before.status
}
```

A rule gets the state after a command and the state before it. When one breaks, you get the shortest commands that
break it:

```text
The model breaks its rule "a cancelled order has no charge":
  Pay → Decline → Cancel
  {"status":"declined","charges":1} → {"status":"cancelled","charges":1}
Found by checking the model's rules. The system did not run.
```

The check covers up to `maxStates` states and sets `rules.truncated` when there are more.

### Testing that the model can catch a mistake

A model that observes too little passes with a broken system. Break your service on purpose, in ways that would cost
you, and `assertCatches` checks that each one fails:

```ts
const checkout = (options: CheckoutOptions) => checkoutServiceModel(checkoutLayer(options))

await Effect.runPromise(assert(checkout({}), { concurrent: true }))
await Effect.runPromise(
  assertCatches(
    {
      "cancels while paying": checkout({ cancelWhilePaying: true }),
      "charges before it writes": checkout({ checkThenCharge: true })
    },
    { concurrent: true }
  )
)
```

Leave out `concurrent: true` and the second one gets through:

```text
BrokenSystemsMissed: The model missed 1 of 2 broken system(s):
  charges before it writes
```

Pass both calls the same options. When the model misses one, observe more, send rejected commands with
`rejected: "unchanged"`, make `key` finer, or turn on `concurrent`.

### Going further with TLA-ts

Use [TLA-ts](https://tla-ts.com/docs) for questions `rules` cannot ask, such as "does each payment finish in the
end?". `examples/checkout.tla.ts` gives it the same model and the same rules:

```sh
npx tla@0.0.22 examples/checkout.tla.ts
```

`npx` fetches the checker, so you install nothing extra.

## How it works

After each command, effect-mbt compares the system's `observe` with the model's `project(state)`. Each phase runs
when the ones before it pass:

1. **Rules.** A breadth-first search tries `rules` on each state of the model.
2. **Paths.** A breadth-first search of the model finds the shortest command sequence to each transition (and
   to each rejected command, with `rejected: "unchanged"`). Each sequence runs against a fresh system, so you
   see a mistake in one rule on any seed, at its shortest.
3. **Random.** Longer random sequences reach states that depend on history, like "the third attempt". Effect's
   `Arbitrary` generates them, shrinks a failing one and gives you a replay token.
4. **Concurrent**, with `concurrent: true`. Pairs of commands from each state, as above.

Each sequence gets its own `Scope`. effect-mbt releases what `sut` acquires (a Layer, a server, a database)
when the sequence ends.

## API

### `Model<State, Cmd, Sut, Obs, E, R>`

| Field      | Type                                                    | Notes                                                                                                  |
| ---------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `commands` | `Schema.Codec<Cmd>` or `Arbitrary<Cmd>`                 | Often a union of `Schema.TaggedStruct`s                                                                |
| `initial`  | `State`                                                 |                                                                                                        |
| `next`     | `(state, cmd) => State \| undefined`                    | `undefined` when the model does not accept `cmd`. Pure: return a new state, never change `state`       |
| `sut`      | `Effect<Sut, E, R \| Scope>`                            | A fresh system per sequence                                                                            |
| `run`      | `(sut, cmd, { accepted, state }) => Effect<void, E, R>` | `accepted` says whether the model accepted `cmd`                                                       |
| `observe`  | `(sut) => Effect<Obs, E, R>`                            | What is visible from outside                                                                           |
| `project`  | `(state) => Obs`                                        | What the model says should be visible                                                                  |
| `equals`   | `(expected, actual) => boolean`                         | Default `Equal.equals` (structural for plain objects and arrays)                                       |
| `rejected` | `"skip" \| "unchanged"`                                 | `"skip"` (default): never send rejected commands. `"unchanged"`: send them; the system must not change |
| `key`      | `(state) => string`                                     | Identifies states for the path search. Default: the state formatted (a string as itself)               |
| `rules`    | `Record<string, (state, previous) => boolean>`          | What the model must keep, by name. For `initial`, both arguments are the initial state                 |
| `label`    | `(cmd) => string`                                       | How commands appear in paths. Default: the `_tag` of a bare tagged struct, else the command formatted  |

### `fromLayer(options)`

Builds a `Model` from a Layer. It takes the fields above, with these in place of `sut`, `run` and `observe`:

| Field      | Type                                              | Notes                                                                   |
| ---------- | ------------------------------------------------- | ----------------------------------------------------------------------- |
| `layer`    | `Layer<Services, E, R>`                           | Built afresh for each sequence                                          |
| `run`      | `{ [Tag]: (cmd, { accepted, state }) => Effect }` | One handler per command `_tag`, with the layer's services and a `Scope` |
| `observe`  | `Effect<Obs, E, Services>`                        | What is visible from outside                                            |
| `refusals` | `ReadonlyArray<tag>`                              | Error tags the system refuses a command with                            |

### `check(model, options?)`

Returns `Effect<Report, never, R>`. The report holds broken rules and the system's failures. Test setup errors
die: `commands` that cannot be sampled, a `next`, `key`, `label`, `project`, `equals` or rule that throws, invalid
options such as `candidates: 0`, or a malformed `replay` token. The model runs before the system in each sequence,
which keeps its errors separate from system failures.

- `failure`, one of:
  - `RuleBroken { rule, path, state, previous }`: the model broke one of its `rules`.
  - `Divergence { path, expected, actual }`: the system disagreed with the model.
  - `SystemFailure { path, cause }`: the system failed on its own (a typed error from `sut`, `run` or `observe`,
    or a defect). Interruption is not caught.
  - `Race { path, paused, during, step, allowed, actual }`: two commands at the same time left the system in a state
    neither order allows.
- `foundBy`: `"rules"`, `"paths"`, `"random"` or `"concurrent"`.
- `rules`: `{ states, truncated }`, the states the rules held in.
- `paths`: `{ ran, truncated }`. `truncated` means the search stopped at `maxStates`.
- `random`: the `Arbitrary.checkEffect` result, with the replay token.
- `concurrent`: `{ ran, truncated }`. `truncated` means the phase stopped at `maxSchedules`.
- `covered`: every transition taken, as `"from --Cmd--> to"`.

### `assert(model, options?)`

Like `check`, but fails with `ModelTestFailure { message, report }` when the model does not hold.

### `assertCatches(broken, options?)`

Runs `check` on each model in `broken`, a record by name. Fails with `BrokenSystemsMissed { message, missed, reports }`
when one passes, and returns the reports by name when the checks catch them all. A broken rule does not count as
caught, because the system did not run.

### `formatFailure(report)`

The message `assert` uses, or `undefined` when the model held.

### Options

| Option                       | Default | Notes                                                              |
| ---------------------------- | ------- | ------------------------------------------------------------------ |
| `paths`                      | `true`  | Run the path search first. Skipped when replaying                  |
| `maxStates`                  | `1000`  | Stop the path search and the rules check here, and set `truncated` |
| `concurrent`                 | `false` | Run pairs of commands at the same time                             |
| `maxSchedules`               | `10000` | Stop the concurrent phase here and set `concurrent.truncated`      |
| `alphabet`                   | `200`   | Commands sampled for the search, kept one per label                |
| `runs`                       | `100`   | Random sequences                                                   |
| `maxCommands`                | `50`    | Longest random sequence                                            |
| `candidates`                 | `4`     | Commands generated per step; the first the model accepts is sent   |
| `size`                       | `100`   | Generator size                                                     |
| `maxShrinks`                 | `1000`  | Effect's default (100) leaves long failures unshrunk               |
| `seed`                       |         | Same seed, same sequences                                          |
| `replay`                     |         | A replay token from a failure: runs only that sequence             |
| `maxDiscards`, `concurrency` |         | Passed to `Arbitrary.checkEffect`                                  |

## Measurements

The checkout example (`examples/checkout.ts`) has four bugs you can switch on. The path search finds the
first three on every seed. Random sequences alone, over 200 seeds (`node scripts/seeds.ts <runs>`), with
the defaults above:

| Bug                                          | 20 runs | 100 runs | Shrunk to the shortest sequence |
| -------------------------------------------- | ------- | -------- | ------------------------------- |
| Retry stays declined (Pay, Decline, Retry)   | 159/200 | 200/200  | every time                      |
| Retry charges twice (Pay, Decline, Retry)    | 159/200 | 200/200  | every time                      |
| Cancel accepted while paying (rejected cmd)  | 148/200 | 200/200  | every time                      |
| Third attempt stuck (five commands, history) | 69/200  | 172/200  | every time                      |

The last one needs history. The search keys states by status, so it sees the first and second retry as one
state, and the random phase finds the difference. Raise `runs` for cases like that.

## Limits

- `concurrent` runs two commands and stops one of them once. For a race that needs more, make the reply a
  command, as in `examples/payments.ts`.
- It stops a command between Effect steps, in one process. It cannot stop inside a promise, so it misses a race
  written as one `async` function. Two servers on one database race outside its control.
- A stopped command's forked fibers keep running.
- You choose `key`. A fine key gives the search more states, up to `maxStates`. A coarse key leaves more to the
  random phase.

## Development

```sh
pnpm check   # format, lint, types, tests, effect-analyzer, packed build
```

`pnpm analyze` fails on any analyzer warning. `tsconfig.json` turns off `unstableApiUsage`, because effect-mbt
builds on `effect/Arbitrary`.

## License

MIT
