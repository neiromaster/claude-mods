export interface UiStrings {
  on: string
  off: string
  language: string
  close: string
  settings: string
  hint: string
  buttons: string
  label: string
  permissionTitle: string
  sendAsUser: string
  commandWarning: string
  sendOnce: string
  runOnce: string
  remember: string
  cancel: string
  changed: string
  blocked: string
  failed: string
  notSaved: string
  permissionUnknown: string
  approvals: string
  resetProject: string
  resetAll: string
  confirmReset: string
  saveFailed: string
  saveUnknown: string
  displayFailed: string
  settingsBusy: string
  previewFailed: string
  languageFailed: string
  resetFailed: string
  sound: string
  [key: `sound${string}`]: string | undefined
}

export type Locales = Record<string, Partial<UiStrings>>

// Built-in strings are the fallback; locales.json overrides any field
// per language. The ru entry is localization data, not code.
const BUILTIN_UI: Record<string, UiStrings> = {
  ru: {
    permissionTitle: 'Проектная кнопка',
    sendAsUser: 'Отправить от вашего имени',
    commandWarning: 'Движок может выбрать личную команду с тем же именем.',
    sendOnce: 'Отправить один раз',
    runOnce: 'Выполнить один раз',
    remember: 'Отправить и запомнить',
    cancel: 'Отмена',
    changed: 'Действие изменилось. Нажмите снова.',
    blocked: 'Не удалось проверить команду проекта',
    failed: 'Ошибка действия кнопки',
    notSaved: 'Разрешение не сохранено',
    permissionUnknown: 'Разрешение могло сохраниться. Сбросьте разрешения проекта в настройках',
    approvals: 'Разрешения проекта',
    resetProject: 'Сбросить для проекта',
    resetAll: 'Сбросить все разрешения',
    confirmReset: 'Подтвердить сброс для всех проектов',
    saveFailed: 'Не удалось сохранить настройку. Повторите попытку.',
    saveUnknown: 'Не удалось проверить сохранение настройки.',
    displayFailed: 'Не удалось обновить интерфейс. Откройте настройки заново.',
    settingsBusy: 'Меняется язык. Повторите позже.',
    previewFailed: 'Не удалось воспроизвести звук',
    languageFailed: 'Не удалось изменить язык.',
    resetFailed: 'Не удалось сбросить. Повторите.',
    on: 'вкл',
    off: 'выкл',
    language: 'язык',
    close: 'закрыть',
    settings: 'настройки',
    hint: 'Esc — закрыть · Tab/клик — переключить',
    buttons: 'кнопки',
    label: 'Русский',
    sound: 'звук',
    soundAttention: 'Сигнал внимания',
    soundCelesta: 'Челеста',
    soundDoorbell: 'Дверной звонок',
    soundPiano: 'Рояль',
    soundRising: 'Восходящий звон',
    soundVibraphone: 'Вибрафон',
  },
  en: {
    permissionTitle: 'Project button',
    sendAsUser: 'Send as you',
    commandWarning: 'The engine may run a personal command with the same name.',
    sendOnce: 'Send once',
    runOnce: 'Run once',
    remember: 'Send and remember',
    cancel: 'Cancel',
    changed: 'Action changed. Click again.',
    blocked: 'Cannot verify project command',
    failed: 'Button action failed',
    notSaved: 'Permission not saved',
    permissionUnknown: 'Permission may have been saved. Reset project permissions in settings.',
    approvals: 'Project approvals',
    resetProject: 'Reset this project',
    resetAll: 'Reset all approvals',
    confirmReset: 'Confirm reset for all projects',
    saveFailed: 'Could not save setting. Try again.',
    saveUnknown: 'Could not verify the saved setting.',
    displayFailed: 'Could not refresh the display. Reopen settings.',
    settingsBusy: 'Changing language. Try again shortly.',
    previewFailed: 'Could not play sound',
    languageFailed: 'Could not change language.',
    resetFailed: 'Reset failed. Retry.',
    on: 'on',
    off: 'off',
    language: 'language',
    close: 'close',
    settings: 'settings',
    hint: 'Esc — close · Tab/click — toggle',
    buttons: 'buttons',
    label: 'English',
    sound: 'sound',
    soundAttention: 'Attention signal',
    soundCelesta: 'Celesta',
    soundDoorbell: 'Doorbell',
    soundPiano: 'Grand piano',
    soundRising: 'Rising chime',
    soundVibraphone: 'Vibraphone',
  },
}

export function uiStringsFor(
  loaded: Locales | undefined,
  lang: string | undefined,
): UiStrings {
  const key = lang ?? 'en'
  const base = BUILTIN_UI[key] ?? { ...BUILTIN_UI.ru!, label: key }
  const over = (loaded?.[key] ?? {}) as Partial<UiStrings>
  return { ...base, ...over, label: over.label ?? base.label }
}

export function languageOptions(locales: Locales) {
  const combined = { ...BUILTIN_UI, ...locales }
  return Object.keys(combined).map(code => ({
    value: code,
    label: uiStringsFor(locales, code).label,
  }))
}
