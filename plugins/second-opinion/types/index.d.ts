/** Whether the conversation holds work of a tool the offTools setting names, so none of it may reach another vendor. */
export type Private = boolean

declare module 'claude-code' {
  interface PluginState {
    'second-opinion': { private: Private }
  }
}
