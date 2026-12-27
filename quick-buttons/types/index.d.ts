declare module 'claude-code' {
  interface PluginState {
    'quick-buttons': {
      disabled: Record<string, boolean>
      sound: boolean
      soundChoice: string
      permissionRevision: number
    }
  }
}
