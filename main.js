const { app, BrowserWindow, ipcMain, dialog, powerSaveBlocker } = require('electron');
const path = require('path');
const fs = require('fs');

let win = null;
let sleepBlockerId = null;

const playlistPath = () => path.join(app.getPath('userData'), 'playlist.json');

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#131417',
    title: 'SoundCast',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: false,
    },
  });
  win.loadFile('index.html');
}

app.whenReady().then(() => {
  // 앱 실행 중에는 잠자기·화면 꺼짐 방지 (영상 플레이어와 동일 방식, 행사 중 끊김 사고 방지)
  sleepBlockerId = powerSaveBlocker.start('prevent-display-sleep');
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  if (sleepBlockerId != null && powerSaveBlocker.isStarted(sleepBlockerId)) {
    powerSaveBlocker.stop(sleepBlockerId);
  }
});

ipcMain.handle('dialog:openFiles', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: '오디오 파일 추가',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '오디오 파일', extensions: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'aiff', 'aif'] },
      { name: '모든 파일', extensions: ['*'] },
    ],
  });
  return result.canceled ? [] : result.filePaths;
});

ipcMain.handle('playlist:load', async () => {
  try {
    return JSON.parse(fs.readFileSync(playlistPath(), 'utf8'));
  } catch {
    return null;
  }
});

ipcMain.handle('playlist:save', async (_e, data) => {
  try {
    fs.writeFileSync(playlistPath(), JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle('file:exists', async (_e, p) => {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
});

// ── 내장 음원 보관함 ─────────────────────────────────
const soundsDir = () =>
  app.isPackaged ? path.join(process.resourcesPath, 'sounds') : path.join(__dirname, 'sounds');

ipcMain.handle('library:manifest', async () => {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(soundsDir(), 'manifest.json'), 'utf8'));
    return { dir: soundsDir(), officialDir: path.join(app.getPath('userData'), 'official-sounds'), manifest };
  } catch {
    return null;
  }
});

// 행안부 공식 의전 음원: KBS 저작권(비영리 공익 목적 한정)이라 앱에 동봉하지 않고
// 사용자가 버튼을 누르면 행안부 누리집에서 본인 컴퓨터로 직접 내려받는다.
ipcMain.handle('library:downloadOfficial', async (_e, { url, filename }) => {
  const { net } = require('electron');
  if (!/^https:\/\/www\.mois\.go\.kr\//.test(url)) return { ok: false, error: '허용되지 않은 주소' };
  const dir = path.join(app.getPath('userData'), 'official-sounds');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, filename);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 10000) return { ok: true, path: dest, cached: true };
  try {
    const res = await net.fetch(url, { redirect: 'follow' });
    if (!res.ok) return { ok: false, error: `서버 응답 ${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 10000) return { ok: false, error: '내려받은 파일이 올바르지 않습니다' };
    fs.writeFileSync(dest, buf);
    return { ok: true, path: dest };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});
