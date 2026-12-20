'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = new Set([
  'connect', 'scan', 'prepareAnalysis', 'saveMeasurements', 'applyCorrections', 'applyLook',
  'createTemplate', 'setAutoEnabled', 'autoSetup', 'restoreOriginal', 'listGalleryStills', 'useGalleryStill', 'findTemplateInGallery', 'pickTemplateFile', 'applyTemplate', 'resetClip', 'setLocked', 'setCamera', 'forgetAnalysis',
  'checkProject', 'fixProject', 'dumpCurrentClip', 'getSettings', 'saveSettings', 'cancel',
  'testSliders', 'checkUpdate', 'installUpdate', 'reloadPanel', 'applyOutput',
]);

contextBridge.exposeInMainWorld('ag', {
  invoke: async (channel, ...args) => {
    if (!CHANNELS.has(channel)) throw new Error(`Unbekannter Kanal: ${channel}`);
    const res = await ipcRenderer.invoke(`ag:${channel}`, ...args);
    if (!res.ok) throw new Error(res.error);
    return res.data;
  },
  onProgress: (cb) => ipcRenderer.on('ag:progress', (_e, data) => cb(data)),
});
