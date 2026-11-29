import { contextBridge, ipcRenderer } from "electron";

/** The first-run page's calls (A96/A117): probe an address (with optional Stealth API Gate key), then accept it. */
contextBridge.exposeInMainWorld("jarvySetup", {
  probe: (address: string, gateKey = "") =>
    ipcRenderer.invoke("setup:probe", String(address).slice(0, 500), String(gateKey ?? "").slice(0, 256)),
  accept: (address: string) => ipcRenderer.invoke("setup:accept", String(address).slice(0, 500)),
  chinese: ipcRenderer.sendSync("setup:chinese") as boolean,
});
