const apiBaseUrl = requiredEnv("TIRESTREAM_API_BASE_URL").replace(/\/+$/, "");
const refreshSecret = requiredEnv("ATD_REFRESH_TRIGGER_SECRET");
const resendApiKey = process.env.RESEND_API_KEY?.trim() || "";
const alertTo = requiredEnv("OWNER_NOTIFICATION_EMAIL");
const alertFrom = requiredEnv("RESEND_FROM_EMAIL");
const resendApiUrl =
  process.env.RESEND_API_BASE_URL?.trim() || "https://api.resend.com/emails";
const triggerUrl = `${apiBaseUrl}/api/internal/atd-refresh`;
const statusUrl = `${triggerUrl}/status`;
const pollIntervalMs = positiveIntegerEnv(
  "ATD_REFRESH_POLL_INTERVAL_MS",
  30_000,
);
const maxWaitMs = positiveIntegerEnv(
  "ATD_REFRESH_MAX_WAIT_MS",
  6 * 60 * 60 * 1000,
);
const requestStartedAt = Date.now();
const headers = {
  authorization: `Bearer ${refreshSecret}`,
  accept: "application/json",
};

let trigger;
try {
  trigger = await fetchJson(triggerUrl, {
    method: "POST",
    headers,
  });
} catch (error) {
  // A lost response can happen after the API accepted the POST. Check status
  // once before reporting failure; never submit a second refresh POST.
  const status = await fetchJson(statusUrl, { headers }).catch(() => null);
  const current = status?.response.ok ? status.body?.current : null;
  const lastAttempt = Date.parse(current?.lastAttempt ?? "");
  const belongsToThisRun =
    Number.isFinite(lastAttempt) && lastAttempt >= requestStartedAt - 120_000;

  if (!belongsToThisRun) {
    await sendFailureAlert(
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }

  console.warn(
    "The trigger response was lost, but the production API recorded this refresh.",
  );
}

if (trigger) {
  if (trigger.response.status === 409) {
    const error =
      "An ATD scrape is already running; this scheduled refresh did not start.";
    await sendFailureAlert(error);
    throw new Error(error);
  }
  if (trigger.response.status !== 202) {
    const error = `ATD refresh trigger failed with HTTP ${trigger.response.status}: ${JSON.stringify(trigger.body)}`;
    await sendFailureAlert(error);
    throw new Error(error);
  }
}

console.log("Production accepted the scheduled ATD refresh.");

const deadline = Date.now() + maxWaitMs;
while (Date.now() < deadline) {
  await delay(pollIntervalMs);

  let statusResult;
  try {
    statusResult = await fetchJson(statusUrl, { headers });
  } catch (error) {
    throw error;
  }
  const { response, body } = statusResult;
  if (!response.ok) {
    throw new Error(
      `ATD refresh status check failed with HTTP ${response.status}: ${JSON.stringify(body)}`,
    );
  }

  const current = body?.current;
  const lastAttempt = Date.parse(current?.lastAttempt ?? "");
  const belongsToThisRun =
    Number.isFinite(lastAttempt) && lastAttempt >= requestStartedAt - 120_000;

  if (belongsToThisRun && current.status === "ok") {
    console.log(
      `Production ATD refresh completed successfully (${current.itemsUpdated} products).`,
    );
    process.exit(0);
  }
  if (belongsToThisRun && current.status === "error") {
    throw new Error(
      `Production ATD refresh failed: ${current.error ?? "unknown error"}`,
    );
  }

  console.log(
    `Waiting for production ATD refresh: status=${current?.status ?? "unknown"}, ` +
      `sizes-in-progress=${body?.scrapeInProgress ?? false}`,
  );
}

throw new Error(`Production ATD refresh did not finish within ${maxWaitMs}ms.`);

async function sendFailureAlert(error) {
  if (!resendApiKey) {
    console.warn(
      "Runner fallback alert skipped: RESEND_API_KEY is not configured; the app's Replit Resend failure email remains the alert path.",
    );
    return false;
  }

  try {
    const failedAt = new Date().toISOString();
    const subject = "TireStream alert: ATD inventory refresh failed";
    const text =
      `The scheduled ATD inventory refresh failed at ${failedAt}.\n\n` +
      `Error: ${error}\n\n` +
      "The previous inventory remains protected; check the ATD account or scheduler setup before retrying.";
    const html =
      `<p>The scheduled ATD inventory refresh failed at ${escapeHtml(failedAt)}.</p>` +
      `<p><strong>Error:</strong> ${escapeHtml(error)}</p>` +
      "<p>The previous inventory remains protected; check the ATD account or scheduler setup before retrying.</p>";
    const alert = await fetchJson(resendApiUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${resendApiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: alertFrom,
        to: [alertTo],
        subject,
        text,
        html,
      }),
    });
    if (!alert.response.ok) {
      console.error(
        `Resend did not confirm the trigger-failure email (HTTP ${alert.response.status}).`,
      );
      return false;
    }
    console.log("Trigger-failure email sent through Resend.");
    return true;
  } catch (alertError) {
    console.error(
      "Could not deliver the trigger-failure email through Resend.",
      alertError instanceof Error ? alertError.message : String(alertError),
    );
    return false;
  }
}

function escapeHtml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function positiveIntegerEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

async function fetchJson(url, options) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { error: "Response was not valid JSON" };
  }
  return { response, body };
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
