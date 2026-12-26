const { contextBridge, ipcRenderer, webUtils } = require('electron')
let targetCallback
let pendingTarget
ipcRenderer.on('xunyan:target', (_event, target) => {
  if (targetCallback) targetCallback(target)
  else pendingTarget = target
})
contextBridge.exposeInMainWorld('xunyan', {
  call: (command, args = {}) => ipcRenderer.invoke('xunyan:call', command, args),
  dropPaths: files => files.map(file => webUtils.getPathForFile(file)).filter(Boolean),
  onChange: callback => {
    const listener = (_event, data) => callback(data)
    ipcRenderer.on('xunyan:changed', listener)
    return () => ipcRenderer.removeListener('xunyan:changed', listener)
  },
  onTarget: callback => {
    targetCallback = callback
    if (pendingTarget) {
      callback(pendingTarget)
      pendingTarget = undefined
    }
    return () => { if (targetCallback === callback) targetCallback = undefined }
  },
})
