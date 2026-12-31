import { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, session, shell, systemPreferences } from 'electron';
import { execFile } from 'node:child_process';
import { rmSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { cancelSeparation, enhanceVoice, findSpeakers, separate } from './separation.js';

const SRC = fileURLToPath(new URL('..', import.meta.url));
const AUDIO_EXT = ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus', 'mp4', 'm4v', 'mov'];
const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'webp'];
const TEXT_EXT = ['lrc', 'srt', 'vtt', 'txt'];
const PROJECT_EXT = '8daudio';
const VENDOR = { '/vendor/mediabunny.mjs': '../node_modules/mediabunny/dist/bundles/mediabunny.min.mjs' }; // 画面側で使うライブラリ
const isMac = process.platform === 'darwin';

let win = null;
let dirty = false;
const writable = new Set(); // 保存ダイアログで選ばれたパスにだけ書き込みを許す
let batchFolder = null;

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

const userFile = (...parts) => path.join(app.getPath('userData'), ...parts);
const autosaveFile = () => userFile('autosave.8daudio');
let closing = false;

function createWindow() {
  closing = false;
  dirty = false;
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 620,
    backgroundColor: '#15171c',
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    webPreferences: { preload: path.join(SRC, 'main/preload.cjs') },
  });
  win.loadURL('app://studio/renderer/index.html');
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', (e) => {
    if (!dirty) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      message: '保存していない変更があります',
      detail: '閉じると変更は失われます。',
      buttons: ['キャンセル', '保存せずに閉じる'],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice === 0) e.preventDefault();
  });
  win.on('closed', () => {
    closing = true;
    // 自分で閉じたときは、途中の状態を残さない。異常終了のときだけ残る
    rmSync(autosaveFile(), { force: true });
    cancelSeparation();
    win = null;
  });
}

function buildMenu() {
  const send = (command) => () => win?.webContents.send('menu', command);
  const item = (label, accelerator, command) => ({ label, accelerator, click: send(command) });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'ファイル',
      submenu: [
        item('音声を追加…', 'CmdOrCtrl+I', 'import'),
        { type: 'separator' },
        item('プロジェクトを開く…', 'CmdOrCtrl+O', 'open'),
        item('プロジェクトを保存', 'CmdOrCtrl+S', 'save'),
        item('別名で保存…', 'Shift+CmdOrCtrl+S', 'saveAs'),
        { type: 'separator' },
        item('書き出す…', 'CmdOrCtrl+E', 'export'),
        item('複数の曲をまとめて変換…', 'Shift+CmdOrCtrl+E', 'batch'),
        { type: 'separator' },
        { role: 'close', label: 'ウインドウを閉じる' },
      ],
    },
    {
      label: '編集',
      submenu: [
        item('取り消す', 'CmdOrCtrl+Z', 'undo'),
        item('やり直す', 'Shift+CmdOrCtrl+Z', 'redo'),
        { type: 'separator' },
        { role: 'cut', label: 'カット' },
        { role: 'copy', label: 'コピー' },
        { role: 'paste', label: 'ペースト' },
        { role: 'selectAll', label: 'すべてを選択' },
      ],
    },
    { label: '表示', submenu: [{ role: 'togglefullscreen', label: 'フルスクリーン' }, { role: 'toggleDevTools', label: '開発者ツール' }] },
    { role: 'windowMenu', label: 'ウインドウ' },
  ]));
}

const handle = (name, fn) => ipcMain.handle(name, (_event, ...args) => fn(...args));

handle('choose-audio', async (multiple = true) => {
  const r = await dialog.showOpenDialog(win, {
    properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
    filters: [{ name: '音声ファイル', extensions: AUDIO_EXT }],
  });
  return r.canceled ? [] : r.filePaths;
});

handle('read-audio', async (file) => {
  if (!AUDIO_EXT.includes(path.extname(file).slice(1).toLowerCase())) throw new Error('対応していない形式です');
  return readFile(file);
});

handle('open-project', async () => {
  const r = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [{ name: '8D Studio プロジェクト', extensions: [PROJECT_EXT] }],
  });
  if (r.canceled) return null;
  writable.add(r.filePaths[0]);
  return { path: r.filePaths[0], text: await readFile(r.filePaths[0], 'utf8') };
});

handle('choose-save', async (kind, name) => {
  const filters = kind === 'project' ? [{ name: '8D Studio プロジェクト', extensions: [PROJECT_EXT] }]
    : kind === 'video' ? [{ name: 'MP4 動画', extensions: ['mp4'] }]
    : [{ name: 'WAV(高音質)', extensions: ['wav'] }, ...(isMac ? [{ name: 'M4A(容量が小さい)', extensions: ['m4a'] }] : [])];
  const r = await dialog.showSaveDialog(win, { defaultPath: `${name}.${filters[0].extensions[0]}`, filters });
  if (r.canceled) return null;
  writable.add(r.filePath);
  return r.filePath;
});

const assertWritable = (file) => {
  if (!writable.has(file)) throw new Error('保存先が選択されていません');
};

handle('write-project', async (file, text) => {
  assertWritable(file);
  await writeFile(file, text);
});

handle('write-video', async (file, data) => {
  assertWritable(file);
  await writeFile(file, Buffer.from(data));
});

async function writeAudio(file, wav) {
  if (path.extname(file).toLowerCase() !== '.m4a') return writeFile(file, Buffer.from(wav));
  const dir = await mkdtemp(path.join(tmpdir(), 'eightd-'));
  try {
    const tmp = path.join(dir, 'mix.wav');
    await writeFile(tmp, Buffer.from(wav));
    // macOS 標準の変換コマンド
    await promisify(execFile)('/usr/bin/afconvert', ['-f', 'm4af', '-d', 'aac', '-b', '256000', tmp, file]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

handle('write-audio', (file, wav) => {
  assertWritable(file);
  return writeAudio(file, wav);
});

handle('choose-folder', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], buttonLabel: 'ここに保存' });
  if (r.canceled) return null;
  [batchFolder] = r.filePaths;
  return batchFolder;
});

/** 選ばれたフォルダに、すでにあるファイルを上書きしない名前で保存する。 */
handle('write-batch', async (name, ext, wav) => {
  if (!batchFolder || path.basename(name) !== name || !['wav', 'm4a'].includes(ext)) throw new Error('保存先が正しくありません');
  let file;
  for (let n = 1; ; n++) {
    file = path.join(batchFolder, `${name}${n > 1 ? ` ${n}` : ''}.${ext}`);
    if (await access(file).then(() => false, () => true)) break;
  }
  await writeAudio(file, wav);
  writable.add(file);
  return file;
});

// 途中の状態。書いている最中に落ちても壊れないよう、別名で書いてから入れ替える
let autosaving = Promise.resolve();
handle('autosave', (text) => {
  autosaving = autosaving.then(async () => {
    if (closing) return;
    if (text === null) return rm(autosaveFile(), { force: true });
    await writeFile(`${autosaveFile()}.part`, text);
    if (!closing) await rename(`${autosaveFile()}.part`, autosaveFile());
  }).catch(() => {});
  return autosaving;
});
handle('load-autosave', async () => {
  const text = await readFile(autosaveFile(), 'utf8').catch(() => null);
  const file = text && JSON.parse(text).projectPath;
  if (file && path.extname(file) === `.${PROJECT_EXT}`) writable.add(file);
  return text;
});

const pick = (name, extensions) => async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name, extensions }] });
  return r.canceled ? null : r.filePaths[0];
};
handle('choose-image', pick('画像', IMAGE_EXT));
handle('read-image', async (file) => {
  if (!IMAGE_EXT.includes(path.extname(file).slice(1).toLowerCase())) throw new Error('対応していない画像です');
  return readFile(file);
});
handle('open-lyrics', async () => {
  const file = await pick('歌詞・字幕', TEXT_EXT)();
  return file && readFile(file, 'utf8');
});

/** アプリの中で作った音(環境音・録音)を保存する。 */
handle('sound-path', async (name) => {
  const file = userFile('sounds', `${path.basename(name)}.wav`);
  return access(file).then(() => file, () => null);
});
handle('save-sound', async (folder, name, wav) => {
  if (!['sounds', 'recordings'].includes(folder) || path.basename(name) !== name) throw new Error('保存先が正しくありません');
  await mkdir(userFile(folder), { recursive: true });
  const file = userFile(folder, `${name}.wav`);
  await writeFile(file, Buffer.from(wav));
  return file;
});
handle('ask-microphone', () => {
  if (!isMac || app.commandLine.hasSwitch('use-fake-device-for-media-stream')) return true;
  return systemPreferences.askForMediaAccess('microphone');
});

handle('reveal', (file) => {
  assertWritable(file);
  shell.showItemInFolder(file);
});

handle('set-dirty', (value) => {
  dirty = Boolean(value);
  win?.setDocumentEdited(dirty);
});

handle('separate', (channels, fourStems) =>
  separate(channels, fourStems, (p) => win?.webContents.send('separation-progress', p)));
handle('find-speakers', (samples, count) =>
  findSpeakers(samples, count, (p) => win?.webContents.send('separation-progress', p)));
handle('enhance', (channels, mono, options) =>
  enhanceVoice(channels, mono, options, (p) => win?.webContents.send('separation-progress', p)));
handle('cancel-separation', () => cancelSeparation());

app.whenReady().then(() => {
  protocol.handle('app', (request) => {
    const { pathname } = new URL(request.url);
    if (VENDOR[pathname]) return net.fetch(pathToFileURL(path.join(SRC, VENDOR[pathname])).toString());
    const file = path.normalize(path.join(SRC, decodeURIComponent(pathname)));
    if (!file.startsWith(SRC)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
  const allowed = (permission) => permission === 'media'; // マイクだけ許可する
  session.defaultSession.setPermissionRequestHandler((_wc, permission, done) => done(allowed(permission)));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowed(permission));
  buildMenu();
  createWindow();
  app.on('activate', () => { if (!win) createWindow(); });
});
app.on('window-all-closed', () => { if (!isMac) app.quit(); });
