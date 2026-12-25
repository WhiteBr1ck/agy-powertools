// Keep the function self-contained so the native host can inject the same rules into the renderer.
export function redactSensitiveText(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  const PRIVATE_KEY_RE = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|$)/gi;
  const BEARER_RE = /\bBearer[ \t]+[A-Za-z0-9._~+/=-]+/gi;
  const BASIC_AUTH_RE = /(\bAuthorization["']?[ \t]*[:=][ \t]*["']?Basic[ \t]+)[A-Za-z0-9+/=]+/gi;
  const JWT_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
  const TOKEN_RE = /(?:(?:sk|rk)_live_[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{16,}|pypi-[A-Za-z0-9_-]{16,}|SG\.[A-Za-z0-9._-]{16,}|gsk_[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{30,}|xox[baprs]-[A-Za-z0-9-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16})/g;
  const CREDENTIAL_URL_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi;
  const CREDENTIAL_VALUE_RE = /((?:\b|(?<=_))(?:api[_-]?key|(?:access|refresh|auth|id)[_-]?token|client[_-]?secret|secret[_-]?(?:access[_-]?)?key|private[_-]?key|signing[_-]?key|encryption[_-]?key|SharedAccessKey|AccountKey|password|passwd|pwd|pass|token|secret)["']?[ \t]*[:=][ \t]*)(?:Bearer[ \t]+)?("(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[^\s"'`,;\[\]{}<>]+)/gi;
  const CURL_USER_RE = /(\bcurl\b[^\n\r]*?[ \t]+(?:-u|--user)(?:[ \t]+|=))(?:"([^":\r\n]+):[^"\r\n]*"|'([^':\r\n]+):[^'\r\n]*'|([^\s:"'\r\n]+):[^\s"'\r\n]+)/gi;
  const MYSQL_PASS_RE = /(\b(?:mysql|mysqldump)\b[^\n\r]*?[ \t]+(?:-p|--password=))(?:"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[^\s"']+)/gi;
  const SSHPASS_RE = /(\bsshpass\b[^\n\r]*?[ \t]+-p[ \t]*)(?:"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[^\s"']+)/gi;
  return raw
    .replace(PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]')
    .replace(CREDENTIAL_VALUE_RE, '$1[REDACTED]')
    .replace(CREDENTIAL_URL_RE, '$1[REDACTED]@')
    .replace(CURL_USER_RE, (_, prefix, u1, u2, u3) => `${prefix}${u1 ? `"${u1}:[REDACTED]"` : u2 ? `'${u2}:[REDACTED]'` : `${u3}:[REDACTED]`}`)
    .replace(MYSQL_PASS_RE, '$1[REDACTED]')
    .replace(SSHPASS_RE, '$1[REDACTED]')
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(BASIC_AUTH_RE, '$1[REDACTED]')
    .replace(JWT_RE, '[REDACTED_JWT]')
    .replace(TOKEN_RE, '[REDACTED_SECRET]');
}
