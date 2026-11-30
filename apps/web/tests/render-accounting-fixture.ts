import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ExecutionAccounting } from "../src/execution-accounting";
import { CapturedEvaluationMeasures } from "../src/evaluation-results";

let root: Root | undefined;
export function renderAccounting(
  props: Parameters<typeof ExecutionAccounting>[0] | Parameters<typeof CapturedEvaluationMeasures>[0]
) {
  if (!root) {
    const container = document.createElement("section");
    document.body.append(container);
    root = createRoot(container);
  }
  root.render(
    "budget" in props
      ? createElement(ExecutionAccounting, props)
      : createElement(CapturedEvaluationMeasures, props)
  );
}
