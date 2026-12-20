/**
 * The checkout as an ordinary Effect service: a Context.Service, a Layer that builds it, a payment gateway it
 * depends on, and typed errors. The model and commands are the ones in checkout.ts.
 */
import { Context, Data, Effect, Layer, Ref, SynchronizedRef } from "effect"
import type { Model } from "../src/index.ts"
import type { Observed } from "./checkout.ts"
import { Command, next } from "./checkout.ts"

type Status = Observed["status"]

export class InvalidTransition extends Data.TaggedError("InvalidTransition")<{
  readonly from: Status
  readonly command: string
}> {}

export class GatewayUnavailable extends Data.TaggedError("GatewayUnavailable")<{ readonly orderId: string }> {}

export class PaymentGateway extends Context.Service<PaymentGateway, {
  readonly charge: (orderId: string) => Effect.Effect<string, GatewayUnavailable>
}>()("PaymentGateway") {}

export class Checkout extends Context.Service<Checkout, {
  readonly pay: Effect.Effect<void, InvalidTransition | GatewayUnavailable>
  readonly paymentResult: (outcome: "succeeded" | "declined") => Effect.Effect<void, InvalidTransition>
  readonly retry: Effect.Effect<void, InvalidTransition | GatewayUnavailable>
  readonly cancel: Effect.Effect<void, InvalidTransition>
  readonly status: Effect.Effect<Status>
}>()("Checkout") {}

// The code under test. `cancelWhilePaying` lets the service accept a cancel the model rejects.
// SynchronizedRef.modifyEffect decides and writes in one step, so one caller wins each transition and its charge.
export const makeCheckoutLayer = (
  options: { readonly cancelWhilePaying?: boolean } = {}
): Layer.Layer<Checkout, never, PaymentGateway> =>
  Layer.effect(
    Checkout,
    Effect.gen(function*() {
      const gateway = yield* PaymentGateway
      const status = yield* SynchronizedRef.make<Status>("ready")

      // Decide from the current status and move to `to` in one step; `during` runs inside that step.
      const transition = <E = never>({ command, from, to, during = Effect.void }: {
        readonly command: string
        readonly from: ReadonlyArray<Status>
        readonly to: Status
        readonly during?: Effect.Effect<unknown, E>
      }): Effect.Effect<void, InvalidTransition | E> =>
        SynchronizedRef.modifyEffect(
          status,
          (current): Effect.Effect<readonly [undefined, Status], InvalidTransition | E> =>
            from.includes(current)
              ? Effect.as(during, [undefined, to] as const)
              : Effect.fail(new InvalidTransition({ from: current, command }))
        )

      return {
        pay: transition({ command: "pay", from: ["ready"], to: "paying", during: gateway.charge("order-1") }),
        paymentResult: (outcome) =>
          transition({
            command: `payment ${outcome}`,
            from: ["paying"],
            to: outcome === "succeeded" ? "paid" : "declined"
          }),
        retry: transition({ command: "retry", from: ["declined"], to: "paying", during: gateway.charge("order-1") }),
        cancel: transition({
          command: "cancel",
          from: options.cancelWhilePaying === true ? ["ready", "declined", "paying"] : ["ready", "declined"],
          to: "cancelled"
        }),
        status: SynchronizedRef.get(status)
      }
    })
  )

// A test double for the gateway that records charges. `failOnCharge` makes that charge fail.
export class FakeGateway extends Context.Service<FakeGateway, {
  readonly charges: Effect.Effect<number>
}>()("FakeGateway") {}

export const fakeGatewayLayer = (
  options: { readonly failOnCharge?: number } = {}
): Layer.Layer<PaymentGateway | FakeGateway> =>
  Layer.effectContext(
    Effect.gen(function*() {
      const charges = yield* Ref.make(0)

      const gateway = PaymentGateway.of({
        charge: (orderId) =>
          Effect.gen(function*() {
            const n = yield* Ref.updateAndGet(charges, (c) => c + 1)

            if (n === options.failOnCharge) { return yield* new GatewayUnavailable({ orderId }) }

            return `${orderId}-charge-${n}`
          })
      })

      return Context.make(PaymentGateway, gateway).pipe(Context.add(FakeGateway, { charges: Ref.get(charges) }))
    })
  )

export const checkoutServiceModel = (
  layer: Layer.Layer<Checkout | FakeGateway, never, never>
): Model<
  Observed,
  Command,
  { checkout: Checkout["Service"]; gateway: FakeGateway["Service"] },
  Observed,
  GatewayUnavailable | InvalidTransition
> => ({
  commands: Command,
  initial: { status: "ready", charges: 0 },
  next,
  // A fresh build of the layer per sequence, released when the sequence ends.
  sut: Effect.gen(function*() {
    const context = yield* Layer.build(layer)

    return { checkout: Context.get(context, Checkout), gateway: Context.get(context, FakeGateway) }
  }),
  run: ({ checkout }, cmd, { accepted }) => {
    const call = (() => {
      switch (cmd._tag) {
        case "Pay":
          return checkout.pay
        case "Succeed":
          return checkout.paymentResult("succeeded")
        case "Decline":
          return checkout.paymentResult("declined")
        case "Retry":
          return checkout.retry
        case "Cancel":
          return checkout.cancel
      }
    })()

    // The service refuses a command with InvalidTransition. That is right only when the model rejects it too;
    // refusing a command the model accepts stays an error and fails the test.
    return accepted ? call : Effect.catchTag(call, "InvalidTransition", () => Effect.void)
  },
  observe: ({ checkout, gateway }) => Effect.all({ status: checkout.status, charges: gateway.charges }),
  project: (s) => s,
  key: (s) => s.status,
  rejected: "unchanged",
  label: (cmd) => cmd._tag
})

export const checkoutLayer = (
  options: { readonly cancelWhilePaying?: boolean; readonly failOnCharge?: number } = {}
): Layer.Layer<Checkout | PaymentGateway | FakeGateway> =>
  makeCheckoutLayer(options).pipe(Layer.provideMerge(fakeGatewayLayer(options)))
