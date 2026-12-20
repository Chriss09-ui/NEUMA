import type { GroupChild, GroupJob, GroupMessage, GroupRecord, GroupTask } from "../contracts/collaboration.mjs";
import { InputError } from "../requirements/core.mjs";
import { fingerprint, now } from "./group-store.mjs";

export const readyDependencies = (task: GroupTask, child: GroupChild) => !child.pendingQuestions.length
  && child.dependsOn.every(ref => task.children.some(item => item.id === ref && item.status === "completed"));

// The reviewer also needs the inputs of the draft, without attaching them as the author's output.
export function handoffSources(task: GroupTask, child: GroupChild) {
  const draft = child.reviewOf ? task.children.find(item => item.id === child.reviewOf) : undefined;
  const ids = new Set([...child.dependsOn, ...draft?.dependsOn ?? []]);
  return task.children.filter(item => ids.has(item.id) && item.status === "completed");
}

export function workVersion(record: GroupRecord, task: GroupTask, child: GroupChild) {
  const files = new Map(record.artifacts.map(file => [file.id, file.hash]));
  return fingerprint({
    task: task.id, generation: task.generation, child: child.id, assignee: child.assigneeId,
    goal: task.goal, description: child.description, inputs: child.inputs, output: child.expectedOutput, acceptance: child.acceptance,
    updates: child.updateMessageIds, feedback: child.reviewFeedback,
    dependencies: handoffSources(task, child).map(item => [item.id, item.result, item.reviewDecision, item.reviewFeedback,
      item.artifactIds.map(id => [id, files.get(id)])]),
    answers: task.questions?.filter(q => q.childId === child.id && q.status === "answered").map(q => [q.id, q.answerId, q.result]) ?? []
  });
}

export function handoffContext(record: GroupRecord, task: GroupTask, job: GroupJob, child?: GroupChild) {
  if (!task.handoffVersion || !(job.kind === "work" && child || job.kind === "integration")) return {};
  const sources = child ? handoffSources(task, child) : task.children.filter(item => item.status === "completed");
  const refs = new Set(sources.flatMap(item => item.artifactIds));
  const files = record.artifacts.filter(file => file.taskId === task.id && refs.has(file.id))
    .map(({ id, name, childId, hash }) => ({ id, name, childId, hash }));
  return { handoff: {
    from: sources.map(item => item.id), files,
    updateMessageIds: child?.updateMessageIds ?? [],
    answerIds: task.questions?.flatMap(q => q.childId === (child?.id ?? null) && q.askerId === job.agentId && q.answerId ? [q.answerId] : []) ?? []
  } };
}

export function validateOutputs(record: GroupRecord, task: GroupTask, child: GroupChild, refs: string[]) {
  if (refs.some(id => !record.artifacts.some(file => file.id === id && file.childId === child.id
    && file.agentId === child.assigneeId && file.taskId === task.id)))
    throw new InputError("只能提交本人在本子任务发布的成果。依赖文件由系统交接，其他成员的成果留给整合者汇总。");
}

export function affectedChildren(task: GroupTask, agentId: string, ids: unknown) {
  if (!Array.isArray(ids) || ids.length > task.children.length || ids.some(id => typeof id !== "string"
    || !task.children.some(c => c.id === id && c.assigneeId && (task.ownerId === agentId || c.assigneeId === agentId)
      && !["failed", "cancelled", "interrupted"].includes(c.status))))
    throw new InputError("只能指出自己负责的有效子任务，整合者可指出本次工作中受影响的子任务");
  return [...new Set<string>(ids)];
}

// Only a confirmed business update may invalidate a result. A mention or a status notice cannot do so.
export function applyWorkUpdate(record: GroupRecord, task: GroupTask, agentId: string, input: GroupMessage, ids: string[] | undefined) {
  const roots = ids ?? task.children.filter(item => item.assigneeId === agentId
    && ["needs_input", "declined"].includes(item.status) && !item.pendingQuestions.length).map(item => item.id);
  const affected = new Set(roots);
  for (const id of affected) for (const child of task.children)
    if (child.dependsOn.includes(id) && !["failed", "interrupted", "cancelled"].includes(child.status)) affected.add(child.id);
  for (const child of task.children) {
    if (!affected.has(child.id)) continue;
    const previousId = child.updateMessageIds?.at(-1);
    const previous = previousId && record.messages.find(m => m.id === previousId);
    if (previous && previous.content === input.content && fingerprint(previous.attachmentIds ?? []) === fingerprint(input.attachmentIds ?? [])) continue;
    (child.updateMessageIds ??= []).push(input.id);
    if (child.status === "running") continue; // The submit check compares the input version again.
    if (child.artifactIds.length) child.supersededArtifactIds = [...new Set([...child.supersededArtifactIds ?? [], ...child.artifactIds])];
    child.artifactIds = []; child.result = ""; child.reason = ""; delete child.reviewDecision;
    child.status = "waiting"; child.updatedAt = now();
    task.integrationSignature = null;
  }
}
