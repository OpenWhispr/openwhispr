import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const bundled = require("../../src/models/modelRegistryData.json");

function withoutRetired(catalog) {
  const visible = structuredClone(catalog);
  for (const section of [
    "cloudProviders",
    "enterpriseProviders",
    "transcriptionProviders",
    "localProviders",
  ])
    for (const provider of visible[section])
      provider.models = provider.models.filter((m) => !m.retired);
  return visible;
}

export async function loadCanaryCatalog() {
  return withoutRetired(bundled);
}
