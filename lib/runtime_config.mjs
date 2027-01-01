function env(name, fallback = "") {
  const v = process.env[name];
  return (v === undefined || v === null || String(v).trim() === "") ? fallback : String(v);
}

function parseBool(name, fallback = false) {
  const raw = String(env(name, fallback ? "1" : "0")).trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function normalizeHost(host) {
  return String(host || "").trim().toLowerCase();
}

export function isLoopbackHost(host) {
  const h = normalizeHost(host).replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

export function getRuntimeSafetyConfig() {
  const authToken = String(env("DIZZY_AUTH_TOKEN", "")).trim();
  return {
    bindHost: String(env("DIZZY_BIND_HOST", "127.0.0.1")),
    authTokenConfigured: authToken.length > 0,
    authTokenLength: authToken.length,
    deploymentMode: String(env("DIZZY_DEPLOYMENT_MODE", "direct_local")).trim().toLowerCase(),
    publicSurfaceMode: String(env("DIZZY_PUBLIC_SURFACES", "closed")).trim().toLowerCase(),
    chatBackend: String(env("DIZZY_CHAT_BACKEND", "")).trim().toLowerCase(),
    toolMode: String(env("DIZZY_TOOL_MODE", "auto")).trim().toLowerCase(),
    allowRemoteMutations: parseBool("DIZZY_ALLOW_REMOTE_MUTATIONS", false),
    allowSelfModify: parseBool("DIZZY_ALLOW_SELF_MODIFY", false),
    telegramStartupMessage: parseBool("TELEGRAM_SEND_STARTUP_MESSAGE", false),
    verifiedHttps: parseBool("DIZZY_VERIFIED_HTTPS", false),
    allowUnauthenticatedLocalControl: parseBool("DIZZY_ALLOW_UNAUTHENTICATED_LOCAL_CONTROL", false),
    enforceIdentityHeaders: parseBool("DIZZY_ENFORCE_IDENTITY_HEADERS", false),
  };
}

export function validateRuntimeSafetyConfig(config = getRuntimeSafetyConfig()) {
  const errors = [];
  const warnings = [];
  const deploymentMode = String(config.deploymentMode || "direct_local").trim().toLowerCase();
  const publicSurfaceMode = String(config.publicSurfaceMode || "closed").trim().toLowerCase();
  const authTokenLength = Number(config.authTokenLength ?? 0);

  if (config.verifiedHttps && deploymentMode === "direct_local") {
    errors.push("DIZZY_VERIFIED_HTTPS=1 requires DIZZY_DEPLOYMENT_MODE to be proxied or hosted.");
  }

  if (!["", "auto", "inline", "queue"].includes(config.toolMode)) {
    errors.push(`Invalid DIZZY_TOOL_MODE='${config.toolMode}'. Use auto, inline, or queue.`);
  }

  if (!["", "gemini", "openai_compat", "openrouter", "local"].includes(config.chatBackend)) {
    errors.push(`Invalid DIZZY_CHAT_BACKEND='${config.chatBackend}'. Use gemini, openai_compat, or local.`);
  }

  if (!["direct_local", "proxied", "hosted"].includes(deploymentMode)) {
    errors.push(`Invalid DIZZY_DEPLOYMENT_MODE='${deploymentMode}'. Use direct_local, proxied, or hosted.`);
  }

  if (!["closed", "discovery"].includes(publicSurfaceMode)) {
    errors.push(`Invalid DIZZY_PUBLIC_SURFACES='${publicSurfaceMode}'. Use closed or discovery.`);
  }

  if (deploymentMode === "direct_local" && !isLoopbackHost(config.bindHost)) {
    errors.push("DIZZY_DEPLOYMENT_MODE=direct_local requires a loopback DIZZY_BIND_HOST.");
  }

  if (["proxied", "hosted"].includes(deploymentMode) && !config.authTokenConfigured) {
    errors.push(`DIZZY_AUTH_TOKEN is required when DIZZY_DEPLOYMENT_MODE=${deploymentMode}.`);
  }

  if (["proxied", "hosted"].includes(deploymentMode) && config.authTokenConfigured && authTokenLength < 32) {
    errors.push(`DIZZY_AUTH_TOKEN must be at least 32 characters when DIZZY_DEPLOYMENT_MODE=${deploymentMode}.`);
  }

  if (!isLoopbackHost(config.bindHost) && !config.authTokenConfigured) {
    errors.push("DIZZY_AUTH_TOKEN is required when DIZZY_BIND_HOST is not loopback.");
  }

  // A same-host reverse proxy or tunnel connects from 127.0.0.1, so the
  // unauthenticated-loopback override would silently open control routes to
  // forwarded traffic. Refuse to start rather than fail open.
  if (config.allowUnauthenticatedLocalControl
    && (deploymentMode !== "direct_local" || !isLoopbackHost(config.bindHost))) {
    errors.push("DIZZY_ALLOW_UNAUTHENTICATED_LOCAL_CONTROL=1 is only allowed with DIZZY_DEPLOYMENT_MODE=direct_local and a loopback DIZZY_BIND_HOST.");
  }

  if (config.enforceIdentityHeaders && deploymentMode !== "proxied") {
    errors.push("DIZZY_ENFORCE_IDENTITY_HEADERS=1 requires DIZZY_DEPLOYMENT_MODE=proxied.");
  }

  if (config.enforceIdentityHeaders && config.trustedProxiesConfigured === false) {
    errors.push("DIZZY_ENFORCE_IDENTITY_HEADERS=1 requires DIZZY_TRUSTED_PROXIES.");
  }

  if (["proxied", "hosted"].includes(deploymentMode) && config.trustedProxiesConfigured === false) {
    warnings.push(`DIZZY_DEPLOYMENT_MODE=${deploymentMode} without DIZZY_TRUSTED_PROXIES: all forwarded requests will be rejected (403).`);
  }

  if (config.allowRemoteMutations) {
    warnings.push("Remote file-mutating chat commands are enabled.");
  }

  if (config.allowSelfModify) {
    warnings.push("Self-modification commands are enabled.");
  }

  if (config.telegramStartupMessage) {
    warnings.push("Telegram relay startup messages are enabled.");
  }

  if (publicSurfaceMode === "discovery") {
    warnings.push("Anonymous discovery surfaces are enabled.");
  }

  return { errors, warnings };
}

export function assertRuntimeSafetyConfig(config = getRuntimeSafetyConfig()) {
  const result = validateRuntimeSafetyConfig(config);
  if (result.errors.length) {
    throw new Error(result.errors.join(" "));
  }
  return result;
}
