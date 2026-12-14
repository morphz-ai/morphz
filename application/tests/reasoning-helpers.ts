import { expect, type Locator } from "@playwright/test";
import {
  reasoningDisplayLabels,
  type ReasoningEffort,
} from "../packages/core/src/inference.js";

/** Exercise the real segmented radiogroup using accessible radio controls.
 * Non-menu task editors intentionally keep their existing select. */
export async function chooseReasoning(
  control: Locator,
  effort: ReasoningEffort,
) {
  const stops = (await control.getAttribute("data-efforts"))?.split(",") ?? [];
  const index = stops.indexOf(effort);
  expect(
    index,
    `Expected ${effort} in Runtime-provided stops`,
  ).toBeGreaterThanOrEqual(0);
  await expect(control).toBeEnabled();
  const radio = control.getByRole("radio", {
    name: reasoningDisplayLabels[effort],
    exact: true,
  });
  await expect(radio).toBeEnabled();
  // Select via the wrapping label so visually-hidden radio clicks cleanly.
  await radio.locator("..").click();
  await expect(radio).toBeChecked();
}
