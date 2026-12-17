export function upsertCodexTomlMcpServer(
  tomlText: string,
  serverName: string,
  command: string | null,
  args: string[]
): string;

export function upsertManagedMarkdownBlock(
  existingText: string,
  blockContent: string | null
): string;

export function installAntigravity(options: {
  antigravitySrc: string | null;
  agyConfigDir: string;
  copy?: boolean;
  uninstall?: boolean;
}): { targetDir: string; copied?: boolean; removed?: boolean };

export function installCodex(options: {
  codexSrc: string | null;
  codexDir: string;
  copy?: boolean;
  uninstall?: boolean;
}): {
  codexDir: string;
  mcpEntryPath?: string;
  installedSkills?: string[];
  removed?: boolean;
};
