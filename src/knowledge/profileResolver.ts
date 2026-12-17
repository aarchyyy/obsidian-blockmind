import { App } from "obsidian";
import {
  DEFAULT_LEARNING_PROFILE,
  PluginSettings,
  ProjectLearningProfile,
  ProjectScope,
} from "../types/models";
import {
  PROJECT_PROFILE_FILENAME,
  TEACHING_STYLE_INSTRUCTIONS,
  TEACHING_STYLE_LABELS,
  getProjectProfilePath,
  mergeLearningProfile,
} from "./profileSchema";

export {
  PROJECT_PROFILE_FILENAME,
  TEACHING_STYLE_INSTRUCTIONS,
  TEACHING_STYLE_LABELS,
  getProjectProfilePath,
  mergeLearningProfile,
};

/**
 * Resolves the effective learning profile for a project:
 * `DEFAULT_LEARNING_PROFILE` <- `settings.learningProfile` <- `<projectRoot>/.blockmind.json`.
 * Uses Vault adapter so dotfiles (`.blockmind.json`) always resolve reliably.
 */
export async function readProjectLearningProfile(
  app: App,
  project: ProjectScope,
  settings: PluginSettings
): Promise<ProjectLearningProfile> {
  const globalMerged = mergeLearningProfile(
    DEFAULT_LEARNING_PROFILE,
    settings.learningProfile
  );

  const profilePath = getProjectProfilePath(project);
  try {
    if (await app.vault.adapter.exists(profilePath)) {
      const raw = await app.vault.adapter.read(profilePath);
      const parsed = JSON.parse(raw) as Partial<ProjectLearningProfile>;
      return mergeLearningProfile(globalMerged, parsed);
    }
  } catch {
    // Malformed `.blockmind.json` degrades gracefully to global settings
  }

  return globalMerged;
}

/**
 * Creates a clean `.blockmind.json` override file at the project root if absent.
 */
export async function ensureProjectProfileFile(
  app: App,
  project: ProjectScope,
  settings: PluginSettings
): Promise<string> {
  const profilePath = getProjectProfilePath(project);
  if (await app.vault.adapter.exists(profilePath)) {
    return profilePath;
  }

  if (project.rootPrefix) {
    try {
      await app.vault.adapter.mkdir(project.rootPrefix);
    } catch {
      // Directory already exists
    }
  }

  const effective = mergeLearningProfile(
    DEFAULT_LEARNING_PROFILE,
    settings.learningProfile
  );
  const template: Partial<ProjectLearningProfile> = {
    teachingStyle: effective.teachingStyle,
    distillFocus: effective.distillFocus,
    customBridgeInstruction: effective.customBridgeInstruction || "",
    recallTopK: effective.recallTopK,
    maxBridgeTokens: effective.maxBridgeTokens,
    enableAutoDistill: effective.enableAutoDistill,
    enableBridgeByDefault: effective.enableBridgeByDefault,
  };

  await app.vault.adapter.write(
    profilePath,
    JSON.stringify(template, null, 2) + "\n"
  );
  return profilePath;
}

/**
 * Saves an explicit override object to `<projectRoot>/.blockmind.json`.
 */
export async function saveProjectProfileOverride(
  app: App,
  project: ProjectScope,
  override: Partial<ProjectLearningProfile>
): Promise<string> {
  const profilePath = getProjectProfilePath(project);
  if (project.rootPrefix) {
    try {
      await app.vault.adapter.mkdir(project.rootPrefix);
    } catch {
      // Directory already exists
    }
  }
  await app.vault.adapter.write(
    profilePath,
    JSON.stringify(override, null, 2) + "\n"
  );
  return profilePath;
}
