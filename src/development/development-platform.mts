import { isDeepStrictEqual } from "node:util";
import { validatePlatformMetadata } from "../architecture/platform-contract.mjs";
import { architectureGlobalIssues } from "../architecture/architecture-stage-semantics.mjs";
import { validateArchitecturePlatformClaims } from "../architecture/architecture-platform-claims.mjs";
import { InputError } from "../requirements/core.mjs";
import { projectNetworkPolicy, platformTaskBrief, PLATFORM_PROOF_RULE, renderPlatformBoundaries } from "../runtime/platform-boundaries.mjs";
import { RUNTIME_CAPABILITY_CONTRACT } from "../runtime/runtime-capability-contract.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";
import { networkAllowed } from "../runtime/web-capabilities.mjs";
import { ACCEPTANCE_ADAPTER_GUIDE, validateAcceptanceVerification } from "../verification/acceptance-contract.mjs";
import type { PassedDevelopmentArchitecture } from "./development-controller-types.mjs";
import { developmentExecutionConfig } from "./development-execution-config.mjs";

export function developmentNetworkAllowed(architecture: unknown) {
  const { platformSnapshot, requirements, draft } = objectFields(architecture);
  return objectFields(objectFields(platformSnapshot).network).allowNetwork !== false && networkAllowed(requirements, draft);
}

/** A recovery must keep its approved sources, including restrictions outside the candidate hash. */
export function checkDevelopmentSource(approved: PassedDevelopmentArchitecture, current: unknown) {
  const source = objectFields(current), frozen = objectFields(approved);
  if (!isDeepStrictEqual(source.requirementFidelity, frozen.requirementFidelity)
    || !isDeepStrictEqual(source.fidelityJudgmentCheckpoint, frozen.fidelityJudgmentCheckpoint))
    throw new InputError("研发依据的范围复核报告或历史裁决已变化。已保留原记录，请核对同版架构的批准依据。");
  if (source.platformHash !== approved.platformHash || source.platformContractVersion !== approved.platformContractVersion
    || !isDeepStrictEqual(source.platformSnapshot, approved.platformSnapshot)
    || !isDeepStrictEqual(source.runtimeCapabilities, approved.runtimeCapabilities)
    || !isDeepStrictEqual(source.requirements, approved.requirements)
    || !isDeepStrictEqual(source.design, approved.design)
    || !isDeepStrictEqual(source.deferredVerifications, approved.deferredVerifications)
    || source.sourceFingerprint !== approved.sourceFingerprint
    || !isDeepStrictEqual(objectFields(source.draft).interaction, approved.draft?.interaction)
    || developmentNetworkAllowed(current) !== developmentNetworkAllowed(approved))
    throw new InputError("研发依据的需求、交互、联网政策或平台契约已变化。旧记录保留，先核对同版架构与授权。");
}

export function checkDevelopmentPlatform(architecture: PassedDevelopmentArchitecture) {
  validatePlatformMetadata(architecture);
  const { design, draft, runtimeCapabilities } = architecture;
  developmentExecutionConfig(architecture);
  if (design.schemaVersion === 2 || design.schemaVersion === 3) {
    if (draft?.interaction && !design.interaction)
      throw new InputError("已确认交互方式，但研发交付选择缺失。先核对已批准架构，不推定页面或助手权限。");
    const issues = architectureGlobalIssues({ ...design, schemaVersion: design.schemaVersion },
      draft?.interaction ? { draft } : {}, "design", true);
    const mismatch = issues.find(issue => issue.path.startsWith("design.interaction.") || issue.path.startsWith("design.execution."));
    if (mismatch) throw new InputError(`研发交付选择与已确认方案不一致（${mismatch.path}）。${mismatch.message}`);
  }
  for (const item of design.acceptance) {
    const verification = validateAcceptanceVerification(item);
    if (verification.adapterId === "page-resources" && !design.interaction?.page)
      throw new InputError("未选托管页面，架构不能将验收交给 page-resources。");
  }
  if (architecture.platformContractVersion === 4 && runtimeCapabilities !== undefined
    && !isDeepStrictEqual(runtimeCapabilities, RUNTIME_CAPABILITY_CONTRACT))
    throw new InputError("已批准的运行能力契约与当前宿主不一致，先核对版本和摘要，再恢复研发。");
  validateArchitecturePlatformClaims(design, { runtimeCapabilities, acceptanceAdapterGuide: ACCEPTANCE_ADAPTER_GUIDE });
}

export function developmentPlatformFacts(architecture: PassedDevelopmentArchitecture, hostedPage: boolean) {
  const { platformSnapshot, draft, design } = architecture, allowNetwork = developmentNetworkAllowed(architecture);
  const common = platformTaskBrief(platformSnapshot, draft?.interaction ?? design.interaction, { networkPermitted: allowNetwork, hostedPage })
    || [PLATFORM_PROOF_RULE, projectNetworkPolicy(allowNetwork)].join("\n");
  const guide = [common, "交付和运行选择按 design 与 executionConfig 核对。能力目录和平台快照记录原始版本，本轮权限只能收紧。"
    + "文件、状态和输入限额按同版原文分别核对，单次上限不能证明分段处理一定可行或不可行。控制器按实际环境和回执判定结果。",
    renderPlatformBoundaries(hostedPage ? {} : { page: "" })].join("\n");
  return { common, guide, allowNetwork };
}
