import { TAbstractFile, TFile, TFolder, View, WorkspaceLeaf } from "obsidian";

export interface FileExplorerItem {
  file: TAbstractFile;
  el: HTMLElement;
  selfEl?: HTMLElement;
  titleEl?: HTMLElement;
  titleInnerEl?: HTMLElement;
  childrenEl?: HTMLElement;
  collapsed?: boolean;
  setCollapsed?: (collapsed: boolean, recursive?: boolean) => void;
}

export interface FileExplorerView extends View {
  fileItems: Record<string, FileExplorerItem>;
  ready?: boolean;
  requestSort?: () => void;
}

export interface FileExplorerLeaf extends WorkspaceLeaf {
  view: FileExplorerView;
}

export function isFolderFile(file: TAbstractFile | null | undefined): file is TFolder {
  return file instanceof TFolder;
}

export function isRegularFile(file: TAbstractFile | null | undefined): file is TFile {
  return file instanceof TFile;
}
