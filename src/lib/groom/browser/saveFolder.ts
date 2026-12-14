"use client";

import {deletePref, downloadBlob, getPref, setPref} from "@/lib/groom/browser/store";

/**
 * Where received PDFs are saved on the groomer's computer. Chrome and Edge let the portal remember a
 * folder the groomer picks once (File System Access API); there each PDF is written straight into
 * `<folder>/<Pet>_<Owner>/`. Safari and Firefox don't support that, so files go to Downloads.
 */

interface DirHandle {
  name: string;
  kind: "directory";
  getDirectoryHandle(name: string, opts?: {create?: boolean}): Promise<DirHandle>;
  getFileHandle(name: string, opts?: {create?: boolean}): Promise<{createWritable(): Promise<{write(data: Blob): Promise<void>; close(): Promise<void>}>}>;
  queryPermission?(opts: {mode: "readwrite"}): Promise<PermissionState>;
  requestPermission?(opts: {mode: "readwrite"}): Promise<PermissionState>;
}

type PickerWindow = Window & {showDirectoryPicker?: (opts?: {mode?: "readwrite"; id?: string}) => Promise<DirHandle>};

const PREF = "saveFolder";

export function folderPickingSupported(): boolean {
  return typeof window !== "undefined" && typeof (window as PickerWindow).showDirectoryPicker === "function";
}

export async function chooseSaveFolder(): Promise<string | null> {
  const picker = (window as PickerWindow).showDirectoryPicker;
  if (!picker) return null;
  try {
    const handle = await picker({mode: "readwrite", id: "dogtag-groom-vaccines"});
    await setPref(PREF, handle);
    return handle.name;
  } catch {
    return null;
  }
}

export async function currentSaveFolderName(): Promise<string | null> {
  const handle = await getPref<DirHandle>(PREF).catch(() => undefined);
  return handle?.name ?? null;
}

export async function forgetSaveFolder(): Promise<void> {
  await deletePref(PREF);
}

/** Makes a string safe as a file or folder name on Windows, macOS and Linux. */
export function safeName(value: string, fallback = "file"): string {
  const cleaned = value
    .normalize("NFKD")
    .replace(/[^\w.\- ]+/g, "")
    .trim()
    .replace(/\s+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 80);
  return cleaned || fallback;
}

/** `Rex_2026-12-20_Rabies-certificate.pdf` */
export function savedFileName(petName: string, appointmentDate: string, originalName: string): string {
  const base = originalName.replace(/\.pdf$/i, "");
  return `${safeName(petName, "pet")}_${appointmentDate}_${safeName(base, "vaccination")}.pdf`;
}

export type SaveOutcome = {where: "folder"; folder: string} | {where: "downloads"};

/**
 * Saves files into `<chosen folder>/<subfolder>/`, or downloads them when no folder is chosen, the
 * browser can't, or permission was refused.
 */
export async function saveFiles(subfolder: string, files: {name: string; data: Blob}[]): Promise<SaveOutcome> {
  const handle = await getPref<DirHandle>(PREF).catch(() => undefined);
  if (handle) {
    try {
      let permission = (await handle.queryPermission?.({mode: "readwrite"})) ?? "granted";
      if (permission === "prompt") permission = (await handle.requestPermission?.({mode: "readwrite"})) ?? "denied";
      if (permission === "granted") {
        const dir = await handle.getDirectoryHandle(safeName(subfolder, "records"), {create: true});
        for (const file of files) {
          const fh = await dir.getFileHandle(file.name, {create: true});
          const w = await fh.createWritable();
          await w.write(file.data);
          await w.close();
        }
        return {where: "folder", folder: `${handle.name}/${safeName(subfolder, "records")}`};
      }
    } catch {
      // Folder moved, deleted or permission lost: fall through to Downloads so nothing is lost.
    }
  }
  for (const file of files) downloadBlob(file.data, file.name);
  return {where: "downloads"};
}
