import { contextBridge, ipcRenderer } from 'electron';
import { COMMANDS, type DockSSHBridge, type AppEvent } from '../shared/types';
const allowed = new Set<string>(COMMANDS);
const bridge: DockSSHBridge = {
  invoke(method, args) {
    if (!allowed.has(method)) return Promise.reject(new Error('不支持的操作'));
    return ipcRenderer.invoke('dockssh:command', method, args);
  },
  subscribe(listener) {
    const wrapped = (_event: Electron.IpcRendererEvent, event: AppEvent) => listener(event);
    ipcRenderer.on('dockssh:event', wrapped);
    return () => ipcRenderer.removeListener('dockssh:event', wrapped);
  }
};
contextBridge.exposeInMainWorld('dockssh', bridge);
