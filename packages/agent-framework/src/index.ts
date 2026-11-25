import { Annotation, END, START, StateGraph } from "@langchain/langgraph";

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
