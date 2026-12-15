const apiBaseUrl = requiredEnv("TIRESTREAM_API_BASE_URL").replace(/\/+$/, "");
const refreshSecret = requiredEnv("ATD_REFRESH_TRIGGER_SECRET");
const resendApiKey = process.env.RESEND_API_KEY?.trim() || "";
const alertTo = process.env.OWNER_NOTIFICATION_EMAIL?.trim() || "";
const alertFrom = process.env.RESEND_FROM_EMAIL?.trim() || "";
const resendApiUrl =
  process.env.RESEND_API_BASE_URL?.trim() || "https://api.resend.com/emails";
const triggerUrl = `${apiBaseUrl}/api/internal/atd-refresh`;
const statusUrl = `${triggerUrl}/status`;
const triggerFailureAlertUrl = `${triggerUrl}/trigger-failure-alert`;
const pollIntervalMs = positiveIntegerEnv(
  "ATD_REFRESH_POLL_INTERVAL_MS",
  30_000,
);
const maxWaitMs = positiveIntegerEnv(
  "ATD_REFRESH_MAX_WAIT_MS",
  6 * 60 * 60 * 1000,
);
const requestStartedAt = Date.now();
const scheduledFor = scheduledForLocal(process.env.SCHEDULED_CRON || "");
const headers = {
  authorization: `Bearer ${refreshSecret}`,
  accept: "application/json",
};

console.log(
  `ATD schedule slot=${scheduledFor}; runner actual start=${new Date(requestStartedAt).toISOString()}.`,
);

// A second scheduled slot is a catch-up for a missed primary trigger only.
// Any attempt today, including a failed login, prevents a second login attempt.
let preflight;
try {
  preflight = await fetchJson(statusUrl, { headers });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  await sendFailureAlert(message);
  throw error;
}
if (!preflight.response.ok) {
  const error = `ATD refresh preflight failed with HTTP ${preflight.response.status}: ${JSON.stringify(preflight.body)}`;
  await sendFailureAlert(error);
  throw new Error(error);
}
const previousStatus = preflight.body?.current;
if (previousStatus?.status === "running") {
  console.log("An ATD refresh is already running; this schedule slot will not trigger another.");
  process.exit(0);
}
if (hasAttemptToday(previousStatus?.lastAttempt)) {
  console.log(
    `A refresh attempt already exists today (${previousStatus.status}); ` +
      "this slot will not retry or submit another ATD login.",
  );
  process.exit(0);
}

let trigger;
try {
  trigger = await fetchJson(triggerUrl, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({
      requestedBy: "github-actions",
      scheduledFor,
    }),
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
    await sendFailureAlert(
      `Could not confirm production refresh status: ${error instanceof Error ? error.message : String(error)}`,
    );
    throw error;
  }
  const { response, body } = statusResult;
  if (!response.ok) {
    const error =
      `ATD refresh status check failed with HTTP ${response.status}: ${JSON.stringify(body)}`;
    await sendFailureAlert(error);
    throw new Error(error);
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

const timeoutError = `Production ATD refresh did not finish within ${maxWaitMs}ms.`;
await sendFailureAlert(timeoutError);
throw new Error(timeoutError);

async function sendFailureAlert(error) {
  try {
    const appAlert = await fetchJson(triggerFailureAlertUrl, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ error }),
    });
    if (appAlert.response.ok) {
      console.log("Failure alert sent through the app's configured Resend integration.");
      return true;
    }
    console.warn(
      `The app could not send the failure alert (HTTP ${appAlert.response.status}).`,
    );
  } catch (appAlertError) {
    console.warn(
      "The app's failure-alert endpoint could not be reached.",
      appAlertError instanceof Error ? appAlertError.message : String(appAlertError),
    );
  }

  if (!resendApiKey) {
    console.warn(
      "Runner fallback alert skipped: RESEND_API_KEY is not configured; the app's Replit Resend failure email remains the primary alert.",
    );
    return false;
  }
  if (!alertTo || !alertFrom) {
    console.warn(
      "Runner fallback alert skipped: OWNER_NOTIFICATION_EMAIL or RESEND_FROM_EMAIL is not configured.",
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

function scheduledForLocal(cron) {
  const [minuteField, hourField] = cron.trim().split(/\s+/);
  const minute = Number(minuteField);
  const hour = Number(hourField);
  if (
    ![3, 4, 5].includes(hour) ||
    ![7, 22, 37, 52].includes(minute) ||
    (hour === 5 && minute > 22)
  ) {
    return "manual/unknown schedule slot";
  }
  const nowParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const part = Object.fromEntries(nowParts.map(({ type, value }) => [type, value]));
  return `${part.year}-${part.month}-${part.day} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")} ET`;
}

function hasAttemptToday(lastAttempt) {
  if (typeof lastAttempt !== "string") return false;
  const attempt = new Date(lastAttempt);
  if (!Number.isFinite(attempt.getTime())) return false;
  const easternDate = (date) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  return easternDate(attempt) === easternDate(new Date());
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
