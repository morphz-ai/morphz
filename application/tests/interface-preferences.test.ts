import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultSendBindings,
  interfacePreferences,
  inputDispatchMode,
  rebindSendGesture,
  shouldSubmitInput,
} from "../apps/web/src/interface-preferences.js";

test("interface settings normalize absent and invalid stored values without changing defaults", () => {
  const defaults = {
    appearance: "system",
    accent: "cyan",
    textSize: "standard",
    motion: "system",
    ambientBackdrop: "scenery",
    butterflyScale: 1,
    backdropIntensity: 1,
    sendShortcut: "enter",
    developerMode: false,
    experimentalApps: false,
    locale: "zh-CN",
  };
  for (const stored of [
    undefined,
    null,
    false,
    [],
    {
      appearance: "invalid",
      textSize: 99,
      motion: true,
      ambientBackdrop: "off",
      butterflyScale: "big",
      backdropIntensity: "bright",
      sendShortcut: "auto",
      developerMode: "true",
    },
    { ambientBackdrop: "aurora", butterflyScale: Number.NaN, backdropIntensity: Number.NaN },
    { ambientBackdrop: true, butterflyScale: Number.POSITIVE_INFINITY, backdropIntensity: Number.NEGATIVE_INFINITY },
    { ambientBackdrop: 123 },
  ])
    assert.deepEqual(interfacePreferences(stored), defaults);
  assert.deepEqual(
    interfacePreferences({
      appearance: "dark",
      accent: "iris",
      textSize: "larger",
      motion: "reduce",
      ambientBackdrop: "butterfly",
      butterflyScale: 1.45,
      backdropIntensity: 1.35,
      sendShortcut: "mod-enter",
      developerMode: true,
      view: "projects",
    }),
    {
      appearance: "dark",
      accent: "iris",
      textSize: "larger",
      motion: "reduce",
      ambientBackdrop: "butterfly",
      butterflyScale: 1.45,
      backdropIntensity: 1.35,
      sendShortcut: "mod-enter",
      developerMode: true,
      experimentalApps: false,
      locale: "zh-CN",
    },
  );
  assert.deepEqual(interfacePreferences({ ambientBackdrop: "cosmos", butterflyScale: 1.2 }), {
    ...defaults,
    ambientBackdrop: "butterfly",
    butterflyScale: 1.2,
  });
  assert.deepEqual(interfacePreferences({ ambientBackdrop: "stars" }), {
    ...defaults,
    ambientBackdrop: "scenery",
  });
  assert.deepEqual(interfacePreferences({ ambientBackdrop: "solid", butterflyScale: 0.65 }), {
    ...defaults,
    ambientBackdrop: "solid",
    butterflyScale: 0.65,
  });
  assert.equal(interfacePreferences({ butterflyScale: 0.1 }).butterflyScale, 0.35);
  assert.equal(interfacePreferences({ butterflyScale: 3.0 }).butterflyScale, 1.6);
  assert.equal(interfacePreferences({ backdropIntensity: 0.1 }).backdropIntensity, 0.25);
  assert.equal(interfacePreferences({ backdropIntensity: 3.0 }).backdropIntensity, 1.6);
});

test("send modes respect the newline preference and reject mixed or composing keys", () => {
  const enter = {
    key: "Enter",
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 13,
  };
  for (const shortcut of ["enter", "mod-enter"] as const) {
    assert.equal(
      inputDispatchMode({ ...enter, metaKey: true }, shortcut),
      shortcut === "enter" ? "follow_up" : "interrupt",
    );
    assert.equal(
      inputDispatchMode({ ...enter, ctrlKey: true }, shortcut),
      shortcut === "enter" ? "follow_up" : "interrupt",
    );
    assert.equal(
      inputDispatchMode({ ...enter, metaKey: true, shiftKey: true }, shortcut),
      shortcut === "enter" ? null : "follow_up",
    );
    assert.equal(
      inputDispatchMode({ ...enter, metaKey: true, ctrlKey: true }, shortcut),
      null,
    );
    assert.equal(
      inputDispatchMode({ ...enter, altKey: true }, shortcut),
      "parallel",
    );
    for (const guard of [
      { ctrlKey: true },
      { metaKey: true },
      { shiftKey: true },
      { repeat: true },
      { isComposing: true },
      { keyCode: 229 },
      { key: "a" },
    ])
      assert.equal(
        inputDispatchMode({ ...enter, altKey: true, ...guard }, shortcut),
        null,
      );
  }
  assert.equal(inputDispatchMode(enter, "enter"), "interrupt");
  assert.equal(inputDispatchMode(enter, "mod-enter"), null);
});

test("rebinding exchanges the two keys and corrupt assignments restore all defaults", () => {
  const sendBindings = rebindSendGesture(defaultSendBindings, "parallel", "primary");
  assert.deepEqual(sendBindings, {
    primary: "parallel", option: "interrupt", modifier: "follow_up",
  });
  assert.deepEqual(interfacePreferences({ sendBindings }).sendBindings, sendBindings);
  assert.deepEqual(rebindSendGesture(sendBindings, "interrupt", "primary"), defaultSendBindings);
  for (const damaged of [
    null,
    { primary: "parallel" },
    { ...sendBindings, modifier: "interrupt" },
    { ...sendBindings, primary: "invalid" },
  ]) {
    assert.deepEqual(
      interfacePreferences({ sendBindings: damaged }).sendBindings,
      defaultSendBindings,
    );
  }
});

test("send shortcut preserves multiline, IME and key-repeat guards on both platforms", () => {
  const enter = {
    key: "Enter",
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 13,
  };
  assert.equal(shouldSubmitInput(enter, "enter"), true);
  assert.equal(shouldSubmitInput(enter, "mod-enter"), false);
  for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
    assert.equal(
      shouldSubmitInput({ ...enter, ...modifier }, "mod-enter"),
      true,
    );
    assert.equal(shouldSubmitInput({ ...enter, ...modifier }, "enter"), true);
  }
  for (const guard of [
    { shiftKey: true },
    { altKey: true },
    { repeat: true },
    { isComposing: true },
    { keyCode: 229 },
    { key: "a" },
  ])
    for (const shortcut of ["enter", "mod-enter"] as const)
      assert.equal(
        shouldSubmitInput({ ...enter, metaKey: true, ...guard }, shortcut),
        false,
      );
});
