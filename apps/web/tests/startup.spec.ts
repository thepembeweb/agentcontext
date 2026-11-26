import { expect, test } from "@playwright/test";
import { waitForAppReady } from "./readiness";

test("waits for delayed mock worker startup before reporting readiness", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mock", "Only mock mode starts a service worker.");
  await page.addInitScript(() => {
    const register = navigator.serviceWorker.register.bind(navigator.serviceWorker);
    navigator.serviceWorker.register = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      return register(...args);
    };
  });
  const started = Date.now();
  await page.goto("/");
  await waitForAppReady(page, testInfo.project.name);
  expect(Date.now() - started).toBeGreaterThanOrEqual(6_000);
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
});

test("reports the runtime while session loading is not yet ready", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "simulated", "This test intercepts the simulated session request.");
  let releaseSession!: () => void;
  const sessionReleased = new Promise<void>((resolve) => { releaseSession = resolve; });
  await page.route("**/api/v1/auth/me", async (route) => {
    await sessionReleased;
    await route.continue();
  });
  try {
    await page.goto("/");
    await expect(page.getByText("Loading session...")).toBeVisible();
    await expect(page.getByTestId("runtime-mode")).toHaveText("simulated mode");
    await expect(page.getByTestId("app-ready")).toHaveCount(0);
  } finally {
    releaseSession();
  }
  await waitForAppReady(page, testInfo.project.name);
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
});
