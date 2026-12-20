# effect-mbt

## 0.1.0

### Minor Changes

- cfd83a0: Model-based testing for Effect. Describe a system as a pure model, and `check` or `assert` tries the model's rules, the shortest path to each transition, shrunk random sequences and, with `concurrent: true`, pairs of commands at the same time, pausing one at each Effect step, against your real service. `fromLayer` builds a model from a Layer. `npx skills add jagreehal/effect-mbt` teaches a coding agent to use it.
