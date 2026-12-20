/**
 * The checkout as an ordinary Effect service: a Context.Service, a Layer that builds it, a payment gateway it
 * depends on, and typed errors. The model and commands are the ones in checkout.ts.
 */
import type { Scope } from "effect"
import { Context, Data, Effect, Layer, Ref, SynchronizedRef } from "effect"
import type { Model } from "../src/index.ts"
import { fromLayer } from "../src/index.ts"
import type { Observed } from "./checkout.ts"
import { Command, next, rules } from "./checkout.ts"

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

export interface CheckoutOptions {
  /** Accept a cancel the model rejects. */
  readonly cancelWhilePaying?: boolean
  /** Read the status, charge, then write the status, as three steps another caller can get between. */
  readonly checkThenCharge?: boolean
}

// The code under test. SynchronizedRef.updateEffect decides and writes in one step, so one caller wins each
// transition and its charge.
export const makeCheckoutLayer = (
  options: CheckoutOptions = {}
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
      }): Effect.Effect<void, InvalidTransition | E> => {
        const decide = (current: Status): Effect.Effect<Status, InvalidTransition | E> =>
          from.includes(current)
            ? Effect.as(during, to)
            : Effect.fail(new InvalidTransition({ from: current, command }))

        return options.checkThenCharge === true
          ? SynchronizedRef.get(status).pipe(
            Effect.flatMap(decide),
            Effect.flatMap((decided) => SynchronizedRef.set(status, decided))
          )
          : SynchronizedRef.updateEffect(status, decide)
      }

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
  layer: Layer.Layer<Checkout | FakeGateway>
): Model<
  Observed,
  Command,
  Context.Context<Checkout | FakeGateway | Scope.Scope>,
  Observed,
  GatewayUnavailable | InvalidTransition
> =>
  fromLayer({
    commands: Command,
    initial: { status: "ready", charges: 0 },
    next,
    rules,
    layer,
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

export const checkoutLayer = (
  options: CheckoutOptions & { readonly failOnCharge?: number } = {}
): Layer.Layer<Checkout | PaymentGateway | FakeGateway> =>
  makeCheckoutLayer(options).pipe(Layer.provideMerge(fakeGatewayLayer(options)))
