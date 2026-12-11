import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { contentDirectory, exampleContentDirectory, siteSchema } from '@cairn/shared';
import { z } from 'zod';
import { collections, writingPages } from '../contracts.ts';
import { readText, StudioError, writeJson, writeText } from './fs-utils.ts';
import { ContentStore } from './store.ts';
import { runFile } from './media.ts';

const directoryInput = z.string().trim().min(1, '请填写内容目录');
export const workspaceInput = z.object({ directory: directoryInput });
export const switchInput = workspaceInput.extend({ site: siteSchema.pick({ name: true, url: true, bilingual: true }) });
const ignorableWorkspaceEntries = new Set([
  '.git', '.gitignore', '.gitattributes', '.ds_store', 'thumbs.db', 'desktop.ini', 'readme.md', 'license', 'license.md',
]);

export function inspectWorkspace(directory: string) {
  const store = new ContentStore(contentDirectory(directory));
  if (existsSync(store.root) && !statSync(store.root).isDirectory()) throw new StudioError(400, '请选择文件夹');
  if (existsSync(store.path('site.json'))) {
    const { name, url, bilingual } = store.site();
    return { directory: store.root, site: { name, url, bilingual } };
  }
  const existing = existsSync(store.root)
    ? readdirSync(store.root).filter(name => !ignorableWorkspaceEntries.has(name.toLowerCase()))
    : [];
  if (existing.length) throw new StudioError(400, '请选择空文件夹或已有站点的内容目录');
  return { directory: store.root };
}

export function initializeWorkspace(input: z.infer<typeof switchInput>) {
  const workspace = inspectWorkspace(input.directory);
  if (workspace.site) return workspace.directory;
  const store = new ContentStore(workspace.directory);
  const { site } = input;
  for (const folder of [...collections, 'assets']) mkdirSync(store.path(folder), { recursive: true });
  for (const page of writingPages) writeText(store.path(`pages/${page}/zh.md`), '');
  writeJson(store.path('now.json'), []);
  writeJson(store.path('site.json'), siteSchema.parse({ ...site, greeting: { zh: site.name }, description: { zh: site.name } }));
  return store.root;
}

export function saveWorkspaceDirectory(envFile: string, directory: string) {
  const quote = ["'", '`', '"'].find(value => !directory.includes(value) && (value !== '"' || !/\\[nr]/.test(directory)));
  if (!quote || /[\r\n]/.test(directory)) throw new StudioError(400, '内容目录含有无法写入环境配置的字符');
  const setting = `CAIRN_CONTENT_DIR=${quote}${directory}${quote}`;
  const text = readText(envFile) ?? '';
  const line = /^[^\S\r\n]*(?:export[ \t]+)?CAIRN_CONTENT_DIR[ \t]*=[^\r\n]*/gm;
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const updated = line.test(text) ? text.replace(line, () => setting)
    : `${text}${text && !text.endsWith('\n') ? newline : ''}${setting}${newline}`;
  writeFileSync(envFile, updated, { mode: 0o600 });
}

export const isExampleWorkspace = (directory: string) => relative(exampleContentDirectory, directory) === '';

type RunPicker = (file: string, args: string[], options: { windowsHide: boolean; encoding: 'utf8' }) => Promise<{ stdout: string }>;

const windowsPickerScript = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.StartPosition = 'CenterScreen'
$owner.Width = 1
$owner.Height = 1
$owner.Opacity = 0
$owner.Show()
$owner.Activate()
$path = $null
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CairnFolderPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")]
  private class FileOpenDialog {}
  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, out IntPtr ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IShellItem psi, uint hint, out int piOrder);
  }
  [ComImport, Guid("42F85136-DB7E-439C-85F1-E4075D135FC8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFileDialog {
    [PreserveSig] int Show(IntPtr hwndOwner);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void GetResult(out IShellItem ppsi);
  }
  public static string Pick(IntPtr owner) {
    IFileDialog dialog = (IFileDialog)new FileOpenDialog();
    try {
      uint opts;
      dialog.GetOptions(out opts);
      dialog.SetOptions(opts | 0x20u | 0x40u | 0x800u);
      dialog.SetTitle("Cairn");
      if (dialog.Show(owner) != 0) return null;
      IShellItem item;
      dialog.GetResult(out item);
      IntPtr ptr;
      item.GetDisplayName(0x80058000u, out ptr);
      try { return Marshal.PtrToStringUni(ptr); }
      finally { Marshal.FreeCoTaskMem(ptr); Marshal.ReleaseComObject(item); }
    } finally { Marshal.ReleaseComObject(dialog); }
  }
}
'@
  $path = [CairnFolderPicker]::Pick($owner.Handle)
} catch {
  $folder = New-Object System.Windows.Forms.FolderBrowserDialog
  $folder.Description = 'Cairn'
  if ($folder.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { $path = $folder.SelectedPath }
  $folder.Dispose()
} finally {
  $owner.Dispose()
}
if ($path) { Write-Output ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($path))) }
`.trim();

export async function pickDirectory(run: RunPicker = runFile, platform = process.platform, env = process.env): Promise<string | undefined> {
  const encoded = Buffer.from(windowsPickerScript, 'utf16le').toString('base64');
  const winArgs = ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded];
  const commands: [string, string[]][] = platform === 'win32'
    ? [['powershell.exe', winArgs], ['pwsh.exe', winArgs]]
    : platform === 'darwin'
      ? [['osascript', ['-e', 'POSIX path of (choose folder)']]]
      : (env.DISPLAY || env.WAYLAND_DISPLAY) ? [['zenity', ['--file-selection', '--directory']], ['kdialog', ['--getexistingdirectory']]] : [];
  for (const [file, args] of commands) {
    try {
      const output = (await run(file, args, { windowsHide: true, encoding: 'utf8' })).stdout.trim();
      if (!output) return undefined;
      if (platform !== 'win32') return output;
      const line = output.split(/\r?\n/).map(item => item.trim()).filter(Boolean).at(-1);
      return line ? Buffer.from(line, 'base64').toString('utf8').trim() || undefined : undefined;
    } catch (error) {
      if (typeof (error as NodeJS.ErrnoException).code === 'number' && (error as { code: unknown }).code === 1) return;
    }
  }
}
