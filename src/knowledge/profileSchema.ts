import {
  CardSectionTemplate,
  CardTemplateConfig,
  DEFAULT_LEARNING_PROFILE,
  DomainPresetId,
  ProjectLearningProfile,
  ProjectScope,
  StorageScopeMode,
  TeachingStylePreset,
} from "../types/models";
import { joinPosix } from "../utils/paths";

export const PROJECT_PROFILE_FILENAME = ".blockmind.json";

export interface DomainPresetDefinition {
  id: Exclude<DomainPresetId, "custom">;
  label: string;
  description: string;
  profile: Partial<ProjectLearningProfile>;
}

export const DOMAIN_PRESETS: Record<
  Exclude<DomainPresetId, "custom">,
  DomainPresetDefinition
> = {
  general: {
    id: "general",
    label: "通用以旧带新",
    description: "平衡旧知衔接、概念脉络与易错点沉淀，适合综合技术学习。",
    profile: {
      preset: "general",
      teachingStyle: "bridge-first",
      distillFocus: "核心原理、关键概念、前置依赖与常见易错点",
      recallTopK: 4,
      weakCardBoost: 1.35,
      autoBridge: true,
      autoSuggestDistill: true,
      cardTemplate: {
        extraSections: [],
      },
    },
  },
  codebase: {
    id: "codebase",
    label: "源码精读",
    description: "深入拆解调用链、数据结构、工程权衡与踩坑边界，适合啃开源/业务代码仓。",
    profile: {
      preset: "codebase",
      teachingStyle: "deep-derivation",
      distillFocus: "关键符号与调用链、数据流转、状态不变量、工程权衡与边界条件",
      customBridgeInstruction:
        "优先对照本项目中已学过的相近模块或抽象模式，再讲当前实现为何这样设计。",
      recallTopK: 5,
      weakCardBoost: 1.4,
      autoBridge: true,
      autoSuggestDistill: true,
      cardTemplate: {
        extraSections: [
          {
            heading: "## 核心调用链与边界",
            prompt: "列出关键文件/符号、输入输出契约与核心不变量",
            required: true,
          },
          {
            heading: "## 工程权衡与坑点",
            prompt: "记录为何如此设计、替代方案取舍与容易踩坑的边界条件",
          },
        ],
      },
    },
  },
  paper: {
    id: "paper",
    label: "论文与推导",
    description: "聚焦核心假设、公式推导、消融结论与前作演进脉络，适合论文精读与算法学习。",
    profile: {
      preset: "paper",
      teachingStyle: "deep-derivation",
      distillFocus: "核心假设、关键公式推导步骤、复杂度分析与与前作的本质差异",
      customBridgeInstruction:
        "先点出前序基线方法遇到的瓶颈，再推导当前方法引入的关键改动如何解决该瓶颈。",
      recallTopK: 5,
      weakCardBoost: 1.45,
      autoBridge: true,
      autoSuggestDistill: true,
      cardTemplate: {
        extraSections: [
          {
            heading: "## 核心假设与推导步骤",
            prompt: "给出前提条件、关键数学变换或算法主干",
            required: true,
          },
          {
            heading: "## 与前作对比",
            prompt: "对照前序方法在效果、开销或适用范围上的增量与代价",
          },
        ],
      },
    },
  },
  defense: {
    id: "defense",
    label: "面试与答辩演练",
    description: "以考官/评委视角追问核心证据、边界反例与量化指标，强化输出表达。",
    profile: {
      preset: "defense",
      teachingStyle: "defense-drill",
      distillFocus: "核心论点、量化指标与证据、高频追问及防守要点",
      customBridgeInstruction:
        "先提醒历史上回答含糊的薄弱点，再以追问方式校验当前论据是否站得住脚。",
      recallTopK: 4,
      weakCardBoost: 1.65,
      autoBridge: true,
      autoSuggestDistill: true,
      cardTemplate: {
        extraSections: [
          {
            heading: "## 高频追问与反驳要点",
            prompt: "预判 2-3 个尖锐追问及简洁有力的回答骨架",
            required: true,
          },
          {
            heading: "## 量化证据",
            prompt: "支撑结论的复杂度、基准数据或真实案例",
          },
        ],
      },
    },
  },
  feynman: {
    id: "feynman",
    label: "费曼直觉速通",
    description: "先建立大白话直觉类比与最小例子，再逐步补全底层机制，降低入门阻力。",
    profile: {
      preset: "feynman",
      teachingStyle: "feynman",
      distillFocus: "直觉类比、一句话本质、最小可运行示例与常见直觉误区",
      customBridgeInstruction:
        "尽量借用已掌握的生活或熟悉技术概念做类比，指出类比成立和失效的边界。",
      recallTopK: 4,
      weakCardBoost: 1.3,
      autoBridge: true,
      autoSuggestDistill: true,
      cardTemplate: {
        extraSections: [
          {
            heading: "## 一句话类比",
            prompt: "用通俗类比讲清核心直觉，并注明类比的局限",
            required: true,
          },
          {
            heading: "## 最小可验证例子",
            prompt: "给出 3-8 行可手算或可运行的极简示例",
          },
        ],
      },
    },
  },
};

const VALID_PRESETS = new Set<DomainPresetId>([
  "general",
  "codebase",
  "paper",
  "defense",
  "feynman",
  "custom",
]);

const VALID_STORAGE = new Set<StorageScopeMode>(["global", "local"]);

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

function sanitizeCardSections(raw: unknown): CardSectionTemplate[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: CardSectionTemplate[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawHeading = typeof obj.heading === "string" ? obj.heading.trim() : "";
    const prompt = typeof obj.prompt === "string" ? obj.prompt.trim() : "";
    if (!rawHeading) continue;
    const heading = rawHeading.startsWith("#") ? rawHeading : `## ${rawHeading}`;
    out.push({
      heading,
      prompt: prompt || `补充「${heading.replace(/^#+\s*/, "")}」要点`,
      required: typeof obj.required === "boolean" ? obj.required : undefined,
    });
    if (out.length >= 6) break;
  }
  return out;
}

function mergeCardTemplate(
  base?: CardTemplateConfig,
  override?: CardTemplateConfig
): CardTemplateConfig | undefined {
  if (!base && !override) return undefined;
  const extraSections =
    override && "extraSections" in override
      ? sanitizeCardSections(override.extraSections) ?? []
      : base?.extraSections
        ? base.extraSections.map((s) => ({ ...s }))
        : undefined;
  const customDistillPrompt =
    override && "customDistillPrompt" in override
      ? typeof override.customDistillPrompt === "string" &&
        override.customDistillPrompt.trim()
        ? override.customDistillPrompt.trim()
        : undefined
      : base?.customDistillPrompt;
  const defaultTags =
    override && Array.isArray(override.defaultTags)
      ? Array.from(
          new Set(
            override.defaultTags
              .map((t) => String(t).trim())
              .filter(Boolean)
              .slice(0, 12)
          )
        )
      : base?.defaultTags
        ? [...base.defaultTags]
        : undefined;

  if (!extraSections?.length && !customDistillPrompt && !defaultTags?.length) {
    return override && "extraSections" in override ? { extraSections: [] } : undefined;
  }
  return {
    ...(extraSections ? { extraSections } : {}),
    ...(customDistillPrompt ? { customDistillPrompt } : {}),
    ...(defaultTags?.length ? { defaultTags } : {}),
  };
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
      cardTemplate: mergeCardTemplate(base.cardTemplate, undefined),
    };
  }

  const style =
    override.teachingStyle && VALID_STYLES.has(override.teachingStyle)
      ? override.teachingStyle
      : base.teachingStyle;

  const preset =
    override.preset && VALID_PRESETS.has(override.preset)
      ? override.preset
      : base.preset;

  const storage =
    override.storage && VALID_STORAGE.has(override.storage)
      ? override.storage
      : base.storage;

  const projectId =
    typeof override.projectId === "string"
      ? override.projectId.trim() || undefined
      : base.projectId;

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
    ...(preset ? { preset } : {}),
    ...(storage ? { storage } : {}),
    ...(projectId ? { projectId } : {}),
    autoBridge:
      typeof override.autoBridge === "boolean"
        ? override.autoBridge
        : base.autoBridge ?? true,
    autoSuggestDistill:
      typeof override.autoSuggestDistill === "boolean"
        ? override.autoSuggestDistill
        : base.autoSuggestDistill ?? true,
    cardTemplate: mergeCardTemplate(base.cardTemplate, override.cardTemplate),
  };
}

/**
 * Resolves effective profile across layers:
 * DEFAULT_LEARNING_PROFILE -> preset base -> globalOverride -> projectOverride.
 */
export function resolveLayeredProfile(
  globalOverride?: Partial<ProjectLearningProfile> | null,
  projectOverride?: Partial<ProjectLearningProfile> | null
): ProjectLearningProfile {
  let current = mergeLearningProfile(
    DEFAULT_LEARNING_PROFILE,
    DOMAIN_PRESETS.general.profile
  );
  if (globalOverride) {
    const gPreset = globalOverride.preset;
    if (gPreset && gPreset !== "custom" && gPreset in DOMAIN_PRESETS) {
      current = mergeLearningProfile(current, DOMAIN_PRESETS[gPreset].profile);
    }
    current = mergeLearningProfile(current, globalOverride);
  }
  if (projectOverride) {
    const pPreset = projectOverride.preset;
    if (pPreset && pPreset !== "custom" && pPreset in DOMAIN_PRESETS) {
      current = mergeLearningProfile(current, DOMAIN_PRESETS[pPreset].profile);
    }
    current = mergeLearningProfile(current, projectOverride);
  }
  return current;
}

export function formatCardTemplateGuidance(
  template?: CardTemplateConfig
): string {
  if (!template) return "";
  const lines: string[] = [];
  if (template.customDistillPrompt) {
    lines.push(`自定义蒸馏指令：${template.customDistillPrompt}`);
  }
  if (template.extraSections && template.extraSections.length > 0) {
    lines.push("卡片附加小节（写入 distill_qa 的 custom_sections）：");
    for (const sec of template.extraSections) {
      const req = sec.required ? "（必填）" : "（可选）";
      lines.push(`- ${sec.heading}${req}：${sec.prompt}`);
    }
  }
  if (template.defaultTags && template.defaultTags.length > 0) {
    lines.push(`默认关联概念标签：${template.defaultTags.join("、")}`);
  }
  return lines.join("\n");
}

export function getProjectProfilePath(project: ProjectScope): string {
  return project.rootPrefix
    ? joinPosix(project.rootPrefix, PROJECT_PROFILE_FILENAME)
    : PROJECT_PROFILE_FILENAME;
}
