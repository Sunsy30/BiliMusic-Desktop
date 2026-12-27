import { common } from '@kit.AbilityKit';
import { fileIo, fileUri, picker, statfs } from '@kit.CoreFileKit';

const AUDIO: string[] = ['mp3', 'm4a', 'flac', 'aac', 'wav', 'ogg', 'opus'];
const SIDECARS: string[] = ['lrc', 'jpg', 'jpeg', 'png'];

export interface LocalMusicArgs {
  staging: string;
  directory: boolean;
  reserveBytes: number;
}

interface LocalMusicResult {
  copied: number;
  failed: number;
  cancelled?: boolean;
}

function validName(name: string): boolean {
  return name.length > 0 && name !== '.' && name !== '..' && !name.includes('/') &&
    !name.includes('\\') && !name.includes('\0');
}

function extension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

// Copy from a read-only descriptor. Only expose the target file after the full copy succeeds.
async function copy(source: string, folder: string, name: string, reserveBytes: number): Promise<boolean> {
  const temp = folder + '/.copying';
  try {
    const file = await fileIo.open(source, fileIo.OpenMode.READ_ONLY | fileIo.OpenMode.NOFOLLOW | fileIo.OpenMode.NONBLOCK);
    try {
      const info = await fileIo.stat(file.fd);
      if (!info.isFile() || info.size <= 0) return false;
      const ext = extension(name);
      if (SIDECARS.includes(ext) && info.size > (ext === 'lrc' ? 2000000 : 8 * 1024 * 1024)) return false;
      if (info.size > (await statfs.getFreeSize(folder)) - reserveBytes) return false;
      await fileIo.copyFile(file.fd, temp);
      if ((await fileIo.stat(temp)).size !== info.size) throw new Error();
    } finally {
      await fileIo.close(file);
    }
    await fileIo.rename(temp, folder + '/' + name);
    return true;
  } catch (_) {
    try { await fileIo.unlink(temp); } catch (_) {}
    return false;
  }
}

class LocalMusicImport {
  private staging: string;
  private reserveBytes: number;
  private result: LocalMusicResult = { copied: 0, failed: 0 };

  constructor(args: LocalMusicArgs) {
    this.staging = args.staging;
    this.reserveBytes = args.reserveBytes;
  }

  async add(uris: string[], directory: boolean): Promise<LocalMusicResult> {
    for (const uri of uris) {
      try {
        if (!uri.startsWith('file://')) throw new Error();
        const path = new fileUri.FileUri(uri).path;
        if (directory) {
          await this.addFolder(path.replace(/\/+$/, ''));
        } else {
          await this.addSong(uri, path.slice(path.lastIndexOf('/') + 1), []);
        }
      } catch (_) {
        this.result.failed++;
      }
    }
    return this.result;
  }

  private async addFolder(root: string): Promise<void> {
    const folders: string[] = [root];
    while (folders.length > 0) {
      const folder = folders.pop();
      if (!folder || folder === this.staging) continue;
      try {
        if (!(await fileIo.lstat(folder)).isDirectory()) throw new Error();
        const names = await fileIo.listFile(folder);
        const sidecars = new Map<string, string[]>();
        for (const name of names) {
          if (!validName(name) || !SIDECARS.includes(extension(name))) continue;
          const stem = name.slice(0, name.lastIndexOf('.'));
          const files = sidecars.get(stem) ?? [];
          files.push(name);
          sidecars.set(stem, files);
        }
        for (const name of names) {
          if (!validName(name)) continue;
          const path = folder + '/' + name;
          try {
            const info = await fileIo.lstat(path);
            if (info.isDirectory()) {
              folders.push(path);
            } else if (info.isFile() && AUDIO.includes(extension(name))) {
              const siblings = sidecars.get(name.slice(0, name.lastIndexOf('.'))) ?? [];
              await this.addSong(path, name, siblings);
            }
          } catch (_) {
            this.result.failed++;
          }
        }
      } catch (_) {
        this.result.failed++;
      }
    }
  }

  private async addSong(source: string, name: string, siblings: string[]): Promise<void> {
    if (!validName(name) || !AUDIO.includes(extension(name))) throw new Error();
    const folder = this.staging + '/' + (this.result.copied + this.result.failed).toString();
    try {
      await fileIo.mkdir(folder);
    } catch (_) {
      this.result.failed++;
      return;
    }
    if (!await copy(source, folder, name, this.reserveBytes)) {
      try { await fileIo.rmdir(folder); } catch (_) {}
      this.result.failed++;
      return;
    }
    this.result.copied++;
    const parent = source.slice(0, source.lastIndexOf('/') + 1);
    const stem = name.slice(0, name.lastIndexOf('.'));
    for (const sibling of siblings) {
      await copy(parent + sibling, folder, stem + '.' + extension(sibling), this.reserveBytes);
    }
  }
}

export async function pickLocalMusic(context: common.UIAbilityContext, args: LocalMusicArgs): Promise<LocalMusicResult> {
  const options = new picker.DocumentSelectOptions();
  if (args.directory) {
    if (!canIUse('SystemCapability.FileManagement.UserFileService.FolderSelection')) {
      throw new Error('当前鸿蒙系统不支持选择文件夹，请使用多选歌曲导入');
    }
    options.selectMode = picker.DocumentSelectMode.FOLDER;
    options.maxSelectNumber = 1;
  } else {
    options.fileSuffixFilters = ['音频|.' + AUDIO.join(',.')];
  }
  let uris: string[];
  try {
    uris = await new picker.DocumentViewPicker(context).select(options);
  } catch (_) {
    throw new Error('无法打开系统文件选择器，请检查文件管理应用');
  }
  if (uris.length === 0) return { cancelled: true, copied: 0, failed: 0 };
  return new LocalMusicImport(args).add(uris, args.directory);
}
