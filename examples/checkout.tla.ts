/**
 * Checks the model with TLA-ts: the same rules as checkout.ts, in every state `next` can reach.
 * Run with `npx tla@0.0.22 examples/checkout.tla.ts`.
 */
import type { Command, Observed } from "./checkout.ts"
import { next, rules } from "./checkout.ts"

let order: Observed = { status: "ready", charges: 0 }

// The checker calls this with every command, from every state it reaches.
export const send = (tag: Command["_tag"]): void => {
  order = next(order, { _tag: tag }) ?? order
}

// Retries never end, so the search stops after four charges.
/** @constraint */
export const fewCharges = (): boolean => order.charges <= 4

export const paidWasCharged = (): boolean => rules["a paid order has a charge"](order)

/** @always */
export const chargesOncePerAttempt = (before: { order: Observed }): boolean =>
  rules["each attempt charges once"](order, before.order)

/** @always */
export const paidAndCancelledAreFinal = (before: { order: Observed }): boolean =>
  rules["paid and cancelled are final"](order, before.order)
