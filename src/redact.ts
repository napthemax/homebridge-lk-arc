const MASK = '***';

const SECRET_FIELDS = [
  'password',
  'accessToken',
  'refreshToken',
  'idToken',
  'access_token',
  'refresh_token',
  'id_token',
  'token',
];

const JSON_SHORT_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  '\b': 'b',
  '\f': 'f',
  '\n': 'n',
  '\r': 'r',
  '\t': 't',
};

const FIELD_NAMES = SECRET_FIELDS.join('|');
/** `"password": "..."`, honouring escaped quotes inside the value. */
const PLAIN_FIELD = new RegExp(`"(${FIELD_NAMES})"\\s*:\\s*"(?:[^"\\\\]|\\\\.)*"`, 'gi');
/**
 * The same field inside JSON that was itself serialized into a string,
 * e.g. `\"password\":\"...\"`. The value is matched up to the next escaped
 * quote that is not itself escaped; over-matching only masks more.
 */
const ESCAPED_FIELD = new RegExp(`(\\\\+)"(${FIELD_NAMES})\\1"\\s*:\\s*\\1"[\\s\\S]*?(?<!\\\\)\\1"`, 'gi');

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hex4(code: number): string {
  return code.toString(16).padStart(4, '0');
}

/** `\uXXXX` with one or more leading backslashes, hex in either case. */
function unicodeEscape(code: number): string {
  return `\\\\+[uU]${hex4(code).replace(/[a-f]/g, (c) => `[${c}${c.toUpperCase()}]`)}`;
}

/**
 * A pattern that matches the secret verbatim and as it appears after one or
 * more rounds of JSON string escaping, including `\uXXXX` and `\/` forms.
 */
function secretPattern(secret: string): string {
  let out = '';
  for (const char of secret) {
    const code = char.codePointAt(0) ?? 0;
    const options = [escapeRegExp(char)];
    if (code > 0xffff) {
      const high = Math.floor((code - 0x10000) / 0x400) + 0xd800;
      const low = ((code - 0x10000) % 0x400) + 0xdc00;
      options.push(`${unicodeEscape(high)}${unicodeEscape(low)}`);
    } else {
      options.push(unicodeEscape(code));
    }
    const short = JSON_SHORT_ESCAPES[char];
    if (short !== undefined) {
      options.push(`\\\\+${escapeRegExp(short)}`);
    }
    out += `(?:${options.join('|')})`;
  }
  return out;
}

export function maskSecrets(message: string, secrets: Array<string | null | undefined>): string {
  const unique = [...new Set(
    secrets.filter((secret): secret is string => typeof secret === 'string' && secret.length > 0),
  )].sort((a, b) => b.length - a.length);

  let out = message;
  for (const secret of unique) {
    out = out.split(secret).join(MASK);
    out = out.replace(new RegExp(secretPattern(secret), 'g'), MASK);
  }

  out = out.replace(/Bearer\s+[A-Za-z0-9\-._~+/=]+/gi, `Bearer ${MASK}`);
  out = out.replace(PLAIN_FIELD, `"$1":"${MASK}"`);
  out = out.replace(ESCAPED_FIELD, `$1"$2$1":$1"${MASK}$1"`);
  return out;
}

/** Shorten text that has already been through maskSecrets. */
export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}
