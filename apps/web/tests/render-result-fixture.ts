import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { RunResult } from "../src/run-result";

export function renderResult(props: Pick<Parameters<typeof RunResult>[0], "result" | "citation">) {
  const container = document.createElement("section");
  container.id = "result-fixture";
  document.body.append(container);
  createRoot(container).render(createElement(RunResult, { ...props, inspect: () => {} }));
}
