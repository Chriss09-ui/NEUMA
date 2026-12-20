import type { GroupChild, GroupRecord, GroupTask, StoredIntent, TurnSubmission } from "../contracts/collaboration.mjs";
import { InputError } from "../requirements/core.mjs";
import type { CollaborationService } from "./groups.mjs";
import { fingerprint, now } from "./group-store.mjs";

// Resolve member references before creating any jobs. A failed plan must not start its independent subset.
export function assignContributions(service: CollaborationService, task: GroupTask, intents: StoredIntent[], reviewRequired: boolean) {
  const volunteers = intents.filter((item) => item.participate);
  const dependencies = new Map<string, Set<string>>(), reviewers = new Map<string, string>(), outputs = new Set<string>();
  for (const item of volunteers) {
    const after = new Set(item.afterMemberIds);
    if (item.reviewOfMemberId) {
      if (reviewers.has(item.reviewOfMemberId)) return "同一份原稿有多位审阅者，请指定一位负责复核。";
      reviewers.set(item.reviewOfMemberId, item.agentId);
      after.add(item.reviewOfMemberId);
    }
    if (item.inputs && item.expectedOutput && !item.reviewOfMemberId) {
      const key = JSON.stringify([item.contribution, item.inputs, item.expectedOutput, item.acceptance]);
      if (outputs.has(key)) return "有成员重复认领了相同输入和产出，请区分各自范围。";
      outputs.add(key);
    }
    dependencies.set(item.agentId, after);
  }
  if (reviewRequired && !reviewers.size) return "还没有人认领独立审阅，请明确由谁起草、谁核对。";
  for (const [member, after] of dependencies) {
    for (const target of [...after]) {
      if (!dependencies.has(target)) return "前置工作还没有认领，需补充分工后再开始。";
      // A consumer of a draft must see the reviewed version, even if it only named the author.
      const reviewer = reviewers.get(target);
      if (reviewer && member !== reviewer) after.add(reviewer);
      if (reviewer === member && reviewers.has(member)) return "请先完成一份原稿的审阅，再安排下一次独立审阅。";
    }
  }
  const done = new Set<string>();
  while (done.size < dependencies.size) {
    const before = done.size;
    for (const [member, after] of dependencies) if ([...after].every((id) => done.has(id))) done.add(member);
    if (done.size === before) return "有成员的工作互相等待，请明确先后顺序。";
  }
  const children = new Map<string, GroupChild>();
  for (const { agentId, contribution, inputs, expectedOutput, acceptance, requiresArtifact } of volunteers) {
    const child = service.makeChild(task, { title: contribution, assigneeId: agentId, inputs, expectedOutput, acceptance });
    if (requiresArtifact) { child.requiresArtifact = true; task.requiresArtifact = true; }
    children.set(agentId, child);
  }
  for (const { agentId, reviewOfMemberId } of volunteers) {
    const child = children.get(agentId)!;
    child.dependsOn = [...dependencies.get(agentId)!].map((id) => children.get(id)!.id);
    if (reviewOfMemberId) child.reviewOf = children.get(reviewOfMemberId)!.id;
    if (child.dependsOn.length) child.status = "waiting";
    else service.queue(task, agentId, { childId: child.id });
  }
  return "";
}

export function applyReview(service: CollaborationService, task: GroupTask, child: GroupChild, submission: TurnSubmission) {
  if (!child.reviewOf || !submission.reviewDecision) return;
  const author = task.children.find((value) => value.id === child.reviewOf);
  if (!author?.assigneeId || author.status !== "completed" || author.assigneeId === child.assigneeId) throw new InputError("原稿尚未就绪，无法审阅");
  child.reviewDecision = submission.reviewDecision;
  if (submission.reviewDecision === "approve") return;
  child.reason = submission.result;
  // One automatic revision. Keep both attempts in the existing internal result messages.
  if (author.reviewFeedback) { child.status = "needs_input"; return; }
  author.reviewFeedback = submission.result;
  author.supersededArtifactIds = [...new Set([...author.supersededArtifactIds ?? [], ...author.artifactIds])];
  author.artifactIds = []; author.status = "queued"; author.updatedAt = now();
  child.status = "waiting";
  service.queue(task, author.assigneeId, { childId: author.id });
}

export function verifyArtifacts(record: GroupRecord, task: GroupTask, refs: string[]) {
  for (const ref of refs) {
    const file = record.artifacts.find((item) => item.id === ref);
    if (!file) throw new InputError("只能引用本群已发布的成果");
    if (file.taskId !== task.id || !task.participants.some((item) => item.id === file.agentId)
      || task.children.some((child) => child.supersededArtifactIds?.includes(ref))) throw new InputError("交付只能引用本任务有效的文件，旧版或其他任务的文件只能作为参考");
    if (!file.content.trim() || file.size !== Buffer.byteLength(file.content) || file.hash !== fingerprint(file.content)) throw new InputError("文件为空或快照校验失败，请重新发布");
  }
}

export function deliveryGap(task: GroupTask, refs: string[]) {
  if (task.children.some((value) => value.required && value.reviewOf && (value.status !== "completed" || value.reviewDecision !== "approve")))
    return "独立审阅尚未通过，请说明分歧并补充依据，或明确部分交付。";
  if (task.children.some((value) => value.required && (value.status !== "completed" || !value.result?.trim() || value.pendingQuestions?.length)))
    return "必需子任务尚未完成，请明确部分交付或继续协调。";
  if ((task.questions ?? []).some((question) => question.askerId === task.ownerId && !question.childId && question.status !== "answered"))
    return "整合所需问题尚未获得实际答复，请继续等待或明确部分交付。";
  if (task.requests?.some((item) => item.status === "needs_user")) return "仍有外部协助请求待处理，请先说明缺口或部分交付。";
  if (task.requiresArtifact && !refs.length) return "尚未提供可核验的本次文件，请发布并引用有效文件，或说明缺少的材料。";
  if (task.children.some((child) => child.required && child.requiresArtifact && !child.artifactIds.some((ref) => refs.includes(ref))))
    return "还没有引用约定交付的文件，请核对本次最终版本。";
  return "";
}
