# effect-mbt

Model-based testing for [Effect](https://effect.website) v4. You describe what a system should do as a
small pure model. effect-mbt sends the same commands to the model and to your real system, and shows you the
shortest sequence it can find where the two disagree.

Effect's own `Arbitrary` does the generation, shrinking and replay.

```sh
pnpm add -D effect-mbt
```

You need Node.js 24 or newer and `effect` `^4.2.1`. Effect marks `effect/Arbitrary` as unstable, so a minor
Effect release can need a new effect-mbt release.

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

## How it works

After each command, effect-mbt compares the system's `observe` with the model's `project(state)`. It sends
commands in two phases:

1. **Paths.** A breadth-first search of the model finds the shortest command sequence to each transition (and
   to each rejected command, with `rejected: "unchanged"`). Each sequence runs against a fresh system, so you
   see a mistake in one rule on any seed, at its shortest.
2. **Random.** Longer random sequences reach states that depend on history, like "the third attempt".
   effect-mbt shrinks a failing sequence and gives you a replay token.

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
| `label`    | `(cmd) => string`                                       | How commands appear in paths. Default: the `_tag` of a bare tagged struct, else the command formatted  |

### `check(model, options?)`

Returns `Effect<Report, never, R>`. The report holds the system's failures. Test setup errors die: `commands`
that cannot be sampled, a `next`, `key`, `label`, `project` or `equals` that throws, invalid options such as
`candidates: 0`, or a malformed `replay` token. The model runs before the system in each sequence, which keeps
its errors separate from system failures.

- `failure`: `Divergence { path, expected, actual }` when the system disagreed with the model, or
  `SystemFailure { path, cause }` when it failed on its own (a typed error from `sut`, `run` or `observe`,
  or a defect). Interruption is not caught.
- `foundBy`: `"paths"` or `"random"`.
- `paths`: `{ ran, truncated }`. `truncated` means the search stopped at `maxStates`.
- `random`: the `Arbitrary.checkEffect` result, with the replay token.
- `covered`: every transition taken, as `"from --Cmd--> to"`.

### `assert(model, options?)`

Like `check`, but fails with `ModelTestFailure { message, report }` when the model does not hold.

### `formatFailure(report)`

The message `assert` uses, or `undefined` when the model held.

### Options

| Option                       | Default | Notes                                                            |
| ---------------------------- | ------- | ---------------------------------------------------------------- |
| `paths`                      | `true`  | Run the path search first. Skipped when replaying                |
| `maxStates`                  | `1000`  | Stop the search here and set `paths.truncated`                   |
| `alphabet`                   | `200`   | Commands sampled for the search, kept one per label              |
| `runs`                       | `100`   | Random sequences                                                 |
| `maxCommands`                | `50`    | Longest random sequence                                          |
| `candidates`                 | `4`     | Commands generated per step; the first the model accepts is sent |
| `size`                       | `100`   | Generator size                                                   |
| `maxShrinks`                 | `1000`  | Effect's default (100) leaves long failures unshrunk             |
| `seed`                       |         | Same seed, same sequences                                        |
| `replay`                     |         | A replay token from a failure: runs only that sequence           |
| `maxDiscards`, `concurrency` |         | Passed to `Arbitrary.checkEffect`                                |

## Testing a real Effect service

`examples/checkout-service.ts` tests a `Checkout` with a `Context.Service`, a `Layer`, typed errors and a fake
`PaymentGateway`. `sut` builds the layer once per sequence:

```ts
sut: Effect.gen(function*() {
  const context = yield* Layer.build(layer)
  return { checkout: Context.get(context, Checkout), gateway: Context.get(context, FakeGateway) }
})
```

The service refuses a command with `InvalidTransition`. `run` catches that tag when the model rejected the
command too. Any other typed error becomes a `SystemFailure` with the path that led to it:

```text
The system failed:
  Pay → Decline → Retry
  GatewayUnavailable
Found on path 24 of the model's path search.
```

`node scripts/demo.ts` and `node scripts/demo-service.ts` print real failures from the examples.

## Checking the model itself

effect-mbt trusts your model. To test the model too, write its rules down and let
[TLA-ts](https://tla-ts.com/docs) try each command from each state the model reaches.
`examples/checkout.tla.ts` does this for the checkout's `next`:

```sh
npx tla examples/checkout.tla.ts
```

The rules: a paid order has a charge, each attempt charges once, and paid and cancelled orders stay that way.
The search covers orders with up to four charges. `npx` fetches the checker, so you install nothing extra.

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

- effect-mbt sends one command at a time.
- Models with timeouts drive time through their own commands.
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
