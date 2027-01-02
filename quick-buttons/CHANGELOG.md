# Quick Buttons changelog

## 2.0.2

- Tool permission prompts shown alongside the terminal transcript now play one
  sound as soon as they appear, including requests forwarded from a subagent in
  auto mode. The bell still controls whether the sound plays; permission
  decisions are unchanged.

## 2.0.1

- Quick Buttons plays one completion sound once the main agent and all subagents
  are done. A question dialog can still play a sound while subagents are active.
  Both signals require at least five seconds from the start of the main turn.

## 2.0.0

### Before upgrading from 1.9.3

Several builds shared version 1.9.3. You may already have some of these changes.
[Update the marketplace and the plugin](README.md#update), then restart Claude Code.

- **Project buttons now ask for confirmation.** You can remember a text action
  per button. Changing the project file invalidates its approvals. Reordering
  an existing trusted button by ID alone does not require confirmation.
- **Project commands run once per confirmation.** Replace `project:review` with
  `review` only if you have the matching local command or skill. A directory
  alone no longer qualifies. A failed check blocks the action instead of sending
  text. A personal command can share the name, so check for conflicts before
  running it. See [command requirements](README.md#project-button-permissions).
- **UI automation:** use `catalog-button:<id>` for a button, `catalog-row:<id>`
  for its settings row and `catalog-toggle:<id>` for its switch. Catalog IDs,
  visibility settings and built-in control keys have not changed.
- **Sounds:** six [CC0 recordings](assets/CREDITS.md) replace Chime,
  Notification and Stop. If your selection is no longer available, you'll hear
  Attention signal unless sound is off. Pick another sound in settings.

### Other changes

- Settings save in click order. Changes to different buttons in two windows
  no longer overwrite each other. An uncertain save or refresh shows a warning.
- Cancelling a pending approval attempts to remove only that save. Settings
  can reset approvals for one project or all projects.
- Completion notifications avoid duplicate playback and skip stale previews.
- The button bar and settings reuse bundled catalogs and translations while
  still checking global and project files on each redraw. Duplicate IDs no
  longer draw duplicate buttons. A custom `sound` button works beside the bell.
