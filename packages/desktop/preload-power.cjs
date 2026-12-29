const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("sbotPower", {
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("power:state", listener);
    return () => ipcRenderer.removeListener("power:state", listener);
  },
  ready: () => ipcRenderer.send("power:ready"),
  heartbeat: () => ipcRenderer.send("power:heartbeat"),
  skip: () => ipcRenderer.send("power:skip"),
});
