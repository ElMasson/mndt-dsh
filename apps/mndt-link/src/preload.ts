/** The window's only door to the program: the gestures of bridge.ts, by name. */
import { contextBridge, ipcRenderer } from 'electron'
import { GESTURES } from './bridge.ts'
import type { WindowState } from './bridge.ts'

contextBridge.exposeInMainWorld('mndt', {
  ...Object.fromEntries(GESTURES.map(name => [name, (argument?: unknown) => ipcRenderer.invoke(`mndt:${name}`, argument)])),
  onState: (listener: (state: WindowState) => void) => { ipcRenderer.on('mndt:changed', (_event, state: WindowState) => { listener(state) }) },
})
