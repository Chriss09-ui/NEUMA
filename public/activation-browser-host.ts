import { createApplicationApi } from "./application-api.js";
import { installApplicationHostBridge } from "./application-bridge.js";
import { activateApplicationContext, applicationTaskEvent, getApplicationActionContext, getApplicationContext, releaseApplicationContext, setApplicationContext } from "./application-context.js";
import { createApplicationTasks } from "./application-tasks.js";
import type { ApplicationInstance } from "./ui-types.js";

const session = location.pathname.slice(1);
const response = await fetch(`/${session}/instance`);
if (!response.ok) throw new Error("候选页面实例读取失败");
const { agentId, instance, assistant }: { agentId: string; instance: ApplicationInstance; assistant?: boolean } = await response.json();
const api = createApplicationApi((url, options) => fetch(url, {
  ...options, headers: { ...options?.headers, "x-neuma-verification": session },
}));
const panel = document.querySelector<HTMLDetailsElement>("#candidate-assistant")!;
if (assistant) {
  panel.hidden = false;
  const form = panel.querySelector("form")!, input = form.querySelector("textarea")!, output = panel.querySelector("output")!;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    form.querySelector("button")!.disabled = true;
    delete output.dataset.status;
    output.textContent = "";
    try {
      const response = await fetch(`/${session}/assistant`, { method: "POST",
        headers: { "content-type": "application/json", "x-neuma-verification": session },
        body: JSON.stringify({ message: input.value, applicationContext: getApplicationContext(agentId) }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "候选助手未完成对话");
      output.textContent = result.reply;
      output.dataset.status = "passed";
      await tasks.refresh();
    } catch (error) {
      output.textContent = error instanceof Error ? error.message : "候选助手对话失败";
      output.dataset.status = "failed";
    } finally { form.querySelector("button")!.disabled = false; }
  });
}
const frame = document.createElement("iframe");
frame.title = "候选应用";
frame.setAttribute("sandbox", "allow-scripts");
frame.referrerPolicy = "no-referrer";
activateApplicationContext(agentId, instance);
const tasks = createApplicationTasks({ document, api, list: document.createElement("div"), status: document.createElement("span"),
  onChanged: task => bridge.notifyTask(applicationTaskEvent(agentId, task)) });
const bridge = installApplicationHostBridge({ window, frame, instance, agentId, api, opaqueSandbox: true,
  getContext: () => getApplicationActionContext(agentId), onTasks: tasks.refresh,
  onAssistantOpen: () => { if (assistant) panel.open = true; return { opened: !!assistant }; },
  onAssistantContext: snapshot => {
    const receipt = setApplicationContext(agentId, instance.instanceId, snapshot);
    document.body.toggleAttribute("data-assistant-context", snapshot !== null);
    document.body.dataset.contextRevision = String(receipt.revision);
    return receipt;
  },
});
frame.src = instance.url;
document.body.append(frame);
tasks.start(agentId);
window.addEventListener("pagehide", () => { tasks.stop(); bridge(); releaseApplicationContext(agentId, instance.instanceId); });
