interface DevelopmentElement<E> {className:string;textContent:string|null;setAttribute(key:string,value:string):unknown;append(...nodes:E[]):unknown;addEventListener(name:"click"|"toggle"|"error",listener:()=>unknown):unknown;type?:string;disabled?:boolean;open?:boolean}
interface DevelopmentDocument<E> {createElement(tag:string):E}
import type { agentDevelopmentState } from "./agent-runtime.js";
import type { FileView, DevelopmentView } from "./ui-types.js";
import { developmentPhases } from "./agent-runtime.js";

export const agentIconChoices = [["📚", "书籍"], ["✍️", "写作"], ["🔎", "研究"], ["💼", "工作"], ["🧩", "工具"], ["💡", "灵感"]] as const;

export function pageCheckDetails<E extends DevelopmentElement<E>>(record: DevelopmentView, make: (tag: keyof HTMLElementTagNameMap, cls: string, text?: string) => E) {
  const checks = record.pageChecks;
  if (!checks?.trials.length) return null;
  const panel = make("details", "development-tasks development-checks");
  const latest = checks.trials.at(-1)!;
  panel.append(make("summary", "", `页面检查 · 最近一次${latest.title}${latest.status} · 正式验收${checks.formal}`),
    make("p", "development-summary", `${checks.verification ?? ""}独立探索${checks.exploration}。共 ${checks.trials.length} 次记录，最近的在最前。`));
  for (const trial of checks.trials.slice().reverse()) {
    const details = make("details", "development-trial");
    const repaired = trial.repairedIn ? ` · 版本 ${trial.repairedIn} 已修复并复测` : "";
    details.append(make("summary", "", `${trial.title} · 版本 ${trial.version} · ${trial.status}${repaired}`));
    if (trial.steps.length) {
      const ended = trial.failedStep ?? trial.confirmed;
      const remaining = Math.max(0, trial.steps.length - ended);
      const progress = trial.failedStep ? `第 ${trial.failedStep} 步未通过` : `已确认 ${trial.confirmed} 步`;
      const pending = remaining ? `，还有 ${remaining} 步未确认` : "";
      const steps = trial.steps.slice(0, ended).join(" → ");
      details.append(make("p", "development-trial-steps", `${steps}（${progress}${pending}）`));
    }
    details.append(make("p", "development-trial-result", trial.detail));
    if (trial.formal) details.append(make("p", "development-trial-result", `本版正式验收${trial.formal}。`));
    if (trial.images) {
      let loaded = false;
      details.addEventListener("toggle", () => {
        if (!details.open || loaded) return;
        loaded = true;
        const pictures = make("div", "development-trial-images");
        const prefix = `/api/agents/${encodeURIComponent(record.agentId)}/development/${encodeURIComponent(record.id)}/${encodeURIComponent(trial.id)}`;
        for (let i = 0; i < Math.min(2, trial.images); i++) {
          const label = trial.images === 1 ? "检查截图" : i === 0 ? "操作前" : "操作后";
          const figure = make("figure", ""), caption = make("figcaption", "", label + " · 点击查看原图"), image = make("img", "");
          image.setAttribute("alt", `版本 ${trial.version} · ${label}`);
          image.addEventListener("error", () => {
            image.setAttribute("hidden", "");
            caption.textContent = `${label}截图暂时无法读取，请重新核实本次检查。`;
          });
          image.setAttribute("src", `${prefix}/${i}.png`);
          const link = make("a", "");
          link.setAttribute("href", `${prefix}/${i}.png`);
          link.setAttribute("target", "_blank");
          link.setAttribute("rel", "noopener noreferrer");
          link.setAttribute("title", "打开原图");
          link.append(image);
          figure.append(link, caption); pictures.append(figure);
        }
        details.append(pictures);
      });
    }
    panel.append(details);
  }
  return panel;
}

export function createDevelopmentView<E extends DevelopmentElement<E>=HTMLElement>(state: ReturnType<typeof agentDevelopmentState>, { phase, label, busy = false, stopping = false, tasksOpen, onStart, onStop, onLibraryDecision, showActions = true }: { phase?: string | undefined; label?: string | undefined; busy?: boolean | undefined; stopping?: boolean | undefined; tasksOpen?: boolean | undefined; onStart?: (() => unknown) | undefined; onStop?: (() => unknown) | undefined; onLibraryDecision?: (approved:boolean)=>Promise<void>; showActions?: boolean | undefined } = {}, documentRef:DevelopmentDocument<E> = document as DevelopmentDocument<E>) {
  const make = (tag:keyof HTMLElementTagNameMap, className: string, text = "") => {
    const element = documentRef.createElement(tag); element.className = className; element.textContent = text; return element;
  };
  const record = state.record, activePhase = phase || record?.phase;
  const root = make("section", "development-progress");
  root.setAttribute("aria-label", "研发进度");
  root.setAttribute("tabindex", "-1");
  root.setAttribute("aria-busy", String(busy || state.active));
  const header = make("div", "development-heading"), heading = make("strong", "", "研发进度");
  const status = make("span", "development-state", stopping ? "正在停止研发…" : busy ? "研发进行中" : state.label);
  status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite");
  header.append(heading, status); root.append(header);
  const steps = make("ol", "development-steps"); steps.setAttribute("aria-label", "研发的五个阶段");
  for (const [index, [id, title]] of developmentPhases.entries()) {
    const step = make("li", "development-step");
    if (record?.status === "completed") step.setAttribute("data-state", "complete");
    else if (activePhase === id) { step.setAttribute("data-state", "current"); step.setAttribute("aria-current", "step"); }
    const number = make("span", "development-step-number", String(index + 1)); number.setAttribute("aria-hidden", "true");
    step.append(number, make("span", "", title)); steps.append(step);
  }
  root.append(steps, make("p", "development-summary", stopping ? "正在保存已完成的进度，已有改动会保留。" : label || state.summary));
  const tasks = (Array.isArray(record?.tasks) ? record.tasks : []).filter((task) => task && typeof task.title === "string");
  let taskDetails = null;
  if (tasks.length) {
    const completed = tasks.filter((task) => task.status === "verified").length;
    const details = make("details", "development-tasks"); details.open = tasksOpen ?? (busy || state.active); taskDetails = details;
    details.append(make("summary", "", `任务进度 · ${completed}/${tasks.length} 已通过`));
    const list = make("ul", "development-task-list");
    const labels: Record<string, string> = { pending: "待开发", active: "开发中", verified: "已通过", blocked: "受阻" };
    for (const task of tasks) {
      const item = make("li", "development-task"); item.setAttribute("data-state", task.status);
      if (task.id === record!.currentTaskId) item.setAttribute("aria-current", "true");
      item.append(make("span", "", task.title), make("span", "development-task-status", labels[task.status] || "待确认"));
      list.append(item);
    }
    details.append(list); root.append(details);
  }
  const checkDetails = record && pageCheckDetails(record, make);
  if (checkDetails) root.append(checkDetails);
  const proposal = record?.pageProposal;
  if (proposal) {
    const prompt = make("section","development-library");
    prompt.setAttribute("aria-label","新页面组件确认");
    prompt.append(make("strong","",`允许本次使用 ${proposal.name} ${proposal.version} 吗？`),
      make("p","",proposal.purpose),
      make("p","","此组件来自 npm，已在隔离页面通过导入检查。它会与页面代码共享已授权的动作和页面数据。允许范围仅限本次研发和下列版本。"));
    const details = make("details","development-tasks");
    details.append(make("summary","",`查看 ${proposal.packages.length} 个包的来源和许可 · 试打包 ${sizeText(proposal.bytes)}`));
    const list = make("ul","development-task-list");
    for (const pkg of proposal.packages) list.append(make("li","",`${pkg.name} ${pkg.version} · ${pkg.license}\n${pkg.source}`));
    details.append(list); prompt.append(details);
    const controls = make("div","development-actions"), status = make("span","development-summary");
    status.setAttribute("role","status");
    const allow = make("button","primary","仅本次允许"), reject = make("button","secondary","不用这个版本");
    for (const button of [reject,allow]) {
      button.type="button"; button.disabled=busy || !onLibraryDecision;
      button.addEventListener("click",async () => {
        if (button.disabled || !onLibraryDecision) return;
        reject.disabled=allow.disabled=true; status.textContent="正在保存…";
        try { await onLibraryDecision(button === allow); status.textContent="已保存"; }
        catch (error) {
          reject.disabled=allow.disabled=false;
          status.textContent=error instanceof Error ? error.message : "未能保存，请重试。";
        }
      });
    }
    controls.append(status,reject,allow); prompt.append(controls); root.append(prompt);
  }
  const actions = make("div", "development-actions");
  let start = null, stop = null;
  if (showActions && (busy || state.active)) {
    stop = make("button", "secondary", stopping ? "正在停止…" : "停止研发"); stop.type = "button"; stop.disabled = stopping;
    stop.addEventListener("click", onStop!); actions.append(stop);
  } else if (showActions && (state.canStart || state.canResume)) {
    start = make("button", "primary", state.actionLabel); start.type = "button";
    start.addEventListener("click", onStart!); actions.append(start);
  }
  if (start || stop) root.append(actions);
  return { root, start, stop, taskDetails, checkDetails, checks: record?.pageChecks, runId: record?.id };
}

function sizeText(bytes:number) {
  return bytes < 1024 ? bytes+" B" : bytes < 1024*1024 ? (bytes/1024).toFixed(1)+" KiB" : (bytes/1024/1024).toFixed(1)+" MiB";
}

export function describeEnvironment(env:NonNullable<DevelopmentView["environment"]>) {
  return [env.runtime ?? (env.compiler ? "" : "受管服务"),
    env.compiler ? `esbuild ${env.compiler} · ${env.assets} 项本地资源 · ${sizeText(env.bytes)}` : "",
    ...env.packages.map(pkg => [pkg.target==="browser" ? "页面" : "后台",pkg.name+" "+pkg.version,pkg.purpose,
      pkg.source,pkg.license,pkg.bytes ? sizeText(pkg.bytes) : "",pkg.cached===undefined ? "" : pkg.cached ? "复用缓存" : "本次下载"].filter(Boolean).join(" · "))].filter(Boolean).join("\n");
}

export function fileDescription(file: FileView) {
  const size = file.size < 1024 ? `${file.size} B` : file.size < 1024 * 1024 ? `${(file.size / 1024).toFixed(1)} KB` : `${(file.size / 1024 / 1024).toFixed(1)} MB`;
  const date = new Date(file.updatedAt);
  const time = Number.isNaN(date.getTime()) ? "" : new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(date);
  return `${/\.html?$/i.test(file.path) ? "网页" : "文本"} · ${size}${time ? ` · ${time}` : ""}`;
}

export function newestFiles(files: FileView[]) {
  return [...files].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.path.localeCompare(b.path));
}

export function staticArtifactDocument(content: string, documentRef = document) {
  // The template is inert; generated HTML is only displayed inside an empty-permission sandbox.
  const template = documentRef.createElement("template");
  template.innerHTML = content;
  for (const node of template.content.querySelectorAll("script,meta,base,link,iframe,frame,object,embed,portal,noscript,template,animate,animateMotion,animateTransform,set")) node.remove();
  for (const node of template.content.querySelectorAll("*")) {
    for (const attribute of [...node.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith("on") || ["href", "xlink:href", "srcset", "action", "formaction", "ping", "target", "srcdoc", "http-equiv"].includes(name)
        || (name === "src" && !/^data:image\/(png|jpeg|gif|webp);base64,/i.test(attribute.value))) node.removeAttribute(attribute.name);
    }
  }
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>${template.innerHTML}</body></html>`;
}
