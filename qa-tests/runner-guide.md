# Run manual QA in DEVUI

Start an isolated [Mock or Simulated QA profile](seed-operator-guide.md) and sign in with a recognized fixture persona. Open **DEVUI**, then select **QA**. The tab offers **Tests**, **Journeys** and **Results**. Choose **Start QA session** after the current fixture context loads.

## Follow a test or journey

1. Search **Tests** by ID or title. Use feature, priority, runtime, persona and outcome filters to narrow the list. **Journeys** can be searched by ID, objective or participant. Use the linked case IDs to move from a journey to its test cases.
2. Add the case or journey to the session. Read its fixture requirements and open the documented preconditions. The runner can check the current mode, scenario, known persona and workspace. Verify seed-specific data, access requirements and any stage-specific handoff described in the instructions. Use **Users**, **Workspaces** or **Scenarios** to change context through the existing controls.
3. Work in the application, then use **Next step** or **Next stage** to review the following instruction. Read the expected result, negative checks, evidence requirements and cleanup. Each journey stage identifies its actor and workspace where the source describes them.
4. Choose **Record outcome** and select **Pass**, **Fail** or **Blocked**. Give a reason for Fail or Blocked. Confirm the documented prerequisites and your actual check when recording Pass or Fail. An expected authorization denial can pass. Selected cases begin as **Not run**.
5. Choose **Correct latest outcome** from the original actor and fixture context, or **Record rerun** to append another attempt. Both keep previous attempts in history. Correcting a stage keeps its original place in the journey. Rerunning an earlier stage requires rerunning the dependent stages in order. The Results summary uses the latest outcome per case.
6. Use **Results** to review the latest case counts and filter by outcome. Recorded progress counts pass, fail and blocked cases against all selected cases. Journeys have their own progress and require explicit stage passes and the documented final state.

Use DEVUI **Users** for supported cross-role handoffs. It creates the genuine new application session before the runner transfers its selected entry, progress and structured provenance. A persona can see and export its own notes. Use normal sign-in for authentication cases. An ordinary sign-in as another actor cannot reopen the run. Return as the original eligible actor to continue.

Fixture replacement retires the previous application session. After sign-in, compare the current scenario and revision with the saved attempt, then start a new attempt or recheck the stage as directed by the catalogue. If recovery offers **Check current session**, use it to verify the cookie before reopening DEVUI. If a fixture check fails, reopen DEVUI and wait for a verified context. A changed context requires a new outcome form. A reload, closed page, or environment restart loses the local run, so export needed results first.

Cases for durable-local, live-gated and planned capabilities remain visible and may be recorded as Blocked in the runner. Native Simulated flows retain the documented Mock limitations.

## Download the report

From **Results**, choose **Download Markdown report**. The download contains outcomes, attempts, structured fixture provenance, journey progress and the exporting actor's sanitized observations. Use only synthetic summaries and issue references such as `#123` or `QA-123`. Do not paste credentials, private workspace information, raw payloads, logs or traces. The formatter escapes Markdown and redacts recognized credential patterns. Review the file before sharing. Store local reports in a private directory or the repository's ignored `test-results/`. [Run evidence](runs/README.md)

### Illustrative report excerpt

The following is an example with fictitious observations, not actual execution evidence.

```markdown
# Manual QA execution report

Manually recorded synthetic evidence. Scope is local development QA.

- Initial context · mock · profile full · scenario healthy · generation 2 · revision 0
- Selected cases · 2
- Pass · 1
- Fail · 0
- Blocked · 0
- Not run · 1
- Recorded progress · 1/2

### QA-AUTH-001 — Sign in as owner, reject a wrong password and sign out

- Latest outcome · Pass
- Attempt 1 · Pass · initial
  - Actor · user-olivia (P-ORG-OWNER)
  - Observation · The sign-in screen returned after sign-out.

### QA-USR-002 — Rename an account, revoke its session and reset credentials

- Latest outcome · Not run
```
