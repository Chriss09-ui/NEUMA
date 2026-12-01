import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { browserPageResult, testBrowser } from "../helpers/browser.mjs";
import { listeningAddress } from "../helpers/m7-test-boundaries.mjs";

test("浏览器中填写流程文本与任意 JSON 字段，错误可纠正且提交保留类型", async t => {
  const browser = await testBrowser(t); if (!browser) return;
  const page = `<!doctype html><meta charset="utf-8"><div id="panel"></div><pre id="test-result"></pre>
  <script type="module">
    import { createServiceView } from "/agent-services.js";
    const report = payload => document.querySelector("#test-result").textContent = btoa(JSON.stringify(payload));
    try {
      let submitted, submissions = 0;
      const schema = { type: "object", properties: { title: { type: "string" }, payload: {} },
        required: ["title", "payload"], additionalProperties: false };
      const api = {
        services: async () => ({ workflowTasks: [{ id: "task", version: 3, status: "waiting_input",
          waiting: { stepId: "title", inputSchema: schema } }], workers: [], history: [], gateway: {}, environment: {} }),
        resumeTask: async (_agent, _task, value) => { submissions++; submitted = value; }
      };
      const container = document.querySelector("#panel");
      const view = createServiceView({ api, document, container });
      await view.show("one");
      const form = container.querySelector("form.service-task");
      const [title, payload] = form.querySelectorAll("textarea, input");
      if (!title?.getClientRects().length || !payload?.getClientRects().length) throw new Error("Missing visible fields");
      const submit = () => new Promise(done => {
        const button = form.querySelector("button[type=submit]");
        const observer = new MutationObserver(() => {
          if (!button.disabled) { observer.disconnect(); done(); }
        });
        observer.observe(button, { attributes: true, attributeFilter: ["disabled"] });
        form.requestSubmit();
      });
      title.value = "weekly";
      for (const invalid of ["{", '{"rows":1e400}']) {
        payload.value = invalid; await submit();
        if (submissions || !container.querySelector('[data-error="true"]') || payload.value !== invalid) throw new Error("Invalid JSON was not retained for correction");
      }
      const values = [];
      for (const text of ['{"rows":[0,null]}', 'false', '"false"']) {
        payload.value = text;
        await submit();
        values.push(submitted);
      }
      view.hide(); report({ ok: true, result: values });
    } catch (e) { report({ ok: false, error: String(e) }); }
  </script>`;
  const server = createServer(async (req, res) => {
    if (req.url === "/") return void res.writeHead(200, { "content-type": "text/html" }).end(page);
    if (!/^\/[\w-]+\.js$/.test(req.url ?? "")) return void res.writeHead(404).end();
    try {
      const script = await readFile(new URL("../../public" + req.url, import.meta.url));
      res.writeHead(200, { "content-type": "text/javascript" }).end(script);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  assert.deepEqual(await browserPageResult(t, browser, `http://127.0.0.1:${listeningAddress(server).port}/`),
    [{ title: "weekly", payload: { rows: [0, null] } }, { title: "weekly", payload: false }, { title: "weekly", payload: "false" }]);
});
