import { Context, Effect, Layer, Predicate, Scope } from "effect"
import type { Model, Step } from "./model.ts"

interface Tagged {
  readonly _tag: string
}

/** One handler per command tag. */
type Handlers<State, Cmd extends Tagged> = {
  readonly [Tag in Cmd["_tag"]]: (
    cmd: Extract<Cmd, { readonly _tag: Tag }>,
    step: Step<State>
  ) => Effect.Effect<unknown, unknown, unknown>
}

type Handled<Run> = Run extends Readonly<Record<string, (...args: never) => infer Fx>> ? Fx : never

/**
 * A model whose system is a Layer. See {@link fromLayer}.
 *
 * @since 0.1.0
 */
export interface LayerModel<State, Cmd extends Tagged, Obs, Services, LE, LR, OE, OR, Run>
  extends Omit<Model<State, Cmd, never, Obs>, "sut" | "run" | "observe">
{
  /** The system under test, built afresh for each sequence. */
  readonly layer: Layer.Layer<Services, LE, LR>
  /** How to send each command, by its `_tag`. Handlers use the layer's services, and `Effect.forkScoped` for work that outlives the command. */
  readonly run: Run & Handlers<State, Cmd>
  /** What the system shows from outside, read through the layer's services. */
  readonly observe: Effect.Effect<Obs, OE, OR>
  /**
   * Tags of the errors your system refuses a command with. A refusal is fine when the model rejects the command too,
   * and a failure when the model accepts it.
   */
  readonly refusals?: ReadonlyArray<Extract<Effect.Error<Handled<NoInfer<Run>>>, Tagged>["_tag"]>
}

/** What the implementation knows: some layer, and some handlers by tag. */
interface AnyLayerModel<Services> extends Omit<Model<unknown, Tagged, never, unknown>, "sut" | "run" | "observe"> {
  readonly layer: Layer.Layer<Services, unknown, unknown>
  readonly run: Readonly<Record<string, (cmd: Tagged, step: Step<unknown>) => Effect.Effect<unknown, unknown, unknown>>>
  readonly observe: Effect.Effect<unknown, unknown, unknown>
  readonly refusals?: ReadonlyArray<string>
}

/**
 * Builds a {@link Model} from a Layer and one handler per command.
 *
 * @since 0.1.0
 */
export function fromLayer<State, Cmd extends Tagged, Obs, Services, LE, LR, OE, OR, Run>(
  options: LayerModel<State, Cmd, Obs, Services, LE, LR, OE, OR, Run>
): Model<
  State,
  Cmd,
  Context.Context<Services | Scope.Scope>,
  Obs,
  LE | OE | Effect.Error<Handled<Run>>,
  LR | Exclude<OR | Effect.Services<Handled<Run>>, Services | Scope.Scope>
>
export function fromLayer<Services>(
  { layer, run, observe, refusals = [], ...model }: AnyLayerModel<Services>
): Model<unknown, Tagged, Context.Context<Services | Scope.Scope>, unknown, unknown, unknown> {
  return {
    ...model,
    // Fresh, because a memo map from the surrounding test would share one build between sequences.
    sut: Effect.gen(function*() {
      const scope = yield* Scope.Scope
      const services = yield* Layer.build(Layer.fresh(layer))

      return Context.add(services, Scope.Scope, scope)
    }),
    run: (services, cmd, step) => {
      const handler = run[cmd._tag]

      return handler === undefined
        ? Effect.die(new Error(`fromLayer: no handler for the command ${cmd._tag}`))
        : handler(cmd, step).pipe(
          Effect.asVoid,
          Effect.catchIf(
            (error) =>
              !step.accepted && Predicate.hasProperty(error, "_tag") && refusals.some((tag) => tag === error._tag),
            () => Effect.void
          ),
          Effect.provideContext(services)
        )
    },
    observe: (services) => Effect.provideContext(observe, services)
  }
}
