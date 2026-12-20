import { Formatter } from "effect"
import type { Model, Report } from "./model.ts"
import { RuleBroken } from "./model.ts"
import type { Runner } from "./runner.ts"

/** The pure part of a model. */
type PureModel<State, Cmd> = Pick<Model<State, Cmd, unknown, unknown>, "initial" | "next" | "rules">

type Naming<State, Cmd> = Pick<Runner<State, Cmd, unknown, unknown, unknown, unknown>, "label" | "key" | "edge">

/** A state and the shortest commands that lead to it. */
export interface Reached<State, Cmd> {
  readonly state: State
  readonly path: ReadonlyArray<Cmd>
}

/** Where a breadth-first search of the model leads. */
export interface Search<State, Cmd> {
  readonly paths: ReadonlyArray<ReadonlyArray<Cmd>>
  readonly states: ReadonlyArray<Reached<State, Cmd>>
  /** The search stopped at `maxStates`. */
  readonly truncated: boolean
}

/** The shortest command sequence to every transition, and to every rejected command when they are sent. */
export const shortestPaths = <State, Cmd>({ model, runner, alphabet, maxStates }: {
  readonly model: PureModel<State, Cmd>
  readonly runner: Naming<State, Cmd> & { readonly sendRejected: boolean }
  readonly alphabet: ReadonlyArray<Cmd>
  readonly maxStates: number
}): Search<State, Cmd> => {
  const paths: Array<ReadonlyArray<Cmd>> = []
  const seenEdges = new Set<string>()
  const seenStates = new Set([runner.key(model.initial)])

  const queue: Array<Reached<State, Cmd>> = [
    { state: model.initial, path: [] }
  ]

  let truncated = false

  const visit = (state: State, path: ReadonlyArray<Cmd>, cmd: Cmd) => {
    const after = model.next(state, cmd)

    if (after === undefined && !runner.sendRejected) {
      return
    }

    const id = after === undefined ? `${runner.key(state)} --${runner.label(cmd)}--x` : runner.edge(state, cmd, after)

    if (seenEdges.has(id)) {
      return
    }

    seenEdges.add(id)
    paths.push([...path, cmd])

    if (after === undefined || seenStates.has(runner.key(after))) {
      return
    }

    if (seenStates.size >= maxStates) {
      truncated = true

      return
    }

    seenStates.add(runner.key(after))
    queue.push({ state: after, path: [...path, cmd] })
  }

  // The array iterator picks up the states visit appends, which makes this breadth-first.
  for (const { state, path } of queue) {
    for (const cmd of alphabet) {
      visit(state, path, cmd)
    }
  }

  return { paths, states: queue, truncated }
}

/** Tries the model's rules on every transition, shortest first. States count as distinct by value, not by `key`. */
export const checkRules = <State, Cmd>({ model, label, alphabet, maxStates }: {
  readonly model: PureModel<State, Cmd>
  readonly label: (cmd: Cmd) => string
  readonly alphabet: ReadonlyArray<Cmd>
  readonly maxStates: number
}): Pick<Report<Cmd, never>, "failure" | "foundBy" | "rules"> => {
  const rules = Object.entries(model.rules ?? {})
  const seen = new Set<string>()
  const queue: Array<Reached<State, Cmd>> = []
  let truncated = false

  const visit = ({ state, path }: Reached<State, Cmd>, previous: State) => {
    const broken = rules.find(([, holds]) => !holds(state, previous))

    if (broken !== undefined) {
      return new RuleBroken({ rule: broken[0], path: path.map((cmd) => label(cmd)), state, previous })
    }

    const id = Formatter.format(state)

    if (!seen.has(id)) {
      truncated ||= seen.size >= maxStates

      if (seen.size < maxStates) {
        seen.add(id)
        queue.push({ state, path })
      }
    }

    return undefined
  }

  const firstBroken = () => {
    const initial = visit({ state: model.initial, path: [] }, model.initial)

    if (initial !== undefined) {
      return initial
    }

    for (const { state, path } of queue) {
      for (const cmd of alphabet) {
        const after = model.next(state, cmd)
        const broken = after === undefined ? undefined : visit({ state: after, path: [...path, cmd] }, state)

        if (broken !== undefined) {
          return broken
        }
      }
    }

    return undefined
  }

  const failure = rules.length === 0 ? undefined : firstBroken()

  return {
    failure,
    foundBy: failure === undefined ? undefined : "rules",
    rules: { states: seen.size, truncated }
  }
}
