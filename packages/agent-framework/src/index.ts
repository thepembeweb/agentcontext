import { Annotation, END, START, StateGraph } from "@langchain/langgraph";

export { LangGraphExecutionHandler } from "./runtime";
export { ExecutionCheckpointSaver } from "./checkpoint-saver";

export const SmokeState = Annotation.Root({
  input: Annotation<string>(),
  toolRequested: Annotation<string>(),
  toolResult: Annotation<string>(),
  output: Annotation<string>()
});

export async function runGraphSmokeTest(): Promise<{
  output: string;
  toolRequested: string;
  toolResult: string;
}> {
  const graph = new StateGraph(SmokeState)
    .addNode("toolNode", async (state) => {
      const toolRequested = `structured-tool:${state.input}`;
      return {
        toolRequested,
        toolResult: `scripted-result:${state.input}`
      };
    })
    .addNode("finishNode", async (state) => ({
      output: `${state.toolResult}|completed`
    }))
    .addEdge(START, "toolNode")
    .addEdge("toolNode", "finishNode")
    .addEdge("finishNode", END)
    .compile();

  const result = await graph.invoke({ input: "lambda-p95", toolRequested: "", toolResult: "", output: "" });
  return {
    output: result.output,
    toolRequested: result.toolRequested,
    toolResult: result.toolResult
  };
}

export async function runRefineryGraph<T>(transition: () => Promise<T>, awaitingHuman: (value: T) => boolean): Promise<T> {
  const State = Annotation.Root({ result: Annotation<T>(), waiting: Annotation<boolean>() });
  const graph = new StateGraph(State)
    .addNode("transition", async () => {
      const result = await transition();
      return { result, waiting: awaitingHuman(result) };
    })
    .addNode("awaitHumanAnswer", async () => ({}))
    .addConditionalEdges("transition", (state) => state.waiting ? "awaitHumanAnswer" : END)
    .addEdge(START, "transition")
    .addEdge("awaitHumanAnswer", END)
    .compile();
  const state = await graph.invoke({});
  return state.result;
}
export { investigationContext } from "./investigation-plan";
export { knowledgeContext, citationPointer, logicalKnowledgeQuery } from "./knowledge-plan";
