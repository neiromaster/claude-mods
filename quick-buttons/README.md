# quick-buttons

A Claude Code mod that draws quick prompt buttons in the band directly above
the prompt input. A text button submits its approved text as the user's own words
(`$.prompt.submit` with `asUser: true`); if a turn is running, the message is
queued and sent once the session is idle. A ⚙ button opens a settings pane,
and an optional sound signals the end of longer turns.

## Install

From a Claude Code session:

```
/plugin install quick-buttons --marketplace neiromaster/claude-mods
```

Answer `y` to add the marketplace, then pick the user scope. Or from a shell:

```
claude plugin install quick-buttons --marketplace neiromaster/claude-mods
```

## Update

If you're updating from 1.9.3 or older, read the [2.0.0 migration notes](CHANGELOG.md#200)
first, especially if your project uses slash commands. For a user-scope installation
from the Git marketplace:

```sh
claude plugin marketplace update claude-mods
claude plugin update quick-buttons@claude-mods --scope user
claude plugin list
```

Use the same scope as the installation (`project` or `local` if applicable).
Check that `quick-buttons@claude-mods` shows version `2.0.1` and restart Claude
Code. Updating the marketplace alone refreshes the catalog, not the installed
code. You don't need to delete the cache or copy settings by hand.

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

Later layers override fields by `id`. Translations merge by language.
The highest non-empty layer sets the order. Remaining IDs follow in the
order they first appeared, starting with shipped defaults. Missing files
and empty arrays do not clear lower layers. Even with no catalog entries,
the built-in ⚙ and bell normally remain. If ⚙ is hidden by `show_settings`
or a visibility setting and no other buttons are visible, the band is hidden.
You can still use `/buttons-config`. For editor validation and autocomplete,
point `$schema` at [buttons.schema.json](buttons.schema.json).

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

For example, change `"command": "project:review"` to `"command": "review"`
only after checking the registry and local definition (for example,
`.claude/commands/review.md`). Renaming a command reference does not create
that file or resolve a conflict with a personal command.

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

With the shipped defaults and no other overrides, this gives **compact → yes →
continue → commit** before the built-in controls.

If no layer provides a title for the id, the id itself is used as the label.
Shipped ids are prefixed `quick-buttons-` (`quick-buttons-yes`,
`quick-buttons-continue`, `quick-buttons-commit`, `quick-buttons-compact`)
to keep your own ids conflict-free.

Example — a project file for an eligible local `review` command:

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
- **Remove** — delete your global or project entry. A lower-layer definition
  with the same ID may reappear. To hide a shipped button, use its visibility
  toggle in settings. Do not edit the installed copy;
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
- To **hide a shipped button**, direct the user to its switch in settings.
  An ID-only entry changes the order, not visibility.
- Tell the user to run `/reload-plugins` (or restart the session) after you
  edit any catalog file.

## Settings pane

The ⚙ button (or the `/buttons-config` command) opens a settings pane:

- 🌐 language — every pane string is localized;
- 🔘 buttons — per-button visibility toggles (stored in `$.store`, survive
  plugin updates);
- 🔊 sound — turn notifications on/off and choose a sound;
- approvals — review the count and reset saved approvals.

Visibility and sound changes appear immediately and save in click order. If a
save fails, the plugin warns you and keeps later changes. Changing language
waits for pending saves. Esc or the close button dismisses the pane without
cancelling those saves. A forced reload or exit can interrupt pending writes.

Visibility is shared by button ID across projects. Two sessions can change
different buttons without undoing each other's changes. For the same setting,
the last successful write wins. Reopen settings to pick up changes from another
session; open windows don't synchronize continuously. If a refresh fails
after a save, reopen settings to verify what was stored.

## Locales (for contributors)

Choose Russian, English, Spanish or French in settings. To add a language,
edit the source files, not the installed plugin cache:

1. Add the language to [locales.json](locales.json). This adds it to the
   picker. Use [locales.schema.json](locales.schema.json) for the full list
   of fields, including approval messages and sound names. Missing strings
   fall back to the built-in language pack (Russian for unknown languages).
2. Add the language code to `userConfig.language.options` in
   `.claude-plugin/plugin.json` so `/config` accepts it.
3. Optionally add `titles` and `texts` translations in `buttons.json`.

## Completion sound

The bell and the settings switch control all automatic sounds:

- A permission prompt shown in the terminal beside the transcript rings once
  as soon as it appears, including requests forwarded from a subagent.
  Fullscreen prompts shown without the transcript aren't exposed to this mod.
- A question dialog rings once if it opens at least five seconds into the
  main turn, even if subagents are still working.
- A main turn lasting at least five seconds rings once the session is idle,
  after any background subagents finish. Aborted turns and individual
  subagent completions don't ring.

Selecting a sound previews it after a verified save, even when notifications
are off. A newer choice supersedes an older preview. Playback errors in the
picker leave the saved choice intact; automatic failures are silent.

**Attention signal** (`attention.wav`) is the default, not a startup sound.
You can also choose Celesta, Doorbell, Grand piano, Rising chime or Vibraphone.
All six [CC0 recordings](assets/CREDITS.md) come with the plugin. No separate
download or license acceptance is required. If a saved sound is missing, the
plugin uses Attention signal, then the first available sound. If the list is
empty, nothing plays. Your sound on/off setting is unchanged.

For contributors: the picker discovers `.wav`, `.mp3`, `.ogg`, `.flac` and
`.aiff` files in `assets/`. Use simple filenames and translate their labels
in `locales.json` (`attention.wav` → `soundAttention`).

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

The `/config` options are `language` and `show_settings`. Quick Buttons was
tested with Claude Code 2.1.358. The button bar needs an interactive surface;
`claude -p` does not display it.

## License

Quick Buttons code and documentation are licensed under the [MIT License](LICENSE).
The six bundled audio recordings are covered separately by [CC0 1.0](assets/CREDITS.md).
