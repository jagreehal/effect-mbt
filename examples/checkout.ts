import { Effect, Ref, Schema } from "effect"
import type { Model } from "../src/index.ts"

// The commands: what a customer or the payment provider can do.
export const Command = Schema.Union([
  Schema.TaggedStruct("Pay", {}),
  Schema.TaggedStruct("Succeed", {}),
  Schema.TaggedStruct("Decline", {}),
  Schema.TaggedStruct("Retry", {}),
  Schema.TaggedStruct("Cancel", {})
])

export type Command = typeof Command.Type

type Status = "ready" | "paying" | "declined" | "paid" | "cancelled"

// Visible from outside: the status, and how many charges the payment provider saw.
export interface Observed {
  readonly status: Status
  readonly charges: number
}

// The model, written from the requirements, not from the code:
// one charge per attempt, retry only after a decline, cancel before paying or after a decline.
export const next = (s: Observed, cmd: Command): Observed | undefined => {
  switch (cmd._tag) {
    case "Pay":
      return s.status === "ready" ? { status: "paying", charges: s.charges + 1 } : undefined
    case "Succeed":
      return s.status === "paying" ? { ...s, status: "paid" } : undefined
    case "Decline":
      return s.status === "paying" ? { ...s, status: "declined" } : undefined
    case "Retry":
      return s.status === "declined" ? { status: "paying", charges: s.charges + 1 } : undefined
    case "Cancel":
      return s.status === "ready" || s.status === "declined" ? { ...s, status: "cancelled" } : undefined
  }
}

// What must hold in every state the model reaches, whatever the commands. `before` is the state one command earlier.
export const rules = {
  "a paid order has a charge": (order: Observed): boolean => order.status !== "paid" || order.charges > 0,
  "each attempt charges once": (order: Observed, before: Observed): boolean =>
    order.charges === before.charges + (order.status === "paying" && before.status !== "paying" ? 1 : 0),
  "paid and cancelled are final": (order: Observed, before: Observed): boolean =>
    (before.status !== "paid" && before.status !== "cancelled") || order.status === before.status
}

export type Bug = "retry-stays-declined" | "retry-charges-twice" | "cancel-while-paying" | "third-attempt-stuck"

// The system under test: an in-memory checkout. Each `Bug` switches on one behaviour for the model to catch.
export interface InMemoryCheckout {
  readonly pay: Effect.Effect<void>
  readonly succeed: Effect.Effect<void>
  readonly decline: Effect.Effect<void>
  readonly retry: Effect.Effect<void>
  readonly cancel: Effect.Effect<void>
  readonly observe: Effect.Effect<Observed>
}

export const makeCheckout = (bugs: ReadonlyArray<Bug> = []): Effect.Effect<InMemoryCheckout> => {
  const has = (bug: Bug) => bugs.includes(bug)

  return Effect.gen(function*() {
    const state = yield* Ref.make<Observed>({ status: "ready", charges: 0 })
    const charge = Ref.update(state, (s) => ({ ...s, charges: s.charges + 1 }))

    const move = (from: ReadonlyArray<Status>, to: Status) =>
      Ref.update(state, (s) => (from.includes(s.status) ? { ...s, status: to } : s))

    return {
      pay: Effect.gen(function*() {
        if ((yield* Ref.get(state)).status !== "ready") { return }

        yield* charge
        yield* move(["ready"], "paying")
      }),
      succeed: move(["paying"], "paid"),
      decline: move(["paying"], "declined"),
      retry: Effect.gen(function*() {
        if ((yield* Ref.get(state)).status !== "declined") { return }

        yield* charge

        if (has("retry-charges-twice")) { yield* charge }

        const stuck = has("retry-stays-declined") ||
          (has("third-attempt-stuck") && (yield* Ref.get(state)).charges >= 3)

        if (!stuck) { yield* move(["declined"], "paying") }
      }),
      cancel: move(has("cancel-while-paying") ? ["ready", "declined", "paying"] : ["ready", "declined"], "cancelled"),
      observe: Ref.get(state)
    }
  })
}

export const checkoutModel = (
  bugs: ReadonlyArray<Bug> = [],
  rejected: "skip" | "unchanged" = "unchanged"
): Model<Observed, Command, InMemoryCheckout, Observed> => ({
  commands: Command,
  initial: { status: "ready", charges: 0 },
  next,
  rules,
  sut: makeCheckout(bugs),
  run: (c, cmd) => {
    switch (cmd._tag) {
      case "Pay":
        return c.pay
      case "Succeed":
        return c.succeed
      case "Decline":
        return c.decline
      case "Retry":
        return c.retry
      case "Cancel":
        return c.cancel
    }
  },
  observe: (c) => c.observe,
  // Distinct states for the path search are statuses; charges would make them endless.
  key: (s) => s.status,
  project: (s) => s,
  rejected,
  label: (cmd) => cmd._tag
})
