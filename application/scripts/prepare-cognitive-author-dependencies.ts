import { parseArgs } from "node:util";
import { prepareCognitiveAuthorDependencies } from "../tests/fixtures/cognitive-app-packed-author.js";

const { values } = parseArgs({
  options: { offline: { type: "boolean", default: false } },
});
// CI uses the job's already prepared workspace archives. Explicit local
// preparation can fetch locked dependencies, but tests never fetch them.
prepareCognitiveAuthorDependencies({ offline: values.offline });
console.log(
  "Validated exact cognitive SDK/author dependency locks; Runtime tests remain offline.",
);
