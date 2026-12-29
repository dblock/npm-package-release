/** A URL whose password cannot be told from its path, so that nothing removes it safely. */
export class AmbiguousCredentials extends Error {}

/**
 * What comes before the host in a URL, plain or percent-encoded, also more than once. JSON can escape the slashes, and
 * clients accept more than two of them in these schemes.
 */
const AUTHORITY = /(?:(?<=https?|ftp|wss?)(?::|%(?:25)*3A)(?:\\*(?:\/|%(?:25)*2F)){2,}|(?::|%(?:25)*3A)(?:\\*(?:\/|%(?:25)*2F)){2})/giu;

/** Characters that end a URL in other text. Before an `@` they can be the end of the URL or a part of the password. */
const DELIMITER = /["<>|,()]/u;

/** Matches a character with this hexadecimal code, plain or percent-encoded up to `level` times. */
const encoded = (character: string, code: string, level: number) => level ? `(?:${character}|%(?:25){0,${level - 1}}${code})` : character;

/** Splits what follows `://` into the user with its `@`, and the host with its port. */
function split(rest: string, level: number, parameter: boolean): { readonly user: string; readonly host: string } {
  const ends = [encoded("/", "2F", level), encoded("\\?", "3F", level), encoded("#", "23", level), ...(parameter ? ["&[a-z][a-z0-9._-]*="] : [])];
  const authority = rest.slice(0, new RegExp(ends.join("|"), "iu").exec(rest)?.index);
  const at = [...authority.matchAll(new RegExp(encoded("@", "40", level), "giu"))].at(-1);
  const end = at ? at.index + at[0].length : 0;
  return { user: authority.slice(0, end), host: authority.slice(end) };
}

/** Whether a host has nothing after its colon but a port. Otherwise that can be the start of a password. */
function validHost(host: string, level: number): boolean {
  // A plain URL has no encoded `:` or `@` in its host, so the whole URL can be encoded, with a user and a password.
  if (!level && /%(?:25)*(?:3A|40)/iu.test(host)) return false;
  let plain = host.replace(/(?<!\\)\\+$/u, "");
  if (level) plain = plain.replace(new RegExp(`%(?:25){0,${level - 1}}(3A|5B|5D)`, "giu"), (_code, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  const match = /^(?:\[[^\]]*\]|[^:]*)(?::(\d+))?$/u.exec(plain);
  return match !== null && Number(match[1] ?? 0) <= 65_535;
}

/** Cleans text without spaces, which can have several URLs, also inside each other. */
function cleanWord(word: string): string {
  let result = "";
  let copied = 0;
  // Searched once and not for each URL, so that the time is linear.
  const query = word.indexOf("?");
  const packageUrl = /(?:^|[^a-z0-9])pkg:/iu.exec(word);
  const packageUrlEnd = packageUrl ? packageUrl.index + packageUrl[0].length : Infinity;
  const lastAt = Math.max(word.lastIndexOf("@"), [...word.matchAll(/%(?:25)*40/gu)].at(-1)?.index ?? -1);
  AUTHORITY.lastIndex = 0;
  for (let found = AUTHORITY.exec(word); found; found = AUTHORITY.exec(word)) {
    const start = found.index + found[0].length;
    const rest = word.slice(start);
    const level = Math.max(0, ...[...found[0].matchAll(/%((?:25)*)/gu)].map((match) => 1 + match[1]!.length / 2));
    // A URL in a query or in a qualifier of a package URL ends before the next one.
    const parameter = level > 0 || query >= 0 && query < found.index;
    let parts = split(rest, level, parameter);
    let depth = level;
    // An encoded URL in a package URL can have a plain `://`, but then its `@` is encoded.
    if (!level && !parts.user && packageUrlEnd <= found.index) {
      depth = 1;
      parts = split(rest, depth, parameter);
    }
    const host = start + parts.user.length;
    // Another URL can follow without a space, and its scheme is not a part of this host.
    const next = parts.host.length - (/(?::|%(?:25)*3A)\\*$/iu.exec(parts.host)?.[0].length ?? 0);
    AUTHORITY.lastIndex = host + next;
    const hostName = AUTHORITY.exec(word)?.index === host + next ? parts.host.slice(0, next) : parts.host;
    if (DELIMITER.test(parts.user) || !validHost(hostName, depth) && lastAt >= host) throw new AmbiguousCredentials();
    // Every SSH URL of a Git host has this user, which is not a secret.
    const git = /ssh$/iu.test(word.slice(Math.max(found.index - 3, 0), found.index)) && /^git(?:@|%(?:25)*40)$/u.test(parts.user);
    result += word.slice(copied, git ? host : start);
    copied = host;
    AUTHORITY.lastIndex = host;
  }
  return result + word.slice(copied);
}

/**
 * Removes the user and password from every URL, also inside other text and in the qualifiers of package URLs. In a plain
 * URL, only a plain `/`, `?` or `#` ends them. A URL in a qualifier is encoded once more, and so are those characters.
 * Keeps `git@` in SSH URLs. Throws `AmbiguousCredentials` for a URL such as `https://user:pa/ss@host`.
 */
export function withoutCredentials(text: string): string {
  return text.replace(/\S+/gu, cleanWord);
}
