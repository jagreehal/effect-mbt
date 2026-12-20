/**
 * Checks the model itself: rules that hold in every state `next` can reach.
 * Run with `npx tla examples/checkout.tla.ts`.
 */
import type { Command, Observed } from "./checkout.ts"
import { next } from "./checkout.ts"

let order: Observed = { status: "ready", charges: 0 }

// The checker calls this with every command, from every state it reaches.
export const send = (tag: Command["_tag"]): void => {
  order = next(order, { _tag: tag }) ?? order
}

// Retries never end, so the search stops after four charges.
/** @constraint */
export const fewCharges = (): boolean => order.charges <= 4

export const paidWasCharged = (): boolean => order.status !== "paid" || order.charges > 0

/** @always */
export const chargesOncePerAttempt = (before: { order: Observed }): boolean =>
  order.charges === before.order.charges + (order.status === "paying" && before.order.status !== "paying" ? 1 : 0)

/** @always */
export const paidAndCancelledAreFinal = (before: { order: Observed }): boolean =>
  (before.order.status !== "paid" && before.order.status !== "cancelled") || order.status === before.order.status
