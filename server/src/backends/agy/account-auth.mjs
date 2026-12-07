const authentication = (status, fields = {}) => ({ status, ...fields });

// The native statusline omits the authentication mode. Only the native usage
// command's authentication failure is consulted; its quota data stays separate.
export function agyAuthenticationFailure(error) {
  const diagnostic = error.stderr || error.message || "";
  if (/usage is not available with a Gemini API key/i.test(diagnostic))
    return authentication("unavailable", {
      authMode: "apiKey",
      usageSupported: false,
    });
  if (
    /\b401\b|UNAUTHENTICATED|invalid_grant|(?:OAuth|server) response missing access_token/.test(
      diagnostic,
    )
  )
    return authentication("authRequired", { usageSupported: false });
}
