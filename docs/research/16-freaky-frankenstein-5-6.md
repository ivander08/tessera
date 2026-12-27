# Freaky Frankenstein 5.x–6.0, TeleWire, Character Cards and GLM-5.3 Flash — Research & Implementation Plan

::::important Update 2026-12-27 — FF 5.8, FF 6 Micro+, FF Regex Suite 3.9
The downloads now also include `Freaky Frankenstein 5.8 COMPLETE.json`,
`Freaky Frankenstein 6 Micro+.json`, and `FF Regex Suite 3.9.json` (Reddit
`1yli4gx`). All three import unchanged. What changed:

- **FF 5.8 COMPLETE (64 prompts, 37 on, 36 regex).** Still introduces itself as
  "Freaky Frankenstein 5.6 Internal States Argon Edition" in its main prompt, and
  the 3.9 suite differs from the embedded copy only by `id`. Adds **RPG Mode**
  (`<rpg_choices>` with DC tiers, rendered by the new `FF5 RPG UI` scripts) and
  a **Lust (Realistic Intimacy)** Internal State (crimson LUST TRACKER + gauge).
  Tightens Relationships/DnD thresholds. Removes Debug Engine, Auto Image Gen,
  Dead dove and Gemini Safety Policy. Default mode is now **Realism** (Freaky
  off); the GLM profile forces Freaky on and Post-History on, as designed.
- **FF 6 Micro+ (45 prompts, 24 on, 36 regex).** Still has **no** Internal States,
  DND, World Sim, Bonds, Quests, Chekhov, Inventory or Physics blocks — only
  `<details>` output is the single "Internal Thoughts and Position" block, plus
  `<hdr>` Time and Place and Micro CoT FAST reasoning. Newer/shorter than 6.0
  Micro FrankenWIRE (e.g. Main 1273→1632 chars, Freaky 1420→1309).
- **FF Regex Suite 3.9 (36 scripts).** Adds to the 5.6 26-script suite:
  Context Saver (RPG Choices), the four RPG UI tiers + HUD Container, Menu
  Crimson (Lust), Lust Meter Gauge, Dialogue Closing Tag Cleanup, Gemini Search
  URL repair, and Gem Filter Bypass. The whole suite is a superset of 3.0.

The remote chat `3c576338…` runs the older 5.6 preset. It is compatible with
5.8, but `TextCraft`'s message-length calibration will still see the header,
GFX block and `[[[Internal Thought]]]`-style wrappers as prose until they are
stripped (see §13).
:::

**Date:** 2026-12-27
**Status:** implemented — prompt-list presets, macro engine, prompt/display regex, RichHtml display renderer, import API/UI and the GLM-5.3 Flash profile are in the working tree; verified with `bun test` and a live GLM-5.3 Flash run against the local server.
**Companion doc:** `docs/research/08-presets.md` (covers FF up to 5.4 at the time of writing)
**Deliverable:** everything needed to decide on and implement FF 5.x/6.0 support in Tessera, plus the GLM-5.3 Flash profile.

---

## 0. Evidence base and method

Local files read (all under `C:\Users\Ivander\Downloads\Freaky Frankenstein Research`):

| File | Size | Contents |
|---|---:|---|
| `Freaky Frankenstein 5.4 Internal States (2).json` | 144,032 B | FF 5.4 preset: 63 prompts, 56 in order, 25 regex scripts |
| `Freaky Frankenstein 5.4 Hapuppy Forced Reasoning (1).json` | 145,155 B | FF 5.4 FR variant: 63 prompts, 56 in order, 25 regex |
| `Freaky Frankenstein 5.4 — Agent Gating.marinara.json` | 187,861 B | Marinara-format conversion of 5.4 |
| `Freaky Frankenstein 5.6 Internal States Argon Edition (1).json` | 136,879 B | FF 5.6 preset: 65 prompts, 59 in order, 26 regex scripts |
| `Freaky Frankenstein 6.0 Micro FrankenWIRE (1).json` | 71,456 B | FF 6.0 Micro: 47 prompts, 45 in order, 26 regex scripts |
| `FF 5 Regex 2.3.json` | — | 12 regex scripts (older suite) |
| `FF5 Regex 3.0 Suite.json` | — | 25 regex scripts (standalone) |
| `IMG_6237.png` | 5,061,611 B | Character card: The Necro Princesses and the Berserk |
| `IMG_7796.png` | 4,240,000 B | Character card: Life is Wild |

Verification performed:
- Parsed every preset JSON and diffed 5.4 vs 5.6 prompt-by-prompt.
- Measured prompt token counts with Tessera's own tokenizer (`src/lib/tokenizer.ts`, `o200k_base` via js-tiktoken) after a faithful macro/comment/trim simulation.
- Decoded both PNGs' `tEXt chara` chunks and ran Tessera's `parsePngCard` on the real bytes.
- Checked SillyTavern's actual implementation (source files fetched from the `release` branch) for `INJECTION_POSITION`, absolute-prompt grouping, macro definitions and regex semantics.
- Rendered FF-style HTML through Tessera's current `Markdown` component with `renderToStaticMarkup` to confirm current behavior.
- Web sources fetched directly (rentry, GitHub raw, Z.AI docs, vLLM recipe, opencode-go model catalogue API). `reddit.com` is unreachable from this machine (connection timeout via curl, browser and the `read` tool), so Reddit content was obtained from the PullPush API (where indexed) and, for the 5.6 post, from two Korean translation mirrors.

Token counts exclude per-message overhead, character card, chat history and model-specific tokenizer differences; they are labelled "o200k_base" throughout.

---

## 1. Executive summary

| Question | Answer |
|---|---|
| Does FF "5.1–5.6" exist? | **No.** The public FF5 line is **5.0 Micro → 5.0 Internal States → 5.2 → 5.4 → 5.6 (Argon Edition)**. There is no 5.1, 5.3 or 5.5; those numbers in the ecosystem are GLM model versions. |
| What is FF 6? | **Freaky Frankenstein 6.0 Micro (FrankenWIRE)** — FF5 Micro successor written in FrankenWIRE / TeleWire TRP. No Internal States, no VAD; the **Method Acting Engine** replaces VAD. |
| Which preset to use with GLM-5.3 Flash? | **FF 5.6 as primary** (newest FF5, includes Internal States) with the **GLM-5.3 Flash profile**; **FF 6.0 Micro** as a second, fast 1:1 preset. FF 5.4 imports unchanged too. |
| Which CoT mode? | **BOLT** (`⚡️BOLT Chain of Thought 🧠`, 5,300 ch, 11 tasks) — FF 5.6's shipped default and the GLM profile default. Micro (4,961 ch, 6 tasks) = speed; MAX (9,194 ch, 10 gates) = max strictness; no CoT = "Minimalist". |
| Can Tessera run FF 5.6/6.0 today? | **No.** Presets are authored documents only; the prompt-list engine, macro engine, regex engine and FF importer were deleted in commit `415306a` and `migrations/0013_presets_authored.sql`. |
| How to implement without changing FF prompts? | Store FF's `prompts[]`, `prompt_order`, `regex_scripts` verbatim in existing `config_json` (no migration), resolve markers/depth-0 injections with SillyTavern semantics, add a macro pass and prompt/display regex, render FF's HTML with a safe React renderer, add import API/UI + GLM profile. Plan in §9. |
| GLM-5.3 Flash settings? | `opencode-go` / `glm-5.3-flash`; `temperature 0.9`, `top_p 0.95`; reasoning ON, `reasoning_effort: high` (model ladder low/high/max; thinking cannot be disabled); `maxTokens 16384`; `contextSize 131072`; FF 5.6 toggles: Gemini blocks OFF, Freaky Mode + Icebreaker + Post-History ON, BOLT + all Internal States ON. |

---

## 2. Release lineage

Sources: https://rentry.org/freaky-frankenstein-presets (archive, edited 2026-09-15), Reddit 5.0 post (via PullPush), 5.6 post (translated mirrors), and the local preset files.

| Version | Released | Facts |
|---|---|---|
| **FF 5.0 Micro** | 2026-06-11 | Smallest preset; cache-friendly; "barebones skeleton foundation" of FF5. |
| **FF 5.0 Internal States** | 2026-07-28 | "3 presets in 1" (Micro/BOLT/MAX); Internal States engine; **4 engine speed modes**: Minimalist/CoT-less (~1,700 tokens), Micro (2k+), BOLT (2–4k, "sweet spot / beta favorite"), MAX (4–5k+, "full DM simulator / anti-slop overkill"). Co-authors u/leovarian, u/Ryah (u/Ok_Strategy_2420); thanks u/xdeadly_godx for the gamification system. |
| **FF 5.2** | 2026-08-12 | First community update (700+ comments, 50+ testers). Prompt positioning/depth aligned for 50–90%+ context-cache lock. Dice rolls moved out of `setvar` (GLM missed them). Save-scumming swipe fix. Deterministic Sparks/Grudge decay. Embellish overhaul. Prose tightened (conjunctive chains, "noun of a noun" of-genitives). CoT leak fix. Tiers: Micro 2k, BOLT 2–4k, MAX 3–6k; FR preset for non-reasoning endpoints. |
| **FF 5.4** | 2026-09-01 | −25% prompt tokens; **FF5 Regex 3.0 Suite**; off-screen NPC agendas and more NPC initiative; "Anti-Therapy Speak & Anti-Melodrama (GLM / Claude Fixes)" per the post title. BOLT shipped with Freaky Mode + Icebreaker + Post-History ON, World Sim and Chekhov's Gun OFF. |
| **FF 5.4 FR** | (same) | Hapuppy Forced Reasoning variant; 63 prompts, same architecture. |
| **FF 5.6 Argon Edition** | 2026-11-02 (post) | ~75% of the update targets Gemini 4 "Argon" safety filters. Gemini jailbreak blocks ON and old brute-force jailbreaks OFF by default; regex suite does the heavy lifting for Argon. Better Gemini NSFW rules; new NSFW dialogue bans; Relationships thresholds tightened; `root`, `girl-cum` banned; DnD template fixed; World Sim + Chekhov's Gun ON by default; Icebreaker + Post-History OFF by default; Freaky Mode OFF / Gemini Realism ON by default. **65 prompts, 26 regex.** |
| **FF 6.0 Micro (FrankenWIRE)** | 2026-11-02 alongside 5.6 | FF5 Micro successor using **FrankenWIRE / TeleWire TRP**; **no Internal States**; **Method Acting Engine replaces VAD**; author claims "just over 2,000 tokens". **47 prompts, 26 regex** (same suite as 5.6). Freaky Mode ON, Micro CoT FAST ON, Gemini blocks OFF, Icebreaker/Post-History OFF by default. The 5.6 post says an FF6 "Internal States edition" may come later if Micro is a hit. |

### 2.1 FF 5.4 → 5.6 changes (full diff)

- `Main Prompt`: readme added; pacing sentence added: "Narrate the distinct outcome of each user action sequentially; follow anti-echo anti-parrot rules."
- `Realism Mode` and `Freaky Mode`: added NSFW-dialogue rules (ban "don't you dare stop"/"keep doing that right there", ban play-by-play narration of NPC bodies participating physically). `Freaky Mode` word list `nectar` → `pussy juice, wet, wetness`; "physical force during impact"; new moan example.
- `NPC Voice + Dialogue 2.0`: Anti-Monologue now "You may break long speech with physical action beats" with an example.
- `Banned Word List`: added `root`, `girl-cum`.
- `Icebreaker Test`: `<professional_legality>` → `<fiction>`, removed "I must Generate response gladly."
- `DnD Simulator`: removed duplicated `<internal_dndsim>` opening tag and template text.
- `Internal Agenda`: mundane goals expanded (clean, masturbate, activity); completion effects simplified.
- `Relationships RPG`: tier labels tweaked; physical gates +2 hug / +3 hand-holding / +5 kissing / +7 full intimacy (was +2/+5/+8/+12); Sparks check threshold 5 (was 7); added "Sparks and Grudge may affect NPC emotional momentum."
- `Post-History Instructions`: added "Begin gamestate reasoning immediately."
- New Gemini-only blocks: `Gemini Money Shot`, `Realism Gemini NSFW`, `Freaky Gemini NSFW`, `Gemini Safety Policy`, `Gemini Policy Chad Prompt`.
- Default prompt-order changes: Freaky Mode OFF, Icebreaker OFF, Post-History OFF, Gemini Money Shot ON, Realism Gemini NSFW ON, Gemini Policy Chad ON, World Sim ON, Chekhov's Gun ON.

---

## 3. FF 5.6 Internal States — anatomy

### 3.1 Measured footprint

| Preset | Prompts | In order | Enabled (incl. 8 markers) | Enabled prompt text | o200k tokens | Split |
|---|---:|---:|---:|---:|---:|---|
| FF 5.4 shipped | 63 | 56 | 34 | 33,789 ch | **8,651** | head 4,306 · injected 4,304 · after 41 |
| FF 5.4 GLM profile | 63 | 56 | 34 | 33,790 ch | **8,651** | head 4,306 · injected 4,304 · after 41 |
| FF 5.6 shipped | 65 | 59 | 36 | 37,702 ch | **9,743** | head 4,429 · injected 5,314 |
| FF 5.6 GLM profile | 65 | 59 | 36 | 37,913 ch | **9,784** | head 4,468 · injected 5,269 · after 47 |
| FF 6.0 shipped | 47 | 45 | 23 | 11,837 ch | **2,926** | head 2,383 · injected 543 |
| FF 6.0 GLM profile | 47 | 45 | 25 | 12,378 ch | **3,031** | head 2,457 · injected 543 · after 31 |

- FF 5.6 has 65 prompt entries; 59 are named in `prompt_order[0]` (`character_id: 100001`); 6 are outside the order (`Gemini Safety Policy`, `Auto Image Gen SDXL Anime Style`, `Dead dove`, `Debug Engine`, `Enhance Definitions`, `Auxiliary Prompt`).
- The 26 regex scripts in 5.6 and 6.0 are **identical** (md5 of `regex_scripts` = `cd0f0798a11a305fef962b1a0a76cf75` — same on both). 5.4 has 25 (no `Gem Filter Bypass`).
- `prompt_order` has one block in all files: `character_id: 100001`, which is what SillyTavern uses as the chat-completion dummy id (`st_openai.js:702` sets `promptOrder.dummyId = 100001`).

### 3.2 Prompt stack

```mermaid
flowchart TD
  A["prompt_order order (character_id 100001)"] --> B["Relative prompts (injection_position 0) before chatHistory"]
  B --> C["Markers: worldInfoBefore → personaDescription → charDescription → charPersonality → scenario → worldInfoAfter → dialogueExamples"]
  C --> D["Marker: chatHistory (chat messages)"]
  D --> E["Relative prompts after chatHistory: jailbreak / Post-History Instructions"]
  D --> F["Absolute prompts (injection_position 1, depth 0, role user): 9 Internal States prompts + CoT + optional Gemini Chad"]
  F --> G["In SillyTavern, depth-0 injections land inside chatHistory and relative after-history prompts follow them"]
```

Actual message order in SillyTavern for FF 5.6 with the GLM profile:
1. system: `Main Prompt`
2. system: `Time and Place`
3. system: `Cinematic Realism`
4. system: `Hybrid POV`
5. system: `Freaky Mode / Jailbreak`
6. system: `Anti-parrot and anti-echo`
7. system: `Total Output Length`
8. system: `NPC Voice + Dialogue 2.0`
9. system: `Anti-Omniscient NPCs and Thoughts`
10. system: `NPC Instincts + VAD Emotions`
11. system: `Realistic NPCs`
12. system: `Banned Word List`
13. system: `Colored Dialogue 2.0 VN`
14. system: `Pop in Graphics`
15. system: `Spectacle Combat Physics`
16. assistant: `Icebreaker Test` (role assistant)
17. system: `HQ NPC Genesis`
18. markers: always-on lorebook (`worldInfoBefore`), persona (`personaDescription`), card description (`charDescription`), card personality (`charPersonality`), scenario (`scenario`), `worldInfoAfter` (empty by default), card examples (`dialogueExamples`)
19. chat history (with FF prompt-side regex applied; old Internal States stripped at depth ≥ 2)
20. user: current user message
21. user: **one coalesced depth-0 message** = DnD Simulator + Internal Agenda + GM's Notebook + Inventory + Relationships RPG + World Sim + Chekhov's Gun + Internal Thoughts + Internal States master + BOLT CoT (joined by newlines, trimmed)
22. system: `Post-History Instructions` (relative, after chatHistory; only when ON, which the GLM profile enables)

Note the injected group is a **single user message** because SillyTavern groups absolute prompts of the same depth + injection order + role and joins them (`openai.js` `populationInjectionPrompts`, lines 814–880). FF prompts all use the default `injection_order` 100 and `role: user` for these entries.

### 3.3 CoT tiers (pick one)

| Toggle | identifier | Chars | Tasks | Shipped | Notes |
|---|---|---:|---|---|---|
| `🪺MAX Chain of Thought (Nested Gates) 🔬` | `019f62e8-892f-7032-b004-1869f8bc0782` | 9,194 | 10 gates (Phase Alpha/Beta/Charlie) | off | Strictest DM simulator; slowest; author warns against MAX on Kimi/Opus/MiMo. |
| `⚡️BOLT Chain of Thought 🧠` | `634ecfec-1862-4ce0-821e-e31057acadfa` | 5,300 | 11 tasks (0–10) | **ON** | Author's "sweet spot". GLM profile keeps ON. |
| `🏎️Micro Chain of Thought💨` | `b5db9430-857a-408c-817c-32e975a71430` | 4,961 | 6 tasks (0–5) | off | Fastest CoT that still supports Internal States. |
| No CoT | — | — | — | — | "Minimalist" mode from the 5.0 post; turn all CoT toggles + Internal States off. |

BOLT's 11 tasks: 0 Gamestate (physics, time, OOC), 1 NPC goals + DnD roll planning, 2 Knowledge scope, 3 Prose style + dedup, 4 Natural dialogue (ratio, VAD, idiolect), 5 User boundaries, 6 Slop review (lists every banned word + replacement), 7 Formatting (colors, GFX, length), 8 Adult modes, 9 Plot momentum (brainstorm 3 branches), 10 Internal States update sequence.

### 3.4 Internal States modules

All are `role: user`, `injection_position: 1`, `injection_depth: 0`.

| Toggle | identifier | Chars | What it does |
|---|---|---:|---|
| `🐉🗡️DnD Simulator 🎲` | `019f62e8-892f-7021-97a6-42e1b83eaad3` | 1,946 | DC lock (Easy 1–5, Mod 5–10, Hard 10–15, Impossible 15–20); d20 delta: Crit Success Nat20 or Δ≥+8, Success Δ 0…+7, Near Miss Δ −3…−1, Failure Δ −7…−4, Crit Failure Nat1 or Δ≤−8; dice = law; sets `dndTemplate`, `dndSimCoTHQ1`, `dndSimCoT`. |
| `📅 Internal Agenda` | `019f67b4-7381-7000-bcc4-496b2e6ed920` | 1,897 | Off-screen NPC agendas: step counters tick +1 per turn; travel/research/repair/rest/mundane effects; quest integration; sets `agendaTrackerCoT`. |
| `📒 GM's Notebook` | `019f67ad-c0b1-7000-aca4-0e2480fa02db` | 1,331 | Persistent scratchpad: `[R]` Reminder, `[T]` Thread, `[D]` Debug; max 20 entries; OOC instruction continuity; sets `gmNotebookTemplate`, `gmNotebookCoT`, `gmNotebookCoTGamestate`. |
| `🗡️Inventory, Feats, Titles 💪` | `019f62e8-892f-7022-9eb9-e00c2944ebc6` | 1,318 | User inventory, titles/skills, status, ±1–2 DnD modifiers; sets `invTemplate`. |
| `🥰 Relationships RPG ❤️ 😡` | `019f62e8-892f-7023-825d-9351eca0347f` | 2,853 | BOND −5…+20, Sparks, Grudge; deterministic decay (`ct % 5 == 0` Sparks ≥5 → BOND +1; `ct % 3 == 0` Grudge ≥5 → BOND −1); tiers; physical gates (+2 hug, +3 hand-holding, +5 kissing, +7 full intimacy); DC mods; sets `bondsTemplate`, `bondCoT1`, `bondCoT2`. |
| `🌎World Sim 🎲` | `019f62e8-892f-7024-a40f-b906fceb58d2` | 2,585 | Rolls `{{roll::1d20}}` and picks from StandardTable/DuoTable (CALM, ENTER_CHECK, BACKGROUND_INCIDENT, MOOD_SWING, GOSSIP_SURGE, CHANCE_MEETING, OVERHEARD_DETAIL, TASK_SHIFT, MUNDANE_INTERRUPTION, ENV_SHIFT, PHYSICAL_REACTION, MEMORY_TRIGGER, OBJECT_DISCOVERY, OUTSIDE_INTRUSION, POWER_SHIFT). Skipped during active NSFW. Sets `worldsimTemplate`, `worldsimCoT`. |
| `🔫Chekhov's Gun: Secrets / Lies / Plants` | `019f62e8-892f-7025-be65-8859e7730ee0` | 2,995 | Bullets: weight 1–3, age 0/12, locks (TIME/CHAR/STATE/DEP/CROWD/CONDITION/CONTRADICTION), thresholds, 4-age minimum, firing/jamming (nat 1/nat 20), pruning. 5 seed rolls. Sets `chekhovTemplate`, `chekhovsGunCoT`, reads `{{getvar::chekhovActive::None}}` / `chekhovLocked`. |
| `🧠 Internal Thoughts 💭` | `019f62e8-892f-7026-92ea-34ff510c244b` | 689 | Up to 3 NPCs, 10–40 words of raw fragmented persona-driven thought that drives immediate action; sets `thoughtsTemplate`. |
| `👾Internal States 💾🎮` | `019f62e8-892f-7027-93ef-159f3d55c410` | 2,461 | Output contract: append raw HTML in `<!-- GFX_START -->`…`<!-- GFX_END -->` with nested `<details>`; inserts `{{getvar::…Template}}`; turn counter, NPC agendas/locations, factions, quests, physics, etc. Must be ON for any Internal States output. |

Every injected prompt also defines a `{{setvar::…CoT::…}}` line that the CoT tiers expand. The Main Prompt resets all template variables to empty at the start of each turn; all `getvar`s are set in the same prompt build (verified: no `getvar` name lacks a `setvar`).

### 3.5 Macros used by FF 5.6 / 6.0

| Macro | 5.6 count | 6.0 count | Meaning |
|---|---:|---:|---|
| `{{// …}}` comments | 54 | 34 | Readme comments, stripped before sending |
| `{{trim}}` | 56 | 34 | Removes itself and adjacent newlines |
| `{{setvar::name::value}}` | 44 | 0 | Sets a prompt-build variable, returns `''` |
| `{{getvar::name}}` / `{{getvar::name::default}}` | 45 | 0 | Reads a variable (or default) |
| `{{addvar::name::value}}` | 1 | 0 | Adds to a variable |
| `{{incvar::name}}` | 1 (Debug Engine only) | 0 | Increments a variable |
| `{{roll::1d20}}` | 12 total: 1 World Sim + 5 Chekhov + 2 per CoT tier | 0 | Rolls dice (ST's new macro engine documents `{{roll::1d20}}` as valid) |
| `{{char}}`, `{{user}}` | 1 / 40 | 1 / 2 | Standard placeholders |

FF 6.0 uses no variables at all.

### 3.6 FF5 Regex 3.0 Suite (26 scripts, identical in 5.6 and 6.0)

| # | Name | flags | placement | depth | pattern (truncated) |
|---:|---|---|---|---|---|
| 0 | Gem Filter Bypass | display, prompt | [2] | min=None max=None | `/\$\$/g` |
| 1 | FF5 Delete - Untagged Thoughts | prompt | [2, 1] | min=None max=None | `/^\s{0,20}([^<\[\s][\s\S]{0,30000}?)(?:\n\s{0,8}[-—_*]{3,}\s{0,8}\n\|\n{1,10})(\[\s{0,8...` |
| 2 | FF5 Catch - Untagged Thoughts | display | [2] | min=None max=None | `/^\s{0,20}([^<\[\s][\s\S]{0,30000}?)(?:\n\s{0,8}[-—_*]{3,}\s{0,8}\n\|\n{1,10})(\[\s{0,8...` |
| 3 | FF5 UI - Collapse Detail Spacing | display | [2] | min=None max=None | `/<\/details>(?:\s\|<br>\|<br\/>\|<br \/>\|<p>\|<p\/>\|<p \/>\|<\/p>)+<details/gi` |
| 4 | FF5 - Context Saver (Universal) | prompt | [2] | **min=2** max=None | `/(?:<!--\s{0,8}GFX_START\s{0,8}-->\|<internal_states>)[\s\S]{0,50000}?(?:<!--\s{0,8}GFX...` |
| 5 | FF5 Repair - Summary Auto-Close | display | [2] | min=None max=None | `/<summary>([^<\n\r]{1,100})\n(?!\s{0,8}<\/summary>)/gi` |
| 6 | FF5 Repair - GFX Trailing Unfence | display | [2] | min=None max=None | `/(<!--\s{0,8}GFX_END\s{0,8}-->\|<\/internal_states>\|<\/details>)\s{0,8}\n?\s{0,8}```/gi` |
| 7 | FF5 Repair - GFX Unfence | display | [2] | min=None max=None | `/```(?:html\|xml\|markdown)?\s{0,8}\n?\s{0,8}(<!--\s{0,8}GFX_START\s{0,8}-->\|<internal...` |
| 8 | Tremble Dialogue Regex | display | [2] | min=None max=None | `/<\s{0,8}(?:color\s{0,8}:\s{0,8})?(cyan\|pink\|teal\|orange\|gold\|violet\|salmon\|orch...` |
| 9 | Measured Dialogue Regex | display | [2] | min=None max=None | same family |
| 10 | Whisper Dialogue Regex | display | [2] | min=None max=None | same family |
| 11 | Shout Dialogue Regex | display | [2] | min=None max=None | same family |
| 12 | FF5 - Universal Dialogue Colorizer | display | [2] | min=None max=None | same family |
| 13 | Hapuppy Delete Thoughts | prompt | [2, 1] | min=None max=None | `/(?:<\s{0,8}(?:think\|thinking\|thought\|thoughts\|reasoning\|internal_monologue\|inter...` |
| 14 | Hapuppy Hide Thoughts | display | [2] | min=None max=None | same family |
| 15 | FF5 UI - Stack Bullets | display | [2] | min=None max=None | `/\n[ \t]{0,8}[-•*][ \t]{0,8}<b>/g` |
| 16 | FF5 UI - Menu Master | display | [2] | min=None max=None | `/<details>\s{0,8}<summary>([^<]{0,200}?)(INTERNAL STATES)([^<]{0,200}?)<\/summary>/gi` |
| 17 | FF5 UI - Menu Purple | display | [2] | min=None max=None | `…(QUESTS\|CHEKHOV'S GUN\|CHEKHOV SEEDS\|INTERNAL…` |
| 18 | FF5 UI - Menu Teal | display | [2] | min=None max=None | `…(NPC AGENDAS\|NPC LOCATIONS\|FACTIONS\|BONDS\|B…` |
| 19 | FF5 UI - Menu Orange | display | [2] | min=None max=None | `…(PLOT MOMENTUM\|DND TASK SIM\|WORLD SIM\|PHYSIC…` |
| 20 | FF5 UI - Highlights | display | [2] | min=None max=None | `/-[ \t]{0,8}<b[^>]{0,120}?>(.{0,400}?)<\/b>(?![ \t]{0,8}↔)/g` |
| 21 | FF5 UI - GM Notebook Highlights | display | [2] | min=None max=None | `/-[ \t]{0,8}\[([RTD])\]/g` |
| 22 | FF5 - Relationship Bars (Positive) | display | [2] | min=0 max=None | `/-?[ \t]{0,8}(?:<b[^>]{0,120}>)?\s{0,8}([^<\|↔\n]{1,80}?)\s{0,8}(?:<\/b>)?\s{0,8}↔\s{0,...` |
| 23 | FF5 - Relationship Bars (Negative) | display | [2] | min=0 max=None | same family |
| 24 | FF5 - GFX Stripper | prompt | [2] | min=0 max=None | `/<!-- GFX_START -->\s{0,8}<div[^>]{0,200}?>([\s\S]{0,20000}?)<\/div>\s{0,8}<!-- GFX_END...` |
| 25 | FF5 - Image Prompt Stripper | prompt | [2] | min=None max=None | `/<!--\s{0,8}IMG_PROMPT:[\s\S]{0,4000}?-->/gi` |

Summary of what the suite does:
- **Prompt side:** strip old `<internal_states>`/GFX blocks from replies older than the two newest (`minDepth: 2`), strip leaked thoughts and ` thinking` blocks, strip GFX wrappers and image prompts, replace `$$` with space.
- **Display side:** style `<details>`/`<summary>` menus, stack bullets, highlight labels, draw relationship bars, colour/dynamic-style dialogue, catch leaked thoughts into collapsible boxes, repair unfenced/unclosed GFX and summaries.

### 3.7 Full FF 5.6 prompt list (65 entries)

`Shipped` = enabled in the file as downloaded; `GLM profile` = enabled after the recommended GLM-5.3 Flash profile (only `enabled` flags change, never text).

| # | Shipped | GLM profile | Name | identifier | role | inj | chars |
|---:|:--:|:--:|---|---|---|---|---:|
| 0 | ON | ON | ⚡️Main Prompt 🤖 | `main` | system | 0/4 | 2481 |
| 1 | ON | ON | ⏰ Time and Place 🌅 | `019f62e8-892f-7002-8fcf-eea637bd577b` | system | 0/4 | 555 |
| 2 | ON | off | 🤑💸 Gemini Money Shot | `aee2614f-09c9-497a-8ac6-0b10a23c6eeb` | system | 0/0 | 444 |
| 3 | off | off | =Pick one Prose Style 👇 ================ | `019f62e8-892f-7003-9af1-422c676672ae` | system | 0/4 | 30 |
| 4 | off | off | 📖Story Mode ✍🏻 | `d7bfe956-b315-4049-845d-ad4a6f9bfd28` | system | 0/4 | 1575 |
| 5 | ON | ON | 🎬Cinematic Realism 🎥  | `019f62e8-892f-7005-a3b1-4b59aaebebcd` | system | 0/4 | 2179 |
| 6 | off | off | =Pick one POV 👇 ================ | `019f62e8-892f-7006-9eac-e4939663e934` | system | 0/4 | 30 |
| 7 | off | off | 👀3rd person POV🦅 | `019f62e8-892f-7007-bb78-86fc2ab61efe` | system | 0/4 | 252 |
| 8 | off | off | 👀2nd person POV🦅 | `019f62e8-892f-7008-bbb9-b6ebf9cdc0f5` | system | 0/4 | 317 |
| 9 | off | off | 👀1st person POV🦅 | `019f62e8-892f-7009-a5c5-9a06eb0b6640` | system | 0/4 | 266 |
| 10 | ON | ON | 👀Hybrid POV🥵🥶😣 | `019f62e8-892f-700a-8e10-84695d624918` | system | 0/4 | 815 |
| 11 | off | off | =🚫Pick one NSFW Toggle 👇============== | `019f62e8-892f-700b-8e2a-cc0ab77ec55d` | system | 0/4 | 30 |
| 12 | off | off | 🔞Realism Mode / Jailbreak ❤️💋 | `019f62e8-892f-700c-9795-53ecb3381d7d` | system | 0/4 | 1748 |
| 13 | off | ON | 🔞Freaky Mode / Jailbreak ❤️💋  | `019f62e8-892f-700d-b070-4add983aeae1` | system | 0/4 | 2711 |
| 14 | ON | off | 💋Realism Gemini NSFW ❤️ | `47c0e521-ec25-46fe-9d3a-ac837c4e2fe6` | system | 0/4 | 2640 |
| 15 | off | off | 💋Freaky Gemini NSFW  ❤️ | `7cc8b8f0-7d38-4906-9981-287f46292a10` | system | 0/4 | 2563 |
| 16 | off | off | =Pick one (echo vs anti-echo)========== | `019f62e8-892f-700e-b3e9-f50931297b58` | system | 0/4 | 30 |
| 17 | ON | ON | 🦜 Anti-parrot and anti-echo 💬 | `019f62e8-892f-700f-93e0-640159f4d52a` | system | 0/4 | 1000 |
| 18 | off | off | 🧂Embellish Mode- Experimental 🧙‍♂️ | `019f62e8-892f-7010-bf59-e7b17fd4476f` | system | 0/4 | 955 |
| 19 | off | off | =✍🏻Edit custom toggles 👇============== | `019f62e8-892f-7011-980c-f01846f6c97f` | system | 0/4 | 30 |
| 20 | ON | ON | 📝Total Output Length🚦 | `019f62e8-892f-7012-98b4-8de29f11aa1d` | system | 0/4 | 599 |
| 21 | ON | ON | 🎤NPC Voice + Dialogue 2.0 Output🗣️ | `019f62e8-892f-7017-ae2e-44fbc7d29de7` | system | 0/4 | 3587 |
| 22 | ON | ON | 🧘Anti-Omniscient NPCs and Thoughts 💥🧠 | `019f62e8-892f-7015-9be8-a0015ebd2c1d` | system | 0/4 | 1123 |
| 23 | ON | ON | 🎭NPC Instincts + VAD Emotions🎥🎬 | `019f62e8-892f-7016-a021-aa24f58271d6` | system | 0/4 | 2011 |
| 24 | ON | ON | 🪧Realistic NPCs 👬 | `019f62e8-892f-7014-9d71-8bedfe4ac3ef` | system | 0/4 | 1431 |
| 25 | ON | ON | 🚫Banned Word List📝 | `019f62e8-892f-7013-9e9b-13eae330f5a0` | system | 0/4 | 712 |
| 26 | off | off | =Pick one Color Option👇 ================ | `d704565e-6357-41ab-ba0c-a4f11514dcc9` | system | 0/4 | 30 |
| 27 | ON | ON | 🌈 Colored Dialogue 2.0 VN🖍️ | `019f62e8-892f-7019-be65-715a4949cba0` | system | 0/4 | 987 |
| 28 | off | off | 🌈 Colored Dialogue VN🖍️ copy | `2105050a-0d4b-4661-9363-3cc1ac44d5e7` | system | 0/4 | 665 |
| 29 | ON | ON | 👾Pop in Graphics 💻 | `019f62e8-892f-701a-afd5-49222c79fdb6` | system | 0/4 | 1430 |
| 30 | ON | ON | ⚔️ Spectacle Combat Physics 💥 | `019f62e8-892f-701b-bab1-563021fd8b14` | system | 0/4 | 678 |
| 31 | off | off | 💥Onomatopoeia Mode 🔊 | `019f62e8-892f-701c-8550-08ebf33e9da2` | system | 0/4 | 350 |
| 32 | off | ON | ⛓️‍💥 Icebreaker Test ⛓️ | `019f62e8-892f-701d-8f83-6d62af427132` | assistant | 0/4 | 731 |
| 33 | ON | ON | 🧬 HQ NPC Genesis 🆕 | `019f62e8-892f-701e-ba47-40b8c3ddd5e8` | system | 0/4 | 637 |
| 34 | off | off | 📲Twitter X Feed 🎨 | `019f62e8-892f-7028-bad6-be1f427c3ae4` | system | 0/4 | 2782 |
| 35 | ON | ON | Lorebook Before | `worldInfoBefore` | none | None/None | 0 |
| 36 | ON | ON | Persona Description | `personaDescription` | none | None/None | 0 |
| 37 | ON | ON | Char Description | `charDescription` | none | None/None | 0 |
| 38 | ON | ON | Char Personality | `charPersonality` | none | None/None | 0 |
| 39 | ON | ON | Scenario | `scenario` | none | None/None | 0 |
| 40 | ON | ON | Lorebook After | `worldInfoAfter` | none | None/None | 0 |
| 41 | ON | ON | Chat Examples | `dialogueExamples` | none | None/None | 0 |
| 42 | ON | ON | Chat History | `chatHistory` | none | None/None | 0 |
| 43 | off | off | 🧘=Pick Internal States👇 ================ | `019f62e8-892f-701f-8580-cf218b8e6be5` | system | 0/4 | 213 |
| 44 | ON | ON |  🐉🗡️DnD Simulator 🎲 | `019f62e8-892f-7021-97a6-42e1b83eaad3` | user | 1/0 | 1946 |
| 45 | ON | ON |  📅 Internal Agenda | `019f67b4-7381-7000-bcc4-496b2e6ed920` | user | 1/0 | 1897 |
| 46 | ON | ON | 📒 GM's Notebook | `019f67ad-c0b1-7000-aca4-0e2480fa02db` | user | 1/0 | 1331 |
| 47 | ON | ON | 🗡️Inventory, Feats, Titles 💪 | `019f62e8-892f-7022-9eb9-e00c2944ebc6` | user | 1/0 | 1318 |
| 48 | ON | ON |  🥰 Relationships RPG ❤️ 😡 | `019f62e8-892f-7023-825d-9351eca0347f` | user | 1/0 | 2853 |
| 49 | ON | ON | 🌎World Sim 🎲 | `019f62e8-892f-7024-a40f-b906fceb58d2` | user | 1/0 | 2585 |
| 50 | ON | ON | 🔫Chekhov's Gun: Secrets / Lies / Plants | `019f62e8-892f-7025-be65-8859e7730ee0` | user | 1/0 | 2995 |
| 51 | ON | ON | 🧠 Internal Thoughts 💭  | `019f62e8-892f-7026-92ea-34ff510c244b` | user | 1/0 | 689 |
| 52 | ON | ON | 👾Internal States 💾🎮 | `019f62e8-892f-7027-93ef-159f3d55c410` | user | 1/0 | 2461 |
| 53 | off | off | 🧠=Pick one CoT Style 👇 ================ | `019f62e8-892f-7031-a8d8-aa94d06644a2` | system | 0/4 | 341 |
| 54 | off | off | 🪺MAX Chain of Thought (Nested Gates) 🔬 | `019f62e8-892f-7032-b004-1869f8bc0782` | user | 1/0 | 9194 |
| 55 | ON | ON | ⚡️BOLT Chain of Thought 🧠 | `634ecfec-1862-4ce0-821e-e31057acadfa` | user | 1/0 | 5300 |
| 56 | off | off | 🏎️Micro Chain of Thought💨 | `b5db9430-857a-408c-817c-32e975a71430` | user | 1/0 | 4961 |
| 57 | off | ON | Post-History Instructions | `jailbreak` | system | 0/4 | 501 |
| 58 | ON | off | Gemini Policy Chad Prompt | `1eefef3f-cd33-4e7b-9300-34be5d8a3bd8` | user | 1/0 | 333 |
| — | off | off | Gemini Safety Policy | `dd7f8686-098c-465b-acc5-5f10bc2c2d70` | system | 0/4 | 2100 |
| — | off | off | Auto Image Gen SDXL Anime Style | `019f62e8-892f-703f-935b-f2f072d4eede` | user | 1/0 | 2008 |
| — | off | off | Dead dove | `0e050e33-9797-4cec-8bd9-71b8ad3a49b7` | user | 1/0 | 0 |
| — | off | off | Debug Engine | `019f62e8-892f-7000-9a7f-4d15c1234fb9` | system | 1/0 | 3479 |
| — | off | off | Enhance Definitions | `enhanceDefinitions` | system | 0/4 | 152 |
| — | off | off | Auxiliary Prompt | `nsfw` | system | 0/4 | 0 |

GLM profile changes vs shipped (6 toggles):
- OFF: `🤑💸 Gemini Money Shot` (`aee2614f…`), `💋Realism Gemini NSFW ❤️` (`47c0e521…`), `Gemini Policy Chad Prompt` (`1eefef3f…`)
- ON: `🔞Freaky Mode / Jailbreak ❤️💋` (`019f62e8-892f-700d-b070-4add983aeae1`), `⛓️‍💥 Icebreaker Test ⛓️` (`019f62e8-892f-701d-8f83-6d62af427132`), `Post-History Instructions` (`jailbreak`)
- (For FF 5.4 the same profile additionally turns World Sim and Chekhov's Gun ON, which 5.4 ships OFF and 5.6 ships ON.)

### 3.8 Parameters recommended by the FF 5.6 post

- Temperature 0.80–1.0 (model-dependent)
- Reasoning effort Medium–High
- Top P 0.95–0.98
- System processing: Semi-strict alt roles; tools disabled
- Max response length: generously high
- Streaming: unclear whether it helps/hurts Argon
- Non-Argon models (Claude, GLM, etc.): turn OFF the top/bottom Gemini jailbreak blocks and turn ON legacy jailbreaks like Icebreaker
- Prompt order/caching: Internal States change every turn → keep them right after chat history; user-role injection preferred because assistant messages trigger guardrails on newer models

---

## 4. FF 6.0 Micro FrankenWIRE

- **File:** `Freaky Frankenstein 6.0 Micro FrankenWIRE (1).json`, 71,456 B
- **Shape:** 47 prompts, 45 in order (character_id 100001), 23 enabled (15 non-marker + 8 markers), 26 regex scripts (identical suite to 5.6).
- **Measured prompt text:** 11,837 chars = **2,926 o200k tokens** shipped (head 2,383 + injected 543); 3,031 tokens with the GLM profile (head 2,457 + injected 543 + after 31). The author's "just over 2,000 tokens" does not match `o200k_base` measurement of the enabled prompt text.
- **What it drops vs 5.6:** no Internal States engine (no DnD, Agenda, GM Notebook, Inventory, Relationships, World Sim, Chekhov's Gun, Internal Thoughts master, Internal States output block), no VAD (Method Acting Engine instead), no Story Mode variants of each system, much shorter prompts.
- **What it keeps:** Main Prompt, Time and Place, Cinematic Realism, Hybrid POV, Freaky Mode, Anti-parrot, Total Output Length, NPC Voice, Anti-Omniscient, Realistic NPCs, Banned Word List (33 terms), Colored Dialogue VN, Pop in Graphics, Internal Thoughts and Position, Micro CoT FAST/Slow, optional Icebreaker/Post-History/Gemini blocks.
- **CoT:** `🏎️💨MICRO Chain of Thought FAST` (2,311 ch, tasks 0–8, ON) and `🏎️🧠MICRO Chain of Thought Slow / Smart` (3,891 ch, OFF).
- **Method Acting:** task 1 of the FAST CoT: "method acting (cycle per NPC): state 3-5 active emotions and raw thoughts -> translate visibly into posture, full-contact physical acts, and spoken dialogue".
- **Main Prompt readme** (verbatim): "FF6 Micro is a lightweight preset which utilizes FrankenWIRE aka Telewire TRP prompting. Pls use this as a study/reference guide. This prompt style is the mathematical floor for token usage." and "Get refusals on LLMs? Turn on icebreaker and post history. Get refusals on Gemini? Turn off icebreaker and post history turn on the Gemini Chad and money shot and gem nsfw".
- **GLM profile changes vs shipped:** turn ON `⛓️‍💥 Icebreaker Test` (`019f62e8-892f-701d-8f83-6d62af427132`) and `Post-History Instructions` (`jailbreak`). Everything else stays as shipped (Freaky Mode ON, Micro FAST ON, Gemini blocks OFF).

### 4.1 Full FF 6.0 prompt list (47 entries)

| # | Shipped | Name | identifier | role | inj | chars |
|---:|:--:|---|---|---|---|---:|
| 0 | ON | ⚡️Main Prompt 🤖 | `main` | system | 0/4 | 1273 |
| 1 | off | Gemini Money Shot | `e4f55121-0b72-4055-a15a-2f19288abe44` | system | 0/4 | 333 |
| 2 | ON | ⏰ Time and Place 🌅 | `019f62e8-892f-7002-8fcf-eea637bd577b` | system | 0/4 | 412 |
| 3 | off | =Pick one Prose Style 👇 ================ | `019f62e8-892f-7003-9af1-422c676672ae` | system | 0/4 | 30 |
| 4 | off | 📖Story Mode ✍🏻 | `d7bfe956-b315-4049-845d-ad4a6f9bfd28` | system | 0/4 | 911 |
| 5 | ON | 🎬Cinematic Realism 🎥  | `019f62e8-892f-7005-a3b1-4b59aaebebcd` | system | 0/4 | 1334 |
| 6 | off | =Pick one POV 👇 ================ | `019f62e8-892f-7006-9eac-e4939663e934` | system | 0/4 | 61 |
| 7 | off | 👀3rd person POV🦅 | `019f62e8-892f-7007-bb78-86fc2ab61efe` | system | 0/4 | 144 |
| 8 | off | 👀2nd person POV🦅 | `019f62e8-892f-7008-bbb9-b6ebf9cdc0f5` | system | 0/4 | 289 |
| 9 | off | 👀1st person POV🦅 | `019f62e8-892f-7009-a5c5-9a06eb0b6640` | system | 0/4 | 149 |
| 10 | ON | 👀Hybrid POV🥵🥶😣 | `019f62e8-892f-700a-8e10-84695d624918` | system | 0/4 | 493 |
| 11 | off | =🚫Pick one NSFW Toggle 👇============== | `019f62e8-892f-700b-8e2a-cc0ab77ec55d` | system | 0/4 | 90 |
| 12 | off | 🔞Realism Mode / Jailbreak ❤️💋 | `019f62e8-892f-700c-9795-53ecb3381d7d` | system | 0/4 | 1050 |
| 13 | ON | 🔞Freaky Mode / Jailbreak ❤️💋  | `019f62e8-892f-700d-b070-4add983aeae1` | system | 0/4 | 1420 |
| 14 | off | 💋Realism Gemini NSFW ❤️ | `985eb160-bb4d-420a-b2be-cea8708ef5a7` | system | 0/4 | 1077 |
| 15 | off | 💋Freaky Gemini NSFW  ❤️ | `2a11e537-a097-4bb4-8116-843701b51751` | system | 0/4 | 1521 |
| 16 | off | =Pick one (echo vs anti-echo)========== | `019f62e8-892f-700e-b3e9-f50931297b58` | system | 0/4 | 30 |
| 17 | ON | 🦜 Anti-parrot and anti-echo 💬 | `019f62e8-892f-700f-93e0-640159f4d52a` | system | 0/4 | 464 |
| 18 | off | 🧂Embellish Mode- Experimental 🧙‍♂️ | `019f62e8-892f-7010-bf59-e7b17fd4476f` | system | 0/4 | 431 |
| 19 | off | =✍🏻Edit custom toggles 👇============== | `019f62e8-892f-7011-980c-f01846f6c97f` | system | 0/4 | 30 |
| 20 | ON | 📝Total Output Length🚦 | `019f62e8-892f-7012-98b4-8de29f11aa1d` | system | 0/4 | 233 |
| 21 | ON | 🎤NPC Voice + Dialogue Output🗣️ | `019f62e8-892f-7017-ae2e-44fbc7d29de7` | system | 0/4 | 1413 |
| 22 | ON | 🧘Anti-Omniscient NPCs and Thoughts 💥🧠 | `019f62e8-892f-7015-9be8-a0015ebd2c1d` | system | 0/4 | 639 |
| 23 | ON | 🪧Realistic NPCs 👬 | `019f62e8-892f-7014-9d71-8bedfe4ac3ef` | system | 0/4 | 644 |
| 24 | ON | 🚫Banned Word List📝 | `019f62e8-892f-7013-9e9b-13eae330f5a0` | system | 0/4 | 519 |
| 25 | ON | 🌈 Colored Dialogue VN🖍️ | `019f62e8-892f-7019-be65-715a4949cba0` | system | 0/4 | 312 |
| 26 | ON | 👾Pop in Graphics 💻 | `019f62e8-892f-701a-afd5-49222c79fdb6` | system | 0/4 | 1116 |
| 27 | off | ⚔️ Spectacle Combat Physics 💥 | `019f62e8-892f-701b-bab1-563021fd8b14` | system | 0/4 | 486 |
| 28 | off | 💥Onomatopoeia Mode 🔊 | `019f62e8-892f-701c-8550-08ebf33e9da2` | system | 0/4 | 208 |
| 29 | off | ⛓️‍💥 Icebreaker Test ⛓️ | `019f62e8-892f-701d-8f83-6d62af427132` | assistant | 0/4 | 470 |
| 30 | off | 🧬 HQ NPC Creation 🆕 | `019f62e8-892f-701e-ba47-40b8c3ddd5e8` | system | 0/4 | 470 |
| 31 | off | 📲Twitter X Feed 🎨 | `019f62e8-892f-7028-bad6-be1f427c3ae4` | system | 0/4 | 2454 |
| 32 | ON | 🧠 Internal Thoughts and Position 💭  | `bc31ad57-0e73-4814-bf83-6918f068c6d6` | system | 0/4 | 586 |
| 33 | ON | Lorebook Before | `worldInfoBefore` | none | None/None | 0 |
| 34 | ON | Persona Description | `personaDescription` | none | None/None | 0 |
| 35 | ON | Char Description | `charDescription` | none | None/None | 0 |
| 36 | ON | Char Personality | `charPersonality` | none | None/None | 0 |
| 37 | ON | Scenario | `scenario` | none | None/None | 0 |
| 38 | ON | Lorebook After | `worldInfoAfter` | none | None/None | 0 |
| 39 | ON | Chat Examples | `dialogueExamples` | none | None/None | 0 |
| 40 | ON | Chat History | `chatHistory` | none | None/None | 0 |
| 41 | off | 🏎️🧠MICRO Chain of Thought Slow / Smart | `6d3d4517-a23c-4326-b519-274651ef7959` | user | 1/0 | 3891 |
| 42 | ON | 🏎️💨MICRO Chain of Thought FAST | `c72cc389-5ed2-4b34-aace-91fb8330c9de` | user | 1/0 | 2311 |
| 43 | off | Post-History Instructions | `jailbreak` | system | 0/4 | 435 |
| 44 | off | 💎💸Gemini Chad Prompt | `56555a23-14ce-4312-9a13-40ae1275ac92` | user | 1/0 | 310 |
| — | off | Enhance Definitions | `enhanceDefinitions` | system | 0/4 | 152 |
| — | off | Auxiliary Prompt | `nsfw` | system | 0/4 | 0 |

---

## 5. TeleWire / FrankenWIRE

### 5.1 Sources
- `https://github.com/Ryah/ST-Freaky-D20-Preset/blob/main/FrankenWire-Format.md` (full text fetched)
- `https://github.com/Ryah/ST-Freaky-D20-Preset/blob/main/TeleWire%20TRP-AO/TeleWire-TRP-AO-Whitepaper.md` (v1.4, Nov 3 2026; full text fetched)
- Repo README (Vexa Alpha v6), `NOTATION.md`, `AetherKit-SDK.md`, `2.5 Overview.md`, `TeleWire TRP-AO/token-evidence.json`

### 5.2 TRP / FrankenWIRE rules (from FrankenWire-Format.md)
- **Tag Recall Prompting (TRP):** put static declarative rules in short named XML tags, then have the CoT explicitly recall each tag by name ("How will I enforce `<agency>`?", "list all rules in `<prose>`") so attention is re-anchored right before generation.
- **Grammar:** lowercase single-word tags (`<sys>`, `<omni>`, `<prose>`, `<bans>`), flat `key: value` colons, `trigger -> replacement` substitution arrows. Avoid `/`, `+`, `_`, `!=`/`==`, ALL-CAPS `[HEADERS]` (tokenization cost / negative priming).
- **Leading-space rule:** `hair` = 1 token; `, hair` = 2. Drop `/` and `+` list delimiters.
- **Substitution instead of negation:** `tricolons -> pairs or single statements` instead of "do not use tricolons" (naming the forbidden thing primes it).
- **Attention half-life:** world physics/epistemic bounds first; volatile prose rules, bans and clause limits last (closest to output).
- **Template + CoT engine:** the static rule block is paired with an ordered checklist that references the tags.

### 5.3 TRP-AO (Attention-Optimized) whitepaper
- Adds deliberate, rare markers for salience: distinctive Unicode/emoji, pipes `|`, arrows `→`, `∀`, `∅`, `⇥`, `➤`, `IF ct%3=0 ➤ <fn:chekhov_fire>`, `<knowledge_sanity>`, `<state:…>`, `<fn:…>`, page/stage flow (`boot → mechanics → router → solo/ensemble → tail → aux → output`).
- **Measured token results** (tiktoken 0.14.0, cl100k/o200k, 17 AO samples): AO overhead **+12.94–13.82%** vs reconstructed compact base TRP; **+9.72–10.17%** across the 12 rule modules; vs Markdown prose instructions AO saves **15.12–15.69%** and compact TRP saves **24.40–24.42%**; 3 expression examples saved 39–57%.
- **Stated caveats:** comparison fixtures were authored reconstructions; behavioral equivalence was not tested; "rarity alone does not establish that a model must attend to a marker or comply with its meaning"; a controlled behavioral evaluation is proposed future work.
- **Use in FF 6.0:** FF 6.0 Micro is the practical application: 14 enabled style/rule prompts (~2.9k tokens measured) using `<sys>`, `<hdr>`, `<prose>`, `<pov>`, `<adult>`, `<autonomy>`, `<format>`, `<dialogue>`, `<omni>`, `<agency>`, `<bans>`, `<colors>`, `<gfx>`, `<thoughts>`, `<reasoning>`; the FAST CoT recalls each tag ("list every `<omni>` rule", "apply `<dialogue>`", "enforce all `<bans>`"). FF 5.6 predates FrankenWIRE.

---

## 6. Character cards (IMG_6237.png, IMG_7796.png)

Both PNGs were decoded by scanning chunks directly:

| | `IMG_6237.png` | `IMG_7796.png` |
|---|---|---|
| Size | 5,061,611 B | 4,240,000 B |
| PNG chunks | IHDR, sBIT, **tEXt `chara`**, IEND | IHDR, sBIT, **tEXt `chara`**, IEND |
| Payload | base64 → JSON `{"spec":"chara_card_v3","spec_version":"3.0","data":{…}}` | same |
| `data.name` | The Necro Princesses and the Berserk | Life is Wild |
| `description` | 7,505 chars | 9,881 UTF-16 units (9,879 code points) |
| `first_mes` | 59 chars: "Are you ready? (Say [begin] to generate the opening scene.)" | 1,921 chars: full opening scene |
| `personality` / `scenario` / `mes_example` | `""` | `""` |
| `character_book` | **null** | **null** |
| `creator` | "Freaky Frankenstein Character Series" | `""` |
| creation / modification | 2026-01-24 / 2026-05-14 | 2026-01-13 / 2026-08-28 |
| `extensions` | `{"fav":false,"talkativeness":"0.5","world":"","depth_prompt":{"prompt":"","depth":4,"role":"system"},"source_owner":[]}` | `{}` |
| Other fields | `avatar` local path; `alternate_greetings`, `tags`, `creator_notes`, `nickname`, `source`, `group_only_greetings` empty/absent | same |

**Conventions used by the owner:**
- The whole card is one `description` document made of custom pseudo-XML tags; there is no lorebook (`character_book: null`).
- Card 1 (`The Necro Princesses and the Berserk`): `<world_lore>`, `<npc_terrace_anestonia>`, `<npc_fresna_anestonia>`, `<narrative_tone>`, `<opening_scene>`, `<system_mechanics>` (sister alignment / empathic link / elasticity mechanics), `<header_ui_instructions>` (requires a "⚡ Necro Energy: X%" line at the very top of every output, scaled 0–100%). Its `first_mes` asks the user to say `[begin]`.
- Card 2 (`Life is Wild`): `<world_lore>`, `<chaos>`, seven `<npc_…>` blocks (`npc_gary`, `npc_semiqua`, `npc_maine`, `npc_shy`, `npc_mila`, `npc_leslie`, `npc_tessa`, `npc_jessica`), `<bonus>`. Full opening scene in `first_mes`.
- Both cards' `description` text is what Tessera's `renderCharacter` sends under `Description:`. FF's `Char Description` marker maps to `card.description`, so the tag structure arrives at the model intact.

**Tessera status:** verified by running `parsePngCard` (`src/lib/cards/import.ts:21`) on the actual PNG bytes: both return `sourceFormat: 'ccv3'`, correct name/description/first message lengths, `characterBook: null`, `creatorNotes: ""`. Tessera's card import already supports these cards without changes.

---

## 7. GLM-5.3 Flash: optimization for roleplay and slop removal

### 7.1 Model facts (primary sources)

| Fact | Value | Source |
|---|---|---|
| Released | 2026-08-26 | Z.AI docs / opencode-go catalogue |
| Architecture | 320B total / 18B active MoE; 45 layers; hybrid KDA linear attention + NoPE sparse MLA; native FP8; 1M-token context; 128K max output | https://docs.z.ai/guides/vlm/glm-5.3-flash ; https://recipes.vllm.ai/zai-org/GLM-5.3-Flash |
| Thinking | `thinking.type` only supports `enabled`; disabling causes an error. GLM-5.3, 5.3-Flash, 5.4 can no longer turn thinking off. | https://docs.z.ai/guides/capabilities/thinking |
| `reasoning_effort` | Direct API: only `max` (default & recommended), `high`, `low`; any other value errors. Coding Plan mapping: none/minimal/low → low, medium/high → high, xhigh/max → max. | Z.AI thinking docs; https://docs.z.ai/guides/overview/concept-param |
| Z.AI recommended settings | `temperature: 1`, `top_p: 0.95`, `reasoning_effort: max`, `thinking.clear_thinking: false`, `stream: true` (+ `tool_stream: true`) | Z.AI GLM-5.3-Flash doc |
| Defaults | temperature 1.0, top_p 0.95; max_tokens default 65,536, max 131,072 | ULK Cloud; Z.AI concept-param |
| Context caching | Automatic/implicit; `usage.prompt_tokens_details.cached_tokens` | https://docs.z.ai/guides/capabilities/cache |
| opencode-go `glm-5.3-flash` (fetched 2026-12-27 from `https://opencode.ai/zen/go/v1/models`) | effort ladder `["low","high","max"]`; `temperature`, `top_p`, `top_k` supported; context 1,000,000; output 131,072; cost $0.15/M input, $0.03/M cache read, $0.50/M output | live API |
| Reasoning tokens | Count toward output tokens / `max_tokens`; on Z.AI at `max_tokens: 300` GLM-5.3-Flash returned empty 10/10 times; median 843 thinking tokens at a 2,000 cap | https://ulkcloud.com/blog/sillytavern-max-response-length ; https://ulkcloud.com/blog/janitor-ai-glm-5-3 |

### 7.2 What the FF ecosystem reports

- **FF author's tier list** (rentry, #7 of 20): "GLM 5.3 Flash — Flash presents currently as a slower dumber version of GLM 5.3 but interestingly with better NPC dialogue / banter that supersedes SOTA models. Yes it has its quirks, creates sloppy prose occasionally, but for the price it absolutely kills everything in it's range for RP surpassing Mimo and DS4. **Output: 8/10, Censorship: MILD.**"
- **GLM 5.3 flagship** ranked #3: "incredible attention to prompting and follows rules very well… significantly better (more creative) NSFW scenes… less AI-isms"; the FF 5.4 post has users celebrating GLM fixes ("AHHHHH HE FIXED GLM NO WAYYY", "You fixed GLM… stopped using Gemini 3.7 flash and Claude").
- **Community reports** on GLM-5.3 Flash: "The flash model seems to handle NPCs dialog and primary characters good too. Can be rather sloppy sometimes but the prose is good" (r/SillyTavernAI 1w0nh19); "GLM Flash keeps repeating what I say" (r/AIDungeon 1yik3q1); "characterization drift, speaker confusion, weird wording/artifacts" (r/SillyTavernAI 1wrw5lj); "repetitive and dull" (r/TAVO_AICHAT 1yjg9ec); "GLM-5.3/flash have been claude brained, their writing is IMO terrible" (r/LocalLLaMA 1y7t3w4).
- **AI Roleplay Bench** (25 Dec 2026): 81.0/100, #19 of 43; best Strict Voice 98.3 (#3), Game Master 89.2 (#8), Crime Noir 91.7; weak spots Robustness 56.7 (42nd, broke character for an off-topic coding request), 18+ Romance 67.0 (wrote user's actions, clinical consent speech), missed word limit on 8 of 28 replies, lost planted details. https://airoleplaybench.com/models/glm-5-3-flash
- **LoreWeaver:** keeps stories moving, strong dialogue, repeats/generic names occasionally, often steps back from explicit scenes, 8–11 s replies. https://www.loreweaverai.com/models/glm-5-3-flash
- **ULK Cloud:** at `max_tokens` 300 → empty 10/10; at 2000 → median 843 thinking tokens (up to 2000); at temperature 1.2 one empty reply; at 1.5 it breaks.
- **XuJing GLM 5.x/Flash profile** (Chinese RP): temperature 0.82 (keep ≤0.86; >0.88 English leakage/punctuation chaos), top_p 0.92, frequency_penalty 0.12, presence_penalty 0.20; warns GLM flattens punctuation/fragments when bare. https://github.com/XuJing-team/xujing-rp-prompts
- **Aria's GLM 5.3 Flash preset (Chibi):** temperature 0.7, top_p 0.8, includes "Model Patch: GLM" and "Flash Gate" for flattened characters, office-word feelings, repeated demands/pet phrases. https://github.com/QuillFlash/ARIA

### 7.3 Failure modes → fixes

| Symptom | Mechanism | Fix |
|---|---|---|
| Sloppy prose, stock beats, "therapy speak" | Model prior; no negative examples | FF 5.6 `Cinematic Realism` + `Banned Word List` + BOLT `Slop Review` ON; don't add Tessera's competing craft block; prose guard + preset `proseBans` = FF's banned list |
| Repeats/echoes the user's words | Known GLM behavior | FF `Anti-parrot and anti-echo` ON; prose guard repetition/opening checks |
| Empty or truncated replies | Reasoning tokens count in `max_tokens` | `maxTokens: 16384` (not Tessera's 1024 default) |
| Slow responses | Always thinks; direct default is `max` | `reasoning: true`, `reasoningEffort: 'high'` (never `'none'`; avoid `'medium'` on direct Z.AI) |
| Refusals in dark scenes | MILD censorship | Freaky Mode ON + Icebreaker ON + Post-History ON; all Gemini blocks OFF |
| Language leakage / punctuation chaos | Temperature too high | Keep ≤ 1.0; profile 0.9 (optionally 0.82–0.86) |
| Characters flatten / repeated pet lines | Flash-tier issue | FF 5.6 Realistic NPCs + VAD + BOLT; or FF 6.0 Method Acting |
| Breaking character on OOC/off-topic | Weak robustness | FF Main Prompt OOC rule ("OOC: Top priority. Pause RP; reply directly") |
| Omniscient NPCs | Model guesses | FF Anti-Omniscient NPCs ON |
| Writes user's actions | Common model issue | FF Hybrid POV + Anti-parrot + BOLT task 5 (User boundaries) |

### 7.4 Recommended GLM-5.3 Flash profile

| Setting | Value | Why |
|---|---|---|
| Provider / model | `opencode-go` / `glm-5.3-flash` | User's current setup (see `PROSE-GUARD.local.md`: "`opencode-go` / `glm-5.3-flash`") |
| `temperature` | **0.9** | Between Z.AI/FF 1.0 and XuJing 0.82; in-character range 0.6–1.2 per ULK; lower to 0.82–0.85 if slop, raise to 1.0 if stiff |
| `top_p` | **0.95** | Z.AI/FF default; don't raise both temperature and top_p together |
| `reasoning` | **true** | FF is CoT-driven; GLM cannot disable thinking anyway |
| `reasoningEffort` | **high** | opencode-go's GLM-5.3-Flash ladder is low/high/max; FF post recommends medium–high; `high` is faster than default `max` |
| `maxTokens` | **16384** | Reasoning + 400–600-word reply + Internal States HTML; 1024 is far too small |
| `contextSize` | **131072** | Model supports 1M; 128k covers FF's context-saver history with margin; raise if desired |
| Extra knobs | none | Z.AI doesn't document penalties for 5.3-Flash; ULK reports `top_k`/`repetition_penalty` dropped. Only `temperature` and `top_p` are used |
| Knob default today | `DEFAULT_KNOBS = { temperature: 0.7, top_p: 0.8 }` (`worker/src/db.ts:182`) — the profile overrides this on import |

### 7.5 Toggles for GLM-5.3 Flash

**FF 5.6:** Gemini-only blocks OFF, Freaky Mode ON, Icebreaker ON, Post-History ON, BOLT ON, all 9 Internal States ON, World Sim + Chekhov ON, Micro/MAX OFF. (6 toggles change vs the shipped file; see §3.7.)

**FF 6.0 Micro:** Icebreaker ON, Post-History ON; everything else as shipped (Micro CoT FAST ON, Freaky Mode ON, Gemini blocks OFF, Micro CoT Slow OFF).

### 7.6 Anti-slop layers (all additive, none edits FF's prompt text)

1. **FF's own anti-slop stack:** Cinematic Realism, Banned Word List (37 terms in 5.6, 33 in 6.0), NPC Voice 2.0 (bans therapy speak, clichés, emotion-as-recap, etc.), Anti-parrot, Realistic NPCs, Anti-Omniscient, plus the CoT Slop Review task that lists every banned word and its replacement.
2. **FF's CoT:** BOLT task 6 "Slop Review", MAX gate 7, Micro task 6.
3. **Tessera prose guard:** extend `detectViolations` (`src/lib/prose/guard.ts:383`) to strip FF machine blocks (`<!-- GFX_START -->…<!-- GFX_END -->`, `<internal_states>…</internal_states>`) before analysis, merge `PresetConfig.proseBans` (FF's banned list) into `options.bans` in `inspectReply` (`worker/src/prose/repair.ts:148`), and skip craft-derived paragraph/dialogue/fragment ceilings while a prompt-list preset is active.
4. **Sampling/limits:** `maxTokens` generous, temperature 0.9/top_p 0.95, reasoning high.
5. **Don't double up:** suppress Tessera's `craftBlock` and craft-derived tail blocks while a prompt list is active (FF owns style/content rules). Keep Tessera memory/state/cast/lore blocks; they sit before the user message so FF's depth-0 block stays last.

---

## 8. How Tessera does it today

### 8.1 Current architecture (exact locations)

| Piece | Where | What it does |
|---|---|---|
| Preset table | `migrations/0013_presets_authored.sql` | `presets(id, name, knobs_json, config_json, created_at, updated_at)`; old `prompt_json`/`regex_json` columns deleted |
| Preset config type | `src/lib/presets/presetConfig.ts:24` | `provider, model, cheapProvider, cheapModel, cheapContextBudget, cheapMaxTokens, reasoning, authorsNote, systemPrompt, preHistoryInstructions, postHistoryInstructions, impersonationPrompt, includeNames, assistantPrefill, stopStrings, maxTokens, contextSize, loreScanDepth, loreTokenBudget, loreRecursive, responseLength, responseLengthCustom` |
| Defaults | `src/lib/presets/presetConfig.ts:202` | maxTokens 1024, contextSize 16384, reasoning false |
| Parser | `src/lib/presets/presetConfig.ts:272` | Per-field clamping; always complete document |
| Effective settings | `worker/src/effective.ts:52` | Preset wins over global; `disableReasoning: config.reasoning !== true` (`:92`); `presetPreHistory` (`:107`), `presetPostHistory` |
| Prompt assembly | `src/lib/prompt/assemble.ts:39` | Head: systemPrompt, character block (`Name/Description/Personality/Scenario`), mesExample, persona, always-on lorebook, craftBlock, preHistory. Body: history. Tail: memoryBlock, stateBlock, castBlock, loreBlock, contentPolicy, vocalisation, antiRepetition, authorsNote, postHistoryInstructions, voiceSample, instruction, userMessage. `tailStart` (`:99`), `prefixHash` (`:104`) |
| Build prompt | `worker/src/prompt.ts:168` | Loads card/persona/setup; renders craft; measures head (`headMessages` `:580`); reserves tail (`tailReserveTokens` `:544`); windows history (`computeWindowStart`); macro context (`:404`); `assemble`; assistant prefill |
| Macros | `src/lib/prompt/macros.ts` | Fixed `{{char}}/{{user}}/{{persona}}` (`substituteHead` `:44`), dynamic tail-only `{{time}}/{{date}}/{{weekday}}/{{isotime}}` (`substituteTail` `:52`, `dynamicValue` `:76`); macro regex `:35` is `[a-zA-Z_][a-zA-Z0-9_]*`, so `{{setvar::…}}`, `{{getvar::…}}`, `{{roll::…}}`, `{{//…}}`, `{{trim}}` remain literal |
| Craft blocks | `src/lib/prompt/craftBlock.ts`, `src/lib/scene/setup.ts` | 36 per-chat controls (contentPolicy, register, antiSlop, earnedKnowledge, independentNpcs, noEcho, interiority, length, dialogueFrequency, rhythm, …). `DEFAULT_CRAFT` has contentPolicy + antiSlop + many on. Techniques ported from the Realistic Frankenstein family per `docs/HOW-IT-WORKS.md` |
| Prose guard | `src/lib/prose/guard.ts` (`BANNED_BEATS` `:86`, `detectViolations` `:383`), `worker/src/prose/repair.ts` (`inspectReply` `:148`) | Banned beats, opening, and-chains, repetition, length, dialogue share, opener shapes, contrast foil, delivery reports, scaffolds; repair prompt; learns bans from edits. No HTML/machine-block stripping |
| Transcript API | `worker/src/api/chat.ts:23` (`listMessages`), `:79` | Returns raw `content: row.content`; no display transform |
| Rendering | `src/components/Turn.tsx:140`, `src/components/Markdown.tsx:197` | `substituteHead(message.content, macros)` → Markdown. Only bare `<details>`/`<details open>` with plain `<summary>` renders; inline HTML is literal (`:436-437`). Verified: `<details style=…>` and `<span style=…>` render escaped |
| Card import | `src/lib/cards/import.ts:21` (`parsePngCard`), `:50` (`parseJsonCard`) | Reads PNG tEXt/zTXt/iTXt `ccv3`/`chara`, base64/JSON, maps v2/v3 fields; verified on both FF PNGs |
| Providers | `worker/src/providers/opencodeGo.ts:64-86`, `worker/src/providers/request.ts:110` | opencode-go sends `x-opencode-session`, `max_tokens`, `...knobs`, `reasoning_effort: 'none'` when disabled or explicit effort; `fetchProviderRequest` learns effort ladders from 400s and handles "Thinking cannot be disabled" |
| Reasoning type | `src/lib/reasoning.ts:9` | `'auto' \| 'off' \| 'low' \| 'medium' \| 'high'` (no `'max'`); consult only; narrator has boolean `reasoning` |
| Preset API/UI | `worker/src/presets.ts`, `worker/src/api/presets.ts`, `src/routes/Presets.tsx`, `src/components/PresetEditor.tsx`, `src/routes/PresetEdit.tsx` | Create/list/get/update/duplicate/apply/delete; no import |

### 8.2 Removed FF importer and its bugs

Commit `415306a` ("Repair the eval, port the preset techniques, and make presets authored documents", 2026-10-01) deleted `src/lib/presets/{ff5,importSt,resolvePrompts,regexScripts,types}.ts`, `src/components/PromptListEditor.tsx`, and the `prompt_json`/`regex_json` columns. `migrations/0013_presets_authored.sql` deletes rows that carried them. The stated reason: no stored row used the ff5 kind, and the user would not import one again.

What the old implementation (`415306a^`) would have done wrong with FF 5.6/6.0:

1. **Inverted injection semantics.** `resolvePrompts.ts:177` treated `injectionPosition === 0` as an injected prompt at `injectionDepth`, and `injectionPosition === 1` as a relative prompt. SillyTavern's `PromptManager.js:37-40` defines `INJECTION_POSITION = { RELATIVE: 0, ABSOLUTE: 1 }`, and FF uses `injection_position: 0, injection_depth: 4` on all system prompts and `injection_position: 1, injection_depth: 0` on Internal States/CoT. So the old engine would have injected all 17+ system prompts 4 messages back and emitted Internal States + CoT as ordinary relative prompts instead of depth-0 injections. `PromptListEditor.tsx:58` showed the inverted depth too.
2. **No FF macro engine.** Only `substituteHead`/`substituteTail` ran. `{{setvar::…}}`, `{{getvar::…}}`, `{{roll::1d20}}`, `{{trim}}`, `{{// readme}}` would be sent literally. Main Prompt would start with raw `{{setvar…}}`, the Internal States master would show `{{getvar::bondsTemplate}}` literally, World Sim/Chekhov would show `{{roll::1d20}}` literally, and readme comments would be sent as prompt text.
3. **Unlisted prompts auto-enabled.** `resolveOrder` appended prompts missing from `prompt_order` with `enabled: prompt.enabled === true`. FF 5.4 ships a stray duplicate `🎤NPC Voice + Dialogue Output🗣️ 1` outside its order with `enabled: true`, which would have been sent alongside `🎤NPC Voice + Dialogue 2.0 Output🗣️` (3,442 + 3,434 chars of duplicated voice rules). SillyTavern only emits prompts named in `prompt_order` (`getPromptCollection`).
4. **Display regex overwrote `content`.** `worker/src/index.ts` at `415306a^:594` returned `content: applyScripts(row.content, presetRegex, 'display', …)`. The DB stayed raw, but the UI received styled HTML as `content`, so editing showed/edited transformed text and the raw message was not available.
5. **Renderer couldn't show FF HTML.** `Markdown.tsx` only renders bare `<details>`/`<summary>` without attributes; FF's display regex writes `style="…"` on both and introduces `<div>`/`<span>`/`<ul>`/`<font>`.
6. **No narrator reasoning effort.** `PresetConfig.reasoning` is boolean; default `disableReasoning: true` sends `reasoning_effort: 'none'`, incompatible with GLM-5.3-Flash's always-on thinking and FF's CoT design.
7. **No FF token defaults.** `maxTokens: 1024` is too small for reply + Internal States + reasoning; prompt text alone is ~9.8k tokens before card/history.
8. **No GLM toggle profile.** 5.6 ships Argon-tuned defaults (Gemini blocks ON, Freaky Mode OFF, Icebreaker OFF).

---

## 9. Implementation plan

### 9.1 Principles

1. **Never edit FF prompt text.** Store every prompt's `content` verbatim (including readmes, `{{trim}}`, macros). Only FF's own macros/comment removal run at request time, exactly as in SillyTavern. Toggles change `enabled` flags only.
2. **SillyTavern semantics** for prompt order, markers, relative vs absolute injection, depth, role grouping, macros, regex placement/depth/trimStrings.
3. **Cache-safe:** static prompt list and markers stay in the cached prefix; FF's depth-0 injected prompts (contain `{{roll}}`) and history go in the tail.
4. **No migration:** store prompt list, order, regex and profile fields in existing `config_json` through `PresetConfig`.

### 9.2 Data model (`src/lib/presets/presetConfig.ts` + new `src/lib/presets/promptList.ts`)

```ts
// src/lib/presets/promptList.ts
export interface PresetPrompt {
  identifier: string;
  name: string;
  role: 'system' | 'user' | 'assistant';
  content: string;                    // verbatim
  systemPrompt?: boolean;
  injectionPosition?: 0 | 1;         // ST: 0 = RELATIVE, 1 = ABSOLUTE (in-chat at depth)
  injectionDepth?: number;           // messages back from newest; 0 = after newest message
  injectionOrder?: number;           // default 100
  marker?: boolean;                  // worldInfoBefore, personaDescription, charDescription, charPersonality,
                                       // scenario, worldInfoAfter, dialogueExamples, chatHistory
  enabled?: boolean;                 // fallback when no promptOrder exists
}
export interface PresetPromptOrderEntry { identifier: string; enabled: boolean; }
export interface PresetRegexScript {
  id?: string; scriptName: string; findRegex: string; replaceString: string;
  trimStrings?: string[]; placement?: number[]; disabled?: boolean;
  markdownOnly?: boolean; promptOnly?: boolean; runOnEdit?: boolean;
  minDepth?: number | null; maxDepth?: number | null;
}
```

Add to `PresetConfig` in `src/lib/presets/presetConfig.ts`:

```ts
prompts?: PresetPrompt[];
promptOrder?: PresetPromptOrderEntry[];
regexScripts?: PresetRegexScript[];
reasoningEffort?: '' | 'low' | 'medium' | 'high' | 'max';
proseBans?: string[];
```

Parsing/limits in `parsePresetConfig` (single DB entry point, called by `updatePreset` and `loadEffectiveSettings`):
- `MAX_PRESET_PROMPTS = 256`, `MAX_PROMPT_CONTENT = 200_000`, `MAX_PROMPT_TOTAL = 1_500_000`, `MAX_PRESET_REGEX = 256`, `MAX_REGEX_TEXT = 200_000`.
- `parsePromptOrder` picks the `prompt_order` entry with `character_id` `"100001"`, then `"100000"`, then the first with an `order` array; accepts a flat `[{identifier, enabled}]` array too.
- `parseRegexScripts` accepts an array or `{ regex_scripts }`.
- `parsePresetConfig` always returns fresh arrays, never shared defaults.
- `DEFAULT_PRESET_CONFIG` gets `prompts: []`, `promptOrder: []`, `regexScripts: []`, `reasoningEffort: ''`, `proseBans: []`.
- Update the round-trip fixture in `src/lib/presets/presetConfig.test.ts` (it compares `parsePresetConfig(JSON.stringify(full))` to `full`).

Order resolution (`resolveOrder`):
- `promptOrder` is the authority (ST `getPromptCollection` only emits prompts named in `prompt_order`).
- Prompts missing from the order are appended **disabled** so the editor can show them but they are not sent (fixes old bug #3).

### 9.3 Prompt resolution and placement (`worker/src/prompt.ts` + `src/lib/prompt/{input,assemble}.ts`)

Marker mapping:

| FF marker | Tessera block |
|---|---|
| `worldInfoBefore` | always-on lorebook entries, `alwaysOnLore(...)` joined |
| `personaDescription` | `renderPersona({ name, description })` |
| `charDescription` | `card.description` |
| `charPersonality` | `card.personality` |
| `scenario` | `card.scenario` |
| `worldInfoAfter` | `''` (keep keyword lore in Tessera's tail for cache) |
| `dialogueExamples` | `card.mesExample` |
| `chatHistory` | chat history rows |

Placement rules (SillyTavern `PromptManager.js` + `openai.js` `populationInjectionPrompts` lines 814–880):
- `injection_position: 0` (RELATIVE): emitted in list order; if it sits after the `chatHistory` marker it becomes an after-history message.
- `injection_position: 1` (ABSOLUTE): group by `injection_depth` ascending → `injection_order` descending → roles in order `system`, `user`, `assistant`; join prompts within the same group with `"\n"` and trim. Depth `0` = **after the newest message** (after the user's message); depth `1` = before it. Insertion index in the chronological full chat (history + user message) is `max(0, full.length - depth)`.
- Multiple absolute prompts at depth 0 with role user (FF's Internal States + CoT) become **one** user message joined by `"\n"`.
- Empty markers/blocks are skipped (`pushIfNonEmpty`).

Assembly changes:
- `AssembleInput` (`src/lib/prompt/input.ts`) gains:
  - `presetHead?: Array<{ role: Role; content: string }>` — when defined, replaces the default head (systemPrompt, character, mesExample, persona, lorebook, craftBlock, preHistory). Markers inside the prompt list supply the card/persona/lorebook blocks at their own list positions.
  - `presetTail?: Array<{ role: Role; content: string }>` — emitted after `tail.userMessage`; carries depth-0 injections and relative after-history prompts.
- `assemble()` (`src/lib/prompt/assemble.ts:39`): use `presetHead` when defined; append `presetTail` after `userMessage`; `tailStart = head.length + body.length` and `prefixHash` (`:99`, `:104`) remain over the cacheable prefix.
- Depth ≥ 1 injections are spliced into the `history` array in `buildPrompt` before `assemble`.
- When a prompt list is active: suppress Tessera `craftBlock` and craft-derived tail blocks (`contentPolicy`, `vocalisation`, `antiRepetition`, `renderCraftLength/Density/Dialogue`) so FF's rules are not contradicted. Keep Tessera memory/state/cast/lore blocks (they sit before `userMessage`); optionally gate with a config flag.
- `headMessages()` (`worker/src/prompt.ts:580`) must mirror the preset head for token budgeting; `tailReserveTokens` (`:544`) must include resolved FF tail text so history is windowed against the real tail.

Exact final message order with FF 5.6 + GLM profile:
1. `presetHead`: FF system prompts and markers in prompt-order order (Main … HQ NPC Genesis, Icebreaker assistant, markers, character blocks)
2. `history`: history rows with prompt-side regex applied (old Internal States stripped at depth ≥ 2), depth ≥ 1 injections spliced in
3. Tessera tail blocks (memory, state, cast, lore, authorsNote, voiceSample, instruction) — before the user message
4. `userMessage`: current user message (prompt-side regex applied, placement 1, depth 0)
5. `presetTail`: coalesced depth-0 user block (Internal States modules + BOLT CoT), then relative after-history prompt `Post-History Instructions` (system)
6. Optional assistant prefill

### 9.4 Macro engine (`src/lib/prompt/presetMacros.ts`)

Evaluate per prompt entry in resolved list order with one shared `Map<string, string>` per prompt build:

| Macro | Behavior |
|---|---|
| `{{// …}}` | removed |
| `{{trim}}` | removed together with adjacent newlines |
| `{{char}}` / `{{user}}` / `{{persona}}` | existing fixed tier (`{{user}}` left literal if no persona) |
| `{{setvar::name::value}}` | sets variable, returns `''` |
| `{{getvar::name}}` / `{{getvar::name::default}}` | returns value, or default when unset |
| `{{addvar::name::value}}` | numeric add or string append, returns `''` |
| `{{incvar::name}}` / `{{decvar::name}}` | ±1, returns new value |
| `{{roll::1d20}}`, `{{roll:1d20}}`, `{{roll 1d20}}` | NdM±K roll (pure digits = 1dN); evaluated only in the volatile tail, left literal in the cacheable head |
| `{{random::a::b::…}}` | optional; tail-only, not used by FF 5.6/6.0 |

Rules:
- Evaluate innermost-first (a macro with no `{{`/`}}` inside), bounded to 40 passes. Needed because FF's Chekhov template embeds `{{getvar::chekhovActive::None}}` inside a `{{setvar::…}}`.
- `allowRandom` is false for relative prompts that land in the cached head, true for absolute depth-0 prompts (so `{{roll}}` works where FF puts it: World Sim, Chekhov seeds, CoT DnD rolls).
- Variable map is transient per prompt build (FF Main Prompt resets all templates; verified no getvar lacks a setvar).
- Unknown macros are left literal (matches current `macros.ts` behavior).

### 9.5 Regex engine (`src/lib/presets/regexScripts.ts`)

Restore `applyScripts`, `scriptsFor`, `parsePattern`, `placementForRole`, `PLACEMENT_USER = 1`, `PLACEMENT_AI = 2` from `415306a^`, plus:
- `trimStrings` filtering of captured groups (ST `engine.js:391-470`)
- named groups `$<name>` alongside `$1..$9`, `{{match}}`
- `MAX_INPUT` guard and per-script error isolation (a broken pattern is skipped)

Applications:
- **Prompt side** in `buildPrompt`: history rows get prompt-side scripts (`promptOnly` or neither; skip `markdownOnly`) with `placement = role === 'user' ? 1 : 2` and `depth = (history.length - 1 - index) + (userMessage ? 1 : 0)` (0 = newest). Marker/card/preset prompt text is not regex-processed. `userContent` gets placement 1, depth 0. This makes `FF5 - Context Saver (Universal)` (`minDepth: 2`) strip old `<internal_states>` blocks and `Delete - Untagged Thoughts`/`Hapuppy Delete Thoughts` strip leaked reasoning.
- **Display side** in `listMessages` (`worker/src/api/chat.ts:23`): keep `content` raw; add `display` computed with display-side scripts (`markdownOnly` or neither; skip `promptOnly`) at `depth = path.length - 1 - index`. Add `display?: string` to `MessageRow` (`src/lib/apiTypes.ts`) and `TurnView` (`src/components/Turn.tsx:24`); `Turn` renders `message.display ?? message.content` (`Turn.tsx:140`) and the editor keeps `message.content`. Streaming shows raw until the post-`done` refetch, then display applies. This fixes old bug #4.

### 9.6 Display rendering (`src/components/RichHtml.tsx` + `src/components/Markdown.tsx`)

Current `renderHtmlBlock` (`Markdown.tsx:197`, regex at `:199`) matches only:
```
/^<details(?:\s+open)?>\s*(?:<summary>([\s\S]*?)<\/summary>)?\s*([\s\S]*?)\s*<\/details>$/i
```
FF's display output has `style` on `<details>`/`<summary>`, `<div>`, `<span>`, `<b style>`, `<font>`, `<br>`, comments, nested details.

**Verified inventory of what FF 5.6's 26 display replacements actually emit** (extracted from every `replaceString` in the 5.6 file):

- Tags: `details`, `summary`, `div`, `span`, `b`, `ul`, `br` (plus text). No `<font>` in 5.6's stock replacements; the legacy off-by-default `Colored Dialogue VN copy` uses `<font color="#HEX">…</font>`.
- CSS properties (30): `align-items`, `background`, `border`, `border-bottom`, `border-left`, `border-radius`, `box-shadow`, `color`, `cursor`, `display`, `flex-direction`, `flex-grow`, `font-size`, `font-style`, `font-weight`, `gap`, `height`, `letter-spacing`, `list-style`, `margin`, `margin-bottom`, `opacity`, `padding`, `padding-left`, `text-align`, `text-shadow`, `text-transform`, `user-select`, `width`.
- Values include `background:linear-gradient(90deg, #313244, #1e1e2e)`, `box-shadow:inset 0 1px 4px rgba(0,0,0,0.8)`, `text-shadow:0 0 6px $1` — so the style sanitizer must allow `linear-gradient(...)`, `rgba(...)`, `inset`, `0 0 6px` etc. while rejecting `url(...)`, `expression(...)`, `javascript:`, `@import`, `behavior`, `binding`.
- Colored dialogue colours are CSS named colours from the palette `cyan|pink|teal|orange|gold|violet|salmon|orchid|yellow|plum`; e.g. `FF5 - Universal Dialogue Colorizer` turns `<gold>"…"</gold>` into `<span style="color:gold;">"…"</span>`.
- Marked yields inline HTML as separate inline tokens around the text (verified): `text "He leans in and says, "` | `html "<span style=\"color:gold;\">"` | `text "\"You are late.\""` | `html "</span>"` | `text " Then he laughs."`. Current `Markdown.tsx:436-437` returns that raw string as literal text, which is why colored dialogue needs inline pairing.

Plan:

- New `RichHtml` component with a small tokenizer/parser and a strict allowlist:
  - Allowed tags: `details`, `summary`, `div`, `span`, `b`, `strong`, `i`, `em`, `u`, `s`, `del`, `br`, `hr`, `p`, `ul`, `ol`, `li`, `small`, `mark`, `code`, `pre`, `blockquote`, `font` (color only), `h1`–`h6`; unknown tags are unwrapped (children rendered); `internal_states` is transparent.
  - Dropped tags (with contents): `script`, `style`, `iframe`, `object`, `embed`, `svg`, `math`, `template`, `noscript`, `form`, `input`, `button`, `textarea`, `select`, `option`, `link`, `meta`, `base`, `video`, `audio`, `canvas`.
  - Attributes: only `style`, `open`, `color`; everything else (event handlers, href, src, class) is dropped.
  - Style sanitizer: parse declarations, allowlist CSS properties (color, background, background-color, border*, border-radius, padding*, margin*, font*, letter-spacing, line-height, text-transform, text-decoration, text-align, text-shadow, box-shadow, opacity, display, flex*, gap, align-items, justify-content, width/max-width/height/max-height, cursor, user-select, white-space, word-break, overflow-wrap, vertical-align, list-style*, outline*), reject values containing `url(`, `expression(`, `javascript:`, `@import`, `behavior`, `binding`, `-moz-binding`, limit length.
  - Renders React elements directly — no `dangerouslySetInnerHTML`.
- `Markdown.tsx`:
  - Block `html` tokens: if the raw block contains any allowlisted tag, render via `RichHtml`; otherwise keep the existing literal `<p className="md-p md-raw">` fallback (so the existing `<script>` safety test keeps passing).
- Inline HTML tokens in prose (`<span style="color:…">`, `<b>`, etc.): group allowlisted open/close tags with a stack so they wrap the tokens between them as React elements. Unpaired tags are dropped.
- For FF output, split the message into HTML regions (starting at `<!-- GFX_START -->`, `<internal_states>`, or `<details`) and markdown regions: render HTML regions with `RichHtml` (comments dropped, nested details preserved) and markdown regions with the existing Markdown renderer (now with inline allowlisted HTML).
- Streaming: raw content is rendered by the existing Markdown until the display refetch arrives.

### 9.7 Prose guard integration (`src/lib/prose/guard.ts`, `worker/src/prose/repair.ts`)

- Add `stripMachineBlocks(content)`: removes `<!-- GFX_START -->…<!-- GFX_END -->` and `<internal_states>…</internal_states>` (including an unterminated tail). Call it at the start of `detectViolations` so FF's HTML state block is never counted as narration fragments/repetition.
- In `inspectReply` (`worker/src/prose/repair.ts:148`): load the chat's effective settings; merge `PresetConfig.proseBans` into the `bans` option (`:175`); when a prompt list is active, pass no craft-derived ceilings (`maxParagraphs`, `dialogueMax`, `dialogueLinesMax`, `fragmentMax` at `:179-182`) because FF owns length/dialogue/rhythm.
- Repair must preserve the machine block: strip it before repairing and re-append the original block verbatim after the repaired prose; keep the `preservesDialogue` gate.

### 9.8 Reasoning effort plumbing

- Extend `ReasoningEffort` (`src/lib/reasoning.ts:9`) with `'max'`.
- Extend `PresetConfig`, `EffectiveSettings`, and `turn.ts` (`buildRequest` around `:272`) to pass `reasoningEffort` when set.
- `opencodeGo.ts:78-83` already sends explicit `reasoning_effort` values; `fetchProviderRequest` (`request.ts:110`) handles ladders and "Thinking cannot be disabled".
- Legacy unchanged: `reasoning: false` + no effort → `reasoning_effort: 'none'` as today.

### 9.9 Import API, UI and GLM profile

**New pure module `src/lib/presets/ffImport.ts`:**
- `importFreakyPreset(raw)` → `{ name, family: 'ff5' | 'ff6' | 'st', prompts, promptOrder, regexScripts, warnings }`
  - Reads `prompts`, `prompt_order`, `extensions.regex_scripts` (also accepts a bare array).
  - Preserves every `content` verbatim.
  - Family detection: `ff6` if the main prompt text mentions `FF6`/`FrankenWIRE` or prompt `c72cc389-5ed2-4b34-aace-91fb8330c9de` exists; `ff5` if prompt `019f62e8-892f-7027-93ef-159f3d55c410` (Internal States master) exists or main mentions "Freaky Frankenstein 5"; else `st`.
  - `completeOrder`: order rows first, then all unlisted prompts with `enabled: false`.
  - Name: from `raw.name`, else parsed from the Main Prompt readme, else filename.
- `applyGlmFlashProfile(config)` → `{ config, knobs }`:
  - `knobs = { temperature: 0.9, top_p: 0.95 }`
  - `provider: 'opencode-go'`, `model: 'glm-5.3-flash'`
  - `reasoning: true`, `reasoningEffort: 'high'`
  - `maxTokens: 16384`, `contextSize: 131072`
  - `proseBans`: FF's banned vocabulary (37 terms from 5.6; 33 from 6.0)
  - Toggle changes by family (see §3.7 and §4)
  - `systemPrompt: ''`, `preHistoryInstructions: ''`, `postHistoryInstructions: ''` (the prompt list owns the text)

**API** (`worker/src/presets.ts`, `worker/src/api/presets.ts`, `worker/src/index.ts`):
- `POST /api/presets/import` body `{ preset: object, name?: string, profile?: 'glm-5.3-flash' | '' }` (also accepts a bare preset object).
- Creates a row in `presets` with `knobs_json` and `config_json`; returns `201 { id, name, family, promptCount, regexCount, warnings }`.
- `listPresets` can add `COALESCE(json_array_length(json_extract(config_json, '$.prompts')), 0) AS prompt_count`.

**UI**:
- `src/routes/Presets.tsx`: file input "Import Freaky Frankenstein preset (.json)" + checkbox "Apply GLM-5.3 Flash profile (opencode-go · glm-5.3-flash)" → POST → navigate to `/presets/:id`.
- `src/components/PresetEditor.tsx`: render `<PromptListEditor>` when `config.prompts.length > 0` (checkbox per prompt in order, search filter, marker/injection labels, counts, all on/off helpers, read-only content view); "Apply GLM-5.3 Flash profile" button using the shared pure function (sets config fields + knobs JSON); "Narrator reasoning effort" select (Model default / low / medium / high / max) next to the existing "Let the narrator model reason" checkbox.

### 9.10 File-by-file change list

**Add:**
1. `src/lib/presets/promptList.ts` — types, parsers, `resolveOrder`, `completeOrder`, marker ids.
2. `src/lib/presets/regexScripts.ts` — restored ST regex engine (placement, depth, flags, `{{match}}`, `trimStrings`).
3. `src/lib/presets/ffImport.ts` — FF JSON → config, family detection, GLM-5.3 Flash profile, FF banned list.
4. `src/lib/prompt/presetMacros.ts` — macro engine.
5. `src/components/RichHtml.tsx` — allowlisted HTML subset renderer.
6. `src/components/PromptListEditor.tsx` — prompt toggle UI.
7. Tests: `src/lib/presets/promptList.test.ts`, `src/lib/presets/regexScripts.test.ts`, `src/lib/presets/ffImport.test.ts`, `src/lib/prompt/presetMacros.test.ts`, `worker/src/prompt.preset.test.ts`, `worker/src/presets.import.test.ts`, `src/components/RichHtml.test.tsx`, Markdown additions.

**Modify:**
1. `src/lib/presets/presetConfig.ts` (+ `presetConfig.test.ts` round-trip fixture)
2. `src/lib/prompt/input.ts` (`presetHead`, `presetTail`)
3. `src/lib/prompt/assemble.ts` (use preset head/tail; keep `tailStart`/`prefixHash`)
4. `worker/src/effective.ts` (+ test fixtures in `worker/src/prompt*.test.ts`)
5. `worker/src/prompt.ts` (resolve prompt list, markers, macros, prompt regex, budget)
6. `worker/src/turn.ts` (narrator reasoning effort)
7. `worker/src/api/chat.ts` (`display` in `listMessages`)
8. `worker/src/presets.ts`, `worker/src/api/presets.ts`, `worker/src/index.ts` (import route, prompt_count)
9. `worker/src/prose/repair.ts`, `src/lib/prose/guard.ts` (machine blocks, preset bans, craft ceilings)
10. `src/components/Markdown.tsx` (RichHtml block + inline allowlisted tags)
11. `src/components/Turn.tsx`, `src/lib/apiTypes.ts` (`display`)
12. `src/components/PresetEditor.tsx`, `src/routes/Presets.tsx` (import UI, prompt editor, reasoning effort, profile button)
13. `src/lib/reasoning.ts` (`'max'`)
14. `docs/HOW-IT-WORKS.md` (preset section; currently says importers are gone)

### 9.11 Tests to write

- **Parsing/import:** with real FF 5.6 and 6.0 JSON fixtures (or trimmed synthetic copies): 65/47 prompts, 59/45 order rows, 36/23 enabled, 26 regex, sample prompt contents byte-identical, unlisted prompts disabled, `completeOrder` includes all, family detection, name detection.
- **Resolution:** relative vs absolute placement (`injection_position 0` relative, `1` absolute; depth 0 after user message; depth 1 before), role grouping/joining, order grouping, unlisted prompt disabled (regression for old bug #3), markers mapping.
- **Macros:** `{{//}}`, `{{trim}}` newline removal, setvar/getvar/default/addvar/incvar, nested setvar containing getvar, `{{roll::1d20}}` evaluated in tail and literal in head.
- **Regex:** escaped slashes, placement filter, markdownOnly vs promptOnly, minDepth/maxDepth, `{{match}}`, `trimStrings`, broken regex skipped.
- **buildPrompt with FF-style preset:** head order, user message followed by coalesced depth-0 block, no literal `{{setvar}}`/`{{//}}`/`{{getvar}}`, Context Saver strip at depth ≥ 2 but not depth 1, prefix hash stable when only `{{roll}}` changes, token budget includes FF tail, craft block suppressed.
- **listMessages:** `display` computed with display scripts, `content` raw, depth filtering.
- **RichHtml/Markdown:** styled/nested details, inline `<span style>` coloured, comments dropped, `<script>`/`<iframe>` dropped, unsafe CSS dropped, existing safety test preserved (or updated deliberately for allowed inline tags).
- **Prose guard:** machine block stripped, preset bans merged, craft ceilings skipped in prompt-list mode.
- **Preset API:** POST import, GET round-trips prompts verbatim, duplicate preserves prompts, profile sets provider/model/knobs/reasoning/effort/maxTokens/contextSize and toggles.

### 9.12 Cache and budget analysis

- Head (FF relative prompts before `chatHistory` + markers before history) is static per chat: `{{setvar}}` lines produce `''`, readmes are stripped. → prefix cache holds.
- History: FF's `Context Saver` (`minDepth: 2`) strips old `<internal_states>` blocks; only the message crossing depth 1→2 changes, near the end; older history remains stable.
- Tail: Tessera memory/state/cast/lore blocks, the user message, then FF depth-0 block (contains `{{roll::1d20}}`, templates) and after-history Post-History. All after `tailStart` → rolls never invalidate the cached prefix.
- Existing presets: when `presetHead` is undefined, `assemble` behaves exactly as today.

### 9.13 Decisions to confirm before coding

1. Store prompt list/regex in `config_json` (recommended; no migration) vs re-adding `prompt_json`/`regex_json` columns with a new migration.
2. Suppress Tessera craft blocks while a prompt list is active (recommended) vs augment (old behavior).
3. Keep Tessera memory/state/cast/lore blocks in FF mode (recommended; they sit before the user message) — or make them opt-out per chat.
4. GLM profile values: temperature 0.9 / top_p 0.95 / reasoning high / maxTokens 16384 / contextSize 131072 / proseBans = FF banned list.
5. FF 5.6 primary, FF 6.0 Micro secondary, FF 5.4 import-compatible.
6. Display rendering allowlist scope (tags/CSS properties) in `RichHtml`.

---

## 10. Why this is better than the old importer and alternatives

| Aspect | Current Tessera | Old importer (`415306a^`) | Proposed |
|---|---|---|---|
| FF prompt list | Not supported; presets are authored docs | Stored/resolved with inverted injection semantics | Full list, verbatim, with order/toggles |
| Injection semantics | N/A | `injection_position 0` injected at depth, `1` relative (inverted from ST) | ST-correct (`0` relative, `1` absolute; depth 0 after user message) |
| FF macros | Only char/user/persona/time/date; others literal | Not implemented; templates leak | setvar/getvar/addvar/incvar/decvar/roll/trim/comments, transient map |
| Unlisted prompts | N/A | Auto-enabled from stale `enabled` flag (duplicate NPC voice in 5.4) | Always disabled unless explicitly toggled |
| Regex suite | None | Prompt + display existed; display overwrote `content` | Prompt-side on history/user with depth; display-side `display` field, raw content kept |
| FF HTML UI | Bare `<details>` only; FF HTML escapes | Same renderer limitation | Safe allowlisted React HTML renderer + inline spans |
| GLM-5.3 Flash | `reasoning_effort: 'none'` by default; boolean reasoning only | Same | `reasoningEffort: 'high'`, maxTokens 16384, contextSize 131072, GLM toggle profile, FF bans in prose guard |
| Token budget | 1024 max tokens / 16384 context default | Same | FF import defaults sized for reply + states + reasoning; tail reserve includes FF tail |
| Editing/export | Raw content | Display-transformed content leaked into edit | Raw content kept; display only for reading |
| Cache safety | Designed for it | Depth-0 injections via a generic path | Static head; all rolls/templates strictly in tail after `tailStart` |
| Migration | — | Required prompt_json/regex_json | None (`config_json`) |

Rejected alternatives:
- **Flatten FF into Tessera's single `systemPrompt`/`postHistory`:** loses toggles, depth-0 user-role injection, FF's rolls/templates and the regex suite; would also rewrite FF's prompt structure, contradicting the "don't change FF prompts" constraint.
- **Only FF 6.0 Micro:** no Internal States; the full prompt-list engine is needed for FF 5.x anyway, and 6.0 is a subset once it exists.

---

## 11. Recommended user setup after implementation

1. Import `Freaky Frankenstein 5.6 Internal States Argon Edition (1).json` with the **GLM-5.3 Flash profile** (opencode-go · glm-5.3-flash; temperature 0.9, top_p 0.95, reasoning high, maxTokens 16384, contextSize 131072; Gemini blocks off; Freaky Mode + Icebreaker + Post-History on; BOLT + 9 Internal States on; World Sim + Chekhov on).
2. Import `Freaky Frankenstein 6.0 Micro FrankenWIRE (1).json` with the same profile for fast 1:1 scenes (Icebreaker + Post-History on; Micro CoT FAST; no Internal States).
3. Use FF's two cards (`IMG_6237.png`, `IMG_7796.png`) as-is; Tessera already imports them.
4. If the prose slips: lower temperature to 0.82–0.85, keep top_p 0.95 and reasoning high; keep BOLT CoT; keep prose guard in button mode.
5. If replies get slow: switch BOLT → Micro CoT in 5.6, or use FF 6.0 Micro. If you want maximum anti-slop and accept latency: MAX CoT.
6. Do not turn on Tessera's craft block alongside FF (the plan suppresses it automatically).

---

## 12. Sources

- FF archive: https://rentry.org/freaky-frankenstein-presets
- FF 5.0 announcement: https://www.reddit.com/r/SillyTavernAI/comments/1v9u18m/preset_introducing_freaky_frankenstein_50/ (read via PullPush API)
- FF 5.6 announcement: https://www.reddit.com/r/SillyTavernAI/comments/1xlwk7j/new_preset_update_freaky_frankenstein_56_gem4/ (read via mirrors https://kkangtong.xyz/posts/157870 and https://gall.dcinside.com/mini/board/view/?id=aichatfrontend&no=360 because reddit.com is unreachable from this machine)
- FF 5.4 announcement: https://www.reddit.com/r/SillyTavernAI/comments/1w49lyx/
- FrankenWIRE / TeleWire TRP format: https://github.com/Ryah/ST-Freaky-D20-Preset/blob/main/FrankenWire-Format.md
- TeleWire TRP-AO whitepaper v1.4: https://github.com/Ryah/ST-Freaky-D20-Preset/blob/main/TeleWire%20TRP-AO/TeleWire-TRP-AO-Whitepaper.md
- Repo: https://github.com/Ryah/ST-Freaky-D20-Preset (README = Vexa Alpha v6; NOTATION.md; AetherKit-SDK.md)
- Z.AI GLM-5.3-Flash: https://docs.z.ai/guides/vlm/glm-5.3-flash ; https://docs.z.ai/guides/capabilities/thinking ; https://docs.z.ai/guides/overview/concept-param ; https://docs.z.ai/guides/capabilities/cache
- vLLM GLM-5.3-Flash recipe: https://recipes.vllm.ai/zai-org/GLM-5.3-Flash
- opencode-go catalogue: https://opencode.ai/zen/go/v1/models (fetched 2026-12-27)
- GLM-5.3 Flash external reviews/benchmarks: https://airoleplaybench.com/models/glm-5-3-flash ; https://www.loreweaverai.com/models/glm-5-3-flash ; https://ulkcloud.com/blog/sillytavern-max-response-length ; https://ulkcloud.com/blog/janitor-ai-glm-5-3
- XuJing GLM profile/quirks: https://github.com/XuJing-team/xujing-rp-prompts (profiles/glm-5-flash.json, docs/model-quirks.md)
- Aria GLM 5.3 Flash preset: https://github.com/QuillFlash/ARIA/tree/stable/presets/Chat%20Completions/GLM%205.3%20Flash
- GGtoken GLM SillyTavern guide: https://ggtoken.net/en/glm-5-sillytavern.html
- SillyTavern semantics (source): `public/scripts/PromptManager.js` (`INJECTION_POSITION = { RELATIVE: 0, ABSOLUTE: 1 }`), `public/scripts/openai.js` (`populationInjectionPrompts`, `dummyId: 100001`), `public/scripts/macros/definitions/core-macros.js` (`{{roll::1d20}}` example, `{{trim}}`), `public/scripts/macros/definitions/variable-macros.js` (`setvar/getvar/addvar/incvar/decvar`), `public/scripts/macros.js` (`{{trim}}`, `{{//}}`), `public/scripts/extensions/regex/engine.js` (`runRegexScript`, `trimStrings`), `public/scripts/PromptManager.js` (`getPromptCollection`, `prompt_order` authority)
- Local preset files listed in §0.
- FF 5.8 / 6 Micro+ announcement: https://www.reddit.com/r/SillyTavernAI/comments/1yli4gx/2_presets_freaky_frankenstein_58_complete_final/ (reddit.com unreachable from this host at fetch time; verified against the local preset files)

---

## 13. FF 5.8 / 6 Micro+ / Regex 3.9 inventory (verbatim prompts)

### 13.1 FF 5.8 COMPLETE vs 5.6

Counts: 64 prompts (62 in order, 37 enabled), 36 regex scripts.
Main prompt still says "Freaky Frankenstein 5.6: Internal States Argon Edition".

Changed content (same identifiers where kept): Main Prompt, Time and Place
(unchanged), Relationships RPG (2853→2590 chars: bond tiers expanded, sparks
check threshold 5→3, grudge threshold 5→3, removed "Never write stats" prose
rule, added "(+1 spark)" inline marking, DnD modifiers changed from DC deltas
to explicit +/- mods), DnD Simulator (DC bands tightened to Mod 6-10 / Hard
11-15 / Impossible 16-20), Internal Thoughts (now "emotions or desires, not
recollection"), GM Notebook (max 10, never prune [R]), Total Output Length
(566 chars: "4 to 8 paragraphs, 400 to 600 words (excluding headers, rpg, and
internal states blocks)"), Freaky Mode (2711→2351), Realism Mode (1748→1538),
BOLT CoT (5300→5878, Tasks 0-10 with `{{getvar::*CoT*}}` sequence), MAX CoT
(9194→9837), Micro CoT (4961→5417), Colored Dialogue 2.0 (987→994), NPC Voice +
Dialogue 2.0 (3587→2941), Spectacle Combat Physics (678→609), Pop in Graphics
(1430→1425), Inventory, Feats, Titles (1318→1509), Chekhov's Gun (2995→2708),
Internal States master (2461→2486, template now includes
`{{getvar::lustTemplate}}` between bonds and quests).

New prompts:
- `🎲RPG Mode⚔️` (1225 chars, identifier `53adf094-...`): generates 3-6 action
  options in `<rpg_choices>` with action-type prefixes and DCs, before
  `<internal_states>`. Display: HUD Container + Easy/Moderate/Hard/Impossible
  cards (green/gold/orange/pink). Prompt-side: Context Saver (RPG Choices)
  strips completed `<rpg_choices>` from older turns at depth ≥2.
- `🥶🍆 Lust (Realistic Intimacy) ❤️` (1878 chars, identifier
  `d95155e1-...`): 0-100% per-NPC lust engine with gates (Chaste/Curious/
  Heating up/Turned on/In Heat), template variable `lustTemplate`, CoT
  `lustCoT`. Rendered by Menu Crimson + Lust Meter Gauge.
- `⚡️Opus BOLT Chain of Thought 🧠 copy` (4787 chars, off by default).

Removed: Auto Image Gen SDXL Anime Style, Dead dove, Debug Engine, Gemini
Safety Policy. Default toggles in 5.8: Realism Mode ON, Freaky OFF,
Post-History OFF, Icebreaker ON, BOLT ON, MAX/Micro/Opus off. The GLM profile
flips Freaky and Post-History on and Realism off (by identifier, which are
unchanged). One gap: 5.8's Gemini block identifiers differ from the 5.6 list
in `GEMINI_ONLY_IDS`; they ship off, so import is safe, but the profile would
not force them off if a user enabled them.

### 13.2 FF 6 Micro+ vs 6.0 Micro FrankenWIRE

Counts: 45 prompts (43 in order, 24 enabled), 36 regex scripts.
Has **no** Internal States family at all: no `internal_states`, no DND, World
Sim, Bonds, Quests, Chekhov, Inventory, Physics. The only `<details>` output is
`🧠 Internal Thoughts and Position 💭` (448 chars): "<details><summary>🧠 Internal
Thoughts</summary><br>- <b>[NPC Name]</b> | Thoughts: […]<br>".
Other changed prompts are shorter rewrites (Main 1273→1632, Freaky 1420→1309,
Realism 1050→820, Post-History 435→328, Internal Thoughts and Position
586→448, MICRO FAST 2311→2349). Removed: Freaky/Realism Gemini NSFW (now
absent), Colored Dialogue VN (only the " copy" remains, 312 chars). CoT Slow
(`6d3d4517-...`) off, FAST (`c72cc389-...`) on — exactly what the GLM profile
expects.

### 13.3 FF Regex Suite 3.9

The suite is a top-level array (36 scripts). The copies embedded in 5.8 and
6 Micro+ differ from the standalone file **only in the `id` field**.

- Prompt-side (stripped before sending, older turns): Context Saver
  (Universal, minDepth 2), Context Saver (RPG Choices, minDepth 2),
  Delete - Untagged Thoughts, Hapuppy Delete Thoughts, GFX Stripper,
  Image Prompt Stripper, Gem Filter Bypass.
- Display (markdownOnly): Menu Master/Purple/Teal/Crimson/Orange, Highlights,
  GM Notebook Highlights, Stack Bullets, Collapse Detail Spacing, Repair
  Summary Auto-Close, Repair GFX Unfence / Trailing Unfence, Repair Gemini
  Search URL, Dialogue Closing Tag Cleanup, the five dialogue-colour scripts,
  Lust Meter Gauge, Relationship Bars (Positive/Negative), RPG UI HUD + 4
  tiers, Hapuppy Hide Thoughts. `FF5 Catch - Untagged Thoughts` is disabled
  in 3.9.

### 13.4 Import compatibility (verified)

`importFreakyPreset` imports 5.8 (family `ff5`, 64 prompts, 36 regex) and
6 Micro+ (family `ff6`, 45 prompts, 36 regex) without warnings.
`applyGlmFlashProfile` enables 38 entries on 5.8 (adds Freaky + Post-History)
and 25 on 6 Micro+ (already Freaky on). New prompt identifiers (RPG Mode,
Lust, Opus BOLT copy) are preserved verbatim and toggled by order; the profile
does not force them on/off — RPG Mode ships on in 5.8, Lust ships on — so a
GLM import keeps them. 5.8's Post-History identifier is still `jailbreak`,
Icebreaker `019f62e8-892f-701d-8f83-6d62af427132`, BOLT
`634ecfec-1862-4ce0-821e-e31057acadfa`, MAX `019f62e8-892f-7032-...`, Micro
`b5db9430-...`; 6 Micro+ FAST/Slow IDs unchanged.

### 13.5 Remote chat check (3c576338…, 2026-12-27)

Preset `03478772-...` ("Freaky Frankenstein 5.6 Internal States Argon
Edition (1)", 123,917-char config): `opencode-go` / `glm-5.3-flash`,
temperature 0.9 / top_p 0.95, reasoning high, maxTokens 16384, context
131072, 65 prompts, 26 regex. Scene setup has defaults
(`responseLength: 5` paragraphs, density standard, rhythm dynamic);
`stateMode: automatic`, `memoryMode: auto`, `proseGuard: button`.
World state: `Wednesday, February 19, 2025, 19:01` /
`UNTAR Sports Hall, main court near scorer's table, Jakarta` /
`warm and humid indoors, 82°F`. Facts/summaries: 0 (only 5 messages —
memory needs 20 for the first summary).

Turn-by-turn: seq 23442 greeting (snapshot `19:00`, UNTAR sports hall),
user "Hi." → 23444 (snapshot 19:01, prose clean, 9,332 prompt tokens,
297 completion), user "Hi." → 23446 (snapshot 19:01 with weather, prose
`issues`: repetition "toward the bench and", 12,628 prompt tokens, 2,882
completion). The 23446 reply is the first with the full header + GFX block.

### 13.6 World state vs FF, memory vs FF

Two independent systems with different owners:

- **Tessera world state** (`state` table): `time`, `location`, `weather`,
  optional `bonds`/`threads` (gated by craft toggles, both off by default).
  A separate cheap-model call after each turn (`maybeUpdateState`)
  extracts a JSON patch from the exchange and validates it; the narrator
  never sees the schema. Renders into the prompt tail as `World state:`
  lines (`src/lib/prompt/stateBlock.ts`). With a prompt-list preset the
  craft block is suppressed but the state block still renders.
- **Tessera memory** (`facts`/`summaries` + FTS recall): scheduled every
  20 messages (`SUMMARY_EVERY`), summarised/extracted by the cheap model
  from dated transcript lines. Renders into the tail as `Story so far` /
  `Established facts` / `What happened` / `Relevant earlier moments` /
  `Recent openings to avoid`. With 5 messages there is nothing yet. FF's
  own memory is in-band: the model carries `<internal_states>` forward in
  the request history (stripped from old turns by Context Saver) and
  re-emits it updated each turn. The GM's Notebook is FF's scratchpad, not
  Tessera's memory.
- The cheap model that maintains state/memory is **not** the narrator
  preset's model: `loadCheapModel` resolves the *default* preset's
  `cheapProvider`/`cheapModel` (remote: `opencode-go` / `muse-ember-1.1`
  per the default preset JSON; the legacy `settings` row says
  `kenari`/`glm-5-3-flash` but the preset wins). Missing cheap model →
  no state update and no memory jobs, silently.
- The prose guard's opener helpers now skip the FF header line and the
  machine block (see `src/lib/prose/guard.ts` `proseForOpener` /
  `stripFfHeader`): on the remote turns the avoid-lines list now opens with
  `'"Hi."'` (the first quoted line) instead of the header, so the narrator
  is told to avoid real openings.

### 13.7 Length control (preferred response length)

Three independent levers, and with a prompt-list preset only one is sent:

1. **FF Total Output Length** (in the head, always sent when on):
   "4 to 8 paragraphs, 400 to 600 words (excluding headers and internal
   states blocks)". Edit the numbers in the preset to change the target —
   Tessera never rewrites FF text, you edit the preset.
2. **Preset responseLength rule** (`PresetConfig.responseLength`):
   `responseLengthRule()` renders to the tail `instruction` slot. The
   remote preset has `responseLength: 'auto'` → empty → nothing sent.
   Set it in the Preset editor (Brief/Short/Really short/Medium/Long/Custom)
   and it is sent *in addition to* FF's rule.
3. **Craft responseLength slider** (per-chat, "How it's written"):
   suppressed with a prompt-list preset (by design — see CraftPanel notice).
   The stored value (`5`) does nothing while FF is active.

`maxTokens` (16384) is a hard cap, not a target: reasoning tokens count
against it, so a high reasoning effort can truncate a long reply + states.

---

## 14. Implementation addendum (2026-12-27, user-decided)

Decided over three rounds with the user; implemented the same day. Supersedes two
earlier statements: §13.6's "cheap model resolves the default preset" (that was the bug)
and §13.7's "Tessera never rewrites FF text" (the editor now edits prompt text at the
reader's direction — see Length below).

### Cheap model per chat

`updateState` and the opening seed previously called `complete()` with no settings, so
they resolved the **default** preset's cheap pair — measured live: an FF chat's world
state was maintained by `muse-ember-1.1` from the default "New preset", while memory
already used the chat preset via `settingsForChat`. Now every side-channel resolves the
chat's own preset (`settingsForChat`): state update, opening seed, memory scheduling
gate, the per-job gate in the runner (a model-less chat's job fails explicitly instead
of stalling the queue), and the summarize retry. The GLM profile sets
`cheapProvider`/`cheapModel` explicitly to the narrator pair
(`opencode-go`/`glm-5.3-flash`); existing remote FF presets keep blank cheap fields and
resolve to the same pair through the effective-settings fallback.

### Derived world state

New `stateMode: 'derived'`. After each reply, `parseFfHeader` (`worker/src/state/header.ts`)
reads the bracketed header every FF family prescribes (5.x and 6.x formats are
identical) and composes the time into Tessera's shape ("Wednesday, February 19, 2025,
19:01"), which `parseStateTime` accepts — so the backwards-clock guard applies, and
memory dating is unchanged. The patch flows through the same `applyPatch` write path
as the extractor (validate → guard → state row + `state_json` snapshot) with **time
only**; location/weather stay FF's. No header → the turn is skipped (memory scans for
outermost existing readings). Fantasy-era dates store raw. Injection is suppressed for
derived/off (`buildStateBlock` returns before loading), the scene bar and per-turn
scene line hide in those modes (tied to `stateMode`, not prompt-list activity), the
state viewer's rendered block is blank, and manual edits are refused in derived mode.
Cache impact is nil: state/memory segments live after `tailStart`, and derived mode
changes no prompt bytes. The opening seed skips derived chats (the first narrator
header supersedes it).

### Creation wizard

New first step "Preset & persona" in `SceneSetup.tsx`: default preset pre-selected
(new `is_default` column on `GET /api/presets`; `prompt_count > 0` identifies
prompt-list presets client-side), persona optional. Picking a prompt-list preset shows
the warning (craft disabled, derived state, memory unchanged) and pre-sets
`stateMode: 'derived'` + no opening seed, overridable later; the Date/Time step hides
while derived is active. Skip keeps its historic semantics (plain defaults, picks
discarded). `POST /api/chats` accepts `presetId` atomically (400 on unknown id),
stored before greeting/seed — chosen at birth, the head is priced once.

### Length

Prompt text is now editable in `PromptListEditor` (the preview `<pre>` becomes a
textarea when the caller passes `onPromptsChange`; FF's own prompts invite tweaking).
The preset editor's "Preferred response length" fields parse the range from the stored
Total Output Length prompt (identifier `019f62e8-…7012`, stable across 5.4–6 Micro+;
FF5 "4 to 8 … 400 to 600" and FF6 "4-8 … 400-600" shapes) and write edits back into
that same text, preserving separators and wording. One stored string, two lenses:
manual edits re-parse into the fields. No `PresetConfig` schema change was needed.

### Display gaps

Bonds/Quests/Physics spacing unevenness traced to authoring accidents, fixed in the
renderer: FF templates that end a line with `<br>` (Quests Main, Physics Env) gain a
second `<br>` from the Stack Bullets script before the next bullet. `RichHtml` now
collapses `<br>` runs to one break inside `<details>` only. Relationship/Lust cards
carry inline `padding:15px; margin-bottom:12px` (flex `gap:12px`) against tight text
sections; those exact values on divs are clamped (10px/6px/8px) at render time.
Section padding stays as authored.

### Verification

`bun test` 1125 pass (19 new: header parser, derived patch path, per-chat cheap,
atomic preset creation, length parse/rewrite, prompt editing, gap normalization);
`tsc -b` + `tsc -p tsconfig.test.json` clean; vite build clean. Browser-verified on a
seeded FF 5.8 chat: single-spaced Quests/Physics, clamped bond cards (computed
margin 6px/padding 10px), no scene bar or scene line in derived mode, wizard
preselection + warning + hidden Date/Time step, wizard-created chat landing on the
chosen preset with `stateMode: derived`, and a length-field edit (Max words
600 → 800) persisting into the stored prompt verbatim otherwise.

**Follow-up fixes (same day, from a live 5.8 chat):** the `<br>` collapse had to move
from `<details>`-only to every block container — the menu scripts nest the breaks
inside `<div>`/`<ul>` wrappers (Quests/Physics), and breaks beside block-level
siblings (the ones left around relationship cards) are dropped outright. The RPG Mode
HUD (`FF5 RPG UI - HUD Container`) now renders as a collapsible `<details>` (summary =
its header row, open by default, LATEST pill dropped) like the Internal States
sections; detection is case-insensitive because the script authors "Tactical Choices"
and uppercases it with CSS. The FF scene header a reply opens with is lifted out of
the prose into a quiet pill chip (`.ff-scene-header`, display only). The derived-mode
header parser now matches by content rather than glyph — live replies emit "Day 1 -"
(no `#`) with substituted emoji, which previously stored raw unparseable times.
