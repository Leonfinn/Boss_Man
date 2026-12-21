# Real upstream skills, for BOS-3613's import tests

Unchanged copies of four public skills, so `test/skill-import-upstream-bos3613.test.ts` can prove that every way a
skill enters a library stores the real file byte for byte. Each is MIT-licensed; its LICENSE is kept beside it.

| Folder | Source | Commit | What it covers |
|---|---|---|---|
| `obra-superpowers/skills/writing-plans` | https://github.com/obra/superpowers | `22f0b463e7a5e579904dd6211a520321035526f7` | a skill under `skills/<name>/`; `---` lines inside the body |
| `AgriciDaniel-claude-seo/skills/seo-geo` | https://github.com/AgriciDaniel/claude-seo | `b209a0976b2bf5b1363c537c2505a53c2680316f` | a folded (`>`) description, reference files, a 24 KB body, steps that use the plugin root's scripts |
| `phuryn-pm-skills/pm-execution/skills/create-prd` | https://github.com/phuryn/pm-skills | `9af7bfd0bc47fdad43c2eaa7a43cd13918e7aaef` | a quoted description; a plugin-root layout (`<plugin>/skills/<name>/`) |
| `blader-humanizer` (repository root) | https://github.com/blader/humanizer | `a32f24407364c74c812b43c15926d638bee1e072` | a `SKILL.md` at the repository root; a literal (`\|`) description; a 33 KB body |

Only the skill's own folder (and the repository's LICENSE) is copied, not the rest of each repository.
