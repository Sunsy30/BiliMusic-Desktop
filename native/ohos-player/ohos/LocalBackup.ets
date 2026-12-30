import { common } from '@kit.AbilityKit';
import { fileIo, fileUri, picker } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';

const MANIFEST = 'manifest.json';
const BACKUP = 'library-backup.json';
const MAX_MANIFEST = 64 * 1024;
const MAX_BACKUP = 32 * 1024 * 1024;

export interface LocalBackupArgs {
  folderName?: string;
  manifestJson?: string;
  backupJson?: string;
}

interface LocalBackupResult {
  cancelled?: boolean;
  folderName?: string;
  manifestJson?: string;
  backupJson?: string;
}

async function readFile(path: string, limit: number): Promise<string> {
  const file = await fileIo.open(path, fileIo.OpenMode.READ_ONLY | fileIo.OpenMode.NOFOLLOW | fileIo.OpenMode.NONBLOCK);
  try {
    const info = await fileIo.stat(file.fd);
    if (!info.isFile() || info.size > limit) throw new Error();
    const bytes = new Uint8Array(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const chunk = new ArrayBuffer(Math.min(64 * 1024, bytes.length - offset));
      const count = await fileIo.read(file.fd, chunk);
      if (count === 0) throw new Error();
      bytes.set(new Uint8Array(chunk, 0, count), offset);
      offset += count;
    }
    if (await fileIo.read(file.fd, new ArrayBuffer(1)) !== 0) throw new Error();
    return util.TextDecoder.create('utf-8', { fatal: true, ignoreBOM: true }).decodeToString(bytes);
  } finally {
    await fileIo.close(file);
  }
}

async function writeFile(path: string, bytes: Uint8Array): Promise<void> {
  const file = await fileIo.open(path, fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.CREATE | fileIo.OpenMode.NOFOLLOW);
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const chunk = bytes.slice(offset, offset + 64 * 1024);
      const count = await fileIo.write(file.fd, chunk.buffer);
      if (count <= 0) throw new Error();
      offset += count;
    }
    await fileIo.fsync(file.fd);
  } finally {
    await fileIo.close(file);
  }
}

async function exportBackup(root: string, args: LocalBackupArgs): Promise<LocalBackupResult> {
  const base = args.folderName ?? '';
  const encoder = new util.TextEncoder();
  const manifest = encoder.encodeInto(args.manifestJson ?? '');
  const backup = encoder.encodeInto(args.backupJson ?? '');
  if (!/^BiliMusic-Backup-[0-9]{8}-[0-9]{4}$/.test(base) ||
    manifest.length > MAX_MANIFEST || backup.length > MAX_BACKUP) throw new Error('备份名称或大小无效');
  for (let index = 0; index < 1000; index++) {
    const name = index === 0 ? base : `${base}-${index}`;
    const folder = `${root}/${name}`;
    try {
      await fileIo.mkdir(folder);
    } catch (error) {
      if ((error as BusinessError).code === 13900015) continue;
      throw new Error('无法在选中的文件夹创建备份，请检查系统文件夹授权');
    }
    try {
      await writeFile(`${folder}/${BACKUP}`, backup);
      await writeFile(`${folder}/${MANIFEST}`, manifest);
      return { folderName: name };
    } catch (_) {
      try { await fileIo.unlink(`${folder}/${MANIFEST}`); } catch (_) {}
      try { await fileIo.unlink(`${folder}/${BACKUP}`); } catch (_) {}
      try { await fileIo.rmdir(folder); } catch (_) {}
      throw new Error('保存备份失败，请检查文件夹权限与剩余空间');
    }
  }
  throw new Error('已有过多同名备份文件夹，请选择另一位置');
}

// Keep direct file-URI reads working with providers that do not allow listing.
// Only search one level, and never replace an incomplete selection with another backup.
async function readBackup(root: string): Promise<LocalBackupResult> {
  const manifestJson = await readFile(`${root}/${MANIFEST}`, MAX_MANIFEST);
  const backupJson = await readFile(`${root}/${BACKUP}`, MAX_BACKUP);
  return { manifestJson, backupJson };
}

async function readOnlyChild(root: string): Promise<LocalBackupResult> {
  const path = new fileUri.FileUri(root).path;
  const names = await fileIo.listFile(path);
  if (names.includes(MANIFEST) || names.includes(BACKUP)) throw new Error();
  let selected = '';
  for (const name of names) {
    if (!/^BiliMusic-Backup-[0-9]{8}-[0-9]{4}([0-9]{2})?(-[0-9]+)?$/.test(name)) continue;
    if (!(await fileIo.lstat(`${path}/${name}`)).isDirectory()) continue;
    if (selected.length > 0) throw new Error();
    selected = name;
  }
  if (selected.length === 0) throw new Error();
  return readBackup(`${root}/${selected}`);
}

export async function pickLocalBackup(
  context: common.UIAbilityContext, exporting: boolean, args: LocalBackupArgs
): Promise<LocalBackupResult> {
  if (!canIUse('SystemCapability.FileManagement.UserFileService.FolderSelection')) {
    throw new Error('当前鸿蒙系统不支持选择文件夹，请在支持此功能的设备上操作');
  }
  let directories: string[];
  try {
    const options = new picker.DocumentSelectOptions();
    options.selectMode = picker.DocumentSelectMode.FOLDER;
    options.maxSelectNumber = 1;
    directories = await new picker.DocumentViewPicker(context).select(options);
  } catch (_) {
    throw new Error('无法打开系统文件夹选择器，请检查文件管理应用');
  }
  if (directories.length === 0) return { cancelled: true };
  const root = directories[0].replace(/\/+$/, '');
  if (!root.startsWith('file://')) throw new Error('此文件夹提供方不支持备份，请选择本机文件夹');
  if (exporting) {
    // open accepts a file URI. Directory creation and cleanup require a path.
    return exportBackup(new fileUri.FileUri(root).path, args);
  }
  try {
    return await readBackup(root);
  } catch (_) {
    try {
      return await readOnlyChild(root);
    } catch (_) {
      throw new Error('无法读取备份，请选择包含 manifest.json 和 library-backup.json 的备份文件夹');
    }
  }
}
