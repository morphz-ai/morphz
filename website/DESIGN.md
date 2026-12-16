---
name: Morphz.dev Developer Homepage
description: A bilingual engineering change review on celadon paper.
colors:
  ink: "light-dark(#102f36, #e6f4f2)"
  action: "light-dark(#00675c, #75e1cb)"
  insertion: "light-dark(#c8f1dd, #14493c)"
  insertion-ink: "light-dark(#075745, #99f2cd)"
  focus: "light-dark(#168997, #56d0de)"
  ground: "light-dark(#e8f3ef, #0c1d20)"
  sheet: "light-dark(#fdfefb, #102225)"
  mist: "light-dark(#f3f7f5, #0b191c)"
  soft-ink: "light-dark(#29484e, #c0d4d2)"
  muted: "light-dark(#536868, #a1b8b7)"
  line: "light-dark(#d6e4e0, #263d40)"
  line-strong: "light-dark(#b5cbc5, #395355)"
  shell: "light-dark(#102f35, #081517)"
  shell-ink: "#effbf9"
  code: "light-dark(#0e141a, #080c10)"
  code-ink: "#e5eff4"
typography:
  display:
    fontFamily: '"Morphz Noto Serif SC", "Songti SC", "STSong", "Noto Serif CJK SC", SimSun, Georgia, serif'
    fontSize: "clamp(40px, 5.05vw, 65px)"
    fontWeight: 750
    lineHeight: 1.29
    letterSpacing: "-.04em"
  display-en:
    fontFamily: '"Morphz Source Serif", Georgia, "Times New Roman", serif'
    fontSize: "clamp(42px, 5vw, 64px)"
    fontWeight: 750
    lineHeight: 1.09
    letterSpacing: "-.04em"
  headline:
    fontFamily: '"Morphz Noto Serif SC", "Songti SC", "STSong", "Noto Serif CJK SC", SimSun, Georgia, serif'
    fontSize: "clamp(26px, 2.5vw, 33px)"
    fontWeight: 700
    lineHeight: 1.32
    letterSpacing: "-.032em"
  title:
    fontFamily: '"Geist Variable", "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "20px"
    fontWeight: 670
    letterSpacing: "-.02em"
  body:
    fontFamily: '"Geist Variable", "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "clamp(16px, 1.29vw, 18px)"
    fontWeight: 400
    lineHeight: 1.85
  label:
    fontFamily: '"Geist Variable", "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "16px"
    fontWeight: 600
  version:
    fontFamily: '"Geist Mono Variable", monospace'
    fontSize: "14px"
    fontWeight: 500
    lineHeight: 1.5
  command:
    fontFamily: '"Geist Mono Variable", monospace'
    fontSize: "clamp(13px, 1.17vw, 15px)"
    fontWeight: 460
    lineHeight: 1.6
rounded:
  row: "3px"
  control: "4px"
  sheet: "5px"
  workbench: "6px"
  nav: "999px"
spacing:
  tight: "8px"
  compact: "12px"
  inset: "16px"
  group: "24px"
  spread: "32px"
  band: "100px"
components:
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.sheet}"
    typography: "{typography.label}"
    rounded: "{rounded.sheet}"
    padding: "0 25px"
  button-primary-hover:
    backgroundColor: "{colors.action}"
  link-secondary:
    textColor: "{colors.ink}"
    typography: "{typography.label}"
  nav-link:
    textColor: "{colors.soft-ink}"
    rounded: "{rounded.nav}"
    padding: "7px 13px"
  revision-sheet:
    backgroundColor: "{colors.sheet}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sheet}"
    padding: "0 clamp(18px, 2.25vw, 32px)"
  revision-current:
    backgroundColor: "{colors.insertion}"
    textColor: "{colors.insertion-ink}"
    rounded: "{rounded.row}"
  transaction-toggle:
    textColor: "{colors.action}"
  platform-choice:
    textColor: "{colors.muted}"
  platform-choice-selected:
    textColor: "{colors.action}"
  command-bar:
    backgroundColor: "{colors.shell}"
    textColor: "{colors.shell-ink}"
    typography: "{typography.command}"
    rounded: "{rounded.sheet}"
    padding: "12px 14px 12px 22px"
  copy-button:
    textColor: "{colors.shell-ink}"
    rounded: "{rounded.control}"
    padding: "0 10px"
  code-panel:
    backgroundColor: "{colors.code}"
    textColor: "{colors.code-ink}"
    rounded: "{rounded.control}"
---

# Design System: Morphz.dev Developer Homepage

## Overview

**Creative North Star: "The Engineering Change Review"**

On the Morphz.dev homepage, the reader can trace a change from its source to its new wording. A serif heading introduces the idea. A ruled sheet puts the earlier version and its replacement within a few lines of each other.

Open margins leave room to read the proposition. Inside the sheet, compact rows align identifiers and keep the source beside the new text. The same hierarchy holds in Chinese and English, in light and dark themes.

**Key Characteristics:**

- Celadon paper, dark ink and one mint insertion.
- Local serif headings, sans-serif explanations and monospaced evidence.
- A fine line connects the source, old version and new version.

## Colors

The pairs in the palette follow the site’s light and dark color schemes, in that order.

### Primary

- **Ink** carries headings, the wordmark and the solid primary action. The action reverses to pale ink on dark paper.
- **Jade** marks links, disclosure controls, the selected platform and primary hover.

### Secondary

- **Mint and insertion ink** distinguish the changed line from the surrounding record.
- **Cyan** traces keyboard focus and accents the dark technical diagrams.

### Neutral

- **Celadon, sheet and mist** separate the opening spread, paper and alternating bands.
- **Soft ink and muted ink** distinguish explanations from captions and superseded text. Strong rules frame the record; light rules divide lists.
- **Shell and code** stay dark in either theme, each with its own pale text.

**The Insertion Rule.** Mark the new version with mint, bold text and a filled node. Keep the old version legible under a single strike.

## Typography

The local Noto Serif SC subset covers Chinese display text. English uses the local Source Serif 4 face (700); the display style requests 750. Geist Variable with PingFang SC or Microsoft YaHei carries prose and controls. Geist Mono Variable sets technical values.

### Hierarchy

- **Display:** two lines with different leading for Chinese (1.29) and English (1.09). At 900px and below, use 32–60px in Chinese and 34–66px in English.
- **Headline:** switch the serif by locale. Feature headings reach 33px; the workbench heading reaches 40px.
- **Title and body:** use sans for the sheet title and installer heading. The opening paragraph fits 26em on wide screens, with 1.65 leading in English. Feature leads use 15.5px/1.65.
- **Label and mono:** give both opening actions equal type weight. Set identifiers in mono and align benchmark figures with tabular numerals.

**The Literal Text Rule.** Keep version numbers, source references and commands in mono, even inside a sentence or control.

## Layout

Center the opening and feature bands on a 1184px measure with 40px side gutters. The opening columns split 1:1.1 with a fluid 36–78px gap. A horizontal rule introduces installation. Further down, alternate text and diagrams across bands with 100px vertical padding.

At 1080px the command moves below the platform controls. Feature, integration and evidence columns stack at 1020px; the opening stacks at 900px. At 720px the main bands use 16px gutters and 64px vertical padding. At 620px the opening uses 18px gutters, a 28px gap and 16px sheet insets.

## Elevation & Depth

A soft two-part shadow separates the revision sheet from the page. The sticky header gains blur and shadow on scroll; the open mobile menu sits above the content. Fine rules and tonal changes separate the lower sections.

**The Paper Rule.** Lift the sheet as a whole. Keep its rows on the same plane.

## Shapes

Use shallow corners for the insertion (3px), copy control and code (4px), sheet and command bar (5px), and integration frame (6px). Round nodes sit on a single hairline. Navigation hover fills follow the rounded link outline.

## Components

- **Navigation:** pair the butterfly with the wordmark. At 780px and below, move links into the menu while leaving theme and language visible.
- **Actions:** the filled local link and underlined integration link share a minimum height of 48px, then 44px at 620px. Both turn jade on hover. Keyboard focus uses a 2px outline with a 2px offset.
- **Revision sheet:** mark the example in its caption. Focusing the source highlights the matching event and connector. Show the source excerpt or transaction inline, one at a time. Only animate the detail entrance when motion is allowed.
- **Installer:** a 2px underline marks the selected platform. Show the complete command, with copy feedback separate from the selectable text. On phones wrap between command parts; at 380px and below put the labeled copy control on its own line.
- **Integration:** a selected row and underlined code tab track the same example. Use short tab names at 720px and below. Long code scrolls inside its panel.

## Do's and Don'ts

### Do:

- **Do** keep the earlier version, replacement and source readable together.
- **Do** preserve the distinction between an example and a live result.

### Don't:

- **Don't** give the integration link the same filled treatment as local setup.
- **Don't** truncate the command or include the shell prompt in copied text.
