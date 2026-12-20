---
name: effect-mbt
description: Write model-based tests for Effect v4 code with effect-mbt. Use when a service, Layer, Ref, state machine or workflow has state that depends on what happened before (checkout, session, queue, cache, retries), when the user asks for model-based, stateful or sequence testing, when hunting a race condition, double charge or lost update in Effect code, or when a test fails with ModelTestFailure.
---

# effect-mbt

You write a small pure model of what a system should do. effect-mbt sends the same commands to the model and to the
real system, and reports the shortest sequence it finds where they disagree.

Use it when the result of a call depends on earlier calls. For a function that depends on its input alone, a
property test with `effect/Arbitrary` is enough.

## Setup

```sh
pnpm add -D effect-mbt
```

It needs Node.js 24 or newer and `effect` `^4.2.1`. The full API is in `node_modules/effect-mbt/README.md`.

## Write the test

1. **List the commands.** One tagged struct for each thing a user or another system can do. Include replies that
   arrive later, such as a bank's answer.
2. **Write `next` from the requirements.** Take the rules from the spec, the docs or the user. A model copied from
   the implementation repeats its mistakes. Ask the user when a rule is unclear.
3. **Choose what to observe.** Pick what a caller can see, plus the effects that matter: charges made, emails sent.
   Count those in a fake dependency.
4. **Connect the service with `fromLayer`.** One handler per command.
5. **Run it, then run it with `concurrent: true`.**
6. **Check that the model can catch a mistake.** Pass `assertCatches` one or more broken versions of the service, with
   the options you give `assert`. It names the ones that got through. Break the rule that would cost the user most.

```ts
import { Context, Data, Effect, Layer, Schema, SynchronizedRef } from "effect"
import { assert, fromLayer } from "effect-mbt"

// The service under test: a seat that one person at a time can hold.
class SeatTaken extends Data.TaggedError("SeatTaken") {}

class Seat extends Context.Service<Seat, {
  readonly book: Effect.Effect<void, SeatTaken>
  readonly release: Effect.Effect<void>
  readonly booked: Effect.Effect<boolean>
}>()("Seat") {}

const seatLayer = Layer.effect(
  Seat,
  Effect.gen(function*() {
    const booked = yield* SynchronizedRef.make(false)

    return {
      book: SynchronizedRef.updateEffect(
        booked,
        (taken) => (taken ? Effect.fail(new SeatTaken()) : Effect.succeed(true))
      ),
      release: SynchronizedRef.set(booked, false),
      booked: SynchronizedRef.get(booked)
    }
  })
)

// The model.
interface State {
  readonly booked: boolean
}

const Command = Schema.Union([Schema.TaggedStruct("Book", {}), Schema.TaggedStruct("Release", {})])

const initial: State = { booked: false }

const model = fromLayer({
  commands: Command,
  initial,
  // undefined means the rules do not allow the command in this state.
  next: (state: State, cmd): State | undefined => {
    switch (cmd._tag) {
      case "Book":
        return state.booked ? undefined : { booked: true }
      case "Release":
        return { booked: false }
    }
  },
  layer: seatLayer,
  run: {
    Book: () => Effect.flatMap(Seat, (seat) => seat.book),
    Release: () => Effect.flatMap(Seat, (seat) => seat.release)
  },
  refusals: ["SeatTaken"],
  observe: Effect.flatMap(Seat, (seat) => seat.booked),
  project: (state) => state.booked,
  rejected: "unchanged"
})

await Effect.runPromise(assert(model, { concurrent: true }))
```

In a test runner, put the last line inside a test: `it.effect("seat", () => assert(model))` with `@effect/vitest`, or
`it("seat", () => Effect.runPromise(assert(model)))` with vitest.

For step 6, make the model a function of the layer, `const seatModel = (layer: Layer.Layer<Seat>) => fromLayer({ layer, … })`,
and give it broken layers:

```ts
await Effect.runPromise(assertCatches({ "books a taken seat": seatModel(brokenSeatLayer) }, { concurrent: true }))
```

## Choices that decide what you find

- **`rejected: "unchanged"`** sends commands the model rejects and checks that the system stays as it was. The
  default, `"skip"`, does not send them. Use `"unchanged"` when the system refuses bad commands.
- **`refusals`** lists the error tags that mean "refused". A refusal passes when the model rejects the command too.
  Do not catch these errors in a handler: that hides a refusal of a command the model accepts.
- **`key`** says which states count as the same for the path search. Set it when the state holds a counter or a list
  with no limit: `key: (s) => s.status`. Keep any part that changes what happens next, such as an attempt count with a
  maximum. `report.paths.truncated` means the search hit `maxStates`.
- **`rules`** name what the model must keep, as `(state, previous) => boolean`. Add one for each promise the user
  states in words, such as "a paid order has a charge".
- **`next` stays pure.** Return a new state. Do not change `state`.

## Concurrent code

- **Two commands at once:** `assert(model, { concurrent: true })`. It runs each pair of commands side by side and stops
  one at each of its steps while the other runs. The result must match one of the two orders in the model.
- **A reply that comes later:** make the reply a command. In the first command's handler, start the work with
  `Effect.forkScoped(work, { startImmediately: true })`. In the reply's handler, complete a `Deferred`, then
  `Effect.yieldNow`.
- **Time:** add `TestClock.layer()` from `effect/testing` with `Layer.provideMerge`, and make waiting a command that
  calls `TestClock.adjust`.

`concurrent` stops between Effect steps. It cannot stop inside a promise, so wrap each async call in its own Effect
where you want races found.

## Read a failure

| Headline                  | Meaning                                                  | Look at                                       |
| ------------------------- | -------------------------------------------------------- | --------------------------------------------- |
| The model breaks its rule | `next` allows something a rule forbids                   | `next`, or the rule                           |
| The system left the model | `observe` differs from `project(state)`                  | The last command in the path                  |
| The system failed         | A typed error or defect, or a refusal the model accepts  | The cause, and `refusals`                     |
| The system raced          | Two commands overlapped and no order explains the result | A read and a write with other work in between |

The path is a recipe: turn it into a plain regression test if the user wants one. A random failure prints a
`Replay` token. Pass that array as `replay` to run the same sequence again.

Before you change code, decide which side is wrong. Check the requirement: the model can be the one with the mistake.
Do not edit `next` to match the system without telling the user.
