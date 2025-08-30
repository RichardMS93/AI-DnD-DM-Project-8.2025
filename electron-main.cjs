// electron-main.cjs
const { app, BrowserWindow } = require('electron');
const path = require('path');
const { spawn } = require('child_process');

let serverProcess;

function startServer() {
  const basePath = app.isPackaged ? process.resourcesPath : __dirname;
  const serverPath = path.join(basePath, 'server.mjs');
  serverProcess = spawn(process.execPath, [serverPath], { stdio: 'inherit', windowsHide: true });
}

function stopServer() {
  if (serverProcess && !serverProcess.killed) serverProcess.kill();
}

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }
async function waitForPing(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { const res = await fetch(url); if (res.ok) return true; } catch (_) {}
    await delay(500);
  }
  return false;
}

async function createWindow() {
  await waitForPing('http://localhost:3000/ping', 15000);
  const win = new BrowserWindow({
    width: 1100, height: 780,
    webPreferences: { nodeIntegration: false, contextIsolation: true },
    title: 'AI DM Voice'
  });
  await win.loadURL('http://localhost:3000');
  // win.webContents.openDevTools(); // for debugging if needed
}

app.whenReady().then(() => {
  startServer();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', stopServer);
app.on('window-all-closed', () => { stopServer(); if (process.platform !== 'darwin') app.quit(); });
