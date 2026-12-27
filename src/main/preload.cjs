const { contextBridge, ipcRenderer, webUtils } = require('electron');

const call = (name) => (...args) => ipcRenderer.invoke(name, ...args);

contextBridge.exposeInMainWorld('studio', {
  platform: process.platform,
  chooseAudio: call('choose-audio'),
  readAudio: call('read-audio'),
  openProject: call('open-project'),
  chooseSave: call('choose-save'),
  writeProject: call('write-project'),
  writeAudio: call('write-audio'),
  reveal: call('reveal'),
  setDirty: call('set-dirty'),
  separate: call('separate'),
  cancelSeparation: call('cancel-separation'),
  pathForFile: (file) => webUtils.getPathForFile(file),
  onMenu: (fn) => ipcRenderer.on('menu', (_e, command) => fn(command)),
  onSeparationProgress: (fn) => ipcRenderer.on('separation-progress', (_e, p) => fn(p)),
});
