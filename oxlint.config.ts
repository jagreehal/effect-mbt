import preset from "auto-anti-slop"
import { defineConfig } from "oxlint"

export default defineConfig({
  ...preset,
  overrides: [
    ...preset.overrides,
    // Scripts print their measurements.
    { files: ["scripts/**"], rules: { "no-console": "off" } }
  ]
})
