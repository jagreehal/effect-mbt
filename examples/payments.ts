/**
 * Payments that overlap. A payment waits for the bank, and the bank's reply is a command of its own, so a sequence
 * can send anything between a payment and its reply.
 */
import type { Scope } from "effect"
import { Context, Data, Deferred, Effect, Layer, Ref, Schema } from "effect"
import type { Model } from "../src/index.ts"
import { fromLayer } from "../src/index.ts"

export class AlreadyPaying extends Data.TaggedError("AlreadyPaying") {}

export class Bank extends Context.Service<Bank, { readonly charge: Effect.Effect<boolean> }>()("Bank") {}

export class Payments extends Context.Service<Payments, {
  readonly pay: Effect.Effect<void, AlreadyPaying>
  readonly paid: Effect.Effect<boolean>
}>()("Payments") {}

type Status = "unpaid" | "paying" | "paid"

// The code under test. With `claimLate`, a payment marks the order only after the bank replies.
const paymentsLayer = (options: { readonly claimLate: boolean }): Layer.Layer<Payments, never, Bank> =>
  Layer.effect(
    Payments,
    Effect.gen(function*() {
      const bank = yield* Bank
      const status = yield* Ref.make<Status>("unpaid")

      const claim = Ref.modify(status, (current): [boolean, Status] => [
        current === "unpaid",
        current === "unpaid" && !options.claimLate ? "paying" : current
      ])

      return {
        pay: Effect.gen(function*() {
          if (!(yield* claim)) { return yield* new AlreadyPaying() }

          const approved = yield* bank.charge

          yield* Ref.set(status, approved ? "paid" : "unpaid")
        }),
        paid: Effect.map(Ref.get(status), (current) => current === "paid")
      }
    })
  )

// A bank that replies when the test says so, and counts the charges it was asked for.
export class FakeBank extends Context.Service<FakeBank, {
  readonly reply: (approved: boolean) => Effect.Effect<void>
  readonly charges: Effect.Effect<number>
}>()("FakeBank") {}

const fakeBankLayer = Layer.effectContext(
  Effect.gen(function*() {
    const charges = yield* Ref.make<ReadonlyArray<Deferred.Deferred<boolean>>>([])

    const bank = Bank.of({
      charge: Effect.gen(function*() {
        const reply = yield* Deferred.make<boolean>()

        yield* Ref.update(charges, (all) => [...all, reply])

        return yield* Deferred.await(reply)
      })
    })

    const fake = FakeBank.of({
      reply: (approved) =>
        Effect.gen(function*() {
          for (const charge of yield* Ref.get(charges)) {
            yield* Deferred.succeed(charge, approved)
          }

          // The payment that was waiting runs now.
          yield* Effect.yieldNow
        }),
      charges: Effect.map(Ref.get(charges), (all) => all.length)
    })

    return Context.make(Bank, bank).pipe(Context.add(FakeBank, fake))
  })
)

const Command = Schema.Union([
  Schema.TaggedStruct("Pay", {}),
  Schema.TaggedStruct("Reply", { approved: Schema.Boolean })
])

type Command = typeof Command.Type

interface Order {
  readonly status: Status
  readonly charges: number
}

interface Seen {
  readonly paid: boolean
  readonly charges: number
}

export const paymentsModel = (
  options: { readonly claimLate: boolean }
): Model<Order, Command, Context.Context<Payments | Bank | FakeBank | Scope.Scope>, Seen, AlreadyPaying> =>
  fromLayer({
    commands: Command,
    initial: { status: "unpaid", charges: 0 },
    next: (order: Order, cmd): Order | undefined => {
      switch (cmd._tag) {
        case "Pay":
          return order.status === "unpaid" ? { status: "paying", charges: order.charges + 1 } : undefined
        case "Reply":
          return order.status === "paying" ? { ...order, status: cmd.approved ? "paid" : "unpaid" } : undefined
      }
    },
    layer: paymentsLayer(options).pipe(Layer.provideMerge(fakeBankLayer)),
    run: {
      // The payment keeps waiting for the bank after the command returns.
      Pay: () => Effect.flatMap(Payments, (payments) => Effect.forkScoped(payments.pay, { startImmediately: true })),
      Reply: ({ approved }) => Effect.flatMap(FakeBank, (bank) => bank.reply(approved))
    },
    observe: Effect.all({
      paid: Effect.flatMap(Payments, (payments) => payments.paid),
      charges: Effect.flatMap(FakeBank, (bank) => bank.charges)
    }),
    project: ({ status, charges }) => ({ paid: status === "paid", charges }),
    key: (order) => order.status,
    rejected: "unchanged"
  })
