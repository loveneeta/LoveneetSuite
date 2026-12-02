/**
 * Secure Electron Preload Script for Loveneet Suite
 * Enforces context isolation and validated IPC communication.
 */

const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  isElectron: true,
  platform: process.platform,

  // Window Controls
  window: {
    minimize: () => ipcRenderer.invoke("window:minimize"),
    maximize: () => ipcRenderer.invoke("window:maximize"),
    close: () => ipcRenderer.invoke("window:close")
  },

  // Native Windows File Dialogs
  dialog: {
    showOpenDialog: (options) => ipcRenderer.invoke("dialog:showOpenDialog", options),
    showSaveDialog: (options) => ipcRenderer.invoke("dialog:showSaveDialog", options)
  },

  // Native Filesystem Helpers
  fs: {
    openPath: (folderPath) => ipcRenderer.invoke("fs:openPath", folderPath),
    exists: (targetPath) => ipcRenderer.invoke("fs:exists", targetPath),
    mkdir: (folderPath) => ipcRenderer.invoke("fs:mkdir", folderPath),
    scanOfficeFiles: (folderPath, includeSubfolders) => ipcRenderer.invoke("fs:scanOfficeFiles", { folderPath, includeSubfolders }),
    writeFile: (targetPath, bufferBase64) => ipcRenderer.invoke("fs:writeFile", { targetPath, bufferBase64 }),
    readFile: (targetPath) => ipcRenderer.invoke("fs:readFile", targetPath),
    showItemInFolder: (fullPath) => ipcRenderer.invoke("fs:showItemInFolder", fullPath),
    getPathForFile: (file) => {
      try {
        return webUtils && typeof webUtils.getPathForFile === "function" ? webUtils.getPathForFile(file) : (file && file.path ? file.path : "");
      } catch {
        return file && file.path ? file.path : "";
      }
    }
  },

  // Persistent Local SQLite Database
  db: {
    query: (sql, params) => ipcRenderer.invoke("db:query", { sql, params }),
    execute: (sql, params) => ipcRenderer.invoke("db:execute", { sql, params }),
    transaction: (operations) => ipcRenderer.invoke("db:transaction", operations),
    getStats: () => ipcRenderer.invoke("db:getStats"),
    backup: (destPath) => ipcRenderer.invoke("db:backup", destPath),
    restore: (srcPath) => ipcRenderer.invoke("db:restore", srcPath)
  },

  // Native High-Speed File Collector & Compressor Engine
  collector: {
    scan: (options) => ipcRenderer.invoke("collector:scan", options),
    collect: (options) => ipcRenderer.invoke("collector:collect", options),
    cancel: () => ipcRenderer.invoke("collector:cancel"),
    onProgress: (callback) => {
      const listener = (event, data) => callback(data);
      ipcRenderer.on("collector:progress", listener);
      return () => ipcRenderer.removeListener("collector:progress", listener);
    }
  },

  // Synchronization Service
  sync: {
    getStatus: () => ipcRenderer.invoke("sync:getStatus"),
    queueChange: (change) => ipcRenderer.invoke("sync:queueChange", change),
    getPending: () => ipcRenderer.invoke("sync:getPending"),
    triggerSync: () => ipcRenderer.invoke("sync:triggerSync")
  },

  // Desktop Application Auto-Updater
  updater: {
    getStatus: () => ipcRenderer.invoke("updater:getStatus"),
    checkForUpdates: () => ipcRenderer.invoke("updater:check"),
    downloadUpdate: () => ipcRenderer.invoke("updater:download"),
    quitAndInstall: () => ipcRenderer.invoke("updater:quitAndInstall"),
    onStatusChange: (callback) => {
      const listener = (event, status) => callback(status);
      ipcRenderer.on("updater:statusChanged", listener);
      return () => ipcRenderer.removeListener("updater:statusChanged", listener);
    }
  },

  // Native Image Extractor Pro Engine
  imageExtractor: {
    inspect: (files) => ipcRenderer.invoke("imageExtractor:inspect", files),
    getJob: (jobId) => ipcRenderer.invoke("imageExtractor:getJob", jobId),
    cancelJob: (jobId) => ipcRenderer.invoke("imageExtractor:cancelJob", jobId),
    extract: (sessionId, settings) => ipcRenderer.invoke("imageExtractor:extract", { sessionId, settings }),
    getMediaDataUrl: (sessionId, imageId, kind) => ipcRenderer.invoke("imageExtractor:getMediaDataUrl", { sessionId, imageId, kind }),
    buildZip: (sessionId) => ipcRenderer.invoke("imageExtractor:buildZip", sessionId),
    buildReport: (sessionId, format, reportRows) => ipcRenderer.invoke("imageExtractor:buildReport", { sessionId, format, reportRows }),
    getHistory: () => ipcRenderer.invoke("imageExtractor:getHistory"),
    deleteSession: (sessionId) => ipcRenderer.invoke("imageExtractor:deleteSession", sessionId)
  }
});
