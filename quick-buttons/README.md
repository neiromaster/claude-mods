# quick-buttons

A Claude Code mod that draws quick prompt buttons in the band directly above
the prompt input. A text button submits its approved text as the user's own words
(`$.prompt.submit` with `asUser: true`); if a turn is running, the message is
queued and sent once the session is idle. A ⚙ button opens a settings pane,
and a completion chime plays when a turn finishes.

## Install

From a Claude Code session:

```
/plugin install quick-buttons --marketplace neiromaster/claude-mods
```

Answer `y` to add the marketplace, then pick the user scope. Or from a shell:

```
claude plugin install quick-buttons --marketplace neiromaster/claude-mods
```

## Usage

- Click a button, or focus the band with `Ctrl+X Tab` and press `Enter`/`Space`
  (`Tab`/arrows move between buttons).
- `Ctrl+X Ctrl+A` collapses or expands the band.
- The ⚙ button (or the `/buttons-config` command) opens a settings pane.
- 🔔/🔕 toggles the completion sound.

## Buttons (three catalog layers)

The visible catalog is merged from three `buttons` arrays, in order:

1. **Shipped defaults** — `buttons.json` in the plugin folder;
2. **Global** — `~/.claude/quick-buttons.buttons.json` (your buttons in every
   project);
3. **Project** — `.claude/quick-buttons.json` in the project root (buttons for
   this project only, shareable with the repo).

Later layers override entries with the same `id` (in place, order preserved)
and append new ids. Missing files are skipped; if no layer provides anything,
no buttons are drawn at all. `buttons.schema.json` gives editors validation
and autocomplete — point `$schema` at it from any of the files.

### Project button permissions

Shipped and global buttons still run in one click. A project that only reorders
an existing button by ID keeps that behavior. A new project ID or any project
override (including a label or translation) requires confirmation. A later
ID-only entry cannot undo an override. The ID `settings` is reserved for the built-in
settings button. You can use `sound` for a custom action independently of the bell.

For UI automation, catalog buttons now use `catalog-button:<id>` instead of `<id>`.
Settings rows use `catalog-row:<id>` and their switches use `catalog-toggle:<id>`
instead of `<id>-toggle`. Built-in keys, catalog IDs, visibility settings and
saved approvals are unchanged.

The confirmation pane shows the project file, ID, label and exact message or
command. Quotes and escape sequences make control characters visible; they
are not added to the message. Scroll to read long values. Cancel or close the
pane before submission to stop the message, even while the approval is
being saved. Once submission starts, closing the pane cannot recall it.
If the action changes before confirmation, click again.

- **Send once** submits the displayed text as you. **Send and remember**
  approves only that button. A different path, any change to the project file
  (even whitespace), or a change to the effective label or text requires a
  new approval. A change seen by the button bar or the open settings pane
  invalidates every approval in the file, even if you restore the original.
- **Run once** is the only option for eligible project commands. Claude Code
  2.1.358 reports personal and project commands as `user`. It may choose a
  personal command with the same name. The preview covers the invocation,
  not what the command does. If in doubt, cancel.

A project command needs one exact `user` entry in the command list and one
regular, non-linked `.claude/commands/<name>.md` or
`.claude/skills/<name>/SKILL.md` under the session root. Use a bare name
(letters A–Z or a–z, digits, `_`, `-`, `.` except `.` or `..`) followed by
optional space-separated arguments. A `project:` prefix or a directory of
Markdown files no longer qualifies. A failed check blocks the action instead
of sending the fallback text. These rules also apply to inherited commands
whose buttons the project changes.

### Managing approvals

Open ⚙ or `/buttons-config` to see the current project count, reset this
project or reset all projects (with confirmation). The mod stores button IDs,
SHA-256 fingerprints, timestamps and random save IDs in its own local store,
not raw paths or prompts. Each approval expires after 90 days without use. A daily sweep at
session start removes expired entries without scanning project directories.
The store retains up to 100 recently used projects and 256 KiB of approval
data, dropping old approvals first.

An identical file restored at the same path can match an existing approval
if the mod never saw it disappear. A reset is durable only after a successful
write. If it fails, automatic approvals are suspended in this session; retry
the reset, since other sessions or a restart can still see the old record.

Cancelling a save removes only that save, not an independent approval from
another window. Another window may see it briefly before removal. If the
session exits during removal or the store fails, the approval may remain.
Reset the project's approvals in settings if you are unsure. Cancellation
does not restore approvals replaced by a language change or dropped to meet
storage limits.

If the store cannot save an approval, the explicitly confirmed message can
still be sent once. A conflicting approval or reset stops submission. If the
mod cannot tell whether a save succeeded, it warns you and suspends automatic
approvals in this session until a successful reset. It never retries a message.

### Button fields

Each entry: `id`, optional `title` (fallback label), `titles` (per-language labels,
e.g. `{ "ru": "да", "es": "sí" }`), and how pressing submits:

- `texts` — per-language prompt, e.g.
  `{ "ru": "Покажи подсказку", "en": "Show the hint" }`;
- `text` — a single prompt for every language;
- `command` — slash command name, submitted as `/<command>`.

Precedence: `texts[active language]` → `text` → the label in the active
language; `command` overrides all of them. With none of them, pressing
submits the label itself.

**`title` is optional.** An entry with only an `id` keeps its position but
inherits `title`, `titles`, `text`, `texts` and `command` from the lower
layers that define the same id — handy for reordering shipped buttons in
your global/project file:

```json
{ "buttons": [{ "id": "quick-buttons-compact" }, { "id": "quick-buttons-yes" }] }
```

If no layer provides a title for the id, the id itself is used as the label.
Shipped ids are prefixed `quick-buttons-` (`quick-buttons-yes`,
`quick-buttons-continue`, `quick-buttons-commit`, `quick-buttons-compact`)
to keep your own ids conflict-free.

Example — a project file adding a code-review button:

```json
{
  "buttons": [
    {
      "id": "review",
      "title": "review",
      "titles": { "ru": "ревью", "es": "revisión" },
      "command": "review"
    }
  ]
}
```

Common operations:

- **Add** — append an entry to the topmost layer you use (global for buttons
  in every project, project for this one);
- **Remove** — delete its entry from the layer that defines it (the shipped
  `buttons.json` for the defaults). To hide a button without deleting it,
  toggle it off in the settings pane — the flag lives in `$.store` and
  survives plugin updates;
- **Reorder** — arrange the entries in your topmost layer in the desired
  order; it defines the band order;
- **Apply** — run `/reload-plugins` or restart the session to apply all catalog
  edits. The band may pick up changes to global and project files sooner.
  The mod rereads all layers before running a button and rejects stale
  actions. Visibility toggles in settings apply instantly.

## For agents

When the user asks you to add, remove or reorder buttons, edit the catalog
files — not the plugin:

- **Never** edit the shipped `buttons.json` inside the installed plugin
  folder (`.claude/plugins/...`) — plugin updates overwrite it. Use the
  catalog layers instead.
- Pick the file by scope: `~/.claude/quick-buttons.buttons.json` for buttons
  in every project, `.claude/quick-buttons.json` in the project root for this
  project only. Create it if missing (`{ "buttons": [ ... ] }`, with
  `$schema` pointing at `buttons.schema.json` in the plugin folder).
- To **reorder shipped buttons**, list them in the topmost layer as id-only
  entries: `{ "id": "quick-buttons-compact" }` — definitions come from the
  lower layer automatically.
- To **hide a shipped button**, make it id-only too and rely on the settings
  pane toggle (`$.store`) — a hidden flag survives plugin updates.
- Tell the user to run `/reload-plugins` (or restart the session) after you
  edit any catalog file.

## Settings pane

The ⚙ button (or the `/buttons-config` command) opens a settings pane:

- 🌐 language — every pane string is localized;
- 🔘 buttons — per-button visibility toggles (stored in `$.store`, survive
  plugin updates);
- 🔊 sound — completion chime on/off.

Visibility and sound changes appear immediately and save in click order. If a
save fails, the plugin warns you and keeps later changes. Changing language
waits for pending saves. Esc or the close button dismisses the pane without
cancelling those saves. A forced reload or exit can interrupt pending writes.

Visibility is shared by button ID across projects. Two sessions can change
different buttons without undoing each other's changes. For the same setting,
the last successful write wins. Reopen settings to pick up changes from another
session; open windows don't synchronize continuously.

## Locales (locales.json)

Pane strings live in `locales.json` — per language, overridable without
touching code (`locales.schema.json` gives editors validation). Built-in
`ru`/`en` strings are the fallback; a locale overrides any field per language,
and **adding a key adds a language to the picker** in the settings pane.

```json
{
  "$schema": "./locales.schema.json",
  "ru": { "label": "Русский" },
  "en": { "label": "English" },
  "es": {
    "label": "Español",
    "on": "activado",
    "off": "desactivado",
    "language": "idioma",
    "close": "cerrar",
    "settings": "ajustes",
    "hint": "Esc — cerrar · Tab/clic — alternar",
    "buttons": "botones",
    "sound": "sonido"
  },
  "fr": {
    "label": "Français",
    "on": "activé",
    "off": "désactivé",
    "language": "langue",
    "close": "fermer",
    "settings": "réglages",
    "hint": "Échap — fermer · Tab/clic — basculer",
    "buttons": "boutons",
    "sound": "son"
  }
}
```

Shipped languages: **ru**, **en**, **es**, **fr** — the picker lists every
language that has an entry here or in the built-in fallback.

Fields: `label` (picker name), `on`/`off` (toggle state words), `language`,
`close`, `settings`, `buttons` (section/labels), `hint` (bottom line).

**Adding a language — three places:**

1. `locales.json` — the strings block (this also adds the language to the
   pane's picker);
2. `plugin.json` → `userConfig.language.options` — so `/config` accepts it;
3. `buttons.json` — optional `titles`/`texts` keys for translated buttons.

## Completion sound

When a main-loop turn finishes (5s or longer, not interrupted, no subagents),
the selected completion sound plays. The 🔔/🔕 button in the band or the 🔊
row in the settings pane toggles sound on/off (persisted in `$.store`); the
🔊 picker in the settings pane chooses *which* sound plays — selecting an
entry previews it after saving, even if turn sounds are off. If playback
reports an error, the picker warns you and keeps your choice. Automatic
notifications fail silently.

**Sounds are auto-discovered:** every `.wav`, `.mp3`, `.ogg`, `.flac` or
`.aiff` file in the plugin's `assets/` folder becomes a picker entry, labeled
by its base name (`chime.wav` → *Chime*). A language may override the label
with a `sound<Name>` key in `locales.json` (`chime` → `"soundChime"`).
The choice is stored by sound id, so removing a file simply falls back to
the shipped `chime.wav`.

Each notification uses one playback route:

- macOS, sessions with an app attached, hosted or remote workspaces and
  unknown platforms use Claude Code's built-in audio. The engine can silently
  skip a clip. App forwarding requires a PCM WAV of at most 1 MiB. With no
  attached surface, the mod skips playback.
- Linux terminals use the first installed player in format order: `mpg123`,
  `mpg321`, `ffplay`, `mpv`, `paplay`, `pw-play` for MP3; `paplay`, `aplay`,
  `pw-play`, `ffplay`, `mpv` for WAV; `ffplay`, `mpv`, `pw-play`, `paplay`
  for other formats. Codec support varies. A player that fails after launch
  may already have played part of the clip, so the mod doesn't try another.
- Windows terminals use PowerShell and WPF MediaPlayer. WSL converts the
  file path with `wslpath -w` first. Only WSL tries a Windows system sound
  if conversion returns no usable path or the file fails to open before
  playback. A timeout or an ambiguous failure doesn't trigger a second sound.

The hook waits for external players, with an eight-second budget shared by
all process calls for one notification. Long clips may be cut short.

## Setup

Options: `language` and `show_settings` (both in `/config`). Everything else
works out of the box. Requires Claude Code 2.1.287+ (mods). Draw on the
`terminal` and `desktop` surfaces; nothing draws under `claude -p`, the Agent
SDK, or cloud sessions — that is platform behavior, not a bug.
