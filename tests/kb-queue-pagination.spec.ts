// @vitest-environment jsdom
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { expect, test, vi } from "vitest";

test("queue polling refreshes loaded pages and ignores pagination from the previous project", async () => {
  const require = createRequire(import.meta.url);
  const source = await readFile(
    join(
      dirname(require.resolve("@weibaohui/dsh-kb/package.json")),
      "client/index.js",
    ),
    "utf8",
  );
  const module = { exports: {} as Record<string, React.ComponentType> };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const globals = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean;
  };
  const previous = globals.IS_REACT_ACT_ENVIRONMENT;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  let refreshed = false;
  let delayed = false;
  let finish: ((response: Response) => void) | undefined;
  let pageReads = 0;
  const json = (data: object) =>
    new Response(JSON.stringify({ ok: true, ...data }));
  const row = (id: string, name: string) => ({
    id,
    name,
    kbId: "repo-44",
    status: "done",
    retryable: false,
  });
  vi.useFakeTimers();
  try {
    runInNewContext(
      source + "\nt = makeT(key => ZH[key]); module.exports.Page = KbPage;",
      {
        React,
        require,
        module,
        document,
        window,
        URL,
        console,
        Element,
        CustomEvent,
        AbortController,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        async fetch(input: string) {
          const url = new URL(input, "http://localhost");
          const route = url.pathname.split("/").pop();
          if (route === "kbs")
            return json({
              kbs: [
                { id: "repo-44", name: "First" },
                { id: "repo-45", name: "Second" },
              ],
            });
          if (route === "status")
            return json({
              root: "/fixture",
              pollMs: 1000,
              exclusiveWiki: true,
            });
          if (route === "tree") return json({ entries: [] });
          if (route === "doc")
            return json({
              doc: { kind: "md", body: "# Fixture", rel: "index.md" },
            });
          if (route === "queue") {
            if (url.searchParams.get("kb") !== "repo-44")
              return json({
                items: [],
                nextCursor: "other-page",
                stats: { done: 1 },
              });
            const cursor = url.searchParams.get("cursor");
            if (cursor === "page-3" && delayed)
              return new Promise<Response>((resolve) => {
                finish = resolve;
              });
            if (cursor === "page-2") {
              pageReads++;
              return json({
                items: [
                  row(
                    "second",
                    refreshed ? "second updated" : "second original",
                  ),
                ],
                nextCursor: "page-3",
                stats: { done: 3 },
              });
            }
            return json({
              items: [row("first", "first task")],
              nextCursor: "page-2",
              stats: { done: 3 },
            });
          }
          return new Response("# Fixture", { headers: { ETag: '"fixture"' } });
        },
      },
    );
    const click = async (label: string) => {
      const button = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === label,
      );
      expect(button, label).toBeDefined();
      await act(async () => button!.click());
    };
    await act(async () =>
      root.render(React.createElement(module.exports.Page!)),
    );
    await click("📚知识库");
    await click("⚗️ 蒸馏队列");
    await click("继续加载");
    expect(container.textContent).toContain("second original");
    refreshed = true;
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(pageReads).toBeGreaterThan(1);
    expect(container.textContent).toContain("second updated");
    expect(container.querySelectorAll(".kb-q-row")).toHaveLength(2);
    delayed = true;
    await click("继续加载");
    expect(finish).toBeDefined();
    await act(async () =>
      Simulate.change(container.querySelector("select")!, {
        target: { value: "repo-45" },
      } as never),
    );
    await act(async () =>
      finish!(json({ items: [row("late", "OLD PROJECT")], stats: {} })),
    );
    await click("⚗️ 蒸馏队列");
    expect(container.textContent).not.toContain("OLD PROJECT");
    expect(container.textContent).not.toContain("second updated");
    expect(container.textContent).not.toContain("队列为空");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    document.documentElement.removeAttribute("data-dsh-kb-active");
    vi.useRealTimers();
    if (previous === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT;
    else globals.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
