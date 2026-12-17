export class TAbstractFile {
  path: string;
  name: string;
  constructor(path: string) {
    this.path = path;
    const idx = path.lastIndexOf("/");
    this.name = idx >= 0 ? path.slice(idx + 1) : path;
  }
}

export class TFile extends TAbstractFile {
  basename: string;
  extension: string;
  stat = { ctime: Date.now(), mtime: Date.now(), size: 0 };

  constructor(path: string, size = 0) {
    super(path);
    const dot = this.name.lastIndexOf(".");
    this.basename = dot >= 0 ? this.name.slice(0, dot) : this.name;
    this.extension = dot >= 0 ? this.name.slice(dot + 1) : "";
    this.stat.size = size;
  }
}

export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];
}

export class Notice {
  constructor(public message: string, _timeout?: number) {}
  setMessage(msg: string): void {
    this.message = msg;
  }
  hide(): void {}
}

export class Component {
  private children: Component[] = [];
  onload(): void {}
  onunload(): void {}
  load(): void {
    this.onload();
  }
  unload(): void {
    for (const c of this.children) c.unload();
    this.children = [];
    this.onunload();
  }
  addChild<T extends Component>(component: T): T {
    this.children.push(component);
    component.load();
    return component;
  }
  removeChild<T extends Component>(component: T): T {
    this.children = this.children.filter((c) => c !== component);
    component.unload();
    return component;
  }
}

export class MarkdownRenderChild extends Component {
  constructor(public containerEl: HTMLElement) {
    super();
  }
}

export const Platform = {
  isDesktopApp: false,
  isMobileApp: false,
};

export async function requestUrl(_req: unknown): Promise<{
  status: number;
  text: string;
  json: unknown;
}> {
  return { status: 200, text: "", json: {} };
}

export class MockVault {
  private files = new Map<string, string>();
  private folders = new Set<string>();

  adapter = {
    exists: async (path: string) => this.files.has(path) || this.folders.has(path),
    read: async (path: string) => {
      const val = this.files.get(path);
      if (val === undefined) throw new Error(`File not found: ${path}`);
      return val;
    },
    write: async (path: string, data: string) => {
      this.files.set(path, data);
    },
    mkdir: async (path: string) => {
      this.folders.add(path);
    },
  };

  seedFile(path: string, content: string): TFile {
    const parts = path.split("/");
    parts.pop();
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      this.folders.add(cur);
    }
    this.files.set(path, content);
    return new TFile(path, content.length);
  }

  getAbstractFileByPath(path: string): TAbstractFile | null {
    if (this.files.has(path)) {
      return new TFile(path, this.files.get(path)!.length);
    }
    if (this.folders.has(path)) {
      return new TFolder(path);
    }
    return null;
  }

  getMarkdownFiles(): TFile[] {
    const out: TFile[] = [];
    for (const [path, content] of this.files.entries()) {
      if (path.endsWith(".md")) {
        out.push(new TFile(path, content.length));
      }
    }
    return out;
  }

  getFiles(): TFile[] {
    const out: TFile[] = [];
    for (const [path, content] of this.files.entries()) {
      out.push(new TFile(path, content.length));
    }
    return out;
  }

  async read(file: TFile): Promise<string> {
    return this.adapter.read(file.path);
  }

  async cachedRead(file: TFile): Promise<string> {
    return this.adapter.read(file.path);
  }

  async modify(file: TFile, data: string): Promise<void> {
    this.files.set(file.path, data);
  }

  async create(path: string, data: string): Promise<TFile> {
    return this.seedFile(path, data);
  }

  async delete(file: TAbstractFile): Promise<void> {
    this.files.delete(file.path);
  }

  async createFolder(path: string): Promise<TFolder> {
    this.folders.add(path);
    return new TFolder(path);
  }

  async process(
    file: TFile,
    fn: (data: string) => string
  ): Promise<string> {
    const current = await this.read(file);
    const next = fn(current);
    this.files.set(file.path, next);
    return next;
  }
}

export class MockApp {
  vault = new MockVault();
  metadataCache = {
    resolvedLinks: {} as Record<string, Record<string, number>>,
  };
  workspace = {
    getActiveViewOfType: () => null,
    getActiveFile: () => null,
  };
}

export class MarkdownView {}
export class ItemView {}
export class PluginSettingTab {}
export class Setting {}
export class Modal {}
export class FuzzySuggestModal<T> {
  setPlaceholder(_p: string): void {}
  open(): void {}
}
export class Plugin {}
export const MarkdownRenderer = {
  render: async () => {},
};
export const Keymap = {
  isModEvent: (e?: MouseEvent | KeyboardEvent) =>
    Boolean(e && (e.metaKey || e.ctrlKey)),
};
export const editorInfoField = {};
export const editorLivePreviewField = {};
