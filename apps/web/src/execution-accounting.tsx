import type { RunSummary } from "@agentcontext/contracts";

type Budget = RunSummary["budget"];

function accountingStatus(dimension: Budget["tokens"], usageOverflow: boolean) {
  const status = [];
  if (usageOverflow || dimension.overflow) status.push("Accounting overflow");
  if (dimension.unknownUsage) status.push("Unknown usage");
  if (dimension.reserved === null) status.push("Reservation unavailable");
  else if (dimension.reserved > 0) status.push("Outstanding reservation");
  if (dimension.consumed === null) status.push("Consumption unavailable");
  return status.length ? status.join(" · ") : "Settled to date";
}

export function ExecutionAccounting({ budget }: { budget: Budget }) {
  return (
    <div className="table-wrap">
      <table aria-label="Execution accounting">
        <thead>
          <tr>
            <th>Unit</th>
            <th>Known consumed</th>
            <th>Reserved</th>
            <th>Available budget</th>
            <th>Accounting status</th>
          </tr>
        </thead>
        <tbody>
          {(["tokens", "costUsdMicros"] as const).map((key) => {
            const dimension = budget[key];
            return (
              <tr key={key}>
                <th scope="row">{key === "tokens" ? "Tokens" : "USD micros"}</th>
                <td>{dimension.consumed ?? "Unavailable"}</td>
                <td>{dimension.reserved ?? "Unavailable"}</td>
                <td>{dimension.available ?? (dimension.limit === null ? "Uncapped" : "Unavailable")}</td>
                <td>{accountingStatus(dimension, budget.usageOverflow)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
