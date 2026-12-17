import {
  DEFAULT_LEARNING_PROFILE,
  ProjectLearningProfile,
  ProjectScope,
  TeachingStylePreset,
} from "../types/models";
import { joinPosix } from "../utils/paths";

export const PROJECT_PROFILE_FILENAME = ".blockmind.json";

export const TEACHING_STYLE_LABELS: Record<TeachingStylePreset, string> = {
  "bridge-first": "以旧带新（先连旧知再讲新知）",
  feynman: "费曼直觉类比",
  "deep-derivation": "底层机制与公式推导",
  "defense-drill": "答辩评委追问",
  socratic: "苏格拉底启发",
};

export const TEACHING_STYLE_INSTRUCTIONS: Record<TeachingStylePreset, string> =
  {
    "bridge-first":
      "讲解风格：先用1-2句衔接相关旧知或易错点，再切入当前要点的增量与新机制。",
    feynman:
      "讲解风格：先联系相关旧知建立直觉类比，再用大白话与简例讲透核心原理。",
    "deep-derivation":
      "讲解风格：先对比相关旧知边界，再严格给出公式推导、代码细节与复杂度分析。",
    "defense-drill":
      "讲解风格：联系旧知后以答辩评委视角突出核心证据、量化对比与潜在追问。",
    socratic:
      "讲解风格：先点出关联旧知，通过1-2个关键引导问题启发用户自主推导结论。",
  };

const VALID_STYLES = new Set<TeachingStylePreset>([
  "bridge-first",
  "feynman",
  "deep-derivation",
  "defense-drill",
  "socratic",
]);

function clampNumber(
  raw: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  if (
    typeof raw !== "number" &&
    (typeof raw !== "string" || raw.trim() === "")
  ) {
    return fallback;
  }
  const num = Number(raw);
  if (Number.isNaN(num) || !Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/**
 * Merges a partial project override onto a base learning profile with safe numeric bounds.
 */
export function mergeLearningProfile(
  base: ProjectLearningProfile,
  override?: Partial<ProjectLearningProfile> | null
): ProjectLearningProfile {
  if (!override || typeof override !== "object") {
    return {
      ...base,
      embedding: base.embedding ? { ...base.embedding } : undefined,
    };
  }

  const style =
    override.teachingStyle && VALID_STYLES.has(override.teachingStyle)
      ? override.teachingStyle
      : base.teachingStyle;

  const baseEmb = base.embedding ?? DEFAULT_LEARNING_PROFILE.embedding!;
  const ovEmb = override.embedding;

  return {
    enableAutoDistill:
      typeof override.enableAutoDistill === "boolean"
        ? override.enableAutoDistill
        : base.enableAutoDistill,
    enableBridgeByDefault:
      typeof override.enableBridgeByDefault === "boolean"
        ? override.enableBridgeByDefault
        : base.enableBridgeByDefault,
    teachingStyle: style,
    distillFocus:
      typeof override.distillFocus === "string" && override.distillFocus.trim()
        ? override.distillFocus.trim()
        : base.distillFocus,
    customBridgeInstruction:
      typeof override.customBridgeInstruction === "string"
        ? override.customBridgeInstruction.trim() || undefined
        : base.customBridgeInstruction,
    recallTopK: Math.round(
      clampNumber(override.recallTopK, base.recallTopK, 1, 8)
    ),
    maxBridgeTokens: Math.round(
      clampNumber(override.maxBridgeTokens, base.maxBridgeTokens, 150, 1500)
    ),
    minRecallScore: clampNumber(
      override.minRecallScore,
      base.minRecallScore,
      0,
      1
    ),
    weakCardBoost: clampNumber(
      override.weakCardBoost,
      base.weakCardBoost,
      1.0,
      2.5
    ),
    embedding: ovEmb
      ? {
          enabled:
            typeof ovEmb.enabled === "boolean"
              ? ovEmb.enabled
              : baseEmb.enabled,
          providerId:
            typeof ovEmb.providerId === "string" && ovEmb.providerId.trim()
              ? ovEmb.providerId.trim()
              : baseEmb.providerId,
          model:
            typeof ovEmb.model === "string" && ovEmb.model.trim()
              ? ovEmb.model.trim()
              : baseEmb.model,
        }
      : { ...baseEmb },
  };
}

export function getProjectProfilePath(project: ProjectScope): string {
  return project.rootPrefix
    ? joinPosix(project.rootPrefix, PROJECT_PROFILE_FILENAME)
    : PROJECT_PROFILE_FILENAME;
}
